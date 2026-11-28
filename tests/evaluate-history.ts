import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openArchive } from '../source/archive'
import { captureBatch } from '../source/capture-record'
import { validateExtractedHistory, prepareSynthesisEvidence } from '../source/decision-evidence'
import { resolveProject } from '../source/project-identity'
import { corpusVersion, evaluateCase, historyCorpus } from './history-corpus'

assert(process.env.ANTHROPIC_API_KEY, 'Run with the Anthropic API credential wrapper.')
const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'historian-corpus-')))
const project = join(fixture, 'project')
const linked = join(fixture, 'review')
const market = join(fixture, 'market')
const directory = join(fixture, 'archives')
mkdirSync(project)
mkdirSync(market)
const environment = {
  ...process.env, CLAUDE_CONFIG_DIR: join(fixture, 'configuration'),
  HISTORIAN_DATA_DIRECTORY: directory, ENABLE_TOOL_SEARCH: 'false',
  GIT_CONFIG_COUNT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
}

function run(command: string[]) {
  const result = Bun.spawnSync(command, { cwd: project, env: environment, stderr: 'pipe', stdout: 'pipe' })
  assert.equal(result.exitCode, 0, result.stderr.toString().slice(-1000))
  return result.stdout.toString().trim()
}

run(['git', 'init', '--initial-branch=trunk'])
run(['git', '-c', 'user.name=Historian', '-c', 'user.email=historian@example.invalid', 'commit', '--allow-empty', '-m', 'Corpus'])
run(['git', 'worktree', 'add', '-b', 'review', linked])
cpSync(resolve('.claude-plugin'), join(market, '.claude-plugin'), { recursive: true })
cpSync(resolve('plugin'), join(market, 'plugin'), { recursive: true })
run(['claude', 'plugin', 'marketplace', 'add', market])
run(['claude', 'plugin', 'install', 'historian@lostgradient', '--scope', 'project'])

const archive = openArchive(directory, resolveProject(project))
const subarchive = openArchive(directory, resolveProject(linked))
archive.configure({ automaticRequestsPerDay: historyCorpus.length * 2 })
const child = Bun.spawn([
  'claude', '-p', '--model', 'haiku', '--input-format', 'stream-json', '--output-format', 'stream-json',
  '--verbose', '--tools', '', '--max-turns', '2',
], { cwd: project, env: environment, stdout: 'ignore', stderr: 'ignore', stdin: 'pipe', signal: AbortSignal.timeout(150_000) })
let ended = false
void child.exited.then(() => { ended = true })
const output: unknown[] = []
const report = join(fixture, 'evaluation.json')
try {
  child.stdin.write(JSON.stringify({
    type: 'user', message: { role: 'user', content: 'Historian history rehearsal. Reply ready. Do not call any tools.' },
  }) + '\n')
  await child.stdin.flush()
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
  const deadline = Date.now() + 130_000
  while (archive.status().pending && Date.now() < deadline && !ended) await Bun.sleep(1000)
  const status = archive.status()
  assert.equal(status.pending, 0, 'Unprocessed corpus jobs')
  const all = archive.history()
  const decisions = archive.decisions()
  for (const scenario of historyCorpus) {
    const observed = all.filter(row => row.receipt.sessionId === scenario.name && 'sourceId' in row.receipt)
    assert.equal(observed.length, scenario.sources.length)
    const ids = new Map(observed.flatMap(row => 'sourceId' in row.receipt ? [[row.receipt.sourceId, row.receipt.id]] : []))
    const decision = decisions.find(row => row.observation_id === ids.get(scenario.sources.at(-1)?.key ?? ''))
    const evidence = prepareSynthesisEvidence(observed.flatMap(row =>
      'sourceId' in row.receipt && row.receipt.text ? [{
        id: row.receipt.id, actor: row.receipt.actor, observedAt: row.receipt.observedAt,
        text: row.receipt.text, source: 'capture' as const,
      }] : []), 'haiku').evidence
    const accepted = decision ? validateExtractedHistory(JSON.stringify(decision.result), evidence) : { claims: [], relationships: [] }
    const failures = evaluateCase(scenario, accepted, ids)
    output.push({ situation: scenario.name, ids: Object.fromEntries(ids), model: decision?.model, usage: decision?.usage, accepted, failures })
  }
  writeFileSync(report, JSON.stringify({
    corpusVersion, claude: run(['claude', '--version']), bun: Bun.version, platform: process.platform + '/' + process.arch,
    status: status.synthesis, cases: output,
  }, null, 2) + '\n')
  assert.equal(status.synthesis.failures.length, 0, JSON.stringify(status.synthesis.failures))
  for (const item of output as { situation: string; failures: string[] }[]) assert.deepEqual(item.failures, [], item.situation)
  console.log('Live corpus passed all five cases. Evaluation receipt: ' + report)
} catch (error) {
  console.error('Corpus fixture preserved at ' + fixture)
  throw error
} finally {
  child.stdin.end()
  await child.exited
  subarchive.close()
  archive.close()
}
