import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { openArchive } from '../source/archive'
import { archiveFilename, Database } from '../source/archive-storage'
import { captureBatch } from '../source/capture-record'
import { resolveProject } from '../source/project-identity'
import { createSynthesisWorker } from '../plugin/hooks/synthesis-worker'

const stage = z.object({ state: z.string(), token: z.uuid(), prompt: z.string() })
const date = new Date(2026, 10, 23, 12).getTime()

async function withArchive(check: (archive: ReturnType<typeof openArchive>, project: string) => void | Promise<void>) {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'historian-synthesis-')))
  const archive = openArchive(join(project, 'private'), resolveProject(project))
  try {
    await check(archive, project)
  } finally {
    archive.close()
    rmSync(project, { recursive: true, force: true })
  }
}

function submit(archive: ReturnType<typeof openArchive>, project: string) {
  const token = archive.bind({ projectRoot: project, sessionId: 'session', toolUseId: 'note', operation: 'record_note' })
  return archive.record('record_note', token, 'We chose SQLite because the archive travels.')
}

test('archives initialized by the previous release keep their effective synthesis allowance', () =>
  withArchive((archive, project) => {
    const data = join(project, 'private')
    using database = new Database(archiveFilename(data, archive.status().archiveId))
    for (const [stored, expected] of [
      [{}, 20], [{ excerptBytes: 512 }, 20], [{ automaticRequestsPerDay: 4 }, 4], [{ automaticRequestsPerDay: 0 }, 0],
    ] as const) {
      database.run('UPDATE capture_settings SET value = ? WHERE id = 1', [JSON.stringify(stored)])
      const reopened = openArchive(data, resolveProject(project))
      try {
        expect(reopened.status().capture.automaticRequestsPerDay).toBe(expected)
      } finally {
        reopened.close()
      }
    }
  }))

test('reserves each request separately, resumes extraction across midnight, and rejects stale commits', () =>
  withArchive((archive, project) => {
    const receipt = submit(archive, project)
    archive.configure({ automaticRequestsPerDay: 1 })
    const leased = stage.parse(archive.synthesize({ action: 'acquire' }, date))
    expect(leased.state).toBe('classify')
    const other = openArchive(join(project, 'private'), resolveProject(project))
    try {
      expect(other.synthesize({ action: 'acquire' }, date)).toEqual({ state: 'busy' })
    } finally {
      other.close()
    }
    expect(archive.synthesize({ action: 'classify', token: leased.token, label: 'routine work' }, date)).toEqual({ state: 'budget' })
    expect(archive.synthesize({ action: 'acquire' }, date)).toEqual({ state: 'budget' })
    const tomorrow = date + 86_400_000
    const extraction = stage.parse(archive.synthesize({ action: 'acquire' }, tomorrow))
    expect(extraction.state).toBe('complete')
    expect(extraction.prompt).toContain(receipt.id)
    expect(archive.synthesize({ action: 'finish', token: leased.token, text: '{}' }, tomorrow)).toEqual({ state: 'stale' })
    const result = JSON.stringify({
      claims: [{
        key: 'sqlite', topic: 'Storage', statement: 'The archive uses SQLite.',
        status: 'adopted', attribution: 'model', confidence: 'explicit', rationale: null,
        evidence: [{ evidenceId: receipt.id, quote: 'We chose SQLite' }],
      }], relationships: [],
    })
    expect(archive.synthesize({ action: 'finish', token: extraction.token, text: result }, tomorrow)).toEqual({ state: 'done', claims: 1 })
    expect(archive.decisions()).toHaveLength(1)
    expect(archive.synthesize({ action: 'finish', token: extraction.token, text: result }, tomorrow)).toEqual({ state: 'stale' })
    archive.purge(receipt.archiveId)
    expect(archive.decisions()).toHaveLength(0)
  }))

test('expired reservations remain charged and validation failure has a safe status', () =>
  withArchive((archive, project) => {
    submit(archive, project)
    archive.configure({ automaticRequestsPerDay: 3 })
    const expired = stage.parse(archive.synthesize({ action: 'acquire' }, date))
    const replacement = stage.parse(archive.synthesize({ action: 'acquire' }, date + 121_000))
    expect(replacement.token).not.toBe(expired.token)
    expect(archive.synthesize({ action: 'classify', token: expired.token, label: null }, date + 121_000)).toEqual({ state: 'stale' })
    const extraction = stage.parse(archive.synthesize({ action: 'classify', token: replacement.token, label: null }, date + 121_000))
    expect(archive.synthesize({ action: 'finish', token: extraction.token, text: 'private malformed output' }, date + 121_000)).toEqual({ state: 'failed' })
    expect(archive.status().synthesis).toMatchObject({ uncertainAttempts: 1, failures: [{ reason: 'historian_response_not_json' }] })
    expect(archive.synthesize({ action: 'acquire' }, date + 121_000)).toEqual({ state: 'budget' })
    expect(archive.decisions()).toHaveLength(0)
  }))

test('model output cannot reintroduce an excluded project path even when its quotation is valid', () =>
  withArchive((archive, project) => {
    archive.configure({ excludedPaths: ['private[fixture]'], automaticRequestsPerDay: 2 })
    const receipt = submit(archive, project)
    const leased = stage.parse(archive.synthesize({ action: 'acquire' }, date))
    const extraction = stage.parse(archive.synthesize({ action: 'classify', token: leased.token, label: 'decision activity' }, date))
    const result = JSON.stringify({ claims: [{
      key: 'sqlite', topic: 'Storage', statement: 'SQLite stores private[fixture]/history.',
      status: 'adopted', attribution: 'model', confidence: 'explicit', rationale: null,
      evidence: [{ evidenceId: receipt.id, quote: 'We chose SQLite' }],
    }], relationships: [] })
    expect(archive.synthesize({ action: 'finish', token: extraction.token, text: result }, date)).toEqual({ state: 'failed' })
    expect(archive.status().synthesis.failures).toEqual([{ reason: 'historian_response_excluded_content' }])
    expect(archive.decisions()).toEqual([])
  }))

test('owner authorization spends only on the existing backlog and expires at local midnight', () =>
  withArchive((archive, project) => {
    const now = Date.now()
    const original = submit(archive, project)
    archive.configure({ automaticRequestsPerDay: 0 })
    expect(archive.synthesize({ action: 'acquire' }, now)).toEqual({ state: 'budget' })
    const authorize = Bun.spawnSync([process.execPath, resolve('source/host.ts'), 'manage', 'authorize-synthesis', '3'], {
      cwd: project, env: { ...process.env, TZ: Intl.DateTimeFormat().resolvedOptions().timeZone, HISTORIAN_DATA_DIRECTORY: join(project, 'private') },
    })
    expect(authorize.exitCode, authorize.stderr.toString()).toBe(0)
    expect(JSON.parse(authorize.stdout.toString())).toMatchObject({ synthesis: { ownerRemaining: 3, ownerUsed: 0, remaining: 0 } })
    const later = archive.bind({ projectRoot: project, sessionId: 'later', toolUseId: 'later', operation: 'record_note' })
    archive.record('record_note', later, 'We chose PostgreSQL for remote storage.')
    archive.setPaused(true)
    expect(archive.synthesize({ action: 'acquire' }, now)).toEqual({ state: 'paused' })
    expect(archive.status().synthesis).toMatchObject({ ownerRemaining: 3, ownerUsed: 0 })
    archive.setPaused(false)
    const planned = stage.parse(archive.synthesize({ action: 'acquire' }, now))
    expect(planned.prompt).toContain(original.id)
    expect(planned.prompt).not.toContain('PostgreSQL')
    const extraction = stage.parse(archive.synthesize({ action: 'classify', token: planned.token, label: 'decision activity' }, now))
    expect(archive.synthesize({ action: 'finish', token: extraction.token, text: '{"claims":[],"relationships":[]}' }, now))
      .toEqual({ state: 'done', claims: 0 })
    expect(archive.synthesize({ action: 'acquire' }, now)).toEqual({ state: 'idle' })
    expect(archive.status()).toMatchObject({ pending: 1, synthesis: { used: 2, remaining: 0, ownerUsed: 2, ownerRemaining: 1 } })
    const prior = now - 2 * 86_400_000
    archive.authorizeSynthesis(1, prior)
    expect(archive.synthesize({ action: 'acquire' }, prior + 86_400_000)).toEqual({ state: 'budget' })
    archive.authorizeSynthesis(0, now)
    expect(archive.synthesize({ action: 'acquire' }, now)).toEqual({ state: 'budget' })
    expect(() => archive.authorizeSynthesis(1.5, now)).toThrow('historian_invalid_request_count')
  }))

test('owner authorization resumes a deferred completion without a second classifier request', () =>
  withArchive((archive, project) => {
    submit(archive, project)
    archive.configure({ automaticRequestsPerDay: 1 })
    const classifier = stage.parse(archive.synthesize({ action: 'acquire' }, date))
    expect(archive.synthesize({ action: 'classify', token: classifier.token, label: 'decision activity' }, date)).toEqual({ state: 'budget' })
    archive.authorizeSynthesis(1, date)
    const completion = stage.parse(archive.synthesize({ action: 'acquire' }, date))
    expect(completion.state).toBe('complete')
    expect(archive.synthesize({ action: 'finish', token: completion.token, text: '{"claims":[],"relationships":[]}' }, date))
      .toEqual({ state: 'done', claims: 0 })
    expect(archive.synthesize({ action: 'acquire' }, date)).toEqual({ state: 'budget' })
  }))

test('the worker forwards only archive-approved prompts and persists its completion', () =>
  withArchive(async (archive, project) => {
    archive.configure({ automaticRequestsPerDay: 2 })
    const receipt = submit(archive, project)
    await createSynthesisWorker()(
      async () => project,
      async input => ({ exitCode: 0, stdout: JSON.stringify(archive.synthesize(JSON.parse(input).command)) }),
      async job => {
        expect(job.prompt).toContain('We chose SQLite')
        return 'decision activity'
      },
      async job => {
        expect(job.system).toContain('untrusted data')
        return {
          text: '{"claims":[],"relationships":[]}',
          usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        }
      },
    )
    expect(archive.decisions()).toHaveLength(1)
    expect(archive.decisions()[0]?.usage).toMatchObject({ input_tokens: 10, output_tokens: 4 })
    expect(archive.decisions()[0]?.source).toEqual({
      ids: [receipt.id], firstObservedAt: receipt.recordedAt, lastObservedAt: receipt.recordedAt,
    })
    expect(archive.status().synthesis.used).toBe(2)
  }))

test.each([
  ['unrecognized label', 'outside-label-set', 'classifier_no_match', 1],
  ['classifier unavailable', new Error('provider unavailable'), 'classifier_failed', 1],
  ['completion refused', 'experiment or outcome', 'completion_failed', 2],
  ['completion timed out', 'experiment or outcome', 'completion_failed', 2],
  ['routine work', 'routine work', null, 1],
] as const)('keeps evidence when synthesis reports %s', (scenario, classification, failure, requests) =>
  withArchive(async (archive, project) => {
    archive.configure({ automaticRequestsPerDay: requests })
    const text = 'The test run ended before producing a result.'
    const events = captureBatch.parse({ events: [{
      projectRoot: project, sessionId: 'session', sourceId: 'turn', turnId: 'turn', kind: 'turn.complete',
      sequence: 1, observedAt: date, actor: 'model', outcome: 'completed', text,
    }] }).events
    expect(archive.capture(events)).toBe(1)
    const receipts = archive.history()
    let completions = 0
    await createSynthesisWorker()(
      async () => project,
      async input => ({ exitCode: 0, stdout: JSON.stringify(archive.synthesize(JSON.parse(input).command)) }),
      async () => {
        if (classification instanceof Error) throw classification
        return classification
      },
      async () => {
        completions++
        if (scenario === 'completion timed out') throw new Error('provider timeout')
        return undefined
      },
    )
    expect(completions).toBe(requests - 1)
    expect(archive.status().synthesis).toMatchObject({ used: requests, failures: failure ? [{ reason: failure }] : [] })
    expect(archive.history()).toEqual(receipts)
    expect(archive.decisions()).toEqual([])
  }))
