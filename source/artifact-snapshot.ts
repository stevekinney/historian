import type { Database } from './archive-storage.ts'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { z } from 'zod'
import { excerpt } from '../plugin/hooks/capture-policy.ts'
import { recordKinds } from './record-artifact.ts'
import { activityInScope, effectiveRevision, getHistory, historyFilters, historyReferenceInScope, recordProvenance, searchHistory } from './history-lookup.ts'

export const artifactInput = historyFilters.omit({ offset: true }).extend({
  kind: z.enum(['retrospective', 'decision-map', ...recordKinds]).default('retrospective'),
  // Without a limit an export holds every decision, note and image in the selected range, with the activity they
  // cite. A limit asks instead for the latest records of every kind, captured activity included.
  limit: historyFilters.shape.limit.unwrap().optional(),
  repository: z.string().min(1).max(4096).optional(),
  branch: z.string().min(1).max(256).optional(),
  includeImages: z.boolean().default(false),
  preview: z.boolean().default(false),
  snapshot: z.string().regex(/^[a-f0-9]{64}$/).optional(),
})
export type ArtifactInput = z.infer<typeof artifactInput>

export type ArtifactEntry = {
  id: string; kind: string; text: string; original: string; at: number; session: string; worktree: string
  topic: string; status: string | null; reason: string | null; confidence: string | null
  evidence: string[]; attachments: string[]
  revisions: { id: string; text: string; actor: string }[]
}
type Citation = { evidenceId: string; quote: string }
export type ArtifactEdge = { from: string; to: string; type: string; evidence: string[] }
type ArtifactEpisode = {
  id: string; topic: string; members: string[]
  inferredLinks: { from: string; to: string; evidenceId: string }[]
}
type Media = { id: string; name: string; sha256: string; bytes: Uint8Array }
type Provenance = ReturnType<typeof recordProvenance>
export type ArtifactEvidence = { id: string; text: string; provenance: Provenance; attributedTo: string | null }
export type ArtifactData = {
  kind: 'retrospective' | 'decision-map'; entries: ArtifactEntry[]; edges: ArtifactEdge[]; episodes: ArtifactEpisode[]
  evidence: ArtifactEvidence[]; omissions: string[]; gaps: number
  media: Omit<Media, 'bytes'>[]
}

export function portableText(value: string) {
  return excerpt(value).replace(/(^|[\s="'(`,])\/(?!\/)[^\s"'\x60<>]+/g, '$1[local path]')
}

function groupEpisodes(entries: ArtifactEntry[], edges: ArtifactEdge[], claims: Map<string, { topic: string; evidence: Citation[] }>, evidence: Map<string, ArtifactEvidence>) {
  const neighbors = new Map(entries.map(entry => [entry.id, new Set<string>()]))
  function connect(from: string, to: string) {
    neighbors.get(from)?.add(to)
    neighbors.get(to)?.add(from)
  }
  for (const edge of edges) {
    if (edge.evidence.length && edge.evidence.every(id => evidence.has(id))) connect(edge.from, edge.to)
  }
  const representatives = new Map<string, string>()
  const inferred: ArtifactEpisode['inferredLinks'] = []
  for (const entry of entries) {
    const claim = claims.get(entry.id)
    if (!claim) continue
    for (const citation of claim.evidence) {
      if (!evidence.has(citation.evidenceId)) continue
      const key = JSON.stringify([claim.topic, citation.evidenceId, citation.quote])
      const earlier = representatives.get(key)
      if (!earlier) representatives.set(key, entry.id)
      else if (earlier !== entry.id) {
        connect(earlier, entry.id)
        inferred.push({ from: earlier, to: entry.id, evidenceId: citation.evidenceId })
      }
    }
  }
  const seen = new Set<string>()
  const episodes: ArtifactEpisode[] = []
  for (const entry of entries) {
    if (entry.kind !== 'claim' || seen.has(entry.id)) continue
    const connected = new Set([entry.id])
    for (const id of connected) for (const neighbor of neighbors.get(id) ?? []) connected.add(neighbor)
    for (const id of connected) seen.add(id)
    episodes.push({
      id: 'episode:' + entry.id, topic: entry.topic,
      members: entries.filter(candidate => connected.has(candidate.id)).map(candidate => candidate.id),
      inferredLinks: inferred.filter(link => connected.has(link.from) && connected.has(link.to)),
    })
  }
  return episodes
}

/** The most decisions, notes and images one retrospective or decision map holds. A larger selection says that it was cut. */
export const maximumEntries = 2000

/** Selects the story and its bounded closure using the caller's SQLite snapshot. */
export function artifactSnapshot(database: Database, input: ArtifactInput, page = { offset: 0, decisionsOnly: false }) {
  const pageSize = historyFilters.shape.limit.unwrap().maxValue ?? 100
  const whole = input.limit === undefined
  const first = searchHistory(database, { ...input, limit: input.limit ?? pageSize, offset: page.offset }, page.decisionsOnly, whole)
  const scale = { matches: [...first.matches], nextOffset: first.nextOffset }
  // An export without a limit follows every page, up to a stated bound that keeps one file readable.
  while (whole && scale.nextOffset !== null && scale.matches.length < maximumEntries) {
    const next = searchHistory(database, { ...input, limit: pageSize, offset: scale.nextOffset }, page.decisionsOnly, whole)
    scale.matches.push(...next.matches)
    scale.nextOffset = next.nextOffset
  }
  const selected = [...scale.matches].reverse()
  const selectedIds = new Set(selected.map(row => row.id))
  const evidence = new Map<string, ArtifactEvidence>()
  const omissions = new Set<string>()
  if (scale.nextOffset !== null) omissions.add(`Selection limit reached: the latest ${scale.matches.length} records are shown`)
  const media = new Map<string, Media>()
  const edges = new Map<string, ArtifactEdge>()
  const claims = new Map<string, { topic: string; evidence: Citation[] }>()
  let mediaBytes = 0
  const entries: ArtifactEntry[] = []
  function addEvidence(id: string, text: string, provenance: Provenance, attributedTo: string | null = null) {
    const portable = (value: string | null) => value === null ? null : portableText(value)
    const entry = { id, text: portableText(text), attributedTo: portable(attributedTo), provenance: {
      ...provenance, session: portableText(provenance.session), turn: portable(provenance.turn),
      agent: portable(provenance.agent), relatedAgent: portable(provenance.relatedAgent),
      branch: portable(provenance.branch), revision: portable(provenance.revision), sourceId: portable(provenance.sourceId),
      event: portable(provenance.event), tool: portable(provenance.tool), outcome: portable(provenance.outcome),
      recordingRequest: portable(provenance.recordingRequest),
      worktree: portableText(basename(provenance.worktree)) + ' · ' + createHash('sha256').update(provenance.worktree).digest('hex').slice(0, 8),
    } }
    evidence.set(id, entry)
    return entry
  }
  function scoped(id: string) {
    return historyReferenceInScope(database, id, input)
  }

  function addMedia(id: string, image: { sha256: string; mimeType: string; caption?: string } | undefined, provenance: Provenance) {
    if (!image || !/^[a-f0-9]{64}$/.test(image.sha256) || !scoped(id)) {
      omissions.add('Attachment outside scope or unavailable: ' + id)
      return
    }
    if (!input.includeImages) {
      omissions.add('Attachment excluded: ' + id)
      return
    }
    if (media.has(id)) return
    const blob = database.query<{ bytes: Uint8Array }, [string]>('SELECT bytes FROM images WHERE sha256 = ?').get(image.sha256)
    if (!blob || createHash('sha256').update(blob.bytes).digest('hex') !== image.sha256 ||
        mediaBytes + blob.bytes.byteLength > 32 * 1024 * 1024) {
      omissions.add('Attachment unavailable or media limit reached: ' + id)
      return
    }
    addEvidence(id, image.caption ?? 'Archived image', provenance)
    mediaBytes += blob.bytes.byteLength
    media.set(id, { id, sha256: image.sha256, name: 'media/' + image.sha256 + (image.mimeType === 'image/jpeg' ? '.jpg' : '.png'), bytes: blob.bytes })
  }

  for (const row of selected) {
    const record = getHistory(database, row.id, 24)
    if (row.kind === 'claim') claims.set(row.id, { topic: record.detail.topic, evidence: record.detail.evidence })
    const references = new Set<string>([
      ...(record.recordingRequestEvidence ? [record.recordingRequestEvidence] : []),
      ...(record.detail.noteMetadata?.evidenceIds ?? []),
      ...(record.detail.evidence ?? []).map((citation: Citation) => citation.evidenceId),
      ...(record.detail.rationale?.evidence ?? []).map((citation: Citation) => citation.evidenceId),
      ...record.relationships.flatMap((edge: { evidence: Citation[] }) => edge.evidence.map(citation => citation.evidenceId)),
    ])
    for (const id of references) {
      const source = record.evidence.find(item => item.id === id && 'text' in item)
      if (source?.provenance && scoped(id) && (evidence.has(id) || evidence.size < 200)) {
        addEvidence(id, source.text, source.provenance, source.provenance.source === 'synthesis' ? source.detail.attribution : null)
      } else omissions.add('Evidence omitted: ' + id)
    }
    for (const edge of record.relationships) {
      if (!selectedIds.has(edge.from) || !selectedIds.has(edge.to)) {
        omissions.add('Relationship endpoint omitted: ' + edge.from + ' → ' + edge.to)
        continue
      }
      if (!edge.evidence.every((citation: Citation) => scoped(citation.evidenceId))) {
        omissions.add('Relationship evidence outside scope: ' + edge.from + ' → ' + edge.to)
        continue
      }
      edges.set(JSON.stringify([edge.from, edge.to, edge.type]), {
        from: edge.from, to: edge.to, type: edge.type,
        evidence: edge.evidence.map((citation: Citation) => citation.evidenceId),
      })
    }
    const revisions = record.revisions.filter(revision => {
      if (scoped(revision.receipt.id)) return true
      omissions.add('Revision omitted: ' + revision.receipt.id)
      return false
    }).map(revision => {
      const id: string = revision.receipt.id
      const context = recordProvenance('note', revision.receipt)
      addEvidence(id, revision.text, context)
      references.add(id)
      return { id, text: portableText(revision.text), actor: context.actor }
    })
    for (const attachment of record.attachments) addMedia(attachment.id, attachment.image, recordProvenance('image', attachment))
    if (row.kind === 'image') addMedia(row.id, record.detail.image, record.provenance)
    const detail = addEvidence(row.id, record.text, record.provenance, row.kind === 'claim' ? record.detail.attribution : null)
    const rationale = record.detail.rationale as { text: string; evidence: Citation[] } | null | undefined
    const reason = rationale
      ? rationale.evidence.every(citation => scoped(citation.evidenceId)) ? rationale.text : null
      : record.detail.noteMetadata?.rationale
    entries.push({
      id: row.id, kind: row.kind, at: row.recorded_at, original: portableText(record.text),
      text: effectiveRevision(revisions)?.text ?? portableText(record.text), session: portableText(row.session_id),
      worktree: detail.provenance.worktree,
      topic: portableText(row.topic ?? 'Project activity'), status: row.status,
      reason: revisions.length || !reason ? null : portableText(reason),
      confidence: record.detail.confidence ?? null,
      evidence: [...references], revisions,
      attachments: [...record.attachments.map((attachment: { id: string }) => attachment.id), ...(row.kind === 'image' ? [row.id] : [])]
        .filter(id => media.has(id)),
    })
  }
  if (whole && !input.topic && !input.status && !input.query) {
    const unlisted = activityInScope(database, input).filter(id => !evidence.has(id)).length
    if (unlisted) omissions.add(`Captured activity not listed: ${unlisted} records that no decision or note cites. The timeline and build guide cover them.`)
  }
  const gaps = database.query<{ lost: number }, []>('SELECT lost FROM capture_health WHERE id = 1').get()?.lost ?? 0
  const files = [...media.values()]
  const relationships = [...edges.values()]
  const data: ArtifactData = {
    kind: input.kind === 'decision-map' ? 'decision-map' : 'retrospective', entries, edges: relationships, episodes: groupEpisodes(entries, relationships, claims, evidence),
    evidence: [...evidence.values()],
    omissions: [...omissions], gaps, media: files.map(({ bytes: _bytes, ...metadata }) => metadata),
  }
  return { data, files, nextOffset: scale.nextOffset }
}
