import { expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { openArchive } from '../source/archive'
import { openArchiveDatabase } from '../source/archive-storage'
import { resolveProject } from '../source/project-identity'
import { backfillSessions, preserveSession, preservedFile, preservationStatus } from '../source/preserve'

const sessionId = '0f6f3c1e-2b7a-4a55-9d0e-6f6f3c1e2b7a'

function opened(data: string, identity: ReturnType<typeof resolveProject>) {
  const archive = openArchive(data, identity)
  return { ...archive, [Symbol.dispose]: archive.close }
}

/** Lays out a host session as Claude Code does: a main file beside a folder of the same name. */
function fixture() {
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'historian-preserve-')))
  const data = join(projectRoot, 'archive')
  const host = join(projectRoot, 'host-store')
  const folder = join(host, sessionId)
  mkdirSync(join(folder, 'subagents'), { recursive: true })
  mkdirSync(join(folder, 'tool-results'))
  mkdirSync(join(folder, 'workflows', 'nested'), { recursive: true })
  const transcriptPath = join(host, sessionId + '.jsonl')
  writeFileSync(transcriptPath, '{"type":"user","uuid":"m1"}\n{"type":"assistant","uuid":"m2"}\n')
  writeFileSync(join(folder, 'subagents', 'agent-a1.jsonl'), '{"type":"user","uuid":"a1"}\n')
  writeFileSync(join(folder, 'subagents', 'agent-a2.jsonl'), '{"type":"user","uuid":"a2"}\n')
  writeFileSync(join(folder, 'subagents', 'agent-a1.meta.json'), '{"agentType":"general-purpose"}')
  writeFileSync(join(folder, 'tool-results', 'b0ek83h0y.txt'), 'API_KEY="fixture-secret-value"\n' + 'x'.repeat(70_000))
  writeFileSync(join(folder, 'workflows', 'nested', 'run.json'), '{"steps":[]}')
  const identity = resolveProject(projectRoot, data)
  const request = { sessionId, host: 'claude' as const, transcriptPath }
  return { projectRoot, data, host, folder, transcriptPath, identity, request }
}

function sourceFiles(root: string, prefix = ''): string[] {
  return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? sourceFiles(root, join(prefix, entry.name)) : entry.isFile() ? [join(prefix, entry.name)] : [])
}

test('preserves every file of a session byte for byte and stores nothing new on a repeat', () => {
  const { data, folder, transcriptPath, identity, request } = fixture()
  using database = openArchiveDatabase(data, identity.archiveId)
  const first = preserveSession(database, data, identity.archiveId, request)
  expect(first).toMatchObject({ files: 6, complete: true })
  expect(preservedFile(database, data, identity.archiveId, sessionId, 'transcript.jsonl')).toEqual(readFileSync(transcriptPath))
  const relative = sourceFiles(folder)
  expect(relative).toHaveLength(5)
  for (const path of relative) {
    expect(preservedFile(database, data, identity.archiveId, sessionId, path)).toEqual(readFileSync(join(folder, path)))
  }
  const stored = join(data, 'projects', identity.archiveId, 'transcripts')
  expect(statSync(stored).mode & 0o077).toBe(0)
  const second = preserveSession(database, data, identity.archiveId, request)
  expect(second).toMatchObject({ files: 0, bytes: 0, complete: true })
})

test('appends only the new bytes of a growing transcript and recopies one that was rewritten', () => {
  const { data, folder, transcriptPath, identity, request } = fixture()
  using database = openArchiveDatabase(data, identity.archiveId)
  preserveSession(database, data, identity.archiveId, request)
  const addition = '{"type":"user","uuid":"m3"}\n'
  appendFileSync(transcriptPath, addition)
  const grown = preserveSession(database, data, identity.archiveId, request)
  expect(grown).toMatchObject({ files: 1, bytes: Buffer.byteLength(addition), complete: true })
  expect(preservedFile(database, data, identity.archiveId, sessionId, 'transcript.jsonl')).toEqual(readFileSync(transcriptPath))

  // Same length or longer, but an earlier byte changed: the stored prefix no longer matches.
  const subagent = join(folder, 'subagents', 'agent-a1.jsonl')
  writeFileSync(subagent, '{"type":"user","uuid":"zz"}\n{"type":"user","uuid":"a3"}\n')
  writeFileSync(join(folder, 'subagents', 'agent-a1.meta.json'), '{"agentType":"Explore"}')
  const rewritten = preserveSession(database, data, identity.archiveId, request)
  expect(rewritten.files).toBe(2)
  expect(preservedFile(database, data, identity.archiveId, sessionId, 'subagents/agent-a1.jsonl')).toEqual(readFileSync(subagent))
  expect(preservedFile(database, data, identity.archiveId, sessionId, 'subagents/agent-a1.meta.json')?.toString()).toBe('{"agentType":"Explore"}')
})

test('resumes within a byte budget and discards a partial write left by a killed process', () => {
  const { data, transcriptPath, identity, request } = fixture()
  using database = openArchiveDatabase(data, identity.archiveId)
  const partial = preserveSession(database, data, identity.archiveId, request, { budgetBytes: 1 })
  expect(partial.complete).toBe(false)
  expect(partial.files).toBe(1)

  // A process killed after appending but before recording leaves bytes the archive never acknowledged.
  const stored = join(data, 'projects', identity.archiveId, 'transcripts', sessionId, 'transcript.jsonl.gz')
  appendFileSync(stored, 'unacknowledged bytes')
  appendFileSync(transcriptPath, '{"type":"user","uuid":"m3"}\n')
  let rounds = 0
  while (!preserveSession(database, data, identity.archiveId, request, { budgetBytes: 40_000 }).complete) {
    if (++rounds > 20) throw new Error('Preservation did not converge')
  }
  expect(preservedFile(database, data, identity.archiveId, sessionId, 'transcript.jsonl')).toEqual(readFileSync(transcriptPath))
  expect(preservationStatus(database)).toMatchObject({ sessions: 1, files: 6 })
})

test('catches up sessions it already knows and backfills the rest of a transcript folder', () => {
  const { data, host, transcriptPath, identity, request } = fixture()
  using database = openArchiveDatabase(data, identity.archiveId)
  preserveSession(database, data, identity.archiveId, request)
  appendFileSync(transcriptPath, '{"type":"user","uuid":"late"}\n')
  const other = 'b2b2b2b2-0000-4000-8000-000000000002'
  writeFileSync(join(host, other + '.jsonl'), '{"type":"user","uuid":"o1"}\n')
  writeFileSync(join(host, 'notes.txt'), 'not a session')

  // The next session's start names a different session; the earlier one still catches up.
  const next = { sessionId: other, host: 'claude' as const, transcriptPath: join(host, other + '.jsonl') }
  preserveSession(database, data, identity.archiveId, next, { catchUp: true })
  expect(preservedFile(database, data, identity.archiveId, sessionId, 'transcript.jsonl')).toEqual(readFileSync(transcriptPath))

  const third = 'c3c3c3c3-0000-4000-8000-000000000003'
  writeFileSync(join(host, third + '.jsonl'), '{"type":"user","uuid":"t1"}\n')
  const result = backfillSessions(database, data, identity.archiveId, host)
  expect(result.sessions).toBe(3)
  expect(preservedFile(database, data, identity.archiveId, third, 'transcript.jsonl')?.toString()).toContain('"t1"')
  expect(preservationStatus(database).sessions).toBe(3)
})

test('refuses links, escaping paths and malformed sessions without copying anything outside the session', () => {
  const { data, projectRoot, folder, identity, request } = fixture()
  const outside = join(projectRoot, 'outside.txt')
  writeFileSync(outside, 'outside the session')
  symlinkSync(outside, join(folder, 'tool-results', 'linked.txt'))
  symlinkSync(projectRoot, join(folder, 'workflows', 'loop'))
  using database = openArchiveDatabase(data, identity.archiveId)
  expect(preserveSession(database, data, identity.archiveId, request).files).toBe(6)
  expect(preservedFile(database, data, identity.archiveId, sessionId, 'tool-results/linked.txt')).toBeNull()
  expect(() => preservedFile(database, data, identity.archiveId, sessionId, '../../history.sqlite')).toThrow()
  expect(() => preserveSession(database, data, identity.archiveId, { ...request, sessionId: '../escape' })).toThrow()
  expect(() => preserveSession(database, data, identity.archiveId, { ...request, transcriptPath: 'relative.jsonl' })).toThrow()
  const linked = join(projectRoot, 'linked-session.jsonl')
  symlinkSync(outside, linked)
  expect(preserveSession(database, data, identity.archiveId, { ...request, sessionId: 'linked-session', transcriptPath: linked }).files).toBe(0)
})

test('pause stops preservation and purge removes the preserved files', () => {
  const { projectRoot, data, identity, request } = fixture()
  const archive = openArchive(data, identity)
  try {
    archive.setPaused(true)
    {
      using database = openArchiveDatabase(data, identity.archiveId)
      expect(preserveSession(database, data, identity.archiveId, request)).toMatchObject({ files: 0, paused: true })
      expect(existsSync(join(data, 'projects', identity.archiveId, 'transcripts', sessionId))).toBe(false)
    }
    archive.setPaused(false)
    {
      using database = openArchiveDatabase(data, identity.archiveId)
      expect(preserveSession(database, data, identity.archiveId, request).files).toBe(6)
    }
    expect(archive.status().preserved).toMatchObject({ sessions: 1, files: 6 })
    archive.purge(identity.archiveId)
    expect(existsSync(join(data, 'projects', identity.archiveId, 'transcripts'))).toBe(false)
    expect(archive.status().preserved).toMatchObject({ sessions: 0, files: 0 })
  } finally {
    archive.close()
  }
  expect(projectRoot).toBeTruthy()
})

test('the preserve command reads a host envelope and reports what it stored', async () => {
  const { projectRoot, data, transcriptPath } = fixture()
  const child = Bun.spawn([process.execPath, resolve('source/host.ts'), 'preserve'], {
    stdin: new Blob([JSON.stringify({ projectRoot, sessionId, host: 'claude', transcriptPath })]),
    stdout: 'pipe', stderr: 'pipe', env: { ...process.env, HISTORIAN_DATA_DIRECTORY: data },
  })
  const output = await new Response(child.stdout).text()
  expect(await child.exited).toBe(0)
  expect(JSON.parse(output)).toMatchObject({ files: 6, complete: true })
  // The local archive holds the original bytes; redaction applies only to what leaves it.
  const identity = resolveProject(projectRoot, data)
  using database = openArchiveDatabase(data, identity.archiveId)
  expect(preservedFile(database, data, identity.archiveId, sessionId, 'tool-results/b0ek83h0y.txt')?.toString()).toContain('fixture-secret-value')
})

test('a standalone Codex hook preserves the session file and a child agent file it names', async () => {
  const { projectRoot, data, host } = fixture()
  const rollout = join(host, 'rollout-main.jsonl')
  const child = join(host, 'rollout-child.jsonl')
  writeFileSync(rollout, '{"type":"session_meta","payload":{"id":"codex-session"}}\n')
  writeFileSync(child, '{"type":"session_meta","payload":{"id":"codex-child"}}\n')
  async function hook(input: Record<string, unknown>) {
    const process_ = Bun.spawn([process.execPath, resolve('source/host.ts'), 'capture', 'hook', 'codex'], {
      stdin: new Blob([JSON.stringify({ cwd: projectRoot, session_id: 'codex-session', turn_id: 'turn-1', ...input })]),
      stdout: 'pipe', stderr: 'pipe', env: { ...process.env, HISTORIAN_DATA_DIRECTORY: data, HISTORIAN_CAPTURE_MODE: 'mod' },
    })
    expect(await process_.exited).toBe(0)
  }
  await hook({ hook_event_name: 'Stop', transcript_path: rollout, last_assistant_message: 'Done.' })
  // The child's stop names only its own file; the main file is the one already on record.
  await hook({ hook_event_name: 'SubagentStop', agent_transcript_path: child, agent_id: 'codex-child' })
  const identity = resolveProject(projectRoot, data)
  using database = openArchiveDatabase(data, identity.archiveId)
  expect(preservedFile(database, data, identity.archiveId, 'codex:codex-session', 'transcript.jsonl')).toEqual(readFileSync(rollout))
  expect(preservedFile(database, data, identity.archiveId, 'codex:codex-session', 'agents/rollout-child.jsonl')).toEqual(readFileSync(child))
})

test('a Codex backfill keeps only this project\'s sessions, under the IDs the hooks record, from a dated and compressed store', () => {
  const { projectRoot, data, host } = fixture()
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'historian-other-project-')))
  const day = join(host, 'sessions', '2026', '11', '28')
  mkdirSync(day, { recursive: true })
  const meta = (id: string, cwd: string, source: unknown = 'cli') =>
    JSON.stringify({ type: 'session_meta', payload: { id, cwd, source } }) + '\n' + JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'From ' + id } }) + '\n'
  const spawnedBy = (parent: string) => ({ subagent: { thread_spawn: { parent_thread_id: parent } } })
  const main = join(day, 'rollout-2026-11-28T10-00-00-01a2-main.jsonl')
  const child = join(day, 'rollout-2026-11-28T10-05-00-01a2-child.jsonl')
  const grandchild = join(day, 'rollout-2026-11-28T10-06-00-01a2-grandchild.jsonl')
  writeFileSync(main, meta('01a2-main', projectRoot))
  writeFileSync(child, meta('01a2-child', projectRoot, spawnedBy('01a2-main')))
  writeFileSync(grandchild, meta('01a2-grandchild', projectRoot, spawnedBy('01a2-child')))
  writeFileSync(join(day, 'rollout-2026-11-28T11-00-00-01a2-packed.jsonl.zst'), zstdCompressSync(meta('01a2-packed', projectRoot)))
  writeFileSync(join(day, 'rollout-2026-11-28T12-00-00-01a2-other.jsonl'), meta('01a2-other', elsewhere))
  writeFileSync(join(day, 'rollout-2026-11-28T12-30-00-01a2-gone.jsonl'), meta('01a2-gone', join(elsewhere, 'removed')))
  writeFileSync(join(day, 'rollout-2026-11-28T13-00-00-01a2-orphan.jsonl'), meta('01a2-orphan', projectRoot, spawnedBy('01a2-absent')))
  writeFileSync(join(day, 'rollout-2026-11-28T14-00-00-01a2-torn.jsonl'), 'not json\n')
  try {
    const identity = resolveProject(projectRoot, data)
    using archive = opened(data, identity)
    // Codex moves finished sessions to a second folder, so an agent's file and its session can sit apart.
    const archived = join(host, 'archived_sessions')
    mkdirSync(archived)
    writeFileSync(join(archived, 'rollout-2026-11-28T10-07-00-01a2-moved.jsonl'), meta('01a2-moved', projectRoot, spawnedBy('01a2-main')))
    // A folder that does not exist yet is read as empty.
    const stores = [join(host, 'sessions'), archived, join(host, 'not-made-yet')]
    const expanded = () => readdirSync(tmpdir()).filter(name => name.startsWith('historian-backfill-'))
    const before = expanded()
    const summary = archive.backfill(stores, 'codex')
    expect(summary).toMatchObject({ sessions: 3, files: 6, otherProjects: 2, unreadable: 1, paused: false })
    using database = openArchiveDatabase(data, identity.archiveId)
    expect(database.query<{ session: string; path: string }, []>('SELECT session_id AS session, relative_path AS path FROM preserved_files ORDER BY 1, 2').all()).toEqual([
      { session: 'codex:01a2-main', path: 'agents/rollout-2026-11-28T10-05-00-01a2-child.jsonl' },
      { session: 'codex:01a2-main', path: 'agents/rollout-2026-11-28T10-06-00-01a2-grandchild.jsonl' },
      { session: 'codex:01a2-main', path: 'agents/rollout-2026-11-28T10-07-00-01a2-moved.jsonl' },
      { session: 'codex:01a2-main', path: 'transcript.jsonl' },
      // An agent whose session is in neither folder is kept as a session of its own.
      { session: 'codex:01a2-orphan', path: 'transcript.jsonl' },
      { session: 'codex:01a2-packed', path: 'transcript.jsonl' },
    ])
    expect(preservedFile(database, data, identity.archiveId, 'codex:01a2-main', 'transcript.jsonl')).toEqual(readFileSync(main))
    // The compressed file is stored as the session file it holds.
    expect(preservedFile(database, data, identity.archiveId, 'codex:01a2-packed', 'transcript.jsonl')?.toString()).toBe(meta('01a2-packed', projectRoot))
    // A second run copies nothing, and leaves nothing expanded behind.
    expect(archive.backfill(stores, 'codex')).toMatchObject({ sessions: 3, bytes: 0 })
    expect(expanded()).toEqual(before)
    expect(() => archive.backfill(join(host, 'not-made-yet'), 'codex')).toThrow('historian_transcript_directory_missing')
    // The session's hook captures and its backfilled transcript are one session.
    database.run("INSERT INTO observations (id, session_id, tool_use_id, request_hash, recorded_at, result) VALUES ('hook-1', 'codex:01a2-main', 't', 'h', 5, ?)", [JSON.stringify({ source: 'capture' })])
    expect(archive.sessions().map(session => [session.session, session.state, session.captured]).sort()).toEqual([
      ['codex:01a2-main', 'complete', 1], ['codex:01a2-orphan', 'complete', 0], ['codex:01a2-packed', 'complete', 0],
    ])
  } finally {
    rmSync(elsewhere, { recursive: true, force: true })
  }
})

test('a Claude backfill joins a session the standalone hooks already recorded', () => {
  const { projectRoot, data, host } = fixture()
  const identity = resolveProject(projectRoot, data)
  using archive = opened(data, identity)
  using database = openArchiveDatabase(data, identity.archiveId)
  database.run("INSERT INTO observations (id, session_id, tool_use_id, request_hash, recorded_at, result) VALUES ('hook-1', ?, 't', 'h', 5, ?)", ['classic:' + sessionId, JSON.stringify({ source: 'capture' })])
  writeFileSync(join(host, 'never-captured.jsonl'), '{"type":"user","uuid":"n1"}\n')
  archive.backfill(host)
  expect(archive.sessions().map(session => [session.session, session.state, session.captured]).sort()).toEqual([
    ['classic:' + sessionId, 'complete', 1], ['never-captured', 'complete', 0],
  ])
})

test('a Codex backfill follows the repository to its worktrees and subdirectories, and stops at another repository', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'historian-codex-git-')))
  const git = (directory: string, ...args: string[]) => {
    const result = Bun.spawnSync(['git', '-C', directory, '-c', 'user.name=Historian', '-c', 'user.email=historian@example.invalid', ...args], {
      env: { ...process.env, GIT_CONFIG_COUNT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, stdout: 'pipe', stderr: 'pipe',
    })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  }
  const project = join(root, 'project')
  const worktree = join(root, 'linked')
  const nested = join(project, 'vendor', 'other')
  const stranger = join(root, 'stranger')
  for (const repository of [project, nested, stranger]) {
    mkdirSync(repository, { recursive: true })
    git(repository, 'init', '--initial-branch=trunk')
    git(repository, 'commit', '--allow-empty', '-m', 'Fixture')
  }
  mkdirSync(join(project, 'packages', 'app'), { recursive: true })
  git(project, 'worktree', 'add', worktree, '-b', 'side')
  const store = join(root, 'sessions')
  mkdirSync(store)
  const session = (id: string, cwd: string, body = '') =>
    writeFileSync(join(store, 'rollout-2026-11-28T10-00-00-' + id + (body ? '-copy' : '') + '.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id, cwd } }) + '\n' + body)
  session('at-root', project)
  session('in-subdirectory', join(project, 'packages', 'app'))
  session('in-worktree', worktree)
  session('in-nested-repository', nested)
  session('in-stranger', stranger)
  // One session in two files: the longer file is the whole session.
  session('at-root', project, '{"type":"event_msg","payload":{"type":"user_message","message":"The longer copy."}}\n')
  const data = join(root, 'archive')
  const redirected = process.env.GIT_DIR
  // A Git variable in the environment must not point the check at another repository.
  process.env.GIT_DIR = join(stranger, '.git')
  try {
    let identity
    {
      delete process.env.GIT_DIR
      identity = resolveProject(project, data)
      process.env.GIT_DIR = join(stranger, '.git')
    }
    using archive = opened(data, identity)
    expect(archive.backfill(store, 'codex')).toMatchObject({ sessions: 3, otherProjects: 2, unreadable: 0 })
    expect(archive.sessions().map(entry => entry.session).sort()).toEqual(['codex:at-root', 'codex:in-subdirectory', 'codex:in-worktree'])
    using database = openArchiveDatabase(data, identity.archiveId)
    expect(preservedFile(database, data, identity.archiveId, 'codex:at-root', 'transcript.jsonl')?.toString()).toContain('The longer copy.')
  } finally {
    if (redirected === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = redirected
    rmSync(root, { recursive: true, force: true })
  }
})

test('a purge that lands while a file is being stored leaves nothing behind, and a pause keeps what was acknowledged', () => {
  const { data, transcriptPath, identity, request } = fixture()
  using archive = opened(data, identity)
  using database = openArchiveDatabase(data, identity.archiveId)
  preserveSession(database, data, identity.archiveId, request)
  const acknowledged = readFileSync(transcriptPath)
  appendFileSync(transcriptPath, '{"type":"user","uuid":"while-paused"}\n')

  // Paused between the copy and its row: the new bytes are dropped and the earlier ones still read back whole.
  const paused = preserveSession(database, data, identity.archiveId, request, { beforeCommit: () => archive.setPaused(true) })
  expect(paused).toMatchObject({ paused: true, complete: false })
  expect(preservedFile(database, data, identity.archiveId, sessionId, 'transcript.jsonl')).toEqual(acknowledged)

  archive.setPaused(false)
  let purges = 0
  const purged = preserveSession(database, data, identity.archiveId, request, {
    beforeCommit: () => {
      if (!purges++) archive.purge(identity.archiveId)
    },
  })
  expect(purged).toMatchObject({ paused: true, files: 0 })
  expect(database.query<{ rows: number }, []>('SELECT count(*) AS rows FROM preserved_files').get()?.rows).toBe(0)
  const transcripts = join(data, 'projects', identity.archiveId, 'transcripts')
  expect(existsSync(transcripts) ? sourceFiles(transcripts) : []).toEqual([])
})

test('an agent file a hook named once is finished by a later run that does not name it', () => {
  const { data, host, transcriptPath, identity } = fixture()
  const child = join(host, 'rollout-child.jsonl')
  writeFileSync(child, '{"type":"session_meta","payload":{"id":"child"}}\n' + 'x'.repeat(4000) + '\n')
  using database = openArchiveDatabase(data, identity.archiveId)
  const session = { sessionId: 'codex:parent', host: 'codex' as const, transcriptPath }
  // The budget runs out on the main file, before the agent's file is reached.
  const first = preserveSession(database, data, identity.archiveId, { ...session, agentTranscriptPaths: [child] }, { budgetBytes: 1 })
  expect(first.complete).toBe(false)
  expect(preservedFile(database, data, identity.archiveId, 'codex:parent', 'agents/rollout-child.jsonl')).toBeNull()
  // The parent's later hooks name only the main file.
  expect(preserveSession(database, data, identity.archiveId, session).complete).toBe(true)
  expect(preservedFile(database, data, identity.archiveId, 'codex:parent', 'agents/rollout-child.jsonl')).toEqual(readFileSync(child))
})

test('an agent file that is already gone does not stop the session\'s own transcript from being kept', () => {
  const { data, host, transcriptPath, identity } = fixture()
  using database = openArchiveDatabase(data, identity.archiveId)
  const session = { sessionId: 'codex:parent', host: 'codex' as const, transcriptPath, agentTranscriptPaths: [join(host, 'rollout-moved.jsonl')] }
  preserveSession(database, data, identity.archiveId, session)
  expect(preservedFile(database, data, identity.archiveId, 'codex:parent', 'transcript.jsonl')).toEqual(readFileSync(transcriptPath))
  // The file is copied if it appears later, because its path was recorded.
  writeFileSync(join(host, 'rollout-moved.jsonl'), '{"type":"session_meta","payload":{"id":"moved"}}\n')
  preserveSession(database, data, identity.archiveId, { ...session, agentTranscriptPaths: [] })
  expect(preservedFile(database, data, identity.archiveId, 'codex:parent', 'agents/rollout-moved.jsonl')).toEqual(readFileSync(join(host, 'rollout-moved.jsonl')))
})

test('recopies a transcript whose opening changed, and a backfill catches a change no window covers', () => {
  const { data, host, transcriptPath, identity, request } = fixture()
  const line = (id: string, text: string) => JSON.stringify({ type: 'user', uuid: id, text }) + '\n'
  const filler = Array.from({ length: 200 }, (_, index) => line('m' + index, 'x'.repeat(80))).join('')
  writeFileSync(transcriptPath, line('first', 'the original opening') + filler)
  using database = openArchiveDatabase(data, identity.archiveId)
  preserveSession(database, data, identity.archiveId, request)

  // The first message changes, the last 4096 bytes do not, and a line is appended.
  writeFileSync(transcriptPath, line('first', 'a rewritten opening!') + filler + line('added', 'later'))
  preserveSession(database, data, identity.archiveId, request)
  expect(preservedFile(database, data, identity.archiveId, sessionId, 'transcript.jsonl')).toEqual(readFileSync(transcriptPath))

  // A change in the middle of the file, with the opening and closing windows intact and the length the same.
  const middle = readFileSync(transcriptPath).toString().replace('"m100"', '"M100"')
  writeFileSync(transcriptPath, middle + line('more', 'after the change'))
  backfillSessions(database, data, identity.archiveId, host)
  expect(preservedFile(database, data, identity.archiveId, sessionId, 'transcript.jsonl')).toEqual(readFileSync(transcriptPath))
})

test('starts a copy again when the stored file is shorter than the ledger says', () => {
  const { data, transcriptPath, identity, request } = fixture()
  using database = openArchiveDatabase(data, identity.archiveId)
  preserveSession(database, data, identity.archiveId, request)
  const stored = join(data, 'projects', identity.archiveId, 'transcripts', sessionId, 'transcript.jsonl.gz')
  writeFileSync(stored, readFileSync(stored).subarray(0, 5))
  appendFileSync(transcriptPath, '{"type":"user","uuid":"m3"}\n')
  preserveSession(database, data, identity.archiveId, request)
  expect(preservedFile(database, data, identity.archiveId, sessionId, 'transcript.jsonl')).toEqual(readFileSync(transcriptPath))
})

test('a Codex backfill reads an agent\'s parent from either place Codex has written it', () => {
  const { projectRoot, data, host, identity } = fixture()
  const store = join(host, 'codex')
  mkdirSync(store)
  writeFileSync(join(store, 'rollout-2026-11-28T10-00-00-top.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id: 'top', cwd: projectRoot } }) + '\n')
  writeFileSync(join(store, 'rollout-2026-11-28T10-01-00-kid.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id: 'kid', cwd: projectRoot, parent_thread_id: 'top' } }) + '\n')
  using archive = opened(data, identity)
  expect(archive.backfill(store, 'codex')).toMatchObject({ sessions: 1, files: 2 })
  expect(archive.sessions().map(session => session.session)).toEqual(['codex:top'])
})

test('a Codex session with more agents than one request carries keeps every one', () => {
  const { projectRoot, data, host, identity } = fixture()
  const store = join(host, 'many')
  mkdirSync(store)
  const meta = (id: string, parent?: string) => JSON.stringify({ type: 'session_meta', payload: { id, cwd: projectRoot, ...(parent ? { parent_thread_id: parent } : {}) } }) + '\n'
  writeFileSync(join(store, 'rollout-2026-11-28T10-00-00-lead.jsonl'), meta('lead'))
  for (let index = 0; index < 300; index++) {
    const id = 'agent-' + String(index).padStart(3, '0')
    writeFileSync(join(store, 'rollout-2026-11-28T10-01-00-' + id + '.jsonl'), meta(id, 'lead'))
  }
  using archive = opened(data, identity)
  expect(archive.backfill(store, 'codex')).toMatchObject({ sessions: 1, files: 301 })
  expect(archive.sessions()).toMatchObject([{ session: 'codex:lead', state: 'complete', files: 301, transcripts: 301 }])
})
