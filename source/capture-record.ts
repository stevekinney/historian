import { z } from 'zod'
import { evidencePath, excerpt, redact, maximumCaptureBatch, maximumCaptureLosses, maximumExcerptBytes } from '../plugin/hooks/capture-policy.ts'

const identifier = z.string().min(1).max(256)
const count = z.number().int().nonnegative()
const context = z.object({ projectRoot: z.string().min(1).max(4096), sessionId: identifier })
export const captureMode = z.enum(['mod', 'classic', 'codex', 'manual'])

export const captureKind = z.enum([
  'session.start', 'session.end', 'session.compact', 'session.stop',
  'turn.start', 'turn.complete', 'usage.sample', 'session.append', 'tool.call', 'agent.spawn',
])
const act = z.enum(['user', 'model', 'agent', 'tool', 'host', 'unknown'])
const usage = z.object({ input: count, output: count, cacheRead: count, cacheWrite: count })
const usageLabel = z.string().regex(/^[\w.:-]{1,128}$/)
const usageAttribution = {
  model: usageLabel.optional(), effort: usageLabel.optional(), provider: usageLabel.optional(), parentSessionId: usageLabel.optional(),
}
const outcomes = z.enum([
  'missing_start', 'startup', 'resume', 'clear', 'compact', 'logout', 'prompt_input_exit', 'other',
  'manual', 'auto', 'plugin', 'precompute', 'compacted', 'skipped', 'observed', 'interrupted',
  'completed', 'aborted', 'error', 'refused', 'success', 'unknown', 'denied', 'spawned',
])
const tool = z.enum(['Edit', 'Write', 'NotebookEdit', 'test', 'build', 'git'])

export const incomingEvidence = context.extend({
  kind: captureKind,
  sourceId: identifier,
  turnId: identifier.optional(),
  agentId: identifier.optional(),
  actor: act,
  observedAt: count,
  sequence: count,
  captureMode: captureMode.optional(),
  text: z.string().max(8192).optional(),
  tool: tool.optional(),
  path: z.string().max(512).optional(),
  outcome: outcomes.optional(),
  exitCode: z.int32().optional(),
  durationMs: z.number().finite().nonnegative().optional(),
  relatedAgentId: identifier.optional(),
  usage: usage.optional(), ...usageAttribution,
}).transform(event => ({
  ...event,
  text: event.text && excerpt(event.text) || undefined,
  path: event.path && evidencePath(event.projectRoot, event.path) || undefined,
}))

export const captureLoss = context.extend({
  kind: captureKind,
  sourceId: z.string().regex(/^[\w.:-]{1,256}$/),
  agentId: z.string().regex(/^[\w.:-]{1,256}$/).optional(),
  reason: z.enum(['invalid_event', 'writer_failed', 'buffer_full', 'shutdown_limit']),
})
export const captureEnvelope = z.object({
  events: z.array(z.unknown()).max(maximumCaptureBatch),
  gaps: z.array(context.extend({ dropped: count.positive() })).max(maximumCaptureBatch).optional(),
  losses: z.array(captureLoss).max(maximumCaptureLosses).optional(),
})
export const captureBatch = captureEnvelope.extend({ events: z.array(incomingEvidence).max(maximumCaptureBatch) })

export type IncomingEvidence = z.infer<typeof incomingEvidence>

// Both model input and history lookup quote the same text for structured observations.
export const observationText = `
  coalesce(note, json_extract(result, '$.text'),
    CASE WHEN json_extract(result, '$.kind') = 'tool.call'
      THEN json_extract(result, '$.tool') || ' · ' || coalesce(json_extract(result, '$.outcome'), 'unknown') ||
        coalesce(' (' || json_extract(result, '$.path') || ')', '')
    END)
`

const databaseEvidence = z.object({
  kind: captureKind, sourceId: identifier, actor: act, observedAt: count, sequence: count,
  text: z.string().optional(), tool: tool.optional(), path: z.string().optional(),
  outcome: outcomes.optional(), durationMs: z.number().optional(), relatedAgentId: identifier.optional(),
  exitCode: z.int32().optional(),
  usage: usage.optional(), ...usageAttribution,
  captureMode: captureMode.optional(),
})

export const capturedReceiptSchema = databaseEvidence.extend({
  id: identifier,
  archiveId: identifier,
  projectRoot: z.string(),
  worktreeRoot: z.string(),
  branch: z.string().nullable(),
  commit: z.string().nullable(),
  sessionId: identifier,
  turnId: identifier.nullable(),
  agentId: identifier.nullable(),
  recordedAt: count,
  redactionVersion: z.literal(1),
  source: z.literal('capture'),
})


export const captureSettings = z.strictObject({
  excerptBytes: z.number().int().min(0).max(maximumExcerptBytes).optional(),
  excludedPaths: z.array(z.string().max(256).refine(path => evidencePath('/', path) === path)).max(32).optional(),
})

export const legacyCaptureDefaults = { excerptBytes: maximumExcerptBytes, excludedPaths: [] as string[] }

export const captureSettingsAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('read') }),
  z.strictObject({ action: z.literal('configure'), policy: captureSettings }),
  z.strictObject({ action: z.literal('pause'), paused: z.boolean() }),
])

export type CaptureSettingsAction = z.infer<typeof captureSettingsAction>

/** Makes a path match as written. `RegExp.escape` is missing from the older Node releases the companion still runs on. */
const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')

/** Redacts a whole text of any length, for a reader that pages through it. */
export function projectRedaction(value: string, excludedPaths: readonly string[]) {
  if (excludedPaths.length) {
    const replacement = '[excluded path]'
    const pattern = [replacement, ...excludedPaths].map(path => escapePattern(path)).join('|')
    value = value.replace(new RegExp(pattern, 'g'), replacement)
  }
  return redact(value)
}

/** Applies archive-local exclusions before storage or a model request. */
export function projectExcerpt(value: string, excludedPaths: readonly string[], limit?: number) {
  if (excludedPaths.length) {
    const replacement = '[excluded path]'
    const pattern = [replacement, ...excludedPaths].map(path => escapePattern(path)).join('|')
    value = value.replace(new RegExp(pattern, 'g'), replacement)
  }
  return excerpt(value, limit)
}
