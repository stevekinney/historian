import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { openArchive } from '../source/archive'
import { resolveProject } from '../source/project-identity'
import type { RecordData } from '../source/record-artifact'

const sessionId = '5e55105e-0000-4000-8000-000000000001'
const secret = 'sk-ant-abcdefghijklmnopqrstuv'
const publication = z.object({ path: z.string(), manifestId: z.string().regex(/^[a-f0-9]{64}$/) })

/** A project built over 120 requests, with one of every milestone and obstacle the exports report. */
function fixture() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'historian-record-')))
  const projectRoot = join(directory, 'project')
  const store = join(directory, 'host-store')
  mkdirSync(projectRoot)
  mkdirSync(store)
  let clock = Date.parse('2026-11-30T09:00:00Z')
  const lines: object[] = []
  const context = () => ({ timestamp: new Date(clock += 60_000).toISOString(), cwd: projectRoot, gitBranch: 'main', sessionId })
  const say = (uuid: string, text: string, kind = 'human') => lines.push({ type: 'user', uuid, ...context(), origin: { kind }, message: { role: 'user', content: text } })
  const call = (id: string, name: string, input: object, output: unknown, block: object = {}, extra: object = {}) => {
    lines.push({ type: 'assistant', uuid: 'a-' + id, ...context(), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } })
    lines.push({ type: 'user', uuid: 'r-' + id, ...context(), toolUseResult: output, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: typeof output === 'string' ? output : '', ...block }] }, ...extra })
  }
  const ok = (stdout = '') => ({ stdout, stderr: '', interrupted: false })
  const edit = (id: string) => call(id, 'Edit', { file_path: projectRoot + '/src/booking.ts', old_string: 'a', new_string: 'b' },
    { filePath: projectRoot + '/src/booking.ts', structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }] })

  say('p1', `Build the <b>booking</b> page & don't skip "tests".`)
  edit('toolu_edit1')
  call('toolu_fail1', 'Bash', { command: 'bun test tests/booking.test.ts' }, 'Error: Exit code 1', { is_error: true, content: 'Error: Exit code 1\n3 fail' })
  call('toolu_fail2', 'Bash', { command: 'bun test tests/booking.test.ts' }, 'Error: Exit code 1', { is_error: true, content: 'Error: Exit code 1\n1 fail' })
  call('toolu_secret', 'Bash', { command: `cat ${homedir()}/notes.txt && curl -H "Authorization: Bearer ${secret}" https://example.invalid` }, ok('fetched'))
  call('toolu_ask', 'AskUserQuestion', { questions: [{ question: 'Which database?', options: [{ label: 'SQLite' }] }] }, { questions: [{ question: 'Which database?' }], answers: { 'Which database?': 'SQLite' } })
  call('toolu_commit', 'Bash', { command: 'git commit -m "Add the booking page"' }, ok('[main 3c6c2a8] Add the booking page\n 1 file changed'))
  lines.push({ type: 'assistant', uuid: 'reply1', ...context(), message: { role: 'assistant', content: [{ type: 'text', text: 'The booking page is in place.' }] } })
  say('n1', '<task-notification>done</task-notification>', 'task-notification')
  say('p2', 'Now open the pull request.')
  edit('toolu_edit2')
  lines.push({ type: 'pr-link', sessionId, prNumber: 7, prUrl: 'https://example.invalid/acme/app/pull/7', prRepository: 'acme/app', timestamp: new Date(clock += 60_000).toISOString() })
  call('toolu_denied', 'Bash', { command: 'rm -rf build', description: 'Remove the build folder' }, 'Permission denied', { is_error: true }, { permissionDecision: { decision: 'reject' } })
  call('toolu_running', 'Bash', { command: 'bun run build', description: 'Build the site' }, ok())
  lines.push({ type: 'user', uuid: 'stop1', ...context(), message: { role: 'user', content: '[Request interrupted by user]' } })
  say('p3', 'Stop building. Merge it instead.')
  edit('toolu_edit3')
  call('toolu_merge', 'Bash', { command: 'gh pr merge 7 --squash', description: 'Merge the pull request' }, ok('Merged'))
  for (let index = 0; index < 120; index++) say('more' + index, 'Follow-up request ' + index)
  writeFileSync(join(store, sessionId + '.jsonl'), lines.map(line => JSON.stringify(line)).join('\n') + '\n')

  const archive = openArchive(join(directory, 'archive'), resolveProject(projectRoot))
  archive.backfill(store, 'claude')
  const bind = (operation: 'generate_artifact' | 'record_note' | 'search_events') => archive.bind({ projectRoot, sessionId: 'reader', toolUseId: crypto.randomUUID(), operation })
  const note = archive.record('record_note', bind('record_note'), 'Decided to keep bookings in SQLite.')
  function publish(selection: Record<string, unknown>) {
    const output = publication.parse(archive.artifact(bind('generate_artifact'), selection))
    const read = (name: string) => readFileSync(join(output.path, name), 'utf8')
    const data: RecordData = JSON.parse(read('history.json'))
    return { ...output, data, markdown: read('history.md'), html: read('index.html'), everything: readdirSync(output.path).map(read).join('\n') }
  }
  const count = (filters: object) => {
    let total = 0
    for (let after: string | undefined, more = true; more; more = after !== undefined) {
      const page = z.object({ matches: z.array(z.unknown()), next: z.string().nullable() }).parse(archive.read('search_events', bind('search_events'), { ...filters, limit: 500, after }))
      total += page.matches.length
      after = page.next ?? undefined
    }
    return total
  }
  return { directory, projectRoot, archive, note, bind, publish, count, id: (key: string) => sessionId + ':' + key }
}

test('the guide has one step for every request, citing its commands, changes and commits', () => {
  const { directory, archive, publish, count, id } = fixture()
  try {
    const guide = publish({ kind: 'guide' })
    // F14: all 123 requests, far past the old limit of 100, each exactly once, and no notification among them.
    expect(guide.data.steps).toHaveLength(123)
    expect(new Set(guide.data.steps.map(step => step.id)).size).toBe(123)
    expect(guide.data.steps.map(step => step.id)).not.toContain(id('n1'))
    expect(guide.markdown.match(/Follow-up request 119/g)).toHaveLength(2)
    expect(guide.everything).not.toContain('Selection limit')

    // R21: the first step cites what it describes.
    const [first, second, third] = guide.data.steps
    expect(first).toMatchObject({
      id: id('p1'), counts: { commands: 4, changes: 1, otherTools: 0, subagents: 0, failures: 2 },
      files: [{ path: 'src/booking.ts', changes: 1, first: id('toolu_edit1') }],
      commits: [{ id: id('toolu_commit:commit:3c6c2a8'), commit: '3c6c2a8', title: 'Add the booking page', branch: 'main' }],
      questions: [{ id: id('toolu_ask'), question: 'Which database?', answer: 'SQLite' }],
      result: { id: id('reply1'), title: 'The booking page is in place.' },
    })
    expect(first?.commands.map(command => command.id)).toEqual([id('toolu_fail1'), id('toolu_fail2'), id('toolu_secret'), id('toolu_commit')])
    expect(first?.failures).toMatchObject([{ id: id('toolu_fail1'), error: 'Error: Exit code 1' }, { id: id('toolu_fail2') }])
    expect(second).toMatchObject({ id: id('p2'), pullRequests: [{ title: 'acme/app#7' }] })
    expect(third).toMatchObject({ id: id('p3'), counts: { commands: 1, changes: 1 } })
    for (const cited of [id('toolu_fail1'), id('toolu_edit1'), id('toolu_commit:commit:3c6c2a8')]) expect(guide.markdown).toContain('`' + cited + '`')

    // F15: Markdown holds these characters itself, so none arrives as an HTML entity.
    expect(guide.markdown).toContain(String.raw`Build the \<b\>booking\</b\> page \& don't skip "tests".`)
    expect(guide.markdown).not.toMatch(/&(?:#\d+|amp|lt|gt|quot);/)
    expect(guide.html).toContain('Build the &lt;b&gt;booking&lt;/b&gt; page &amp; don&#39;t skip')

    // The counts in an export are the counts in the index.
    expect(guide.data.counts).toMatchObject({
      events: count({}), requests: count({ kind: 'prompt', actor: 'human' }), commands: count({ kind: 'command' }), changes: count({ kind: 'edit' }),
      commits: 1, pullRequests: 1, questions: 1, failures: count({ outcome: 'error' }), denied: 1, interruptions: 1, notes: 1, steps: 123,
    })
  } finally {
    archive.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the timeline marks commits, pull requests, merges, notes and failures, each linked to its event', () => {
  const { directory, archive, note, publish, id } = fixture()
  try {
    const timeline = publish({ kind: 'timeline' })
    // F16
    expect(timeline.data.milestones.map(mark => [mark.type, mark.id])).toEqual([
      ['failure', id('toolu_fail1')], ['failure', id('toolu_fail2')], ['commit', id('toolu_commit:commit:3c6c2a8')],
      ['pull request', id('pull-request:https://example.invalid/acme/app/pull/7')], ['merge', id('toolu_merge')], ['note', note.id],
    ])
    for (const mark of timeline.data.milestones) {
      const anchor = 'e-' + mark.id.replace(/[^\w-]/g, '-')
      expect(timeline.html).toContain(`href="#${anchor}"`)
      expect(timeline.html).toContain(`<tr id="${anchor}">`)
      expect(timeline.markdown).toContain('`' + mark.id + '`')
    }
    expect(timeline.html).toContain('<svg class="chart"')
    expect(timeline.markdown).toContain('3c6c2a8 Add the booking page')
    expect(timeline.html).not.toContain('<script')
    // Every link inside a bundle lands on something in it.
    for (const kind of ['timeline', 'guide', 'obstacles']) {
      const { html } = publish({ kind })
      const targets = new Set([...html.matchAll(/ id="([^"]+)"/g)].map(match => match[1]))
      expect([...html.matchAll(/href="#([^"]+)"/g)].map(match => match[1]).filter(target => !targets.has(target))).toEqual([])
    }
  } finally {
    archive.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the obstacle review counts failures, repeats, rework, interruptions and denials, with citations', () => {
  const { directory, archive, publish, id } = fixture()
  try {
    const { data, markdown } = publish({ kind: 'obstacles' })
    // R21
    expect(data.obstacles.failures).toMatchObject([{ count: 2, tool: 'Bash', label: 'Exit code 1 from bun test', examples: [id('toolu_fail1'), id('toolu_fail2')] }])
    expect(data.obstacles.repeatedFailures).toMatchObject([{ count: 2, label: 'bun test tests/booking.test.ts' }])
    expect(data.obstacles.reworkedFiles).toMatchObject([{ path: 'src/booking.ts', steps: 3, changes: 3 }])
    expect(data.obstacles.hardestSteps).toMatchObject([{ id: id('p1'), failures: 2 }])
    expect(data.obstacles.interruptions).toMatchObject([{ id: id('stop1'), during: 'Build the site', next: 'Stop building. Merge it instead.' }])
    expect(data.obstacles.denied).toMatchObject([{ id: id('toolu_denied'), title: 'Remove the build folder' }])
    for (const heading of ['## Failures by cause (2)', '## Commands that failed more than once (1)', '## Files reworked (1)', '## Interruptions (1)', '## Denied actions (1)']) {
      expect(markdown).toContain(heading)
    }
    expect(markdown).toContain('`' + id('stop1') + '`')
  } finally {
    archive.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('an export carries no secret or home directory, narrows to its selection, previews without writing, and replays', () => {
  const { directory, archive, bind, publish } = fixture()
  try {
    const exports = join(directory, 'archive', 'projects')
    const preview = archive.artifact(bind('generate_artifact'), { kind: 'guide', preview: true })
    expect(preview).toMatchObject({ counts: { steps: 123, commits: 1 }, images: 0 })
    expect(readdirSync(exports).some(archiveId => existsSync(join(exports, archiveId, 'exports')))).toBe(false)

    // R05: the archive holds the command verbatim. Nothing published does.
    for (const kind of ['timeline', 'guide', 'obstacles']) {
      const bundle = publish({ kind })
      expect(bundle.everything).not.toContain(secret)
      expect(bundle.everything).not.toContain(homedir())
      expect(publish({ kind }).manifestId).toBe(bundle.manifestId)
      expect(publication.parse(archive.artifact(bind('generate_artifact'), { snapshot: bundle.manifestId }))).toMatchObject({ manifestId: bundle.manifestId })
    }
    expect(publish({ kind: 'guide' }).everything).toContain('~/notes.txt')

    const start = Date.parse('2026-11-30T09:00:00Z')
    const early = publish({ kind: 'guide', to: start + 15 * 60_000 })
    expect(early.data.steps.map(step => step.request)).toEqual([`Build the <b>booking</b> page & don't skip "tests".`])
    expect(publish({ kind: 'guide', session: 'another-session' }).data.counts.events).toBe(0)
    expect(publish({ kind: 'obstacles', branch: 'main' }).data.counts.failures).toBe(2)
  } finally {
    archive.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a changed file is one file however it was reached, a failed edit changes nothing, and notes follow the selection', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'historian-record-files-')))
  const projectRoot = join(directory, 'project')
  const store = join(directory, 'host-store')
  const codexStore = join(directory, 'codex-store')
  for (const folder of [join(projectRoot, 'src'), store, codexStore]) mkdirSync(folder, { recursive: true })
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', '-C', projectRoot, '-c', 'user.name=Historian', '-c', 'user.email=historian@example.invalid', ...args], {
      env: { ...process.env, GIT_CONFIG_COUNT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, stdout: 'pipe', stderr: 'pipe',
    })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  }
  git('init', '--initial-branch=trunk')
  git('commit', '--allow-empty', '-m', 'Fixture')
  let clock = Date.parse('2026-11-30T09:00:00Z')
  const stamp = () => new Date(clock += 60_000).toISOString()
  const lines: object[] = []
  const say = (uuid: string, text: string) => lines.push({ type: 'user', uuid, timestamp: stamp(), cwd: projectRoot, gitBranch: 'trunk', sessionId, origin: { kind: 'human' }, message: { role: 'user', content: text } })
  const edit = (id: string, path: string, cwd: string, failed = false) => {
    lines.push({ type: 'assistant', uuid: 'a-' + id, timestamp: stamp(), cwd, gitBranch: 'trunk', sessionId, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: path, old_string: 'a', new_string: 'b' } }] } })
    lines.push({ type: 'user', uuid: 'r-' + id, timestamp: stamp(), cwd, gitBranch: 'trunk', sessionId, toolUseResult: failed ? 'Error: String to replace not found' : { filePath: path, structuredPatch: [] },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: failed ? 'Error: String to replace not found' : '', ...(failed ? { is_error: true } : {}) }] } })
  }
  const item = join(projectRoot, 'src', 'item.ts')
  say('p1', 'First change.')
  edit('e1', item, projectRoot)
  say('p2', 'Second change, from the source folder.')
  edit('e2', item, join(projectRoot, 'src'))
  for (const round of [3, 4, 5]) {
    say('p' + round, 'Try the other file, round ' + round + '.')
    edit('f' + round, join(projectRoot, 'src', 'other.ts'), projectRoot, true)
  }
  // One file changed in the main checkout, at a linked worktree's root and from a folder inside that worktree.
  const linked = join(directory, 'linked')
  git('worktree', 'add', '-q', linked)
  mkdirSync(join(linked, 'src'))
  say('p6', 'Change the shared file here.')
  edit('g1', join(projectRoot, 'src', 'shared.ts'), projectRoot)
  say('p7', 'Change it in the worktree.')
  edit('g2', join(linked, 'src', 'shared.ts'), linked)
  say('p8', 'Change it again, from the worktree source folder.')
  edit('g3', join(linked, 'src', 'shared.ts'), join(linked, 'src'))
  writeFileSync(join(store, sessionId + '.jsonl'), lines.map(line => JSON.stringify(line)).join('\n') + '\n')
  // A Codex session changes the same file a third time, in a patch that also adds a second file after a long first one.
  writeFileSync(join(codexStore, 'rollout-2026-11-30T12-00-00-codex-one.jsonl'), [
    { timestamp: stamp(), type: 'session_meta', payload: { id: 'codex-one', cwd: projectRoot } },
    { timestamp: stamp(), type: 'response_item', payload: { type: 'message', role: 'user', id: 'u1', content: [{ type: 'input_text', text: 'Patch it once more.' }] } },
    { timestamp: stamp(), type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call_patch', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/item.ts\n-b\n+c\n' + '+a long line of the change\n'.repeat(400) + '*** Add File: docs/notes.md\n+hello\n*** End Patch' } },
    { timestamp: stamp(), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_patch', output: 'Exit code: 0\nOutput:\nSuccess' } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n')

  const archive = openArchive(join(directory, 'archive'), resolveProject(projectRoot))
  try {
    archive.backfill(store, 'claude')
    archive.backfill(codexStore, 'codex')
    const bind = (operation: 'generate_artifact' | 'record_note') => archive.bind({ projectRoot, sessionId: 'reader', toolUseId: crypto.randomUUID(), operation })
    archive.record('record_note', bind('record_note'), 'Keep the item in one file.')
    const publish = (selection: Record<string, unknown>): RecordData =>
      JSON.parse(readFileSync(join(publication.parse(archive.artifact(bind('generate_artifact'), selection)).path, 'history.json'), 'utf8'))

    const review = publish({ kind: 'obstacles' })
    // Three successful changes to one file, from two directories and two hosts, are one reworked file.
    // So are three changes to one file reached through the main checkout and a linked worktree outside it.
    expect(review.obstacles.reworkedFiles.sort((left, right) => left.path.localeCompare(right.path))).toEqual([
      expect.objectContaining({ path: 'src/item.ts', steps: 3, changes: 3 }),
      expect.objectContaining({ path: 'src/shared.ts', steps: 3, changes: 3 }),
    ])
    expect(review.counts).toMatchObject({ changes: 6, failures: 3 })
    const guide = publish({ kind: 'guide' })
    expect(guide.steps.find(step => step.request === 'Patch it once more.')?.files.map(file => file.path).sort()).toEqual(['docs/notes.md', 'src/item.ts'])
    expect(guide.steps.filter(step => step.request.startsWith('Try the other file')).flatMap(step => step.files)).toEqual([])

    // A second note is recorded in a linked worktree where no session ever ran.
    const quiet = join(directory, 'quiet')
    git('worktree', 'add', '-q', '-b', 'quiet-branch', quiet)
    const elsewhere = openArchive(join(directory, 'archive'), resolveProject(quiet))
    try {
      elsewhere.record('record_note', elsewhere.bind({ projectRoot, sessionId: 'reader', toolUseId: crypto.randomUUID(), operation: 'record_note' }), 'Recorded where nothing else happened.')
    } finally {
      elsewhere.close()
    }
    const notes = (selection: Record<string, unknown>) => publish({ kind: 'timeline', ...selection }).milestones.filter(milestone => milestone.type === 'note').length
    expect(notes({})).toBe(2)
    expect(notes({ repository: projectRoot })).toBe(2)
    expect(notes({ branch: 'trunk' })).toBe(1)
    expect(notes({ branch: 'quiet-branch' })).toBe(1)
    expect(notes({ branch: 'another-branch' })).toBe(0)
    expect(notes({ repository: join(directory, 'another-repository') })).toBe(0)
    // The selection is published, so a repository under the home directory is shortened like every other path.
    expect(publish({ kind: 'timeline', repository: join(homedir(), 'work', 'repository') }).selection.repository).toBe('~/work/repository')
  } finally {
    archive.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
