import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PNG } from 'pngjs'
import { z } from 'zod'
import { openArchive } from '../source/archive'
import { archiveFilename } from '../source/archive-storage'
import { resolveProject } from '../source/project-identity'
import { createCapture } from '../plugin/hooks/capture'

const subprocess = String.raw`
  import { Database } from './source/archive-storage'
  import { writeSync } from 'node:fs'
  import { openArchive } from './source/archive'
  import { resolveProject } from './source/project-identity'
  import { captureBatch } from './source/capture-record'
  const [project, data, operation, boundary, input] = process.argv.slice(1)
  const { payload, now } = JSON.parse(input)
  const archive = openArchive(data, resolveProject(project))
  function checkpoint(value) {
    writeSync(1, JSON.stringify(value) + '\n')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  }
  if (boundary === 'before-commit') {
    const transaction = Database.prototype.transaction
    Database.prototype.transaction = function (callback) {
      return transaction.call(this, (...args) => {
        const value = callback(...args)
        checkpoint(value)
        return value
      })
    }
  }
  const result = operation === 'capture'
    ? archive.capture(captureBatch.parse(payload).events)
    : operation === 'image'
      ? archive.record('save_image', payload, 'screen.png')
      : archive.decide(payload.token, payload.input, now)
  checkpoint(result)
`

const clock = new Date(2026, 10, 23, 12).getTime()

async function withArchive(check: (fixture: {
  project: string; data: string; filename: string; open: () => ReturnType<typeof openArchive>
}) => Promise<void>) {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'historian-recovery-')))
  const data = join(project, 'private')
  const identity = resolveProject(project)
  try {
    await check({ project, data, filename: archiveFilename(data, identity.archiveId), open: () => openArchive(data, identity) })
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
}

async function killWriter(project: string, data: string, operation: string, boundary: string, payload: unknown, now = clock): Promise<unknown> {
  const child = Bun.spawn([process.execPath, '-e', subprocess, project, data, operation, boundary, JSON.stringify({ payload, now })], {
    stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(3000),
  })
  const errors = new Response(child.stderr).text()
  const reader = child.stdout.getReader()
  try {
    const decoder = new TextDecoder()
    let output = ''
    while (!output.includes('\n')) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error('Writer exited before checkpoint: ' + await errors)
      output += decoder.decode(chunk.value, { stream: true })
    }
    const receipt: unknown = JSON.parse(output)
    child.kill('SIGKILL')
    await child.exited
    expect(child.signalCode).toBe('SIGKILL')
    expect(await errors).toBe('')
    return receipt
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await child.exited
    reader.releaseLock()
  }
}

test('SIGKILL rolls back uncommitted evidence and preserves committed evidence exactly once', () =>
  withArchive(async ({ project, data, open }) => {
    const events = [{
      projectRoot: project, sessionId: 'session', sourceId: 'turn', turnId: 'turn', sequence: 1,
      kind: 'turn.complete', actor: 'model', text: 'SQLite chosen for durable history.', outcome: 'completed', observedAt: clock,
    }]
    expect(await killWriter(project, data, 'capture', 'before-commit', { events })).toBe(1)
    using rolledBack = { archive: open(), [Symbol.dispose]() { this.archive.close() } }
    expect(rolledBack.archive.status()).toMatchObject({ observations: 0 })
    expect(await killWriter(project, data, 'capture', 'after-commit', { events })).toBe(1)
    expect(await killWriter(project, data, 'capture', 'after-commit', { events })).toBe(0)
    expect(rolledBack.archive.status()).toMatchObject({ observations: 1 })
  }))

test('SIGKILL cannot split attachment bytes from their history record', () =>
  withArchive(async ({ project, data, filename, open }) => {
    const image = new PNG({ width: 2, height: 1 })
    image.data.fill(255)
    writeFileSync(join(project, 'screen.png'), PNG.sync.write(image))
    using owner = { archive: open(), [Symbol.dispose]() { this.archive.close() } }
    const context = { projectRoot: project, sessionId: 'session', toolUseId: 'image', operation: 'save_image' } as const
    const binding = owner.archive.bind(context)
    const receipt = z.object({ id: z.uuid(), image: z.object({ sha256: z.string() }) })
    receipt.parse(await killWriter(project, data, 'image', 'before-commit', binding))
    using database = new Database(filename, { readonly: true })
    expect(database.query('SELECT count(*) AS count FROM images').get()).toEqual({ count: 0 })
    expect(owner.archive.history()).toEqual([])
    const committed = receipt.parse(await killWriter(project, data, 'image', 'after-commit', binding))
    rmSync(join(project, 'screen.png'))
    expect(await killWriter(project, data, 'image', 'after-commit', owner.archive.bind(context))).toMatchObject(committed)
    const retrieved = owner.archive.read('get_history', owner.archive.bind({ ...context, toolUseId: 'read', operation: 'get_history' }), {
      id: committed.id, includeImage: true,
    })
    expect(retrieved).toMatchObject({ imageContent: { type: 'image', mimeType: 'image/png' } })
    expect(database.query('SELECT sha256 FROM images').all()).toEqual([{ sha256: committed.image.sha256 }])
    expect(database.query('PRAGMA foreign_key_check').all()).toEqual([])
  }))

test('SIGKILL around recording decisions cannot lose or duplicate them', () =>
  withArchive(async ({ project, data, filename, open }) => {
    using owner = { archive: open(), [Symbol.dispose]() { this.archive.close() } }
    const { archive } = owner
    const text = 'We chose SQLite for durable history.'
    const bind = (toolUseId: string, operation: 'record_note' | 'record_decisions') =>
      archive.bind({ projectRoot: project, sessionId: 'session', toolUseId, operation })
    const note = archive.record('record_note', bind('note', 'record_note'), text)
    const input = { claims: [{
      key: 'sqlite', topic: 'Storage', statement: text, status: 'adopted', attribution: 'model', confidence: 'explicit',
      evidence: [{ evidenceId: note.id, quote: text }], rationale: null,
    }], relationships: [] }
    const token = bind('decide', 'record_decisions')
    const accepted = z.object({ state: z.literal('done'), claims: z.array(z.string()), duplicates: z.number(), unlinked: z.number() })
    expect(accepted.parse(await killWriter(project, data, 'decide', 'before-commit', { token, input }))).toMatchObject({ duplicates: 0 })
    expect(archive.decisions()).toEqual([])
    // The rolled-back attempt did not spend its binding, so the same request can be made again.
    const committed = accepted.parse(await killWriter(project, data, 'decide', 'after-commit', { token, input }))
    expect(committed.claims).toHaveLength(1)
    expect(archive.decisions()).toHaveLength(1)
    expect(accepted.parse(archive.decide(bind('again', 'record_decisions'), input))).toEqual({ state: 'done', claims: [], duplicates: 1, unlinked: 0 })
    expect(archive.decisions()).toHaveLength(1)
    expect(archive.history().map(row => row.receipt.id)).toEqual([note.id])
    using database = new Database(filename, { readonly: true })
    expect(database.query('PRAGMA foreign_key_check').all()).toEqual([])
  }))

test('unavailable and full SQLite writers leave no partial observation and retry evidence once', () =>
  withArchive(async ({ project, data, filename, open }) => {
    const blocked = join(project, 'file-instead-of-directory')
    writeFileSync(blocked, '')
    const root = resolve('source/capture-writer.ts')
    const capture = createCapture()
    const origin = { projectRoot: project, sessionId: 'session' }
    const attempts: { exitCode: number | null; stdout: string; stderr: string }[] = []
    function writer(directory: string, script = '') {
      return async (input: string) => {
        const args = script ? ['-e', script] : [root]
        const result = Bun.spawnSync([process.execPath, ...args], {
          env: { ...process.env, HISTORIAN_DATA_DIRECTORY: directory }, stdin: Buffer.from(input),
        })
        attempts.push({ exitCode: result.exitCode, stdout: result.stdout.toString().trim(), stderr: result.stderr.toString().trim() })
        return { exitCode: result.exitCode ?? -1 }
      }
    }
    const event = { kind: 'turn.complete', actor: 'model', outcome: 'completed', text: 'Retained evidence.' } as const
    capture.enqueue(origin, { ...event, sourceId: 'unavailable' })
    await capture.flush(writer(blocked))
    mkdirSync(data)
    using owner = { archive: open(), [Symbol.dispose]() { this.archive.close() } }
    using database = new Database(filename)
    database.exec(`CREATE TABLE disk_space_pressure (bytes BLOB);
      CREATE TRIGGER pressure_after_observation AFTER INSERT ON observations BEGIN
        INSERT INTO disk_space_pressure VALUES (zeroblob(1048576));
      END;`)
    capture.enqueue(origin, { ...event, sourceId: 'full' })
    await capture.flush(writer(data, `
      import { Database } from './source/archive-storage'
      const transaction = Database.prototype.transaction
      Database.prototype.transaction = function (callback) {
        const pages = this.query('PRAGMA page_count').get().page_count
        this.exec('PRAGMA max_page_count = ' + pages)
        return transaction.call(this, (...args) => {
          try { return callback(...args) } catch (error) {
            console.log(error.code)
            throw error
          }
        })
      }
      const { runCapture } = await import('./source/capture-writer')
      await runCapture([])
    `))
    expect(owner.archive.status()).toMatchObject({ observations: 0, lost: 0 })
    expect(database.query('SELECT * FROM disk_space_pressure').all()).toEqual([])
    database.exec('DROP TRIGGER pressure_after_observation')
    capture.enqueue(origin, { ...event, sourceId: 'recovered' })
    await capture.flush(writer(data))
    expect(attempts).toEqual([
      { exitCode: 1, stdout: '', stderr: 'historian_capture_write_failed' },
      { exitCode: 1, stdout: 'SQLITE_FULL', stderr: 'historian_capture_write_failed' },
      { exitCode: 0, stdout: '', stderr: '' },
    ])
    expect(owner.archive.status()).toMatchObject({ observations: 2, lost: 1, lastFailureAt: expect.any(Number),
      captureLosses: [{ sourceId: 'unavailable', reason: 'writer_failed', kind: 'turn.complete', session: 'session' }] })
    expect(owner.archive.history().map(({ receipt }) => 'sourceId' in receipt && receipt.sourceId)).toEqual(['full', 'recovered'])
  }))
