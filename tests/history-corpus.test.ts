import { expect, test } from 'bun:test'
import { prepareSynthesisEvidence, validateExtractedHistory, type ExtractedHistory } from '../source/decision-evidence'
import { evaluateCase, historyCorpus } from './history-corpus'

for (const scenario of historyCorpus) {
  test('corpus: ' + scenario.name, () => {
    const ids = new Map(scenario.sources.map(item => [item.key, 'fixture-' + item.key]))
    const context = prepareSynthesisEvidence(scenario.sources.map((item, index) => ({
      id: ids.get(item.key) ?? '', text: item.text, actor: item.actor ?? 'user', source: 'capture', observedAt: index,
    })), 'haiku').evidence
    function citation(key: string) {
      const id = ids.get(key) ?? ''
      return { evidenceId: id, quote: context.find(item => item.id === id)?.text ?? '' }
    }
    const accepted: ExtractedHistory = {
      claims: scenario.required.map(item => ({
        key: item.source, topic: 'fixture',
        statement: scenario.sources.find(source => source.key === item.source)?.text ?? '',
        status: Array.isArray(item.status) ? item.status[0] : item.status,
        attribution: scenario.sources.find(source => source.key === item.source)?.actor ?? 'user',
        confidence: 'explicit', evidence: [citation(item.source)], rationale: null,
      })),
      relationships: (scenario.edges ?? []).map(edge => ({ ...edge, evidence: [citation(edge.from)] })),
    }
    expect(evaluateCase(scenario, validateExtractedHistory(JSON.stringify(accepted), context), ids)).toEqual([])
    if (scenario.edges) {
      expect(evaluateCase(scenario, { ...accepted, relationships: [] }, ids)).toHaveLength(scenario.edges.length)
      const first = accepted.claims[0]
      expect(evaluateCase(scenario, {
        ...accepted, claims: [{ ...first, status: 'revisited' }, ...accepted.claims.slice(1)],
      }, ids)).toContain('Missing supported fact: ' + first.key)
    }
    if (scenario.noRelationships && accepted.claims.length > 1) {
      const [from, to] = accepted.claims
      expect(evaluateCase(scenario, {
        ...accepted,
        relationships: [{ from: from.key, to: to.key, type: 'supports', evidence: from.evidence }],
      }, ids)).toContain('Connected independent evidence')
    }
    if (scenario.forbid && accepted.claims.length) {
      const [claim] = accepted.claims
      expect(evaluateCase(scenario, { ...accepted, claims: [{ ...claim, status: 'abandoned' }] }, ids))
        .toContain('Inferred a forbidden conclusion')
    }
    if (scenario.inconclusiveTrial) {
      const [trial] = accepted.claims
      const evidence = [{ evidenceId: ids.get(scenario.inconclusiveTrial) ?? '', quote: 'The benchmark stopped before it gave a verdict.' }]
      const outcome: ExtractedHistory['claims'][number] = {
        ...trial, key: 'outcome', status: 'outcome', statement: 'The compression benchmark ended without a verdict.', evidence,
      }
      const illustrates = { from: outcome.key, to: trial.key, type: 'illustrates' as const, evidence }
      const linked = { claims: [trial, outcome], relationships: [illustrates] }
      expect(evaluateCase(scenario, validateExtractedHistory(JSON.stringify(linked), context), ids)).toEqual([])
      for (const edge of [
        { ...illustrates, type: 'supersedes' as const },
        { ...illustrates, evidence: [{ ...evidence[0], quote: 'We tried compression on the archive.' }] },
      ]) expect(evaluateCase(scenario, { ...linked, relationships: [edge] }, ids)).toContain('Unsupported connection to the inconclusive trial')
      expect(evaluateCase(scenario, { ...linked, claims: [trial, { ...outcome, statement: 'The benchmark reached a verdict.' }] }, ids))
        .toContain('Unsupported connection to the inconclusive trial')
    }
    if (scenario.name === 'worktrees-and-subagent') {
      const paraphrased = (statement: string) => ({
        ...accepted, claims: accepted.claims.map(claim => claim.key === 'retention' ? { ...claim, statement } : claim),
      })
      expect(evaluateCase(scenario, paraphrased('Retain main worktree data for thirty days.'), ids)).toEqual([])
      expect(evaluateCase(scenario, paraphrased('Retain main worktree data for ninety days.'), ids)).toContain('Missing supported fact: retention')
      expect(evaluateCase(scenario, paraphrased('Retain linked worktree data for thirty days.'), ids)).toContain('Missing supported fact: retention')
    }
  })
}
