import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { Database as BunDatabase } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import type { ProjectIdentity } from './project-identity.ts'
import { capturedReceiptSchema, captureSettings, legacyCaptureDefaults, projectExcerpt, type IncomingEvidence } from './capture-record.ts'
import type { CaptureLoss } from '../plugin/hooks/capture-policy.ts'

const busyTimeoutMs = 2500
const sqliteBusy = 5
const bunDatabase = process.versions.bun ? (await import('bun:sqlite')).Database : undefined

type Bindings = SQLInputValue[] | Record<string, SQLInputValue>
type ParametersFor<Parameters extends Bindings> = Parameters extends SQLInputValue[] ? Parameters : [Parameters]

/** Provides typed archive queries and synchronous SQLite transactions in Node and Bun. */
export class Database implements Disposable {
  private readonly connection: BunDatabase | DatabaseSync

  constructor(filename: string, readOnly = false) {
    this.connection = bunDatabase ? new bunDatabase(filename, { readonly: readOnly }) : new DatabaseSync(filename, { readOnly })
  }

  exec(sql: string) {
    this.connection.exec(sql)
  }

  prepare(sql: string) {
    return this.connection instanceof DatabaseSync ? this.connection.prepare(sql) : this.connection.query(sql)
  }

  close() {
    this.connection.close()
  }

  [Symbol.dispose]() {
    this.close()
  }

  query<Row, Parameters extends Bindings>(sql: string) {
    const statement = this.prepare(sql)
    return {
      get: (...parameters: ParametersFor<Parameters>) => (Reflect.apply(statement.get, statement, parameters) as Row | undefined) ?? null,
      all: (...parameters: ParametersFor<Parameters>) => Reflect.apply(statement.all, statement, parameters) as Row[],
    }
  }

  run(sql: string, parameters: SQLInputValue[] = []) {
    const statement = this.prepare(sql)
    Reflect.apply(statement.run, statement, parameters)
  }

  get inTransaction() {
    return this.connection instanceof DatabaseSync ? this.connection.isTransaction : this.connection.inTransaction
  }

  transaction<Result>(execute: () => Result, mode: 'DEFERRED' | 'IMMEDIATE' = 'IMMEDIATE'): Result {
    this.exec('BEGIN ' + mode)
    try {
      const result = execute()
      this.exec('COMMIT')
      return result
    } catch (error) {
      // Some SQLite failures automatically roll back the transaction.
      if (this.inTransaction) this.exec('ROLLBACK')
      throw error
    }
  }
}

const decisionTables = `
  CREATE TABLE synthesis_result (
    observation_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE, model TEXT NOT NULL, recipe TEXT NOT NULL,
    label TEXT NOT NULL, result TEXT NOT NULL, recorded_at INTEGER NOT NULL
  );
  CREATE TABLE synthesis_usage (
    observation_id TEXT PRIMARY KEY REFERENCES synthesis_result(observation_id) ON DELETE CASCADE, usage TEXT NOT NULL
  );
  CREATE TABLE synthesis_result_source (
    observation_id TEXT PRIMARY KEY REFERENCES synthesis_result(observation_id) ON DELETE CASCADE,
    evidence_ids TEXT NOT NULL, first_observed_at INTEGER NOT NULL, last_observed_at INTEGER NOT NULL
  );
`

/**
 * Moves an archive to schema 3: decisions are recorded on request, so the per-turn job queue, its leases and its
 * daily budgets are dropped. Decisions already recorded are kept. Their table loses its link to the queue first,
 * because dropping the queue with that link in place would delete them.
 */
function retireSynthesisQueue(database: Database) {
  database.transaction(() => {
    // Another process may have migrated between the first read of the version and this lock.
    if (database.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version === 3) return
    const exists = (table: string) => database.query('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', table) !== null
    const count = (table: string) => database.query<{ rows: number }, []>(`SELECT count(*) AS rows FROM ${table}`).get()?.rows ?? 0
    const kept = ['synthesis_result', 'synthesis_usage', 'synthesis_result_source'].filter(exists)
    const before = kept.map(count)
    for (const table of kept) database.exec(`CREATE TABLE kept_${table} AS SELECT * FROM ${table}`)
    for (const table of [
      'synthesis_usage', 'synthesis_result_source', 'synthesis_result', 'synthesis_lease', 'synthesis_attempt',
      'synthesis_failure', 'synthesis_budget', 'synthesis_owner_budget', 'synthesis_jobs',
    ]) database.exec(`DROP TABLE IF EXISTS ${table}`)
    database.exec(decisionTables)
    // Parents before children, so each copied row finds the decision set it belongs to.
    for (const table of ['synthesis_result', 'synthesis_usage', 'synthesis_result_source'].filter(table => kept.includes(table))) {
      database.exec(`INSERT INTO ${table} SELECT * FROM kept_${table}; DROP TABLE kept_${table}`)
    }
    if (kept.some((table, index) => count(table) !== before[index])) throw new Error('Archive migration would lose recorded decisions')
    database.exec('PRAGMA user_version = 3')
  })
}

/**
 * Says whether another connection held the lock. SQLite reports several busy conditions, such as recovering the
 * log while another process opens the same new archive. Bun names the exact one in `code` and numbers it in `errno`.
 * Node numbers it in `errcode`. The low byte of the number is the busy code in every case.
 */
export function isBusy(error: unknown) {
  if (!(error instanceof Error)) return false
  const { code, errno, errcode } = error as Error & { code?: unknown; errno?: unknown; errcode?: unknown }
  return (typeof code === 'string' && code.startsWith('SQLITE_BUSY')) ||
    [errno, errcode].some(number => typeof number === 'number' && (number & 0xff) === sqliteBusy)
}

function enableWriteAheadLogging(database: Database) {
  const deadline = performance.now() + busyTimeoutMs
  const wait = new Int32Array(new SharedArrayBuffer(4))
  // SQLite can skip its busy handler during a journal-mode lock upgrade.
  database.exec('PRAGMA busy_timeout = 0;')
  try {
    while (true) {
      try {
        const mode = database.query<{ journal_mode: string }, []>('PRAGMA journal_mode = WAL;').get()
        if (mode?.journal_mode !== 'wal') throw new Error('Could not initialize archive write-ahead logging')
        return
      } catch (error) {
        const remaining = deadline - performance.now()
        if (!isBusy(error) || remaining <= 0) throw error
        Atomics.wait(wait, 0, 0, Math.min(10, remaining))
      }
    }
  } finally {
    database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`)
  }
}

export function archiveFilename(dataDirectory: string, archiveId: string) {
  if (!isAbsolute(dataDirectory) || !/^[\da-f]{64}$/.test(archiveId)) throw new Error('Invalid archive location')
  return join(dataDirectory, 'projects', archiveId, 'history.sqlite')
}

// Only the shared archive schema belongs in the capture writer.
export function openArchiveDatabase(dataDirectory: string, archiveId: string) {
  const filename = archiveFilename(dataDirectory, archiveId)
  mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
  const database = new Database(filename)
  try {
    database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;`)
    const version = database.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version
    if (version === 0) {
      enableWriteAheadLogging(database)
      database.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS archive_state (
          id INTEGER PRIMARY KEY CHECK (id = 1), paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1))
        );
        INSERT OR IGNORE INTO archive_state (id) VALUES (1);
        CREATE TABLE IF NOT EXISTS capture_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL
        );
        -- Persist the new archive's opt-in policy so old settings can retain their effective allowance.
        INSERT OR IGNORE INTO capture_settings VALUES (1, '{}');
        CREATE TABLE IF NOT EXISTS capture_health (
          id INTEGER PRIMARY KEY CHECK (id = 1), lost INTEGER NOT NULL DEFAULT 0,
          last_failure_at INTEGER
        );
        INSERT OR IGNORE INTO capture_health (id) VALUES (1);
        CREATE TABLE IF NOT EXISTS bindings (
          token TEXT PRIMARY KEY, project_root TEXT NOT NULL, operation TEXT NOT NULL,
          expires_at INTEGER NOT NULL, context TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS binding_expiry ON bindings (expires_at);
        CREATE TABLE IF NOT EXISTS images (
          sha256 TEXT PRIMARY KEY, bytes BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS observations (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL, tool_use_id TEXT NOT NULL,
          request_hash TEXT NOT NULL, recorded_at INTEGER NOT NULL, result TEXT NOT NULL,
          note TEXT, image_sha256 TEXT REFERENCES images(sha256),
          UNIQUE (session_id, tool_use_id)
        );
        CREATE TABLE IF NOT EXISTS operation_receipts (
          operation TEXT NOT NULL, retry_key TEXT NOT NULL, request_hash TEXT NOT NULL,
          observation_id TEXT NOT NULL REFERENCES observations(id) ON DELETE CASCADE,
          PRIMARY KEY (operation, retry_key)
        );
        PRAGMA user_version = 1;
        COMMIT;
      `)
    } else if (version !== 1 && version !== 2 && version !== 3) throw new Error('Unsupported archive schema')
    if (version !== 2 && version !== 3) {
      database.transaction(() => database.exec(`
        CREATE TABLE IF NOT EXISTS capture_losses (
          session_id TEXT NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL,
          agent_id TEXT NOT NULL, reason TEXT NOT NULL, recorded_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, kind, source_id, agent_id)
        );
        CREATE INDEX IF NOT EXISTS capture_losses_recorded ON capture_losses(recorded_at);
        PRAGMA user_version = 2;
      `))
    }
    if (version !== 3) retireSynthesisQueue(database)
    return database
  } catch (error) {
    database.close()
    throw error
  }
}

export function readCaptureSettings(database: Database) {
  const row = database.query<{ value: string }, []>('SELECT value FROM capture_settings WHERE id = 1').get()
  // Settings saved before decisions moved to on-request recording still carry the retired daily allowance.
  const { automaticRequestsPerDay: _retired, ...stored } = JSON.parse(row?.value ?? '{}')
  return { ...legacyCaptureDefaults, ...captureSettings.parse(stored) }
}

export function writeCapture(database: Database, identity: ProjectIdentity, events: IncomingEvidence[], dropped = 0, now = Date.now(), losses: CaptureLoss[] = []) {
  return database.transaction(() => {
    if (database.query<{ paused: number }, []>('SELECT paused FROM archive_state WHERE id = 1').get()?.paused) return 0
    const policy = readCaptureSettings(database)
    const saveObservation = database.prepare(`
        INSERT INTO observations VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT (session_id, tool_use_id) DO NOTHING`)
    let inserted = 0
    for (const event of events) {
      const path = event.path
      if (path && policy.excludedPaths.some(prefix => path === prefix || path.startsWith(prefix + '/'))) continue
      const text = event.text && projectExcerpt(event.text, policy.excludedPaths, policy.excerptBytes) || undefined
      const receipt = capturedReceiptSchema.parse({
        ...event, text, archiveId: identity.archiveId, projectRoot: identity.projectRoot,
        worktreeRoot: identity.worktreeRoot, branch: identity.branch, commit: identity.commit,
        id: randomUUID(), recordedAt: now, source: 'capture',
        turnId: event.turnId ?? null, agentId: event.agentId ?? null, redactionVersion: 1,
      })
      const deduplicationKey = JSON.stringify(['capture', event.kind, event.sourceId, event.agentId ?? null])
      const result = saveObservation.run(receipt.id, event.sessionId, deduplicationKey, '', now, JSON.stringify(receipt), null)
      if (!result.changes) continue
      inserted++
    }
    if (losses.length) {
      const saveLoss = database.prepare(`INSERT OR IGNORE INTO capture_losses
        SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (
          SELECT 1 FROM observations WHERE session_id = ? AND tool_use_id = ?
        )`)
      for (const { sessionId, kind, sourceId, agentId, reason } of losses) {
        const key = JSON.stringify(['capture', kind, sourceId, agentId ?? null])
        dropped += Number(saveLoss.run(sessionId, kind, sourceId, agentId ?? '', reason, now, sessionId, key).changes)
      }
    }
    if (dropped) database.run('UPDATE capture_health SET lost = lost + ?, last_failure_at = ? WHERE id = 1', [dropped, now])
    return inserted
  })
}
