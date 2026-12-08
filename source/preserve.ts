import { createHash } from 'node:crypto'
import {
  appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync,
  renameSync, rmSync, statSync, truncateSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import * as zlib from 'node:zlib'
import { gunzipSync, gzipSync } from 'node:zlib'
import { z } from 'zod'
import { archiveFilename, type Database } from './archive-storage.ts'

const chunkBytes = 8 * 1024 * 1024
const fingerprintBytes = 4096
const maximumFiles = 10_000
const maximumDepth = 6
const agentsPerRequest = 256
const staleLockMs = 120_000
const sessionPattern = /^\w[\w.:-]{0,127}$/
const segmentPattern = /^[\w.@+ -]{1,255}$/

export const preserveRequest = z.object({
  sessionId: z.string().regex(sessionPattern),
  host: z.enum(['claude', 'codex']),
  transcriptPath: z.string().min(1).max(4096).refine(isAbsolute),
  agentTranscriptPaths: z.array(z.string().min(1).max(4096).refine(isAbsolute)).max(agentsPerRequest).optional(),
})
export type PreserveRequest = z.infer<typeof preserveRequest>
export type PreserveOptions = {
  budgetBytes?: number; catchUp?: boolean; now?: number
  /** Compares every stored byte with its source before extending a file, which reads both whole. For runs with no time limit. */
  verify?: boolean
  /** Runs after a file's bytes are stored and before its row is written, so a test can interleave a purge. */
  beforeCommit?: () => void
}
export type PreserveResult = { files: number; bytes: number; complete: boolean; paused?: true; busy?: true }

type Row = {
  session_id: string; relative_path: string; host: string; source_path: string
  source_bytes: number; stored_bytes: number; tail_sha256: string; source_modified_at: number; complete: number
}

/** Installs the ledger that says how much of each host file the archive has acknowledged. */
export function initializePreservation(database: Database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS preserved_files (
      session_id TEXT NOT NULL, relative_path TEXT NOT NULL, host TEXT NOT NULL, source_path TEXT NOT NULL,
      source_bytes INTEGER NOT NULL, stored_bytes INTEGER NOT NULL, tail_sha256 TEXT NOT NULL,
      source_modified_at REAL NOT NULL, complete INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, relative_path)
    );
  `)
}

export function transcriptsDirectory(dataDirectory: string, archiveId: string) {
  return join(dirname(archiveFilename(dataDirectory, archiveId)), 'transcripts')
}

function relativePath(value: string) {
  const segments = value.split('/')
  if (segments.length > maximumDepth + 1 || segments.some(segment => segment === '.' || segment === '..' || !segmentPattern.test(segment))) {
    throw new Error('historian_invalid_preserved_path')
  }
  return value
}

function storedPath(dataDirectory: string, archiveId: string, sessionId: string, relative: string) {
  if (!sessionPattern.test(sessionId)) throw new Error('historian_invalid_session')
  return join(transcriptsDirectory(dataDirectory, archiveId), sessionId.replaceAll(':', '-'), relativePath(relative) + '.gz')
}

/** Reads a byte range without loading the rest of a large transcript. */
function readRange(path: string, start: number, end: number) {
  const buffer = Buffer.alloc(Math.max(0, end - start))
  const descriptor = openSync(path, 'r')
  try {
    let filled = 0
    while (filled < buffer.length) {
      const count = readSync(descriptor, buffer, filled, buffer.length - filled, start + filled)
      if (!count) break
      filled += count
    }
    return buffer.subarray(0, filled)
  } finally {
    closeSync(descriptor)
  }
}

/**
 * Identifies the first `offset` bytes of a file by their opening and closing windows. A host that rewrites a
 * transcript replaces its opening lines, so the opening window catches a rewrite the closing one would miss.
 */
function fingerprint(path: string, offset: number) {
  // Nothing read yet is the same for every file, and is known without opening one that may not be there.
  if (!offset) return createHash('sha256').digest('hex')
  return createHash('sha256').update(readRange(path, 0, Math.min(fingerprintBytes, offset)))
    .update(readRange(path, Math.max(0, offset - fingerprintBytes), offset)).digest('hex')
}

/** Says whether the stored copy holds exactly the first `bytes` of the source. */
function storedMatches(source: string, stored: string, bytes: number, storedBytes: number) {
  const copy = createHash('sha256')
  try {
    copy.update(gunzipSync(readRange(stored, 0, storedBytes)))
  } catch {
    return false
  }
  const original = createHash('sha256')
  for (let offset = 0; offset < bytes; offset += chunkBytes) original.update(readRange(source, offset, Math.min(bytes, offset + chunkBytes)))
  return copy.digest('hex') === original.digest('hex')
}

function tableExists(database: Database, name: string) {
  return Boolean(database.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

/** Lists the regular files of a session folder, never following a link out of it. */
function sessionFiles(folder: string) {
  const found: { relative: string; source: string }[] = []
  function walk(prefix: string, depth: number) {
    let entries
    try {
      entries = readdirSync(join(folder, prefix), { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries.sort((left, right) => left.name < right.name ? -1 : 1)) {
      if (found.length >= maximumFiles || !segmentPattern.test(entry.name)) continue
      const relative = prefix ? prefix + '/' + entry.name : entry.name
      if (entry.isDirectory() && depth < maximumDepth) walk(relative, depth + 1)
      else if (entry.isFile()) found.push({ relative, source: join(folder, relative) })
    }
  }
  walk('', 1)
  return found
}

function requestFiles(request: PreserveRequest) {
  const files = [{ relative: 'transcript.jsonl', source: request.transcriptPath }]
  // Claude Code keeps a session's subagents, stored tool results and workflows in a folder named after the main file.
  if (request.host === 'claude' && request.transcriptPath.endsWith('.jsonl')) {
    files.push(...sessionFiles(request.transcriptPath.slice(0, -'.jsonl'.length)))
  }
  for (const path of request.agentTranscriptPaths ?? []) {
    const name = basename(path)
    if (segmentPattern.test(name)) files.push({ relative: 'agents/' + name, source: path })
  }
  return files
}

function isRunning(processId: number) {
  if (!Number.isInteger(processId) || processId <= 0) return false
  try {
    process.kill(processId, 0)
    return true
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
  }
}

function acquire(lock: string, now: number) {
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
      return true
    } catch {
      try {
        // A holder the host killed at its time limit never releases its lock.
        if (now - statSync(lock).mtimeMs < staleLockMs && isRunning(Number(readFileSync(lock, 'utf8')))) return false
        unlinkSync(lock)
      } catch {
        // Another process released or replaced the lock; try once more.
      }
    }
  }
  return false
}

function isPaused(database: Database) {
  return Boolean(database.query<{ paused: number }, []>('SELECT paused FROM archive_state WHERE id = 1').get()?.paused)
}

/**
 * Copies a session's host files into the archive, appending only bytes it has not yet acknowledged.
 * Stored files are concatenated gzip members, so a later run extends a file without rewriting it.
 */
export function preserveSession(
  database: Database, dataDirectory: string, archiveId: string, input: PreserveRequest, options: PreserveOptions = {},
): PreserveResult {
  const request = preserveRequest.parse(input)
  initializePreservation(database)
  if (isPaused(database)) return { files: 0, bytes: 0, complete: false, paused: true }
  const now = options.now ?? Date.now()
  const budget = options.budgetBytes ?? Infinity
  const result: PreserveResult = { files: 0, bytes: 0, complete: true }
  const pending = [request]
  if (options.catchUp) {
    const known = database.query<{ session_id: string; host: string; source_path: string }, [string]>(`
      SELECT session_id, host, source_path FROM preserved_files WHERE relative_path = 'transcript.jsonl' AND session_id != ?
    `).all(request.sessionId)
    for (const session of known) {
      const parsed = preserveRequest.safeParse({ sessionId: session.session_id, host: session.host, transcriptPath: session.source_path })
      if (parsed.success) pending.push(parsed.data)
    }
  }
  for (const session of pending) {
    if (result.bytes >= budget) {
      result.complete = false
      break
    }
    const outcome = preserveOne(database, dataDirectory, archiveId, session, budget - result.bytes, now, options)
    result.files += outcome.files
    result.bytes += outcome.bytes
    if (outcome.paused) return { ...result, complete: false, paused: true }
    if (!outcome.complete) result.complete = false
    if (outcome.busy && session === request) result.busy = true
  }
  return result
}

function preserveOne(
  database: Database, dataDirectory: string, archiveId: string, request: PreserveRequest, budget: number, now: number,
  options: PreserveOptions = {},
): PreserveResult {
  const lock = join(transcriptsDirectory(dataDirectory, archiveId), request.sessionId.replaceAll(':', '-'), '.lock')
  const mainFile = lstatSync(request.transcriptPath, { throwIfNoEntry: false })
  if (!mainFile?.isFile()) return { files: 0, bytes: 0, complete: true }
  if (!acquire(lock, now)) return { files: 0, bytes: 0, complete: false, busy: true }
  const result: PreserveResult = { files: 0, bytes: 0, complete: true }
  const read = database.query<Row, [string, string]>('SELECT * FROM preserved_files WHERE session_id = ? AND relative_path = ?')
  const write = `
    INSERT INTO preserved_files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (session_id, relative_path) DO UPDATE SET
      host = excluded.host, source_path = excluded.source_path, source_bytes = excluded.source_bytes,
      stored_bytes = excluded.stored_bytes, tail_sha256 = excluded.tail_sha256,
      source_modified_at = excluded.source_modified_at, complete = excluded.complete, updated_at = excluded.updated_at`
  // A purge removes this session's folder, lock included, and leaves the archive paused. Either one ends this run.
  const purged = () => isPaused(database) || !existsSync(lock)
  try {
    const files = requestFiles(request)
    // A hook names an agent's file once, when the agent stops. Its path is recorded before any byte is copied,
    // so a later run finishes a copy the first one had no room for.
    for (const { relative, source } of files) {
      if (!relative.startsWith('agents/') || read.get(request.sessionId, relative)) continue
      database.transaction(() => {
        if (!isPaused(database)) database.run(write, [request.sessionId, relative, request.host, source, 0, 0, fingerprint(source, 0), 0, 0, now])
      })
    }
    const recorded = database.query<{ relative_path: string; source_path: string }, [string]>(
      "SELECT relative_path, source_path FROM preserved_files WHERE session_id = ? AND relative_path LIKE 'agents/%' ORDER BY relative_path",
    ).all(request.sessionId)
    for (const agent of recorded) {
      if (!files.some(file => file.relative === agent.relative_path)) files.push({ relative: agent.relative_path, source: agent.source_path })
    }
    for (const { relative, source } of files) {
      if (result.bytes >= budget) {
        result.complete = false
        break
      }
      const file = lstatSync(source, { throwIfNoEntry: false })
      if (!file?.isFile()) continue
      const row = read.get(request.sessionId, relative)
      if (row?.complete && row.source_bytes === file.size && row.source_modified_at === file.mtimeMs && !options.verify) continue
      const stored = storedPath(dataDirectory, archiveId, request.sessionId, relative)
      // A complete file other than an append-only transcript changed in place, so its stored prefix proves nothing.
      // A stored file shorter than the ledger says lost bytes, and extending it would pad it with zeros.
      const extend = row !== null && file.size >= row.source_bytes && (!row.complete || relative.endsWith('.jsonl')) &&
        (lstatSync(stored, { throwIfNoEntry: false })?.size ?? -1) >= row.stored_bytes &&
        fingerprint(source, row.source_bytes) === row.tail_sha256 &&
        (!options.verify || storedMatches(source, stored, row.source_bytes, row.stored_bytes))
      if (extend && row.complete && row.source_bytes === file.size) continue
      let offset = extend ? row.source_bytes : 0
      let storedBytes = extend ? row.stored_bytes : 0
      let copied = 0
      let stopped = false
      // A copy from the start is written beside the stored file and takes its place only when its row is written,
      // so an interrupted one never costs the bytes already held.
      const target = extend ? stored : stored + '.partial'
      try {
        mkdirSync(dirname(stored), { recursive: true, mode: 0o700 })
        // Bytes past the acknowledged length came from a process that died before recording them.
        if (extend) truncateSync(stored, storedBytes)
        else writeFileSync(target, '', { mode: 0o600 })
        while (offset < file.size && result.bytes + copied < budget) {
          if (purged()) {
            stopped = true
            break
          }
          const chunk = readRange(source, offset, Math.min(file.size, offset + chunkBytes))
          if (!chunk.length) break
          const compressed = gzipSync(chunk)
          appendFileSync(target, compressed)
          offset += chunk.length
          storedBytes += compressed.length
          copied += chunk.length
        }
      } catch (error) {
        // The folder was removed under this run.
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
        stopped = true
      }
      options.beforeCommit?.()
      const complete = offset >= file.size
      const committed = !stopped && database.transaction(() => {
        if (purged()) return false
        // A file copied again from its start no longer matches what was read from the earlier copy.
        if (!extend && row && tableExists(database, 'indexed_files')) {
          database.run('DELETE FROM events WHERE session_id = ? AND source_file = ?', [request.sessionId, relative])
          database.run('DELETE FROM indexed_files WHERE session_id = ? AND relative_path = ?', [request.sessionId, relative])
        }
        if (!extend) renameSync(target, stored)
        database.run(write, [request.sessionId, relative, request.host, source, offset, storedBytes, fingerprint(source, offset), file.mtimeMs, complete ? 1 : 0, now])
        return true
      })
      if (!committed) {
        // A purge took the folder: nothing this run stored may outlive it. A pause keeps what was acknowledged before.
        if (!existsSync(lock)) rmSync(stored, { force: true })
        else if (extend && existsSync(stored)) truncateSync(stored, row.stored_bytes)
        if (!extend) rmSync(target, { force: true })
        return { ...result, complete: false, paused: true }
      }
      result.files++
      result.bytes += copied
      if (!complete) {
        result.complete = false
        break
      }
    }
  } finally {
    rmSync(lock, { force: true })
  }
  return result
}

export type BackfillSummary = {
  sessions: number; files: number; bytes: number; paused: boolean
  /** Codex sessions left alone because they ran in another project. */
  otherProjects: number
  /** Files whose first line could not be read as a Codex session. */
  unreadable: number
}

type CodexFile = { path: string; id: string; directory: string | null; parent: string | null; bytes: number }

/** Reads who a Codex session file belongs to from its first line. A compressed file is read whole. */
function codexFile(path: string): CodexFile | undefined {
  try {
    let line: Buffer
    let bytes: number
    if (path.endsWith('.zst')) {
      if (typeof zlib.zstdDecompressSync !== 'function') return undefined
      line = zlib.zstdDecompressSync(readFileSync(path))
      bytes = line.length
    } else {
      bytes = statSync(path).size
      line = readRange(path, 0, Math.min(bytes, chunkBytes))
    }
    const end = line.indexOf(0x0a)
    const meta = z.object({
      type: z.literal('session_meta'),
      payload: z.object({ id: z.string().min(1), cwd: z.string().optional(), parent_thread_id: z.string().min(1).nullish(), source: z.unknown().optional() }),
    }).parse(JSON.parse(line.subarray(0, end < 0 ? line.length : end).toString('utf8')))
    const spawned = z.object({ subagent: z.object({ thread_spawn: z.object({ parent_thread_id: z.string().min(1) }) }) })
      .safeParse(meta.payload.source)
    return {
      path, bytes, id: meta.payload.id, directory: meta.payload.cwd ?? null,
      // Codex has named the parent in either place; the usage reader gives the top-level field the same precedence.
      parent: meta.payload.parent_thread_id ?? (spawned.success ? spawned.data.subagent.thread_spawn.parent_thread_id : null),
    }
  } catch {
    return undefined
  }
}

/** Finds every Codex session file under a store that nests them by date. */
function codexFiles(directory: string) {
  const found: string[] = []
  function walk(folder: string, depth: number) {
    let entries
    try {
      entries = readdirSync(folder, { withFileTypes: true })
    } catch {
      // A folder that is missing or closed to this user holds nothing to read. Codex makes its second folder only when it first archives a session.
      return
    }
    for (const entry of entries.sort((left, right) => left.name < right.name ? -1 : 1)) {
      if (entry.isDirectory() && depth < maximumDepth) walk(join(folder, entry.name), depth + 1)
      else if (entry.isFile() && /^rollout-.+\.jsonl(?:\.zst)?$/.test(entry.name)) found.push(join(folder, entry.name))
    }
  }
  walk(directory, 1)
  return found
}

/**
 * Preserves the sessions in a host transcript folder the owner names.
 *
 * A Claude Code folder belongs to one project and holds each session's main file directly. A Codex store holds every
 * project's sessions, nested by date and mostly compressed, so each file is read for the directory it ran in and only
 * those `belongs` accepts are kept. A session keeps the ID its hooks record under, so a backfilled transcript and the
 * captures of the same session are one session.
 */
export function backfillSessions(
  database: Database, dataDirectory: string, archiveId: string, directory: string | string[], host: 'claude' | 'codex' = 'claude',
  belongs: (directory: string) => boolean = () => false,
): BackfillSummary {
  const directories = [directory].flat()
  if (!directories.length || !directories.every(isAbsolute)) throw new Error('historian_invalid_transcript_directory')
  const summary: BackfillSummary = { sessions: 0, files: 0, bytes: 0, paused: false, otherProjects: 0, unreadable: 0 }
  const requests: unknown[] = []
  let scratch: string | undefined
  /** A compressed file is expanded beside nothing else, under a private folder removed when the backfill ends. */
  const readable = (path: string) => {
    if (!path.endsWith('.zst')) return path
    scratch ??= mkdtempSync(join(tmpdir(), 'historian-backfill-'))
    const expanded = join(scratch, basename(path).slice(0, -'.zst'.length))
    writeFileSync(expanded, zlib.zstdDecompressSync(readFileSync(path)), { mode: 0o600 })
    return expanded
  }
  try {
    if (host === 'claude') {
      initializePreservation(database)
      const recorded = database.query<{ held: number }, [string]>(
        'SELECT (SELECT count(*) FROM preserved_files WHERE session_id = ?1) + (SELECT count(*) FROM observations WHERE session_id = ?1) AS held')
      for (const folder of directories) {
        for (const entry of readdirSync(folder, { withFileTypes: true }).sort((left, right) => left.name < right.name ? -1 : 1)) {
          if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
          const name = entry.name.slice(0, -'.jsonl'.length)
          // The standalone hooks record a Claude Code session as `classic:<id>`.
          const sessionId = recorded.get('classic:' + name)?.held ? 'classic:' + name : name
          requests.push({ sessionId, host, transcriptPath: join(folder, entry.name) })
        }
      }
    } else {
      const byId = new Map<string, CodexFile>()
      for (const path of directories.flatMap(codexFiles)) {
        const file = codexFile(path)
        if (!file) summary.unreadable++
        // Codex can hold one session in two files, such as a copy left behind when it compressed the other. The longer one is the whole session.
        else if (file.bytes >= (byId.get(file.id)?.bytes ?? 0)) byId.set(file.id, file)
      }
      const files = [...byId.values()]
      /**
       * The session an agent's file is kept with: the one at the top of its chain of spawns. An agent whose
       * spawning session is in none of the folders stands as a session of its own, so its work is still kept.
       */
      const origin = (file: CodexFile) => {
        let current = file
        for (let depth = 0; current.parent && depth < 16; depth++) {
          const parent = byId.get(current.parent)
          if (!parent) break
          current = parent
        }
        return current
      }
      // Each file is placed with its session once, so a store of many files is read through once.
      const agentsOf = new Map<CodexFile, CodexFile[]>()
      for (const file of files) {
        const main = origin(file)
        if (main === file) agentsOf.set(main, agentsOf.get(main) ?? [])
        else agentsOf.set(main, [...agentsOf.get(main) ?? [], file])
      }
      for (const [main, agents] of agentsOf) {
        if (!main.directory || !belongs(main.directory)) {
          summary.otherProjects++
          continue
        }
        // A spawned agent's file is kept with the session that spawned it, as the hooks keep it. One request carries
        // a bounded number of files, so a session with more agents than that is preserved over several requests.
        for (let start = 0; start === 0 || start < agents.length; start += agentsPerRequest) {
          const batch = agents.slice(start, start + agentsPerRequest)
          requests.push(() => ({
            sessionId: 'codex:' + main.id, host, transcriptPath: readable(main.path), agentTranscriptPaths: batch.map(agent => readable(agent.path)),
          }))
        }
      }
    }
    const counted = new Set<string>()
    for (const pending of requests) {
      const request = preserveRequest.safeParse(typeof pending === 'function' ? pending() : pending)
      if (!request.success) continue
      const result = preserveSession(database, dataDirectory, archiveId, request.data, { verify: true })
      if (result.paused) return { ...summary, paused: true }
      if (!counted.has(request.data.sessionId)) summary.sessions++
      counted.add(request.data.sessionId)
      summary.files += result.files
      summary.bytes += result.bytes
      if (scratch) for (const name of readdirSync(scratch)) rmSync(join(scratch, name), { force: true })
    }
    return summary
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  }
}

/** Returns the original bytes of one preserved file, or null when the archive holds none. */
export function preservedFile(database: Database, dataDirectory: string, archiveId: string, sessionId: string, relative: string) {
  const stored = storedPath(dataDirectory, archiveId, sessionId, relative)
  initializePreservation(database)
  const row = database.query<{ stored_bytes: number }, [string, string]>(
    'SELECT stored_bytes FROM preserved_files WHERE session_id = ? AND relative_path = ?',
  ).get(sessionId, relative)
  if (!row || !existsSync(stored)) return null
  const bytes = readFileSync(stored).subarray(0, row.stored_bytes)
  return bytes.length ? gunzipSync(bytes) : Buffer.alloc(0)
}

export function preservationStatus(database: Database) {
  initializePreservation(database)
  return database.query<{ sessions: number; files: number; bytes: number; incomplete: number }, []>(`
    SELECT count(DISTINCT session_id) AS sessions, count(*) AS files, coalesce(sum(source_bytes), 0) AS bytes,
      coalesce(sum(complete = 0), 0) AS incomplete
    FROM preserved_files
  `).get() ?? { sessions: 0, files: 0, bytes: 0, incomplete: 0 }
}

/** Removes every preserved file and its ledger rows. */
export function purgePreservation(database: Database, dataDirectory: string, archiveId: string) {
  initializePreservation(database)
  database.run('DELETE FROM preserved_files')
  rmSync(transcriptsDirectory(dataDirectory, archiveId), { recursive: true, force: true })
}
