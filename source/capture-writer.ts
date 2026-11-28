import { homedir } from 'node:os'
import { join } from 'node:path'
import { captureBatch, type IncomingEvidence } from './capture-record.ts'
import { resolveProject } from './project-identity.ts'
import { readEnvelope } from './read-envelope.ts'
import { captureEnabled, fallbackEvidence, fallbackHosts } from './fallback-capture.ts'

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
    const batch = host === 'mod' ? captureBatch.parse(input) : { events: event ? [event] : [], gaps: [] }
    const projects = new Map<string, { events: IncomingEvidence[]; dropped: number }>()
    for (const event of batch.events) {
      const project = projects.get(event.projectRoot) ?? { events: [], dropped: 0 }
      project.events.push(event)
      projects.set(event.projectRoot, project)
    }
    for (const gap of batch.gaps ?? []) {
      const project = projects.get(gap.projectRoot) ?? { events: [], dropped: 0 }
      project.dropped += gap.dropped
      projects.set(gap.projectRoot, project)
    }
    if (!projects.size) return
    const { openArchiveDatabase, writeCapture } = await import('./archive-storage.ts')
    for (const [projectRoot, { events, dropped }] of projects) {
      const identity = resolveProject(projectRoot, dataDirectory)
      using database = openArchiveDatabase(dataDirectory, identity.archiveId)
      writeCapture(database, identity, events, dropped)
    }
  } catch {
    console.error('historian_capture_write_failed')
    process.exitCode = 1
  }
}

if (import.meta.main) await runCapture(process.argv.slice(2))
