import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { evidencePath, excerpt } from '../plugin/hooks/capture-policy'
import { openArchive } from '../source/archive'
import { archiveFilename } from '../source/archive-storage'
import { captureBatch } from '../source/capture-record'
import { resolveProject } from '../source/project-identity'
import { createSynthesisWorker } from '../plugin/hooks/synthesis-worker'
import { createCapture } from '../plugin/hooks/capture'
import { z } from 'zod'

test('capture policy excludes credentials, credential paths and partial UTF-8', () => {
  const text = [
    'We chose SQLite.',
    'API_KEY="fixture-value with spaces"',
    'use https://owner:fixture-password@example.invalid/api',
    'Authorization: Bearer fixture-auth-token',
    'fetch ghp_fixturecredentialsabcdef0123456',
    '-----BEGIN PRIVATE KEY-----\nfixture-private-pem\n-----END PRIVATE KEY-----',
    'see config/.env and .ssh/id_ed25519',
  ].join('\n')
  const cleaned = excerpt(text)
  for (const sensitive of [
    'fixture-value', 'fixture-password', 'fixture-auth-token', 'fixturecredentials',
    'fixture-private-pem', 'config/.env', 'id_ed25519',
  ]) expect(cleaned).not.toContain(sensitive)
  expect(cleaned).toContain('We chose SQLite.')
  expect(excerpt('AB🛰C', 4)).toBe('AB')
  expect(excerpt('á'.repeat(2000)).length).toBe(1024)
  expect(evidencePath('/work', '/work/src/app.ts')).toBe('src/app.ts')
  for (const path of [
    '/work/.env.production', 'nested/secrets.json', '/other/src/app.ts', '../escape', 'line\nbreak', 'path\\file',
    'historian-exports/history.md', '.git/config',
  ]) expect(evidencePath('/work', path)).toBeUndefined()
})

test('keeps cited review evidence across an invalid event and an unacknowledged write', async () => {
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'historian-review-capture-')))
  const data = join(projectRoot, 'archive')
  const host = resolve('source/capture-writer.ts')
  const session = { projectRoot, sessionId: 'review-session' }
  const capture = createCapture()
  capture.enqueue(session, { kind: 'turn.start', actor: 'user', sourceId: 'opening', turnId: 'review-turn',
    text: 'Add a merge guard that checks review state.' })
  capture.enqueue(session, { kind: 'tool.call', actor: 'tool', sourceId: 'verified', turnId: 'review-turn',
    tool: 'test', outcome: 'success' })
  capture.enqueue(session, { kind: 'turn.complete', actor: 'model', sourceId: 'outcome', turnId: 'review-turn',
    outcome: 'completed', text: 'The guard rejects an unresolved review thread.' })
  let attempts = 0
  try {
    async function writer(input: string) {
      const batch = JSON.parse(input)
      batch.events.splice(1, 0, { ...session, kind: 'tool.call', actor: 'tool', sourceId: 'bad-duration',
        observedAt: Date.now(), sequence: 99, durationMs: -1, text: 'fixture-invalid-private-body' })
      const written = Bun.spawnSync(['bun', host], {
        cwd: projectRoot, env: { ...process.env, HISTORIAN_DATA_DIRECTORY: data, HISTORIAN_CAPTURE_MODE: 'mod' },
        stdin: Buffer.from(JSON.stringify(batch)),
      })
      expect(written.exitCode, written.stderr.toString()).toBe(0)
      expect(written.stderr.toString()).toBe('')
      return { exitCode: attempts++ === 0 ? 1 : 0 }
    }
    await capture.flush(writer)
    await capture.flush(writer)
    expect(attempts).toBe(2)
    const archive = openArchive(data, resolveProject(projectRoot, data))
    using _cleanup = { [Symbol.dispose]: archive.close }
    const history = archive.history()
    expect(history.map(({ receipt }) => 'sourceId' in receipt && receipt.sourceId)).toEqual(['opening', 'verified', 'outcome'])
    const status = archive.status()
    expect(status).toMatchObject({ observations: 3, pending: 1, lost: 1, captureLosses: [{
      session: session.sessionId, kind: 'tool.call', sourceId: 'bad-duration', reason: 'invalid_event',
    }] })
    expect(JSON.stringify({ history, status })).not.toContain('fixture-invalid-private-body')
    const evidenceIds = history.map(row => row.receipt.id)
    const review = archive.recordProcessReview(archive.bind({ ...session, toolUseId: 'save-review', operation: 'record_process_review' }), {
      scope: { session: session.sessionId },
      findings: [{ stage: 'code-review', kind: 'observation', text: 'The guard refuses unresolved reviews.', evidenceIds }],
      gaps: [], proposals: [], assessments: [],
    })
    expect(archive.pane({ limit: 5, offset: 0 }, false, undefined, { action: 'read', reviewId: review.id }))
      .toMatchObject({ review: { findings: [{ evidenceIds }] } })
  } finally {
    rmSync(projectRoot, { recursive: true, force: true })
  }
})

test('preserves review evidence and the closing boundary when the final batch fills', async () => {
  const capture = createCapture()
  const session = { projectRoot: '/project', sessionId: 'review-session' }
  capture.enqueue(session, { kind: 'turn.start', actor: 'user', sourceId: 'opening' })
  capture.enqueue(session, { kind: 'tool.call', actor: 'tool', sourceId: 'verified', tool: 'test', outcome: 'success' })
  capture.enqueue(session, { kind: 'turn.complete', actor: 'model', sourceId: 'outcome' })
  for (let index = 0; index < 16; index++) {
    capture.enqueue(session, { kind: 'tool.call', actor: 'tool', sourceId: `edit-${index}`, tool: 'Edit' })
  }
  let calls = 0
  await capture.finish(session, { kind: 'session.end', actor: 'host', sourceId: 'close' }, async input => {
    const batch = captureBatch.parse(JSON.parse(input))
    expect(batch.events.map(event => event.sourceId)).toEqual([
      'opening', 'verified', 'outcome', ...Array.from({ length: 12 }, (_, index) => `edit-${index + 4}`), 'close',
    ])
    expect(batch.losses).toEqual(Array.from({ length: 4 }, (_, index) => ({
      ...session, kind: 'tool.call', sourceId: `edit-${index}`, reason: 'shutdown_limit',
    })))
    calls++
    return { exitCode: 0 }
  }, true)
  expect(calls).toBe(1)
})

test('writer deduplicates replay, stores per-agent sequence, rejects unallowlisted fields and honors pause', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'historian-capture-')))
  const projectRoot = join(directory, 'project')
  const data = join(directory, 'archive')
  mkdirSync(projectRoot)
  const host = resolve('source/capture-writer.ts')
  const environment = { ...process.env, HISTORIAN_DATA_DIRECTORY: data }
  const session = { projectRoot, sessionId: 'main-session', observedAt: Date.now(), actor: 'host' }
  const payload = {
    events: [
      { ...session, kind: 'session.start', sourceId: 'start64', sequence: 1, outcome: 'startup' },
      { ...session, kind: 'turn.start', sourceId: 'turn-a', turnId: 'turn-a', sequence: 2, actor: 'user', text: 'API_KEY=fixture-not-retained' },
      { ...session, kind: 'agent.spawn', sourceId: 'spawn', turnId: 'turn-a', sequence: 3, outcome: 'spawned', relatedAgentId: 'sub' },
      { ...session, kind: 'turn.start', sourceId: 'turn-b', turnId: 'turn-b', sequence: 4, actor: 'agent', agentId: 'sub' },
      { ...session, kind: 'tool.call', sourceId: 'edit', turnId: 'turn-a', sequence: 5, actor: 'tool', tool: 'Edit', path: 'src/store.ts', outcome: 'success' },
      { ...session, kind: 'tool.call', sourceId: 'test1', turnId: 'turn-b', sequence: 6, actor: 'tool', agentId: 'sub', tool: 'test', outcome: 'error', stdout: 'must-be-absent' },
      { ...session, kind: 'tool.call', sourceId: 'test2', turnId: 'turn-b', sequence: 7, actor: 'tool', agentId: 'sub', tool: 'test', outcome: 'success' },
      { ...session, kind: 'session.compact', sourceId: 'compact1', sequence: 8, outcome: 'auto' },
      { ...session, kind: 'session.compact', sourceId: 'compact2', sequence: 9, outcome: 'compacted' },
      { ...session, kind: 'session.stop', sourceId: 'interrupt', turnId: 'turn-a', sequence: 10, outcome: 'interrupted' },
      { ...session, kind: 'turn.complete', sourceId: 'turn-a', turnId: 'turn-a', sequence: 11, outcome: 'aborted', text: 'Aborted turn summary' },
      { ...session, kind: 'turn.complete', sourceId: 'turn-b', turnId: 'turn-b', sequence: 12, agentId: 'sub', outcome: 'completed', text: 'We chose SQLite.' },
      { ...session, kind: 'session.end', sourceId: 'end', sequence: 13, outcome: 'resume' },
      { ...session, kind: 'session.start', sourceId: 'inferred-start', sequence: 14, outcome: 'missing_start' },
      { ...session, kind: 'turn.start', sourceId: 'resumed', turnId: 'resumed', sequence: 15, text: 'Resume checking the archive.' },
    ],
    gaps: [{ projectRoot, sessionId: session.sessionId, dropped: 2 }],
  }
  function run(input: unknown) {
    return Bun.spawnSync(['bun', host], {
      cwd: projectRoot, env: environment,
      stdin: input === undefined ? 'ignore' : Buffer.from(JSON.stringify(input)),
      stdout: 'pipe', stderr: 'pipe',
    })
  }
  try {
    const result = run(payload)
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(result.stdout.toString()).toBe('')
    const identity = resolveProject(projectRoot)
    {
      using captured = new Database(archiveFilename(data, identity.archiveId), { readonly: true })
      expect(captured.query('PRAGMA user_version').get()).toEqual({ user_version: 2 })
      expect(captured.query("SELECT name FROM sqlite_schema WHERE name = 'synthesis_result'").get()).toBeNull()
      expect(captured.query('SELECT count(*) AS count FROM observations').get()).toEqual({ count: payload.events.length })
    }
    const archive = openArchive(data, identity)
    using _cleanup = { [Symbol.dispose]: archive.close }
    const { events } = captureBatch.parse(payload)
    expect(archive.capture(events)).toBe(0)
    using database = new Database(archiveFilename(data, identity.archiveId), { readonly: true })
    const rows = database.query<{ result: string }, []>('SELECT result FROM observations ORDER BY rowid').all()
    expect(rows).toHaveLength(payload.events.length)
    const receipts = rows.map(row => JSON.parse(row.result))
    expect(receipts.map(({ sourceId, sequence, agentId, outcome, path }) => [sourceId, sequence, agentId ?? null, outcome ?? null, path ?? null]))
      .toEqual(events.map(event => [event.sourceId, event.sequence, event.agentId ?? null, event.outcome ?? null, event.path ?? null]))
    const serialized = JSON.stringify(rows)
    expect(serialized).not.toContain('fixture-not-retained')
    expect(serialized).not.toContain('must-be-absent')
    expect(serialized).toContain('[redacted]')
    expect(database.query('SELECT count(*) AS count FROM synthesis_jobs').get()).toEqual({ count: 1 })
    const readBinding = archive.bind({ projectRoot, sessionId: 'reader', toolUseId: 'search', operation: 'search_history' })
    expect(archive.read('search_history', readBinding, { query: 'test' })).toMatchObject({
      matches: [{ excerpt: 'test · success' }, { excerpt: 'test · error' }],
    })
    archive.configure({ excerptBytes: 8, excludedPaths: ['private'], automaticRequestsPerDay: 0 })
    archive.configure({ excerptBytes: 10 })
    expect(archive.status().capture).toMatchObject({ excerptBytes: 10, excludedPaths: ['private'], automaticRequestsPerDay: 0 })
    const extra = captureBatch.parse({ events: [
      { ...session, kind: 'tool.call', sourceId: 'excluded', tool: 'Edit', path: 'private/config.json', sequence: 16 },
      { ...session, kind: 'turn.start', sourceId: 'bounded', text: 'bounded excerpt', sequence: 17 },
    ] }).events
    expect(archive.capture(extra)).toBe(1)
    expect(archive.history().at(-1)?.receipt).toMatchObject({ sourceId: 'bounded', text: 'bounded ex' })
    archive.setPaused(true)
    expect(archive.capture(events)).toBe(0)
    expect(archive.status()).toMatchObject({ lost: 2, pending: 1, paused: true, observations: payload.events.length + 1 })
    const invalid = run({ events: [{ ...session, kind: 'invalid-secret-in-schema' }] })
    expect(invalid.exitCode).toBe(1)
    expect(invalid.stderr.toString().trim()).toBe('historian_capture_write_failed')
    archive.setPaused(false)
    archive.configure({ automaticRequestsPerDay: 2 })
    const modelStage = z.object({ token: z.uuid(), prompt: z.string() })
    const lease = modelStage.parse(archive.synthesize({ action: 'acquire' }))
    const inputs = z.array(z.object({ id: z.uuid(), actor: z.string(), text: z.string() })).parse(JSON.parse(lease.prompt))
    const toolOutcomes = inputs.filter(item => item.actor === 'tool' && item.text.startsWith('test'))
    expect(toolOutcomes.map(item => item.text)).toEqual(['test · success', 'test · error'])
    expect(lease.prompt).not.toContain('must-be-absent')
    const completion = modelStage.parse(archive.synthesize({ action: 'classify', token: lease.token, label: 'experiment or outcome' }))
    expect(archive.synthesize({ action: 'finish', token: completion.token, text: JSON.stringify({
      claims: [{ key: 'verification', topic: 'Verification', statement: 'An observed test error preceded an observed success.',
        status: 'outcome', attribution: 'tool', confidence: 'explicit',
        evidence: toolOutcomes.map(item => ({ evidenceId: item.id, quote: item.text })), rationale: null }],
      relationships: [],
    }) })).toEqual({ state: 'done', claims: 1 })
    const lookup = archive.bind({ projectRoot, sessionId: 'reader', toolUseId: 'lookup', operation: 'get_history' })
    const claimAnchor = receipts.find(receipt => receipt.sourceId === 'turn-b' && receipt.kind === 'turn.complete')
    expect(archive.read('get_history', lookup, { id: claimAnchor.id + ':verification' })).toMatchObject({
      evidence: toolOutcomes.map(item => ({ id: item.id, text: item.text })),
      relationships: [],
    })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a capture fixture keeps excluded input out of storage, diagnostics, model requests and exports', async () => {
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'historian-privacy-')))
  const data = join(projectRoot, 'archive')
  const identity = resolveProject(projectRoot)
  const archive = openArchive(data, identity)
  try {
    archive.configure({ excludedPaths: ['private-work'], excerptBytes: 1024, automaticRequestsPerDay: 2 })
    const secrets = ['fixture-api-secret', 'fixture-url-password', 'fixture-pem-secret', 'fixture-private-file', 'fixture-raw-stdout', 'fixture-thinking', 'fixture-large-tail']
    const context = { projectRoot, sessionId: 'privacy-session', observedAt: Date.now(), turnId: 'main-turn', agentId: 'subagent-1' }
    const visible = 'We chose SQLite for portable history.'
    const payload = { events: [
      { ...context, sourceId: 'main', sequence: 1, kind: 'turn.start', actor: 'user', agentId: undefined, text: 'Test archive storage.' },
      { ...context, sourceId: 'tool', sequence: 2, kind: 'tool.call', actor: 'tool', tool: 'test', outcome: 'error', stdout: secrets[4].repeat(4096) },
      { ...context, sourceId: 'passing-test', sequence: 5, kind: 'tool.call', actor: 'tool', tool: 'test', outcome: 'success' },
      { ...context, sourceId: 'commit', sequence: 6, kind: 'tool.call', actor: 'tool', tool: 'git', outcome: 'success' },
      { ...context, sourceId: 'excluded', sequence: 3, kind: 'tool.call', actor: 'tool', tool: 'Write', path: 'private-work/fixture-private-file' },
      { ...context, sourceId: 'subagent', sequence: 4, kind: 'turn.complete', actor: 'agent', outcome: 'completed', thinking: secrets[5], text: [
        visible, 'API_KEY=' + secrets[0], 'https://owner:' + secrets[1] + '@example.invalid',
        '-----BEGIN PRIVATE KEY-----\n' + secrets[2] + '\n-----END PRIVATE KEY-----',
        '.ssh/' + secrets[3], 'private-work/design.md', 'x'.repeat(2048), secrets[6],
      ].join('\n') },
    ] }
    const writer = Bun.spawnSync([process.execPath, resolve('source/capture-writer.ts')], {
      env: { ...process.env, HISTORIAN_DATA_DIRECTORY: data }, stdin: Buffer.from(JSON.stringify(payload)), stdout: 'pipe', stderr: 'pipe',
    })
    expect(writer.exitCode).toBe(0)
    expect(writer.stdout.toString() + writer.stderr.toString()).toBe('')
    const prompts: string[] = []
    const dispatch = async (input: string) => ({ exitCode: 0, stdout: JSON.stringify(archive.synthesize(JSON.parse(input).command)) })
    const run = createSynthesisWorker()
    const classify = async (job: { prompt: string }) => {
      prompts.push(job.prompt)
      return 'decision activity'
    }
    const complete = async (job: { prompt: string }) => {
      prompts.push(job.prompt)
      return { text: '{"claims":[],"relationships":[]}' }
    }
    archive.setPaused(true)
    expect(archive.capture(captureBatch.parse({ events: [{ ...payload.events[0], sourceId: 'paused-source' }] }).events)).toBe(0)
    await run(async () => projectRoot, dispatch, classify, complete)
    expect(prompts).toEqual([])
    expect(archive.status().synthesis.used).toBe(0)
    archive.setPaused(false)
    await run(async () => projectRoot, dispatch, classify, complete)
    expect(prompts).toHaveLength(2)
    expect(prompts.every(prompt => prompt.includes(visible))).toBe(true)
    expect(archive.status()).toMatchObject({ observations: 5, pending: 0, synthesis: { used: 2 } })
    const rows = JSON.stringify(archive.history())
    const database = archiveFilename(data, identity.archiveId)
    const archiveBytes = readFileSync(database).toString('utf8') + readFileSync(database + '-wal').toString('utf8')
    const token = archive.bind({ projectRoot, sessionId: 'privacy-session', toolUseId: 'export', operation: 'generate_artifact' })
    const bundle = z.object({ path: z.string() }).parse(archive.artifact(token, {}))
    const outputs = ['history.json', 'index.html', 'history.md', 'manifest.json'].map(file => readFileSync(join(bundle.path, file), 'utf8'))
    for (const secret of secrets) {
      for (const sink of [rows, archiveBytes, ...prompts, ...outputs]) expect(sink).not.toContain(secret)
    }
    for (const sink of [rows, ...prompts, ...outputs]) expect(sink).not.toContain('private-work')
    expect(outputs[0]).toContain('subagent-1')
    expect(outputs[1]).toContain('test · error')
    expect(outputs[1]).toContain('subagent-1</h3>')
    const timeline = outputs[1].split('<section id="timeline">')[1].split('<section id="graph">')[0]
    expect(timeline.indexOf('test · error')).toBeLessThan(timeline.indexOf('test · success'))
    expect(timeline.indexOf('test · success')).toBeLessThan(timeline.indexOf('git · success'))
    expect(JSON.parse(outputs[0]).edges).toEqual([])
  } finally {
    archive.close()
    rmSync(projectRoot, { force: true, recursive: true })
  }
})
