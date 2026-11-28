/// <reference lib="dom" />
import { App } from '@modelcontextprotocol/ext-apps'
import { z } from 'zod'

const entries = z.array(z.object({ id: z.string(), text: z.string(), kind: z.string(), status: z.string().nullish(), at: z.number() }))
const evidence = z.object({
  id: z.string(), text: z.string(), effectiveText: z.string(),
  provenance: z.object({ source: z.string(), session: z.string().nullish() }),
  references: z.array(z.object({ id: z.string(), label: z.string() })),
})
const app = new App({ name: 'Historian timeline', version: '0.1.0' })
const status = document.querySelector<HTMLElement>('#status')!
const timeline = document.querySelector<HTMLOListElement>('#timeline')!
const source = document.querySelector<HTMLElement>('#source-text')!
const provenance = document.querySelector<HTMLElement>('#provenance')!
const references = document.querySelector<HTMLUListElement>('#references')!
const back = document.querySelector<HTMLButtonElement>('#back')!
const trail: string[] = []
let panel: string | undefined
let selected: HTMLButtonElement | undefined
const heading = document.querySelector<HTMLElement>('#source-heading')!
let requestNumber = 0
const formatDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

async function showSource(focusSource = false) {
  const id = trail.at(-1)
  if (!panel || !id) return
  if (focusSource) heading.focus()
  back.hidden = trail.length < 2
  const active = ++requestNumber
  source.textContent = 'Loading source evidence…'
  provenance.textContent = ''
  references.replaceChildren()
  try {
    const response = await app.callServerTool({ name: 'read_timeline_evidence', arguments: { panel, id } })
    if (active !== requestNumber) return
    if (response.isError) throw new Error()
    const record = evidence.parse(response._meta?.record)
    source.textContent = record.effectiveText || record.text
    provenance.textContent = [record.provenance.source, record.provenance.session].filter(Boolean).join(' · ')
    for (const reference of record.references) {
      const row = document.createElement('li')
      const button = document.createElement('button')
      button.textContent = 'Open linked evidence: ' + reference.label
      button.addEventListener('click', () => {
        trail.push(reference.id)
        void showSource(true)
      })
      row.append(button)
      references.append(row)
    }
  } catch {
    if (active === requestNumber) source.textContent = 'Source evidence is unavailable.'
  }
}

back.addEventListener('click', () => {
  trail.pop()
  if (trail.length === 1) selected?.focus({ preventScroll: true })
  else heading.focus()
  void showSource()
})

app.ontoolresult = result => {
  const rows = entries.safeParse(result._meta?.entries)
  const token = z.uuid().safeParse(result._meta?.panel)
  if (!rows.success || !token.success) {
    status.textContent = 'Timeline data is unavailable.'
    return
  }
  panel = token.data
  requestNumber++
  trail.length = 0
  selected = undefined
  back.hidden = true
  timeline.replaceChildren()
  references.replaceChildren()
  source.textContent = 'Select a timeline entry to read its source.'
  provenance.textContent = ''
  status.textContent = rows.data.length ? rows.data.length + ' recent entries' : 'No entries yet'
  for (const entry of [...rows.data].sort((left, right) => right.at - left.at)) {
    const row = document.createElement('li')
    const button = document.createElement('button')
    const title = document.createElement('span')
    const details = document.createElement('small')
    title.className = 'entry-title'
    title.textContent = entry.text
    details.textContent = (entry.status ?? entry.kind) + ' · ' + formatDate.format(entry.at)
    button.append(title, details)
    button.addEventListener('click', () => {
      timeline.querySelector('[aria-current]')?.removeAttribute('aria-current')
      button.setAttribute('aria-current', 'true')
      selected = button
      trail.splice(0, trail.length, entry.id)
      void showSource()
    })
    row.append(button)
    timeline.append(row)
  }
}

await app.connect().catch(() => { status.textContent = 'The MCP App host did not connect.' })
