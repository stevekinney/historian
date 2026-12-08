import type { Database } from './archive-storage.ts'
import { z } from 'zod'
import { excerpt } from '../plugin/hooks/capture-policy.ts'
import { captureMode, observationText } from './capture-record.ts'
import type { ExtractedHistory } from './decision-evidence.ts'
import { ArchiveError } from './project-identity.ts'

const historyScope = z.object({
  from: z.number().int().nonnegative().optional(),
  to: z.number().int().nonnegative().optional(),
  worktree: z.string().max(4096).optional(),
  session: z.string().max(256).optional(),
})
export const historyFilters = historyScope.extend({
  query: z.string().trim().max(256).optional(),
  topic: z.string().max(100).optional(),
  status: z.string().max(32).optional(),
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).max(100_000).default(0),
})
export type HistoryFilters = z.infer<typeof historyFilters>

export const recordReference = z.string().regex(/^[a-f0-9-]{36}(?::[a-z0-9-]{1,48})?$/)
/** A record ID, or the ID of an event in the full record, which is given a record of its own when it is cited. */
export const evidenceReference = z.string().min(1).max(256)
const episodePrefix = 'episode:'
const historyReference = z.union([recordReference, z.string().regex(/^episode:[a-f0-9-]{36}:[a-z0-9-]{1,48}$/)])
export const historySelection = z.object({
  id: historyReference,
  includeImage: z.boolean().default(false),
  evidenceDepth: z.number().int().min(0).max(24).default(12),
  scope: historyScope.optional(),
})
export const noteMetadata = z.strictObject({
  kind: z.enum(['note', 'proposal', 'decision', 'experiment', 'outcome', 'correction']).optional(),
  rationale: z.string().trim().min(1).max(2048).optional(),
  evidenceIds: z.array(evidenceReference).max(12).optional(),
  amends: recordReference.optional(),
  retryKey: z.string().min(1).max(128).optional(),
  anchor: recordReference.optional(),
  sourceKind: z.enum(['screenshot', 'image']).optional(),
})
export type NoteMetadata = z.infer<typeof noteMetadata>

const records = `
  WITH history_records AS (
    SELECT id, observation.id AS observation_id, coalesce(json_extract(result, '$.observedAt'), recorded_at) AS recorded_at, session_id,
      json_extract(result, '$.worktreeRoot') AS worktree,
      NULL AS topic, coalesce(json_extract(result, '$.noteMetadata.kind'), json_extract(result, '$.kind')) AS status,
      CASE WHEN note IS NOT NULL THEN 'note' WHEN image_sha256 IS NOT NULL THEN 'image' ELSE 'observation' END AS kind,
      coalesce(${observationText}, json_extract(result, '$.image.caption'), '') AS text,
      result AS detail, result AS origin
    FROM observations AS observation
    UNION ALL
    SELECT synthesis.observation_id || ':' || json_extract(claim.value, '$.key'), synthesis.observation_id,
      coalesce(json_extract(observation.result, '$.observedAt'), observation.recorded_at), observation.session_id, json_extract(observation.result, '$.worktreeRoot'),
      json_extract(claim.value, '$.topic'), json_extract(claim.value, '$.status'), 'claim',
      json_extract(claim.value, '$.statement'), claim.value, observation.result
    FROM synthesis_result AS synthesis
    CROSS JOIN json_each(synthesis.result, '$.claims') AS claim
    JOIN observations AS observation ON observation.id = (
      SELECT cited.id
      FROM json_each(claim.value, '$.evidence') AS citation
      JOIN observations AS cited ON cited.id = json_extract(citation.value, '$.evidenceId')
      ORDER BY coalesce(json_extract(cited.result, '$.observedAt'), cited.recorded_at) DESC, cited.rowid DESC
      LIMIT 1
    )
  )
`

type HistoryScope = z.infer<typeof historyScope>

const withinScope = `
  ($from IS NULL OR recorded_at >= $from)
  AND ($to IS NULL OR recorded_at <= $to)
  AND ($worktree IS NULL OR worktree = $worktree)
  AND ($session IS NULL OR session_id = $session)
  AND (kind != 'claim' OR NOT EXISTS (
    SELECT 1
    FROM json_each(detail, '$.evidence') AS citation
    LEFT JOIN observations AS cited ON cited.id = json_extract(citation.value, '$.evidenceId')
    WHERE cited.id IS NULL
      OR coalesce(json_extract(cited.result, '$.observedAt'), cited.recorded_at) < $from
      OR coalesce(json_extract(cited.result, '$.observedAt'), cited.recorded_at) > $to
      OR ($session IS NOT NULL AND cited.session_id IS NOT $session)
      OR ($worktree IS NOT NULL AND json_extract(cited.result, '$.worktreeRoot') IS NOT $worktree)
  ))
`

function scopeParameters(scope: HistoryScope) {
  return { $from: scope.from ?? null, $to: scope.to ?? null, $worktree: scope.worktree ?? null, $session: scope.session ?? null }
}

/** Requires a claim's complete primary evidence to fit a requested time and origin scope. */
export function historyReferenceInScope(database: Database, id: string, scope: HistoryScope) {
  return database.query<{ id: string }, Record<string, string | number | null>>(
    records + `SELECT id FROM history_records WHERE id = $id AND ${withinScope}`,
  ).get({ $id: id, ...scopeParameters(scope) }) !== null
}

/** Names the captured activity inside a scope, so an export can say how much of it is not listed. */
export function activityInScope(database: Database, scope: HistoryScope) {
  return database.query<{ id: string }, Record<string, string | number | null>>(
    records + `SELECT id FROM history_records WHERE kind = 'observation' AND ${withinScope}`,
  ).all(scopeParameters(scope)).map(row => row.id)
}

type RecordRow = {
  id: string; observation_id: string; recorded_at: number; session_id: string; worktree: string
  topic: string | null; status: string | null; kind: string; text: string; detail: string; origin: string
}

const originSchema = z.object({
  source: z.literal('capture').optional(), actor: z.enum(['host', 'user', 'tool', 'agent', 'model', 'unknown']).optional(),
  sessionId: z.string(), turnId: z.string().nullish(), agentId: z.string().nullish(), worktreeRoot: z.string(),
  branch: z.string().nullable(), commit: z.string().nullable(), recordedAt: z.number(), observedAt: z.number().optional(),
  sourceId: z.string().optional(), toolUseId: z.string().optional(), sequence: z.number().optional(),
  recordingRequest: z.string().optional(),
  captureMode: captureMode.optional(),
  kind: z.string().optional(), tool: z.string().optional(), outcome: z.string().optional(), relatedAgentId: z.string().optional(),
  exitCode: z.int32().optional(),
})

/** Returns witnessed context for an observation, explicit record or derived claim. */
export function recordProvenance(kind: string, value: unknown) {
  const origin = originSchema.parse(value)
  return {
    source: kind === 'claim' ? 'synthesis' : origin.source ?? (kind === 'image' ? 'attachment' : 'note'),
    actor: kind === 'claim' ? 'model' : origin.actor ?? (origin.source ? 'unknown' : origin.agentId ? 'agent' : 'model'),
    time: origin.observedAt ?? origin.recordedAt, session: origin.sessionId, turn: origin.turnId ?? null,
    agent: origin.agentId ?? null, worktree: origin.worktreeRoot, branch: origin.branch, revision: origin.commit,
    sourceId: origin.sourceId ?? origin.toolUseId ?? null, sequence: origin.sequence ?? null,
    recordingRequest: kind === 'note' ? origin.recordingRequest ?? null : null,
    event: origin.kind ?? null, tool: origin.tool ?? null, outcome: origin.outcome ?? null, relatedAgent: origin.relatedAgentId ?? null,
    ...(origin.exitCode === undefined ? {} : { exitCode: origin.exitCode }),
    ...(origin.captureMode ? { captureMode: origin.captureMode } : {}),
  }
}

function findRecord(database: Database, id: string) {
  return database.query<RecordRow, [string]>(records + 'SELECT * FROM history_records WHERE id = ?').get(id)
}

/** Confirms a reference resolves inside this archive. */
export function assertRecord(database: Database, id: string) {
  if (!findRecord(database, id)) throw new ArchiveError('historian_reference_unavailable')
}

function assertHistoryRange(scope?: HistoryScope) {
  if (scope?.from !== undefined && scope.to !== undefined && scope.from > scope.to) {
    throw new ArchiveError('historian_invalid_history_range')
  }
}

/**
 * Finds records, newest first. `decisionsOnly` keeps claims and notes that state a proposal, decision, experiment,
 * outcome or correction. `deliberate` keeps everything a person or a session recorded on purpose and leaves out
 * captured activity.
 */
export function searchHistory(database: Database, filters: HistoryFilters, decisionsOnly = false, deliberate = false) {
  assertHistoryRange(filters)
  const query = filters.query ?? null
  const rows = database.query<RecordRow, Record<string, string | number | null>>(records + `
    SELECT * FROM history_records
    WHERE ($query IS NULL OR instr(lower(text), lower($query)) > 0 OR instr(lower(coalesce(topic, '')), lower($query)) > 0)
      AND ${withinScope}
      AND ($topic IS NULL OR lower(topic) = lower($topic))
      AND ($status IS NULL OR status = $status)
      AND ($decisionsOnly = 0 OR kind = 'claim' OR (kind = 'note' AND status IN ('proposal', 'decision', 'experiment', 'outcome', 'correction')))
      AND ($deliberate = 0 OR kind != 'observation')
    ORDER BY recorded_at DESC, session_id DESC, worktree DESC, json_extract(origin, '$.agentId') DESC,
      json_extract(origin, '$.sequence') DESC, id DESC
    LIMIT $limit OFFSET $offset`
  ).all({
    $query: query, ...scopeParameters(filters),
    $topic: filters.topic ?? null, $status: filters.status ?? null,
    $limit: filters.limit + 1, $offset: filters.offset, $decisionsOnly: Number(decisionsOnly), $deliberate: Number(deliberate),
  })
  return {
    matches: rows.slice(0, filters.limit).map(({ detail: _detail, origin: _origin, text, ...row }) => ({
      ...row, excerpt: excerpt(text, 320), ...(row.kind === 'claim' ? { episodeId: episodePrefix + row.id } : {}),
    })),
    nextOffset: rows.length > filters.limit ? filters.offset + filters.limit : null,
  }
}

/** Chooses the latest owner correction when present, then the latest recorded revision. */
export function effectiveRevision<T extends { actor?: string }>(revisions: T[]) {
  return revisions.findLast(revision => revision.actor === 'user') ?? revisions.at(-1)
}

function claimRevisionRoots(database: Database, id: string, claim: ExtractedHistory['claims'][number]) {
  const amended = database.query<{ id: string; detail: string }, [string, string, string, string]>(`
    SELECT DISTINCT json_extract(revision.result, '$.noteMetadata.amends') AS id, claim.value AS detail
    FROM observations AS revision
    JOIN synthesis_result AS synthesis
      ON synthesis.observation_id = substr(json_extract(revision.result, '$.noteMetadata.amends'), 1, 36)
    CROSS JOIN json_each(synthesis.result, '$.claims') AS claim
    WHERE json_extract(claim.value, '$.key') = substr(json_extract(revision.result, '$.noteMetadata.amends'), 38)
      AND lower(json_extract(claim.value, '$.topic')) = lower(?1)
      AND json_extract(claim.value, '$.status') = ?2
      AND json_extract(claim.value, '$.attribution') = ?3
      AND json_extract(claim.value, '$.statement') = ?4
  `).all(claim.topic, claim.status, claim.attribution, claim.statement)
  const sources = (value: ExtractedHistory['claims'][number]) =>
    JSON.stringify([...new Set(value.evidence.map(citation => citation.evidenceId))].sort())
  const primarySources = sources(claim)
  return [id, ...amended.filter(row => row.id !== id && sources(JSON.parse(row.detail)) === primarySources).map(row => row.id)]
}

export function getHistory(database: Database, id: string, evidenceDepth: number, scope?: HistoryScope) {
  const target = findRecord(database, id)
  const scopeChecks = new Map<string, boolean>()
  let scopeOmitted = false
  function included(reference: string) {
    if (!scope) return true
    if (!scopeChecks.has(reference)) scopeChecks.set(reference, historyReferenceInScope(database, reference, scope))
    const allowed = scopeChecks.get(reference) === true
    if (!allowed) scopeOmitted = true
    return allowed
  }
  function scopedDetail(row: RecordRow) {
    const detail = JSON.parse(row.detail)
    if (detail.rationale && !detail.rationale.evidence.every((citation: { evidenceId: string }) => included(citation.evidenceId))) {
      detail.rationale = null
    }
    if (detail.noteMetadata?.evidenceIds) detail.noteMetadata.evidenceIds = detail.noteMetadata.evidenceIds.filter(included)
    for (const field of ['anchor', 'amends'] as const) {
      const reference = detail.noteMetadata?.[field]
      if (reference && !included(reference)) delete detail.noteMetadata[field]
    }
    return detail
  }
  if (!target || !included(id)) throw new ArchiveError('historian_reference_unavailable')
  const detail = scopedDetail(target)
  const provenance = recordProvenance(target.kind, JSON.parse(target.origin))
  const request = provenance.recordingRequest ? database.query<{ id: string }, [string, string, string, string | null]>(`
    SELECT id FROM observations WHERE session_id = ? AND tool_use_id = ?
      AND json_extract(result, '$.worktreeRoot') = ? AND json_extract(result, '$.turnId') = ?
      AND json_extract(result, '$.actor') = 'user'
  `).get(provenance.session, JSON.stringify(['capture', 'session.append', provenance.recordingRequest, null]), provenance.worktree, provenance.turn) : null
  const recordingRequestEvidence = request && included(request.id) ? request.id : null
  const revisionRoots = target.kind === 'claim' ? claimRevisionRoots(database, id, detail) : [id]
  const revisions = database.query<{ result: string; note: string }, [string]>(`
    WITH RECURSIVE revisions(id, result, note, recorded_at, sequence) AS (
      SELECT id, result, note, recorded_at, rowid FROM observations
      WHERE json_extract(result, '$.noteMetadata.amends') IN (SELECT value FROM json_each(?))
      UNION ALL
      SELECT child.id, child.result, child.note, child.recorded_at, child.rowid
      FROM observations AS child JOIN revisions ON json_extract(child.result, '$.noteMetadata.amends') = revisions.id
    )
    SELECT result, note FROM revisions ORDER BY recorded_at DESC, sequence DESC LIMIT 50`
  ).all(JSON.stringify(revisionRoots)).reverse().map(row => ({ receipt: JSON.parse(row.result), text: row.note }))
    .filter(revision => included(revision.receipt.id))
  const attachments = database.query<{ result: string }, [string]>(`
    SELECT result FROM observations WHERE image_sha256 IS NOT NULL AND json_extract(result, '$.noteMetadata.anchor') = ?
    ORDER BY recorded_at, rowid LIMIT 50`
  ).all(id).map(row => JSON.parse(row.result)).filter(attachment => included(attachment.id))
  const related = target.kind === 'claim' ? database.query<{ result: string }, [string]>(
    'SELECT result FROM synthesis_result WHERE observation_id = ?',
  ).get(target.observation_id) : null
  const localRelationships = related ? (JSON.parse(related.result) as ExtractedHistory).relationships.filter(
    link => link.from === detail.key || link.to === detail.key,
  ) : []
  const relationships = localRelationships.map(relationship => ({
    ...relationship, from: target.observation_id + ':' + relationship.from, to: target.observation_id + ':' + relationship.to,
  })).filter(relationship => included(relationship.from) && included(relationship.to) &&
    relationship.evidence.every(citation => included(citation.evidenceId)))
  const references = new Set<string>([
    ...(recordingRequestEvidence ? [recordingRequestEvidence] : []),
    ...(detail.noteMetadata?.evidenceIds ?? []),
    ...(detail.evidence ?? []).map((reference: { evidenceId: string }) => reference.evidenceId),
    ...(detail.rationale?.evidence ?? []).map((reference: { evidenceId: string }) => reference.evidenceId),
    ...relationships.flatMap((relationship: { evidence: { evidenceId: string }[] }) => relationship.evidence.map(reference => reference.evidenceId)),
  ])
  const evidence = [...references].filter(included).slice(0, evidenceDepth).map(reference => {
    const record = findRecord(database, reference)
    return record ? {
      id: reference, text: record.text, detail: scopedDetail(record), provenance: recordProvenance(record.kind, JSON.parse(record.origin)),
    } : { id: reference, missing: true }
  })
  return {
    id, kind: target.kind, text: target.text, effectiveText: effectiveRevision(revisions.map(revision => ({
      actor: revision.receipt.actor, text: revision.text,
    })))?.text ?? target.text,
    detail, provenance, recordingRequestEvidence, revisions, attachments, relationships, evidence,
    ...(scopeOmitted ? { scopeOmitted } : {}),
  }
}

/** Resolves an archive-local claim or the episode reachable from that claim. */
export function readHistory(database: Database, id: string, evidenceDepth: number, scope?: HistoryScope) {
  assertHistoryRange(scope)
  if (!id.startsWith(episodePrefix)) return getHistory(database, id, evidenceDepth, scope)
  const anchor = id.slice(episodePrefix.length)
  if (findRecord(database, anchor)?.kind !== 'claim' || (scope && !historyReferenceInScope(database, anchor, scope))) {
    throw new ArchiveError('historian_reference_unavailable')
  }
  const members = new Map<string, ReturnType<typeof getHistory>>()
  const queue = [anchor]
  const seen = new Set(queue)
  const shared = database.query<{ id: string }, [string, string, string, string]>(`
    SELECT DISTINCT observation_id || ':' || json_extract(claim.value, '$.key') AS id
    FROM synthesis_result, json_each(result, '$.claims') AS claim,
      json_each(claim.value, '$.evidence') AS citation
    WHERE json_extract(claim.value, '$.topic') = ?1
      AND json_extract(citation.value, '$.evidenceId') = ?2
      AND json_extract(citation.value, '$.quote') = ?3
      AND observation_id || ':' || json_extract(claim.value, '$.key') <> ?4
    ORDER BY id LIMIT 101
  `)
  const links = new Map<string, { from: string; to: string; evidenceId: string }>()
  const sharedNeighbors = new Map<string, { id: string }[]>()
  const maximumMembers = 100
  let truncated = false
  let scopeOmitted = false
  function enqueue(candidate: string) {
    if (seen.has(candidate)) return
    if (scope && !historyReferenceInScope(database, candidate, scope)) {
      scopeOmitted = true
      return
    }
    if (seen.size >= maximumMembers) {
      truncated = true
      return
    }
    seen.add(candidate)
    queue.push(candidate)
  }
  for (const current of queue) {
    const record = getHistory(database, current, evidenceDepth + 1, scope)
    members.set(current, record)
    const detail = record.detail as ExtractedHistory['claims'][number]
    for (const edge of record.relationships) enqueue(current === edge.from ? edge.to : edge.from)
    for (const citation of detail.evidence) {
      const key = JSON.stringify([detail.topic, citation.evidenceId, citation.quote])
      const neighbors = sharedNeighbors.get(key) ?? [{ id: current }, ...shared.all(detail.topic, citation.evidenceId, citation.quote, current)]
      sharedNeighbors.set(key, neighbors)
      for (const neighbor of neighbors) {
        if (neighbor.id === current) continue
        enqueue(neighbor.id)
        if (!seen.has(neighbor.id)) continue
        const [from, to] = [current, neighbor.id].sort()
        links.set(JSON.stringify([from, to, citation.evidenceId]), { from, to, evidenceId: citation.evidenceId })
      }
    }
  }
  const details = [...members.values()].sort((first, second) => first.provenance.time - second.provenance.time || first.id.localeCompare(second.id))
  const evidence = new Map(details.flatMap(record => record.evidence.map(item => [item.id, item] as const)))
  const relationships = new Map(details.flatMap(record => record.relationships.map(edge =>
    [JSON.stringify([edge.from, edge.to, edge.type]), edge] as const)))
  return {
    id, kind: 'episode' as const, topic: details[0]?.detail.topic, truncated,
    members: details.map(({ evidence: _evidence, relationships: _relationships, ...record }) => record),
    relationships: [...relationships.values()].filter(edge => members.has(edge.from) && members.has(edge.to)),
    inferredLinks: [...links.values()], evidence: [...evidence.values()].slice(0, evidenceDepth),
    evidenceOmitted: evidence.size > evidenceDepth,
    ...(scopeOmitted || details.some(record => record.scopeOmitted) ? { scopeOmitted: true } : {}),
  }
}
