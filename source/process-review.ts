import type { Database } from './archive-storage.ts'
import { z } from 'zod'
import { evidenceReference, historyFilters, historyReferenceInScope } from './history-lookup.ts'
import { projectExcerpt } from './capture-record.ts'
import { ArchiveError } from './project-identity.ts'

const shortText = z.string().trim().min(1).max(1024)
const finding = z.object({
  stage: z.enum(['intake', 'plan-review', 'design', 'code-review']),
  text: shortText,
  kind: z.enum(['observation', 'hypothesis', 'counterexample']),
  evidenceIds: z.array(evidenceReference).min(1).max(6),
})
const experiment = z.object({ finding: z.number().int().min(0).max(9), change: shortText, successMeasure: shortText })
const localId = z.string().regex(/^[a-z0-9-]{8,64}$/)
const reviewScope = historyFilters.pick({ from: true, to: true, session: true, worktree: true, topic: true })
const assessment = z.object({
  experimentId: localId,
  result: z.enum(['met', 'missed', 'inconclusive', 'unmeasured']),
  recommendation: z.enum(['keep', 'change', 'drop', 'defer']),
  reason: shortText,
  outcomeIds: z.array(localId).max(12),
})
type ReviewScope = z.infer<typeof reviewScope>
export const experimentHistoryInput = reviewScope.extend({ offset: historyFilters.shape.offset })
export const processReviewInput = z.strictObject({
  scope: reviewScope,
  findings: z.array(finding).max(10),
  gaps: z.array(shortText).max(4).default([]),
  proposals: z.array(experiment).max(3).default([]),
  assessments: z.array(assessment).max(20).default([]),
})
export type ProcessReviewInput = z.infer<typeof processReviewInput>
export const processAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), offset: z.number().int().min(0).max(100_000).default(0) }),
  z.object({ action: z.literal('read'), reviewId: localId }),
  z.object({ action: z.literal('experiment'), reviewId: localId, id: localId, ...experiment.shape }),
  z.object({ action: z.literal('outcome'), reviewId: localId, experimentId: localId, id: localId, text: shortText }),
])
export type ProcessAction = z.infer<typeof processAction>

export function initializeProcessReviews(database: Database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS process_reviews (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, tool_use_id TEXT NOT NULL, recorded_at INTEGER NOT NULL,
      payload TEXT NOT NULL, request_hash TEXT NOT NULL, UNIQUE(session_id, tool_use_id)
    );
    CREATE TABLE IF NOT EXISTS process_experiments (
      id TEXT PRIMARY KEY, review_id TEXT NOT NULL REFERENCES process_reviews(id) ON DELETE CASCADE,
      recorded_at INTEGER NOT NULL, payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS process_outcomes (
      id TEXT PRIMARY KEY, experiment_id TEXT NOT NULL REFERENCES process_experiments(id) ON DELETE CASCADE,
      recorded_at INTEGER NOT NULL, text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS process_experiments_review ON process_experiments(review_id);
    CREATE INDEX IF NOT EXISTS process_outcomes_experiment ON process_outcomes(experiment_id);
  `)
}

function assertReviewRange(scope: ReviewScope) {
  if (scope.from !== undefined && scope.to !== undefined && scope.from > scope.to) throw new ArchiveError('historian_invalid_history_range')
}

const experimentsInScope = `
  FROM process_experiments AS experiment JOIN process_reviews AS review ON review.id = experiment.review_id
  WHERE ($to IS NULL OR experiment.recorded_at <= $to)
    AND ($session IS NULL OR json_extract(review.payload, '$.scope.session') = $session)
    AND ($worktree IS NULL OR json_extract(review.payload, '$.scope.worktree') = $worktree)
    AND ($topic IS NULL OR lower(json_extract(review.payload, '$.scope.topic')) = lower($topic))
`
type ExperimentRow = { id: string; reviewId: string; at: number; payload: string }
const experimentColumns = 'SELECT experiment.id, experiment.review_id AS reviewId, experiment.recorded_at AS at, experiment.payload'
const experimentScope = (scope: ReviewScope) => ({
  $to: scope.to ?? null, $session: scope.session ?? null, $worktree: scope.worktree ?? null, $topic: scope.topic ?? null,
})

function outcomesInScope(database: Database, id: string, scope: ReviewScope) {
  return database.query<{ id: string; at: number; text: string }, [string, number, number]>(`
    SELECT id, recorded_at AS at, text FROM process_outcomes
    WHERE experiment_id = ? AND recorded_at BETWEEN ? AND ?
    ORDER BY recorded_at DESC, rowid DESC LIMIT 13
  `).all(id, scope.from ?? 0, scope.to ?? Number.MAX_SAFE_INTEGER)
}

/** Lists tracked experiments with the original measure and recorded outcomes in the requested window. */
export function listProcessExperiments(database: Database, input: z.infer<typeof experimentHistoryInput>) {
  assertReviewRange(input)
  const rows = database.query<ExperimentRow, Record<string, number | string | null>>(
    experimentColumns + experimentsInScope + ' ORDER BY experiment.recorded_at DESC, experiment.id DESC LIMIT 6 OFFSET $offset',
  ).all({ ...experimentScope(input), $offset: input.offset })
  return {
    experiments: rows.slice(0, 5).map(({ payload, ...row }) => {
      const outcomes = outcomesInScope(database, row.id, input)
      return { ...row, ...experiment.parse(JSON.parse(payload)), outcomes: outcomes.slice(0, 12), hasEarlierOutcomes: outcomes.length > 12 }
    }),
    nextOffset: rows.length > 5 ? input.offset + 5 : null,
  }
}

export function cleanReview(database: Database, input: ProcessReviewInput, exclusions: string[]) {
  const { scope, findings, proposals, gaps, assessments } = input
  assertReviewRange(scope)
  if ((!findings.length && !assessments.length) ||
      new Set(assessments.map(item => item.experimentId)).size !== assessments.length ||
      proposals.some(item => item.finding >= findings.length)) throw new ArchiveError('historian_invalid_process_review')
  const clean = (text: string) => projectExcerpt(text, exclusions)
  const findExperiment = database.query<ExperimentRow, Record<string, number | string | null>>(
    experimentColumns + experimentsInScope + ' AND experiment.id = $id',
  )
  return processReviewInput.parse({
    scope: scope.topic ? { ...scope, topic: clean(scope.topic) } : scope,
    findings: findings.map(item => {
      const evidenceIds = [...new Set(item.evidenceIds)]
      if (!evidenceIds.every(id => historyReferenceInScope(database, id, scope))) throw new ArchiveError('historian_reference_unavailable')
      return { ...item, text: clean(item.text), evidenceIds }
    }),
    gaps: gaps.map(clean),
    proposals: proposals.map(item => ({ ...item, change: clean(item.change), successMeasure: clean(item.successMeasure) })),
    assessments: assessments.map(item => {
      if (!findExperiment.get({ ...experimentScope(scope), $id: item.experimentId })) {
        throw new ArchiveError('historian_reference_unavailable')
      }
      const outcomes = outcomesInScope(database, item.experimentId, scope)
      const outcomeIds = [...new Set(item.outcomeIds)]
      if (outcomeIds.some(id => !outcomes.slice(0, 12).some(outcome => outcome.id === id))) {
        throw new ArchiveError('historian_reference_unavailable')
      }
      if ((item.result === 'unmeasured') !== (outcomes.length === 0) ||
          (outcomes.length > 0 && outcomeIds.length === 0) ||
          ((item.result === 'unmeasured' || item.result === 'inconclusive') && item.recommendation !== 'defer')) {
        throw new ArchiveError('historian_invalid_process_assessment')
      }
      return { ...item, reason: clean(item.reason), outcomeIds }
    }),
  })
}

/** Reads or updates the project-local process review ledger within the caller's transaction. */
export function processLedger(database: Database, input: ProcessAction, exclusions: string[]) {
  if (input.action === 'list') {
    const rows = database.query<{ id: string; at: number; label: string; findings: number }, [number]>(`
      SELECT id, recorded_at AS at, coalesce(json_extract(payload, '$.scope.topic'), 'Process review') AS label,
        json_array_length(payload, '$.findings') AS findings
      FROM process_reviews ORDER BY recorded_at DESC, id DESC LIMIT 6 OFFSET ?
    `).all(input.offset)
    return { reviews: rows.slice(0, 5), nextOffset: rows.length > 5 ? input.offset + 5 : null }
  }
  const row = database.query<{ at: number; payload: string }, [string]>(
    'SELECT recorded_at AS at, payload FROM process_reviews WHERE id = ?',
  ).get(input.reviewId)
  if (!row) throw new ArchiveError('historian_reference_unavailable')
  const review = processReviewInput.parse(JSON.parse(row.payload))
  if (input.action === 'experiment') {
    if (input.finding >= review.findings.length) throw new ArchiveError('historian_invalid_process_review')
    const payload = JSON.stringify(experiment.parse({
      finding: input.finding, change: projectExcerpt(input.change, exclusions), successMeasure: projectExcerpt(input.successMeasure, exclusions),
    }))
    database.run('INSERT OR IGNORE INTO process_experiments VALUES (?, ?, ?, ?)', [input.id, input.reviewId, Date.now(), payload])
    if (!database.query('SELECT 1 FROM process_experiments WHERE id = ? AND review_id = ? AND payload = ?')
      .get(input.id, input.reviewId, payload)) throw new ArchiveError('historian_source_conflict')
    return { saved: input.id }
  }
  if (input.action === 'outcome') {
    if (!database.query('SELECT 1 FROM process_experiments WHERE id = ? AND review_id = ?')
      .get(input.experimentId, input.reviewId)) throw new ArchiveError('historian_reference_unavailable')
    const text = shortText.parse(projectExcerpt(input.text, exclusions))
    database.run('INSERT OR IGNORE INTO process_outcomes VALUES (?, ?, ?, ?)', [input.id, input.experimentId, Date.now(), text])
    if (!database.query('SELECT 1 FROM process_outcomes WHERE id = ? AND experiment_id = ? AND text = ?')
      .get(input.id, input.experimentId, text)) throw new ArchiveError('historian_source_conflict')
    return { saved: input.id }
  }
  const outcomes = database.query<{ id: string; at: number; text: string }, [string]>(
    'SELECT id, recorded_at AS at, text FROM process_outcomes WHERE experiment_id = ? ORDER BY recorded_at, rowid',
  )
  const experiments = database.query<{ id: string; at: number; payload: string }, [string]>(
    'SELECT id, recorded_at AS at, payload FROM process_experiments WHERE review_id = ? ORDER BY recorded_at, rowid',
  ).all(input.reviewId).map(item => ({
    id: item.id, at: item.at, ...experiment.parse(JSON.parse(item.payload)), outcomes: outcomes.all(item.id),
  }))
  const previousExperiment = database.query<{ payload: string }, [string]>('SELECT payload FROM process_experiments WHERE id = ?')
  const citedOutcome = database.query<{ id: string; at: number; text: string }, [string, string]>(
    'SELECT id, recorded_at AS at, text FROM process_outcomes WHERE id = ? AND experiment_id = ?',
  )
  const followUps = review.assessments.map(item => {
    const source = previousExperiment.get(item.experimentId)
    if (!source) throw new ArchiveError('historian_reference_unavailable')
    const { change, successMeasure } = experiment.parse(JSON.parse(source.payload))
    return { ...item, change, successMeasure, outcomes: item.outcomeIds.map(id => citedOutcome.get(id, item.experimentId)).filter(outcome => outcome !== null) }
  })
  return { review: { ...review, id: input.reviewId, at: row.at, experiments, followUps } }
}
