import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import manifest from '../plugin/.claude-plugin/plugin.json' with { type: 'json' }
import { openArchive, operation } from './archive.ts'
import { decisionGuidance } from './decision-evidence.ts'
import { decisionsInput } from './synthesis.ts'
import { eventFilters, eventSelection } from './event-index.ts'
import { artifactInput } from './artifact-snapshot.ts'
import { registerCodexTimeline } from './codex-timeline.ts'
import { historyFilters, historySelection, noteMetadata } from './history-lookup.ts'
import { experimentHistoryInput, processAction, processReviewInput } from './process-review.ts'
import { usageInput, usageReport } from './usage-report.ts'
import { archiveFilename, Database } from './archive-storage.ts'
import { imageByteLimit } from './project-image.ts'
import { ArchiveError, resolveProject } from './project-identity.ts'

const identifier = z.string().min(1).max(128).regex(/^\S+$/)
const codexHookInput = z.object({ cwd: z.string().min(1).max(4096), session_id: identifier, turn_id: identifier })
const codexHookMetadata = z.object({
  threadId: identifier,
  'x-codex-turn-metadata': z.never().optional(),
})
const codexModelMetadata = z.object({
  callId: identifier,
  threadId: identifier.optional(),
  'x-codex-turn-metadata': z.object({
    session_id: identifier, thread_id: identifier, turn_id: identifier, cwd: z.string().optional(),
  }),
})

function toolError(code: string) {
  return { content: [{ type: 'text' as const, text: code }], structuredContent: { code }, isError: true }
}

/** Starts the local tool server with the selected host's attribution contract. */
export async function serveHistorian(dataDirectory: string, profile: 'owner' | 'codex' | 'claude') {
  const codex = profile === 'codex'
  const owner = profile === 'owner'
  const claudeProjectDirectory = codex ? undefined : owner ? process.cwd() : z.string().min(1).parse(process.env.CLAUDE_PROJECT_DIR)
  let projectIdentity = claudeProjectDirectory ? resolveProject(claudeProjectDirectory, dataDirectory) : undefined
  let boundTurn: { threadId: string; turnId: string } | undefined

  function codexContext(metadata: unknown) {
    const parsed = codexModelMetadata.safeParse(metadata).data
    if (!parsed || !boundTurn) return
    const { session_id, thread_id, turn_id, cwd } = parsed['x-codex-turn-metadata']
    if (session_id !== thread_id || thread_id !== boundTurn.threadId || turn_id !== boundTurn.turnId ||
        (parsed.threadId && parsed.threadId !== thread_id)) return
    if (cwd !== undefined) {
      try {
        if (!isAbsolute(cwd) || realpathSync(cwd) !== projectIdentity?.projectRoot) return
      } catch {
        return
      }
    }
    return { sessionId: 'codex:' + thread_id, turnId: turn_id, toolUseId: parsed.callId }
  }

  function getProject() {
    if (!projectIdentity) throw new ArchiveError('historian_context_unavailable')
    const current = resolveProject(claudeProjectDirectory ?? projectIdentity.projectRoot, dataDirectory)
    if (current.archiveId !== projectIdentity.archiveId || current.projectRoot !== projectIdentity.projectRoot ||
        current.worktreeRoot !== projectIdentity.worktreeRoot) {
      throw new ArchiveError('historian_context_unavailable')
    }
    return current
  }

  /**
   * The project a binding was issued for. Claude Code keeps this server running when a session moves to another
   * project with `/cd`, so the server's own project is where the session began, not where it is now. The Mod
   * issues each binding in the archive of the session's current project, and a model cannot supply one, so the
   * archive that holds the binding names the project. Nothing in the tool's arguments does.
   */
  function boundProject(token: string, launch: ReturnType<typeof getProject>) {
    const issued = (archiveId: string) => {
      try {
        using database = new Database(archiveFilename(dataDirectory, archiveId), true)
        return database.query<{ project_root: string }, [string, number]>(
          'SELECT project_root FROM bindings WHERE token = ? AND expires_at > ?').get(token, Date.now())
      } catch {
        // An archive that cannot be read holds no binding this server can use.
        return null
      }
    }
    // The project the binding names must still resolve to the archive it was found in.
    const named = (archiveId: string, projectRoot: string) => {
      let identity: ReturnType<typeof resolveProject> | undefined
      try {
        identity = resolveProject(projectRoot, dataDirectory)
      } catch {
        // A binding whose project cannot be resolved is refused below.
      }
      if (identity?.archiveId !== archiveId || identity.projectRoot !== projectRoot) throw new ArchiveError('historian_context_unavailable')
      return identity
    }
    // A move within the launch repository keeps the archive and changes only the folder.
    const local = issued(launch.archiveId)
    if (local) return local.project_root === launch.projectRoot ? launch : named(launch.archiveId, local.project_root)
    let archives: string[]
    try {
      archives = readdirSync(join(dataDirectory, 'projects'))
    } catch {
      return launch
    }
    for (const archiveId of archives) {
      if (archiveId === launch.archiveId || !/^[\da-f]{64}$/.test(archiveId)) continue
      const binding = issued(archiveId)
      if (binding) return named(archiveId, binding.project_root)
    }
    // No archive issued it. The launch archive refuses it with the same error as any unknown binding.
    return launch
  }

  const server = new McpServer({ name: manifest.name, version: manifest.version })

  async function invoke(tool: z.infer<typeof operation>, binding: string | undefined, input: (archive: ReturnType<typeof openArchive>, token: string) => Record<string, unknown> | Promise<Record<string, unknown>>, metadata?: unknown) {
    try {
      const context = codex ? codexContext(metadata) : undefined
      if (!owner && (codex ? !context : !binding)) throw new ArchiveError('historian_context_unavailable')
      const launch = getProject()
      const current = !codex && !owner && binding ? boundProject(binding, launch) : launch
      const archive = openArchive(dataDirectory, current)
      try {
        const token = context ? archive.bind({ ...context, projectRoot: current.projectRoot, operation: tool }) : owner ?
          archive.bind({ projectRoot: current.projectRoot, sessionId: 'local-owner', toolUseId: randomUUID(), operation: tool }) : binding
        if (!token) throw new ArchiveError('historian_context_unavailable')
        const { imageContent, ...receipt } = await input(archive, token)
        const media = z.object({ type: z.literal('image'), mimeType: z.string(), data: z.string() }).safeParse(imageContent)
        return { content: [{ type: 'text' as const, text: JSON.stringify(receipt) }, ...(media.success ? [media.data] : [])], structuredContent: receipt }
      } finally {
        archive.close()
      }
    } catch (error) {
      const code = error instanceof ArchiveError ? error.message :
        tool === 'save_image' ? 'historian_image_or_storage_error' : 'historian_storage_error'
      return toolError(code)
    }
  }

  const binding = z.string().uuid().optional().describe('Injected by the Historian Mod')
  const writeBinding = codex || owner ? {} : { historianBinding: binding }
  const ownerAttribution = owner ? { actor: 'user', captureMode: 'manual' } as const : {}
  const writeAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  if (codex) {
    registerCodexTimeline(server, dataDirectory, getProject, metadata => Boolean(codexContext(metadata)))
    server.registerTool('bind_codex_turn', {
      description: 'Internal Codex lifecycle hook. Requires host hook metadata.',
      inputSchema: codexHookInput.shape,
    }, ({ cwd, session_id, turn_id }, extra) => {
      const metadata = codexHookMetadata.safeParse(extra._meta).data
      if (!metadata || metadata.threadId !== session_id || (boundTurn && boundTurn.threadId !== session_id)) {
        return toolError('historian_context_unavailable')
      }
      try {
        if (!isAbsolute(cwd)) return toolError('historian_context_unavailable')
        const projectDirectory = realpathSync(cwd)
        if (projectIdentity && projectDirectory !== projectIdentity.projectRoot) return toolError('historian_context_unavailable')
        const identity = resolveProject(projectDirectory, dataDirectory)
        if (projectIdentity && (projectIdentity.archiveId !== identity.archiveId || projectIdentity.worktreeRoot !== identity.worktreeRoot)) {
          return toolError('historian_context_unavailable')
        }
        projectIdentity = identity
        boundTurn = { threadId: session_id, turnId: turn_id }
        return { content: [{ type: 'text' as const, text: '{}' }] }
      } catch {
        return toolError('historian_context_unavailable')
      }
    })
  } else {
    server.registerTool('record_process_review', {
      description: 'Save a cited process retrospective so the owner can browse it and track experiments in Historian. Call only when the user asks to save the review. Proposal finding indexes start at zero.',
      inputSchema: { ...processReviewInput.shape, historianBinding: binding },
    }, ({ historianBinding, ...review }) => invoke('record_process_review', historianBinding,
      (archive, token) => archive.recordProcessReview(token, processReviewInput.parse(review))))
  }
  server.registerTool('record_decisions', {
    description: 'Record the decisions and experiments you found in the project record, when the user asks for a retrospective or decision map. Each claim has key, topic, statement, status (proposed, tried, adopted, rejected, abandoned, revisited, outcome, uncertain), attribution (user, agent, model, tool, host, unknown), confidence (explicit, inferred), evidence and rationale (or null). Each citation has evidenceId, an event ID from search_events or a record ID from search_history, and quote, at least eight characters copied exactly from that event as get_event returned it. A relationship connects two claim keys with type supports, contradicts, supersedes, abandons or illustrates, and its own evidence. Quote from the title, body or output of the event. Words quoted from the answer to a question belong to the user, words from the output of a command belong to the tool, and the rest belong to the actor of the event. A claim already recorded with the same statement, status and sources is skipped and counted in duplicates, and a relationship that names a skipped claim is left out and counted in unlinked. An invalid citation rejects the whole call and records nothing. ' + decisionGuidance,
    annotations: writeAnnotations,
    inputSchema: z.object({ ...decisionsInput.shape, ...writeBinding }),
  }, (arguments_, extra) => {
    // Codex binds a write through the turn its hook announced, carried in the call's metadata, as a note does.
    const { historianBinding, ...decisions } = { historianBinding: undefined, ...arguments_ }
    return invoke('record_decisions', typeof historianBinding === 'string' ? historianBinding : undefined,
      (archive, token) => archive.decide(token, decisions), extra._meta)
  })
  server.registerTool('record_note', {
    description: 'Record a short project history note and return its host attribution.',
    annotations: writeAnnotations,
    inputSchema: z.object({
      text: z.string().trim().min(1).max(2048), ...writeBinding,
      ...noteMetadata.pick({ kind: true, rationale: true, evidenceIds: true, amends: true, retryKey: true }).shape,
    }),
  }, ({ text, ...arguments_ }, extra) => {
    const { historianBinding, ...metadata } = { historianBinding: undefined, ...arguments_ }
    return invoke('record_note', typeof historianBinding === 'string' ? historianBinding : undefined,
      (archive, token) => archive.record('record_note', token, text, { metadata, ...ownerAttribution }), extra._meta)
  })
  server.registerTool('save_image', {
    description: 'Archive an existing project-relative PNG or JPEG, or supply base64 image bytes and return its receipt.',
    annotations: writeAnnotations,
    inputSchema: z.object({
      path: z.string().min(1).max(1024).optional(),
      data: z.string().min(4).max(Math.ceil(imageByteLimit / 3) * 4).optional(),
      mimeType: z.enum(['image/png', 'image/jpeg']).optional(), caption: z.string().trim().min(1).max(512).optional(), ...writeBinding,
      ...noteMetadata.pick({ anchor: true, sourceKind: true, retryKey: true }).shape,
    }),
  }, ({ path, data, mimeType, caption, ...arguments_ }, extra) => {
    const { historianBinding, ...metadata } = { historianBinding: undefined, ...arguments_ }
    return invoke('save_image', typeof historianBinding === 'string' ? historianBinding : undefined,
      (archive, token) => {
        if (Boolean(path) === Boolean(data) || Boolean(data) !== Boolean(mimeType)) throw new ArchiveError('historian_invalid_image_input')
        return archive.record('save_image', token, path ?? data ?? '', { caption, metadata, mimeType, ...ownerAttribution })
      }, extra._meta)
  })
  if (!codex) {
    server.registerTool('search_history', {
      description: 'Find project notes, captures, images and cited claims. Dates are epoch milliseconds.',
      annotations: { readOnlyHint: true },
      inputSchema: { ...historyFilters.shape, historianBinding: binding },
    }, ({ historianBinding, ...filters }) => invoke('search_history', historianBinding,
      (archive, token) => archive.read('search_history', token, filters)))
    server.registerTool('search_events', {
      description: 'Search the full record of what happened: prompts, replies, commands, edits, commits, pull requests, questions, subagents and failures. Filter by kind, actor, tool, outcome, repository, directory, branch, agent, session or time (epoch milliseconds). Pass the returned next value as after to read the following page.',
      annotations: { readOnlyHint: true },
      inputSchema: { ...eventFilters.shape, historianBinding: binding },
    }, ({ historianBinding, ...filters }) => invoke('search_events', historianBinding,
      (archive, token) => archive.read('search_events', token, filters)))
    server.registerTool('get_event', {
      description: 'Read one event in full: the whole command, change, message or question with its output and the events it produced. Use offset to continue a long body.',
      annotations: { readOnlyHint: true },
      inputSchema: { ...eventSelection.shape, historianBinding: binding },
    }, ({ historianBinding, ...selection }) => invoke('get_event', historianBinding,
      (archive, token) => archive.read('get_event', token, selection)))
    server.registerTool('get_history', {
      description: 'Read a project history record or episode with revisions, attachments and bounded supporting evidence. Pass the same time, session or worktree bounds as scope. Prefix a claim ID with episode: to read its episode.',
      annotations: { readOnlyHint: true },
      inputSchema: { ...historySelection.shape, historianBinding: binding },
    }, ({ historianBinding, ...selection }) => invoke('get_history', historianBinding,
      (archive, token) => archive.read('get_history', token, selection)))
    server.registerTool('generate_artifact', {
      description: 'Preview or publish an offline bundle. Kinds timeline, guide and obstacles are built from the full record of events and accept from, to, session, repository and branch. Kinds retrospective and decision-map are built from notes and decisions: without limit they hold every decision, note and image in the selection with the activity those cite, and with limit they hold the latest records of every kind. Set includeImages explicitly and use snapshot to replay a frozen export.',
      inputSchema: { ...artifactInput.shape, historianBinding: binding, open: z.boolean().optional() },
    }, ({ historianBinding, open, ...selection }) => invoke('generate_artifact', historianBinding,
      async (archive, token) => {
        const publication = archive.artifact(token, selection)
        if (!owner || !open || !('path' in publication)) return publication
        const index = join(publication.path, 'index.html')
        const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
        const opened = await new Promise<boolean>(resolve => { execFile(opener, [index], error => resolve(!error)) })
        return { ...publication, index, opened }
      }))
    server.registerTool('list_process_experiments', {
      description: 'Read saved process experiments, their original success measures, and dated outcome IDs for the current project. Date bounds apply to outcomes, and experiments started before the window carry forward. Topic, session, and worktree match the original review scope.',
      annotations: { readOnlyHint: true },
      inputSchema: { ...experimentHistoryInput.shape, historianBinding: binding },
    }, ({ historianBinding, ...scope }) => invoke('list_process_experiments', historianBinding,
      (archive, token) => archive.read('list_process_experiments', token, scope)))
  }
  if (owner) {
    server.registerTool('get_status', {
      description: 'Read archive capture, how completely each session is preserved and indexed, other archives recorded for this project path, and the latest captured sessions.',
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, () => {
      try {
        const archive = openArchive(dataDirectory, getProject())
        try {
          const status = { ...archive.status(), ...archive.reconciliation(), claudeCaptureProfile: process.env.HISTORIAN_CAPTURE_MODE ?? 'mod', captureSessions: archive.captureSessions() }
          return { content: [{ type: 'text', text: JSON.stringify(status) }], structuredContent: status }
        } finally {
          archive.close()
        }
      } catch { return toolError('historian_storage_error') }
    })
    server.registerTool('manage_process_review', {
      description: 'List or read saved reviews, or save an experiment or outcome when asked.',
      inputSchema: z.object({ action: processAction }),
    }, ({ action }) => {
      try {
        const archive = openArchive(dataDirectory, getProject())
        try {
          const result = archive.pane({ limit: 5, offset: 0 }, false, undefined, action)
          return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
        } finally {
          archive.close()
        }
      } catch (error) { return toolError(error instanceof ArchiveError ? error.message : 'historian_storage_error') }
    })
  }
  server.registerTool('get_usage', {
    description: 'Read recorded model usage for a project session family and time window.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: z.object({ ...usageInput.shape, historianBinding: binding }),
  }, ({ historianBinding, ...selection }, extra) => {
    if (!owner) return invoke('get_usage', historianBinding, (archive, token) => archive.read('get_usage', token, selection), extra._meta)
    try {
      const identity = getProject()
      using database = new Database(archiveFilename(dataDirectory, identity.archiveId), true)
      const result = usageReport(database, identity.archiveId, selection)
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
    } catch (error) { return toolError(error instanceof ArchiveError ? error.message : 'historian_storage_error') }
  })
  await server.connect(new StdioServerTransport())
}
