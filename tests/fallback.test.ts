import { ownerTool } from './owner-tool.ts'
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { encode } from 'jpeg-js'
import { openArchive, operation } from '../source/archive'
import type { z } from 'zod'
import { codexExecutionExit } from '../source/codex-execution'
import { fallbackEvidence } from '../source/fallback-capture'
import { resolveProject } from '../source/project-identity'

const host = resolve('source/host.ts')
const writer = resolve('source/capture-writer.ts')

test('pane settings govern Claude Mod and Codex capture in the same archive', () => {
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'historian-policy-')))
  const data = join(projectRoot, 'data')
  const environment = { ...process.env, HISTORIAN_DATA_DIRECTORY: data, HISTORIAN_CAPTURE_MODE: 'mod' }
  function run(args: string[], input?: unknown) {
    const result = Bun.spawnSync([process.execPath, host, ...args], {
      cwd: projectRoot, env: environment, stdin: input === undefined ? 'ignore' : Buffer.from(JSON.stringify(input)),
    })
    return { exitCode: result.exitCode, output: result.stdout.toString(), error: result.stderr.toString() }
  }
  function read(args: string[], input?: unknown) {
    const result = run(args, input)
    expect(result.exitCode, result.error).toBe(0)
    return result.output ? JSON.parse(result.output) : undefined
  }
  function capture(tag: string) {
    read(['capture'], { events: [
      { kind: 'turn.complete', projectRoot, sessionId: 'claude', sourceId: tag, observedAt: 1, sequence: 1, actor: 'model', outcome: 'completed', text: 'Claude evidence' },
      { kind: 'tool.call', projectRoot, sessionId: 'claude', sourceId: tag, observedAt: 1, sequence: 2, actor: 'tool', tool: 'Edit', path: 'private/note.md' },
    ] })
    const hook = { cwd: projectRoot, session_id: 'codex-host', turn_id: tag, tool_use_id: tag }
    read(['capture', 'hook', 'codex'], { ...hook, hook_event_name: 'UserPromptSubmit', prompt: 'Codex evidence' })
    read(['capture', 'hook', 'codex'], { ...hook, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: 'private/note.md' } })
  }
  try {
    const request = { projectRoot, decisionsOnly: false, filters: { offset: 0, limit: 5 } }
    const initial = read(['pane'], { ...request, settings: { action: 'read' } })
    expect(initial.policy).toMatchObject({ automaticRequestsPerDay: 0, excludedPaths: [] })
    expect(read(['synthesize'], { projectRoot, command: { action: 'acquire' } })).toEqual({ state: 'budget' })
    const policy = { excerptBytes: 5, excludedPaths: ['private'] }
    const configure = { ...request, settings: { action: 'configure', policy } }
    expect(run(['pane'], configure).exitCode).toBe(1)
    expect(run(['pane'], { ...configure, archiveId: 'wrong-archive' }).exitCode).toBe(1)
    const pane = (settings: object) => read(['pane'], { ...request, archiveId: initial.archiveId, settings })
    expect(pane(configure.settings).policy).toMatchObject({ ...policy, automaticRequestsPerDay: 0 })
    expect(pane({ action: 'pause', paused: true }).coverage.paused).toBe(true)
    capture('paused-turn')
    expect(read(['manage', 'status'])).toMatchObject({ archiveId: initial.archiveId, paused: true, observations: 0 })
    expect(pane({ action: 'pause', paused: false }).coverage.paused).toBe(false)
    capture('recorded-turn')
    expect(read(['manage', 'history']).map((row: { receipt: object }) => row.receipt)).toMatchObject([
      { sessionId: 'claude', text: 'Claud' }, { sessionId: 'codex:codex-host', text: 'Codex' },
    ])
    expect(read(['synthesize'], { projectRoot, command: { action: 'acquire' } })).toEqual({ state: 'budget' })
    expect(pane({ action: 'configure', policy: { automaticRequestsPerDay: 2 } }).policy)
      .toMatchObject({ ...policy, automaticRequestsPerDay: 2 })
    expect(read(['manage', 'status'])).toMatchObject({ archiveId: initial.archiveId, capture: { ...policy, automaticRequestsPerDay: 2 } })
    expect(read(['synthesize'], { projectRoot, command: { action: 'acquire' } })).toMatchObject({ state: 'classify' })
  } finally {
    rmSync(projectRoot, { recursive: true, force: true })
  }
})

test('Codex execution outcomes require one terminal event with the exact thread, turn, and call IDs', () => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'historian-codex-exit-')))
  const codexDirectory = join(fixture, 'codex')
  const sessions = join(codexDirectory, 'sessions')
  const filename = 'rollout-2026-11-25T10-32-59-thread.jsonl'
  const path = join(sessions, filename)
  const session = { type: 'session_meta', payload: { id: 'thread' } }
  const completion = (thread_id: string, turn_id: string, id: string, exit_code: unknown, status: string) => ({
    type: 'event_msg', payload: { type: 'item_completed', thread_id, turn_id,
      item: { type: 'CommandExecution', id, exit_code, status, aggregated_output: 'private output' } },
  })
  const exact = completion('thread', 'turn', 'exec-call', 7, 'failed')
  const other = completion('thread', 'other-turn', 'exec-call', 0, 'completed')
  const write = (...rows: unknown[]) => writeFileSync(path, [session, ...rows].map(row => JSON.stringify(row)).join('\n') + '\n')
  const lookup = (file = path) => codexExecutionExit(file, 'thread', 'turn', 'exec-call', codexDirectory)
  mkdirSync(sessions, { recursive: true })
  try {
    write(other, completion('other-thread', 'turn', 'exec-call', 0, 'completed'), exact,
      completion('thread', 'turn', 'different-call', 0, 'completed'))
    expect(lookup()).toBe(7)
    const capture = Bun.spawnSync([process.execPath, writer, 'hook', 'codex'], {
      cwd: fixture, env: { ...process.env, CODEX_HOME: codexDirectory, HISTORIAN_DATA_DIRECTORY: join(fixture, 'archive'), HISTORIAN_CAPTURE_MODE: 'mod' },
      stdin: Buffer.from(JSON.stringify({ cwd: fixture, session_id: 'thread', turn_id: 'turn', tool_use_id: 'exec-call',
        transcript_path: path, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'bun test' } })),
    })
    expect(capture.exitCode, capture.stderr.toString()).toBe(0)
    const archive = openArchive(join(fixture, 'archive'), resolveProject(fixture))
    using _cleanup = { [Symbol.dispose]: archive.close }
    expect(archive.history()).toMatchObject([{ receipt: { exitCode: 7, outcome: 'error', sourceId: 'exec-call' } }])
    expect(JSON.stringify(archive.history())).not.toContain('private output')

    write(completion('thread', 'turn', 'exec-call', 0, 'completed'))
    expect(lookup()).toBe(0)
    write(other)
    expect(lookup()).toBeUndefined()
    write(exact, exact)
    expect(lookup()).toBeUndefined()
    write(completion('thread', 'turn', 'exec-call', 7, 'completed'))
    expect(lookup()).toBeUndefined()
    write(completion('thread', 'turn', 'exec-call', '7', 'failed'))
    expect(lookup()).toBeUndefined()
    writeFileSync(path, JSON.stringify(session) + '\n' + JSON.stringify(exact))
    expect(lookup()).toBeUndefined()
    writeFileSync(path, JSON.stringify({ ...session, payload: { id: 'other-thread' } }) + '\n' + JSON.stringify(exact) + '\n')
    expect(lookup()).toBeUndefined()
    const outside = join(fixture, filename)
    writeFileSync(outside, JSON.stringify(session) + '\n' + JSON.stringify(exact) + '\n')
    const alias = join(sessions, 'rollout-alias-thread.jsonl')
    symlinkSync(outside, alias)
    expect(lookup(outside)).toBeUndefined()
    expect(lookup(alias)).toBeUndefined()
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

test('Codex records only outcomes supported by the tool response', () => {
  const call = { cwd: '/project', session_id: 'session', hook_event_name: 'PostToolUse', tool_use_id: 'call' }
  const patchSummary = 'Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess. Updated the following files:\nM private-fixture.ts\n'
  const shell = { ...call, tool_name: 'Bash', tool_input: { command: 'bun test' } }
  const patch = { ...call, tool_name: 'apply_patch' }
  const cases = [
    [shell, { exit_code: 0, output: 'private stdout' }, 'success'],
    [shell, { exit_code: 7, output: 'private stdout' }, 'error'],
    [shell, { is_error: true }, 'error'],
    [shell, { is_error: false }, 'success'],
    [shell, { exit_code: 0, is_error: true }, 'error'],
    [shell, { exit_code: 7, is_error: false }, 'error'],
    [shell, { exit_code: 0.5 }, 'unknown'],
    [shell, { exit_code: '0' }, 'unknown'],
    [shell, undefined, 'unknown'],
    [shell, '', 'unknown'],
    [shell, 'HISTORIAN_EXIT_PROBE\n', 'unknown'],
    [shell, 'Process exited with code 0\nOutput:\n', 'unknown'],
    [shell, '{"exit_code":0}', 'unknown'],
    [shell, patchSummary, 'unknown'],
    [patch, patchSummary, 'success'],
    [patch, 'Success. Updated the following files:\nM private-fixture.ts\n', 'unknown'],
    [patch, 'Exit code: 0\nWall time: 0 seconds\n', 'unknown'],
    [patch, 'Error: patch could not be applied', 'unknown'],
  ] as const
  for (const [event, tool_response, outcome] of cases) {
    const evidence = fallbackEvidence('codex', { ...event, tool_response })
    expect(evidence).toMatchObject({ kind: 'tool.call', outcome })
    expect(JSON.stringify(evidence)).not.toMatch(/private|HISTORIAN_EXIT_PROBE/)
  }
})

test('shell capture recognizes project verification without attributing results from other commands', () => {
  const call = { cwd: '/project with spaces', session_id: 'session', hook_event_name: 'PostToolUse', tool_name: 'Bash' }
  for (const [command, exit_code, expected] of [
    ["cd '/project with spaces' && npm run check:drafts -- planning/setup", 0, { tool: 'test', outcome: 'success', exitCode: 0 }],
    ["cd '/project with spaces' && npm run check && printf 'done'", 0, { tool: 'test', outcome: 'unknown' }],
    ['cd ./packages && npm run check', 1, { tool: 'test', outcome: 'unknown' }],
    ["cd '/somewhere else' && npm test", 0, undefined],
    ['cd - && npm test', 0, undefined],
    ['cd packages && npm test', 0, undefined],
    ["echo 'npm run check' && true", 0, undefined],
    ["npm run test:readiness -- 'quote && separator' > test.log 2>&1", 1, { tool: 'test', outcome: 'error', exitCode: 1 }],
  ] as const) {
    const evidence = fallbackEvidence('codex', { ...call, tool_input: { command }, tool_response: { exit_code } })
    if (!expected) expect(evidence).toBeUndefined()
    else {
      expect(evidence).toMatchObject(expected)
      expect(evidence?.exitCode).toBe('exitCode' in expected ? expected.exitCode : undefined)
      expect(evidence?.text).toBeUndefined()
    }
  }
  const project = join(process.env.HOME ?? '', 'Developer', 'project')
  const evidence = fallbackEvidence('codex', { ...call, cwd: project,
    tool_input: { command: 'cd ~/Developer/project && npm run format >/dev/null && npm run check' },
    tool_response: { exit_code: 0 },
  })
  expect(evidence).toMatchObject({ tool: 'test', outcome: 'unknown' })
  expect(evidence?.exitCode).toBeUndefined()
})

test('fallback and Mod capture share a clone archive and respect the selected Claude profile', async () => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'historian-fallback-')))
  const checkout = join(fixture, 'checkout')
  const worktree = join(fixture, 'worktree')
  const clone = join(fixture, 'clone')
  const data = join(fixture, 'data')
  const writerBundle = join(fixture, 'capture-writer.js')
  const env = { ...process.env, HISTORIAN_DATA_DIRECTORY: data, GIT_CONFIG_COUNT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  async function run(command: string[], cwd = fixture, mode = 'mod', input?: unknown) {
    const child = Bun.spawn(command, {
      cwd, env: { ...env, HISTORIAN_CAPTURE_MODE: mode },
      stdin: input === undefined ? 'ignore' : Buffer.from(JSON.stringify(input)), stdout: 'ignore', stderr: 'pipe',
    })
    const [exitCode, errors] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(exitCode, errors).toBe(0)
  }
  function mod(mode: string) {
    return run([process.execPath, writerBundle], checkout, mode, { events: [{
      kind: 'turn.complete', outcome: 'completed', sourceId: 'shared-turn', sequence: 1, turnId: 'shared-turn',
      projectRoot: checkout, sessionId: 'same-native-id', observedAt: Date.now(), actor: 'model', text: 'Mod turn.',
    }] })
  }
  function hook(provider: string, cwd: string, mode: string, event: Record<string, unknown>) {
    return run([process.execPath, writerBundle, 'hook', provider], cwd, mode, { cwd, session_id: 'same-native-id', turn_id: 'shared-turn', ...event })
  }
  try {
    await Bun.build({ entrypoints: [writer], target: 'bun', outdir: fixture })
    await run(['git', 'init', '--initial-branch=trunk', checkout])
    await run(['git', '-c', 'user.name=Historian', '-c', 'user.email=historian@example.invalid', 'commit', '--allow-empty', '-m', 'Fixture'], checkout)
    await run(['git', 'worktree', 'add', '-b', 'experiment', worktree], checkout)
    await run(['git', 'clone', checkout, clone])

    const prompt = { hook_event_name: 'UserPromptSubmit', prompt: 'Keep the index local. API_KEY=fixture-secret' }
    await Promise.all([hook('classic', checkout, 'mod', prompt), mod('classic'), hook('codex', checkout, 'manual', prompt)])
    expect(existsSync(data)).toBe(false)
    await Promise.all([mod('mod'), hook('classic', checkout, 'classic', prompt), hook('codex', worktree, 'mod', prompt)])
    const archive = openArchive(data, resolveProject(worktree))
    using _archive = { [Symbol.dispose]: archive.close }
    const isolated = openArchive(data, resolveProject(clone))
    using _isolated = { [Symbol.dispose]: isolated.close }
    const common = { session_id: 'same-native-id', turn_id: 'shared-turn', tool_name: 'Bash', tool_use_id: 'test-call' }
    expect(archive.capture([fallbackEvidence('classic', { ...common, cwd: checkout, ...prompt })!])).toBe(0)
    expect(archive.capture([fallbackEvidence('classic', {
      ...common, cwd: checkout, hook_event_name: 'PostToolUseFailure',
      tool_input: { command: 'bun test fixture-shell-data' }, tool_response: 'fixture-output-data',
    })!, fallbackEvidence('codex', {
      ...common, cwd: worktree, hook_event_name: 'PostToolUse',
      tool_input: { command: 'bun test' }, tool_response: 'ambiguous output',
    })!])).toBe(2)
    expect(isolated.capture([fallbackEvidence('codex', { ...common, cwd: clone, ...prompt })!])).toBe(1)
    const status = archive.status()
    expect(status).toMatchObject({ observations: 5, pending: 1 })
    expect(archive.captureSessions()).toEqual(expect.arrayContaining([
      { mode: 'mod', session: 'same-native-id', kinds: ['turn.complete'] },
      { mode: 'classic', session: 'classic:same-native-id', kinds: ['tool.call', 'turn.start'] },
      { mode: 'codex', session: 'codex:same-native-id', kinds: ['tool.call', 'turn.start'] },
    ]))
    expect(resolveProject(checkout).archiveId).toBe(status.archiveId)
    expect(isolated.status()).toMatchObject({ observations: 1, pending: 0 })
    expect(isolated.status().archiveId).not.toBe(status.archiveId)
    const rows = archive.history()
    const history = JSON.stringify(rows)
    expect(history).toContain('[redacted]')
    for (const privateValue of ['fixture-secret', 'fixture-shell-data', 'fixture-output-data', 'ambiguous output']) {
      expect(history).not.toContain(privateValue)
    }
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ receipt: expect.objectContaining({ captureMode: 'classic', tool: 'test', outcome: 'error' }) }),
      expect.objectContaining({ receipt: expect.objectContaining({ captureMode: 'codex', tool: 'test', outcome: 'unknown', worktreeRoot: worktree }) }),
    ]))

  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

function localArchiveFixture() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'historian-local-')))
  const env = { ...process.env, HISTORIAN_DATA_DIRECTORY: join(directory, 'archive'), HISTORIAN_CAPTURE_MODE: 'manual' }
  const archive = openArchive(env.HISTORIAN_DATA_DIRECTORY, resolveProject(directory))
  const bind = (tool: z.infer<typeof operation>) => archive.bind({
    projectRoot: directory, sessionId: 'test-reader', toolUseId: crypto.randomUUID(), operation: tool,
  })
  const local = (name: string, input: Record<string, unknown> = {}) => ownerTool([process.execPath, host], directory, env, name, input)
  return { directory, local, archive, bind, close: () => {
    archive.close()
    rmSync(directory, { recursive: true, force: true })
  } }
}

test('owner-only commands record a note and screenshot and publish an offline history', async () => {
  const { directory, local, archive, bind, close } = localArchiveFixture()
  try {
    const note = await local('record_note', { text: 'Keep the index local.', kind: 'decision' })
    writeFileSync(join(directory, 'proof.jpg'), encode({ width: 1, height: 1, data: Buffer.from([0, 0, 0, 255]) }).data)
    const image = await local('save_image', { path: 'proof.jpg', sourceKind: 'screenshot', anchor: note.id, caption: 'Local index' })
    const evidence = archive.read('get_history', bind('get_history'), { id: image.id })
    expect(evidence).toMatchObject({ provenance: { actor: 'user', captureMode: 'manual', session: 'local-owner' } })
    const published = await local('generate_artifact', { includeImages: true })
    const html = readFileSync(join(String(published.path), 'index.html'), 'utf8')
    expect(String(published.path)).toStartWith(join(directory, 'archive', 'projects'))
    expect(existsSync(join(directory, 'historian-exports'))).toBe(false)
    expect(html).toContain('Keep the index local.')
    expect(html).toContain('<dt>Recorder</dt><dd>manual</dd>')
    expect(archive.status().pending).toBe(0)
  } finally {
    close()
  }
})

test('a local process review can save an experiment and retrieve its success measure with outcomes', async () => {
  const { local, archive, bind, close } = localArchiveFixture()
  try {
    const note = archive.record('record_note', bind('record_note'), 'Keep the index local.', { metadata: { kind: 'decision' } })
    const review = await local('record_process_review', {
      scope: {}, findings: [{ stage: 'design', kind: 'observation', text: 'The index stayed local.', evidenceIds: [note.id] }],
    })
    const experimentId = 'local-experiment'
    await local('manage_process_review', { action: { action: 'experiment', reviewId: review.id, id: experimentId,
      finding: 0, change: 'Test offline startup.', successMeasure: 'One successful offline start.' } })
    await local('manage_process_review', { action: { action: 'outcome', reviewId: review.id, experimentId, id: 'local-outcome', text: 'One offline start passed.' } })
    expect(archive.read('list_process_experiments', bind('list_process_experiments'), {})).toMatchObject({
      experiments: [expect.objectContaining({ id: experimentId, successMeasure: 'One successful offline start.',
        outcomes: [expect.objectContaining({ id: 'local-outcome' })] })],
    })
  } finally {
    close()
  }
})

test('fresh owner stdio reports verified usage deltas for one project session family after capture exits', async () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'historian-usage-')))
  const data = join(project, 'data')
  const codexHome = join(project, 'codex')
  const storage = join(codexHome, 'sessions')
  const env = { ...process.env, CODEX_HOME: codexHome, HISTORIAN_DATA_DIRECTORY: data, HISTORIAN_CAPTURE_MODE: 'mod' }
  mkdirSync(storage, { recursive: true })
  function emit(thread: string, parent: string | null) {
    const timestamp = '2026-11-30T12:00:00Z'
    const counters = (input: number, cached: number, output: number) =>
      ({ input_tokens: input, cached_input_tokens: cached, output_tokens: output })
    const sample = (total: ReturnType<typeof counters>, last: ReturnType<typeof counters>) =>
      ({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } } })
    const first = sample(counters(10, 2, 3), counters(10, 2, 3))
    const path = join(storage, 'rollout-fixture-' + thread + '.jsonl')
    const inherited = parent ? [
      { type: 'session_meta', payload: { id: parent, cwd: project } },
      { type: 'turn_context', payload: { turn_id: 'tracked', root_turn_id: 'tracked', cwd: project } },
      sample(counters(100, 20, 30), counters(100, 20, 30)),
    ] : []
    writeFileSync(path, [
      { type: 'session_meta', payload: { id: thread, cwd: project, parent_thread_id: parent, model_provider: 'openai',
        ...(parent ? { subagent_history_start_ordinal: inherited.length + 1 } : {}) } },
      ...inherited,
      { type: 'turn_context', payload: { turn_id: parent ? 'child-turn' : 'tracked', root_turn_id: 'tracked',
        cwd: project, model: 'gpt-6-luna', effort: 'low' } },
      first, first, sample(counters(22, 5, 7), counters(12, 3, 4)),
      sample(counters(30, 7, 9), counters(4, 1, 1)), // The cumulative change does not verify this delta.
      { type: 'turn_context', payload: { turn_id: 'different', cwd: project, model: 'gpt-6-luna', effort: 'low' } },
      sample(counters(40, 10, 13), counters(10, 3, 4)),
    ].map(row => JSON.stringify(row)).join('\n') + '\n')
    const hook = parent ? { cwd: project, session_id: parent, turn_id: 'tracked',
      agent_id: thread, agent_transcript_path: path, hook_event_name: 'SubagentStop' } :
      { cwd: project, session_id: thread, turn_id: 'tracked', transcript_path: path,
        hook_event_name: 'Stop', last_assistant_message: 'Finished.' }
    const stdin = Buffer.from(JSON.stringify(hook))
    for (let repeat = 0; repeat < 2; repeat++) {
      const capture = Bun.spawnSync([process.execPath, host, 'capture', 'hook', 'codex'], { cwd: project, env, stdin })
      expect(capture.exitCode, capture.stderr.toString()).toBe(0)
    }
  }
  try {
    emit('root', null)
    emit('child', 'root')
    emit('unrelated', null)
    const call = (session: string, to: number) => ownerTool([process.execPath, host], project, env, 'get_usage', { session, from: 0, to })
    const at = Date.parse('2026-11-30T12:00:00Z')
    const report = await call('codex:root', at + 1)
    expect(report.totals).toEqual({ input: 34, cacheRead: 10, cacheWrite: 0, output: 14 })
    expect(report.groups).toMatchObject([
      { session: 'codex:root', host: 'codex', model: 'gpt-6-luna', effort: 'low', parentSession: null, observations: 2,
        estimatedUsd: expect.any(Number), pricing: { source: 'https://developers.openai.com/api/docs/pricing' } },
      { session: 'codex:child', parentSession: 'codex:root', observations: 2,
        tokens: { input: 17, cacheRead: 5, cacheWrite: 0, output: 7 } },
    ])
    expect((await call('codex:root', at)).groups).toEqual([])
    expect((await call('codex:missing', at + 1)).coverage).toMatchObject({ gaps: expect.arrayContaining(['root_session_not_captured']) })
    expect(existsSync(join(project, 'historian-exports'))).toBe(false)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})
