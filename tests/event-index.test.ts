import { expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openArchiveDatabase } from '../source/archive-storage'
import { execFileSync } from 'node:child_process'
import { getEvent, indexSessions, readEvents, searchEvents } from '../source/event-index'
import { preserveSession } from '../source/preserve'
import { resolveProject } from '../source/project-identity'

const sessionId = '0f6f3c1e-2b7a-4a55-9d0e-6f6f3c1e2b7a'
const root = '/work/app'
const worktree = '/work/app/.claude/worktrees/agent-a1'
let clock = Date.parse('2026-12-01T10:00:00Z')
const stamp = () => new Date(clock += 1000).toISOString()
const jsonl = (lines: object[]) => lines.map(line => JSON.stringify(line)).join('\n') + '\n'
const context = (cwd = root, gitBranch = 'main') => ({ timestamp: stamp(), cwd, gitBranch, sessionId })
const user = (uuid: string, content: unknown, extra: object = {}) => ({ type: 'user', uuid, ...context(), message: { role: 'user', content }, ...extra })
const use = (uuid: string, id: string, name: string, input: object, cwd?: string, branch?: string) => ({
  type: 'assistant', uuid, ...context(cwd, branch), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
})
const result = (uuid: string, id: string, toolUseResult: unknown, block: object = {}, extra: object = {}) => ({
  type: 'user', uuid, ...context(), toolUseResult, permissionDecision: { decision: 'accept' },
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: typeof toolUseResult === 'string' ? toolUseResult : '', ...block }] }, ...extra,
})

/** One of everything the audit found missing, in the shapes the host writes. */
function mainTranscript() {
  return [
    user('m1', 'Build the booking page.', { origin: { kind: 'human' } }),
    { type: 'assistant', uuid: 'm2', ...context(), message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'I will start with the schema.\nThen the page.' }] } },
    use('m3', 'toolu_read', 'Read', { file_path: '/work/app/src/schema.ts' }),
    result('m4', 'toolu_read', { type: 'text', file: {} }),
    use('m5', 'toolu_test', 'Bash', { command: 'bun test tests/booking.test.ts 2>&1 | tail -5', description: 'Run the booking tests' }),
    result('m6', 'toolu_test', 'Error: Exit code 1', { is_error: true, content: 'Error: Exit code 1\n1 fail' }),
    use('m7', 'toolu_edit', 'Edit', { file_path: '/work/app/src/booking.ts', old_string: 'const a = 1', new_string: 'const a = 2' }),
    result('m8', 'toolu_edit', { filePath: '/work/app/src/booking.ts', structuredPatch: [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, lines: ['-const a = 1', '+const a = 2'] }] }),
    use('m9', 'toolu_commit', 'Bash', { command: `cd ${worktree} && git commit -m "Add booking"` }),
    result('m10', 'toolu_commit', { stdout: '[rdy-12-booking 3c6c2a8] Add booking\n 1 file changed, 1 insertion(+), 1 deletion(-)', stderr: '', interrupted: false }),
    use('q1', 'toolu_quiet', 'Bash', { command: 'git add src && git commit -q -m "Tidy the schema (v2)" && git log --oneline -1' }),
    result('q2', 'toolu_quiet', { stdout: '48cf72b Tidy the schema (v2)', stderr: '', interrupted: false }),
    use('q3', 'toolu_amend', 'Bash', { command: 'git commit -q --amend --no-edit' }),
    result('q4', 'toolu_amend', { stdout: '', stderr: '', interrupted: false }),
    use('m11', 'toolu_ask', 'AskUserQuestion', { questions: [{ question: 'Which database?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }] }),
    result('m12', 'toolu_ask', { questions: [{ question: 'Which database?' }], answers: { 'Which database?': 'SQLite' } }),
    use('m13', 'toolu_agent', 'Agent', { description: 'Review the schema', subagent_type: 'stickler', prompt: 'Check the schema against the issue. ' + 'x'.repeat(3000) }),
    result('m14', 'toolu_agent', { agentId: 'a1', status: 'completed', description: 'Review the schema', prompt: 'Check' }),
    user('m15', '<task-notification>\n<task-id>a1</task-id>\n</task-notification>', { origin: { kind: 'task-notification' } }),
    { type: 'pr-link', sessionId, prNumber: 7, prUrl: 'https://example.invalid/acme/app/pull/7', prRepository: 'acme/app', timestamp: stamp() },
    use('m16', 'toolu_denied', 'Bash', { command: 'rm -rf build' }),
    result('m17', 'toolu_denied', 'Permission denied', { is_error: true }, { permissionDecision: { decision: 'reject' } }),
    user('m18', '[Request interrupted by user]'),
    { type: 'system', subtype: 'compact_boundary', uuid: 'm19', ...context(), content: 'Conversation compacted' },
    { type: 'custom-title', customTitle: 'Booking', sessionId },
  ]
}

function subagentTranscript() {
  return [
    { ...user('s1', 'Check the schema against the issue. ' + 'x'.repeat(3000)), cwd: worktree, gitBranch: 'rdy-12-booking' },
    use('s2', 'toolu_sub_edit', 'Write', { file_path: worktree + '/src/review.md', content: 'first line\nsecond line' }, worktree, 'rdy-12-booking'),
    result('s3', 'toolu_sub_edit', { type: 'create', filePath: worktree + '/src/review.md', structuredPatch: [] }),
    { type: 'assistant', uuid: 's4', ...context(worktree, 'rdy-12-booking'), message: { role: 'assistant', content: [{ type: 'text', text: 'The schema matches. ' + 'y'.repeat(3000) }] } },
  ]
}

function fixture() {
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'historian-index-')))
  const data = join(projectRoot, 'archive')
  const host = join(projectRoot, 'host-store')
  mkdirSync(join(host, sessionId, 'subagents'), { recursive: true })
  const transcriptPath = join(host, sessionId + '.jsonl')
  const main = mainTranscript()
  writeFileSync(transcriptPath, jsonl(main))
  writeFileSync(join(host, sessionId, 'subagents', 'agent-a1.jsonl'), jsonl(subagentTranscript()))
  const identity = resolveProject(projectRoot, data)
  return { data, host, transcriptPath, identity, request: { sessionId, host: 'claude' as const, transcriptPath } }
}

test('indexes one event for everything that happened, where it happened', () => {
  const { data, identity, request } = fixture()
  using database = openArchiveDatabase(data, identity.archiveId)
  preserveSession(database, data, identity.archiveId, request)
  indexSessions(database, data, identity.archiveId)
  const events = readEvents(database)
  const find = (key: string) => {
    const event = events.find(candidate => candidate.id === sessionId + ':' + key)
    if (!event) throw new Error('Missing event ' + key)
    return { ...event, detail: event.detail ? JSON.parse(event.detail) : null }
  }

  // F09, F11: the person, a notification and the model are distinct, and each message appears once.
  expect(find('m1')).toMatchObject({ kind: 'prompt', actor: 'human', body: 'Build the booking page.', branch: 'main', directory: root })
  expect(find('m15')).toMatchObject({ kind: 'prompt', actor: 'notification' })
  expect(find('m2')).toMatchObject({ kind: 'reply', actor: 'model', title: 'I will start with the schema.' })
  expect(find('m2').body).not.toContain('hidden')
  expect(events.filter(event => event.kind === 'reply' && event.agent_id === null)).toHaveLength(1)

  // F01: a read is an event too.
  expect(find('toolu_read')).toMatchObject({ kind: 'tool', tool: 'Read', outcome: 'success' })

  // F02, F03: the whole command, and its failure with the message.
  expect(find('toolu_test')).toMatchObject({ kind: 'command', outcome: 'error', body: 'bun test tests/booking.test.ts 2>&1 | tail -5', title: 'Run the booking tests' })
  expect(find('toolu_test').detail.output).toContain('1 fail')

  // F06: the change itself.
  expect(find('toolu_edit')).toMatchObject({ kind: 'edit', title: '/work/app/src/booking.ts', outcome: 'success' })
  expect(find('toolu_edit').body).toContain('+const a = 2')

  // F05, F07: the commit carries its ID and branch, and the command its real directory.
  expect(find('toolu_commit')).toMatchObject({ kind: 'command', directory: worktree, branch: null })
  expect(find('toolu_commit:commit:3c6c2a8')).toMatchObject({ kind: 'commit', commit_id: '3c6c2a8', branch: 'rdy-12-booking', title: 'Add booking', parent_id: sessionId + ':toolu_commit' })
  expect(find('toolu_quiet:commit:48cf72b')).toMatchObject({ kind: 'commit', commit_id: '48cf72b', title: 'Tidy the schema (v2)', branch: 'main', directory: root })
  expect(find('toolu_amend:commit:unprinted')).toMatchObject({ kind: 'commit', commit_id: null, title: 'Amend the previous commit' })
  expect(find('pull-request:https://example.invalid/acme/app/pull/7')).toMatchObject({ kind: 'pull_request', title: 'acme/app#7' })

  // F04: the question and the answer chosen.
  expect(find('toolu_ask')).toMatchObject({ kind: 'question', outcome: 'answered', title: 'Which database?' })
  expect(find('toolu_ask').body).toContain('→ SQLite')

  // F10, F12: a subagent start carries its description, type and whole brief, and links to the child.
  const spawn = find('toolu_agent')
  expect(spawn).toMatchObject({ kind: 'subagent', tool: 'stickler', title: 'Review the schema' })
  expect(spawn.body.length).toBeGreaterThan(3000)
  expect(spawn.detail.childAgentId).toBe('a1')
  expect(find('s1')).toMatchObject({ kind: 'prompt', actor: 'coordinator', agent_id: 'a1', directory: worktree, branch: 'rdy-12-booking' })
  expect(find('s4')).toMatchObject({ kind: 'reply', actor: 'agent', agent_id: 'a1' })
  expect(find('s4').body.length).toBeGreaterThan(3000)
  expect(find('toolu_sub_edit')).toMatchObject({ kind: 'edit', agent_id: 'a1', directory: worktree, branch: 'rdy-12-booking' })
  expect(find('toolu_sub_edit').body).toBe('+first line\n+second line')

  expect(find('toolu_denied')).toMatchObject({ kind: 'command', outcome: 'denied' })
  expect(find('m18')).toMatchObject({ kind: 'interruption', actor: 'human' })
  expect(find('m19')).toMatchObject({ kind: 'compaction' })

  // R18: nothing else, and nothing left without a result.
  expect(events).toHaveLength(21)
  expect(events.filter(event => event.outcome === 'unknown' || event.outcome === 'pending')).toHaveLength(0)
})

test('indexes only new lines, completes an earlier call, and rebuilds to the same rows', () => {
  const { data, transcriptPath, identity, request } = fixture()
  using database = openArchiveDatabase(data, identity.archiveId)
  preserveSession(database, data, identity.archiveId, request)
  expect(indexSessions(database, data, identity.archiveId)).toEqual({ files: 2, events: 21 })
  expect(indexSessions(database, data, identity.archiveId)).toEqual({ files: 0, events: 0 })

  // A call whose result has not arrived is pending; a half-written line waits for its newline.
  const late = JSON.stringify(result('n3', 'toolu_late', { stdout: 'built', stderr: '', interrupted: false }))
  appendFileSync(transcriptPath, jsonl([use('n1', 'toolu_late', 'Bash', { command: 'bun run build' })]) + late.slice(0, 40))
  preserveSession(database, data, identity.archiveId, request)
  expect(indexSessions(database, data, identity.archiveId)).toEqual({ files: 1, events: 1 })
  expect(readEvents(database).find(event => event.id.endsWith(':toolu_late'))).toMatchObject({ outcome: 'pending' })

  appendFileSync(transcriptPath, late.slice(40) + '\n')
  preserveSession(database, data, identity.archiveId, request)
  indexSessions(database, data, identity.archiveId)
  const incremental = readEvents(database)
  expect(incremental.find(event => event.id.endsWith(':toolu_late'))).toMatchObject({ outcome: 'success' })

  indexSessions(database, data, identity.archiveId, { rebuild: true })
  expect(readEvents(database)).toEqual(incremental)
})

test('indexes a Codex session with as many turn completions as starts', () => {
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'historian-index-codex-')))
  const data = join(projectRoot, 'archive')
  const rollout = join(projectRoot, 'rollout.jsonl')
  const at = () => stamp()
  writeFileSync(rollout, jsonl([
    { timestamp: at(), ordinal: 0, type: 'session_meta', payload: { id: 'codex-session', cwd: '/work/app' } },
    { timestamp: at(), ordinal: 1, type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
    { timestamp: at(), ordinal: 2, type: 'response_item', payload: { type: 'message', role: 'user', id: 'u1', content: [{ type: 'input_text', text: 'Fix the failing test.' }] } },
    { timestamp: at(), ordinal: 3, type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call_1', name: 'exec_command', input: JSON.stringify({ cmd: 'bun test', workdir: '/work/app/packages/api' }) } },
    { timestamp: at(), ordinal: 4, type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_1', output: JSON.stringify({ output: '2 fail', metadata: { exit_code: 1 } }) } },
    { timestamp: at(), ordinal: 5, type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call_2', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/a.ts\n-old\n+new\n*** End Patch' } },
    { timestamp: at(), ordinal: 6, type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_2', output: 'Exit code: 0\nWall time: 0.1 seconds\nOutput:\nSuccess' } },
    { timestamp: at(), ordinal: 7, type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'a1', content: [{ type: 'output_text', text: 'Fixed.' }] } },
    { timestamp: at(), ordinal: 8, type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Fixed.' } },
  ]))
  const identity = resolveProject(projectRoot, data)
  using database = openArchiveDatabase(data, identity.archiveId)
  preserveSession(database, data, identity.archiveId, { sessionId: 'codex:codex-session', host: 'codex', transcriptPath: rollout })
  indexSessions(database, data, identity.archiveId)
  const events = readEvents(database)
  expect(events.map(event => [event.kind, event.actor, event.outcome])).toEqual([
    ['turn.start', 'host', null], ['prompt', 'human', null], ['command', 'model', 'error'], ['edit', 'model', 'success'],
    ['reply', 'model', null], ['turn.complete', 'host', 'completed'],
  ])
  expect(events[2]).toMatchObject({ body: 'bun test', directory: '/work/app/packages/api' })
  expect(JSON.parse(events[2]?.detail ?? '{}')).toMatchObject({ exitCode: 1, output: '2 fail' })
  expect(events[3]?.body).toContain('+new')
  expect(events.filter(event => event.kind === 'turn.start')).toHaveLength(events.filter(event => event.kind === 'turn.complete').length)
})

test('searches the full record by words and by what each event is, a page at a time', () => {
  const { data, identity, request, transcriptPath } = fixture()
  using database = openArchiveDatabase(data, identity.archiveId)
  appendFileSync(transcriptPath, jsonl([use('h1', 'toolu_self', 'mcp__plugin_historian_historian__search_events', { query: 'booking tests' })]))
  const many = Array.from({ length: 130 }, (_, index) => [
    use('n' + index, 'toolu_many' + index, 'Bash', { command: `echo step-${index} API_KEY=sk-ant-abcdefghijklmnop` }),
    result('r' + index, 'toolu_many' + index, { stdout: 'step-' + index, stderr: '', interrupted: false }),
  ]).flat()
  appendFileSync(transcriptPath, jsonl(many))
  preserveSession(database, data, identity.archiveId, request)
  indexSessions(database, data, identity.archiveId)
  const search = (input: object) => searchEvents(database, input)
  const ids = (input: object) => search(input).matches.map(match => match.id.slice(sessionId.length + 1))

  // R20: words anywhere in the title or body, with punctuation treated as text.
  expect(ids({ query: 'booking tests' })).toEqual(['toolu_test'])
  expect(ids({ query: 'schema (v2)' })).toEqual(['toolu_quiet', 'toolu_quiet:commit:48cf72b'])
  expect(ids({ query: 'nothing-like-this' })).toEqual([])
  expect(ids({ tool: 'mcp__plugin_historian_historian__search_events' })).toEqual(['toolu_self'])

  // R20: each filter narrows on its own column.
  expect(ids({ outcome: 'error' })).toEqual(['toolu_test'])
  expect(ids({ outcome: 'denied' })).toEqual(['toolu_denied'])
  expect(ids({ kind: 'question' })).toEqual(['toolu_ask'])
  expect(ids({ kind: 'prompt', actor: 'human' })).toEqual(['m1'])
  expect(ids({ tool: 'Read' })).toEqual(['toolu_read'])
  expect(ids({ agent: 'a1', kind: 'edit' })).toEqual(['toolu_sub_edit'])
  expect(ids({ branch: 'rdy-12-booking', kind: 'commit' })).toEqual(['toolu_commit:commit:3c6c2a8'])
  expect(ids({ directory: worktree, kind: 'command' })).toEqual(['toolu_commit'])
  expect(ids({ directory: '/work', kind: 'question' })).toEqual(['toolu_ask'])
  expect(ids({ session: 'another-session' })).toEqual([])
  const edit = search({ kind: 'edit', agent: 'a1' }).matches[0]!
  expect(ids({ from: edit.at, to: edit.at, kind: 'edit' })).toEqual(['toolu_sub_edit'])

  // F13: every one of the 130 commands is reachable, in order, with no repeats.
  const seen: string[] = []
  let after: string | undefined
  let pages = 0
  do {
    const page = search({ query: 'echo', kind: 'command', limit: 50, after })
    seen.push(...page.matches.map(match => match.id))
    after = page.next ?? undefined
    pages++
  } while (after)
  expect(pages).toBe(3)
  expect(seen).toHaveLength(130)
  expect(new Set(seen).size).toBe(130)
  expect(seen[0]).toBe(sessionId + ':toolu_many0')
  expect(search({ kind: 'command', order: 'newest', limit: 1 }).matches[0]?.id).toBe(sessionId + ':toolu_many129')

  // R05: the archive keeps the secret verbatim, and nothing that leaves it carries the secret.
  const stored = readEvents(database).find(event => event.id === sessionId + ':toolu_many0')
  expect(stored?.body).toContain('sk-ant-abcdefghijklmnop')
  expect(JSON.stringify(search({ query: 'step-0' }))).not.toContain('abcdefghijklmnop')
  const whole = getEvent(database, { id: sessionId + ':toolu_many0' })
  expect(whole).toMatchObject({ kind: 'command', outcome: 'success', output: 'step-0', body: 'echo step-0 API_KEY=[redacted]', next: null })
  expect(JSON.stringify(getEvent(database, { id: sessionId + ':toolu_many0', offset: 20, maximumBytes: 256 }))).not.toContain('abcdefghijklmnop')
  expect(JSON.stringify(getEvent(database, { id: sessionId + ':toolu_edit' }, ['src/booking.ts']))).not.toContain('booking.ts')

  // R20: one event in full, a window at a time, with what it produced and where it came from.
  const brief = getEvent(database, { id: sessionId + ':toolu_agent', maximumBytes: 1024 })
  expect(brief).toMatchObject({ childAgent: 'a1', next: 1024, source: { file: 'transcript.jsonl', id: 'toolu_agent' } })
  const rest = getEvent(database, { id: sessionId + ':toolu_agent', offset: 1024, maximumBytes: 32_768 })
  expect((brief?.body.length ?? 0) + (rest?.body.length ?? 0)).toBe(brief?.bodyBytes ?? -1)
  expect(rest?.next).toBeNull()
  expect(getEvent(database, { id: sessionId + ':toolu_commit' })?.produced).toMatchObject([{ kind: 'commit', commit: '3c6c2a8' }])
  expect(getEvent(database, { id: sessionId + ':toolu_ask' })?.answers).toContain('SQLite')
  expect(getEvent(database, { id: 'missing' })).toBeNull()

  // A rebuild leaves search with exactly the same rows.
  const before = search({ query: 'echo', limit: 500 }).matches.length
  indexSessions(database, data, identity.archiveId, { rebuild: true })
  expect(search({ query: 'echo', limit: 500 }).matches).toHaveLength(before)
})

test('names the repository an event ran in, across linked worktrees, and remembers it after the worktree is gone', () => {
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'historian-repository-')))
  const data = join(projectRoot, 'archive')
  const repository = join(projectRoot, 'other-repository')
  const linked = join(projectRoot, 'linked-worktree')
  const plain = join(projectRoot, 'plain')
  mkdirSync(repository)
  mkdirSync(plain)
  const git = (...argv: string[]) => execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...argv], { stdio: 'pipe' })
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'Start')
  git('worktree', 'add', '-q', linked)
  const transcriptPath = join(projectRoot, sessionId + '.jsonl')
  writeFileSync(transcriptPath, jsonl([
    use('w1', 'toolu_main', 'Bash', { command: 'ls' }, repository),
    use('w2', 'toolu_linked', 'Bash', { command: 'ls' }, linked),
    use('w3', 'toolu_plain', 'Bash', { command: 'ls' }, plain),
    use('w4', 'toolu_gone', 'Bash', { command: 'ls' }, join(projectRoot, 'gone')),
    use('w5', 'toolu_removed', 'Bash', { command: 'ls' }, join(repository, 'removed')),
    use('w6', 'toolu_metadata', 'Bash', { command: 'ls' }, join(repository, '.git')),
  ]))
  const identity = resolveProject(projectRoot, data)
  using database = openArchiveDatabase(data, identity.archiveId)
  preserveSession(database, data, identity.archiveId, { sessionId, host: 'claude', transcriptPath })
  indexSessions(database, data, identity.archiveId)
  const where = () => Object.fromEntries(searchEvents(database, { kind: 'command' }).matches.map(match => [match.id.split(':').at(-1), match.repository]))
  expect(where()).toEqual({ toolu_main: repository, toolu_linked: repository, toolu_plain: null, toolu_gone: null, toolu_removed: repository, toolu_metadata: repository })
  expect(searchEvents(database, { repository }).matches).toHaveLength(4)
  // Each directory keeps the root of its own checkout, so a file in a linked worktree can be named from that root.
  const roots = () => Object.fromEntries(database.query<{ directory: string; root: string | null }, []>('SELECT directory, root FROM event_directories').all().map(place => [place.directory, place.root]))
  // A folder that is gone, or one inside the repository's own metadata, has a repository and no root of its own.
  expect(roots()).toEqual({
    [repository]: repository, [linked]: linked, [plain]: null, [join(projectRoot, 'gone')]: null,
    [join(repository, 'removed')]: null, [join(repository, '.git')]: null,
  })

  // An index that recorded directories without their roots asks again, and keeps what it knew about each event.
  database.exec('DROP TABLE event_directories; CREATE TABLE event_directories (directory TEXT PRIMARY KEY, repository TEXT)')
  {
    using reopened = openArchiveDatabase(data, identity.archiveId)
    indexSessions(reopened, data, identity.archiveId)
    expect(reopened.query<{ root: string }, [string]>('SELECT root FROM event_directories WHERE directory = ?').get(linked)?.root).toBe(linked)
  }
  expect(where()).toMatchObject({ toolu_linked: repository })

  git('worktree', 'remove', '--force', linked)
  indexSessions(database, data, identity.archiveId, { rebuild: true })
  expect(where()).toMatchObject({ toolu_linked: repository })
})

test('indexes a forked session\'s inherited history once, under the session it came from', () => {
  const { data, host, identity, request, transcriptPath } = fixture()
  const fork = '1a2b3c4d-0000-4000-8000-00000000f02c'
  const orphan = '1a2b3c4d-0000-4000-8000-0000000002fa'
  const own = (uuid: string, id: string, session: string) => jsonl([
    { ...use(uuid, id, 'Bash', { command: 'echo forked' }), sessionId: session },
    { ...result(uuid + 'r', id, { stdout: 'forked', stderr: '', interrupted: false }), sessionId: session },
  ])
  // The parent stopped while one call was still running. Its result arrived only in the fork.
  appendFileSync(transcriptPath, jsonl([use('p1', 'toolu_unfinished', 'Bash', { command: 'git commit -q -m "Late commit" && git log --oneline -1' })]))
  const late = jsonl([{ ...result('f0', 'toolu_unfinished', { stdout: 'abc1234 Late commit', stderr: '', interrupted: false }), sessionId: fork }])
  writeFileSync(join(host, fork + '.jsonl'), readFileSync(transcriptPath, 'utf8') + late + own('f1', 'toolu_fork', fork))
  // This one's parent was never preserved, so its inherited lines are the only copy and must be kept.
  writeFileSync(join(host, orphan + '.jsonl'), jsonl([{ ...use('o1', 'toolu_lost_parent', 'Bash', { command: 'echo parent' }), sessionId: 'not-preserved' }]) + own('o2', 'toolu_orphan', orphan))
  using database = openArchiveDatabase(data, identity.archiveId)
  for (const session of [fork, orphan, sessionId]) {
    preserveSession(database, data, identity.archiveId, { ...request, sessionId: session, transcriptPath: join(host, session + '.jsonl') })
  }
  indexSessions(database, data, identity.archiveId)
  const events = readEvents(database)
  // The fork received the result of a call its parent made, so the commit that result shows is the parent's too.
  expect(events.filter(event => event.session_id === sessionId)).toHaveLength(23)
  expect(events.find(event => event.id === sessionId + ':toolu_unfinished')).toMatchObject({ outcome: 'success' })
  expect(events.filter(event => event.kind === 'commit' && event.source_id === 'toolu_unfinished').map(event => [event.session_id, event.commit_id, event.parent_id]))
    .toEqual([[sessionId, 'abc1234', sessionId + ':toolu_unfinished']])
  expect(events.filter(event => event.session_id === fork).map(event => [event.kind, event.source_id])).toEqual([['command', 'toolu_fork']])
  expect(events.filter(event => event.session_id === orphan).map(event => event.source_id)).toEqual(['toolu_lost_parent', 'toolu_orphan'])
  expect(new Set(events.map(event => event.source_id + event.kind)).size).toBe(events.length)
  expect(events.filter(event => event.outcome === 'pending').map(event => event.source_id)).toEqual(['toolu_lost_parent'])
  expect(events.find(event => event.source_id === 'toolu_fork')).toMatchObject({ outcome: 'success' })
})

test('drops an index built by an earlier layout and reads it again from the preserved files', () => {
  const { data, identity, request } = fixture()
  {
    using database = openArchiveDatabase(data, identity.archiveId)
    preserveSession(database, data, identity.archiveId, request)
    indexSessions(database, data, identity.archiveId)
    // The layout the event index had before search: no repository column and no full-text table.
    database.exec(`
      DROP TABLE events; DROP TABLE events_text;
      CREATE TABLE events (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, source_file TEXT NOT NULL, source_id TEXT NOT NULL,
        sequence INTEGER NOT NULL, occurred_at INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL,
        agent_id TEXT, tool TEXT, outcome TEXT, directory TEXT, branch TEXT, commit_id TEXT, parent_id TEXT,
        title TEXT NOT NULL, body TEXT NOT NULL, detail TEXT
      );
      INSERT INTO events VALUES ('old', 'old', 'transcript.jsonl', 'old', 1, 1, 'prompt', 'human', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'old', 'old', NULL);
    `)
  }
  using database = openArchiveDatabase(data, identity.archiveId)
  expect(readEvents(database)).toHaveLength(0)
  expect(indexSessions(database, data, identity.archiveId).events).toBe(21)
  expect(searchEvents(database, { query: 'booking tests' }).matches).toHaveLength(1)
})

test('applies a result to its call when the fork that received it is read before the parent', () => {
  const { data, host, identity, request, transcriptPath } = fixture()
  const fork = '00000000-0000-4000-8000-00000000f02c'
  expect(fork < sessionId).toBe(true)
  appendFileSync(transcriptPath, jsonl([use('p1', 'toolu_unfinished', 'Bash', { command: 'git commit -q -m "Late commit" && git log --oneline -1' })]))
  const late = jsonl([{ ...result('f0', 'toolu_unfinished', { stdout: 'abc1234 Late commit', stderr: '', interrupted: false }), sessionId: fork }])
  writeFileSync(join(host, fork + '.jsonl'), readFileSync(transcriptPath, 'utf8') + late)
  using database = openArchiveDatabase(data, identity.archiveId)
  for (const session of [fork, sessionId]) {
    preserveSession(database, data, identity.archiveId, { ...request, sessionId: session, transcriptPath: join(host, session + '.jsonl') })
  }
  indexSessions(database, data, identity.archiveId)
  const events = readEvents(database)
  expect(events.find(event => event.id === sessionId + ':toolu_unfinished')).toMatchObject({ outcome: 'success' })
  // The commit belongs to the session whose call made it, like the call's own event.
  expect(events.filter(event => event.kind === 'commit' && event.source_id === 'toolu_unfinished').map(event => [event.commit_id, event.session_id, event.source_file])).toEqual([['abc1234', sessionId, 'transcript.jsonl']])
  const first = readEvents(database)
  indexSessions(database, data, identity.archiveId, { rebuild: true })
  expect(readEvents(database)).toEqual(first)
})

test('a printed commit takes the directory its command ran in, and a shortened transcript is read again', () => {
  const { data, identity, request, transcriptPath } = fixture()
  using database = openArchiveDatabase(data, identity.archiveId)
  preserveSession(database, data, identity.archiveId, request)
  indexSessions(database, data, identity.archiveId)
  expect(readEvents(database).find(event => event.kind === 'commit' && event.commit_id === '3c6c2a8')).toMatchObject({ directory: worktree })

  // The host rewrites the session to a shorter file: what was indexed from the longer one no longer stands.
  writeFileSync(transcriptPath, jsonl([user('n1', 'A session rewritten to one prompt.', { origin: { kind: 'human' } })]))
  preserveSession(database, data, identity.archiveId, request)
  indexSessions(database, data, identity.archiveId)
  expect(readEvents(database).filter(event => event.source_file === 'transcript.jsonl').map(event => event.title)).toEqual(['A session rewritten to one prompt.'])
})

test('reads a Codex file from where it stopped, keeps same-moment messages apart, and skips history an agent inherited', () => {
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'historian-index-codex-')))
  const data = join(projectRoot, 'archive')
  const rollout = join(projectRoot, 'rollout.jsonl')
  const child = join(projectRoot, 'rollout-child.jsonl')
  const moment = stamp()
  const message = (role: string, text_: string, extra: object = {}) => ({ timestamp: moment, type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text: text_ }] }, ...extra })
  const call = (id: string, cmd: string) => [
    { timestamp: stamp(), type: 'response_item', payload: { type: 'custom_tool_call', call_id: id, name: 'exec_command', input: JSON.stringify({ cmd }) } },
    { timestamp: stamp(), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: id, output: 'Exit code: 0\nOutput:\nok' } },
  ]
  writeFileSync(rollout, jsonl([
    { timestamp: stamp(), type: 'session_meta', payload: { id: 'codex-session', cwd: '/work/first' } },
    { timestamp: stamp(), type: 'turn_context', payload: { cwd: '/work/second' } },
    // Two messages with no ID and no ordinal, written in the same millisecond.
    message('user', 'First of two.'), message('assistant', 'Second of two.'), message('user', 'Third, on the fifth line.'),
  ]))
  // The parent's first three records are copied into the agent's file before its own work.
  writeFileSync(child, jsonl([
    { timestamp: stamp(), type: 'session_meta', payload: { id: 'codex-child', cwd: '/work/second', subagent_history_start_ordinal: 3 } },
    message('user', 'Inherited from the parent.', { ordinal: 1 }), message('assistant', 'Also inherited.', { ordinal: 2 }),
    message('user', 'The agent\'s own instruction.', { ordinal: 3 }),
    // No ID and no ordinal, on the same line number as a message in the parent's file.
    message('assistant', 'The agent\'s reply, on its fifth line.'),
  ]))
  const identity = resolveProject(projectRoot, data)
  using database = openArchiveDatabase(data, identity.archiveId)
  const session = { sessionId: 'codex:codex-session', host: 'codex' as const, transcriptPath: rollout, agentTranscriptPaths: [child] }
  preserveSession(database, data, identity.archiveId, session)
  indexSessions(database, data, identity.archiveId)
  appendFileSync(rollout, jsonl(call('call_later', 'bun test')))
  preserveSession(database, data, identity.archiveId, session)
  expect(indexSessions(database, data, identity.archiveId)).toMatchObject({ files: 1, events: 1 })

  const events = readEvents(database)
  expect(events.filter(event => event.source_file === 'transcript.jsonl').map(event => [event.kind, event.title, event.directory])).toEqual([
    ['prompt', 'First of two.', '/work/second'], ['reply', 'Second of two.', '/work/second'], ['prompt', 'Third, on the fifth line.', '/work/second'],
    // A line read in a later run still runs in the directory an earlier line named.
    ['command', 'bun test', '/work/second'],
  ])
  expect(events.filter(event => event.source_file !== 'transcript.jsonl').map(event => event.title)).toEqual(['The agent\'s own instruction.', 'The agent\'s reply, on its fifth line.'])
  indexSessions(database, data, identity.archiveId, { rebuild: true })
  expect(readEvents(database)).toEqual(events)
})

test('pages an event between characters, hides an excluded path in its metadata, and names every directory', () => {
  const { data, identity, request, transcriptPath } = fixture()
  const body = 'a'.repeat(255) + 'é' + 'b'.repeat(40) + '日本語'
  const elsewhere = Array.from({ length: 450 }, (_, index) => use('d' + index, 'toolu_d' + index, 'Bash', { command: 'true' }, 'relative-' + index))
  appendFileSync(transcriptPath, jsonl([user('wide', body, { origin: { kind: 'human' } }), use('c1', 'toolu_secret', 'Bash', { command: 'ls' }, '/work/confidential/app'), ...elsewhere]))
  using database = openArchiveDatabase(data, identity.archiveId)
  preserveSession(database, data, identity.archiveId, request)
  indexSessions(database, data, identity.archiveId)

  let read = ''
  for (let offset: number | null = 0, rounds = 0; offset !== null && rounds < 20; rounds++) {
    const page = getEvent(database, { id: sessionId + ':wide', offset, maximumBytes: 256 })
    read += page?.body ?? ''
    offset = page?.next ?? null
  }
  expect(read).toBe(body)

  const hidden = searchEvents(database, { tool: 'Bash', directory: '/work/confidential/app' }, ['confidential'])
  expect(hidden.matches.map(match => match.directory)).toEqual(['/work/[excluded path]/app'])
  expect(getEvent(database, { id: sessionId + ':toolu_secret' }, ['confidential'])?.directory).toBe('/work/[excluded path]/app')

  // More directories than one round resolves: none is left unread after a single run.
  expect(database.query<{ unread: number }, []>(
    'SELECT count(DISTINCT directory) AS unread FROM events WHERE directory IS NOT NULL AND directory NOT IN (SELECT directory FROM event_directories)').get()?.unread).toBe(0)
})
