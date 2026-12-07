import type { Register } from 'claude-code'
import { createSynthesisWorker } from './synthesis-worker'
import { createCapture } from './capture'
import { createPreservation } from './preservation'
import { registerHistoryPane } from './history-pane'
import { evidencePath, excerpt, isHistorianRequest, shellEvidence, shellEvidenceOutcome } from './capture-policy'

const toolPrefix = 'mcp__plugin_historian_historian__'
const toolNames = [
  'mcp__plugin_historian_historian__record_note',
  'mcp__plugin_historian_historian__save_image',
  'mcp__plugin_historian_historian__search_history',
  /^mcp__plugin_historian_historian__get_usage$/,
  'mcp__plugin_historian_historian__get_history',
  'mcp__plugin_historian_historian__generate_artifact',
  /^mcp__plugin_historian_historian__record_process_review$/,
  /^mcp__plugin_historian_historian__list_process_experiments$/,
  /^mcp__plugin_historian_historian__search_events$/,
  /^mcp__plugin_historian_historian__get_event$/,
] as const
const selectedTools = ['Bash', 'Write', 'Edit', 'NotebookEdit'] as const
type RecordingRequest = { sourceId: string; text: string; projectRoot: string }
type ActiveTurn = { id: string; projectRoot: string; excluded: boolean; requestText?: string; recordingRequest?: string;
  model?: string | null; input?: number; output?: number; cacheRead?: number; cacheWrite?: number }

function recordingRequest(text: string) {
  return text.length <= 2048 && /^(?:please )?(?:record|save|log|capture) (?:this|that|the|a) (?:note|decision|finding|outcome|observation) (?:in|to|with|using) historian(?:: [^\r\n]+|[.!])?$/i.test(text) && excerpt(text) === text
    ? text : undefined
}

function loopKey(sessionId: string, agentId?: string) {
  return JSON.stringify([sessionId, agentId])
}

export const register: Register = (on) => {
  const capture = createCapture()
  const synthesize = createSynthesisWorker()
  const preserve = createPreservation()
  const activeTurns = new Map<string, ActiveTurn>()
  const pendingRequests = new Map<string, RecordingRequest>()
  const knownSessions = new Set<string>()
  const activation = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)
  let occurrence = 0
  let synthesisTimer: { cancel(): void } | undefined
  let timer: { cancel(): void } | undefined
  let preserveTimer: { cancel(): void } | undefined
  let unpreserved = false

  registerHistoryPane(on)

  on('session.start', async ($, event, next) => {
    const origin = await capture.context($.session.id(), $.session.root())
    timer ??= $.clock.every(75, () => {
      void capture.flush(input => $.process.run([$.plugin.root + '/dist/historian', 'capture'], {
        stdin: input, timeoutMs: 800,
      }))
    })
    synthesisTimer ??= $.clock.every(5000, () => {
      void synthesize(
        () => $.session.root(),
        input => $.process.run([$.plugin.root + '/dist/historian', 'synthesize'], { stdin: input, timeoutMs: 4000 }),
        job => $.model.classify(job.prompt, job.labels, { model: job.model }),
        async job => {
          const result = await $.model.complete({
            model: job.model, system: job.system, prompt: job.prompt, maxTokens: 3200, timeoutMs: 30000,
          })
          return result.isAnswered ? { text: result.text, usage: result.usage } : undefined
        },
      )
    })
    preserveTimer ??= $.clock.every(60_000, () => {
      if (!unpreserved) return
      unpreserved = false
      void preserve(
      async () => ({ sessionId: await $.session.id(), projectRoot: await $.session.root(), transcriptPath: (await $.session.info()).transcriptPath }),
      input => $.process.run([$.plugin.root + '/dist/historian', 'preserve'], { stdin: input, timeoutMs: 20_000 }), false, 268_435_456,
    )
    })
    if (origin) {
      knownSessions.add(origin.sessionId)
      capture.enqueue(origin, { kind: 'session.start', sourceId: activation, actor: 'host', outcome: 'startup' })
    }
    // Earlier sessions that ended before their last bytes were stored catch up here.
    void preserve(
      async () => ({ sessionId: await $.session.id(), projectRoot: await $.session.root(), transcriptPath: (await $.session.info()).transcriptPath }),
      input => $.process.run([$.plugin.root + '/dist/historian', 'preserve'], { stdin: input, timeoutMs: 20_000 }), true, 268_435_456,
    )
    return next(event)
  })

  on('turn.start', async ($, event, next) => {
    const origin = await capture.context($.session.id(), $.session.root())
    if (origin) {
      const key = loopKey(origin.sessionId, event.agentId)
      const requestText = event.agentId ? undefined : recordingRequest(event.text)
      const excluded = Boolean(requestText) || isHistorianRequest(event.text) || next.origin.plugin === 'historian'
      const active: ActiveTurn = { id: event.turnId, projectRoot: origin.projectRoot, excluded, requestText }
      activeTurns.set(key, active)
      const pending = pendingRequests.get(key)
      pendingRequests.delete(key)
      if (pending && pending.projectRoot === origin.projectRoot && pending.text === requestText) {
        active.recordingRequest = pending.sourceId
        capture.enqueue(origin, { kind: 'session.append', sourceId: pending.sourceId, actor: 'user', turnId: active.id, text: pending.text })
      }
      if (!knownSessions.has(origin.sessionId)) {
        knownSessions.add(origin.sessionId)
        capture.enqueue(origin, { kind: 'session.start', sourceId: 'inferred-start', actor: 'host', outcome: 'missing_start' })
      }
      if (!excluded) capture.enqueue(origin, {
        kind: 'turn.start', sourceId: event.turnId, turnId: event.turnId, agentId: event.agentId,
        actor: event.agentId ? 'agent' : 'unknown', text: excerpt(event.text),
      })
    }
    return next(event)
  })

  on('turn.step', async function* ($, event, next) {
    const result = yield* next(event)
    const usage = result.usage
    if (usage || event.agentId) {
      const origin = await capture.context($.session.id(), $.session.root())
      const active = origin && activeTurns.get(loopKey(origin.sessionId, event.agentId))
      if (active?.id === event.turnId && usage) {
        const model = typeof usage.model === 'string' && /^[\w.:-]{1,128}$/.test(usage.model) ? usage.model : null
        active.model = active.model === undefined || active.model === model ? model : null
        active.input = (active.input ?? 0) + usage.input_tokens
        active.output = (active.output ?? 0) + usage.output_tokens
        active.cacheRead = (active.cacheRead ?? 0) + (usage.cache_read_input_tokens ?? 0)
        active.cacheWrite = (active.cacheWrite ?? 0) + (usage.cache_creation_input_tokens ?? 0)
      }
    }
    return result
  })

  on('turn.complete', async ($, event, next) => {
    const origin = await capture.context($.session.id(), $.session.root())
    if (origin) {
      const key = loopKey(origin.sessionId, event.agentId)
      const active = activeTurns.get(key)
      if (active?.id === event.turnId) activeTurns.delete(key)
      unpreserved = true
      if (!active?.excluded && next.origin.plugin !== 'historian') {
        const usage = event.usage
        const model = usage && active?.id === event.turnId && active.input === usage.input_tokens &&
          active.output === usage.output_tokens && active.cacheRead === (usage.cache_read_input_tokens ?? 0) &&
          active.cacheWrite === (usage.cache_creation_input_tokens ?? 0) ? active.model ?? undefined : undefined
        capture.enqueue(origin, {
          kind: 'turn.complete', sourceId: event.turnId, turnId: event.turnId, agentId: event.agentId,
          actor: event.agentId ? 'agent' : 'model', text: excerpt(event.answer), durationMs: event.durationMs,
          outcome: event.reason === 'answer' ? 'completed' : event.reason === 'refusal' ? 'refused' : event.reason,
          model, provider: usage ? 'anthropic' : undefined, usage: usage ? {
            input: usage.input_tokens, output: usage.output_tokens,
            cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite: usage.cache_creation_input_tokens ?? 0,
          } : undefined,
        })
      }
    }
    return next(event)
  })

  on('session.end', async ($, event, next) => {
    const origin = await capture.context(event.sessionId, $.session.root())
    knownSessions.delete(event.sessionId)
    activeTurns.clear()
    pendingRequests.clear()
    const unload = event.reason !== 'clear' && event.reason !== 'resume'
    if (unload) {
      timer?.cancel()
      synthesisTimer?.cancel()
      preserveTimer?.cancel()
    }
    // A single bounded write gives short-lived headless sessions a chance to
    // save their boundary and final evidence before the Mod is unloaded.
    await capture.finish(origin, { kind: 'session.end', sourceId: activation, actor: 'host', outcome: event.reason },
      input => $.process.run([$.plugin.root + '/dist/historian', 'capture'], { stdin: input, timeoutMs: 600 }), unload)
    // Periodic calls keep this remainder small; anything it misses is stored when the next session starts.
    await preserve(
      async () => ({ sessionId: await $.session.id(), projectRoot: await $.session.root(), transcriptPath: (await $.session.info()).transcriptPath }),
      input => $.process.run([$.plugin.root + '/dist/historian', 'preserve'], { stdin: input, timeoutMs: 1500 }), false, 33_554_432,
    )
    return next(event)
  })

  on('session.stop', async ($, event, next) => {
    const origin = await capture.context($.session.id(), $.session.root())
    const active = origin && activeTurns.get(loopKey(origin.sessionId))
    if (event.isTurnRunning && !active?.excluded) capture.enqueue(origin, {
      kind: 'session.stop', sourceId: active?.id ?? activation + '-' + ++occurrence,
      actor: 'host', turnId: active?.id, outcome: 'interrupted',
    })
    return next(event)
  })

  on('session.compact', async ($, event, next) => {
    const origin = await capture.context($.session.id(), $.session.root())
    const active = origin && activeTurns.get(loopKey(origin.sessionId, event.agentId))
    const sourceId = activation + '-' + ++occurrence
    if (!active?.excluded) capture.enqueue(origin, {
      kind: 'session.compact', sourceId: sourceId + '-start', actor: 'host',
      turnId: active?.id, agentId: event.agentId, outcome: event.trigger,
    })
    const result = await next(event)
    if (!active?.excluded) capture.enqueue(origin, {
      kind: 'session.compact', sourceId: sourceId + '-end', actor: 'host',
      turnId: active?.id, agentId: event.agentId, outcome: 'messages' in result ? 'compacted' : 'skipped',
    })
    return result
  })

  on('session.append', async ($, event, next) => {
    if ((event.door !== 'prompt' && event.door !== 'response') || event.message.isMeta) return next(event)
    const actor = event.origin.kind === 'composer' || event.origin.kind === 'bridge' ? 'user' :
      event.origin.kind === 'model' ? (event.agentId ? 'agent' : 'model') :
      event.origin.kind === 'sdk' ? 'unknown' : undefined
    if (!actor) return next(event)
    const origin = await capture.context($.session.id(), $.session.root())
    const active = origin && activeTurns.get(loopKey(origin.sessionId, event.agentId))
    const result = await next(event)
    if (!result.message) return result
    const visible = result.message.content
      .filter((block): block is typeof block & { text: string } => block.type === 'text' && typeof block.text === 'string')
      .slice(0, 6).map(block => excerpt(block.text)).join('\n')
    if (origin && actor === 'user' && event.door === 'prompt' && !event.agentId) {
      const key = loopKey(origin.sessionId)
      pendingRequests.delete(key)
      const [block] = result.message.content
      const request = result.message.content.length === 1 && block?.type === 'text' && typeof block.text === 'string'
        ? recordingRequest(block.text) : undefined
      if (request) {
        if (active?.projectRoot === origin.projectRoot && active.requestText === request) {
          active.recordingRequest = event.uuid
          capture.enqueue(origin, { kind: 'session.append', sourceId: event.uuid, actor, turnId: active.id, text: request })
        } else if (!active) pendingRequests.set(key, { sourceId: event.uuid, text: request, projectRoot: origin.projectRoot })
        return result
      }
    }
    if (active?.excluded) return result
    if (visible && !isHistorianRequest(visible)) capture.enqueue(origin, {
      kind: 'session.append', sourceId: event.uuid, actor, agentId: event.agentId,
      turnId: active?.id, text: excerpt(visible),
    })
    return result
  })

  on('tool.call', { tool: selectedTools }, async ($, event, next) => {
    const origin = await capture.context($.session.id(), $.session.root())
    if (!origin || next.origin.plugin === 'historian') return next(event)
    const active = activeTurns.get(loopKey(origin.sessionId, event.agentId))
    if (active?.excluded) return next(event)
    let tool: string
    let path: string | undefined
    const shell = event.tool === 'Bash' ? shellEvidence(event.command, origin.projectRoot,
      event.command.includes('~/') ? await $.env.get('HOME').catch(() => undefined) : undefined) : undefined
    if (event.tool === 'Bash') {
      if (!shell) return next(event)
      tool = shell.tool
    } else if (event.tool === 'Edit' || event.tool === 'Write' || event.tool === 'NotebookEdit') {
      tool = event.tool
      const candidate = event.tool === 'NotebookEdit' ? event.notebook_path : event.file_path
      if (typeof candidate !== 'string') return next(event)
      path = evidencePath(origin.projectRoot, candidate)
      if (!path) return next(event)
    } else {
      return next(event)
    }
    const record = (outcome: string) => capture.enqueue(origin, {
      kind: 'tool.call', sourceId: event.tool_use_id, actor: 'tool', tool, path, outcome: shellEvidenceOutcome(shell, outcome),
      turnId: active?.id, agentId: event.agentId,
    })
    try {
      const result = await next(event)
      record(result.deny ? 'denied' : result.isError ? 'error' : result.ref !== undefined ? 'success' : 'unknown')
      return result
    } catch (error) {
      record('error')
      throw error
    }
  })

  on('agent.spawn', async ($, event, next) => {
    const origin = await capture.context($.session.id(), $.session.root())
    const active = origin && activeTurns.get(loopKey(origin.sessionId, event.parentAgentId))
    const result = await next(event)
    if (!active?.excluded && next.origin.plugin !== 'historian') capture.enqueue(origin, {
      kind: 'agent.spawn', sourceId: event.tool_use_id || activation + '-' + ++occurrence,
      actor: 'host', agentId: event.parentAgentId, relatedAgentId: result.agentId,
      turnId: active?.id, outcome: result.deny ? 'denied' : result.agentId ? 'spawned' : 'observed',
    })
    return result
  })

  on('tool.call', { tool: toolNames }, async ($, event, next) => {
    let historianBinding: string | undefined
    try {
      const [projectRoot, sessionId] = await Promise.all([
        $.session.root(), $.session.id(),
      ])
      const active = activeTurns.get(loopKey(sessionId, event.agentId))
      const current = active?.projectRoot === projectRoot ? active : undefined
      const operation = event.tool.slice(toolPrefix.length)
      const result = await $.process.run([$.plugin.root + '/dist/historian', 'bind'], {
        stdin: JSON.stringify({
          projectRoot, sessionId, toolUseId: event.tool_use_id, agentId: event.agentId,
          turnId: current?.id,
          recordingRequest: operation === 'record_note' ? current?.recordingRequest : undefined,
          operation,
        }),
        timeoutMs: 4000,
      })
      const token = result.stdout.trim()
      if (result.exitCode === 0 && /^[0-9a-f-]{36}$/.test(token)) historianBinding = token
    } catch {
      // A missing binding lets the MCP server return its typed context error.
    }
    const forwarded = { ...event, historianBinding }
    return next(forwarded)
  }).catch(($, event, next) => {
    if (next.called) return next(event)
    const forwarded = { ...event, historianBinding: undefined }
    return next(forwarded)
  })
}
