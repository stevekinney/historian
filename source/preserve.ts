import { createHash } from 'node:crypto'
import {
  appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
  rmSync, statSync, truncateSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { z } from 'zod'
import { archiveFilename, type Database } from './archive-storage.ts'

const chunkBytes = 8 * 1024 * 1024
const fingerprintBytes = 4096
const maximumFiles = 10_000
const maximumDepth = 6
const staleLockMs = 120_000
const sessionPattern = /^\w[\w.:-]{0,127}$/
const segmentPattern = /^[\w.@+ -]{1,255}$/

export const preserveRequest = z.object({
  sessionId: z.string().regex(sessionPattern),
  host: z.enum(['claude', 'codex']),
  transcriptPath: z.string().min(1).max(4096).refine(isAbsolute),
  agentTranscriptPaths: z.array(z.string().min(1).max(4096).refine(isAbsolute)).max(256).optional(),
})
export type PreserveRequest = z.infer<typeof preserveRequest>
export type PreserveOptions = { budgetBytes?: number; catchUp?: boolean; now?: number }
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

function fingerprint(path: string, offset: number) {
  return createHash('sha256').update(readRange(path, Math.max(0, offset - fingerprintBytes), offset)).digest('hex')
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
    const outcome = preserveOne(database, dataDirectory, archiveId, session, budget - result.bytes, now)
    result.files += outcome.files
    result.bytes += outcome.bytes
    if (!outcome.complete) result.complete = false
    if (outcome.busy && session === request) result.busy = true
  }
  return result
}

function preserveOne(
  database: Database, dataDirectory: string, archiveId: string, request: PreserveRequest, budget: number, now: number,
): PreserveResult {
  const lock = join(transcriptsDirectory(dataDirectory, archiveId), request.sessionId.replaceAll(':', '-'), '.lock')
  const mainFile = lstatSync(request.transcriptPath, { throwIfNoEntry: false })
  if (!mainFile?.isFile()) return { files: 0, bytes: 0, complete: true }
  if (!acquire(lock, now)) return { files: 0, bytes: 0, complete: false, busy: true }
  const result: PreserveResult = { files: 0, bytes: 0, complete: true }
  const read = database.query<Row, [string, string]>('SELECT * FROM preserved_files WHERE session_id = ? AND relative_path = ?')
  try {
    for (const { relative, source } of requestFiles(request)) {
      if (result.bytes >= budget) {
        result.complete = false
        break
      }
      const file = lstatSync(source, { throwIfNoEntry: false })
      if (!file?.isFile()) continue
      const row = read.get(request.sessionId, relative)
      if (row?.complete && row.source_bytes === file.size && row.source_modified_at === file.mtimeMs) continue
      const stored = storedPath(dataDirectory, archiveId, request.sessionId, relative)
      // A complete file other than an append-only transcript changed in place, so its stored prefix proves nothing.
      const extend = row !== null && file.size >= row.source_bytes && (!row.complete || relative.endsWith('.jsonl')) &&
        existsSync(stored) && fingerprint(source, row.source_bytes) === row.tail_sha256
      let offset = extend ? row.source_bytes : 0
      let storedBytes = extend ? row.stored_bytes : 0
      mkdirSync(dirname(stored), { recursive: true, mode: 0o700 })
      // Bytes past the acknowledged length came from a process that died before recording them.
      if (existsSync(stored)) truncateSync(stored, storedBytes)
      else writeFileSync(stored, '', { mode: 0o600 })
      let copied = 0
      while (offset < file.size && result.bytes + copied < budget) {
        const chunk = readRange(source, offset, Math.min(file.size, offset + chunkBytes))
        if (!chunk.length) break
        const compressed = gzipSync(chunk)
        appendFileSync(stored, compressed)
        offset += chunk.length
        storedBytes += compressed.length
        copied += chunk.length
      }
      const complete = offset >= file.size
      database.run(`
        INSERT INTO preserved_files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (session_id, relative_path) DO UPDATE SET
          host = excluded.host, source_path = excluded.source_path, source_bytes = excluded.source_bytes,
          stored_bytes = excluded.stored_bytes, tail_sha256 = excluded.tail_sha256,
          source_modified_at = excluded.source_modified_at, complete = excluded.complete, updated_at = excluded.updated_at
      `, [request.sessionId, relative, request.host, source, offset, storedBytes, fingerprint(source, offset),
        file.mtimeMs, complete ? 1 : 0, now])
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

/** Preserves every session whose main transcript sits directly in a host transcript folder the owner names. */
export function backfillSessions(database: Database, dataDirectory: string, archiveId: string, directory: string, host: 'claude' | 'codex' = 'claude') {
  if (!isAbsolute(directory)) throw new Error('historian_invalid_transcript_directory')
  const summary = { sessions: 0, files: 0, bytes: 0, paused: false }
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name < right.name ? -1 : 1)) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
    const request = preserveRequest.safeParse({
      sessionId: (host === 'codex' ? 'codex:' : '') + entry.name.slice(0, -'.jsonl'.length), host,
      transcriptPath: join(directory, entry.name),
    })
    if (!request.success) continue
    const result = preserveSession(database, dataDirectory, archiveId, request.data)
    if (result.paused) return { ...summary, paused: true }
    summary.sessions++
    summary.files += result.files
    summary.bytes += result.bytes
  }
  return summary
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
