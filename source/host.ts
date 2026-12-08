import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { bindingInput, openArchive } from './archive.ts'
import { historyFilters, noteMetadata, recordReference } from './history-lookup.ts'
import { readEnvelope } from './read-envelope.ts'
import { processAction } from './process-review.ts'
import { ArchiveError, resolveProject } from './project-identity.ts'
import { captureEnabled } from './fallback-capture.ts'
import { captureSettingsAction } from './capture-record.ts'
import { hookConfiguration } from './hook-configuration.ts'

process.umask(0o077)
const dataDirectory = process.env.HISTORIAN_DATA_DIRECTORY ?? join(homedir(), '.local', 'share', 'historian')

if (process.argv[2] === 'runtime') {
  console.log(JSON.stringify({ platform: process.platform, architecture: process.arch }))
} else if (process.argv[2] === 'capture') {
  const { runCapture } = await import('./capture-writer.ts')
  await runCapture(process.argv.slice(3))
} else if (process.argv[2] === 'preserve') {
  // The host supplies the transcript location. Report a code, never a path or content, on failure.
  if (!captureEnabled('mod')) process.exit(0)
  try {
    const { preserveRequest, preserveSession } = await import('./preserve.ts')
    const { openArchiveDatabase } = await import('./archive-storage.ts')
    const input = preserveRequest.extend({
      projectRoot: z.string().min(1).max(4096), catchUp: z.boolean().optional(),
      budgetBytes: z.number().int().positive().optional(),
    }).parse(await readEnvelope(65_536))
    const identity = resolveProject(input.projectRoot, dataDirectory)
    using database = openArchiveDatabase(dataDirectory, identity.archiveId)
    const preserved = preserveSession(database, dataDirectory, identity.archiveId, input, {
      catchUp: input.catchUp, budgetBytes: input.budgetBytes,
    })
    const { indexSessions } = await import('./event-index.ts')
    console.log(JSON.stringify({ ...preserved, indexed: preserved.paused ? undefined : indexSessions(database, dataDirectory, identity.archiveId) }))
  } catch {
    console.error('historian_preserve_failed')
    process.exitCode = 1
  }
} else if (process.argv[2] === 'bind') {
  if (!captureEnabled('mod')) process.exit(1)
  const context = bindingInput.parse(await readEnvelope(16_384))
  const archive = openArchive(dataDirectory, resolveProject(context.projectRoot, dataDirectory))
  try {
    console.log(archive.bind(context))
  } finally {
    archive.close()
  }
} else if (process.argv[2] === 'pane') {
  try {
    const input = z.object({
      projectRoot: z.string().min(1), filters: historyFilters, decisionsOnly: z.boolean(),
      recordId: recordReference.optional(), archiveId: z.string().optional(), process: processAction.optional(),
      settings: captureSettingsAction.optional(),
    }).parse(await readEnvelope(32_768))
    const identity = resolveProject(input.projectRoot, dataDirectory)
    const changesSettings = input.settings && input.settings.action !== 'read'
    if (input.archiveId && input.archiveId !== identity.archiveId ||
        ((changesSettings || input.process?.action === 'experiment' || input.process?.action === 'outcome') && !input.archiveId) ||
        (input.settings && (input.recordId || input.process))) {
      throw new ArchiveError('historian_context_unavailable')
    }
    const archive = openArchive(dataDirectory, identity)
    try {
      const result = archive.pane({ ...input.filters, limit: Math.min(input.filters.limit, 5) },
        input.decisionsOnly, input.recordId, input.process, input.settings)
      console.log(JSON.stringify(result))
    } finally {
      archive.close()
    }
  } catch {
    console.error('historian_pane_read_failed')
    process.exitCode = 1
  }
} else if (process.argv[2] === 'serve') {
  const { serveHistorian } = await import('./mcp.ts')
  const profile = z.enum(['owner', 'codex', 'claude']).parse(process.argv[3] ?? 'claude')
  await serveHistorian(dataDirectory, profile)
} else if (process.argv[2] === 'manage') {
  const [command, confirmation] = process.argv.slice(3)
  if (command === 'hooks') {
    console.log(JSON.stringify(hookConfiguration(confirmation), null, 2))
    process.exit(0)
  }
  if (command !== 'status' && command !== 'history' && command !== 'decisions' && command !== 'pause' && command !== 'resume' && command !== 'purge' && command !== 'configure' && command !== 'correct' && command !== 'backfill' && command !== 'index' && command !== 'sessions') {
    throw new Error('Expected hooks, status, sessions, history [all], decisions, pause, resume, configure <json>, correct <record-id>, backfill <transcript-directory>... [codex], index [rebuild], or purge <archive-id>')
  }
  const archive = openArchive(dataDirectory, resolveProject(process.cwd(), dataDirectory))
  try {
    if (command === 'pause' || command === 'resume') archive.setPaused(command === 'pause')
    if (command === 'purge') archive.purge(confirmation)
    if (command === 'configure') archive.configure(JSON.parse(confirmation ?? '{}'))
    if (command === 'index') {
      console.log(JSON.stringify(archive.index(confirmation === 'rebuild'), null, 2))
    } else if (command === 'backfill') {
      // `backfill <directory>... [codex]`: Codex keeps its sessions in two folders, and an agent's file can sit in the other one.
      const named = process.argv.slice(4)
      console.log(JSON.stringify(archive.backfill(named.filter(name => name !== 'codex'), named.includes('codex') ? 'codex' : 'claude'), null, 2))
    } else if (command === 'correct') {
      const target = recordReference.safeParse(confirmation)
      const correction = z.object({ text: z.string().trim().min(1).max(2048), rationale: noteMetadata.shape.rationale, evidenceIds: noteMetadata.shape.evidenceIds })
      const entry = correction.safeParse(await readEnvelope(16_384).catch(() => undefined))
      if (!target.success || !entry.success) throw new ArchiveError('historian_invalid_correction')
      const { text, ...metadata } = entry.data
      const binding = archive.bind({ projectRoot: process.cwd(), sessionId: 'local-owner', toolUseId: randomUUID(), operation: 'record_note' })
      console.log(JSON.stringify(archive.record('record_note', binding, text, { actor: 'user', metadata: { ...metadata, kind: 'correction', amends: target.data } })))
    } else {
      const output = command === 'history' ? confirmation === 'all' ? archive.historyAcross() : archive.history()
        : command === 'decisions' ? archive.decisions() : command === 'sessions' ? archive.sessions()
          : { ...archive.status(), ...archive.reconciliation() }
      console.log(JSON.stringify(output, null, 2))
    }
  } finally {
    archive.close()
  }
} else {
  throw new Error('Expected bind, capture, pane, preserve, serve, or manage')
}

