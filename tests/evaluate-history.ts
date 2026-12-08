import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { openArchive } from '../source/archive'
import { captureBatch } from '../source/capture-record'
import { extractedHistory } from '../source/decision-evidence'
import { resolveProject } from '../source/project-identity'
import { corpusVersion, evaluateCase, historyCorpus, type CorpusCase } from './history-corpus'

// Records the corpus as five sessions, then asks a live session to record their decisions the way a reader would:
// through the decision map skill and the `record_decisions` tool. Historian itself sends no model request.
// One more session exists only as a preserved transcript, so its decisions can only be found with `search_events`
// and cited by event ID, including the answer a person gave to a question.
assert(process.env.ANTHROPIC_API_KEY, 'Run with the Anthropic API credential wrapper.')
const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'historian-corpus-')))
const project = join(fixture, 'project')
const linked = join(fixture, 'review')
const directory = join(fixture, 'archives')
mkdirSync(project)
const environment = {
  ...process.env, CLAUDE_CONFIG_DIR: join(fixture, 'configuration'),
  HISTORIAN_DATA_DIRECTORY: directory, ENABLE_TOOL_SEARCH: 'false',
  GIT_CONFIG_COUNT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
}

/** The text of a tool result, which the host gives either as a string or as text parts. */
function resultText(block: { content?: unknown }) {
  return typeof block.content === 'string' ? block.content
    : Array.isArray(block.content) ? block.content.map(part => typeof part?.text === 'string' ? part.text : '').join('') : ''
}

function run(command: string[]) {
  const result = Bun.spawnSync(command, { cwd: project, env: environment, stderr: 'pipe', stdout: 'pipe' })
  assert.equal(result.exitCode, 0, result.stderr.toString().slice(-1000))
  return result.stdout.toString().trim()
}

run(['git', 'init', '--initial-branch=trunk'])
run(['git', '-c', 'user.name=Historian', '-c', 'user.email=historian@example.invalid', 'commit', '--allow-empty', '-m', 'Corpus'])
run(['git', 'worktree', 'add', '-b', 'review', linked])

const archive = openArchive(directory, resolveProject(project))
const subarchive = openArchive(directory, resolveProject(linked))
const report = join(fixture, 'evaluation.json')
const receipt = join(fixture, 'session.jsonl')
try {
  for (const scenario of historyCorpus) {
    const timestamp = Date.now()
    for (const [index, source] of scenario.sources.entries()) {
      const root = source.lane === 'linked' ? linked : project
      const target = source.lane === 'linked' ? subarchive : archive
      const evidence = captureBatch.parse({ events: [{
        projectRoot: root, sessionId: scenario.name, sourceId: source.key,
        actor: source.actor ?? 'user', observedAt: timestamp + index, sequence: index + 1,
        agentId: source.agentId, text: source.text,
        kind: index === scenario.sources.length - 1 ? 'turn.complete' : 'turn.start',
        outcome: index === scenario.sources.length - 1 ? 'completed' : undefined,
      }] })
      assert.equal(target.capture(evidence.events), 1)
    }
  }
  const transcriptSession = randomUUID()
  // Its own decisions, so the session cannot treat them as ones the record sessions already hold.
  const reversed: CorpusCase = {
    name: 'transcript-only-session',
    sources: [
      { key: 'redis', text: 'We chose Redis for the session cache because lookups must stay under five milliseconds.' },
      { key: 'memcached', text: 'We decided to adopt Memcached instead of Redis because the hosting plan has no persistent disk. Memcached supersedes that Redis decision.' },
    ],
    required: [
      { source: 'redis', subject: /Redis/i, status: 'adopted' },
      { source: 'memcached', subject: /Memcached/i, status: 'adopted' },
    ],
    edges: [{ from: 'memcached', to: 'redis', type: 'supersedes' }],
  }
  const host = join(fixture, 'host-store')
  mkdirSync(host)
  const started = Date.now()
  const line = (uuid: string, type: 'user' | 'assistant', content: unknown, index: number) => ({
    type, uuid, sessionId: transcriptSession, cwd: project, gitBranch: 'trunk', timestamp: new Date(started + index * 1000).toISOString(),
    message: { role: type, content }, ...(type === 'user' && typeof content === 'string' ? { origin: { kind: 'human' } } : {}),
  })
  const question = 'Which export format should the archive ship first?'
  const answer = 'Markdown first, because reviewers read it in pull requests'
  writeFileSync(join(host, transcriptSession + '.jsonl'), [
    ...reversed.sources.flatMap((source, index) => [line(source.key, 'user', source.text, index * 2), line(source.key + '-reply', 'assistant', [{ type: 'text', text: 'Noted.' }], index * 2 + 1)]),
    line('ask', 'assistant', [{ type: 'tool_use', id: 'toolu_format', name: 'AskUserQuestion', input: { questions: [{ question, options: [{ label: 'Markdown' }, { label: 'HTML' }] }] } }], 20),
    { ...line('answer', 'user', [{ type: 'tool_result', tool_use_id: 'toolu_format', content: '' }], 21), toolUseResult: { questions: [{ question }], answers: { [question]: answer } } },
  ].map(item => JSON.stringify(item)).join('\n') + '\n')
  assert.equal(archive.backfill(host).indexed.events > 0, true)
  const tool = 'mcp__plugin_historian_historian__'
  const prompt = '/historian:decision-map Record the decisions for these sessions and stop before any export: ' +
    [...historyCorpus.map(scenario => scenario.name), transcriptSession].join(', ') + '. Use each name as the session filter. ' +
    'Make one record_decisions call for each session that holds a decision or a trial, and none for routine work.'
  const session = Bun.spawnSync(['claude', '-p', prompt, '--model', 'haiku', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'dontAsk', '--tools', '', '--allowedTools', ['search_history', 'get_history', 'search_events', 'get_event', 'record_decisions'].map(name => tool + name).join(','),
    '--plugin-dir', resolve('plugin')], { cwd: project, env: environment, stdout: 'pipe', stderr: 'pipe', timeout: 420_000 })
  writeFileSync(receipt, session.stdout.toString())
  assert.equal(session.exitCode, 0, session.stderr.toString().slice(-1000))
  const lines = session.stdout.toString().trim().split('\n').map(line => JSON.parse(line))
  const calls = lines.filter(line => line.type === 'assistant').flatMap(line => line.message?.content ?? [])
    .filter(block => block.type === 'tool_use' && block.name === tool + 'record_decisions')
  const rejected = lines.filter(line => line.type === 'user').flatMap(line => Array.isArray(line.message?.content) ? line.message.content : [])
    .filter(block => block.type === 'tool_result' && /"code":"historian_/.test(resultText(block)))

  const all = archive.history()
  const decisions = z.array(z.object({ result: extractedHistory, source: z.object({ ids: z.array(z.string()) }) })).parse(archive.decisions())
  const output: { situation: string; failures: string[] }[] = []
  for (const scenario of historyCorpus) {
    const observed = all.filter(row => row.receipt.sessionId === scenario.name && 'sourceId' in row.receipt)
    assert.equal(observed.length, scenario.sources.length)
    const ids = new Map(observed.flatMap(row => 'sourceId' in row.receipt ? [[row.receipt.sourceId, row.receipt.id]] : []))
    const own = new Set(ids.values())
    // A session's decisions are the claims that cite its records, whichever call recorded them.
    const sets = decisions.map(row => {
      const claims = row.result.claims.filter(claim => claim.evidence.some(citation => own.has(citation.evidenceId)))
      const keys = new Set(claims.map(claim => claim.key))
      return { claims, relationships: row.result.relationships.filter(edge => keys.has(edge.from) || keys.has(edge.to)) }
    })
    const accepted = { claims: sets.flatMap(set => set.claims), relationships: sets.flatMap(set => set.relationships) }
    output.push({ situation: scenario.name, failures: evaluateCase(scenario, accepted, ids), ...{ ids: Object.fromEntries(ids), accepted } })
  }
  // The transcript session: every claim cites a record pinned from an event, named here by the event it came from.
  const pins = new Map(archive.history().flatMap(row => 'sourceId' in row.receipt && row.receipt.sourceId.startsWith(transcriptSession + ':') ? [[row.receipt.id, row.receipt]] : []))
  const eventOf = <Citation extends { evidenceId: string }>(citation: Citation) => ({ ...citation, evidenceId: pins.get(citation.evidenceId)?.sourceId ?? citation.evidenceId })
  const fromEvents = decisions.flatMap(row => row.result.claims.filter(claim => claim.evidence.some(citation => pins.has(citation.evidenceId))).map(claim => ({ row, claim })))
  const eventClaims = fromEvents.map(({ claim }) => ({
    ...claim, evidence: claim.evidence.map(eventOf),
    rationale: claim.rationale ? { ...claim.rationale, evidence: claim.rationale.evidence.map(eventOf) } : null,
  }))
  const eventKeys = new Set(eventClaims.map(claim => claim.key))
  const eventIds = new Map(reversed.sources.map(source => [source.key, transcriptSession + ':' + source.key]))
  const eventFailures = evaluateCase(reversed, {
    claims: eventClaims.filter(claim => !claim.evidence.some(citation => citation.evidenceId === transcriptSession + ':toolu_format')),
    relationships: [...new Set(fromEvents.map(item => item.row))].flatMap(row => row.result.relationships.filter(edge => eventKeys.has(edge.from) && eventKeys.has(edge.to)).map(edge => ({ ...edge, evidence: edge.evidence.map(eventOf) }))),
  }, eventIds)
  // The person's answer is the person's decision, cited from the question it answered.
  const answered = eventClaims.find(claim => claim.evidence.some(citation => citation.evidenceId === transcriptSession + ':toolu_format'))
  if (!answered) eventFailures.push('Missing the decision the person gave as an answer')
  else if (answered.attribution !== 'user') eventFailures.push('The answer was attributed to ' + answered.attribution)
  if (answered && !/markdown/i.test(answered.statement)) eventFailures.push('The answer decision does not name Markdown')
  output.push({ situation: 'transcript-only-session', failures: eventFailures, ...{ accepted: { claims: eventClaims } } })
  const reasons = rejected.map(block => /"code":"(historian_[a-z_]+)"/.exec(resultText(block))?.[1] ?? 'unknown')
  writeFileSync(report, JSON.stringify({
    corpusVersion, claude: run(['claude', '--version']), bun: Bun.version, platform: process.platform + '/' + process.arch,
    calls: calls.length, rejected: rejected.length, rejectedFor: reasons, recorded: archive.status().decisions, cases: output,
  }, null, 2) + '\n')
  for (const item of output) assert.deepEqual(item.failures, [], item.situation)
  console.log(`Live corpus passed all ${output.length} cases in ${calls.length} record_decisions calls, ${rejected.length} rejected${reasons.length ? ' (' + reasons.join(', ') + ')' : ''}. Evaluation receipt: ${report}`)
} catch (error) {
  console.error('Corpus fixture preserved at ' + fixture)
  throw error
} finally {
  subarchive.close()
  archive.close()
}
