import { expect, mock, test } from 'claude-code/testing'

const historyPane = {
  plugin: 'historian', component: 'Pane', requestId: 'historian-history', surface: 'terminal',
  viewport: { columns: 100, rows: 30 },
  props: { title: 'Historian', isFocused: true, bodyColumns: 60, placement: 'inline', scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

test('settings show the shared policy and send only the edited field to the open archive', async ($, on) => {
  const clock = mock.clock(on)
  const writes: object[] = []
  let paused = false
  let policy = { excludedPaths: [] as string[], excerptBytes: 2048, automaticRequestsPerDay: 0 }
  on('session.root', () => ({ value: '/project' }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.run', (_api, event) => {
    const input = JSON.parse(event.init?.stdin ?? '')
    if (input.settings && input.settings.action !== 'read') {
      expect(input.archiveId).toBe('settings-archive')
      writes.push(input.settings)
      if (input.settings.action === 'pause') paused = input.settings.paused
      else policy = { ...policy, ...input.settings.policy }
    }
    const coverage = { paused, lost: 0, pending: 0, lastWrite: null, observations: 0 }
    const result = input.settings ? { policy, automaticSynthesisAvailable: true } : { entries: [], nextOffset: null }
    return { value: { exitCode: 0, stdout: JSON.stringify({ ...result, coverage, archiveId: 'settings-archive' }),
      stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.command.run({ command: 'historian:open', args: '', origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 } })
  const ui = await $.ui.mount(historyPane)
  await clock.advance(1)
  await ui.press({ key: 'Settings' })
  expect(await ui.find({ type: 'Text', text: 'Automatic synthesis · Off' })).toBeDefined()
  await ui.press({ key: 'toggle-capture' })
  expect(await ui.find({ type: 'Text', text: /^Paused ·/ })).toBeDefined()
  await ui.press({ key: 'edit-exclusions' })
  await ui.input({ key: 'edit-setting', text: '../outside' })
  expect(await ui.find({ type: 'Text', text: /valid project-relative paths/ })).toBeDefined()
  expect(writes).toHaveLength(1)
  await ui.input({ key: 'edit-setting', text: 'private\nnotes/drafts' })
  await ui.press({ key: 'edit-excerpt' })
  await ui.input({ key: 'edit-setting', text: '0' })
  expect(await ui.find({ type: 'Text', text: 'Captured text · Metadata only' })).toBeDefined()
  await ui.press({ key: 'edit-synthesis' })
  await ui.input({ key: 'edit-setting', text: '3' })
  expect(await ui.find({ type: 'Text', text: 'Automatic synthesis · 3 requests per day' })).toBeDefined()
  await ui.press({ key: 'toggle-capture' })
  expect(writes).toEqual([
    { action: 'pause', paused: true },
    { action: 'configure', policy: { excludedPaths: ['private', 'notes/drafts'] } },
    { action: 'configure', policy: { excerptBytes: 0 } },
    { action: 'configure', policy: { automaticRequestsPerDay: 3 } },
    { action: 'pause', paused: false },
  ])
  await ui.unmount()
})

test('the history pane shares filters and returns from evidence to the same page', async ($, on) => {
  let project = '/project'
  const clock = mock.clock(on)
  const filters: { topic?: string; offset: number }[] = []
  on('session.root', () => ({ value: project }))
  on('ui.open', (_api, event) => {
    expect(event.id).toBe('historian-history')
    return { value: { isPlaced: true } }
  })
  on('process.run', (_api, event) => {
    expect(event.argv.at(-1)).toBe('pane')
    const input = JSON.parse(event.init?.stdin ?? '')
    filters.push(input.filters)
    const coverage = { paused: false, lost: 2, pending: 1, lastWrite: 0, observations: 8 }
    const provenance = { actor: 'user', source: 'capture', time: 0, session: 'session', worktree: '/project', captureMode: 'codex', exitCode: 0 }
    const fields = { id: input.recordId, text: 'Original source', effectiveText: 'Original source', references: [], provenance }
    const result = input.recordId ? { record: fields } : {
      entries: [{ id: 'claim', kind: 'claim', text: input.filters.offset ? 'Earlier decision' : 'Current decision',
        topic: 'Storage', status: 'adopted', session: 'session', worktree: 'project', at: 0 }],
      nextOffset: input.filters.offset ? null : 5,
    }
    return { value: { exitCode: 0, stdout: JSON.stringify({ ...result, coverage, archiveId: 'abcdef012345' }),
      stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.command.run({ command: 'historian:open', args: '', origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 } })
  const ui = await $.ui.mount(historyPane)
  await clock.advance(1)
  expect(await ui.find({ type: 'Text', text: /2 gaps · 1 pending/ })).toBeDefined()
  await ui.press({ key: 'filters' })
  await ui.press({ key: 'topic' })
  await ui.input({ key: 'topic', text: 'Storage' })
  await ui.press({ key: 'Decisions' })
  await ui.press({ key: 'Timeline' })
  await ui.press({ key: 'older' })
  expect(await ui.find({ type: 'Text', text: 'Earlier decision' })).toBeDefined()
  await ui.press({ key: 'claim' })
  expect(await ui.find({ type: 'Text', text: 'Original source' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Evidence · capture · user · codex' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Exit code 0' })).toBeDefined()
  expect(filters.at(-1)).toMatchObject({ topic: 'Storage', offset: 5 })
  const reads = filters.length
  await ui.press({ key: 'back' })
  await clock.advance(50)
  expect(await ui.find({ type: 'Text', text: 'Earlier decision' })).toBeDefined()
  expect(filters).toHaveLength(reads)
  project = '/other'
  await ui.press({ key: 'refresh' })
  expect(await ui.find({ type: 'Text', text: /Project changed/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Earlier decision' })).toBeUndefined()
  await ui.unmount()
})

test('process review opens cited evidence, saves an experiment, and shows its recorded outcome', async ($, on) => {
  const clock = mock.clock(on)
  let experiment: { id: string; at: number; finding: number; change: string; successMeasure: string; outcomes: { id: string; at: number; text: string }[] } | undefined
  const proposal = { finding: 0, change: 'Name the owner at intake.', successMeasure: 'Zero reopened plans.' }
  on('session.root', () => ({ value: '/project' }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.run', (_api, event) => {
    const input = JSON.parse(event.init?.stdin ?? '')
    const coverage = { paused: false, lost: 0, pending: 0, lastWrite: 0, observations: 1 }
    const action = input.process
    let result: object = { entries: [], nextOffset: null }
    if (input.recordId) {
      expect(input.filters.session).toBe('review-session')
      result = { record: { id: input.recordId, text: 'Plan reopened.', effectiveText: 'Plan reopened.', references: [],
        provenance: { actor: 'user', source: 'note', time: 0, session: 'review-session', worktree: '/project' } } }
    }
    if (action?.action === 'list') result = { reviews: [{ id: 'saved-review', label: 'Migrations', findings: 1, at: 0 }], nextOffset: null }
    if (action?.action === 'read') result = { review: { id: 'saved-review', at: 0, scope: { session: 'review-session' },
      findings: [{ stage: 'intake', kind: 'observation', text: 'The owner was missing.', evidenceIds: ['evidence'] }],
      gaps: [], proposals: [proposal], experiments: experiment ? [experiment] : [],
      followUps: [{ change: 'Require a checklist.', successMeasure: 'Find two omissions.', result: 'met', recommendation: 'keep',
        reason: 'Three omissions were found.', outcomes: [{ id: 'previous-outcome', at: 0, text: 'Reviewers found three omissions.' }] }] } }
    if (action?.action === 'experiment') {
      expect(input.archiveId).toBe('sandbox-archive')
      expect(action).toMatchObject({ ...proposal, successMeasure: 'Zero reopened plans out of five.', reviewId: 'saved-review' })
      experiment = { ...action, at: 0, outcomes: [] }
      result = { saved: action.id }
    }
    if (action?.action === 'outcome') {
      if (!experiment) throw new Error('Experiment must be saved first')
      expect(action.experimentId).toBe(experiment.id)
      experiment.outcomes.push({ id: action.id, at: 0, text: action.text })
      result = { saved: action.id }
    }
    return { value: { exitCode: 0, stdout: JSON.stringify({ ...result, coverage, archiveId: 'sandbox-archive' }),
      stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.command.run({ command: 'historian:open', args: '', origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 } })
  const ui = await $.ui.mount(historyPane)
  await clock.advance(1)
  await ui.press({ key: 'Process Review' })
  await ui.press({ key: 'saved-review' })
  expect(await ui.find({ type: 'Text', text: 'Require a checklist. · met · keep' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Reviewers found three omissions/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'The owner was missing.' })).toBeDefined()
  await ui.press({ key: 'finding-0-evidence-0' })
  expect(await ui.find({ type: 'Text', text: 'Plan reopened.' })).toBeDefined()
  await ui.press({ key: 'back' })
  await clock.advance(50)
  await ui.press({ key: 'proposal-0' })
  await ui.input({ key: 'success-measure', text: 'Zero reopened plans out of five.' })
  await ui.press({ key: 'save-experiment' })
  expect(await ui.find({ type: 'Text', text: 'Awaiting outcome' })).toBeDefined()
  if (!experiment) throw new Error('Expected a saved experiment')
  await ui.press({ key: 'outcome-' + experiment.id })
  await ui.input({ key: 'outcome-text', text: 'One plan reopened.' })
  expect(await ui.find({ type: 'Text', text: /One plan reopened/ })).toBeDefined()
  await ui.unmount()
})
