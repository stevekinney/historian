import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { archiveFilename, Database } from './archive-storage.ts'
import { initializeEventIndex } from './event-index.ts'
import { gitEnvironment, type ProjectIdentity } from './project-identity.ts'

/**
 * Where one session's record stands:
 * - `complete`: every file is copied, and every transcript file is read into the event index;
 * - `copying`: the copy of some file, a transcript or a stored tool result or workflow file, has not reached the end of its source;
 * - `awaiting-index`: copied bytes the index has not read yet, which includes a line the host is still writing;
 * - `no-transcript`: hooks captured the session, and the archive holds no transcript for it.
 */
export type SessionState = 'complete' | 'copying' | 'awaiting-index' | 'no-transcript'

export type SessionCoverage = {
  session: string
  host: string | null
  state: SessionState
  files: number
  transcripts: number
  transcriptBytes: number
  indexedBytes: number
  indexedLines: number
  events: number
  captured: number
  lastActivity: number | null
}

/** Reconciles each session's preserved transcript with its indexed events and its hook captures. */
export function sessionCoverage(database: Database): SessionCoverage[] {
  initializeEventIndex(database)
  // Only transcript files are indexed. Stored tool results and workflow files are copied and never read into events.
  return database.query<Omit<SessionCoverage, 'state'> & { incomplete: number }, []>(`
    WITH preserved AS (
      SELECT p.session_id, max(p.host) AS host, count(*) AS files, sum(p.complete = 0) AS incomplete,
        sum(p.relative_path LIKE '%.jsonl') AS transcripts,
        sum(CASE WHEN p.relative_path LIKE '%.jsonl' THEN p.source_bytes ELSE 0 END) AS transcriptBytes,
        sum(CASE WHEN p.relative_path LIKE '%.jsonl' THEN min(coalesce(i.indexed_bytes, 0), p.source_bytes) ELSE 0 END) AS indexedBytes,
        sum(coalesce(i.lines, 0)) AS indexedLines, max(p.updated_at) AS updated
      FROM preserved_files p LEFT JOIN indexed_files i ON i.session_id = p.session_id AND i.relative_path = p.relative_path
      GROUP BY p.session_id
    ), captured AS (
      SELECT session_id, count(*) AS captured, max(recorded_at) AS recorded FROM observations
      WHERE json_extract(result, '$.source') = 'capture' GROUP BY session_id
    ), counted AS (SELECT session_id, count(*) AS events FROM events GROUP BY session_id),
    sessions AS (SELECT session_id FROM preserved UNION SELECT session_id FROM captured)
    SELECT sessions.session_id AS session, preserved.host, coalesce(files, 0) AS files, coalesce(incomplete, 0) AS incomplete,
      coalesce(transcripts, 0) AS transcripts, coalesce(transcriptBytes, 0) AS transcriptBytes,
      coalesce(indexedBytes, 0) AS indexedBytes, coalesce(indexedLines, 0) AS indexedLines,
      coalesce(events, 0) AS events, coalesce(captured, 0) AS captured,
      nullif(max(coalesce(updated, 0), coalesce(recorded, 0)), 0) AS lastActivity
    FROM sessions LEFT JOIN preserved USING (session_id) LEFT JOIN captured USING (session_id) LEFT JOIN counted USING (session_id)
    ORDER BY lastActivity DESC, session
  `).all().map(({ incomplete, ...row }) => ({
    ...row,
    state: row.files === 0 ? 'no-transcript' : incomplete > 0 ? 'copying' : row.indexedBytes < row.transcriptBytes ? 'awaiting-index' : 'complete',
  }))
}

/** Counts sessions by state and lists the most recent ones that are not complete. */
export function coverageSummary(database: Database, listed = 20) {
  const sessions = sessionCoverage(database)
  const count = (state: SessionState) => sessions.filter(session => session.state === state).length
  return {
    sessions: sessions.length,
    complete: count('complete'),
    copying: count('copying'),
    awaitingIndex: count('awaiting-index'),
    withoutTranscript: count('no-transcript'),
    incomplete: sessions.filter(session => session.state !== 'complete').slice(0, listed),
  }
}

export type RelatedArchive = {
  archiveId: string
  schema?: number
  observations?: number
  firstWrite?: number | null
  lastWrite?: number | null
  /** How many of its records this archive does not already hold. */
  missingHere?: number
  unreadable?: true
}

const roots = `SELECT json_extract(result, '$.projectRoot') AS root FROM observations
  UNION SELECT json_extract(result, '$.worktreeRoot') FROM observations`

/** Every root this archive has recorded, with the one it was opened from. */
export function recordedRoots(database: Database, identity: ProjectIdentity) {
  const recorded = database.query<{ root: string | null }, []>(roots).all().map(row => row.root)
  return new Set([identity.projectRoot, identity.worktreeRoot, ...recorded].filter((root): root is string => Boolean(root)))
}

/**
 * Opens another archive for reading only. Opening it the usual way would migrate it, and an archive this
 * project no longer writes to stays as its last writer left it.
 */
function readSibling<Result>(dataDirectory: string, archiveId: string, read: (database: Database) => Result) {
  const database = new Database(archiveFilename(dataDirectory, archiveId), true)
  try {
    database.exec('PRAGMA busy_timeout = 250; PRAGMA query_only = ON;')
    return read(database)
  } finally {
    database.close()
  }
}

function siblingIds(dataDirectory: string, own: string) {
  const projects = join(dataDirectory, 'projects')
  if (!existsSync(projects)) return []
  return readdirSync(projects).filter(name => /^[\da-f]{64}$/.test(name) && name !== own &&
    existsSync(archiveFilename(dataDirectory, name))).sort()
}

/**
 * Names every other archive that recorded one of this archive's project paths. An archive that holds
 * no record naming a path, such as one with transcripts only, cannot be matched.
 */
export function relatedArchives(database: Database, dataDirectory: string, identity: ProjectIdentity): RelatedArchive[] {
  const known = recordedRoots(database, identity)
  // This archive's record IDs, read once and only when another archive turns out to be related.
  let own: Set<string> | undefined
  const held = (id: string) => (own ??= new Set(database.query<{ id: string }, []>('SELECT id FROM observations').all().map(row => row.id))).has(id)
  const related: RelatedArchive[] = []
  for (const archiveId of siblingIds(dataDirectory, identity.archiveId)) {
    try {
      const sibling = readSibling(dataDirectory, archiveId, other => {
        if (!other.query<{ root: string | null }, []>(roots).all().some(row => row.root !== null && known.has(row.root))) return undefined
        return {
          schema: other.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version,
          ...other.query<{ observations: number; firstWrite: number | null; lastWrite: number | null }, []>(
            'SELECT count(*) AS observations, min(recorded_at) AS firstWrite, max(recorded_at) AS lastWrite FROM observations').get(),
          ids: other.query<{ id: string }, []>('SELECT id FROM observations').all().map(row => row.id),
        }
      })
      if (!sibling) continue
      const { ids, ...summary } = sibling
      let missingHere = 0
      for (const id of ids) if (!held(id)) missingHere++
      related.push({ archiveId, ...summary, missingHere })
    } catch {
      // Unreadable is reported, because an archive nobody can open may still be this project's history.
      related.push({ archiveId, unreadable: true })
    }
  }
  return related
}

export type RelatedRecord = { archiveId: string; id: string; recordedAt: number; result: string; note: string | null }

/** Reads the records of every related archive that this archive does not already hold, oldest first. */
export function relatedRecords(database: Database, dataDirectory: string, identity: ProjectIdentity) {
  const seen = new Set(database.query<{ id: string }, []>('SELECT id FROM observations').all().map(row => row.id))
  const records: RelatedRecord[] = []
  const archives = relatedArchives(database, dataDirectory, identity)
  for (const archive of archives) {
    if (archive.unreadable) continue
    try {
      const rows = readSibling(dataDirectory, archive.archiveId, other => other.query<{ id: string; recordedAt: number; result: string; note: string | null }, []>(
        'SELECT id, recorded_at AS recordedAt, result, note FROM observations ORDER BY recorded_at, rowid',
      ).all())
      for (const row of rows) {
        // Two archives can hold the same record, when one began as a copy of the other.
        if (seen.has(row.id)) continue
        seen.add(row.id)
        records.push({ archiveId: archive.archiveId, ...row })
      }
    } catch {
      archive.unreadable = true
    }
  }
  return { archives, records: records.sort((left, right) => left.recordedAt - right.recordedAt) }
}

/**
 * Says whether a directory a session ran in is part of this archive's project: one of the paths it has recorded,
 * a worktree its repository lists now, or a directory inside one of those and inside no other repository.
 * A directory that no longer exists and was never recorded is not claimed.
 */
export function projectDirectories(database: Database, identity: ProjectIdentity) {
  const env = gitEnvironment()
  const git = (directory: string, ...args: string[]) => {
    const result = spawnSync('git', ['--no-optional-locks', '-C', directory, ...args], { env, encoding: 'utf8', timeout: 2000 })
    return result.status === 0 ? result.stdout : ''
  }
  const real = (path: string) => {
    try {
      return realpathSync(path)
    } catch {
      return path
    }
  }
  const known = new Set([...recordedRoots(database, identity)].map(real))
  for (const line of git(identity.worktreeRoot, 'worktree', 'list', '--porcelain').split('\n')) {
    if (line.startsWith('worktree ')) known.add(real(line.slice('worktree '.length)))
  }
  const answers = new Map<string, boolean>()
  return (directory: string) => {
    if (!answers.has(directory)) {
      const path = real(directory)
      const top = known.has(path) || !existsSync(path) ? '' : git(path, 'rev-parse', '--show-toplevel').trim()
      // Outside any repository, a directory belongs only when it sits under a recorded path of a project that is not one either.
      const inside = identity.kind === 'directory' && existsSync(path) && !top && [...known].some(root => path.startsWith(root + '/'))
      answers.set(directory, known.has(path) || (top !== '' && known.has(real(top))) || inside)
    }
    return answers.get(directory) ?? false
  }
}
