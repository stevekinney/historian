import type { Database } from './archive-storage.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { observationText, projectExcerpt } from './capture-record.ts'
import {
  classifierLabels, evidenceItem, extractionInstructions, prepareSynthesisEvidence, synthesisRecipe,
  SynthesisEvidenceError, validateExtractedHistory,
} from './decision-evidence.ts'

const model = 'haiku'
const leaseDuration = 120_000
const synthesisUsage = z.object({
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  cache_read_input_tokens: z.number().int().nonnegative(),
  cache_creation_input_tokens: z.number().int().nonnegative(),
})
const leaseInput = z.object({ token: z.uuid() })
export const synthesisCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('acquire') }),
  leaseInput.extend({ action: z.literal('classify'), label: z.enum(classifierLabels).nullable() }),
  leaseInput.extend({ action: z.literal('finish'), text: z.string().max(65_536), usage: synthesisUsage.optional() }),
  leaseInput.extend({ action: z.literal('fail'), reason: z.enum(['classifier_failed', 'completion_failed']) }),
])
type Command = z.infer<typeof synthesisCommand>
type Lease = {
  token: string; observation_id: string; expires_at: number; phase: string
  prompt: string; fingerprint: string; explicit: number; label: string | null
}

/** Installs lease, result, and daily budget tables in the project archive. */
export function initializeSynthesis(database: Database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS synthesis_lease (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), token TEXT NOT NULL,
      observation_id TEXT NOT NULL REFERENCES synthesis_jobs(observation_id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL, phase TEXT NOT NULL, prompt TEXT NOT NULL,
      fingerprint TEXT NOT NULL, explicit INTEGER NOT NULL, label TEXT
    );
    CREATE TABLE IF NOT EXISTS synthesis_result (
      observation_id TEXT PRIMARY KEY REFERENCES synthesis_jobs(observation_id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL UNIQUE, model TEXT NOT NULL, recipe TEXT NOT NULL,
      label TEXT NOT NULL, result TEXT NOT NULL, recorded_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS synthesis_usage (
      observation_id TEXT PRIMARY KEY REFERENCES synthesis_result(observation_id) ON DELETE CASCADE,
      usage TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS synthesis_result_source (
      observation_id TEXT PRIMARY KEY REFERENCES synthesis_result(observation_id) ON DELETE CASCADE,
      evidence_ids TEXT NOT NULL, first_observed_at INTEGER NOT NULL, last_observed_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS synthesis_budget (
      day TEXT PRIMARY KEY, requests INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS synthesis_owner_budget (
      day TEXT PRIMARY KEY, used INTEGER NOT NULL, remaining INTEGER NOT NULL, through_row INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS synthesis_attempt (
      token TEXT PRIMARY KEY, observation_id TEXT NOT NULL REFERENCES synthesis_jobs(observation_id) ON DELETE CASCADE,
      stage TEXT NOT NULL, state TEXT NOT NULL, reserved_at INTEGER NOT NULL, finished_at INTEGER,
      model TEXT NOT NULL, recipe TEXT NOT NULL, owner_authorized INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS synthesis_attempt_observation ON synthesis_attempt (observation_id);
    CREATE TABLE IF NOT EXISTS synthesis_failure (
      observation_id TEXT PRIMARY KEY REFERENCES synthesis_jobs(observation_id) ON DELETE CASCADE,
      reason TEXT NOT NULL
    );
  `)
}

function calendarDay(now: number) {
  const date = new Date(now)
  return JSON.stringify([date.getFullYear(), date.getMonth() + 1, date.getDate()])
}

function requestBudget(database: Database, allowance: number, day: string) {
  const used = database.query<{ requests: number }, [string]>('SELECT requests FROM synthesis_budget WHERE day = ?')
    .get(day)?.requests ?? 0
  const owner = database.query<{ used: number; remaining: number; through_row: number }, [string]>(
    'SELECT used, remaining, through_row FROM synthesis_owner_budget WHERE day = ?',
  ).get(day)
  const automaticRemaining = Math.max(0, allowance - (used - (owner?.used ?? 0)))
  return { used, automaticRemaining, owner }
}

/** Sets today's extra request count for observations already in the queue. */
export function authorizeSynthesis(database: Database, requests: number, now: number) {
  database.run(`INSERT INTO synthesis_owner_budget VALUES (?, 0, ?, (SELECT coalesce(max(rowid), 0) FROM observations))
    ON CONFLICT(day) DO UPDATE SET remaining = excluded.remaining, through_row = excluded.through_row`, [calendarDay(now), requests])
}

export function synthesisSummary(database: Database, allowance: number, now = Date.now()) {
  const { used, automaticRemaining, owner } = requestBudget(database, allowance, calendarDay(now))
  return {
    used, remaining: automaticRemaining, ownerRemaining: owner?.remaining ?? 0, ownerUsed: owner?.used ?? 0,
    uncertainAttempts: database.query<{ count: number }, []>("SELECT count(*) AS count FROM synthesis_attempt WHERE state = 'uncertain'").get()?.count ?? 0,
    failures: database.query<{ reason: string }, []>('SELECT reason FROM synthesis_failure ORDER BY rowid DESC LIMIT 10').all(),
  }
}

/** Advances a single project worker transaction and reserves each request before returning it. */
export function advanceSynthesis(database: Database, command: Command, readPolicy: () => { automaticRequestsPerDay: number; excludedPaths: string[] }, now = Date.now()) {
  return database.transaction(() => {
    const state = database.query<{ paused: number }, []>('SELECT paused FROM archive_state WHERE id = 1').get()
    if (state?.paused) return { state: 'paused' }
    const { automaticRequestsPerDay: allowance, excludedPaths } = readPolicy()
    const lease = database.query<Lease, []>('SELECT * FROM synthesis_lease').get()
    const day = calendarDay(now)
    const budget = requestBudget(database, allowance, day)
    const ownerLimit = budget.owner?.remaining ? budget.owner.through_row : 0
    function reserve(observationRow: number, id: string, stage: 'classify' | 'complete', token: string) {
      if (!budget.automaticRemaining) {
        if (observationRow > ownerLimit || !ownerLimit) return false
        database.run('UPDATE synthesis_owner_budget SET used = used + 1, remaining = remaining - 1 WHERE day = ?', [day])
      }
      database.run(`INSERT INTO synthesis_budget VALUES (?, 1)
        ON CONFLICT(day) DO UPDATE SET requests = requests + 1`, [day])
      database.run("INSERT INTO synthesis_attempt VALUES (?, ?, ?, 'reserved', ?, NULL, ?, ?, ?)",
        [token, id, stage, now, model, synthesisRecipe, Number(!budget.automaticRemaining)])
      return true
    }
    function settle(token: string, state: 'answered' | 'failed' | 'uncertain') {
      database.run("UPDATE synthesis_attempt SET state = ?, finished_at = ? WHERE token = ? AND state = 'reserved'", [state, now, token])
    }
    function reserveCompletion(lease: Lease) {
      const observation = database.query<{ ordinal: number }, [string]>('SELECT rowid AS ordinal FROM observations WHERE id = ?').get(lease.observation_id)
      const token = randomUUID()
      if (!observation || !reserve(observation.ordinal, lease.observation_id, 'complete', token)) return { state: 'budget' }
      database.run("UPDATE synthesis_lease SET token = ?, phase = 'finish', expires_at = ? WHERE token = ?",
        [token, now + leaseDuration, lease.token])
      return { state: 'complete', token, model, prompt: lease.prompt, system: extractionInstructions }
    }
    function release(id: string, status: 'done' | 'pending' | 'failed', reason?: string) {
      database.run('DELETE FROM synthesis_lease WHERE observation_id = ?', [id])
      database.run('UPDATE synthesis_jobs SET status = ? WHERE observation_id = ?', [status, id])
      if (reason) database.run('INSERT OR REPLACE INTO synthesis_failure VALUES (?, ?)', [id, reason])
    }

    if (command.action === 'acquire') {
      if (lease?.phase === 'deferred') return reserveCompletion(lease)
      if (lease && lease.expires_at > now) return { state: 'busy' }
      if (lease) {
        settle(lease.token, 'uncertain')
        release(lease.observation_id, 'pending')
      }
      if (!budget.automaticRemaining && !ownerLimit) return { state: 'budget' }
      const job = database.query<{ id: string; session_id: string; result: string; ordinal: number }, [number, number]>(`
        SELECT observations.id, observations.session_id, observations.result, observations.rowid AS ordinal
        FROM synthesis_jobs JOIN observations ON observations.id = synthesis_jobs.observation_id
        WHERE synthesis_jobs.status = 'pending' AND (?1 > 0 OR observations.rowid <= ?2)
        ORDER BY observations.rowid LIMIT 1
      `).get(budget.automaticRemaining, ownerLimit)
      if (!job) return { state: 'idle' }
      const target = JSON.parse(job.result)
      type SourceRow = { id: string; result: string; note: string | null; text: string | null }
      const rows = database.query<SourceRow, [string, string]>(`
        SELECT id, result, note, ${observationText} AS text FROM observations WHERE session_id = ?
        AND rowid <= (SELECT rowid FROM observations WHERE id = ?)
        AND text IS NOT NULL
        ORDER BY rowid DESC LIMIT 24
      `).all(job.session_id, job.id)
      // A deliberate evidence reference can bring an earlier session into the current job.
      const referenced = database.query<SourceRow, [string]>(
        `SELECT id, result, note, ${observationText} AS text FROM observations WHERE id = ?`,
      )
      const referenceIds = [...new Set(rows.flatMap(row => {
        const { noteMetadata } = JSON.parse(row.result) as { noteMetadata?: { evidenceIds?: string[] } }
        return noteMetadata?.evidenceIds?.map(id => id.split(':')[0]) ?? []
      }))].slice(0, 12)
      const included = new Map(rows.map(row => [row.id, row]))
      const referencedRows = referenceIds.flatMap(id => included.get(id) ?? referenced.get(id) ?? [])
      const ordered = new Map([...rows.slice(0, 1), ...referencedRows, ...rows].map(row => [row.id, row]))
      const unique = new Set<string>()
      const evidence = [...ordered.values()].flatMap(row => {
        const record = JSON.parse(row.result)
        const text = projectExcerpt(row.text ?? '', excludedPaths)
        const attribution = record.actor ?? (record.agentId ? 'agent' : row.note ? 'model' : 'unknown')
        const key = JSON.stringify([record.sessionId, record.turnId, record.agentId, attribution, text])
        if (!text || unique.has(key)) return []
        unique.add(key)
        return [evidenceItem.parse({
          id: row.id, text, observedAt: record.observedAt ?? record.recordedAt,
          actor: attribution,
          source: row.note ? 'note' : 'capture',
        })]
      })
      const prepared = prepareSynthesisEvidence(evidence, model)
      if (!prepared.evidence.length || database.query('SELECT 1 FROM synthesis_result WHERE fingerprint = ?').get(prepared.fingerprint)) {
        release(job.id, 'done')
        return { state: 'done' }
      }
      // Diagnose the job's own evidence even when adjacent context contains an explicit decision.
      const explicit = prepareSynthesisEvidence(evidence.filter(item =>
        item.id === job.id || (target.turnId && rows.some(row =>
          row.id === item.id && JSON.parse(row.result).turnId === target.turnId))), model).explicit
      const token = randomUUID()
      if (!reserve(job.ordinal, job.id, 'classify', token)) return { state: 'budget' }
      database.run('INSERT INTO synthesis_lease VALUES (1, ?, ?, ?, ?, ?, ?, ?, NULL)',
        [token, job.id, now + leaseDuration, 'classify', prepared.prompt, prepared.fingerprint, Number(explicit)])
      return { state: 'classify', token, model, labels: classifierLabels, prompt: prepared.prompt }
    }

    if (!lease || lease.token !== command.token || lease.expires_at <= now) return { state: 'stale' }
    if (command.action === 'fail') {
      settle(command.token, 'failed')
      release(lease.observation_id, 'failed', command.reason)
      return { state: 'failed' }
    }
    if (command.action === 'classify' && lease.phase === 'classify') {
      settle(command.token, 'answered')
      if (!command.label && !lease.explicit) {
        release(lease.observation_id, 'failed', 'classifier_no_match')
        return { state: 'failed' }
      }
      if (command.label === 'routine work' && !lease.explicit) {
        release(lease.observation_id, 'done')
        return { state: 'done' }
      }
      database.run("UPDATE synthesis_lease SET phase = 'deferred', label = ? WHERE token = ?",
        [command.label ?? 'unclear', lease.token])
      return reserveCompletion(lease)
    }

    if (command.action !== 'finish' || lease.phase !== 'finish') return { state: 'stale' }
    try {
      const sources = z.array(evidenceItem).min(1).parse(JSON.parse(lease.prompt))
      const result = validateExtractedHistory(command.text, sources)
      if (result.claims.some(claim => [claim.topic, claim.statement, claim.rationale?.text ?? ''].some(text => projectExcerpt(text, excludedPaths) !== text))) {
        throw new SynthesisEvidenceError('historian_response_excluded_content')
      }
      database.run('INSERT INTO synthesis_result VALUES (?, ?, ?, ?, ?, ?, ?)',
        [lease.observation_id, lease.fingerprint, model, synthesisRecipe, lease.label, JSON.stringify(result), now])
      const times = sources.map(source => source.observedAt)
      database.run('INSERT INTO synthesis_result_source VALUES (?, ?, ?, ?)', [
        lease.observation_id, JSON.stringify(sources.map(source => source.id)), Math.min(...times), Math.max(...times),
      ])
      if (command.usage) database.run('INSERT INTO synthesis_usage VALUES (?, ?)', [lease.observation_id, JSON.stringify(command.usage)])
      settle(command.token, 'answered')
      release(lease.observation_id, 'done')
      return { state: 'done', claims: result.claims.length }
    } catch (error) {
      if (!(error instanceof SynthesisEvidenceError)) throw error
      settle(command.token, 'failed')
      release(lease.observation_id, 'failed', error.message)
      return { state: 'failed' }
    }
  })
}
