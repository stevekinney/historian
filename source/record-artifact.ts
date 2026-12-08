import type { Database } from './archive-storage.ts'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, normalize } from 'node:path'
import { z } from 'zod'
import { eachEvent, type RecordedEvent } from './event-index.ts'

export const recordKinds = ['timeline', 'guide', 'obstacles'] as const
export type RecordKind = typeof recordKinds[number]
export const recordSelection = z.object({
  from: z.number().int().nonnegative().optional(), to: z.number().int().nonnegative().optional(),
  session: z.string().min(1).max(256).optional(), repository: z.string().min(1).max(4096).optional(),
  branch: z.string().min(1).max(256).optional(),
})
export type RecordNote = { id: string; at: number; session: string; text: string }

type Cited = { id: string; at: number; kind: string; title: string; outcome: string | null; session: string; agent: string | null; where: string; commit: string | null }
type Milestone = { id: string; at: number; type: 'commit' | 'pull request' | 'merge' | 'note' | 'failure'; title: string; where: string }
type Step = {
  id: string; at: number; end: number; session: string; request: string; where: string[]
  counts: { commands: number; changes: number; otherTools: number; subagents: number; failures: number }
  files: { path: string; changes: number; first: string }[]
  commands: { id: string; title: string; outcome: string | null }[]
  commits: { id: string; commit: string | null; title: string; branch: string | null }[]
  pullRequests: { id: string; title: string }[]
  questions: { id: string; question: string; answer: string | null }[]
  failures: { id: string; title: string; error: string | null }[]
  result: { id: string; title: string } | null
}
type Group = { count: number; label: string; tool: string | null; first: number; last: number; examples: string[] }

/** What each word in an export means, stated in the export so a count can be checked against the record. */
const definitions = {
  step: 'A step is one request a person typed, with everything that happened in that session until their next request. Notifications and messages between agents do not start a step.',
  milestone: 'A milestone is a commit, a pull request the host linked to the session, a successful `gh pr merge` command, a note someone recorded, or a tool call that ended in an error.',
  failure: 'A failure is a tool call the host marked as an error. Failures are grouped by tool and by the first line of the error, with numbers and paths removed. A command that only reported an exit code is grouped by that code and the program it ran.',
  repeat: 'A repeated failure is the same command text failing two or more times.',
  rework: 'A reworked file is one changed in three or more steps.',
  interruption: 'An interruption is a turn the person stopped. It is shown with what was running and what they asked for next.',
  denial: 'A denied action is a tool call the person or a permission rule refused.',
}

const home = homedir()
/** Shortens the home directory, so a shared export never carries the owner's account name. */
function portable(value: string) {
  return home.length > 1 ? value.replaceAll(home, '~') : value
}
function firstLine(value: string, limit = 140) {
  const line = value.split('\n').find(candidate => candidate.trim())?.trim() ?? ''
  return line.length > limit ? line.slice(0, limit - 1) + '…' : line
}
function place(event: RecordedEvent) {
  return [event.repository ? basename(event.repository) : null, event.branch].filter(Boolean).join(' · ')
}
type ChangedFile = { key: string; repository: string | null; path: string }

/** The files an edit event changed. A Codex patch names each file inside the patch, relative to where it ran. */
function editedPaths(event: RecordedEvent) {
  if (event.title !== 'apply_patch') return [event.title]
  return [...event.body.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map(match => (match[1] ?? '').trim()).filter(Boolean)
}

/**
 * Gives a changed file one identity however it was reached: its repository and its path from the repository's root.
 * The same file edited from two directories is one file, and same-named files in two repositories are two.
 */
function changedFile(path: string, event: RecordedEvent): ChangedFile {
  const absolute = isAbsolute(path) || path.startsWith('~') || !event.directory ? path : normalize(join(event.directory, path))
  const root = [event.repository, event.directory].find(candidate => candidate && absolute.startsWith(candidate + '/'))
  const shown = root ? absolute.slice(root.length + 1) : absolute
  const repository = root === event.repository ? event.repository : null
  return { key: (repository ?? '') + '\n' + shown, repository, path: portable(shown) }
}
/** Reduces an error to its shape, so the same failure with a different number or path groups together. */
function signature(event: RecordedEvent, error: string | null) {
  const lines = (error ?? '').replace(/<\/?tool_use_error>/g, '').split('\n').map(line => line.trim()).filter(Boolean)
  const exit = /^(?:error: )?exit code (\d+)$/i.exec(lines[0] ?? '')
  if (exit && event.kind === 'command') {
    // A failed command's output starts with whatever it printed, so the program that failed says more than its first line.
    const words = event.body.replace(/^\s*cd\s+\S+\s*(?:&&|;)\s*/, '').replace(/^(?:\w+=\S*\s+)+/, '').trim().split(/\s+/)
    const program = [words[0] ?? '', /^[a-z][\w:-]*$/.test(words[1] ?? '') ? words[1] : ''].filter(Boolean).join(' ')
    return `Exit code ${exit[1]} from ${program.slice(0, 60) || 'a command'}`
  }
  const line = lines[0] ?? 'No error text'
  return line.replace(/(?:~|\/)[\w@.+-]*(?:\/[\w@.+-]+)+/g, '<path>').replace(/\b[0-9a-f]{7,}\b/g, '<id>').replace(/\d+/g, '#').slice(0, 120)
}

/** Reads the selected record once and derives the timeline, the guide and the obstacle review from it. */
export function buildRecord(database: Database, kind: RecordKind, input: unknown, excludedPaths: readonly string[], notes: RecordNote[]) {
  const selection = recordSelection.parse(input)
  const cited = new Map<string, Cited>()
  const cite = (event: RecordedEvent) => {
    cited.set(event.id, {
      id: event.id, at: event.at, kind: event.kind, title: firstLine(portable(event.title)), outcome: event.outcome,
      session: event.session, agent: event.agent, where: place(event), commit: event.commit,
    })
    return event.id
  }
  const counts = { events: 0, requests: 0, replies: 0, commands: 0, changes: 0, otherTools: 0, subagents: 0, questions: 0, commits: 0, pullRequests: 0, failures: 0, denied: 0, interruptions: 0, compactions: 0, hostFailures: 0 }
  const sessions = new Set<string>()
  const repositories = new Map<string, number>()
  const milestones: Milestone[] = []
  const steps: Step[] = []
  const current = new Map<string, Step>()
  const stepFiles = new Map<Step, Map<string, { changes: number; first: string; file: ChangedFile }>>()
  const stepPlaces = new Map<Step, Set<string>>()
  const failures = new Map<string, Group>()
  const failedCommands = new Map<string, Group>()
  const fileSteps = new Map<string, { steps: Set<string>; changes: number; example: string; file: ChangedFile }>()
  const interruptions: { id: string; at: number; session: string; during: string | null; next: string | null }[] = []
  const awaiting = new Map<string, typeof interruptions[number]>()
  const lastAction = new Map<string, string>()
  const denied: { id: string; at: number; title: string; where: string }[] = []
  const hostFailures: { id: string; at: number; title: string }[] = []
  const hours = new Map<number, { events: number; failures: number }>()
  let first = 0
  let last = 0

  function stepFor(event: RecordedEvent, request?: string) {
    let step = request === undefined ? current.get(event.session) : undefined
    if (!step) {
      step = {
        id: event.id, at: event.at, end: event.at, session: event.session, where: [],
        request: request ?? 'Work recorded before the first request in this selection.',
        counts: { commands: 0, changes: 0, otherTools: 0, subagents: 0, failures: 0 },
        files: [], commands: [], commits: [], pullRequests: [], questions: [], failures: [], result: null,
      }
      steps.push(step)
      current.set(event.session, step)
      stepFiles.set(step, new Map())
      stepPlaces.set(step, new Set())
    }
    return step
  }
  function group(groups: Map<string, Group>, key: string, label: string, event: RecordedEvent) {
    const entry = groups.get(key) ?? { count: 0, label, tool: event.tool, first: event.at, last: event.at, examples: [] }
    entry.count++
    entry.last = event.at
    if (entry.examples.length < 5) entry.examples.push(cite(event))
    groups.set(key, entry)
  }

  for (const event of eachEvent(database, selection, excludedPaths, 6000)) {
    counts.events++
    sessions.add(event.session)
    if (event.repository) repositories.set(event.repository, (repositories.get(event.repository) ?? 0) + 1)
    first ||= event.at
    last = event.at
    const hour = Math.floor(event.at / 3_600_000)
    const bucket = hours.get(hour) ?? { events: 0, failures: 0 }
    bucket.events++
    hours.set(hour, bucket)
    const main = event.agent === null
    const person = event.kind === 'prompt' && event.actor === 'human' && main
    const step = stepFor(event, person ? portable(event.body) : undefined)
    step.end = event.at
    if (event.repository) stepPlaces.get(step)?.add(basename(event.repository))

    if (person) {
      counts.requests++
      cite(event)
      const interrupted = awaiting.get(event.session)
      if (interrupted) {
        interrupted.next = firstLine(portable(event.body), 200)
        awaiting.delete(event.session)
      }
    } else if (event.kind === 'reply') {
      counts.replies++
      if (main) step.result = { id: event.id, title: portable(event.title) }
    } else if (event.kind === 'command') {
      counts.commands++
      step.counts.commands++
      if (step.commands.length < 12) step.commands.push({ id: cite(event), title: firstLine(portable(event.title)), outcome: event.outcome })
      if (event.outcome === 'success' && /\bgh pr merge\b/.test(event.body)) {
        milestones.push({ id: cite(event), at: event.at, type: 'merge', title: firstLine(portable(event.title)), where: place(event) })
      }
    } else if (event.kind === 'edit' && event.outcome === 'success') {
      // An edit that failed, was denied, or never returned changed nothing. It is counted with the failures and denials.
      counts.changes++
      step.counts.changes++
      for (const path of editedPaths(event)) {
        const changed = changedFile(path, event)
        const files = stepFiles.get(step)
        const file = files?.get(changed.key) ?? { changes: 0, first: event.id, file: changed }
        file.changes++
        files?.set(changed.key, file)
        const reworked = fileSteps.get(changed.key) ?? { steps: new Set<string>(), changes: 0, example: event.id, file: changed }
        reworked.steps.add(step.id)
        reworked.changes++
        fileSteps.set(changed.key, reworked)
      }
    } else if (event.kind === 'subagent') {
      counts.subagents++
      step.counts.subagents++
    } else if (event.kind === 'question') {
      counts.questions++
      step.questions.push({ id: cite(event), question: portable(event.title), answer: event.answers ? portable(event.answers) : null })
    } else if (event.kind === 'commit') {
      counts.commits++
      step.commits.push({ id: cite(event), commit: event.commit, title: portable(event.title), branch: event.branch })
      milestones.push({ id: event.id, at: event.at, type: 'commit', title: [event.commit, portable(event.title)].filter(Boolean).join(' '), where: place(event) })
    } else if (event.kind === 'pull_request') {
      counts.pullRequests++
      step.pullRequests.push({ id: cite(event), title: portable(event.title) })
      milestones.push({ id: event.id, at: event.at, type: 'pull request', title: portable(event.title), where: '' })
    } else if (event.kind === 'interruption') {
      counts.interruptions++
      const entry = { id: cite(event), at: event.at, session: event.session, during: lastAction.get(event.session) ?? null, next: null }
      interruptions.push(entry)
      awaiting.set(event.session, entry)
    } else if (event.kind === 'compaction') counts.compactions++
    else if (event.kind === 'failure') {
      counts.hostFailures++
      hostFailures.push({ id: cite(event), at: event.at, title: portable(event.title) })
    } else if (event.kind === 'tool') {
      counts.otherTools++
      step.counts.otherTools++
    }

    if (event.tool && event.kind !== 'commit' && main) lastAction.set(event.session, portable(event.title))
    if (event.outcome === 'error') {
      counts.failures++
      bucket.failures++
      step.counts.failures++
      const error = event.error ? portable(event.error).replace(/<\/?tool_use_error>/g, '') : null
      if (step.failures.length < 5) step.failures.push({ id: cite(event), title: firstLine(portable(event.title)), error: error ? firstLine(error, 200) : null })
      milestones.push({ id: cite(event), at: event.at, type: 'failure', title: firstLine(portable(event.title)), where: place(event) })
      const shape = signature(event, error)
      group(failures, (event.tool ?? event.kind) + '\n' + shape, shape, event)
      if (event.kind === 'command') group(failedCommands, event.body, firstLine(portable(event.body), 200), event)
    } else if (event.outcome === 'denied') {
      counts.denied++
      denied.push({ id: cite(event), at: event.at, title: firstLine(portable(event.title)), where: place(event) })
    }
  }

  for (const note of notes) {
    milestones.push({ id: note.id, at: note.at, type: 'note', title: firstLine(portable(note.text), 200), where: '' })
    cited.set(note.id, { id: note.id, at: note.at, kind: 'note', title: firstLine(portable(note.text), 200), outcome: null, session: note.session, agent: null, where: '', commit: null })
  }
  milestones.sort((earlier, later) => earlier.at - later.at)
  // With more than one repository in the record, a path says which repository it is in.
  const shown = (file: ChangedFile) => repositories.size > 1 && file.repository ? basename(file.repository) + '/' + file.path : file.path
  for (const step of steps) {
    step.where = [...stepPlaces.get(step) ?? []].slice(0, 6)
    step.files = [...stepFiles.get(step)?.values() ?? []].map(({ file, ...entry }) => ({ path: shown(file), ...entry })).sort((one, other) => other.changes - one.changes).slice(0, 20)
  }
  const ranked = (groups: Map<string, Group>, minimum = 1) => [...groups.values()].filter(entry => entry.count >= minimum).sort((one, other) => other.count - one.count || one.first - other.first)
  return {
    // The selection is published with the bundle, so a repository under the owner's home directory is shortened like every other path.
    kind, selection: { ...selection, ...(selection.repository ? { repository: portable(selection.repository) } : {}) }, range: { first, last }, counts: { ...counts, sessions: sessions.size, steps: steps.length, notes: notes.length },
    repositories: [...repositories].map(([repository, events]) => ({ repository: portable(repository), events })).sort((one, other) => other.events - one.events),
    definitions, milestones, steps,
    obstacles: {
      failures: ranked(failures),
      repeatedFailures: ranked(failedCommands, 2),
      reworkedFiles: [...fileSteps.values()].filter(file => file.steps.size >= 3)
        .map(file => ({ path: shown(file.file), steps: file.steps.size, changes: file.changes, example: file.example }))
        .sort((one, other) => other.steps - one.steps || other.changes - one.changes).slice(0, 40),
      hardestSteps: steps.filter(step => step.counts.failures > 0).sort((one, other) => other.counts.failures - one.counts.failures).slice(0, 10)
        .map(step => ({ id: step.id, at: step.at, request: firstLine(step.request, 200), failures: step.counts.failures })),
      interruptions, denied, hostFailures,
    },
    activity: [...hours].map(([hour, bucket]) => ({ hour: hour * 3_600_000, ...bucket })),
    cited: [...cited.values()].sort((one, other) => one.at - other.at),
  }
}
export type RecordData = ReturnType<typeof buildRecord>

function html(value: string) {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? '')
}
/** Escapes with backslashes, which Markdown reads as the character itself, so no HTML entity appears in the text. */
export function markdownText(value: string) {
  return value.replace(/\s+/g, ' ').replace(/[\\\x60*_[\]#~!|<>&]/g, '\\$&')
}
function code(value: string) {
  const text = value.replace(/\s+/g, ' ')
  const fence = '\x60'.repeat(Math.max(1, ...[...text.matchAll(/\x60+/g)].map(match => match[0].length + 1)))
  return fence + (text.startsWith('\x60') || text.endsWith('\x60') ? ' ' + text + ' ' : text) + fence
}
const stamp = (at: number) => new Date(at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
const day = (at: number) => new Date(at).toISOString().slice(0, 10)
const clock = (at: number) => new Date(at).toISOString().slice(11, 16)
function byDay<T extends { at: number }>(rows: T[]) {
  const days = new Map<string, T[]>()
  for (const row of rows) days.set(day(row.at), [...days.get(day(row.at)) ?? [], row])
  return [...days]
}
const titles: Record<RecordKind, string> = { timeline: 'Project timeline', guide: 'How this was built', obstacles: 'Obstacle review' }
const anchor = (id: string) => 'e-' + id.replace(/[^\w-]/g, '-')

function summaryLine(data: RecordData) {
  const { counts, range } = data
  if (!counts.events) return 'No events matched this selection.'
  return `${stamp(range.first)} to ${stamp(range.last)}. ${counts.events} events in ${counts.sessions} sessions: ${counts.requests} requests, ` +
    `${counts.commands} commands, ${counts.changes} changes, ${counts.commits} commits, ${counts.pullRequests} pull requests, ${counts.failures} failures.`
}

function timelineMarkdown(data: RecordData) {
  const lines = [data.definitions.milestone]
  for (const [date, rows] of byDay(data.milestones)) {
    lines.push(`## ${date}`)
    const failed = rows.filter(row => row.type === 'failure')
    const reached = rows.filter(row => row.type !== 'failure')
    if (reached.length) lines.push(reached.map(row => `- ${clock(row.at)} · ${row.type} · ${markdownText(row.title)}${row.where ? ' · ' + markdownText(row.where) : ''} · ${code(row.id)}`).join('\n'))
    if (failed.length) lines.push(`Failures (${failed.length}): ${failed.map(row => code(row.id)).join(', ')}`)
  }
  return lines
}
function guideMarkdown(data: RecordData) {
  const lines = [data.definitions.step]
  for (const [date, steps] of byDay(data.steps)) {
    lines.push(`## ${date}`)
    for (const step of steps) {
      lines.push(`### ${clock(step.at)} · ${markdownText(firstLine(step.request, 90))}`)
      lines.push(step.request.split('\n').map(line => '> ' + markdownText(line)).join('\n'))
      const { counts } = step
      lines.push(`${counts.commands} commands, ${counts.changes} changes to ${step.files.length} files, ${counts.otherTools} other tool calls, ${counts.subagents} subagents, ${counts.failures} failures.` +
        (step.where.length ? ' In ' + step.where.map(markdownText).join(', ') + '.' : '') + ` Request ${code(step.id)}.`)
      if (step.questions.length) lines.push('Questions asked:\n\n' + step.questions.map(item => `- ${markdownText(item.question)} → ${markdownText(item.answer ?? 'No answer recorded')} · ${code(item.id)}`).join('\n'))
      if (step.files.length) lines.push('Files changed:\n\n' + step.files.map(file => `- ${code(file.path)} · ${file.changes} ${file.changes === 1 ? 'change' : 'changes'} · ${code(file.first)}`).join('\n'))
      if (step.commands.length) {
        lines.push(`Commands${counts.commands > step.commands.length ? ` (first ${step.commands.length} of ${counts.commands})` : ''}:\n\n` +
          step.commands.map(command => `- ${markdownText(command.title)}${command.outcome === 'success' ? '' : ' · ' + command.outcome} · ${code(command.id)}`).join('\n'))
      }
      if (step.failures.length) lines.push('What went wrong:\n\n' + step.failures.map(failure => `- ${markdownText(failure.title)}${failure.error ? ': ' + markdownText(failure.error) : ''} · ${code(failure.id)}`).join('\n'))
      if (step.commits.length) lines.push('Commits:\n\n' + step.commits.map(commit => `- ${code(commit.commit ?? 'ID not printed')} ${markdownText(commit.title)}${commit.branch ? ' · ' + markdownText(commit.branch) : ''} · ${code(commit.id)}`).join('\n'))
      if (step.pullRequests.length) lines.push('Pull requests:\n\n' + step.pullRequests.map(pull => `- ${markdownText(pull.title)} · ${code(pull.id)}`).join('\n'))
      if (step.result) lines.push(`Ended with: ${markdownText(step.result.title)} · ${code(step.result.id)}`)
    }
  }
  return lines
}
function obstacleMarkdown(data: RecordData) {
  const { obstacles, definitions: meaning, counts } = data
  const examples = (ids: string[]) => ids.map(code).join(', ')
  const lines: string[] = []
  const shown = 40
  lines.push(`## Failures by cause (${counts.failures})`, meaning.failure)
  if (obstacles.failures.length) {
    lines.push(['| Count | Tool | What failed | First | Last | Examples |', '| --- | --- | --- | --- | --- | --- |',
      ...obstacles.failures.slice(0, shown).map(row => `| ${row.count} | ${markdownText(row.tool ?? '')} | ${markdownText(row.label)} | ${stamp(row.first)} | ${stamp(row.last)} | ${examples(row.examples.slice(0, 3))} |`)].join('\n'))
    if (obstacles.failures.length > shown) lines.push(`${obstacles.failures.length - shown} more causes, each seen ${obstacles.failures[shown]?.count === 1 ? 'once' : 'less often'}, are in \x60history.json\x60.`)
  }
  lines.push(`## Commands that failed more than once (${obstacles.repeatedFailures.length})`, meaning.repeat)
  if (obstacles.repeatedFailures.length) lines.push(obstacles.repeatedFailures.map(row => `- ${row.count} times · ${code(row.label)} · ${examples(row.examples)}`).join('\n'))
  lines.push(`## Files reworked (${obstacles.reworkedFiles.length})`, meaning.rework)
  if (obstacles.reworkedFiles.length) lines.push(obstacles.reworkedFiles.map(row => `- ${code(row.path)} · ${row.steps} steps, ${row.changes} changes · ${code(row.example)}`).join('\n'))
  lines.push(`## Steps with the most failures (${obstacles.hardestSteps.length})`)
  if (obstacles.hardestSteps.length) lines.push(obstacles.hardestSteps.map(row => `- ${row.failures} failures · ${stamp(row.at)} · ${markdownText(row.request)} · ${code(row.id)}`).join('\n'))
  lines.push(`## Interruptions (${counts.interruptions})`, meaning.interruption)
  if (obstacles.interruptions.length) {
    lines.push(obstacles.interruptions.map(row => `- ${stamp(row.at)} · while: ${markdownText(row.during ?? 'nothing recorded')} · then asked: ${markdownText(row.next ?? 'nothing further')} · ${code(row.id)}`).join('\n'))
  }
  lines.push(`## Denied actions (${counts.denied})`, meaning.denial)
  if (obstacles.denied.length) lines.push(obstacles.denied.map(row => `- ${stamp(row.at)} · ${markdownText(row.title)}${row.where ? ' · ' + markdownText(row.where) : ''} · ${code(row.id)}`).join('\n'))
  lines.push(`## Host failures (${counts.hostFailures}) and compactions (${counts.compactions})`)
  if (obstacles.hostFailures.length) lines.push(obstacles.hostFailures.map(row => `- ${stamp(row.at)} · ${markdownText(row.title)} · ${code(row.id)}`).join('\n'))
  return lines
}

const marks: Record<Milestone['type'], { shape: (x: number, y: number) => string; label: string }> = {
  commit: { label: 'Commit', shape: (x, y) => `<circle cx="${x}" cy="${y}" r="5"/>` },
  'pull request': { label: 'Pull request', shape: (x, y) => `<rect x="${x - 5}" y="${y - 5}" width="10" height="10"/>` },
  merge: { label: 'Merge', shape: (x, y) => `<path d="M${x} ${y - 7}L${x + 7} ${y}L${x} ${y + 7}L${x - 7} ${y}Z"/>` },
  note: { label: 'Note', shape: (x, y) => `<path d="M${x - 6} ${y + 5}L${x} ${y - 7}L${x + 6} ${y + 5}Z"/>` },
  failure: { label: 'Failure', shape: (x, y) => `<path d="M${x} ${y - 6}V${y + 6}" fill="none"/>` },
}
/** One row per day, midnight to midnight UTC, with activity as bars and each milestone as a linked mark. */
function timelineChart(data: RecordData) {
  const days = [...new Set([...data.activity.map(bucket => day(bucket.hour)), ...data.milestones.map(row => day(row.at))])].sort()
  if (!days.length) return ''
  const width = 960
  const left = 96
  const row = 56
  const peak = Math.max(1, ...data.activity.map(bucket => bucket.events))
  const x = (at: number) => left + (at % 86_400_000) / 86_400_000 * (width - left - 8)
  const rows = days.map((date, index) => {
    const y = index * row + 40
    const bars = data.activity.filter(bucket => day(bucket.hour) === date).map(bucket =>
      `<rect class="activity" x="${x(bucket.hour).toFixed(1)}" y="${(y + 14 - 22 * bucket.events / peak).toFixed(1)}" width="${((width - left - 8) / 24 - 2).toFixed(1)}" height="${(22 * bucket.events / peak).toFixed(1)}"><title>${bucket.events} events, ${bucket.failures} failures in the hour from ${clock(bucket.hour)}</title></rect>`)
    const points = data.milestones.filter(mark => day(mark.at) === date).map(mark =>
      `<a href="#${anchor(mark.id)}" class="mark ${mark.type.replace(' ', '-')}"><title>${html(clock(mark.at) + ' ' + mark.type + ': ' + mark.title)}</title>${marks[mark.type].shape(Number(x(mark.at).toFixed(1)), y + (mark.type === 'failure' ? 24 : 0))}</a>`)
    return `<text x="0" y="${y + 4}">${date}</text><path class="axis" d="M${left} ${y + 14}H${width - 8}"/>${bars.join('')}${points.join('')}`
  })
  const ticks = [0, 6, 12, 18, 24].map(hour => `<text class="tick" x="${(left + hour / 24 * (width - left - 8)).toFixed(1)}" y="12" text-anchor="${hour === 0 ? 'start' : hour === 24 ? 'end' : 'middle'}">${String(hour).padStart(2, '0')}:00</text>`).join('')
  const legend = Object.values(marks).map((mark, index) => `<g class="mark ${Object.keys(marks)[index]?.replace(' ', '-')}">${mark.shape(8, 8)}</g><text x="20" y="12">${mark.label}</text>`)
    .map((item, index) => `<svg x="${left + index * 130}" y="${days.length * row + 30}" width="130" height="16">${item}</svg>`).join('')
  return `<svg class="chart" viewBox="0 0 ${width} ${days.length * row + 56}" role="img" aria-label="Activity by hour and milestones for each day, in UTC">${ticks}${rows.join('')}${legend}</svg>`
}

function page(data: RecordData, body: string) {
  const title = titles[data.kind]
  const cards = data.cited.map(event => `<tr id="${anchor(event.id)}"><td><time>${stamp(event.at)}</time></td><td>${html(event.kind)}${event.outcome && event.outcome !== 'success' ? ' · ' + html(event.outcome) : ''}</td><td>${html(event.title)}</td><td>${html(event.where)}</td><td><code>${html(event.id)}</code></td></tr>`).join('')
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${title}</title>
<style>
:root{color-scheme:light dark;font:16px/1.55 system-ui,sans-serif;--line:color-mix(in srgb,currentColor 25%,transparent);--soft:color-mix(in srgb,currentColor 12%,transparent);--good:#278347;--bad:#c2410c;--pull:#2563eb;--note:#7456b1}
body{margin:0 auto;max-width:72rem;padding:2rem 1.25rem}h1{font-size:1.9rem;line-height:1.2;margin:0 0 .5rem}h2{margin-top:2.5rem;border-top:1px solid var(--line);padding-top:1.25rem}h3{margin:1.75rem 0 .25rem}
a:focus-visible{outline:3px solid}.lede{max-width:60rem}.meaning{color:color-mix(in srgb,currentColor 70%,transparent);max-width:60rem}
.figures{display:grid;grid-template-columns:repeat(auto-fit,minmax(8.5rem,1fr));gap:.75rem;padding:0;list-style:none}.figures li{border:1px solid var(--line);border-radius:.5rem;padding:.6rem .8rem}.figures b{display:block;font-size:1.5rem}
.chart{display:block;width:100%;height:auto;margin-block:1rem}.chart text{fill:currentColor;font-size:13px}.chart .tick{font-size:11px}.axis{stroke:var(--line)}.activity{fill:var(--soft)}
.mark{stroke:currentColor;stroke-width:1.5}.mark.commit{fill:var(--good);stroke:var(--good)}.mark.pull-request{fill:var(--pull);stroke:var(--pull)}.mark.merge{fill:var(--pull);stroke:var(--pull)}.mark.note{fill:var(--note);stroke:var(--note)}.mark.failure{stroke:var(--bad);stroke-width:2}
.step{border:1px solid var(--line);border-radius:.5rem;padding:1rem 1.25rem;margin-block:1rem}.step blockquote{margin:.5rem 0;padding-left:1rem;border-left:3px solid var(--line);white-space:pre-wrap;overflow-wrap:anywhere}
.step h4{margin:1rem 0 .25rem;font-size:.95rem}.step ul{margin:.25rem 0;padding-left:1.25rem}.tag{font-size:.8rem;border:1px solid var(--line);border-radius:1rem;padding:.05rem .5rem;white-space:nowrap}.tag.bad{border-color:var(--bad);color:var(--bad)}
.scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-size:.9rem}td,th{border-bottom:1px solid var(--line);padding:.4rem .6rem;text-align:left;vertical-align:top}td:first-child{white-space:nowrap}tr:target{background:var(--soft)}
code{font-size:.85em;overflow-wrap:anywhere}time{font-variant-numeric:tabular-nums}li{margin-block:.3rem}
</style>
<header><h1>${title}</h1><p class="lede">${html(summaryLine(data))}</p></header>
<main>${body}
<section id="events"><h2>Events cited</h2><p class="meaning">Open any of these in full with Historian's <code>get_event</code> tool and the ID shown.</p><div class="scroll"><table><thead><tr><th scope="col">When</th><th scope="col">Kind</th><th scope="col">What</th><th scope="col">Where</th><th scope="col">ID</th></tr></thead><tbody>${cards}</tbody></table></div></section>
</main></html>\n`
}

function figures(entries: [string, number][]) {
  return `<ul class="figures">${entries.map(([label, value]) => `<li><b>${value.toLocaleString('en-US')}</b>${html(label)}</li>`).join('')}</ul>`
}
const cite = (id: string, text: string) => `<a href="#${anchor(id)}">${html(text)}</a>`
const list = (items: string[]) => items.length ? `<ul>${items.map(item => `<li>${item}</li>`).join('')}</ul>` : '<p>None in this selection.</p>'

function timelineBody(data: RecordData) {
  const { counts } = data
  const days = byDay(data.milestones).map(([date, rows]) => {
    const failed = rows.filter(row => row.type === 'failure')
    const reached = rows.filter(row => row.type !== 'failure')
    return `<h3>${date}</h3>` + (reached.length ? `<div class="scroll"><table><tbody>${reached.map(row =>
      `<tr><td><time>${clock(row.at)}</time></td><td><span class="tag">${row.type}</span></td><td>${cite(row.id, row.title)}</td><td>${html(row.where)}</td></tr>`).join('')}</tbody></table></div>` : '') +
      (failed.length ? `<p><span class="tag bad">${failed.length} failures</span> ${failed.map(row => cite(row.id, clock(row.at))).join(' ')}</p>` : '')
  }).join('')
  return figures([['commits', counts.commits], ['pull requests', counts.pullRequests], ['notes', counts.notes], ['failures', counts.failures], ['requests', counts.requests], ['sessions', counts.sessions]]) +
    `<section><h2>Activity and milestones</h2><p class="meaning">${html(data.definitions.milestone.replaceAll('\x60', ''))} Bars show events in each hour.</p>${timelineChart(data)}</section>` +
    `<section><h2>Milestones by day</h2>${days || '<p>No milestones in this selection.</p>'}</section>`
}
function guideBody(data: RecordData) {
  const steps = byDay(data.steps).map(([date, rows]) => `<h3>${date}</h3>` + rows.map(step => {
    const { counts } = step
    const part = (heading: string, items: string[]) => items.length ? `<h4>${heading}</h4>${list(items)}` : ''
    return `<article class="step" id="${anchor(step.id)}-step"><p><time>${clock(step.at)}</time> ${step.where.map(where => `<span class="tag">${html(where)}</span>`).join(' ')}</p>
<blockquote>${html(step.request)}</blockquote>
<p>${counts.commands} commands, ${counts.changes} changes to ${step.files.length} files, ${counts.otherTools} other tool calls, ${counts.subagents} subagents${counts.failures ? `, <span class="tag bad">${counts.failures} failures</span>` : ''}. ${cite(step.id, 'Request')}</p>
${part('Questions asked', step.questions.map(item => `${cite(item.id, item.question)} → ${html(item.answer ?? 'No answer recorded')}`))}
${part('Files changed', step.files.map(file => `<code>${html(file.path)}</code> · ${file.changes} ${file.changes === 1 ? 'change' : 'changes'}`))}
${part(counts.commands > step.commands.length ? `Commands (first ${step.commands.length} of ${counts.commands})` : 'Commands', step.commands.map(command => cite(command.id, command.title) + (command.outcome === 'success' ? '' : ` <span class="tag bad">${html(command.outcome ?? 'no result')}</span>`)))}
${part('What went wrong', step.failures.map(failure => cite(failure.id, failure.title) + (failure.error ? ': ' + html(failure.error) : '')))}
${part('Commits', step.commits.map(commit => `<code>${html(commit.commit ?? 'ID not printed')}</code> ${cite(commit.id, commit.title)}${commit.branch ? ' · ' + html(commit.branch) : ''}`))}
${part('Pull requests', step.pullRequests.map(pull => cite(pull.id, pull.title)))}
${step.result ? `<p>Ended with: ${html(step.result.title)}</p>` : ''}</article>`
  }).join('')).join('')
  const { counts } = data
  return figures([['steps', counts.steps], ['commands', counts.commands], ['changes', counts.changes], ['commits', counts.commits], ['questions', counts.questions], ['subagents', counts.subagents]]) +
    `<section><h2>Steps</h2><p class="meaning">${html(data.definitions.step)}</p>${steps || '<p>No steps in this selection.</p>'}</section>`
}
function obstacleBody(data: RecordData) {
  const { obstacles, counts, definitions: meaning } = data
  const examples = (ids: string[]) => ids.map((id, index) => cite(id, String(index + 1))).join(' ')
  const section = (title: string, explanation: string, content: string) => `<section><h2>${html(title)}</h2>${explanation ? `<p class="meaning">${html(explanation.replaceAll('\x60', ''))}</p>` : ''}${content}</section>`
  const failureRows = obstacles.failures.slice(0, 40).map(row => `<tr><td>${row.count}</td><td>${html(row.tool ?? '')}</td><td>${html(row.label)}</td><td><time>${stamp(row.first)}</time></td><td><time>${stamp(row.last)}</time></td><td>${examples(row.examples)}</td></tr>`).join('')
  return figures([['failures', counts.failures], ['kinds of failure', obstacles.failures.length], ['repeated commands', obstacles.repeatedFailures.length], ['reworked files', obstacles.reworkedFiles.length], ['interruptions', counts.interruptions], ['denied actions', counts.denied]]) +
    section(`Failures by cause (${counts.failures})`, meaning.failure, failureRows ? `<div class="scroll"><table><thead><tr><th scope="col">Count</th><th scope="col">Tool</th><th scope="col">What failed</th><th scope="col">First</th><th scope="col">Last</th><th scope="col">Examples</th></tr></thead><tbody>${failureRows}</tbody></table></div>${obstacles.failures.length > 40 ? `<p class="meaning">${obstacles.failures.length - 40} more causes, seen less often, are in history.json.</p>` : ''}` : '<p>None in this selection.</p>') +
    section(`Commands that failed more than once (${obstacles.repeatedFailures.length})`, meaning.repeat, list(obstacles.repeatedFailures.map(row => `${row.count} times · <code>${html(row.label)}</code> · ${examples(row.examples)}`))) +
    section(`Files reworked (${obstacles.reworkedFiles.length})`, meaning.rework, list(obstacles.reworkedFiles.map(row => `<code>${html(row.path)}</code> · ${row.steps} steps, ${row.changes} changes`))) +
    section(`Steps with the most failures (${obstacles.hardestSteps.length})`, '', list(obstacles.hardestSteps.map(row => `${row.failures} failures · <time>${stamp(row.at)}</time> · ${cite(row.id, row.request)}`))) +
    section(`Interruptions (${counts.interruptions})`, meaning.interruption, list(obstacles.interruptions.map(row => `<time>${stamp(row.at)}</time> · while: ${html(row.during ?? 'nothing recorded')} · then asked: ${html(row.next ?? 'nothing further')} · ${cite(row.id, 'event')}`))) +
    section(`Denied actions (${counts.denied})`, meaning.denial, list(obstacles.denied.map(row => `<time>${stamp(row.at)}</time> · ${cite(row.id, row.title)}${row.where ? ' · ' + html(row.where) : ''}`))) +
    section(`Host failures (${counts.hostFailures}) and compactions (${counts.compactions})`, '', list(obstacles.hostFailures.map(row => `<time>${stamp(row.at)}</time> · ${cite(row.id, row.title)}`)))
}

/** Renders the three files of a bundle. The same record always renders the same bytes. */
export function renderRecord(data: RecordData) {
  const sections = data.kind === 'timeline' ? timelineMarkdown(data) : data.kind === 'guide' ? guideMarkdown(data) : obstacleMarkdown(data)
  const body = data.kind === 'timeline' ? timelineBody(data) : data.kind === 'guide' ? guideBody(data) : obstacleBody(data)
  return {
    'history.md': [`# ${titles[data.kind]}`, summaryLine(data), ...sections].join('\n\n') + '\n',
    'index.html': page(data, body),
    'history.json': JSON.stringify(data, null, 2) + '\n',
  }
}
