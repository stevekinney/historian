import type { Database } from './archive-storage.ts'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { capturedReceiptSchema, observationText, projectExcerpt, projectRedaction } from './capture-record.ts'
import { evidenceItem, extractedHistory, SynthesisEvidenceError, validateExtractedHistory } from './decision-evidence.ts'
import { ArchiveError, type ProjectIdentity } from './project-identity.ts'

export const decisionRecipe = 'historian-decisions-v3'
/** What a reader's session submits after reading an episode: the decisions it found, each quoting its evidence. */
export const decisionsInput = extractedHistory
type Policy = { excludedPaths: readonly string[]; excerptBytes: number }
type EventRow = {
  id: string; session_id: string; sequence: number; occurred_at: number; kind: string; actor: string; agent_id: string | null
  outcome: string | null; directory: string | null; branch: string | null; commit_id: string | null
  title: string; body: string; detail: string | null
}
const actors: Record<string, z.infer<typeof evidenceItem>['actor']> = { human: 'user', model: 'model', agent: 'agent', tool: 'tool' }
const outcomes = new Set(['success', 'error', 'denied', 'interrupted'])
const pinned = z.object({ id: z.string(), actor: evidenceItem.shape.actor, observedAt: z.number(), text: z.string().optional() })

/**
 * Makes one event citable. Decisions, notes and process reviews cite records, and the reader, the pane and the exports
 * all open records. So a cited event gets a record of its own: a redacted excerpt around the quoted words, stamped
 * with the event's own session, time, directory and branch, and carrying the event's ID to open it in full.
 * The same event and excerpt always resolve to the same record.
 */
export function citeEvidence(database: Database, identity: ProjectIdentity, id: string, quotes: readonly string[], policy: Policy, now: number) {
  const event = database.query<EventRow, [string]>('SELECT * FROM events WHERE id = ?').get(id)
  if (!event) {
    // The quotable text is the text a reader of the record sees, including the short form of a tool outcome.
    const record = database.query<{ id: string; result: string; note: string | null; text: string }, [string]>(
      `SELECT id, result, note, coalesce(${observationText}, '') AS text FROM observations WHERE id = ?`).get(id)
    if (!record) throw new ArchiveError('historian_reference_unavailable')
    const receipt = z.object({ actor: evidenceItem.shape.actor.optional(), agentId: z.string().nullish(), observedAt: z.number().optional(), recordedAt: z.number() })
      .parse(JSON.parse(record.result))
    return evidenceItem.parse({
      id: record.id, text: record.text, observedAt: receipt.observedAt ?? receipt.recordedAt,
      actor: receipt.actor ?? (receipt.agentId ? 'agent' : record.note ? 'model' : 'unknown'), source: record.note ? 'note' : 'capture',
    })
  }
  if (event.id.length > 256) throw new ArchiveError('historian_reference_unavailable')
  const output = event.detail ? z.object({ output: z.string().optional() }).parse(JSON.parse(event.detail)).output : undefined
  const whole = projectRedaction([event.title, event.body, output ?? ''].filter(Boolean).join('\n'), policy.excludedPaths)
  const windows = new Set<string>()
  for (const quote of quotes) {
    const at = whole.indexOf(quote)
    if (at < 0) throw new ArchiveError('historian_citation_invalid')
    windows.add(whole.slice(Math.max(0, at - 240), at + quote.length + 240))
  }
  const text = quotes.length ? [...windows].join('\n…\n') : projectExcerpt(whole, [], policy.excerptBytes)
  const key = JSON.stringify(['event', event.id, createHash('sha256').update(text).digest('hex').slice(0, 16)])
  const existing = database.query<{ result: string }, [string, string]>('SELECT result FROM observations WHERE session_id = ? AND tool_use_id = ?').get(event.session_id, key)
  const receipt = existing ? pinned.parse(JSON.parse(existing.result)) : capturedReceiptSchema.parse({
    id: randomUUID(), archiveId: identity.archiveId, projectRoot: identity.projectRoot, worktreeRoot: event.directory ?? identity.worktreeRoot,
    branch: event.branch, commit: event.commit_id, sessionId: event.session_id, turnId: null, agentId: event.agent_id,
    recordedAt: now, redactionVersion: 1, source: 'capture', kind: 'session.append', sourceId: event.id,
    actor: actors[event.actor] ?? 'host', observedAt: event.occurred_at, sequence: event.sequence, text,
    ...(event.outcome && outcomes.has(event.outcome) ? { outcome: event.outcome } : {}),
  })
  if (!existing) database.run('INSERT INTO observations VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)', [receipt.id, event.session_id, key, '', now, JSON.stringify(receipt)])
  return evidenceItem.parse({ id: receipt.id, text: receipt.text ?? '', observedAt: receipt.observedAt, actor: receipt.actor, source: 'capture' })
}

const sameStatement = (statement: string, status: string) => JSON.stringify([statement.toLowerCase().replace(/\s+/g, ' ').trim(), status])

/**
 * Accepts the decisions a reader's session found in an episode. Every citation must quote its evidence word for word,
 * a decision already recorded with the same statement and status is not recorded again, and a rejected submission
 * leaves nothing behind. Historian sends no model request of its own.
 */
export function acceptDecisions(database: Database, identity: ProjectIdentity, input: unknown, policy: Policy, now: number) {
  const submitted = decisionsInput.safeParse(input)
  if (!submitted.success) throw new ArchiveError('historian_response_invalid')
  const known = new Set(database.query<{ statement: string; status: string }, []>(`
    SELECT json_extract(claim.value, '$.statement') AS statement, json_extract(claim.value, '$.status') AS status
    FROM synthesis_result, json_each(result, '$.claims') AS claim`).all().map(row => sameStatement(row.statement, row.status)))
  const claims = submitted.data.claims.filter(claim => !known.has(sameStatement(claim.statement, claim.status)))
  const keys = new Set(claims.map(claim => claim.key))
  const relationships = submitted.data.relationships.filter(edge => keys.has(edge.from) && keys.has(edge.to))
  const duplicates = submitted.data.claims.length - claims.length
  if (!claims.length) return { state: 'done' as const, claims: [], duplicates }

  const citations = [...claims.flatMap(claim => [...claim.evidence, ...claim.rationale?.evidence ?? []]), ...relationships.flatMap(edge => edge.evidence)]
  const quotes = new Map<string, string[]>()
  for (const citation of citations) quotes.set(citation.evidenceId, [...quotes.get(citation.evidenceId) ?? [], citation.quote])
  const sources = new Map([...quotes].map(([id, quoted]) => [id, citeEvidence(database, identity, id, quoted, policy, now)]))
  const cite = <Citation extends { evidenceId: string }>(citation: Citation) => ({ ...citation, evidenceId: sources.get(citation.evidenceId)?.id ?? citation.evidenceId })
  const text = JSON.stringify({
    claims: claims.map(claim => ({
      ...claim, evidence: claim.evidence.map(cite),
      rationale: claim.rationale ? { ...claim.rationale, evidence: claim.rationale.evidence.map(cite) } : null,
    })),
    relationships: relationships.map(edge => ({ ...edge, evidence: edge.evidence.map(cite) })),
  })
  let result
  try {
    result = validateExtractedHistory(text, [...sources.values()])
  } catch (error) {
    if (error instanceof SynthesisEvidenceError) throw new ArchiveError(error.message)
    throw error
  }
  if (result.claims.some(claim => [claim.topic, claim.statement, claim.rationale?.text ?? ''].some(part => projectExcerpt(part, policy.excludedPaths) !== part))) {
    throw new ArchiveError('historian_response_excluded_content')
  }
  const id = randomUUID()
  const times = [...sources.values()].map(source => source.observedAt)
  database.run('INSERT INTO synthesis_result VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, createHash('sha256').update(text).digest('hex'), 'session', decisionRecipe, 'on request', JSON.stringify(result), now])
  database.run('INSERT INTO synthesis_result_source VALUES (?, ?, ?, ?)',
    [id, JSON.stringify([...sources.values()].map(source => source.id)), Math.min(...times), Math.max(...times)])
  return { state: 'done' as const, claims: result.claims.map(claim => id + ':' + claim.key), duplicates }
}
