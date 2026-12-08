import { artifactInput, artifactSnapshot, portableText } from './artifact-snapshot.ts'
import { readArtifact, replayArtifact, writeArtifact, writeRecordArtifact } from './artifact-renderer.ts'
import { buildRecord, recordKinds, type RecordNote } from './record-artifact.ts'
import { assertRecord, getHistory, historyFilters, historySelection, noteMetadata, readHistory, searchHistory, type HistoryFilters, type NoteMetadata } from './history-lookup.ts'
import { acceptDecisions, citeEvidence } from './synthesis.ts'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { existsSync, realpathSync } from 'node:fs'
import { usageInput, usageReport } from './usage-report.ts'
import { z } from 'zod'
import { ArchiveError, type ProjectIdentity } from './project-identity.ts'
import { projectImage } from './project-image.ts'
import { capturedReceiptSchema, captureSettings, projectExcerpt, type CaptureSettingsAction, type IncomingEvidence } from './capture-record.ts'
import { archiveFilename, openArchiveDatabase, readCaptureSettings, writeCapture } from './archive-storage.ts'
import { backfillSessions, initializePreservation, preservationStatus, purgePreservation } from './preserve.ts'
import { coverageSummary, projectDirectories, relatedArchives, relatedRecords, sessionCoverage } from './coverage.ts'
import { eventIndexStatus, getEvent, indexSessions, initializeEventIndex, resolveRepositories, searchEvents } from './event-index.ts'
import { cleanReview, experimentHistoryInput, initializeProcessReviews, listProcessExperiments, processLedger, type ProcessAction, type ProcessReviewInput } from './process-review.ts'

export const operation = z.enum(['record_note', 'save_image', 'search_history', 'get_history', 'generate_artifact', 'record_process_review', 'list_process_experiments', 'get_usage', 'search_events', 'get_event', 'record_decisions'])
type Operation = z.infer<typeof operation>

export const bindingInput = z.object({
  projectRoot: z.string().min(1),
  sessionId: z.string().min(1).max(128),
  toolUseId: z.string().min(1).max(128),
  agentId: z.string().max(128).optional(),
  turnId: z.string().max(128).optional(),
  recordingRequest: z.string().min(1).max(256).optional(),
  operation,
})
type BindingInput = z.infer<typeof bindingInput>

const attribution = z.object({
  archiveId: z.string(),
  projectRoot: z.string(),
  worktreeRoot: z.string(),
  branch: z.string().nullable(),
  commit: z.string().nullable(),
  sessionId: z.string(),
  toolUseId: z.string(),
  agentId: z.string().nullable(),
  turnId: z.string().nullable(),
  recordingRequest: z.string().min(1).max(256).optional(),
  operation,
})
const receiptSchema = attribution.extend({
  id: z.string(),
  recordedAt: z.number(),
  captureMode: z.literal('manual').optional(),
  actor: z.enum(['user', 'model', 'agent']).optional(),
  noteMetadata: noteMetadata.omit({ retryKey: true }).optional(),
  image: z.object({
    sha256: z.string(), originalSha256: z.string().optional(), mimeType: z.enum(['image/png', 'image/jpeg']), width: z.number(),
    height: z.number(), byteCount: z.number(), caption: z.string().optional(),
  }).optional(),
})

type Receipt = z.infer<typeof receiptSchema>
type Binding = { context: string; expires_at: number; project_root: string; operation: Operation }
type Observation = { result: string; note: string | null }
const tokenLifetime = 5 * 60_000

/** Opens one project's archive for explicit writes, history queries and local management. */
export function openArchive(dataDirectory: string, identity: ProjectIdentity) {
  const database = openArchiveDatabase(dataDirectory, identity.archiveId)
  try {
    initializeProcessReviews(database)
    initializePreservation(database)
    initializeEventIndex(database)
  } catch (error) {
    database.close()
    throw error
  }

  const paused = database.query<{ paused: number }, []>('SELECT paused FROM archive_state WHERE id = 1')
  function requireActive() {
    if (paused.get()?.paused) throw new ArchiveError('historian_archive_paused')
  }
  const findBinding = database.query<Binding, [string, string, Operation, number]>(
    'SELECT * FROM bindings WHERE token = ? AND project_root = ? AND operation = ? AND expires_at > ?',
  )

  const settings = () => readCaptureSettings(database)

  const isEvent = database.query<{ id: string }, [string]>('SELECT id FROM events WHERE id = ?')
  /** Gives a cited event a record of its own, and leaves a record ID as it is. */
  function citable(id: string) {
    return isEvent.get(id) ? citeEvidence(database, identity, id, [], settings(), Date.now()).items[0].id : id
  }

  const findObservation = database.query<{ request_hash: string; result: string }, [string, string]>(
    'SELECT request_hash, result FROM observations WHERE session_id = ? AND tool_use_id = ?',
  )

  return {
    close: () => database.close(),
    bind(context: BindingInput, now = Date.now()) {
      const token = randomUUID()
      database.transaction(() => {
        if (context.operation === 'record_note' || context.operation === 'save_image' || context.operation === 'record_process_review' || context.operation === 'record_decisions') requireActive()
        database.run('DELETE FROM bindings WHERE expires_at <= ?', [now])
        const verified = attribution.parse({
          ...context, ...identity, agentId: context.agentId ?? null, turnId: context.turnId ?? null,
        })
        database.run('INSERT INTO bindings VALUES (?, ?, ?, ?, ?)', [
          token, identity.projectRoot, context.operation, now + tokenLifetime, JSON.stringify(verified),
        ])
      })
      return token
    },
    record(tool: Operation, token: string | undefined, content: string, options: { now?: number; caption?: string; metadata?: NoteMetadata; mimeType?: 'image/png' | 'image/jpeg'; actor?: 'user'; captureMode?: 'manual' } = {}): Receipt {
      const now = options.now ?? Date.now()
      const parameters = [token ?? '', identity.projectRoot, tool, now] as const
      requireActive()
      const preview = findBinding.get(...parameters)
      if (!preview) throw new ArchiveError('historian_context_unavailable')
      const source = attribution.parse(JSON.parse(preview.context))
      const metadata = noteMetadata.parse(options.metadata ?? {})
      const { retryKey, ...details } = metadata
      const findRetry = database.query<{ request_hash: string; result: string }, [string, string]>(
        'SELECT keys.request_hash, observations.result FROM operation_receipts AS keys JOIN observations ON observations.id = keys.observation_id WHERE keys.operation = ? AND keys.retry_key = ?',
      )
      const previousObservation = findObservation.get(source.sessionId, source.toolUseId) ??
        (retryKey ? findRetry.get(tool, retryKey) : null)
      const image = tool === 'save_image' && !previousObservation ? projectImage(identity.projectRoot, content, options.mimeType) : undefined
      const requestHash = createHash('sha256')
        .update(JSON.stringify([identity.projectRoot, tool, content, options.caption, details, options.mimeType,
          ...(options.actor ? [options.actor] : []), ...(options.captureMode ? [options.captureMode] : [])]))
        .digest('hex')
      return database.transaction(() => {
        requireActive()
        const binding = findBinding.get(...parameters)
        if (!binding) throw new ArchiveError('historian_context_unavailable')
        const context = attribution.parse(JSON.parse(binding.context))
        const previous = findObservation.get(context.sessionId, context.toolUseId) ??
          (retryKey ? findRetry.get(tool, retryKey) : null)
        if (previous && previous.request_hash !== requestHash) throw new ArchiveError('historian_source_conflict')
        database.run('DELETE FROM bindings WHERE token = ?', [token ?? ''])
        if (previous) return receiptSchema.parse(JSON.parse(previous.result))

        if ((details.kind === 'correction') !== Boolean(details.amends)) throw new ArchiveError('historian_invalid_correction')
        // A cited event gets its record here, inside the write, so a note that is refused leaves no record behind.
        // The request hash above is of the IDs as submitted, which a retry repeats.
        if (details.evidenceIds) details.evidenceIds = details.evidenceIds.map(citable)
        for (const id of [...details.evidenceIds ?? [], ...[details.amends, details.anchor].filter(id => id !== undefined)]) {
          assertRecord(database, id)
        }
        if (tool === 'save_image' && !image) throw new ArchiveError('historian_context_unavailable')
        const { excludedPaths } = settings()
        const receipt: Receipt = {
          ...context, id: randomUUID(), recordedAt: now, actor: options.actor ?? (context.agentId ? 'agent' : 'model'),
          ...(options.captureMode ? { captureMode: options.captureMode } : {}),
          ...(Object.keys(details).length ? { noteMetadata: { ...details, rationale: details.rationale ? projectExcerpt(details.rationale, excludedPaths) : undefined } } : {}),
          ...(image ? { image: { ...image.metadata, caption: options.caption ? projectExcerpt(options.caption, excludedPaths, 512) : undefined } } : {}),
        }
        if (image) database.run('INSERT OR IGNORE INTO images VALUES (?, ?)', [image.metadata.sha256, image.bytes])
        database.run('INSERT INTO observations VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
          receipt.id, context.sessionId, context.toolUseId, requestHash, now, JSON.stringify(receipt),
          image ? null : projectExcerpt(content, excludedPaths), image?.metadata.sha256 ?? null,
        ])
        if (retryKey) database.run('INSERT INTO operation_receipts VALUES (?, ?, ?, ?)', [tool, retryKey, requestHash, receipt.id])
        return receipt
      })
    },
    capture: (events: IncomingEvidence[], dropped = 0, now = Date.now()) => writeCapture(database, identity, events, dropped, now),
    read(tool: 'search_history' | 'get_history' | 'list_process_experiments' | 'get_usage' | 'search_events' | 'get_event', token: string | undefined, input: unknown) {
      return database.transaction(() => {
        const binding = findBinding.get(token ?? '', identity.projectRoot, tool, Date.now())
        if (!binding) throw new ArchiveError('historian_context_unavailable')
        database.run('DELETE FROM bindings WHERE token = ?', [token ?? ''])
        if (tool === 'search_events') return searchEvents(database, input, settings().excludedPaths)
        if (tool === 'get_event') {
          const event = getEvent(database, input, settings().excludedPaths)
          if (!event) throw new ArchiveError('historian_reference_unavailable')
          return event
        }
        if (tool === 'get_usage') return usageReport(database, identity.archiveId, usageInput.parse(input))
        if (tool === 'search_history') return searchHistory(database, historyFilters.parse(input))
        if (tool === 'list_process_experiments') return listProcessExperiments(database, experimentHistoryInput.parse(input))
        const selection = historySelection.parse(input)
        const history = readHistory(database, selection.id, selection.evidenceDepth, selection.scope)
        if (!selection.includeImage || history.kind !== 'image' || 'members' in history) return history
        const media = receiptSchema.parse(history.detail).image
        if (!media) throw new ArchiveError('historian_attachment_unavailable')
        const blob = database.query<{ bytes: Uint8Array }, [string]>('SELECT bytes FROM images WHERE sha256 = ?').get(media.sha256)
        if (!blob || createHash('sha256').update(blob.bytes).digest('hex') !== media.sha256) {
          throw new ArchiveError('historian_attachment_unavailable')
        }
        return { ...history, imageContent: { type: 'image' as const, mimeType: media.mimeType, data: Buffer.from(blob.bytes).toString('base64') } }
      })
    },
    recordProcessReview(token: string | undefined, input: ProcessReviewInput) {
      return database.transaction(() => {
        requireActive()
        const binding = findBinding.get(token ?? '', identity.projectRoot, 'record_process_review', Date.now())
        if (!binding) throw new ArchiveError('historian_context_unavailable')
        const { sessionId, toolUseId } = attribution.parse(JSON.parse(binding.context))
        const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex')
        const previous = database.query<{ id: string; request_hash: string }, [string, string]>(
          'SELECT id, request_hash FROM process_reviews WHERE session_id = ? AND tool_use_id = ?',
        ).get(sessionId, toolUseId)
        if (previous && previous.request_hash !== hash) throw new ArchiveError('historian_source_conflict')
        database.run('DELETE FROM bindings WHERE token = ?', [token ?? ''])
        if (previous) return { id: previous.id }
        const cited = { ...input, findings: input.findings.map(finding => ({ ...finding, evidenceIds: finding.evidenceIds.map(citable) })) }
        const review = cleanReview(database, cited, settings().excludedPaths)
        const id = randomUUID()
        database.run('INSERT INTO process_reviews VALUES (?, ?, ?, ?, ?, ?)', [id, sessionId, toolUseId, Date.now(), JSON.stringify(review), hash])
        return { id }
      })
    },
    pane(filters: HistoryFilters, decisionsOnly: boolean, recordId?: string, process?: ProcessAction, policyAction?: CaptureSettingsAction) {
      if (process?.action === 'experiment' || process?.action === 'outcome') {
        return database.transaction(() => {
          requireActive()
          return processLedger(database, process, settings().excludedPaths)
        })
      }
      if (policyAction?.action === 'configure') this.configure(policyAction.policy)
      if (policyAction?.action === 'pause') this.setPaused(policyAction.paused)
      return database.transaction(() => {
        const { archiveId, paused, lost, lastWrite, observations, capture } = this.status()
        const coverage = { paused, lost: lost ?? 0, lastWrite: lastWrite ?? null, observations: observations ?? 0 }
        if (policyAction) return { archiveId, coverage, policy: capture }
        if (process) return { archiveId, coverage, ...processLedger(database, process, settings().excludedPaths) }
        if (recordId) {
          const { id, text, effectiveText, provenance, evidence, revisions, relationships, attachments, scopeOmitted } =
            getHistory(database, recordId, 7, filters)
          const references = new Map<string, string>()
          for (const source of evidence) if (source.text !== undefined) references.set(source.id, portableText(source.text).slice(0, 160))
          for (const revision of revisions.slice(-5)) references.set(revision.receipt.id, 'Correction · ' + portableText(revision.text).slice(0, 130))
          for (const relationship of relationships.slice(0, 5)) {
            references.set(relationship.from === id ? relationship.to : relationship.from, 'Related decision · ' + relationship.type)
          }
          for (const attachment of attachments.slice(0, 5)) references.set(attachment.id, 'Attachment · ' + portableText(attachment.image?.caption ?? 'Archived image').slice(0, 130))
          return { archiveId, coverage, record: {
            id, text: portableText(text), effectiveText: portableText(effectiveText), provenance, scopeOmitted,
            references: [...references].map(([id, label]) => ({ id, label })),
          } }
        }
        const { data, nextOffset } = artifactSnapshot(database, artifactInput.parse(filters), {
          offset: filters.offset, decisionsOnly,
        })
        const episodes = new Map(data.episodes.flatMap(episode => episode.members.map(id => [id, episode.id] as const)))
        const sources = new Map(data.evidence.map(source => [source.id, source.provenance]))
        return { archiveId, coverage, nextOffset, entries: data.entries.map(entry => ({
          id: entry.id, kind: entry.kind, text: entry.text.slice(0, 200), at: entry.at,
          topic: entry.topic, status: entry.status, reason: entry.reason?.slice(0, 160),
          session: entry.session, worktree: entry.worktree, agent: sources.get(entry.id)?.agent,
          episode: episodes.get(entry.id), revised: entry.revisions.length > 0,
        })) }
      }, 'DEFERRED')
    },
    artifact(token: string | undefined, input: unknown) {
      const selection = artifactInput.parse(input)
      database.transaction(() => {
        if (!findBinding.get(token ?? '', identity.projectRoot, 'generate_artifact', Date.now())) {
          throw new ArchiveError('historian_context_unavailable')
        }
        database.run('DELETE FROM bindings WHERE token = ?', [token ?? ''])
      })
      // A note may sit in a checkout no session ran in, so each one's repository is named before notes are narrowed by it.
      if (selection.repository && recordKinds.some(kind => kind === selection.kind)) resolveRepositories(database)
      // Reading a long history takes time. A read transaction gives one consistent view without holding the write
      // lock, so sessions that are recording are never kept waiting by an export.
      const snapshot = database.transaction(() => {
        if (selection.snapshot) return null
        const kind = recordKinds.find(candidate => candidate === selection.kind)
        if (!kind) return artifactSnapshot(database, selection)
        // Notes people recorded are milestones too. They live beside the event index, so read every one in the range.
        const notes: RecordNote[] = []
        // A note belongs to the repository and branch it was recorded in, so a selection by either narrows notes as it narrows events.
        const recordedIn = database.query<{ worktree: string | null; branch: string | null; repository: string | null }, [string]>(`
          SELECT json_extract(result, '$.worktreeRoot') AS worktree, json_extract(result, '$.branch') AS branch,
            (SELECT repository FROM event_directories WHERE directory = json_extract(result, '$.worktreeRoot')) AS repository
          FROM observations WHERE id = ?`)
        const inPlace = (id: string) => {
          if (!selection.repository && !selection.branch) return true
          const place = recordedIn.get(id)
          if (selection.branch && place?.branch !== selection.branch) return false
          return !selection.repository || place?.repository === selection.repository || place?.worktree === selection.repository
        }
        for (let offset: number | null = 0; offset !== null;) {
          const found = searchHistory(database, historyFilters.parse({ from: selection.from, to: selection.to, session: selection.session, limit: 100, offset }))
          for (const match of found.matches) if (match.kind === 'note' && inPlace(match.id)) notes.push({ id: match.id, at: match.recorded_at, session: match.session_id, text: match.excerpt })
          offset = found.nextOffset
        }
        return buildRecord(database, kind, selection, settings().excludedPaths, notes)
      }, 'DEFERRED')
      const archiveDirectory = () => realpathSync(dirname(archiveFilename(dataDirectory, identity.archiveId)))
      if (snapshot && 'cited' in snapshot) {
        if (selection.preview) return { count: snapshot.counts.events, counts: snapshot.counts, range: snapshot.range, repositories: snapshot.repositories, images: 0, omissions: [] }
        return { ...writeRecordArtifact(archiveDirectory(), identity.archiveId, snapshot), counts: snapshot.counts }
      }
      if (!snapshot && selection.snapshot) {
        const directory = realpathSync(dirname(archiveFilename(dataDirectory, identity.archiveId)))
        const previous = join(identity.projectRoot, 'historian-exports')
        if (!existsSync(join(directory, 'exports', selection.snapshot)) && existsSync(join(previous, selection.snapshot))) {
          return readArtifact(previous, identity.archiveId, selection.snapshot)
        }
        return replayArtifact(directory, identity.archiveId, selection.snapshot)
      }
      if (!snapshot) throw new ArchiveError('historian_snapshot_unavailable')
      if (selection.preview) return {
        count: snapshot.data.entries.length,
        records: snapshot.data.entries.map(entry => ({ id: entry.id, topic: entry.topic, excerpt: entry.text.slice(0, 160) })),
        images: snapshot.files.length, omissions: snapshot.data.omissions,
      }
      return writeArtifact(realpathSync(dirname(archiveFilename(dataDirectory, identity.archiveId))), identity.archiveId, snapshot)
    },
    history() {
      return database.query<Observation, []>(
        'SELECT result, note FROM observations ORDER BY recorded_at, rowid',
      ).all().map(row => ({
        receipt: z.union([receiptSchema, capturedReceiptSchema]).parse(JSON.parse(row.result)), note: row.note,
      }))
    },
    /** Where each session's record stands: transcript copied, read into the index, or captured by hooks alone. */
    sessions() {
      return sessionCoverage(database)
    },
    /** What `status()` leaves out because it reads more: session coverage and the other archives for these project paths. */
    reconciliation() {
      return { coverage: coverageSummary(database), otherArchives: relatedArchives(database, dataDirectory, identity) }
    },
    /** This archive's history with the records only a related archive holds, oldest first. */
    historyAcross() {
      const parse = (result: string) => z.union([receiptSchema, capturedReceiptSchema]).safeParse(JSON.parse(result))
      const related = relatedRecords(database, dataDirectory, identity)
      const own = database.query<Observation & { recordedAt: number }, []>(
        'SELECT result, note, recorded_at AS recordedAt FROM observations ORDER BY recorded_at, rowid',
      ).all().map(row => ({ archiveId: identity.archiveId, ...row }))
      const history = [...own, ...related.records].sort((left, right) => left.recordedAt - right.recordedAt).map(row => {
        const receipt = parse(row.result)
        // An older archive can hold a record this version no longer reads. It is passed through as stored.
        return { archiveId: row.archiveId, receipt: receipt.success ? receipt.data : JSON.parse(row.result) as unknown, note: row.note }
      })
      return { archives: [{ archiveId: identity.archiveId, observations: own.length }, ...related.archives], history }
    },
    /** Records the decisions a reader's session found, each quoting its evidence. */
    decide(token: string | undefined, input: unknown, now = Date.now()) {
      return database.transaction(() => {
        requireActive()
        if (!findBinding.get(token ?? '', identity.projectRoot, 'record_decisions', now)) throw new ArchiveError('historian_context_unavailable')
        database.run('DELETE FROM bindings WHERE token = ?', [token ?? ''])
        return acceptDecisions(database, identity, input, settings(), now)
      })
    },
    decisions() {
      return database.query<{ result: string; observation_id: string; model: string; recipe: string; usage: string | null; source: string | null }, []>(
        `SELECT result, synthesis_result.observation_id, model, recipe, usage,
          CASE WHEN synthesis_result_source.observation_id IS NOT NULL THEN json_object(
            'ids', json(evidence_ids), 'firstObservedAt', first_observed_at, 'lastObservedAt', last_observed_at
          ) END AS source FROM synthesis_result
          LEFT JOIN synthesis_usage ON synthesis_usage.observation_id = synthesis_result.observation_id
          LEFT JOIN synthesis_result_source ON synthesis_result_source.observation_id = synthesis_result.observation_id
          ORDER BY recorded_at, synthesis_result.rowid`,
      ).all().map(row => ({
        ...row, result: JSON.parse(row.result), usage: row.usage ? JSON.parse(row.usage) : null,
        source: row.source ? JSON.parse(row.source) : null,
      }))
    },
    captureSessions() {
      return database.query<{ session: string; mode: string; kinds: string }, []>(`
          SELECT session_id AS session, coalesce(json_extract(result, '$.captureMode'), 'mod') AS mode,
            group_concat(DISTINCT json_extract(result, '$.kind')) AS kinds
          FROM observations WHERE json_extract(result, '$.source') = 'capture'
          GROUP BY session_id, mode ORDER BY max(recorded_at) DESC LIMIT 20
        `).all().map(row => ({ ...row, kinds: row.kinds.split(',').sort() }))
    },
    status() {
      return {
        ...identity,
        paused: Boolean(paused.get()?.paused),
        capture: settings(),
        preserved: preservationStatus(database),
        indexed: eventIndexStatus(database),
        ...database.query<{ lost: number; lastFailureAt: number | null }, []>(
          'SELECT lost, last_failure_at AS lastFailureAt FROM capture_health WHERE id = 1',
        ).get(),
        captureLosses: database.query<{ session: string; kind: string; sourceId: string; agentId: string; reason: string; at: number }, []>(
          `SELECT session_id AS session, kind, source_id AS sourceId, agent_id AS agentId, reason, recorded_at AS at
          FROM capture_losses ORDER BY recorded_at DESC, rowid DESC LIMIT 30`,
        ).all(),
        ...database.query<{ lastWrite: number | null; observations: number; decisions: number }, []>(
          `SELECT max(recorded_at) AS lastWrite, count(*) AS observations,
            (SELECT count(*) FROM synthesis_result, json_each(result, '$.claims')) AS decisions FROM observations`,
        ).get(),
      }
    },
    configure(input: unknown) {
      const policy = captureSettings.safeParse(input)
      if (!policy.success) throw new ArchiveError('historian_invalid_capture_settings')
      database.transaction(() => {
        const updated = captureSettings.parse({ ...settings(), ...policy.data })
        database.run('UPDATE capture_settings SET value = ? WHERE id = 1', [JSON.stringify(updated)])
      })
    },
    setPaused(value: boolean) {
      database.transaction(() => {
        database.run('UPDATE archive_state SET paused = ? WHERE id = 1', [value ? 1 : 0])
        if (value) {
          database.run('DELETE FROM bindings')
        }
      })
    },
    /** Preserves the sessions in a host transcript folder the owner names. */
    backfill(directory: string | string[] | undefined, host: 'claude' | 'codex' = 'claude') {
      const named = [directory ?? []].flat()
      if (!named.length) throw new ArchiveError('historian_transcript_directory_required')
      // One of several folders may not exist yet, such as the folder Codex makes when it first archives a session.
      const directories = named.filter(folder => existsSync(folder))
      if (!directories.length) throw new ArchiveError('historian_transcript_directory_missing')
      const preserved = backfillSessions(database, dataDirectory, identity.archiveId, directories.map(folder => realpathSync(folder)), host, projectDirectories(database, identity))
      return { ...preserved, indexed: indexSessions(database, dataDirectory, identity.archiveId) }
    },
    /** Reads preserved transcripts into the event index, from the start when asked to rebuild. */
    index(rebuild: boolean) {
      return indexSessions(database, dataDirectory, identity.archiveId, { rebuild })
    },
    purge(confirmation: string | undefined) {
      if (confirmation !== identity.archiveId) throw new ArchiveError('historian_purge_confirmation_required')
      database.transaction(() => {
        database.run('UPDATE archive_state SET paused = 1 WHERE id = 1')
        database.run('DELETE FROM bindings')
        database.run('DELETE FROM process_reviews')
        database.run('DELETE FROM observations')
        database.run('DELETE FROM images')
        database.run('DELETE FROM synthesis_result')
        database.run('UPDATE capture_health SET lost = 0, last_failure_at = NULL WHERE id = 1')
        database.run('DELETE FROM capture_losses')
      })
      database.transaction(() => database.exec('DELETE FROM events; DELETE FROM indexed_files;'))
      purgePreservation(database, dataDirectory, identity.archiveId)
      database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    },
  }
}
