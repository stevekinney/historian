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
  import { createSynthesisWorker } from './plugin/hooks/synthesis-worker'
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
  if (operation === 'worker') {
    await createSynthesisWorker()(
      async () => project,
      async input => {
        const { command } = JSON.parse(input)
        if (command.action === 'finish' && boundary === 'answer-received') {
          checkpoint({ token: command.token, text: command.text })
        }
        return { exitCode: 0, stdout: JSON.stringify(archive.synthesize(command, now)) }
      },
      async () => 'decision activity',
      async ({ token }) => {
        if (boundary === 'answer-pending') checkpoint({ token })
        return { text: payload }
      },
    )
    throw new Error('Worker returned before reaching its checkpoint')
  }
  const result = operation === 'capture'
    ? archive.capture(captureBatch.parse(payload).events)
    : operation === 'image'
      ? archive.record('save_image', payload, 'screen.png')
      : archive.synthesize(payload, now)
  checkpoint(result)
`

const clock = new Date(2026, 10, 23, 12).getTime()
const stage = z.object({ state: z.string(), token: z.uuid() })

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
    expect(rolledBack.archive.status()).toMatchObject({ observations: 0, pending: 0 })
    expect(await killWriter(project, data, 'capture', 'after-commit', { events })).toBe(1)
    expect(await killWriter(project, data, 'capture', 'after-commit', { events })).toBe(0)
    expect(rolledBack.archive.status()).toMatchObject({ observations: 1, pending: 1 })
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

function synthesisFixture(archive: ReturnType<typeof openArchive>, project: string, allowance: number) {
  archive.configure({ automaticRequestsPerDay: allowance })
  const text = 'We chose SQLite for durable history.'
  const note = archive.record('record_note', archive.bind({
    projectRoot: project, sessionId: 'session', toolUseId: 'note', operation: 'record_note',
  }), text)
  const body = JSON.stringify({ claims: [{
    key: 'sqlite', topic: 'Storage', statement: text, status: 'adopted', attribution: 'model', confidence: 'explicit',
    evidence: [{ evidenceId: note.id, quote: text }], rationale: null,
  }], relationships: [] })
  return { note, body }
}

test('SIGKILL rolls back uncommitted leases and preserves charges for expired leases', () =>
  withArchive(async ({ project, data, filename, open }) => {
    using owner = { archive: open(), [Symbol.dispose]() { this.archive.close() } }
    const { archive } = owner
    synthesisFixture(archive, project, 2)
    const acquire = { action: 'acquire' }
    using database = new Database(filename, { readonly: true })
    const requests = () => database.query('SELECT sum(requests) AS count FROM synthesis_budget').get()
    stage.parse(await killWriter(project, data, 'synthesis', 'before-commit', acquire))
    expect(requests()).toEqual({ count: null })
    const abandoned = stage.parse(await killWriter(project, data, 'synthesis', 'after-commit', acquire))
    expect(requests()).toEqual({ count: 1 })
    expect(archive.synthesize(acquire, clock)).toEqual({ state: 'busy' })
    const recovered = stage.parse(archive.synthesize(acquire, clock + 121_000))
    expect(recovered.token).not.toBe(abandoned.token)
    expect(requests()).toEqual({ count: 2 })
  }))

test('SIGKILL during a model call or after its answer preserves both reservations', () =>
  withArchive(async ({ project, data, filename, open }) => {
    using owner = { archive: open(), [Symbol.dispose]() { this.archive.close() } }
    const { archive } = owner
    const { body } = synthesisFixture(archive, project, 5)
    using database = new Database(filename, { readonly: true })
    const requests = () => database.query('SELECT sum(requests) AS count FROM synthesis_budget').get()
    const workerToken = z.object({ token: z.uuid() })
    const pending = workerToken.parse(await killWriter(project, data, 'worker', 'answer-pending', body))
    expect(requests()).toEqual({ count: 2 })
    expect(archive.decisions()).toEqual([])
    const answered = workerToken.extend({ text: z.string() }).parse(
      await killWriter(project, data, 'worker', 'answer-received', body, clock + 121_000),
    )
    expect(answered.text).toBe(body)
    expect(answered.token).not.toBe(pending.token)
    expect(requests()).toEqual({ count: 4 })
    expect(archive.decisions()).toEqual([])
    const recovered = clock + 242_000
    const replacement = stage.parse(archive.synthesize({ action: 'acquire' }, recovered))
    expect(replacement.token).not.toBe(answered.token)
    expect(archive.synthesize({ action: 'finish', token: answered.token, text: body }, recovered)).toEqual({ state: 'stale' })
    expect(requests()).toEqual({ count: 5 })
  }))

test('SIGKILL around a synthesis result commit cannot lose or duplicate the result', () =>
  withArchive(async ({ project, data, filename, open }) => {
    using owner = { archive: open(), [Symbol.dispose]() { this.archive.close() } }
    const { archive } = owner
    const { note, body } = synthesisFixture(archive, project, 2)
    const acquire = { action: 'acquire' }
    const lease = stage.parse(archive.synthesize(acquire, clock))
    const extraction = stage.parse(archive.synthesize({ action: 'classify', token: lease.token, label: 'decision activity' }, clock))
    const finish = { action: 'finish', token: extraction.token, text: body }
    expect(await killWriter(project, data, 'synthesis', 'before-commit', finish)).toEqual({ state: 'done', claims: 1 })
    expect(archive.decisions()).toEqual([])
    expect(await killWriter(project, data, 'synthesis', 'after-commit', finish)).toEqual({ state: 'done', claims: 1 })
    expect(archive.synthesize(finish, clock)).toEqual({ state: 'stale' })
    using database = new Database(filename, { readonly: true })
    expect(database.query('SELECT count(*) AS count FROM synthesis_lease').get()).toEqual({ count: 0 })
    expect(archive.decisions()).toHaveLength(1)
    expect(archive.history().map(row => row.receipt.id)).toEqual([note.id])
    expect(archive.synthesize(acquire, clock)).toEqual({ state: 'budget' })
    expect(database.query('SELECT sum(requests) AS count FROM synthesis_budget').get()).toEqual({ count: 2 })
  }))

for (const mode of ['automatic', 'owner-authorized']) test('simultaneous sessions cannot exceed a one-request ' + mode + ' synthesis budget', () =>
  withArchive(async ({ project, data, filename, open }) => {
    using owner = { archive: open(), [Symbol.dispose]() { this.archive.close() } }
    owner.archive.configure({ automaticRequestsPerDay: mode === 'automatic' ? 1 : 0 })
    for (const sessionId of ['first', 'second', 'third', 'fourth']) {
      const token = owner.archive.bind({ projectRoot: project, sessionId, toolUseId: 'note', operation: 'record_note' })
      owner.archive.record('record_note', token, 'We chose SQLite for durable history.')
    }
    if (mode === 'owner-authorized') owner.archive.authorizeSynthesis(1, clock)
    const acquire = { action: 'acquire' }
    const results = await Promise.all(Array.from({ length: 4 }, () => killWriter(project, data, 'synthesis', 'after-commit', acquire)))
    expect(results).toEqual(expect.arrayContaining([expect.objectContaining({ state: 'classify' })]))
    expect(results.filter(result => z.object({ state: z.literal('busy') }).safeParse(result).success)).toHaveLength(3)
    expect(owner.archive.synthesize(acquire, clock + 121_000)).toEqual({ state: 'budget' })
    expect(owner.archive.status()).toMatchObject({ observations: 4, pending: 4 })
    using database = new Database(filename, { readonly: true })
    expect(database.query('SELECT sum(requests) AS count FROM synthesis_budget').get()).toEqual({ count: 1 })
    expect(database.query('SELECT used, remaining FROM synthesis_owner_budget').get())
      .toEqual(mode === 'owner-authorized' ? { used: 1, remaining: 0 } : null)
    expect(database.query('SELECT count(*) AS count FROM synthesis_lease').get()).toEqual({ count: 0 })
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
      CREATE TRIGGER pressure_before_enqueue BEFORE INSERT ON synthesis_jobs BEGIN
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
    expect(owner.archive.status()).toMatchObject({ observations: 0, pending: 0, lost: 0 })
    expect(database.query('SELECT * FROM disk_space_pressure').all()).toEqual([])
    database.exec('DROP TRIGGER pressure_before_enqueue')
    capture.enqueue(origin, { ...event, sourceId: 'recovered' })
    await capture.flush(writer(data))
    expect(attempts).toEqual([
      { exitCode: 1, stdout: '', stderr: 'historian_capture_write_failed' },
      { exitCode: 1, stdout: 'SQLITE_FULL', stderr: 'historian_capture_write_failed' },
      { exitCode: 0, stdout: '', stderr: '' },
    ])
    expect(owner.archive.status()).toMatchObject({ observations: 2, pending: 2, lost: 1, lastFailureAt: expect.any(Number),
      captureLosses: [{ sourceId: 'unavailable', reason: 'writer_failed', kind: 'turn.complete', session: 'session' }] })
    expect(owner.archive.history().map(({ receipt }) => 'sourceId' in receipt && receipt.sourceId)).toEqual(['full', 'recovered'])
  }))
