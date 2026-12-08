import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, relative } from 'node:path'
import { z } from 'zod'
import { projectExcerpt, projectRedaction } from './capture-record.ts'
import type { Database } from './archive-storage.ts'
import { initializePreservation, preservedFile } from './preserve.ts'

const outputLimit = 16_384
const titleLimit = 240

export type IndexedEvent = {
  id: string; session_id: string; source_file: string; source_id: string; sequence: number; occurred_at: number
  kind: string; actor: string; agent_id: string | null; tool: string | null; outcome: string | null
  directory: string | null; branch: string | null; commit_id: string | null; parent_id: string | null
  title: string; body: string; detail: string | null; repository: string | null
}
type Draft = Omit<IndexedEvent, 'session_id' | 'source_file' | 'sequence' | 'agent_id' | 'id' | 'repository'> & { key: string }
type Update = { key: string; outcome: string; output: string; extra?: Record<string, unknown>; body?: string }
type Json = Record<string, unknown>

const ready = new WeakSet<Database>()

/** Installs the derived index. Every row can be rebuilt from the preserved transcripts. */
export function initializeEventIndex(database: Database) {
  if (ready.has(database)) return
  // Sessions that start together open one archive at once. The layout check and the tables it leads to are one
  // step, so no process drops a table another is half way through creating.
  const install = () => {
    // The index is derived, so one built by an earlier layout is dropped and read again from the preserved files.
    const columns = database.query<{ name: string }, []>(`SELECT name FROM pragma_table_info('events')`).all().map(column => column.name)
    const searchable = database.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE name = 'events_text'`).get()
    const carriesState = database.query<{ name: string }, []>(`SELECT name FROM pragma_table_info('indexed_files') WHERE name = 'state'`).get()
    if (columns.length && (!columns.includes('repository') || !searchable || !carriesState)) {
      database.exec('DROP TABLE IF EXISTS events_text; DROP TABLE IF EXISTS events; DROP TABLE IF EXISTS indexed_files;')
    }
    // Directories recorded before their checkout's root was kept are asked again; the events keep their repository.
    const places = database.query<{ name: string }, []>(`SELECT name FROM pragma_table_info('event_directories')`).all().map(column => column.name)
    if (places.length && !places.includes('root')) database.exec('DROP TABLE event_directories')
    initializePreservation(database)
    database.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, source_file TEXT NOT NULL, source_id TEXT NOT NULL,
        sequence INTEGER NOT NULL, occurred_at INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL,
        agent_id TEXT, tool TEXT, outcome TEXT, directory TEXT, branch TEXT, commit_id TEXT, parent_id TEXT,
        title TEXT NOT NULL, body TEXT NOT NULL, detail TEXT, repository TEXT
      );
      CREATE INDEX IF NOT EXISTS events_time ON events (occurred_at, session_id, sequence);
      CREATE INDEX IF NOT EXISTS events_session ON events (session_id, source_file, sequence);
      CREATE INDEX IF NOT EXISTS events_kind ON events (kind, outcome);
      CREATE INDEX IF NOT EXISTS events_source ON events (source_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS events_text USING fts5(title, body, content='events', content_rowid='rowid', tokenize='unicode61');
      CREATE TRIGGER IF NOT EXISTS events_text_insert AFTER INSERT ON events BEGIN
        INSERT INTO events_text (rowid, title, body) VALUES (new.rowid, new.title, new.body);
      END;
      CREATE TRIGGER IF NOT EXISTS events_text_delete AFTER DELETE ON events BEGIN
        INSERT INTO events_text (events_text, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
      END;
      CREATE TRIGGER IF NOT EXISTS events_text_update AFTER UPDATE OF title, body ON events BEGIN
        INSERT INTO events_text (events_text, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
        INSERT INTO events_text (rowid, title, body) VALUES (new.rowid, new.title, new.body);
      END;
      -- Which repository a directory belonged to when it was first indexed, and the root of the checkout it sat in.
      -- Kept across rebuilds, because a worktree may be gone later.
      CREATE TABLE IF NOT EXISTS event_directories (directory TEXT PRIMARY KEY, repository TEXT, root TEXT);
      CREATE TABLE IF NOT EXISTS indexed_files (
        session_id TEXT NOT NULL, relative_path TEXT NOT NULL, indexed_bytes INTEGER NOT NULL, lines INTEGER NOT NULL,
        state TEXT,
        PRIMARY KEY (session_id, relative_path)
      );
    `)
  }
  if (database.inTransaction) install()
  else database.transaction(install)
  ready.add(database)
}

const text = (value: unknown) => typeof value === 'string' ? value : ''
const record = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const short = (value: string) => {
  const line = value.trim().split('\n', 1)[0] ?? ''
  return line.length > titleLimit ? line.slice(0, titleLimit) : line
}
const time = (value: unknown) => {
  const parsed = typeof value === 'number' ? value : Date.parse(text(value))
  return Number.isFinite(parsed) ? parsed : 0
}

function blockText(content: unknown) {
  if (typeof content === 'string') return content
  return list(content).map(block => {
    const item = record(block)
    return item.type === 'text' || item.type === 'input_text' || item.type === 'output_text' ? text(item.text) : ''
  }).filter(Boolean).join('\n')
}

/** Names who a main-thread prompt came from, using the origin the host recorded. */
function promptActor(line: Json, body: string, subagent: boolean) {
  const origin = text(record(line.origin).kind)
  if (origin === 'human') return 'human'
  if (origin === 'task-notification' || /^\s*<(?:task-notification|ci-monitor-event)>/.test(body)) return 'notification'
  if (origin === 'peer') return 'peer'
  if (subagent) return 'coordinator'
  if (line.isMeta === true || /^\s*<[\w-]+>/.test(body) || line.isCompactSummary === true) return 'host'
  return origin ? 'host' : 'human'
}

/** A command that starts by changing directory ran there, whatever directory the session stood in. */
function commandDirectory(command: string, cwd: string | null) {
  const match = /^\s*cd\s+(?:--\s+)?(?:'([^'\n]+)'|"([^"\n]+)"|([^\s;&|<>()]+))\s*(?:&&|;)/.exec(command)
  const target = match?.[1] ?? match?.[2] ?? match?.[3]
  if (!target) return { directory: cwd, moved: false }
  if (isAbsolute(target) || target.startsWith('~')) return { directory: target.replace(/\/+$/, '') || '/', moved: true }
  return { directory: cwd ? normalize(join(cwd, target)) : target, moved: true }
}

/** Reads the subject of a commit made with `-m`, including a message supplied through a here-document. */
function quietCommitSubject(command: string) {
  if (!/\bgit\b[^\n]*\bcommit\b/.test(command)) return undefined
  const message = /\s-[a-zA-Z]*m\s+(?:"((?:[^"\\]|\\[\s\S])*)"|'([^']*)')/.exec(command)
  const value = (message?.[1] ?? message?.[2] ?? '').replace(/^\$\(cat <<-?\s*'?\w+'?\s*\n/, '')
  // An amended commit or one that reads its message from a file still happened.
  return value.split('\n').map(line => line.trim()).find(Boolean)?.replace(/\\(["$`\\])/g, '$1') || ''
}

function patchText(result: Json, input: Json) {
  const hunks = list(result.structuredPatch).map(hunk => {
    const item = record(hunk)
    return `@@ -${item.oldStart},${item.oldLines} +${item.newStart},${item.newLines} @@\n` + list(item.lines).map(text).join('\n')
  })
  if (hunks.length) return hunks.join('\n')
  if (typeof input.old_string === 'string' || typeof input.new_string === 'string') {
    return text(input.old_string).split('\n').map(line => '-' + line).join('\n') + '\n' +
      text(input.new_string).split('\n').map(line => '+' + line).join('\n')
  }
  return text(input.content).split('\n').map(line => '+' + line).join('\n')
}

function resultText(block: Json, result: unknown) {
  const structured = record(result)
  if (typeof structured.stdout === 'string' || typeof structured.stderr === 'string') {
    return [text(structured.stdout), text(structured.stderr)].filter(Boolean).join('\n')
  }
  // A failed call's block carries the whole message; the structured result is often only its first line.
  return blockText(block.content) || (typeof result === 'string' ? result : '')
}

type Parsed = { drafts: Draft[]; updates: Update[] }

/** Turns one Claude Code transcript line into the events it records. */
function claudeLine(line: Json, subagent: boolean): Parsed {
  const drafts: Draft[] = []
  const updates: Update[] = []
  const at = time(line.timestamp)
  const cwd = typeof line.cwd === 'string' ? line.cwd : null
  const branch = typeof line.gitBranch === 'string' && line.gitBranch ? line.gitBranch : null
  const base = { occurred_at: at, tool: null, outcome: null, directory: cwd, branch, commit_id: null, parent_id: null, detail: null }
  const uuid = text(line.uuid)
  const message = record(line.message)
  if (line.type === 'pr-link') {
    const url = text(line.prUrl)
    drafts.push({ ...base, directory: null, branch: null, key: 'pull-request:' + url, source_id: url, kind: 'pull_request', actor: 'host',
      title: `${text(line.prRepository)}#${line.prNumber}`, body: url, detail: JSON.stringify({ number: line.prNumber, repository: line.prRepository, url }) })
  } else if (line.type === 'system' && (line.subtype === 'compact_boundary' || line.subtype === 'api_error')) {
    const failed = line.subtype === 'api_error'
    drafts.push({ ...base, key: uuid, source_id: uuid, kind: failed ? 'failure' : 'compaction', actor: 'host',
      outcome: failed ? 'error' : null, title: failed ? 'Model request failed' : 'Conversation compacted', body: text(line.content) })
  } else if (line.type === 'assistant') {
    const body = blockText(message.content)
    if (body) drafts.push({ ...base, key: uuid, source_id: uuid, kind: 'reply', actor: subagent ? 'agent' : 'model', title: short(body), body })
    for (const block of list(message.content)) {
      const use = record(block)
      if (use.type !== 'tool_use' || typeof use.id !== 'string') continue
      const name = text(use.name)
      const input = record(use.input)
      const common = { ...base, key: use.id, source_id: use.id, actor: subagent ? 'agent' : 'model', tool: name, outcome: 'pending', detail: JSON.stringify({ input }) }
      if (name === 'Bash') {
        const command = text(input.command)
        const where = commandDirectory(command, cwd)
        drafts.push({ ...common, kind: 'command', directory: where.directory, branch: where.moved ? null : branch,
          title: short(text(input.description) || command), body: command })
      } else if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') {
        const path = text(input.file_path) || text(input.notebook_path)
        drafts.push({ ...common, kind: 'edit', title: path, body: patchText({}, input) })
      } else if (name === 'AskUserQuestion') {
        const questions = list(input.questions).map(question => text(record(question).question))
        drafts.push({ ...common, kind: 'question', title: short(questions[0] ?? 'Question'), body: questions.join('\n') })
      } else if (name === 'Agent' || name === 'Task') {
        drafts.push({ ...common, kind: 'subagent', tool: text(input.subagent_type) || name,
          title: short(text(input.description) || text(input.prompt)), body: text(input.prompt) })
      } else {
        drafts.push({ ...common, kind: 'tool', title: short(name + ' ' + (text(input.file_path) || text(input.pattern) || text(input.query) || text(input.url) || text(input.description))), body: JSON.stringify(input) })
      }
    }
  } else if (line.type === 'user') {
    const results = list(message.content).map(record).filter(block => block.type === 'tool_result' && typeof block.tool_use_id === 'string')
    if (!results.length) {
      const body = blockText(message.content)
      if (!body) return { drafts, updates }
      const interrupted = body.startsWith('[Request interrupted by user')
      drafts.push({ ...base, key: uuid, source_id: uuid, kind: interrupted ? 'interruption' : 'prompt',
        actor: interrupted ? 'human' : promptActor(line, body, subagent), title: short(body), body })
    }
    for (const block of results) {
      const result = line.toolUseResult
      const structured = record(result)
      const decision = text(record(line.permissionDecision).decision)
      const output = resultText(block, result)
      const outcome = decision && decision !== 'accept' ? 'denied' : structured.interrupted === true ? 'interrupted' :
        block.is_error === true ? 'error' : 'success'
      const extra: Record<string, unknown> = {}
      let body: string | undefined
      if (Array.isArray(structured.structuredPatch) && structured.structuredPatch.length) body = patchText(structured, {})
      if (structured.answers && typeof structured.answers === 'object') {
        extra.answers = structured.answers
        body = Object.entries(record(structured.answers)).map(([question, answer]) => `${question}\n→ ${typeof answer === 'string' ? answer : JSON.stringify(answer)}`).join('\n\n')
      }
      if (typeof structured.agentId === 'string') extra.childAgentId = structured.agentId
      updates.push({ key: text(block.tool_use_id), outcome: structured.answers ? 'answered' : outcome, output, extra, body })
      // Git prints the branch and new commit ID when a commit lands.
      for (const commit of output.matchAll(/^\[([^\s\]]+)(?: \([^)]*\))? ([0-9a-f]{7,40})\] (.*)$/gm)) {
        drafts.push({ ...base, key: text(block.tool_use_id) + ':commit:' + commit[2], source_id: text(block.tool_use_id), kind: 'commit', actor: 'tool',
          tool: 'git', outcome: 'success', branch: commit[1] ?? null, commit_id: commit[2] ?? null, parent_id: text(block.tool_use_id),
          directory: null, title: short(commit[3] ?? ''), body: commit[3] ?? '' })
      }
    }
  }
  return { drafts, updates }
}

/** Turns one Codex session line into events. `state` carries the directory the latest turn context named. */
function codexLine(line: Json, state: { cwd: string | null }, sequence: number, agent: string | null = null): Parsed {
  const drafts: Draft[] = []
  const updates: Update[] = []
  const payload = record(line.payload)
  const at = time(line.timestamp)
  const base = { occurred_at: at, tool: null, outcome: null, directory: state.cwd, branch: null, commit_id: null, parent_id: null, detail: null }
  // A message with no ID of its own is named by its place in its file, which two messages never share. An agent's
  // file is indexed under its parent's session, so the agent is part of the name.
  const ordinal = (agent ? agent + ':' : '') + (typeof line.ordinal === 'number' || typeof line.ordinal === 'string' ? String(line.ordinal) : 'line-' + sequence)
  if (line.type === 'session_meta' || line.type === 'turn_context') {
    if (typeof payload.cwd === 'string') state.cwd = payload.cwd
  } else if (line.type === 'event_msg' && (payload.type === 'task_started' || payload.type === 'task_complete')) {
    const started = payload.type === 'task_started'
    const turn = text(payload.turn_id)
    drafts.push({ ...base, key: (started ? 'turn-start:' : 'turn-complete:') + turn, source_id: turn, kind: started ? 'turn.start' : 'turn.complete',
      actor: 'host', outcome: started ? null : 'completed', title: started ? 'Turn started' : short(text(payload.last_agent_message) || 'Turn completed'),
      body: started ? '' : text(payload.last_agent_message) })
  } else if (line.type === 'response_item' && payload.type === 'message' && (payload.role === 'user' || payload.role === 'assistant')) {
    const body = blockText(payload.content)
    const id = text(payload.id) || 'message:' + ordinal
    if (body) drafts.push({ ...base, key: id, source_id: id, kind: payload.role === 'user' ? 'prompt' : 'reply',
      actor: payload.role === 'user' ? (/^\s*<[\w-]+>/.test(body) ? 'host' : 'human') : 'model', title: short(body), body })
  } else if (line.type === 'response_item' && typeof payload.call_id === 'string' && text(payload.type).endsWith('_call')) {
    const name = text(payload.name) || text(payload.type)
    const raw = payload.input ?? payload.arguments ?? payload.action
    let input: unknown = raw
    if (typeof raw === 'string') {
      try {
        input = JSON.parse(raw)
      } catch {
        input = raw
      }
    }
    const fields = record(input)
    const command = Array.isArray(fields.command) ? fields.command.map(text).join(' ') : text(fields.command) || text(fields.cmd)
    const common = { ...base, key: payload.call_id, source_id: payload.call_id, actor: 'model', tool: name, outcome: 'pending', detail: JSON.stringify({ input }) }
    if (name === 'apply_patch') drafts.push({ ...common, kind: 'edit', title: 'apply_patch', body: typeof input === 'string' ? input : text(fields.input) || text(fields.patch) || JSON.stringify(input) })
    else if (command) {
      const where = commandDirectory(command, text(fields.workdir) || text(fields.cwd) || state.cwd)
      drafts.push({ ...common, kind: 'command', directory: where.directory, title: short(command), body: command })
    } else drafts.push({ ...common, kind: 'tool', title: short(name), body: typeof input === 'string' ? input : JSON.stringify(input) })
  } else if (line.type === 'response_item' && typeof payload.call_id === 'string' && text(payload.type).endsWith('_call_output')) {
    let output = typeof payload.output === 'string' ? payload.output : JSON.stringify(payload.output ?? '')
    let exit: number | undefined
    try {
      const parsed = record(JSON.parse(output))
      const code = record(parsed.metadata).exit_code
      if (typeof code === 'number') exit = code
      if (typeof parsed.output === 'string') output = parsed.output
    } catch {
      const header = /^Exit code: (-?\d+)/.exec(output)
      if (header) exit = Number(header[1])
    }
    updates.push({ key: payload.call_id, outcome: exit === undefined || exit === 0 ? 'success' : 'error', output, extra: exit === undefined ? {} : { exitCode: exit } })
  }
  return { drafts, updates }
}

/** Indexes the bytes of each preserved transcript that the index has not yet read. */
export function indexSessions(database: Database, dataDirectory: string, archiveId: string, options: { rebuild?: boolean } = {}) {
  initializeEventIndex(database)
  if (options.rebuild) database.transaction(() => database.exec('DELETE FROM events; DELETE FROM indexed_files;'))
  const files = database.query<{ session_id: string; relative_path: string; host: string; source_bytes: number; indexed_bytes: number | null; lines: number | null; state: string | null }, []>(`
    SELECT preserved.session_id, preserved.relative_path, preserved.host, preserved.source_bytes, indexed.indexed_bytes, indexed.lines, indexed.state
    FROM preserved_files AS preserved
    LEFT JOIN indexed_files AS indexed ON indexed.session_id = preserved.session_id AND indexed.relative_path = preserved.relative_path
    WHERE preserved.relative_path LIKE '%.jsonl' AND coalesce(indexed.indexed_bytes, -1) != preserved.source_bytes
    ORDER BY preserved.session_id, preserved.relative_path
  `).all()
  const summary = { files: 0, events: 0 }
  const insert = database.prepare(`INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL) ON CONFLICT (id) DO NOTHING`)
  const complete = database.prepare(`
    UPDATE events SET outcome = ?, body = coalesce(?, body),
      detail = json_patch(coalesce(detail, '{}'), ?)
    WHERE id = ?`)
  const callOf = database.query<{ id: string; session_id: string; source_file: string; sequence: number }, [string]>(
    `SELECT id, session_id, source_file, sequence FROM events WHERE source_id = ? AND kind != 'commit' LIMIT 1`)
  const commandOf = database.query<{ kind: string; body: string; directory: string | null; branch: string | null; occurred_at: number }, [string]>(
    'SELECT kind, body, directory, branch, occurred_at FROM events WHERE id = ?')
  const holds = database.query<{ held: number }, [string, string, string]>(
    `SELECT count(*) AS held FROM preserved_files WHERE session_id IN (?, ?, ?) AND relative_path = 'transcript.jsonl'`)
  const known = new Map<string, boolean>()
  const held = (session: string) => {
    if (!known.has(session)) known.set(session, (holds.get(session, 'claude:' + session, 'classic:' + session)?.held ?? 0) > 0)
    return known.get(session) ?? false
  }
  type IndexedFile = (typeof files)[number]
  type Pending = { file: IndexedFile; agent: string | null; sequence: number; update: Update; committed: boolean }
  /** Records a call's result on the event of the call. Says false when no event of that call is indexed yet. */
  function applyUpdate({ file, agent, sequence, update, committed }: Pending) {
    const output = update.output.length > outputLimit ? update.output.slice(0, outputLimit) : update.output
    const patch = JSON.stringify({ ...update.extra, output, outputLength: update.output.length })
    let id = file.session_id + ':' + update.key
    // What the result produces belongs where its call does: the same session, the same file, the same place in it.
    let owner = { session_id: file.session_id, source_file: file.relative_path, sequence }
    if (!complete.run(update.outcome, update.body ?? null, patch, id).changes) {
      // A fork can receive the result of a call its parent made, and that call's event belongs to the parent.
      const inherited = callOf.get(update.key)
      if (!inherited) return false
      id = inherited.id
      owner = inherited
      complete.run(update.outcome, update.body ?? null, patch, id)
    }
    if (update.outcome !== 'success' || committed) return true
    // A quiet commit prints nothing, so its subject comes from the command and its ID from any log line that repeats it.
    const command = commandOf.get(id)
    const subject = command?.kind === 'command' ? quietCommitSubject(command.body) : undefined
    if (!command || subject === undefined) return true
    const escaped = subject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const commit = subject ? new RegExp('^([0-9a-f]{7,40}) ' + escaped, 'm').exec(update.output)?.[1] ?? null : null
    const result = insert.run(id + ':commit:' + (commit ?? 'unprinted'), owner.session_id, owner.source_file, update.key, owner.sequence, command.occurred_at,
      'commit', 'tool', agent, 'git', 'success', command.directory, command.branch, commit, id, short(subject) || (/\s--amend\b/.test(command.body) ? 'Amend the previous commit' : 'Commit (message not on the command line)'),
      subject, null)
    summary.events += Number(result.changes)
    return true
  }
  // A result whose call is not indexed yet: its call sits in a file read later, such as a parent that sorts after its fork.
  const waiting: Pending[] = []
  for (const file of files) {
    const bytes = preservedFile(database, dataDirectory, archiveId, file.session_id, file.relative_path)
    if (!bytes) continue
    // A file shorter than what was indexed was rewritten by the host, so its earlier events no longer stand.
    const restart = file.indexed_bytes === null || file.indexed_bytes > bytes.length
    const start = restart ? 0 : file.indexed_bytes ?? 0
    const end = bytes.lastIndexOf(0x0a) + 1
    if (end <= start && !restart) continue
    const agent = /^(?:subagents|agents)\/(?:agent-)?(.+)\.jsonl$/.exec(file.relative_path)?.[1] ?? null
    // What a later line needs from the earlier ones is kept with the file, so only new lines are ever read:
    // the directory a Codex turn named, and how many opening lines a Codex agent's file copied from its parent.
    const carried = restart ? {} : record(JSON.parse(file.state ?? '{}'))
    const state = { cwd: typeof carried.cwd === 'string' ? carried.cwd : null, inherited: typeof carried.inherited === 'number' ? carried.inherited : 0 }
    let sequence = restart ? 0 : file.lines ?? 0
    database.transaction(() => {
      if (restart && file.indexed_bytes !== null) database.run('DELETE FROM events WHERE session_id = ? AND source_file = ?', [file.session_id, file.relative_path])
      for (const raw of bytes.subarray(start, Math.max(start, end)).toString('utf8').split('\n')) {
        if (!raw) continue
        sequence++
        let line: Json
        try {
          line = record(JSON.parse(raw))
        } catch {
          continue
        }
        // A forked or resumed session's file begins with a copy of its parent's lines, each still naming the parent.
        // Those events belong to the parent, so they are indexed once, from the parent's own file when the archive holds it.
        const owner = file.host === 'claude' ? text(line.sessionId) : ''
        if (owner && owner !== file.session_id.replace(/^(?:claude|classic):/, '') && held(owner)) continue
        if (file.host === 'codex' && sequence === 1 && line.type === 'session_meta') {
          const boundary = record(line.payload).subagent_history_start_ordinal
          if (typeof boundary === 'number' && Number.isInteger(boundary) && boundary > 0) state.inherited = boundary
        }
        const parsed = file.host === 'codex' ? codexLine(line, state, sequence, agent) : claudeLine(line, agent !== null)
        // Codex copies its parent's records into an agent's file before this line. They set the directory and emit nothing.
        if (file.host === 'codex' && sequence <= state.inherited) continue
        for (const draft of parsed.drafts) {
          const { key, ...event } = draft
          if (event.kind === 'commit' && event.parent_id && event.directory === null) {
            // A printed commit ran where its command ran, which the result line does not repeat.
            const call = commandOf.get(file.session_id + ':' + event.parent_id) ?? commandOf.get(callOf.get(event.parent_id)?.id ?? '')
            event.directory = call?.directory ?? null
          }
          const result = insert.run(file.session_id + ':' + key, file.session_id, file.relative_path, event.source_id, sequence, event.occurred_at,
            event.kind, event.actor, agent, event.tool, event.outcome, event.directory, event.branch, event.commit_id,
            event.parent_id ? file.session_id + ':' + event.parent_id : null, event.title, event.body, event.detail)
          summary.events += Number(result.changes)
        }
        for (const update of parsed.updates) {
          const pending = { file, agent, sequence, update, committed: parsed.drafts.some(draft => draft.kind === 'commit' && draft.parent_id === update.key) }
          if (!applyUpdate(pending)) waiting.push(pending)
        }
      }
      database.run(`INSERT INTO indexed_files VALUES (?, ?, ?, ?, ?) ON CONFLICT (session_id, relative_path)
        DO UPDATE SET indexed_bytes = excluded.indexed_bytes, lines = excluded.lines, state = excluded.state`,
      [file.session_id, file.relative_path, end, sequence, JSON.stringify(state)])
    })
    summary.files++
  }
  if (waiting.length) database.transaction(() => waiting.forEach(applyUpdate))
  resolveRepositories(database)
  return summary
}

export function readEvents(database: Database, sessionId?: string) {
  initializeEventIndex(database)
  return database.query<IndexedEvent, [string | null]>(`
    SELECT * FROM events WHERE (?1 IS NULL OR session_id = ?1) ORDER BY occurred_at, session_id, source_file, sequence, id
  `).all(sessionId ?? null)
}

export function eventIndexStatus(database: Database) {
  initializeEventIndex(database)
  return database.query<{ events: number; failures: number; files: number }, []>(`
    SELECT (SELECT count(*) FROM events) AS events,
      (SELECT count(*) FROM events WHERE outcome = 'error') AS failures,
      (SELECT count(*) FROM indexed_files) AS files
  `).get() ?? { events: 0, failures: 0, files: 0 }
}

/**
 * Names the repository of each directory events ran in, asking Git once per directory that still exists. A note
 * is recorded in a checkout too, which may be one no event ran in, so those checkouts are named the same way.
 */
export function resolveRepositories(database: Database, batch = 400) {
  initializeEventIndex(database)
  const pending = database.query<{ directory: string }, [number]>(`
    SELECT directory FROM (
      SELECT directory FROM events
      UNION SELECT json_extract(result, '$.worktreeRoot') FROM observations
    ) WHERE directory IS NOT NULL AND directory NOT IN (SELECT directory FROM event_directories) LIMIT ?
  `)
  const save = database.prepare('INSERT OR IGNORE INTO event_directories VALUES (?, ?, ?)')
  // Every directory read is recorded, with a repository or without one, so each round leaves fewer and the loop ends.
  for (let unresolved = pending.all(batch); unresolved.length; unresolved = pending.all(batch)) {
    // Ask Git before opening the write, so a slow repository never holds the archive's lock.
    const resolved = unresolved.map(({ directory }) => {
      let path = directory.startsWith('~') ? join(homedir(), directory.slice(1)) : directory
      // A removed worktree often sat inside its repository, so ask from the nearest folder that still exists.
      const present = existsSync(path)
      while (isAbsolute(path) && path !== dirname(path) && !existsSync(path)) path = dirname(path)
      if (!isAbsolute(path) || !existsSync(path)) return { directory, repository: null, root: null }
      const git = spawnSync('git', ['--no-optional-locks', '-C', path, 'rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], {
        encoding: 'utf8', timeout: 2000, env: { ...process.env, LC_ALL: 'C' },
      })
      // Inside a repository's own metadata there is no checkout, and Git still names the repository before it fails.
      const [common = '', top = ''] = (git.stdout ?? '').trim().split('\n').filter(line => isAbsolute(line))
      // Linked worktrees share one common directory, so they resolve to the repository they belong to.
      // A folder that is gone was asked from one above it, which says where its repository is and not where it sat.
      return { directory, repository: common ? common.endsWith('/.git') ? dirname(common) : common : null, root: present && git.status === 0 ? checkoutRoot(directory, path, top) : null }
    })
    database.transaction(() => {
      for (const { directory, repository, root } of resolved) save.run(directory, repository, root)
    })
  }
  database.transaction(() => database.exec(`UPDATE events SET repository = (SELECT repository FROM event_directories WHERE event_directories.directory = events.directory)
    WHERE directory IS NOT NULL AND repository IS NULL AND directory IN (SELECT directory FROM event_directories WHERE repository IS NOT NULL)`))
}

/**
 * The root of the checkout a directory sits in, written the way the directory is. A linked worktree's files are
 * named from this root, so a file is the same file in every checkout of its repository.
 */
function checkoutRoot(directory: string, path: string, top: string) {
  if (!top) return null
  let inside: string
  try {
    inside = relative(top, realpathSync(path))
  } catch {
    return null
  }
  if (!inside) return directory
  return !inside.startsWith('..') && !isAbsolute(inside) && directory.endsWith('/' + inside) ? directory.slice(0, -inside.length - 1) : null
}

const label = z.string().min(1).max(128)
export const eventFilters = z.object({
  query: z.string().trim().min(1).max(256).optional(),
  kind: label.optional(), actor: label.optional(), tool: label.optional(), outcome: label.optional(),
  repository: z.string().min(1).max(4096).optional(), directory: z.string().min(1).max(4096).optional(),
  branch: z.string().min(1).max(256).optional(), agent: label.optional(), session: z.string().min(1).max(256).optional(),
  from: z.number().int().nonnegative().optional(), to: z.number().int().nonnegative().optional(),
  order: z.enum(['oldest', 'newest']).default('oldest'),
  limit: z.number().int().min(1).max(500).default(50),
  after: z.string().regex(/^\d{1,16}:\d{1,16}$/).optional(),
})
export const eventSelection = z.object({
  id: z.string().min(1).max(512),
  offset: z.number().int().nonnegative().default(0),
  maximumBytes: z.number().int().min(256).max(32_768).default(8192),
})

/** Quotes each word so punctuation in a query is matched as text, never read as search syntax. */
function matchExpression(query: string) {
  return query.split(/\s+/).filter(Boolean).map(word => '"' + word.replaceAll('"', '""') + '"').join(' ')
}

type EventRow = IndexedEvent & { rowid: number }

/** Applies the owner's path exclusions to a path an event carries as metadata, as they apply to its text. */
function excludePath(path: string | null, excludedPaths: readonly string[]) {
  return path === null || !excludedPaths.length ? path : projectRedaction(path, excludedPaths)
}

function summarize(row: EventRow, excludedPaths: readonly string[]) {
  return {
    id: row.id, at: row.occurred_at, session: row.session_id, agent: row.agent_id, kind: row.kind, actor: row.actor,
    tool: row.tool, outcome: row.outcome, directory: excludePath(row.directory, excludedPaths), repository: excludePath(row.repository, excludedPaths), branch: row.branch,
    commit: row.commit_id, parent: row.parent_id, title: projectExcerpt(row.title, excludedPaths, 320),
  }
}

/**
 * Finds events by what they are. Text leaves the archive only after redaction and path exclusions.
 * Historian's own tool calls are left out unless asked for by tool, so a search never matches an earlier search.
 */
export function searchEvents(database: Database, input: unknown, excludedPaths: readonly string[] = []) {
  const { rows, next } = eventPage(database, eventFilters.parse(input))
  return {
    matches: rows.map(row => ({ ...summarize(row, excludedPaths), excerpt: projectExcerpt(row.body, excludedPaths, 320) })),
    next,
  }
}

export type RecordedEvent = ReturnType<typeof summarize> & {
  body: string; error: string | null; answers: string | null
  /** The root of the checkout the event ran in, when Git could still say. */
  root: string | null
  /** Every file a change names, read from the whole change before its text is shortened. */
  paths: string[]
}

/** The files a change names. A Codex patch names each file inside the patch, relative to where it ran. */
function changedPaths(row: EventRow, excludedPaths: readonly string[]) {
  if (row.kind !== 'edit') return []
  const paths = row.title === 'apply_patch'
    ? [...row.body.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map(match => (match[1] ?? '').trim()).filter(Boolean)
    : [row.title]
  return paths.map(path => projectExcerpt(path, excludedPaths, 4096))
}

/**
 * Reads every event a selection matches, oldest first, already redacted. An export reads the record through this,
 * so it applies the same filters as search and nothing verbatim reaches a file meant to be shared.
 */
export function* eachEvent(database: Database, input: unknown, excludedPaths: readonly string[] = [], bodyBytes = 2048): Generator<RecordedEvent> {
  let after: string | undefined
  let roots: Map<string, string> | undefined
  do {
    const { rows, next } = eventPage(database, eventFilters.parse({ ...record(input), order: 'oldest', limit: 500, after }))
    roots ??= new Map(database.query<{ directory: string; root: string }, []>('SELECT directory, root FROM event_directories WHERE root IS NOT NULL').all().map(place => [place.directory, place.root]))
    for (const row of rows) {
      const detail = row.detail ? record(JSON.parse(row.detail)) : {}
      const failed = row.outcome === 'error' || row.outcome === 'denied'
      yield {
        ...summarize(row, excludedPaths),
        body: projectExcerpt(row.body, excludedPaths, bodyBytes),
        root: excludePath(row.directory ? roots.get(row.directory) ?? null : null, excludedPaths),
        paths: changedPaths(row, excludedPaths),
        error: failed && text(detail.output) ? projectExcerpt(text(detail.output), excludedPaths, 400) : null,
        answers: detail.answers ? projectExcerpt(Object.values(record(detail.answers)).map(String).join('; '), excludedPaths, 400) : null,
      }
    }
    after = next ?? undefined
  } while (after)
}

function eventPage(database: Database, filters: z.infer<typeof eventFilters>) {
  initializeEventIndex(database)
  const newest = filters.order === 'newest'
  const [afterTime, afterRow] = (filters.after ?? '').split(':').map(Number)
  const rows = database.query<EventRow, Record<string, string | number | null>>(`
    SELECT events.rowid AS rowid, events.* FROM events
    WHERE ($query IS NULL OR events.rowid IN (SELECT rowid FROM events_text WHERE events_text MATCH $query))
      AND ($kind IS NULL OR kind = $kind) AND ($actor IS NULL OR actor = $actor)
      AND ($tool IS NULL OR tool = $tool) AND ($outcome IS NULL OR outcome = $outcome)
      AND ($tool IS NOT NULL OR tool IS NULL OR tool NOT LIKE 'mcp!_!_plugin!_historian!_%' ESCAPE '!')
      AND ($repository IS NULL OR repository = $repository)
      AND ($directory IS NULL OR directory = $directory OR directory LIKE $directoryPrefix ESCAPE '!')
      AND ($branch IS NULL OR branch = $branch) AND ($agent IS NULL OR agent_id = $agent)
      AND ($session IS NULL OR session_id = $session)
      AND ($from IS NULL OR occurred_at >= $from) AND ($to IS NULL OR occurred_at <= $to)
      AND ($afterTime IS NULL OR ${newest ? '(occurred_at, events.rowid) < ($afterTime, $afterRow)' : '(occurred_at, events.rowid) > ($afterTime, $afterRow)'})
    ORDER BY occurred_at ${newest ? 'DESC' : 'ASC'}, events.rowid ${newest ? 'DESC' : 'ASC'}
    LIMIT $limit
  `).all({
    $query: filters.query ? matchExpression(filters.query) : null,
    $kind: filters.kind ?? null, $actor: filters.actor ?? null, $tool: filters.tool ?? null, $outcome: filters.outcome ?? null,
    $repository: filters.repository ?? null, $directory: filters.directory ?? null,
    $directoryPrefix: filters.directory ? filters.directory.replace(/[!%_]/g, '!$&').replace(/\/+$/, '') + '/%' : null,
    $branch: filters.branch ?? null, $agent: filters.agent ?? null, $session: filters.session ?? null,
    $from: filters.from ?? null, $to: filters.to ?? null,
    $afterTime: filters.after ? afterTime ?? null : null, $afterRow: filters.after ? afterRow ?? null : null,
    $limit: filters.limit + 1,
  })
  const page = rows.slice(0, filters.limit)
  const last = page.at(-1)
  return { rows: page, next: rows.length > filters.limit && last ? `${last.occurred_at}:${last.rowid}` : null }
}

/** Reads one event in full, a bounded window at a time, with the events it produced. */
export function getEvent(database: Database, input: unknown, excludedPaths: readonly string[] = []) {
  initializeEventIndex(database)
  const selection = eventSelection.parse(input)
  const row = database.query<EventRow, [string]>('SELECT rowid AS rowid, * FROM events WHERE id = ?').get(selection.id)
  if (!row) return null
  const detail = row.detail ? record(JSON.parse(row.detail)) : {}
  const output = text(detail.output)
  const children = database.query<EventRow, [string]>('SELECT rowid AS rowid, * FROM events WHERE parent_id = ? ORDER BY occurred_at, rowid').all(row.id)
  // Redact the whole body before cutting a window, so a window can never start in the middle of a secret.
  const body = projectRedaction(row.body, excludedPaths)
  const whole = Buffer.from(body)
  // A window begins and ends between characters, so a character that straddles a boundary is read whole by the next window.
  const boundary = (offset: number) => {
    let at = Math.min(offset, whole.length)
    while (at > 0 && at < whole.length && (whole[at]! & 0xc0) === 0x80) at--
    return at
  }
  const from = boundary(selection.offset)
  let to = boundary(from + selection.maximumBytes)
  // A window too small for the character it starts on still takes that character, so reading always moves forward.
  if (to <= from && from < whole.length) {
    to = from + 1
    while (to < whole.length && (whole[to]! & 0xc0) === 0x80) to++
  }
  const window = whole.subarray(from, to)
  return {
    ...summarize(row, excludedPaths),
    body: window.toString('utf8'),
    bodyBytes: whole.length,
    next: to < whole.length ? to : null,
    ...(output ? { output: projectExcerpt(output, excludedPaths, selection.maximumBytes), outputLength: detail.outputLength ?? output.length } : {}),
    ...(detail.answers ? { answers: projectExcerpt(JSON.stringify(detail.answers), excludedPaths, 32_768) } : {}),
    ...(typeof detail.childAgentId === 'string' ? { childAgent: detail.childAgentId } : {}),
    ...(typeof detail.exitCode === 'number' ? { exitCode: detail.exitCode } : {}),
    source: { file: row.source_file, id: row.source_id, line: row.sequence },
    produced: children.map(child => summarize(child, excludedPaths)),
  }
}
