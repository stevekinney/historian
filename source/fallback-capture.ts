import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { evidencePath, excerpt, isHistorianRequest } from '../plugin/hooks/capture-policy.ts'
import { incomingEvidence } from './capture-record.ts'
import { codexExecutionExit } from './codex-execution.ts'

const identifier = z.string().min(1).max(128).optional()
const wireEvent = z.object({
  cwd: z.string().min(1).max(4096),
  session_id: z.string().min(1).max(128),
  turn_id: identifier, prompt_id: identifier, tool_use_id: identifier,
  hook_event_name: z.string().max(40), tool_name: z.string().max(256).optional(),
  prompt: z.string().optional(), last_assistant_message: z.string().nullish(),
  transcript_path: z.string().max(4096).nullish(),
  tool_input: z.unknown().optional(), tool_response: z.unknown().optional(),
})
const toolInput = z.object({ command: z.string().optional(), file_path: z.string().optional(), notebook_path: z.string().optional() })
const toolResult = z.object({ exit_code: z.int32().optional(), is_error: z.boolean().optional() })
// Codex formats native apply_patch results with a host-written exit header.
// Its Bash hook receives raw process output, which can imitate that header.
const patchResultHeader = /^Exit code: (-?\d{1,10})\r?\nWall time: \d+(?:\.\d+)? seconds\r?\n(?:Total output lines: \d+\r?\n)?Output:\r?\n/

export const fallbackEvents = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd'] as const
export const fallbackHosts = z.enum(['classic', 'codex'])
type FallbackHost = z.infer<typeof fallbackHosts>

/** Only the explicitly selected Claude recorder can ingest its events. */
export function captureEnabled(host: FallbackHost | 'mod', mode = process.env.HISTORIAN_CAPTURE_MODE) {
  return mode === undefined || mode === 'mod' ? host !== 'classic' :
    mode === 'classic' ? host !== 'mod' : false
}

/** Maps supported hook fields to the same redacted writer envelope as the Mod. */
export function fallbackEvidence(host: FallbackHost, input: unknown, now = Date.now()) {
  const event = wireEvent.parse(input)
  const turnId = event.turn_id ?? event.prompt_id
  const context = {
    projectRoot: event.cwd, sessionId: host + ':' + event.session_id, captureMode: host,
    observedAt: now, sequence: 0, turnId,
  }
  switch (event.hook_event_name) {
    case 'SessionStart':
    case 'SessionEnd':
      return incomingEvidence.parse({ ...context, kind: event.hook_event_name === 'SessionStart' ? 'session.start' : 'session.end',
        sourceId: randomUUID(), actor: 'host' })
    case 'UserPromptSubmit':
    case 'Stop': {
      const starting = event.hook_event_name === 'UserPromptSubmit'
      const text = starting ? event.prompt : event.last_assistant_message
      if ((starting && !text) || (text && isHistorianRequest(text))) return
      return incomingEvidence.parse({
        ...context, kind: starting ? 'turn.start' : 'turn.complete',
        sourceId: turnId ?? randomUUID(), actor: starting ? 'user' : 'model',
        outcome: starting ? undefined : 'unknown', text: text ? excerpt(text) : undefined,
      })
    }
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      const name = event.tool_name
      const fields = toolInput.safeParse(event.tool_input).data
      let tool: string | undefined
      let path: string | undefined
      if (name === 'Bash') {
        const command = fields?.command?.trim() ?? ''
        if (/^git\s+(?:status|diff|log|show|add|commit|switch|checkout|merge|rebase)\b/.test(command)) tool = 'git'
        else if (/^(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?test|pytest|vitest|cargo\s+test|go\s+test)\b/.test(command)) tool = 'test'
        else if (/^(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?build|cargo\s+build|tsc|make)\b/.test(command)) tool = 'build'
      } else if (name === 'apply_patch' && host === 'codex') {
        tool = 'Edit'
      } else if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') {
        const candidate = fields?.file_path ?? fields?.notebook_path
        path = candidate ? evidencePath(event.cwd, candidate) : undefined
        if (!path) return
        tool = name
      }
      if (!tool) return
      const result = toolResult.safeParse(event.tool_response).data
      const patchExit = name === 'apply_patch' && typeof event.tool_response === 'string'
        ? patchResultHeader.exec(event.tool_response)?.[1] : undefined
      const executionExit = host === 'codex' && name === 'Bash' && event.transcript_path && event.turn_id && event.tool_use_id
        ? codexExecutionExit(event.transcript_path, event.session_id, event.turn_id, event.tool_use_id) : undefined
      const exitCode = result?.exit_code ?? executionExit ?? (patchExit === undefined ? undefined : z.int32().safeParse(Number(patchExit)).data)
      const outcome = event.hook_event_name === 'PostToolUseFailure' || result?.is_error === true ||
        (exitCode !== undefined && exitCode !== 0) ? 'error' :
        host === 'classic' || exitCode === 0 || result?.is_error === false ? 'success' : 'unknown'
      return incomingEvidence.parse({ ...context, kind: 'tool.call', sourceId: event.tool_use_id ?? randomUUID(),
        actor: 'tool', tool, path, outcome, exitCode: host === 'codex' && name === 'Bash' ? exitCode : undefined })
    }
  }
}
