import type { Register } from 'claude-code'
import { evidencePath, maximumExcerptBytes } from './capture-policy'

const pane = 'historian-history'
const pageSize = 5
const views = ['Narrative', 'Decisions', 'Timeline', 'Process Review', 'Settings'] as const
type View = typeof views[number]
const fields = { query: 'Search', topic: 'Topic', worktree: 'Worktree path', session: 'Session ID', from: 'From date', to: 'Through date' }
type Field = keyof typeof fields
type Filters = Partial<Record<Field, string>>

type Coverage = { paused: boolean; lost: number; pending: number; lastWrite: number | null; observations: number }
type Entry = {
  id: string; kind: string; text: string; at: number; topic: string; status: string | null; reason?: string
  session: string; worktree: string; agent?: string | null; episode?: string; revised: boolean
}
type Evidence = {
  id: string; text: string; effectiveText: string; scopeOmitted?: boolean; references: { id: string; label: string }[]
  provenance: { actor: string; source: string; time: number; session: string; worktree: string; turn: string | null
    branch: string | null; revision: string | null; agent: string | null; captureMode?: string; exitCode?: number }
}
type Proposal = { finding: number; change: string; successMeasure: string }
type Experiment = Proposal & { id: string; at: number; outcomes: { id: string; at: number; text: string }[] }
type Review = {
  id: string; at: number; scope: { topic?: string; from?: number; to?: number; session?: string; worktree?: string }
  findings: { stage: string; kind: string; text: string; evidenceIds: string[] }[]
  gaps: string[]; proposals: Proposal[]; experiments: Experiment[]
  followUps?: { change: string; successMeasure: string; result: string; recommendation: string; reason: string
    outcomes: { id: string; at: number; text: string }[] }[]
}
type ProcessWrite = ({ action: 'experiment' } & Proposal | { action: 'outcome'; experimentId: string; text: string }) & { id: string }
type Policy = { excerptBytes: number; excludedPaths: string[]; automaticRequestsPerDay: number }
type SettingsWrite = { action: 'configure'; policy: Partial<Policy> } | { action: 'pause'; paused: boolean }
const settingLabels = { excludedPaths: 'Excluded paths', excerptBytes: 'Excerpt limit in bytes', automaticRequestsPerDay: 'Daily automatic request limit' }
type Response = { archiveId: string; coverage: Coverage } &
  ({ entries: Entry[]; nextOffset: number | null } | { record: Evidence } | { review: Review } |
    { policy: Policy; automaticSynthesisAvailable: boolean } |
    { reviews: { id: string; label: string; at: number; findings: number }[]; nextOffset: number | null })

const dateLabel = (at: number) => new Date(at).toISOString().slice(0, 10)
const saveId = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)

function dateFilter(value: string | undefined, endOfDay = false) {
  if (!value) return undefined
  const date = new Date(value + 'T00:00:00.000Z')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime()) ||
      date.toISOString().slice(0, 10) !== value || date.getTime() < 0) {
    throw new Error('Enter a UTC date as YYYY-MM-DD, on or after 1970-01-01.')
  }
  return date.getTime() + (endOfDay ? 86_399_999 : 0)
}

/** Registers the interactive history pane and keeps browsing state local to the Mod. */
export function registerHistoryPane(on: Parameters<Register>[0]) {
  let root = ''
  let view: View = 'Narrative'
  let filters: Filters = {}
  let offset = 0
  let editing: Field | 'choose' | undefined
  let editingSetting: keyof Policy | undefined
  let stack: (Evidence & { returnKey?: string })[] = []
  let page: Exclude<Response, { record: Evidence }> | undefined
  let reviewId: string | undefined
  let draft: ProcessWrite | undefined
  let error = ''
  let busy = false
  let request = 0

  on('command.run', { command: 'historian:open' }, async ($) => {
    const project = await $.session.root()
    if (root !== project) {
      root = project
      filters = {}
      view = 'Narrative'
    }
    request++
    page = undefined
    stack = []
    editing = undefined
    editingSetting = undefined
    reviewId = undefined
    draft = undefined
    offset = 0
    busy = false
    error = ''
    await $.ui.open({ id: pane, title: 'Historian', focus: true, closeOnEscape: true, rows: 23, columns: 52 })
    return {}
  })
  on('command.run', { command: 'cd' }, async ($, event, next) => {
    const result = await next(event)
    if (root) $.ui.invalidate('ui.render')
    return result
  })

  on('ui.render', { component: 'Pane' }, async ($, event, next) => {
    if (event.requestId !== pane) return next(event)
    const { Box, Text, Button, Input } = $.ui.resolve(event)
    const redraw = () => $.ui.invalidate('ui.render')
    const reveal = (target: 'start' | { key: string }) => $.ui.scroll({ in: pane, to: target }).catch(() => undefined)
    const project = await $.session.root().catch(() => '')
    if (!project || project !== root) {
      request++
      busy = false
      page = undefined
      stack = []
      editingSetting = undefined
      return Text({ children: ['Project changed. Run /historian:open to load this project.'] })
    }

    async function load(recordId?: string, returnKey = recordId, write?: ProcessWrite, settingsWrite?: SettingsWrite) {
      if (settingsWrite && (busy || view !== 'Settings' || !page || !('policy' in page))) return
      const generation = ++request
      busy = true
      error = ''
      await redraw()
      try {
        if (generation !== request || await $.session.root() !== project || generation !== request) return
        const review = page && 'review' in page ? page.review : undefined
        const process = recordId || view !== 'Process Review' ? undefined : write ? { ...write, reviewId } :
          reviewId ? { action: 'read', reviewId } : { action: 'list', offset }
        const settings = view === 'Settings' ? settingsWrite ?? { action: 'read' } : undefined
        const selection = view === 'Settings' ? {} : view === 'Process Review' ? recordId ? review?.scope : {} :
          { ...filters, from: dateFilter(filters.from), to: dateFilter(filters.to, true) }
        const response = await $.process.run([$.plugin.root + '/dist/historian', 'pane'], {
          stdin: JSON.stringify({ projectRoot: project, decisionsOnly: view === 'Decisions',
            filters: { ...selection, offset, limit: pageSize }, process, settings,
            recordId, archiveId: recordId || write || settingsWrite ? page?.archiveId : undefined }),
          timeoutMs: 2500,
        })
        if (generation !== request || await $.session.root() !== project || generation !== request) return
        if (response.exitCode !== 0 || response.isStdoutTruncated) throw new Error('Cannot read history')
        const result: Response | { saved: string } = JSON.parse(response.stdout)
        if ('saved' in result) {
          draft = undefined
          await load()
        } else if ('record' in result) stack = [...stack, { ...result.record, returnKey }]
        else {
          page = result
          if (settingsWrite) editingSetting = undefined
        }
      } catch {
        if (generation === request) error = settingsWrite ? 'Could not confirm the change. Refresh settings before retrying.' :
          write ? 'Could not save. Check that the archive is active and try again.' :
          recordId ? 'Evidence is unavailable within this scope.' : 'History is unavailable. Try Refresh.'
      } finally {
        if (generation === request) {
          busy = false
          await redraw()
          if (recordId && !error) await reveal('start')
        }
      }
    }
    function change() {
      stack = []
      page = undefined
      return load()
    }
    function button(key: string, label: string, onPress: () => void | Promise<unknown>, hotkey?: string) {
      return Button({ key, label, ...(hotkey ? { hotkey, plain: true } : {}), onPress: async () => { await onPress() } })
    }
    const line = (value: string, dimColor = false) => Text({ dimColor, children: [value] })
    const column = (children: Parameters<typeof Box>[0]['children']) => Box({ flexDirection: 'column', children })
    const row = (children: Parameters<typeof Box>[0]['children']) => Box({ flexDirection: 'row', flexWrap: 'wrap', columnGap: 1, children })
    const coverage = page?.coverage
    const detail = stack.at(-1)
    const toolbar = row(views.map((name, index) => button(name, name === view ? name + ' •' : name, () => {
      view = name
      offset = 0
      editing = undefined
      editingSetting = undefined
      draft = undefined
      return change()
    }, name === 'Settings' ? 's' : String(index + 1))))
    const filterSummary = Object.entries(filters).map(([field, value]) => fields[field as Field] + ' ' + value).join(' · ')
    const heading = [
      line((root.split(/[\\/]/).filter(Boolean).at(-1) || root) + (page ? ' · ' + page.archiveId.slice(0, 8) : '')),
      ...(coverage ? [line(`${coverage.paused ? 'Paused' : 'Capturing'} · ${coverage.observations} records · ${coverage.lost} gaps · ${coverage.pending} pending`, true)] : []),
      ...(view === 'Process Review' ? [line('Saved reviews · project scope', true)] :
        view !== 'Settings' && filterSummary ? [line(filterSummary, true)] : []),
    ]
    if (editing) {
      const field = editing
      return column([...heading, row([
        button('cancel-filters', 'Cancel', () => { editing = undefined; error = ''; return redraw() }),
        button('clear-filters', 'Clear filters', () => { filters = {}; editing = undefined; offset = 0; return change() }),
      ]), ...(error ? [line(error)] : []), field === 'choose' ?
        row((Object.keys(fields) as Field[]).map(key => button(key, fields[key], () => { editing = key; return redraw() }))) :
        Input({ key: field, label: fields[field], value: filters[field] ?? '', submitLabel: 'Apply',
          placeholder: field === 'from' || field === 'to' ? 'YYYY-MM-DD in UTC' : 'Leave blank to clear',
          onSubmit: async value => {
            const limit = field === 'worktree' ? 4096 : field === 'topic' ? 100 : 256
            const updated = { ...filters, [field]: value.trim().slice(0, limit) || undefined }
            try {
              const from = dateFilter(updated.from)
              const to = dateFilter(updated.to, true)
              if (from !== undefined && to !== undefined && from > to) throw new Error('From date must be before or on the through date.')
            } catch (problem) {
              error = problem instanceof Error ? problem.message : 'Invalid filter'
              await redraw()
              return
            }
            filters = Object.fromEntries(Object.entries(updated).filter(([, entry]) => entry))
            editing = undefined
            offset = 0
            await change()
          } })])
    }
    if (detail) {
      const source = detail.provenance
      return column([...heading,
        button('back', stack.length === 1 ? 'Back to ' + view : 'Back to evidence', async () => {
          const generation = ++request
          busy = false
          error = ''
          stack = stack.slice(0, -1)
          redraw()
          // The host resolves element keys against its painted tree.
          $.clock.after(50, async () => {
            if (generation === request && detail.returnKey) await reveal({ key: detail.returnKey })
          })
        }, 'b'),
        line(['Evidence', source.source, source.actor, source.captureMode].filter(Boolean).join(' · ')),
        line(new Date(source.time).toISOString() + ' · ' + source.session, true),
        line([source.worktree, source.branch, source.revision?.slice(0, 9), source.turn, source.agent].filter(Boolean).join(' · '), true),
        ...(source.exitCode === undefined ? [] : [line('Exit code ' + source.exitCode, true)]),
        line(detail.effectiveText || 'No text captured.'),
        ...(detail.text === detail.effectiveText ? [] : [line('Original · ' + detail.text, true)]),
        ...(detail.scopeOmitted ? [line('Some supporting records fall outside the current scope.', true)] : []),
        ...(error ? [line(error)] : []),
        ...(busy ? [line('Loading evidence…')] : detail.references.map(reference => button(reference.id, reference.label || reference.id, () => load(reference.id)))),
      ])
    }
    if (!page && !busy && !error) {
      // Schedule the first load outside rendering so redraws never fetch in a loop.
      busy = true
      $.clock.after(0, load)
    }
    if (view === 'Settings') {
      const controls = [...heading, toolbar, button('refresh', 'Refresh', () => { editingSetting = undefined; return change() }, 'r')]
      if (busy) return column([...controls, line('Loading archive settings…')])
      const settings = page && 'policy' in page ? page : undefined
      if (!settings) return column([...controls, ...(error ? [line(error)] : [])])
      const { policy, automaticSynthesisAvailable } = settings
      const configure = (patch: Partial<Policy>) => load(undefined, undefined, undefined, { action: 'configure', policy: patch })
      const field = editingSetting
      if (field) return column([...controls,
        button('cancel-setting', 'Cancel', () => { editingSetting = undefined; error = ''; return redraw() }),
        ...(error ? [line(error)] : []),
        ...(field === 'automaticRequestsPerDay' ? [
          line('A positive limit allows the Claude Code Mod to send selected redacted evidence, including queued evidence, to Claude.', true),
        ] : []),
        Input({ key: 'edit-setting', label: settingLabels[field], submitLabel: 'Save', rows: field === 'excludedPaths' ? 3 : 1,
          value: field === 'excludedPaths' ? policy.excludedPaths.join('\n') : String(policy[field]),
          placeholder: field === 'excludedPaths' ? 'One project-relative path per line' :
            field === 'excerptBytes' ? '0 for metadata only' : '0 to turn off automatic requests',
          onSubmit: async value => {
            if (field === 'excludedPaths') {
              const paths = [...new Set(value.split('\n').map(path => path.trim()).filter(Boolean))]
              if (paths.length <= 32 && paths.every(path => path.length <= 256 && evidencePath('/', path) === path)) {
                return configure({ excludedPaths: paths })
              }
              error = 'Enter up to 32 valid project-relative paths, one per line.'
            } else {
              const input = value.trim()
              const maximum = field === 'excerptBytes' ? maximumExcerptBytes : 1000
              const number = Number(input)
              if (/^\d+$/.test(input) && number <= maximum) return configure({ [field]: number })
              error = 'Enter a whole number from 0 to ' + maximum + '.'
            }
            return redraw()
          } }),
      ])
      const edit = (field: keyof Policy) => { editingSetting = field; error = ''; return redraw() }
      return column([...controls,
        ...(error ? [line(error)] : []),
        line('Changes apply to this archive in both hosts and linked worktrees.'),
        button('toggle-capture', coverage?.paused ? 'Resume capture' : 'Pause capture', () =>
          load(undefined, undefined, undefined, { action: 'pause', paused: !coverage?.paused })),
        line('Excluded paths · ' + policy.excludedPaths.length),
        button('edit-exclusions', 'Edit excluded paths', () => edit('excludedPaths')),
        line('Exclusions and excerpt limits affect future capture.', true),
        line(policy.excerptBytes === 0 ? 'Captured text · Metadata only' : 'Captured text · Up to ' + policy.excerptBytes + ' bytes per excerpt'),
        button('edit-excerpt', 'Set excerpt limit', () => edit('excerptBytes')),
        line(policy.automaticRequestsPerDay === 0 ? 'Automatic synthesis · Off' :
          'Automatic synthesis · ' + policy.automaticRequestsPerDay + ' requests per day'),
        line(automaticSynthesisAvailable ? 'The Claude Code Mod sends selected redacted evidence to Claude for synthesis.' :
          'Automatic synthesis requires the Claude Code Mod capture profile.', true),
        button('edit-synthesis', 'Set daily request limit', () => edit('automaticRequestsPerDay')),
      ])
    }
    if (view === 'Process Review') {
      const review = page && 'review' in page ? page.review : undefined
      const list = page && 'reviews' in page ? page : undefined
      const message = error || (busy ? 'Loading process review…' : '')
      if (draft && review) {
        const form = draft
        if (busy) return column([...heading, line('Saving…')])
        return column([...heading,
          button('cancel-draft', 'Cancel', () => { if (!busy) { draft = undefined; error = ''; redraw() } }),
          ...(message ? [line(message)] : []),
          ...(form.action === 'experiment' ? [
            line('Save experiment'),
            Input({ key: 'change', label: 'Change to try', rows: 2, value: form.change, submitLabel: 'Set',
              onInput: value => { form.change = value; form.id = saveId() },
              onSubmit: value => { form.change = value.trim(); redraw() } }),
            Input({ key: 'success-measure', label: 'Success measure', rows: 2, value: form.successMeasure, submitLabel: 'Set',
              onInput: value => { form.successMeasure = value; form.id = saveId() },
              onSubmit: value => { form.successMeasure = value.trim(); redraw() } }),
            button('save-experiment', 'Save experiment', () => {
              if (busy) return
              if (!form.change.trim() || !form.successMeasure.trim() || Math.max(form.change.length, form.successMeasure.length) > 1024) {
                error = 'Enter a change and a success measure, each at most 1,024 characters.'
                return redraw()
              }
              return load(undefined, undefined, { ...form })
            }),
          ] : [
            line('Record outcome'),
            Input({ key: 'outcome-text', label: 'What happened?', rows: 3, value: form.text, submitLabel: 'Record outcome',
              onSubmit: async value => {
                if (busy) return
                const text = value.trim()
                if (!text || text.length > 1024) { error = 'Enter an outcome of at most 1,024 characters.'; redraw(); return }
                if (form.text && form.text !== text) form.id = saveId()
                form.text = text
                await load(undefined, undefined, { ...form })
              } }),
          ]),
        ])
      }
      if (review) return column([...heading,
        button('back-reviews', 'Back to reviews', () => { reviewId = undefined; return change() }, 'b'),
        ...(message ? [line(message)] : []),
        line((review.scope.topic || 'Process review') + ' · Saved ' + dateLabel(review.at)),
        ...(review.followUps?.length ? [line('Previous experiments')] : []),
        ...(review.followUps ?? []).flatMap(item => [
          line(item.change + ' · ' + item.result + ' · ' + item.recommendation),
          line('Success measure · ' + item.successMeasure, true),
          line(item.reason),
          ...item.outcomes.map(outcome => line(dateLabel(outcome.at) + ' · ' + outcome.text)),
        ]),
        ...review.findings.flatMap((finding, index) => [
          line(finding.stage.replaceAll('-', ' ') + ' · ' + finding.kind),
          line(finding.text),
          ...finding.evidenceIds.map((id, evidenceIndex) => {
            const key = 'finding-' + index + '-evidence-' + evidenceIndex
            return button(key, 'Evidence ' + (evidenceIndex + 1), () => load(id, key))
          }),
          ...review.proposals.flatMap((proposal, proposalIndex) => proposal.finding !== index ||
            review.experiments.some(item => item.finding === index && item.change === proposal.change && item.successMeasure === proposal.successMeasure)
            ? [] : [
              line('Suggested experiment · ' + proposal.change, true),
              line('Success measure · ' + proposal.successMeasure, true),
              button('proposal-' + proposalIndex, 'Use suggestion', () => {
                draft = { ...proposal, action: 'experiment', id: saveId() }
                return redraw()
              }),
            ]),
          ...review.experiments.filter(item => item.finding === index).flatMap(item => [
            line('Experiment · ' + item.change),
            line('Success measure · ' + item.successMeasure, true),
            ...(item.outcomes.length ? item.outcomes.map(outcome => line(dateLabel(outcome.at) + ' · ' + outcome.text)) :
              [line('Awaiting outcome', true)]),
            button('outcome-' + item.id, 'Record outcome', () => {
              draft = { action: 'outcome', experimentId: item.id, text: '', id: saveId() }
              return redraw()
            }),
          ]),
          button('experiment-' + index, 'Add experiment', () => {
            draft = { action: 'experiment', id: saveId(), finding: index, change: '', successMeasure: '' }
            return redraw()
          }),
        ]),
        ...review.gaps.map(gap => line('Coverage gap · ' + gap, true)),
      ])
      return column([...heading, toolbar, row([
        button('refresh', 'Refresh', change, 'r'),
        ...(offset > 0 ? [button('newer', 'Newer', () => { offset = Math.max(0, offset - pageSize); return change() })] : []),
        ...(list?.nextOffset != null ? [button('older', 'Older', () => { offset = list.nextOffset ?? offset; return change() })] : []),
      ]), ...(message ? [line(message)] : list?.reviews.length === 0 ?
        [line('No saved reviews. Ask /historian:process-retrospective to save a review.')] : []),
      ...(list?.reviews ?? []).map((item, index) => button(item.id, dateLabel(item.at) + ' · ' + item.label + ' · ' + item.findings + ' findings',
        () => { reviewId = item.id; return change() }, String(index + 5))),
      ])
    }
    const entries = page && 'entries' in page ? page.entries : []
    const nextOffset = page && 'nextOffset' in page ? page.nextOffset : null
    const chapters = new Map<string, Entry[]>()
    if (view === 'Narrative') for (const entry of entries) {
      const group = entry.episode ?? JSON.stringify([entry.session, entry.worktree])
      const chapter = chapters.get(group) ?? []
      chapter.push(entry)
      chapters.set(group, chapter)
    }
    const visibleEntries = view === 'Narrative' ? [...chapters.values()].flat() : entries
    return column([...heading, toolbar, row([
      button('filters', 'Filters', () => { editing = 'choose'; error = ''; return redraw() }, 'f'),
      button('refresh', 'Refresh', change, 'r'),
      ...(offset > 0 ? [button('newer', 'Newer', () => { offset = Math.max(0, offset - pageSize); return change() })] : []),
      ...(nextOffset != null ? [button('older', 'Older', () => { offset = nextOffset; return change() })] : []),
    ]),
    ...(error ? [line(error)] : busy ? [line('Loading history…')] : entries.length === 0 ? [line('No matching history.')] : []),
    ...visibleEntries.flatMap((entry, index) => {
      const evidence = button(entry.id, 'Evidence', () => load(entry.id), String(index + 5))
      const revised = entry.revised ? ' · amended' : ''
      if (view === 'Timeline') return [
        line(`${new Date(entry.at).toISOString().slice(0, 16).replace('T', ' ')} UTC · ${entry.worktree} · ${entry.session}${entry.agent ? ' · ' + entry.agent : ''}`, true),
        row([evidence, line(entry.text || entry.status || entry.kind)]),
      ]
      const previous = visibleEntries[index - 1]
      const groupChanged = !previous || previous.episode !== entry.episode ||
        (!entry.episode && (previous.session !== entry.session || previous.worktree !== entry.worktree))
      return [
        ...(view === 'Narrative' && groupChanged ? [line(entry.episode ? entry.topic : entry.topic + ' · ' + entry.session)] : []),
        row([evidence, line(`${entry.text || entry.kind}${entry.status ? ' · ' + entry.status : ''}${revised}`)]),
        ...(view === 'Decisions' && entry.reason ? [line('Why · ' + entry.reason, true)] : []),
      ]
    })])
  })
}
