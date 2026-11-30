import { z } from 'zod'
import type { Database } from './archive-storage.ts'
import { ArchiveError } from './project-identity.ts'

export const usageInput = z.object({
  session: z.string().regex(/^[\w.:-]{1,128}$/).describe('Archived root session ID, including the codex: prefix for Codex.'),
  from: z.number().int().nonnegative().describe('Inclusive start in epoch milliseconds.'),
  to: z.number().int().positive().describe('Exclusive end in epoch milliseconds.'),
})
type UsageInput = z.infer<typeof usageInput>
type Tokens = { input: number; cacheRead: number; cacheWrite: number; output: number }
type UsageRow = {
  session: string; agent: string | null; relatedAgent: string | null; parentSession: string | null
  turn: string | null; model: string | null; effort: string | null; provider: string | null
  kind: string; mode: string | null; at: number; usage: string | null
}
const empty = (): Tokens => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 })
const tokenFields = ['input', 'cacheRead', 'cacheWrite', 'output'] as const
const count = z.number().int().nonnegative()
const usage = z.object({ input: count, cacheRead: count, cacheWrite: count, output: count })
const maximumRows = 10_000

function pricing(model: string | null, tokens: Tokens, host: string, provider: string | null) {
  const { input, cacheRead, cacheWrite } = tokens
  const prompt = input + cacheRead + cacheWrite
  const anthropic = 'https://platform.claude.com/docs/en/about-claude/pricing'
  const openai = 'https://developers.openai.com/api/docs/pricing'
  let rates: { input: number; cacheRead: number; cacheWrite: number; output: number; source: string } | undefined
  if (host === 'claude' && cacheWrite === 0 && model === 'claude-sonnet-5-5') {
    rates = { input: 2, cacheRead: 0.10, cacheWrite: 0, output: 10, source: anthropic }
  } else if (host === 'claude' && cacheWrite === 0 && model === 'claude-haiku-5-5' && prompt <= 100_000) {
    rates = { input: 0.10, cacheRead: 0.01, cacheWrite: 0, output: 0.50, source: anthropic }
  } else if (host === 'codex' && provider === 'openai' && prompt <= 100_000) {
    if (model === 'gpt-6-luna') rates = { input: 0.10, cacheRead: 0.01, cacheWrite: 0.125, output: 0.50, source: openai }
    if (model === 'gpt-6-sol') rates = { input: 2, cacheRead: 0.20, cacheWrite: 2.50, output: 10, source: openai }
  }
  if (!rates) return null
  const { source, ...perMillionTokens } = rates
  return { usd: tokenFields.reduce((sum, key) => sum + tokens[key] * perMillionTokens[key], 0) / 1_000_000,
    source, asOf: '2026-11-30', basis: 'Direct API standard published rates', perMillionTokens }
}

/** Reads only normalized capture metadata from the resolved project's archive. */
export function usageReport(database: Database, archiveId: string, input: UsageInput) {
  if (input.from >= input.to) throw new ArchiveError('historian_invalid_usage_window')
  const rows = database.query<UsageRow, [string, number]>(`
    WITH RECURSIVE
    edges(child, parent) AS (
      SELECT DISTINCT session_id, json_extract(result, '$.parentSessionId') FROM observations
      WHERE json_extract(result, '$.kind') = 'usage.sample' AND json_extract(result, '$.parentSessionId') IS NOT NULL
    ),
    family(session) AS (SELECT ?1 UNION SELECT child FROM edges JOIN family ON parent = session)
    SELECT session_id AS session, json_extract(result, '$.agentId') AS agent,
      json_extract(result, '$.relatedAgentId') AS relatedAgent,
      json_extract(result, '$.parentSessionId') AS parentSession,
      json_extract(result, '$.turnId') AS turn, json_extract(result, '$.model') AS model,
      json_extract(result, '$.effort') AS effort, json_extract(result, '$.provider') AS provider,
      json_extract(result, '$.kind') AS kind, json_extract(result, '$.captureMode') AS mode,
      json_extract(result, '$.observedAt') AS at, json_extract(result, '$.usage') AS usage
    FROM observations JOIN family ON session_id = family.session
    WHERE json_extract(result, '$.kind') IN ('session.start', 'agent.spawn', 'turn.start', 'turn.complete', 'usage.sample')
    ORDER BY recorded_at, rowid LIMIT ?2
  `).all(input.session, maximumRows + 1)
  const parentAgents = new Map(rows.flatMap(row => row.kind === 'agent.spawn' && row.relatedAgent ?
    [[JSON.stringify([row.session, row.relatedAgent]), { agent: row.agent }]] : []))
  const totals = empty()
  const observedTurns = new Set<string>()
  const meteredTurns = new Set<string>()
  const gaps = new Set<string>()
  if (!rows.some(row => row.session === input.session)) gaps.add('root_session_not_captured')
  if (rows.length > maximumRows) gaps.add('report_row_limit')
  const groups = new Map<string, {
    host: string; session: string; parentSession: string | null; agent: string | null; parentAgent: string | null
    model: string | null; effort: string | null; provider: string | null; observations: number; tokens: Tokens; estimatedUsd: number
    unpricedObservations: number; pricing: Omit<NonNullable<ReturnType<typeof pricing>>, 'usd'> | null
  }>()
  for (const row of rows.slice(0, maximumRows)) {
    if (row.at < input.from || row.at >= input.to) continue
    const turn = JSON.stringify([row.session, row.agent, row.turn])
    if (row.turn && (row.kind === 'turn.start' || row.kind === 'turn.complete')) observedTurns.add(turn)
    const tokens = row.usage && usage.safeParse(JSON.parse(row.usage)).data
    if (!tokens || (row.kind !== 'turn.complete' && row.kind !== 'usage.sample')) continue
    if (row.turn) meteredTurns.add(turn)
    const host = row.mode === 'codex' || row.session.startsWith('codex:') ? 'codex' : 'claude'
    const parent = row.agent ? parentAgents.get(JSON.stringify([row.session, row.agent])) : undefined
    if (row.agent && !parent) gaps.add('parent_agent_unavailable')
    if (!row.model) gaps.add('model_unavailable_or_mixed')
    if (!row.effort) gaps.add('effort_unavailable')
    if (row.kind === 'turn.complete') gaps.add('claude_turn_totals_attributed_at_completion')
    if (host === 'codex') gaps.add('codex_counters_include_only_verified_hook_samples')
    const key = JSON.stringify([row.session, row.agent, row.model, row.effort, row.provider])
    const group = groups.get(key) ?? {
      host, session: row.session, parentSession: row.parentSession, agent: row.agent, parentAgent: parent?.agent ?? null,
      model: row.model, effort: row.effort, provider: row.provider, observations: 0, tokens: empty(),
      estimatedUsd: 0, unpricedObservations: 0, pricing: null,
    }
    for (const field of tokenFields) {
      group.tokens[field] += tokens[field]
      totals[field] += tokens[field]
    }
    const estimate = pricing(row.model, tokens, host, row.provider)
    if (estimate) {
      group.estimatedUsd += estimate.usd
      const { usd: _usd, ...provenance } = estimate
      group.pricing = provenance
    } else group.unpricedObservations++
    group.observations++
    groups.set(key, group)
  }
  const unmeteredTurns = [...observedTurns].filter(turn => !meteredTurns.has(turn)).length
  if (unmeteredTurns) gaps.add('turns_without_usage')
  if (!groups.size) gaps.add('no_usage_in_window')
  if ([...groups.values()].some(group => group.unpricedObservations)) gaps.add('some_usage_unpriced')
  gaps.add('sessions_without_archive_receipts_and_background_synthesis_are_outside_coverage')
  return { schemaVersion: 1, archiveId, window: input, totals,
    groups: [...groups.values()].map(group => ({
      ...group, estimatedUsd: group.pricing ? group.estimatedUsd : null,
    })), coverage: { unmeteredTurns, gaps: [...gaps] } }
}
