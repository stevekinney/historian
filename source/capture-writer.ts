import { homedir } from 'node:os'
import { join } from 'node:path'
import { captureEnvelope, captureLoss, incomingEvidence, type IncomingEvidence } from './capture-record.ts'
import type { CaptureLoss } from '../plugin/hooks/capture-policy.ts'
import { resolveProject } from './project-identity.ts'
import { readEnvelope } from './read-envelope.ts'
import { codexUsage } from './codex-usage.ts'
import { z } from 'zod'
import { captureEnabled, fallbackEvidence, fallbackHosts } from './fallback-capture.ts'

// Standalone hooks name the transcript on their own input, so the same process that records the event preserves it.
const transcriptHook = z.object({
  cwd: z.string().min(1).max(4096), session_id: z.string().min(1).max(120),
  hook_event_name: z.enum(['SessionStart', 'Stop', 'SubagentStop', 'SessionEnd']),
  transcript_path: z.string().max(4096).nullish(), agent_transcript_path: z.string().max(4096).nullish(),
})

async function preserveFromHook(host: 'classic' | 'codex', input: unknown, dataDirectory: string) {
  const hook = transcriptHook.safeParse(input).data
  if (!hook) return
  const { openArchiveDatabase } = await import('./archive-storage.ts')
  const { initializePreservation, preserveRequest, preserveSession } = await import('./preserve.ts')
  const identity = resolveProject(hook.cwd, dataDirectory)
  using database = openArchiveDatabase(dataDirectory, identity.archiveId)
  initializePreservation(database)
  const sessionId = host + ':' + hook.session_id
  const known = database.query<{ source_path: string }, [string]>(
    "SELECT source_path FROM preserved_files WHERE session_id = ? AND relative_path = 'transcript.jsonl'",
  ).get(sessionId)?.source_path
  const request = preserveRequest.safeParse({
    sessionId, host: host === 'codex' ? 'codex' : 'claude', transcriptPath: hook.transcript_path ?? known,
    agentTranscriptPaths: hook.agent_transcript_path ? [hook.agent_transcript_path] : undefined,
  })
  if (!request.success) return
  const preserved = preserveSession(database, dataDirectory, identity.archiveId, request.data, {
    catchUp: hook.hook_event_name === 'SessionStart', budgetBytes: 67_108_864,
  })
  if (preserved.paused) return
  const { indexSessions } = await import('./event-index.ts')
  indexSessions(database, dataDirectory, identity.archiveId)
}

const usageContext = z.object({ cwd: z.string(), session_id: z.string(), turn_id: z.string() })
const usageHook = z.discriminatedUnion('hook_event_name', [
  usageContext.extend({ hook_event_name: z.literal('Stop'), transcript_path: z.string() }),
  usageContext.extend({ hook_event_name: z.literal('SubagentStop'), agent_transcript_path: z.string(), agent_id: z.string() }),
])

type CaptureGroup = { events: IncomingEvidence[]; dropped: number; losses: CaptureLoss[] }

/** Writes one bounded batch from the selected host. */
export async function runCapture(args: string[]) {
  process.umask(0o077)
  const dataDirectory = process.env.HISTORIAN_DATA_DIRECTORY ?? join(homedir(), '.local', 'share', 'historian')

  // Only typed, bounded fields cross this process boundary. Report an error code
  // instead of printing parser input, paths, or draft evidence on failure.
  try {
    const host = args[0] === 'hook' ? fallbackHosts.parse(args[1]) : 'mod'
    if (!captureEnabled(host)) process.exit(0)
    const input = await readEnvelope(524_288)
    const event = host === 'mod' ? undefined : fallbackEvidence(host, input)
    const hook = host === 'codex' ? usageHook.safeParse(input).data : undefined
    const usage = hook?.hook_event_name === 'Stop' ? codexUsage(hook.transcript_path, hook.cwd, hook.session_id, hook.turn_id) :
      hook?.hook_event_name === 'SubagentStop' ? codexUsage(hook.agent_transcript_path, hook.cwd, hook.agent_id, hook.turn_id, hook.session_id) : []
    const batch = host === 'mod' ? captureEnvelope.parse(input) : { events: event ? [event, ...usage] : usage, gaps: [], losses: [] }
    const projects = new Map<string, CaptureGroup>()
    function group(root: string) {
      const project = projects.get(root)
      if (project) return project
      const created: CaptureGroup = { events: [], dropped: 0, losses: [] }
      projects.set(root, created)
      return created
    }
    let unattributed = false
    for (const value of batch.events) {
      const parsed = incomingEvidence.safeParse(value)
      if (parsed.success) group(parsed.data.projectRoot).events.push(parsed.data)
      else {
        const loss = captureLoss.safeParse({ ...(typeof value === 'object' ? value : {}), reason: 'invalid_event' })
        if (loss.success) group(loss.data.projectRoot).losses.push(loss.data)
        else unattributed = true
      }
    }
    for (const gap of batch.gaps ?? []) group(gap.projectRoot).dropped += gap.dropped
    for (const loss of batch.losses ?? []) group(loss.projectRoot).losses.push(loss)
    if (unattributed && !projects.size) throw new Error('historian_capture_invalid_event')
    if (unattributed) console.error('historian_capture_event_unattributed')
    // Preservation is independent of the event write: a turn with nothing to record still has a transcript.
    if (host !== 'mod') {
      try {
        await preserveFromHook(host, input, dataDirectory)
      } catch {
        console.error('historian_preserve_failed')
        process.exitCode = 1
      }
    }
    if (!projects.size) return
    const { openArchiveDatabase, writeCapture } = await import('./archive-storage.ts')
    for (const [projectRoot, { events, dropped, losses }] of projects) {
      const identity = resolveProject(projectRoot, dataDirectory)
      using database = openArchiveDatabase(dataDirectory, identity.archiveId)
      writeCapture(database, identity, events, dropped, Date.now(), losses)
    }
  } catch {
    console.error('historian_capture_write_failed')
    process.exitCode = 1
  }
}

if (import.meta.main) await runCapture(process.argv.slice(2))
