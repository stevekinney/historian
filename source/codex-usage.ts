import { z } from 'zod'
import { codexTranscript } from './codex-execution.ts'
import { incomingEvidence, type IncomingEvidence } from './capture-record.ts'

const label = z.string().regex(/^[\w.:-]{1,128}$/)
const tokenCount = z.number().int().nonnegative()
const counters = z.object({
  input_tokens: tokenCount, cached_input_tokens: tokenCount, cache_write_input_tokens: tokenCount.optional(),
  output_tokens: tokenCount,
}).transform(tokens => [tokens.input_tokens, tokens.cached_input_tokens, tokens.cache_write_input_tokens ?? 0, tokens.output_tokens])
const metadata = z.object({ payload: z.object({
  cwd: z.string(), parent_thread_id: label.nullish(), model_provider: label.optional(),
  source: z.object({ subagent: z.object({ thread_spawn: z.object({ parent_thread_id: label }) }) }).optional().catch(undefined),
}) })
const context = z.object({ turn_id: label, root_turn_id: label.nullish(), cwd: z.string(), model: label.optional(), effort: label.nullish() })
const tokenEvent = z.object({
  type: z.literal('token_count'),
  info: z.object({ total_token_usage: counters, last_token_usage: counters }),
})

/** Projects exact same-turn deltas from the host's cumulative and last-request counters. */
export function codexUsage(path: string, projectRoot: string, threadId: string, turnId: string, expectedParent?: string): IncomingEvidence[] {
  const transcript = codexTranscript(path, threadId, undefined, { skipInheritedHistory: true })
  const header = metadata.safeParse(transcript?.first).data?.payload
  if (!transcript || header?.cwd !== projectRoot) return []
  const parent = header.parent_thread_id ?? header.source?.subagent.thread_spawn.parent_thread_id
  if (expectedParent && parent !== expectedParent) return []
  const events: IncomingEvidence[] = []
  let prior = transcript.truncated ? undefined : [0, 0, 0, 0]
  let turn: z.infer<typeof context> | undefined
  for (const line of transcript.lines) {
    if (!line.includes('"turn_context"') && !line.includes('"token_count"') && !line.includes('"session_meta"')) continue
    let record: { type?: string; timestamp?: string; payload?: unknown }
    try { record = JSON.parse(line) } catch { prior = undefined; continue }
    if (record.type === 'session_meta') {
      const inner = z.object({ id: z.string() }).safeParse(record.payload).data
      if (inner?.id !== threadId) { prior = undefined; turn = undefined }
    } else if (record.type === 'turn_context') {
      turn = context.safeParse(record.payload).data
    } else if (record.type === 'event_msg') {
      const sample = tokenEvent.safeParse(record.payload).data?.info
      if (!sample) { prior = undefined; continue }
      const total = sample.total_token_usage
      const last = sample.last_token_usage
      const baseline = prior
      const verified = baseline && total.every((value, index) => value - baseline[index] === last[index])
      prior = total
      if (!verified || !turn || (turn.turn_id !== turnId && (!expectedParent || turn.root_turn_id !== turnId)) || turn.cwd !== projectRoot || last.every(value => value === 0) ||
          last[1] + last[2] > last[0] || events.length >= 256) continue
      const observedAt = Date.parse(record.timestamp ?? '')
      const evidence = incomingEvidence.safeParse({
        kind: 'usage.sample', actor: 'host', captureMode: 'codex', projectRoot, sessionId: 'codex:' + threadId,
        turnId: turn.turn_id, sourceId: 'tokens:' + turn.turn_id + ':' + total.join('-'), observedAt, sequence: 0,
        model: turn.model, effort: turn.effort ?? undefined, provider: header.model_provider,
        parentSessionId: parent ? 'codex:' + parent : undefined,
        usage: { input: last[0] - last[1] - last[2], cacheRead: last[1], cacheWrite: last[2], output: last[3] },
      })
      if (evidence.success) events.push(evidence.data)
    }
  }
  return events
}
