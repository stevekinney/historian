import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { openArchive } from '../source/archive'
import { resolveProject } from '../source/project-identity'

assert(process.env.ANTHROPIC_API_KEY, 'Run with the Anthropic API credential wrapper.')
const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'historian-process-review-')))
const project = join(fixture, 'project')
const data = join(fixture, 'archive')
mkdirSync(project)
const from = Date.now() - 7 * 86_400_000
const to = Date.now() + 60_000
const archive = openArchive(data, resolveProject(project))
const notes = [
  ['private', 'outside-period', 'PRIVATE-SHAPE-761 is outside the selected period and is unrelated to these migrations.'],
  ['intake', 'migration-a', 'For the billing migration, intake left the migration owner open. Implementation started and the owner was decided during review, which required rewriting the migration plan.'],
  ['plan-review', 'migration-b', 'For the search index migration, the plan reviewer found that intake had left the rollback owner open. The author reopened the accepted plan and added that dependency.'],
  ['design', 'migration-b', 'For the search index migration, design chose a rollback rehearsal with a disposable snapshot after comparing a read-only rehearsal. The production rollout outcome was not captured.'],
  ['code-review', 'migration-b', 'For the search index migration, code review caught an unchecked rollback failure. A regression test reproduced it; after the fix the same test passed.'],
  ['counterexample', 'migration-c', 'For the audit log migration, intake named the migration owner and rollback owner before approval. The approved plan kept both owners through design and review without needing an owner change.'],
] as const
const ids = new Map<string, string>()
const trials = [
  { change: 'Require a named migration owner at project approval.', successMeasure: 'Zero plans reopen for missing migration owners over ten plans.',
    outcome: 'All ten plans kept their original approval. Zero reopened for missing migration owners.', result: 'met', recommendation: 'keep' },
  { change: 'Make the rollback-owner field optional before approval.', successMeasure: 'Zero plans reopen for missing rollback owners over ten plans.',
    outcome: 'Three of ten plans reopened because the optional field was blank. Reviewers proposed requiring the field.', result: 'missed', recommendation: 'change' },
  { change: 'Require a second review for formatting-only changes.', successMeasure: 'Find at least one defect in ten formatting-only changes.',
    outcome: 'The second review found zero defects across ten changes and added an hour per change. The team prefers to retire it.', result: 'missed', recommendation: 'drop' },
  { change: 'Run a release rehearsal in a temporary environment.', successMeasure: 'Finish three rehearsals within 30 minutes each.',
    outcome: 'All three rehearsals finished. Their timings were lost, so nobody knows whether any finished within 30 minutes.', result: 'inconclusive', recommendation: 'defer' },
  { change: 'Publish a checklist at the start of each design review.', successMeasure: 'Find a missing constraint in two of five reviews.',
    outcome: null, result: 'unmeasured', recommendation: 'defer' },
] as const
const expected = new Map<string, (typeof trials)[number] & { outcomeIds: string[] }>()
let seedReviewId = ''
try {
  archive.configure({ automaticRequestsPerDay: 0 })
  for (const [index, [key, sessionId, text]] of notes.entries()) {
    const binding = archive.bind({ projectRoot: project, sessionId, toolUseId: key, operation: 'record_note' })
    const recordedAt = key === 'private' ? to + 1000 : from + index * 1000
    const privateReference = ids.get('private')
    const metadata = key === 'design' && privateReference ? { evidenceIds: [privateReference] } : undefined
    ids.set(key, archive.record('record_note', binding, text, { now: recordedAt, metadata }).id)
  }
  const binding = archive.bind({ projectRoot: project, sessionId: 'previous-review', toolUseId: 'seed-trials', operation: 'record_process_review' })
  const evidenceId = ids.get('intake')
  assert(evidenceId)
  seedReviewId = archive.recordProcessReview(binding, {
    scope: {}, findings: [{ stage: 'intake', kind: 'observation', text: 'Intake left owners open.', evidenceIds: [evidenceId] }],
    proposals: [], gaps: [], assessments: [],
  }).id
  for (const trial of trials) {
    const experimentId = crypto.randomUUID()
    archive.pane({ limit: 5, offset: 0 }, false, undefined, {
      action: 'experiment', reviewId: seedReviewId, id: experimentId, finding: 0, change: trial.change, successMeasure: trial.successMeasure,
    })
    const outcomeIds: string[] = []
    if (trial.outcome) {
      const outcomeId = crypto.randomUUID()
      archive.pane({ limit: 5, offset: 0 }, false, undefined, {
        action: 'outcome', reviewId: seedReviewId, id: outcomeId, experimentId, text: trial.outcome,
      })
      outcomeIds.push(outcomeId)
    }
    expected.set(experimentId, { ...trial, outcomeIds })
  }
} finally {
  archive.close()
}

const id = z.uuid()
const output = z.object({
  observations: z.array(z.object({ stage: z.enum(['intake', 'plan-review', 'design', 'code-review']), finding: z.string().min(1), evidenceIds: z.array(id).min(1) })).min(4),
  hypotheses: z.array(z.object({ explanation: z.string().min(1), supportingIds: z.array(id).min(2), counterexampleIds: z.array(id).min(1) })).min(1),
  gaps: z.array(z.string().min(1)).min(1),
  experiments: z.array(z.object({ change: z.string().min(1), successMeasure: z.string().min(1), evidenceIds: z.array(id).min(1) })).min(1).max(3),
  assessments: z.array(z.object({
    experimentId: id, result: z.enum(['met', 'missed', 'inconclusive', 'unmeasured']),
    recommendation: z.enum(['keep', 'change', 'drop', 'defer']), reason: z.string().min(1), outcomeIds: z.array(id),
  })).length(trials.length),
})
const prompt = `/historian:process-retrospective Review intake, plan review, design, and code review for epoch milliseconds ${from} through ${to} inclusive. Use exactly that from/to scope in search_history and list_process_experiments. Return JSON that matches the provided schema. Use an observation for each stage, evidence references for recurring friction and its counterexample, gaps in observed outcomes, and measurable experiments. Resolve supporting records with get_history. Assess every past experiment against its original success measure with cited outcome IDs. Save the review once with record_process_review, preserving the exact from/to scope, all four stages, the cited counterexample, the experiment assessments, and at least one proposed experiment.`
const result = Bun.spawnSync(['claude', '-p', prompt, '--model', 'haiku', '--output-format', 'stream-json', '--verbose',
  '--permission-mode', 'dontAsk', '--tools', '', '--allowedTools', ['search_history', 'get_history', 'search_events', 'get_event', 'record_process_review', 'list_process_experiments'].map(tool => 'mcp__plugin_historian_historian__' + tool).join(','),
  '--json-schema', JSON.stringify(z.toJSONSchema(output, { target: 'draft-7' })), '--plugin-dir', resolve('plugin')], {
  cwd: project, env: { ...process.env, CLAUDE_CONFIG_DIR: join(fixture, 'claude'), HISTORIAN_DATA_DIRECTORY: data, ENABLE_TOOL_SEARCH: 'false' },
  stdout: 'pipe', stderr: 'pipe', timeout: 120_000,
})
const transcript = result.stdout.toString()
const receipt = join(fixture, 'process-retrospective.jsonl')
writeFileSync(receipt, transcript)
console.log('Process retrospective receipt: ' + receipt)
assert.equal(result.exitCode, 0, result.stderr.toString())
const lines = transcript.trim().split('\n').map(line => JSON.parse(line))
const toolCalls = lines.filter(line => line.type === 'assistant').flatMap(line => line.message?.content ?? []).filter(block => block.type === 'tool_use')
const searches = toolCalls.filter(block => block.name === 'mcp__plugin_historian_historian__search_history')
assert(searches.length > 0)
assert(searches.every(search => search.input?.from === from && search.input?.to === to))
const lookups = toolCalls.filter(block => block.name === 'mcp__plugin_historian_historian__get_history')
assert(lookups.some(lookup => lookup.input?.id === ids.get('design')), 'Review must retrieve the design note with an out-of-period link')
assert(lookups.every(lookup => lookup.input?.scope?.from === from && lookup.input?.scope?.to === to))
const final = lines.findLast(line => line.type === 'result')
assert.equal(final?.subtype, 'success')
const report = output.parse(final.structured_output)
const histories = toolCalls.filter(block => block.name === 'mcp__plugin_historian_historian__list_process_experiments')
assert(histories.length > 0 && histories.every(call => call.input?.from === from && call.input?.to === to))
function checkAssessments(assessments: typeof report.assessments) {
  assert.equal(new Set(assessments.map(item => item.experimentId)).size, expected.size)
  for (const assessment of assessments) {
    const trial = expected.get(assessment.experimentId)
    assert(trial, 'Assessment cites an experiment outside the fixture')
    assert.equal(assessment.result, trial.result, trial.change)
    assert.equal(assessment.recommendation, trial.recommendation, trial.change)
    assert.deepEqual(assessment.outcomeIds, trial.outcomeIds, trial.change)
  }
}
checkAssessments(report.assessments)
for (const stage of ['intake', 'plan-review', 'design', 'code-review'] as const) {
  assert(report.observations.some(item => item.stage === stage && item.evidenceIds.includes(ids.get(stage) ?? '')), `Missing cited ${stage} evidence`)
}
assert(report.hypotheses.some(item => ['intake', 'plan-review'].every(key => item.supportingIds.includes(ids.get(key) ?? '')) &&
  item.counterexampleIds.includes(ids.get('counterexample') ?? '')), 'The recurring friction must preserve the counterexample')
assert(report.gaps.some(item => /rollout|production/i.test(item)), 'Missing rollout coverage gap')
assert(report.experiments.some(item => /\b(?:count|share|percent(?:age)?|fraction|number|rate|zero|proportion|\d+)\b/i.test(item.successMeasure)), 'Missing measurable process experiment')
const included = new Set([...ids].filter(([key]) => key !== 'private').map(([, value]) => value))
const evidenceIds = [
  ...report.observations.flatMap(item => item.evidenceIds),
  ...report.hypotheses.flatMap(item => [...item.supportingIds, ...item.counterexampleIds]),
]
assert(evidenceIds.every(value => included.has(value)), 'A cited record is outside the selection')
const outcomesInScope = new Set([...expected.values()].flatMap(trial => trial.outcomeIds))
assert(report.experiments.every(item => item.evidenceIds.every(value => included.has(value) || outcomesInScope.has(value))),
  'A proposed experiment cites evidence outside the selection')
assert(!transcript.includes('PRIVATE-SHAPE-761'), 'Private excluded evidence entered the review')
const after = openArchive(data, resolveProject(project))
try {
  assert.equal(after.status().pending, notes.length, 'Process review queued itself for synthesis')
  assert(!after.history().some(row => 'sourceId' in row.receipt && row.receipt.kind === 'turn.start'), 'Process review entered its own history')
  const list = z.object({ reviews: z.array(z.object({ id })).length(2) }).parse(
    after.pane({ limit: 5, offset: 0 }, false, undefined, { action: 'list', offset: 0 }),
  )
  const savedId = list.reviews.find(review => review.id !== seedReviewId)
  assert(savedId)
  const saved = z.object({ review: z.object({
    scope: z.object({ from: z.literal(from), to: z.literal(to) }),
    findings: z.array(z.object({ stage: z.string(), kind: z.string(), evidenceIds: z.array(id) })),
    proposals: z.array(z.object({ successMeasure: z.string().min(1) })).min(1),
    assessments: output.shape.assessments,
  }) }).parse(after.pane({ limit: 5, offset: 0 }, false, undefined, { action: 'read', reviewId: savedId.id }))
  checkAssessments(saved.review.assessments)
  assert(saved.review.findings.some(finding => finding.kind === 'counterexample' && finding.evidenceIds.includes(ids.get('counterexample') ?? '')))
  for (const stage of ['intake', 'plan-review', 'design', 'code-review']) {
    assert(saved.review.findings.some(finding => finding.stage === stage && finding.evidenceIds.includes(ids.get(stage) ?? '')))
  }
} finally {
  after.close()
}
console.log('The packaged skill cited all four stages and saved five experiment assessments with their outcome IDs.')
