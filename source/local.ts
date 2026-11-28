import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { openArchive, operation } from './archive.ts'
import { fallbackEvents } from './fallback-capture.ts'
import { noteMetadata } from './history-lookup.ts'
import { experimentHistoryInput, processAction, processReviewInput } from './process-review.ts'
import { resolveProject } from './project-identity.ts'
import { readEnvelope } from './read-envelope.ts'

const shellArgument = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'"

/** Runs owner-invoked commands against the current checkout without a host binding. */
export async function localCommand(dataDirectory: string, args: string[]) {
  const [command, argument] = args
  if (command === 'hooks') {
    if (argument !== 'claude' && argument !== 'codex') throw new Error('Expected local hooks claude or codex')
    const host = argument === 'claude' ? 'classic' : argument
    const entry = process.versions.bun ? [] : [process.argv[1]]
    const handler = { type: 'command', command: [process.execPath, ...entry, 'capture', 'hook', host].map(shellArgument).join(' ') }
    const events = host === 'classic' ? [...fallbackEvents, 'PostToolUseFailure'] : fallbackEvents
    const matcher = host === 'classic' ? '^(Bash|Edit|Write|NotebookEdit)$' : '^(Bash|apply_patch)$'
    return { hooks: Object.fromEntries(events.map(event => [event, [{
      ...(event.startsWith('PostToolUse') ? { matcher } : {}), hooks: [handler],
    }]])) }
  }
  const input = argument === undefined ? {} : JSON.parse(argument)
  const identity = resolveProject(process.cwd(), dataDirectory)
  const archive = openArchive(dataDirectory, identity)
  function binding(tool: z.infer<typeof operation>) {
    return archive.bind({ projectRoot: identity.projectRoot, sessionId: 'local-owner', toolUseId: randomUUID(), operation: tool })
  }
  try {
    switch (command) {
      case 'status':
        return { ...archive.status(), claudeCaptureProfile: process.env.HISTORIAN_CAPTURE_MODE ?? 'mod', captureSessions: archive.captureSessions() }
      case 'open':
      case 'export': {
        const publication = archive.artifact(binding('generate_artifact'), input)
        if (command !== 'open' || !('path' in publication)) return publication
        const index = join(publication.path, 'index.html')
        const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
        const opened = await promisify(execFile)(opener, [index]).then(() => true, () => false)
        return { ...publication, index, opened }
      }
      case 'search':
        return archive.read('search_history', binding('search_history'), input)
      case 'evidence':
        return archive.read('get_history', binding('get_history'), input)
      case 'experiments':
        return archive.read('list_process_experiments', binding('list_process_experiments'), experimentHistoryInput.parse(input))
      case 'process':
        return archive.pane({ limit: 5, offset: 0 }, false, undefined, processAction.parse(input))
      case 'save-review':
        return archive.recordProcessReview(binding('record_process_review'), processReviewInput.parse(await readEnvelope(65_536)))
      case 'note': {
        const { text, ...metadata } = noteMetadata.extend({ text: z.string().trim().min(1).max(2048) })
          .parse(await readEnvelope(16_384))
        return archive.record('record_note', binding('record_note'), text, { metadata, actor: 'user', captureMode: 'manual' })
      }
      case 'image': {
        const { path, caption, ...metadata } = z.strictObject({
          path: z.string().min(1).max(1024), caption: z.string().max(512).optional(),
          ...noteMetadata.pick({ anchor: true, sourceKind: true, retryKey: true }).shape,
        }).parse(input)
        return archive.record('save_image', binding('save_image'), path, { caption, metadata, actor: 'user', captureMode: 'manual' })
      }
      default:
        throw new Error('Expected local status, hooks, open, export, search, evidence, note, image, process, experiments, or save-review')
    }
  } finally {
    archive.close()
  }
}
