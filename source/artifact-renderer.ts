import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { ArtifactData, ArtifactEvidence, ArtifactEntry, artifactSnapshot } from './artifact-snapshot.ts'
import { ArchiveError } from './project-identity.ts'
import { markdownText, renderRecord, type RecordData } from './record-artifact.ts'

const renderer = 'historian-reader-v7'
function sha(value: string | Uint8Array) {
  return createHash('sha256').update(value).digest('hex')
}
function html(value: string) {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? '')
}
const markdown = markdownText
function time(value: number) { return new Date(value).toISOString() }
function provenanceFields(item: ArtifactEvidence): [string, string | number | null][] {
  const context = item.provenance
  return [
    ['Source', context.source], ['Recorder', context.captureMode ?? null], ['Actor', context.actor], ['Attributed to', item.attributedTo],
    ['Time', time(context.time)], ['Session', context.session], ['Turn', context.turn], ['Agent', context.agent],
    ['Worktree', context.worktree], ['Branch', context.branch], ['Revision', context.revision],
    ['Source ID', context.sourceId], ['Sequence', context.sequence], ['Event', context.event],
    ['Tool', context.tool], ['Outcome', context.outcome], ['Exit code', context.exitCode ?? null], ['Related agent', context.relatedAgent],
    ['User recording request', context.recordingRequest],
  ]
}
function group<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const id = key(row)
    const values = groups.get(id) ?? []
    values.push(row)
    groups.set(id, values)
  }
  return groups
}

function render(data: ArtifactData) {
  const evidence = new Map(data.evidence.map(item => [item.id, item]))
  const title = data.kind === 'decision-map' ? 'Historian decision map' : 'Historian retrospective'
  const mdReference = (id: string) => evidence.has(id) ? `[evidence](#e-${id})` : 'Evidence omitted'
  const link = (id: string, text = 'Evidence') => evidence.has(id) ? `<a href="#e-${html(id)}">${html(text)}</a>` : '<span>Evidence omitted</span>'
  const labelFor = (row: ArtifactEntry) => {
    const context = evidence.get(row.id)?.provenance
    return row.text || [context?.tool ?? context?.event ?? row.status ?? row.kind, context?.outcome].filter(Boolean).join(' · ')
  }
  const coverage = `Archive coverage: ${data.gaps} capture gaps, ${data.pending} pending synthesis jobs.`
  const story = [`# ${title}`, coverage]
  const entriesById = new Map(data.entries.map(entry => [entry.id, entry]))
  const chapters = [
    ...data.episodes.map(episode => ({
      ...episode, entries: episode.members.flatMap(id => entriesById.get(id) ?? []),
    })),
    ...[...group(data.entries.filter(row => row.kind !== 'claim'), row => JSON.stringify([row.worktree, row.session]))]
      .map(([, entries]) => ({ id: entries[0].id, topic: 'Project activity · ' + entries[0].session, entries, inferredLinks: [] })),
  ].sort((first, second) => first.entries[0].at - second.entries[0].at || first.id.localeCompare(second.id))
  const narrative: string[] = []
  for (const { id, topic, entries, inferredLinks } of chapters) {
    story.push(`## ${markdown(topic)}`)
    narrative.push(`<section id="${html(id)}"><h3>${html(topic)}</h3><ol>`)
    for (const row of entries) {
      const facts = [row.status, row.confidence].filter(Boolean).join(' · ')
      const label = labelFor(row)
      const refs = [row.id, ...row.evidence]
      story.push(`- ${time(row.at)} · ${markdown(label)}${facts ? ' · ' + markdown(facts) : ''} · ${refs.map(mdReference).join(', ')}`)
      if (row.kind === 'claim') story.push(`  - Rationale: ${markdown(row.reason ?? 'Unknown')}`)
      for (const revision of row.revisions) story.push(`  - Revision: ${markdown(revision.text)}`)
      const body = refs.map(id => link(id)).join(' · ')
      const reason = row.kind === 'claim' ? `<p>Rationale: ${html(row.reason ?? 'Unknown')}</p>` : ''
      const revisions = row.revisions.length ? `<details><summary>Revision history</summary><p>${html(row.original)}</p><ol>${row.revisions.map(revision => `<li>${html(revision.text)}</li>`).join('')}</ol></details>` : ''
      narrative.push(`<li><time>${time(row.at)}</time> <strong>${html(label)}</strong> ${facts ? `<span class="status">${html(facts)}</span>` : ''}<p>${body}</p>${reason}${revisions}</li>`)
    }
    narrative.push('</ol>')
    for (const inferred of inferredLinks) {
      const description = `Inferred grouping · ${entriesById.get(inferred.from)?.text} / ${entriesById.get(inferred.to)?.text}`
      story.push(`- ${markdown(description)} · ${mdReference(inferred.evidenceId)}`)
      narrative.push(`<p>${html(description)} · ${link(inferred.evidenceId, 'Shared citation')}</p>`)
    }
    narrative.push('</section>')
  }
  story.push('## Evidence')
  for (const item of data.evidence) {
    const fields = provenanceFields(item).flatMap(([label, value]) => value === null ? [] : [`- ${label} · ${markdown(String(value))}`])
    story.push(`<a id="e-${item.id}"></a>\n\n${markdown(item.text || 'Recorded event')}\n\n${fields.join('\n')}`)
  }
  if (data.media.length) {
    story.push('## Attachments')
    for (const media of data.media) story.push(`- [Archived image](${media.name}) · ${mdReference(media.id)}`)
  }
  if (data.omissions.length) story.push('## Omissions', ...data.omissions.map(item => '- ' + markdown(item)))

  const lanes = [...group(data.entries, row => JSON.stringify([row.worktree, row.session, evidence.get(row.id)?.provenance.agent]))].map(([, rows]) => {
    const [first] = rows
    const lane = [first.worktree, first.session, evidence.get(first.id)?.provenance.agent].filter(Boolean).join(' / ')
    return `<section><h3>${html(lane)}</h3><ol>${rows.map(row => `<li><time>${time(row.at)}</time> ${link(row.id, labelFor(row))}</li>`).join('')}</ol></section>`
  }).join('')
  const graph = data.edges.map(edge => {
    const from = entriesById.get(edge.from)
    const to = entriesById.get(edge.to)
    const source = edge.evidence.map(id => link(id)).join(' · ')
    return `<tr><td>${link(edge.from, from?.text || 'Source')}</td><td><span aria-hidden="true">→ </span>${html(edge.type)}</td><td>${link(edge.to, to?.text || 'Target')}</td><td>${source}</td></tr>`
  }).join('')
  const diagrams = data.edges.map(edge => {
    const source = entriesById.get(edge.from)?.text || 'Source'
    const target = entriesById.get(edge.to)?.text || 'Target'
    const short = (value: string) => html(value.length > 32 ? value.slice(0, 31) + '…' : value)
    return `<svg class="edge" viewBox="0 0 720 70" role="img" aria-label="${html(source + ' ' + edge.type + ' ' + target)}">
      <a href="#e-${edge.from}" aria-label="${html(source)}"><rect x="4" y="18" width="260" height="40" rx="5"/><text x="16" y="43">${short(source)}</text></a>
      <path d="M264 38H452L444 32M452 38L444 44" fill="none" stroke="currentColor"/>
      <text x="358" y="29" text-anchor="middle">${html(edge.type)}</text>
      <a href="#e-${edge.to}" aria-label="${html(target)}"><rect x="452" y="18" width="264" height="40" rx="5"/><text x="464" y="43">${short(target)}</text></a>
    </svg>`
  }).join('')
  const nodes = data.entries.filter(row => row.kind === 'claim' || row.kind === 'note').map(row =>
    `<li class="node" data-status="${html(row.status ?? '')}">${link(row.id, row.text || row.kind)} <span class="status">${html(row.status ?? row.kind)}</span></li>`).join('')
  const media = data.media.map(file => `<figure><img src="${file.name}" alt="Archived project image"><figcaption>${link(file.id, evidence.get(file.id)?.text || 'Archived image')}</figcaption></figure>`).join('')
  const evidenceCards = data.evidence.map(item => {
    const fields = provenanceFields(item).flatMap(([label, value]) => value === null ? [] : [`<dt>${html(label)}</dt><dd>${html(String(value))}</dd>`])
    return `<article id="e-${html(item.id)}"><h3>${html(item.id)}</h3><pre>${html(item.text || 'Recorded event')}</pre><dl>${fields.join('')}</dl></article>`
  }).join('')
  const omissions = data.omissions.map(item => `<li>${html(item)}</li>`).join('')
  const reader = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self' file:">
<title>${title}</title>
<style>
:root{color-scheme:light dark;font:16px/1.55 system-ui,sans-serif}body{margin:0 auto;max-width:75rem;padding:2rem}a:focus-visible{outline:3px solid}nav{display:flex;flex-wrap:wrap;gap:1rem}main>section{border-top:1px solid;padding-block:1rem}.lanes,.nodes{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,18rem),1fr));gap:1rem}.lanes section,.node{border:1px solid;padding:1rem;overflow-wrap:anywhere}.node{border-left:4px solid}.node[data-status="adopted"]{border-left-color:#278347}.node[data-status="abandoned"]{border-left-color:#b24245}.node[data-status="revisited"]{border-left-color:#7456b1}.status,time{font-size:.875rem}.status{border:1px solid;padding:.1rem .35rem}.edge{display:block;width:min(100%,720px)}.edge rect{fill:none;stroke:currentColor}.edge text{fill:currentColor;font-size:14px}.table-scroll{overflow:auto}table{border-collapse:collapse;width:100%}td,th{border:1px solid;padding:.5rem;text-align:left}img{max-width:100%;height:auto}li{margin-block:.5rem}article{overflow-wrap:anywhere}pre{white-space:pre-wrap}
</style>
<header><h1>${title}</h1><p>${coverage}</p><nav aria-label="Report sections"><a href="#story">Narrative</a><a href="#timeline">Timeline</a><a href="#graph">Decision graph</a><a href="#evidence">Evidence</a></nav></header>
<main>
<section id="story"><h2>Narrative</h2>${narrative.join('') || '<p>No records matched this selection.</p>'}</section>
<section id="timeline"><h2>Timeline</h2><div class="lanes">${lanes}</div></section>
<section id="graph"><h2>Decision graph</h2><ul class="nodes">${nodes}</ul>${diagrams}<div class="table-scroll"><table><caption>Directed relationships and supporting evidence</caption><thead><tr><th scope="col">From</th><th scope="col">Relationship</th><th scope="col">To</th><th scope="col">Evidence</th></tr></thead><tbody>${graph}</tbody></table></div></section>
<section id="evidence"><h2>Evidence</h2>${evidenceCards}${media}</section>
${omissions ? `<section><h2>Omissions</h2><ul>${omissions}</ul></section>` : ''}
</main></html>\n`
  return { 'history.md': story.join('\n\n') + '\n', 'index.html': reader, 'history.json': JSON.stringify(data, null, 2) + '\n' }
}

const manifestSchema = z.object({
  manifestId: z.string().regex(/^[a-f0-9]{64}$/),
  archiveId: z.string(),
  files: z.record(z.string().regex(/^(?:history\.(?:md|json)|index\.html|media\/[a-f0-9]{64}\.(?:png|jpg))$/), z.string().regex(/^[a-f0-9]{64}$/)),
  omissions: z.array(z.string()),
})

function exportRoot(archiveDirectory: string) {
  const path = join(archiveDirectory, 'exports')
  mkdirSync(path, { recursive: true, mode: 0o700 })
  if (realpathSync(path) !== path || !lstatSync(path).isDirectory()) throw new ArchiveError('historian_export_path_unavailable')
  return path
}

export function replayArtifact(archiveDirectory: string, archiveId: string, id: string) {
  return readArtifact(join(archiveDirectory, 'exports'), archiveId, id)
}

/** Reads an existing export without creating its directory. */
export function readArtifact(root: string, archiveId: string, id: string) {
  const destination = join(root, id)
  try {
    if (realpathSync(destination) !== destination || !lstatSync(destination).isDirectory()) throw new Error()
    const manifestPath = join(destination, 'manifest.json')
    if (realpathSync(manifestPath) !== manifestPath) throw new Error()
    const rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const manifest = manifestSchema.parse(rawManifest)
    const { manifestId, ...body } = rawManifest
    if (manifest.manifestId !== id || manifest.archiveId !== archiveId || sha(JSON.stringify(body)) !== manifestId) throw new Error()
    for (const [name, digest] of Object.entries(manifest.files)) {
      const file = join(destination, name)
      if (realpathSync(file) !== file || !lstatSync(file).isFile() || sha(readFileSync(file)) !== digest) throw new Error()
    }
    return { path: destination, manifestId: id, omissions: manifest.omissions }
  } catch {
    throw new ArchiveError('historian_snapshot_unavailable')
  }
}

/** Publishes a verified, content-addressed directory after writing it under a private staging path. */
export function writeArtifact(archiveDirectory: string, archiveId: string, snapshot: ReturnType<typeof artifactSnapshot>) {
  const contents = new Map<string, string | Uint8Array>(Object.entries(render(snapshot.data)))
  for (const file of snapshot.files) contents.set(file.name, file.bytes)
  return publish(archiveDirectory, archiveId, contents, snapshot.files.length > 0, {
    kind: snapshot.data.kind,
    selected: snapshot.data.entries.map(entry => entry.id),
    highWater: Math.max(0, ...snapshot.data.entries.map(entry => entry.at)),
    omissions: snapshot.data.omissions,
  })
}

/** Publishes a timeline, guide or obstacle review built from the event index. */
export function writeRecordArtifact(archiveDirectory: string, archiveId: string, data: RecordData) {
  return publish(archiveDirectory, archiveId, new Map(Object.entries(renderRecord(data))), false, {
    kind: data.kind, selected: data.cited.map(event => event.id), highWater: data.range.last, omissions: [],
  })
}

function publish(
  archiveDirectory: string, archiveId: string, contents: Map<string, string | Uint8Array>, media: boolean,
  description: { kind: string; selected: string[]; highWater: number; omissions: string[] },
) {
  const body = {
    archiveId, schema: 1, renderer, ...description,
    files: Object.fromEntries([...contents].map(([name, bytes]) => [name, sha(bytes)])),
  }
  const manifestId = sha(JSON.stringify(body))
  const root = exportRoot(archiveDirectory)
  const destination = join(root, manifestId)
  if (existsSync(destination)) return replayArtifact(archiveDirectory, archiveId, manifestId)
  const stage = join(root, '.staging-' + randomUUID())
  mkdirSync(stage, { mode: 0o700 })
  try {
    if (media) mkdirSync(join(stage, 'media'))
    for (const [name, bytes] of contents) writeFileSync(join(stage, name), bytes, { flag: 'wx' })
    writeFileSync(join(stage, 'manifest.json'), JSON.stringify({ manifestId, ...body }, null, 2) + '\n', { flag: 'wx' })
    try {
      renameSync(stage, destination)
    } catch (error) {
      if (!existsSync(destination)) throw error
    }
    return replayArtifact(archiveDirectory, archiveId, manifestId)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
