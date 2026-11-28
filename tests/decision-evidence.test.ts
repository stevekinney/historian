import { expect, test } from 'bun:test'
import { prepareSynthesisEvidence, validateExtractedHistory, type ExtractedHistory } from '../source/decision-evidence'

const items = [
  { id: 'one', actor: 'user', observedAt: 1, source: 'capture', text: 'We chose SQLite because the archive should travel.' },
  { id: 'two', actor: 'user', observedAt: 2, source: 'capture', text: 'We decided to use PostgreSQL instead once the service was shared.' },
] as const

const before: ExtractedHistory['claims'][number] = {
  key: 'sqlite', topic: 'Storage', statement: 'The archive used SQLite.', confidence: 'explicit',
  status: 'adopted', attribution: 'user',
  evidence: [{ evidenceId: 'one', quote: 'We chose SQLite' }],
  rationale: { text: 'The archive needs to travel.', evidence: [{ evidenceId: 'one', quote: 'the archive should travel' }] },
}
const after: ExtractedHistory['claims'][number] = {
  key: 'postgres', topic: 'Storage', statement: 'The shared service switched to PostgreSQL.', confidence: 'explicit',
  status: 'adopted', attribution: 'user', rationale: null,
  evidence: [{ evidenceId: 'two', quote: 'We decided to use PostgreSQL instead' }],
}
const supersedes: ExtractedHistory['relationships'][number] = {
  from: 'postgres', to: 'sqlite', type: 'supersedes',
  evidence: [{ evidenceId: 'two', quote: 'use PostgreSQL instead' }],
}

test('redacts and bounds evidence while making explicit decisions eligible for extraction', () => {
  const batch = prepareSynthesisEvidence([...items, items[0], {
    id: 'secret', actor: 'model', source: 'capture', observedAt: 3, text: 'API_KEY=fixture-to-redact',
  }], 'haiku')
  expect(batch.evidence).toHaveLength(3)
  expect(batch.prompt).not.toContain('fixture-to-redact')
  expect(batch.explicit).toBe(true)
  expect(prepareSynthesisEvidence(batch.evidence, 'haiku').fingerprint).toBe(batch.fingerprint)
  expect(prepareSynthesisEvidence(batch.evidence, 'sonnet').fingerprint).not.toBe(batch.fingerprint)
  const large = prepareSynthesisEvidence(Array.from({ length: 20 }, (_unused, index) => ({
    id: String(index), actor: 'model', source: 'capture', observedAt: index, text: '🚀'.repeat(2048),
  })), 'haiku')
  expect(Buffer.byteLength(large.prompt)).toBeLessThanOrEqual(16_384)
  expect(large.evidence.length).toBeLessThan(20)
  expect(large.evidence.every(item => !item.text.includes('�'))).toBe(true)
})

test('keeps two distinct decisions, their rationale and a supported supersession', () => {
  const result = { claims: [before, after], relationships: [supersedes] }
  expect(validateExtractedHistory(JSON.stringify(result), items)).toEqual(result)
  expect(validateExtractedHistory('{"claims":[],"relationships":[]}', items)).toEqual({ claims: [], relationships: [] })
})

test('rejects fabricated sources, quoted spans, attribution, graph edges, and credentials in output', () => {
  const cases = [
    { claims: [{ ...before, evidence: [{ evidenceId: 'foreign', quote: 'We chose SQLite' }] }], relationships: [] },
    { claims: [{ ...before, rationale: { text: 'A made-up reason.', evidence: [{ evidenceId: 'one', quote: 'it was faster' }] } }], relationships: [] },
    { claims: [{ ...before, attribution: 'agent' }], relationships: [] },
    { claims: [before, after], relationships: [{ ...supersedes, to: 'missing' }] },
    { claims: [before], relationships: [{ ...supersedes, from: 'sqlite' }] },
    { claims: [{ ...before, statement: 'API_KEY=credential' }], relationships: [] },
  ]
  for (const candidate of cases) {
    expect(() => validateExtractedHistory(JSON.stringify(candidate), items)).toThrow(/historian_/)
  }
  expect(() => validateExtractedHistory('not JSON', items)).toThrow('historian_response_not_json')
})
