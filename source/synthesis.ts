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
 *
 * An event can hold more than one voice. What a command printed is the tool's, and the answer to a question is the
 * person's, while the title and body belong to whoever acted. Each voice quoted gets its own record, so a decision
 * can be attributed to the one who made it. `of` gives the record that holds a quote.
 */
export function citeEvidence(database: Database, identity: ProjectIdentity, id: string, quotes: readonly string[], policy: Policy, now: number) {
  const found = database.query<EventRow, [string]>('SELECT * FROM events WHERE id = ?').get(id)
  if (!found) {
    // The quotable text is the text a reader of the record sees, including the short form of a tool outcome.
    const record = database.query<{ id: string; result: string; note: string | null; text: string }, [string]>(
      `SELECT id, result, note, coalesce(${observationText}, '') AS text FROM observations WHERE id = ?`).get(id)
    if (!record) throw new ArchiveError('historian_reference_unavailable')
    const receipt = z.object({ actor: evidenceItem.shape.actor.optional(), agentId: z.string().nullish(), observedAt: z.number().optional(), recordedAt: z.number() })
      .parse(JSON.parse(record.result))
    const item = evidenceItem.parse({
      id: record.id, text: record.text, observedAt: receipt.observedAt ?? receipt.recordedAt,
      actor: receipt.actor ?? (receipt.agentId ? 'agent' : record.note ? 'model' : 'unknown'), source: record.note ? 'note' : 'capture',
    })
    return { items: [item], of: (_quote: string) => item }
  }
  const event = found
  if (event.id.length > 256) throw new ArchiveError('historian_reference_unavailable')
  const detail = event.detail ? z.object({ output: z.string().optional(), answers: z.unknown().optional() }).parse(JSON.parse(event.detail)) : {}
  // Each part is redacted on its own, exactly as `get_event` returns it, so a quote copied from there always matches.
  const clean = (part: string) => projectRedaction(part, policy.excludedPaths)
  const said = { name: 'said', actor: actors[event.actor] ?? 'host', text: [event.title, event.body].filter(Boolean).map(clean).join('\n') }
  // An answered question repeats the answer in its body, so the person's own words are looked for first.
  const answers = detail.answers && typeof detail.answers === 'object' ? Object.values(detail.answers).map(answer => typeof answer === 'string' ? answer : JSON.stringify(answer)) : []
  const voices = [
    { name: 'answers', actor: 'user' as const, text: clean(answers.join('\n')) },
    { name: 'output', actor: 'tool' as const, text: clean(detail.output ?? '') },
    said,
  ]
  function pin(voice: typeof voices[number], text: string) {
    const key = JSON.stringify(['event', event.id, voice.name, createHash('sha256').update(text).digest('hex').slice(0, 16)])
    const existing = database.query<{ result: string }, [string, string]>('SELECT result FROM observations WHERE session_id = ? AND tool_use_id = ?').get(event.session_id, key)
    const receipt = existing ? pinned.parse(JSON.parse(existing.result)) : capturedReceiptSchema.parse({
      id: randomUUID(), archiveId: identity.archiveId, projectRoot: identity.projectRoot, worktreeRoot: event.directory ?? identity.worktreeRoot,
      branch: event.branch, commit: event.commit_id, sessionId: event.session_id, turnId: null, agentId: event.agent_id,
      recordedAt: now, redactionVersion: 1, source: 'capture', kind: 'session.append', sourceId: event.id,
      actor: voice.actor, observedAt: event.occurred_at, sequence: event.sequence, text,
      ...(event.outcome && outcomes.has(event.outcome) ? { outcome: event.outcome } : {}),
    })
    if (!existing) database.run('INSERT INTO observations VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)', [receipt.id, event.session_id, key, '', now, JSON.stringify(receipt)])
    return evidenceItem.parse({ id: receipt.id, text: receipt.text ?? '', observedAt: receipt.observedAt, actor: receipt.actor, source: 'capture' })
  }
  if (!quotes.length) {
    const item = pin(said, projectExcerpt([said.text, voices[1].text].filter(Boolean).join('\n'), [], policy.excerptBytes))
    return { items: [item], of: (_quote: string) => item }
  }
  const windows = new Map<typeof voices[number], Set<string>>()
  const spoken = new Map<string, typeof voices[number]>()
  for (const quote of quotes) {
    const voice = voices.find(candidate => candidate.text.includes(quote))
    if (!voice) throw new ArchiveError('historian_citation_invalid')
    const at = voice.text.indexOf(quote)
    windows.set(voice, (windows.get(voice) ?? new Set()).add(voice.text.slice(Math.max(0, at - 240), at + quote.length + 240)))
    spoken.set(quote, voice)
  }
  // A cited excerpt is kept whole. It is what a session chose to quote, each quote is at most 2,048 characters with 240
  // on either side, and cutting it to the capture excerpt limit could cut out a quote the citation is checked against.
  const records = new Map([...windows].map(([voice, parts]) => [voice, pin(voice, [...parts].join('\n…\n'))]))
  return {
    items: [...records.values()],
    of(quote: string) {
      const item = records.get(spoken.get(quote) ?? said)
      if (!item) throw new ArchiveError('historian_citation_invalid')
      return item
    },
  }
}

/**
 * Accepts the decisions a reader's session found in an episode. Every citation must quote its evidence word for word,
 * a decision already recorded with the same statement, status and sources is not recorded again, and a rejected
 * submission leaves nothing behind.
 */
export function acceptDecisions(database: Database, identity: ProjectIdentity, input: unknown, policy: Policy, now: number) {
  const submitted = decisionsInput.safeParse(input)
  if (!submitted.success) throw new ArchiveError('historian_response_invalid')
  // A cited event is known by its own ID, whichever excerpt of it a citation pinned.
  const origin = database.query<{ source: string | null }, [string]>(
    `SELECT CASE WHEN tool_use_id LIKE '["event",%' THEN json_extract(result, '$.sourceId') END AS source FROM observations WHERE id = ?`)
  const sourceOf = (id: string) => origin.get(id)?.source ?? id
  const same = (claim: { statement: string; status: string; evidence: readonly { evidenceId: string }[] }) => JSON.stringify([
    claim.statement.toLowerCase().replace(/\s+/g, ' ').trim(), claim.status, [...new Set(claim.evidence.map(citation => sourceOf(citation.evidenceId)))].sort(),
  ])
  const known = new Set(database.query<{ claim: string }, []>(
    "SELECT claim.value AS claim FROM synthesis_result, json_each(result, '$.claims') AS claim").all()
    .map(row => same(z.object({ statement: z.string(), status: z.string(), evidence: z.array(z.object({ evidenceId: z.string() })) }).parse(JSON.parse(row.claim)))))
  // A relationship that names a claim the submission never made is a mistake to correct, not one to drop quietly.
  const submittedKeys = new Set(submitted.data.claims.map(claim => claim.key))
  if (submitted.data.relationships.some(edge => !submittedKeys.has(edge.from) || !submittedKeys.has(edge.to))) {
    throw new ArchiveError('historian_relationship_invalid')
  }
  const claims = submitted.data.claims.filter(claim => !known.has(same(claim)))
  const keys = new Set(claims.map(claim => claim.key))
  const relationships = submitted.data.relationships.filter(edge => keys.has(edge.from) && keys.has(edge.to))
  const duplicates = submitted.data.claims.length - claims.length
  // A relationship can only join two claims recorded together, so one that names a skipped claim is left out and counted.
  const unlinked = submitted.data.relationships.length - relationships.length
  if (!claims.length) return { state: 'done' as const, claims: [], duplicates, unlinked }

  const citations = [...claims.flatMap(claim => [...claim.evidence, ...claim.rationale?.evidence ?? []]), ...relationships.flatMap(edge => edge.evidence)]
  const quotes = new Map<string, string[]>()
  for (const citation of citations) quotes.set(citation.evidenceId, [...quotes.get(citation.evidenceId) ?? [], citation.quote])
  const cited = new Map([...quotes].map(([id, quoted]) => [id, citeEvidence(database, identity, id, quoted, policy, now)]))
  const sources = [...cited.values()].flatMap(source => source.items)
  const cite = <Citation extends { evidenceId: string; quote: string }>(citation: Citation) =>
    ({ ...citation, evidenceId: cited.get(citation.evidenceId)?.of(citation.quote).id ?? citation.evidenceId })
  const text = JSON.stringify({
    claims: claims.map(claim => ({
      ...claim, evidence: claim.evidence.map(cite),
      rationale: claim.rationale ? { ...claim.rationale, evidence: claim.rationale.evidence.map(cite) } : null,
    })),
    relationships: relationships.map(edge => ({ ...edge, evidence: edge.evidence.map(cite) })),
  })
  let result
  try {
    result = validateExtractedHistory(text, sources)
  } catch (error) {
    if (error instanceof SynthesisEvidenceError) throw new ArchiveError(error.message)
    throw error
  }
  if (result.claims.some(claim => [claim.topic, claim.statement, claim.rationale?.text ?? ''].some(part => projectExcerpt(part, policy.excludedPaths) !== part))) {
    throw new ArchiveError('historian_response_excluded_content')
  }
  const id = randomUUID()
  const times = sources.map(source => source.observedAt)
  database.run('INSERT INTO synthesis_result VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, createHash('sha256').update(text).digest('hex'), 'session', decisionRecipe, 'on request', JSON.stringify(result), now])
  database.run('INSERT INTO synthesis_result_source VALUES (?, ?, ?, ?)',
    [id, JSON.stringify(sources.map(source => source.id)), Math.min(...times), Math.max(...times)])
  return { state: 'done' as const, claims: result.claims.map(claim => id + ':' + claim.key), duplicates, unlinked }
}
