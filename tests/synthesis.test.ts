import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { openArchive, type operation } from '../source/archive'
import { archiveFilename } from '../source/archive-storage'
import { processReviewInput } from '../source/process-review'
import { resolveProject } from '../source/project-identity'

const accepted = z.object({ state: z.literal('done'), claims: z.array(z.string()), duplicates: z.number(), unlinked: z.number() })
const sessionId = '7d1c2f6a-3b4e-4c5d-8e9f-0a1b2c3d4e5f'
const chosen = 'We chose SQLite because the archive travels.'
const replaced = 'We chose PostgreSQL instead once the service was shared.'

function fixture() {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'historian-decisions-')))
  const data = join(project, 'private')
  const archive = openArchive(data, resolveProject(project))
  const bind = (tool: z.infer<typeof operation>, session = 'session') =>
    archive.bind({ projectRoot: project, sessionId: session, toolUseId: crypto.randomUUID(), operation: tool })
  const note = (text: string) => archive.record('record_note', bind('record_note'), text)
  const decide = (input: unknown) => accepted.parse(archive.decide(bind('record_decisions'), input))
  const claim = (key: string, statement: string, evidenceId: string, quote: string) => ({
    key, topic: 'Storage', statement, status: 'adopted', attribution: 'model', confidence: 'explicit',
    evidence: [{ evidenceId, quote }], rationale: null,
  })
  /** Preserves and indexes one host session, so its events can be cited by ID. */
  function session() {
    const host = join(project, 'host-store')
    mkdirSync(host)
    const line = (uuid: string, type: 'user' | 'assistant', content: unknown, second: number) => ({
      type, uuid, sessionId, cwd: project, gitBranch: 'storage', timestamp: new Date(Date.UTC(2026, 11, 1, 10, 0, second)).toISOString(),
      message: { role: type, content }, ...(type === 'user' ? { origin: { kind: 'human' } } : {}),
    })
    const result = (uuid: string, id: string, toolUseResult: object, second: number) => ({
      ...line(uuid, 'user', [{ type: 'tool_result', tool_use_id: id, content: '' }], second), origin: undefined, toolUseResult,
    })
    writeFileSync(join(host, sessionId + '.jsonl'), [
      line('p1', 'user', 'Which store should the archive use?', 1),
      line('r1', 'assistant', [{ type: 'text', text: chosen + ' API_KEY=fixture-secret-value' }], 2),
      line('a1', 'assistant', [{ type: 'tool_use', id: 'toolu_ask', name: 'AskUserQuestion', input: { questions: [{ question: 'Which store?', options: [{ label: 'SQLite' }, { label: 'PostgreSQL' }] }] } }], 3),
      result('a2', 'toolu_ask', { questions: [{ question: 'Which store?' }], answers: { 'Which store?': 'SQLite, because it travels' } }, 4),
      line('b1', 'assistant', [{ type: 'tool_use', id: 'toolu_bench', name: 'Bash', input: { command: 'bun run bench', description: 'Run the store benchmark' } }], 5),
      result('b2', 'toolu_bench', { stdout: 'sqlite 1200 writes per second\npostgres 900 writes per second', stderr: '', interrupted: false }, 6),
    ].map(item => JSON.stringify(item)).join('\n') + '\n')
    archive.backfill(host)
    return { prompt: sessionId + ':p1', reply: sessionId + ':r1', answer: sessionId + ':toolu_ask', bench: sessionId + ':toolu_bench' }
  }
  return {
    project, data, archive, bind, note, decide, claim, session,
    filename: archiveFilename(data, archive.status().archiveId),
    [Symbol.dispose]() {
      archive.close()
      rmSync(project, { recursive: true, force: true })
    },
  }
}

test('records two decisions with their evidence and the link between them, and nothing for routine work', () => {
  using work = fixture()
  const first = work.note(chosen)
  const second = work.note(replaced)
  expect(work.decide({ claims: [], relationships: [] })).toEqual({ state: 'done', claims: [], duplicates: 0, unlinked: 0 })
  expect(work.archive.decisions()).toEqual([])
  const recorded = work.decide({
    claims: [
      { ...work.claim('sqlite', 'The archive used SQLite.', first.id, 'We chose SQLite'),
        rationale: { text: 'The archive needs to travel.', evidence: [{ evidenceId: first.id, quote: 'the archive travels' }] } },
      work.claim('postgres', 'The shared service moved to PostgreSQL.', second.id, 'We chose PostgreSQL instead'),
    ],
    relationships: [{ from: 'postgres', to: 'sqlite', type: 'supersedes', evidence: [{ evidenceId: second.id, quote: 'PostgreSQL instead' }] }],
  })
  expect(recorded.claims).toHaveLength(2)
  expect(work.archive.status()).toMatchObject({ decisions: 2, observations: 2 })
  const [sqlite, postgres] = recorded.claims
  expect(work.archive.read('get_history', work.bind('get_history'), { id: postgres, evidenceDepth: 1 })).toMatchObject({
    kind: 'claim', text: 'The shared service moved to PostgreSQL.', evidence: [{ id: second.id, text: replaced }],
    relationships: [{ from: postgres, to: sqlite, type: 'supersedes' }],
  })
  expect(work.archive.read('search_history', work.bind('search_history'), { topic: 'Storage' })).toMatchObject({
    matches: expect.arrayContaining([expect.objectContaining({ id: sqlite }), expect.objectContaining({ id: postgres })]),
  })
})

test('a decision already recorded is not recorded again', () => {
  using work = fixture()
  const first = work.note(chosen)
  const second = work.note(replaced)
  const sqlite = work.claim('sqlite', 'The archive used SQLite.', first.id, 'We chose SQLite')
  expect(work.decide({ claims: [sqlite], relationships: [] }).claims).toHaveLength(1)
  // The same statement comes back under another key, with other spacing and case, beside one new decision.
  const again = work.decide({
    claims: [
      { ...sqlite, key: 'again', statement: '  the archive   used SQLITE. ' },
      work.claim('postgres', 'The shared service moved to PostgreSQL.', second.id, 'We chose PostgreSQL instead'),
    ],
    relationships: [{ from: 'postgres', to: 'again', type: 'supersedes', evidence: [{ evidenceId: second.id, quote: 'PostgreSQL instead' }] }],
  })
  expect(again.duplicates).toBe(1)
  expect(again.claims).toHaveLength(1)
  // The link named the skipped claim, so it is left out and counted.
  expect(again.unlinked).toBe(1)
  expect(work.decide({ claims: [sqlite], relationships: [] })).toEqual({ state: 'done', claims: [], duplicates: 1, unlinked: 0 })
  expect(work.archive.decisions().flatMap(row => row.result.claims.map((item: { key: string }) => item.key))).toEqual(['sqlite', 'postgres'])
})

test('a submission with one unsupported citation is rejected whole and leaves nothing behind', () => {
  using work = fixture()
  const first = work.note(chosen)
  const events = work.session()
  const sound = work.claim('sqlite', 'The archive used SQLite.', events.reply, 'We chose SQLite')
  const before = work.archive.status().observations ?? 0
  for (const [input, reason] of [
    [{ claims: [sound, work.claim('invented', 'The archive used Redis.', first.id, 'We chose Redis')], relationships: [] }, 'historian_citation_invalid'],
    [{ claims: [sound, work.claim('misquoted', 'The archive used Redis.', events.prompt, 'We chose Redis')], relationships: [] }, 'historian_citation_invalid'],
    [{ claims: [sound, work.claim('missing', 'The archive used Redis.', crypto.randomUUID(), 'We chose Redis')], relationships: [] }, 'historian_reference_unavailable'],
    [{ claims: [{ ...sound, status: 'guessed' }], relationships: [] }, 'historian_response_invalid'],
    [{ claims: [{ ...sound, statement: 'The key was fixture-secret-value.', evidence: [{ evidenceId: events.reply, quote: 'fixture-secret-value' }] }], relationships: [] }, 'historian_citation_invalid'],
  ] as const) {
    expect(() => work.archive.decide(work.bind('record_decisions'), input)).toThrow(reason)
  }
  expect(work.archive.decisions()).toEqual([])
  // The sound citation in each rejected submission did not leave a pinned record.
  expect(work.archive.status().observations).toBe(before)
  expect(() => work.archive.decide(undefined, { claims: [sound], relationships: [] })).toThrow('historian_context_unavailable')
})

test('a cited event becomes one record that carries where and when it happened', () => {
  using work = fixture()
  const events = work.session()
  const first = work.decide({ claims: [work.claim('sqlite', 'The archive used SQLite.', events.reply, 'We chose SQLite')], relationships: [] })
  const second = work.decide({ claims: [work.claim('travel', 'The archive has to travel.', events.reply, 'We chose SQLite')], relationships: [] })
  const read = (id: string) => z.object({ evidence: z.array(z.object({ id: z.uuid(), text: z.string() })).length(1) })
    .parse(work.archive.read('get_history', work.bind('get_history'), { id, evidenceDepth: 1 }))
  const pinned = read(z.string().parse(first.claims[0])).evidence[0]
  // The same passage cited twice is pinned once.
  expect(read(z.string().parse(second.claims[0])).evidence[0].id).toBe(pinned.id)
  expect(pinned.text).toContain(chosen)
  expect(pinned.text).not.toContain('fixture-secret-value')
  const receipt = work.archive.history().map(row => row.receipt).find(item => item.id === pinned.id)
  expect(receipt).toMatchObject({
    sessionId, branch: 'storage', sourceId: events.reply, kind: 'session.append', actor: 'model',
    observedAt: Date.UTC(2026, 11, 1, 10, 0, 2),
  })
  expect(work.archive.status()).toMatchObject({ observations: 1, decisions: 2 })
  // The same decision from the same event is a repeat whichever words are quoted. From other evidence it is a new one.
  expect(work.decide({ claims: [work.claim('repeat', 'The archive used SQLite.', events.reply, 'the archive travels')], relationships: [] }))
    .toMatchObject({ claims: [], duplicates: 1 })
  const elsewhere = work.note('We chose SQLite again for the second service.')
  expect(work.decide({ claims: [work.claim('second', 'The archive used SQLite.', elsewhere.id, 'We chose SQLite again')], relationships: [] }).claims).toHaveLength(1)
  expect(work.archive.status()).toMatchObject({ observations: 2, decisions: 3 })
  // The review pane opens the cited event's record like any other.
  expect(work.archive.pane({ limit: 5, offset: 0 }, false, pinned.id)).toMatchObject({ record: { id: pinned.id, provenance: { session: sessionId } } })
})

test('an answer, a command result and a title can be quoted as get_event returns them', () => {
  using work = fixture()
  const events = work.session()
  const open = (id: string) => z.object({ title: z.string(), body: z.string(), output: z.string().optional(), answers: z.string().optional() })
    .parse(work.archive.read('get_event', work.bind('get_event'), { id }))
  const answer = open(events.answer)
  const bench = open(events.bench)
  expect(answer.answers).toContain('SQLite, because it travels')
  expect(bench.output).toContain('sqlite 1200 writes per second')
  const recorded = work.decide({ claims: [
    { ...work.claim('answer', 'The owner picked SQLite.', events.answer, 'SQLite, because it travels'), attribution: 'user' },
    { ...work.claim('bench', 'SQLite wrote faster in the benchmark.', events.bench, 'sqlite 1200 writes per second'), status: 'outcome', attribution: 'tool' },
    { ...work.claim('ran', 'The store benchmark was run.', events.bench, bench.title), status: 'tried', attribution: 'model' },
  ], relationships: [] })
  expect(recorded.claims).toHaveLength(3)
  // What the person answered, what the command printed and what the model ran are three records with three authors.
  const voices = work.archive.history().map(row => row.receipt).filter(item => 'sourceId' in item)
  expect(voices.map(item => [item.sourceId, item.actor]).sort()).toEqual([[events.answer, 'user'], [events.bench, 'model'], [events.bench, 'tool']])
  // The answer cannot be credited to the model, which only asked.
  expect(() => work.decide({ claims: [{ ...work.claim('asked', 'The model picked SQLite.', events.answer, 'SQLite, because it travels'), attribution: 'model' }], relationships: [] }))
    .toThrow('historian_attribution_invalid')
})

test('a decision that cites an event stays in a date selection around the event, not around the citation', () => {
  using work = fixture()
  const events = work.session()
  const at = Date.UTC(2026, 11, 1, 10, 0, 2)
  const [claimId] = work.decide({ claims: [work.claim('sqlite', 'The archive used SQLite.', events.reply, 'We chose SQLite')], relationships: [] }).claims
  const scope = { from: at - 1000, to: at + 1000 }
  expect(work.archive.read('get_history', work.bind('get_history'), { id: claimId, evidenceDepth: 1, scope })).toMatchObject({
    text: 'The archive used SQLite.', evidence: [{ text: expect.stringContaining(chosen) }],
  })
  expect(work.archive.read('search_history', work.bind('search_history'), { ...scope, topic: 'Storage' })).toMatchObject({ matches: [{ id: claimId }] })
  expect(work.archive.read('search_history', work.bind('search_history'), { from: at + 60_000, topic: 'Storage' })).toMatchObject({ matches: [] })
  const exported = z.object({ path: z.string() }).parse(work.archive.artifact(work.bind('generate_artifact'), { kind: 'decision-map', ...scope }))
  const data = z.object({ entries: z.array(z.object({ id: z.string(), at: z.number() })), omissions: z.array(z.string()) })
    .parse(JSON.parse(readFileSync(join(exported.path, 'history.json'), 'utf8')))
  expect(data.entries).toContainEqual({ id: claimId, at })
  expect(data.omissions.filter(item => item.startsWith('Evidence omitted'))).toEqual([])
  const review = work.archive.recordProcessReview(work.bind('record_process_review', sessionId), processReviewInput.parse({
    scope, findings: [{ stage: 'design', kind: 'observation', text: 'The store was settled in one reply.', evidenceIds: [events.reply] }], proposals: [],
  }))
  expect(z.object({ id: z.uuid() }).safeParse(review).success).toBe(true)
})

test('a note and a saved process review accept event IDs as evidence', () => {
  using work = fixture()
  const events = work.session()
  const noted = work.archive.record('record_note', work.bind('record_note', sessionId), 'The store was settled early.', { metadata: { evidenceIds: [events.reply] } })
  const cited = z.object({ noteMetadata: z.object({ evidenceIds: z.tuple([z.uuid()]) }) }).parse(noted).noteMetadata.evidenceIds[0]
  expect(work.archive.history().map(row => row.receipt).find(item => item.id === cited)).toMatchObject({ sourceId: events.reply })
  const review = work.archive.recordProcessReview(work.bind('record_process_review', sessionId), processReviewInput.parse({
    scope: { session: sessionId },
    findings: [{ stage: 'intake', kind: 'observation', text: 'The store was chosen before any trial.', evidenceIds: [events.prompt] }],
    proposals: [],
  }))
  expect(z.object({ id: z.uuid() }).safeParse(review).success).toBe(true)
  expect(work.archive.history().map(row => row.receipt)).toEqual(expect.arrayContaining([expect.objectContaining({ sourceId: events.prompt, actor: 'user' })]))
  expect(() => work.archive.record('record_note', work.bind('record_note'), 'Unknown evidence.', { metadata: { evidenceIds: [sessionId + ':missing'] } }))
    .toThrow('historian_reference_unavailable')
})

test('an archive from the previous release keeps its decisions and loses the request queue', () => {
  using work = fixture()
  const note = work.note(chosen)
  work.archive.configure({ excerptBytes: 512 })
  work.archive.close()
  {
    // The layout the previous release wrote: decisions hung off a queue of jobs, with leases and daily budgets.
    using database = new Database(work.filename)
    const result = { claims: [work.claim('sqlite', 'The archive used SQLite.', note.id, 'We chose SQLite')], relationships: [] }
    database.exec(`
      DROP TABLE synthesis_result_source; DROP TABLE synthesis_usage; DROP TABLE synthesis_result;
      CREATE TABLE synthesis_jobs (
        observation_id TEXT PRIMARY KEY REFERENCES observations(id) ON DELETE CASCADE, status TEXT NOT NULL DEFAULT 'pending'
      );
      CREATE TABLE synthesis_lease (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), token TEXT NOT NULL,
        observation_id TEXT NOT NULL REFERENCES synthesis_jobs(observation_id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL, phase TEXT NOT NULL, prompt TEXT NOT NULL,
        fingerprint TEXT NOT NULL, explicit INTEGER NOT NULL, label TEXT
      );
      CREATE TABLE synthesis_result (
        observation_id TEXT PRIMARY KEY REFERENCES synthesis_jobs(observation_id) ON DELETE CASCADE,
        fingerprint TEXT NOT NULL UNIQUE, model TEXT NOT NULL, recipe TEXT NOT NULL,
        label TEXT NOT NULL, result TEXT NOT NULL, recorded_at INTEGER NOT NULL
      );
      CREATE TABLE synthesis_usage (
        observation_id TEXT PRIMARY KEY REFERENCES synthesis_result(observation_id) ON DELETE CASCADE, usage TEXT NOT NULL
      );
      CREATE TABLE synthesis_result_source (
        observation_id TEXT PRIMARY KEY REFERENCES synthesis_result(observation_id) ON DELETE CASCADE,
        evidence_ids TEXT NOT NULL, first_observed_at INTEGER NOT NULL, last_observed_at INTEGER NOT NULL
      );
      CREATE TABLE synthesis_budget (day TEXT PRIMARY KEY, requests INTEGER NOT NULL);
      CREATE TABLE synthesis_owner_budget (day TEXT PRIMARY KEY, used INTEGER NOT NULL, remaining INTEGER NOT NULL, through_row INTEGER NOT NULL);
      CREATE TABLE synthesis_attempt (
        token TEXT PRIMARY KEY, observation_id TEXT NOT NULL REFERENCES synthesis_jobs(observation_id) ON DELETE CASCADE,
        stage TEXT NOT NULL, state TEXT NOT NULL, reserved_at INTEGER NOT NULL, finished_at INTEGER,
        model TEXT NOT NULL, recipe TEXT NOT NULL, owner_authorized INTEGER NOT NULL
      );
      CREATE INDEX synthesis_attempt_observation ON synthesis_attempt (observation_id);
      CREATE TABLE synthesis_failure (
        observation_id TEXT PRIMARY KEY REFERENCES synthesis_jobs(observation_id) ON DELETE CASCADE, reason TEXT NOT NULL
      );
      PRAGMA user_version = 2;
    `)
    database.run("INSERT INTO synthesis_jobs VALUES (?, 'done')", [note.id])
    database.run('INSERT INTO synthesis_result VALUES (?, ?, ?, ?, ?, ?, ?)', [note.id, 'fingerprint', 'haiku', 'earlier-recipe', 'decision activity', JSON.stringify(result), 5])
    database.run('INSERT INTO synthesis_usage VALUES (?, ?)', [note.id, '{"input_tokens":7}'])
    database.run('INSERT INTO synthesis_result_source VALUES (?, ?, ?, ?)', [note.id, JSON.stringify([note.id]), 5, 5])
    database.run("INSERT INTO synthesis_budget VALUES ('2026-12-01', 4)")
    database.run("INSERT INTO synthesis_attempt VALUES ('token', ?, 'extract', 'done', 1, 2, 'haiku', 'earlier-recipe', 0)", [note.id])
    database.run('UPDATE capture_settings SET value = ? WHERE id = 1', [JSON.stringify({ excerptBytes: 512, automaticRequestsPerDay: 4 })])
  }
  // Opening twice shows the move happens once and a moved archive opens as it is.
  for (const _attempt of [1, 2]) {
    const reopened = openArchive(work.data, resolveProject(work.project))
    try {
      expect(reopened.status()).toMatchObject({ decisions: 1, observations: 1, capture: { excerptBytes: 512 } })
      expect(reopened.status().capture).not.toHaveProperty('automaticRequestsPerDay')
      expect(reopened.decisions()).toMatchObject([{ observation_id: note.id, model: 'haiku', usage: { input_tokens: 7 } }])
      const lookup = reopened.bind({ projectRoot: work.project, sessionId: 'reader', toolUseId: crypto.randomUUID(), operation: 'get_history' })
      expect(reopened.read('get_history', lookup, { id: note.id + ':sqlite', evidenceDepth: 1 })).toMatchObject({
        text: 'The archive used SQLite.', evidence: [{ id: note.id, text: chosen }],
      })
    } finally {
      reopened.close()
    }
  }
  using database = new Database(work.filename, { readonly: true })
  expect(database.query('PRAGMA user_version').get()).toEqual({ user_version: 3 })
  expect(database.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE name LIKE 'synthesis_%' OR name LIKE 'kept_%' ORDER BY name").all().map(row => row.name))
    .toEqual(['synthesis_result', 'synthesis_result_source', 'synthesis_usage'])
  expect(database.query('PRAGMA foreign_key_check').all()).toEqual([])
})

test('a paused archive records no decision', () => {
  using work = fixture()
  const first = work.note(chosen)
  const token = work.bind('record_decisions')
  work.archive.setPaused(true)
  expect(() => work.bind('record_decisions')).toThrow('historian_archive_paused')
  expect(() => work.archive.decide(token, { claims: [work.claim('sqlite', 'The archive used SQLite.', first.id, 'We chose SQLite')], relationships: [] }))
    .toThrow('historian_archive_paused')
  work.archive.setPaused(false)
  expect(work.archive.decisions()).toEqual([])
})

test('a relationship naming a claim the submission never made is refused, and a refused note leaves no cited record', () => {
  using work = fixture()
  const first = work.note(chosen)
  const events = work.session()
  expect(() => work.archive.decide(work.bind('record_decisions'), {
    claims: [work.claim('sqlite', 'The archive used SQLite.', first.id, 'We chose SQLite')],
    relationships: [{ from: 'sqlite', to: 'sqlight', type: 'supersedes', evidence: [{ evidenceId: first.id, quote: 'We chose SQLite' }] }],
  })).toThrow('historian_relationship_invalid')
  expect(work.archive.decisions()).toEqual([])

  // A correction that amends nothing is refused after its evidence is read. The event it cited gets no record.
  const before = work.archive.status().observations ?? 0
  expect(() => work.archive.record('record_note', work.bind('record_note'), 'A correction with nothing to correct.', {
    metadata: { kind: 'correction', evidenceIds: [events.reply] },
  })).toThrow('historian_invalid_correction')
  expect(work.archive.status().observations).toBe(before)
  // The same citation on a note that is accepted records the note and the event it cites.
  const token = work.bind('record_note')
  const accepted_ = work.archive.record('record_note', token, 'The reply settled it.', { metadata: { evidenceIds: [events.reply] } })
  expect(work.archive.status().observations).toBe(before + 2)
  expect(accepted_.noteMetadata?.evidenceIds).toHaveLength(1)
  expect(accepted_.noteMetadata?.evidenceIds?.[0]).not.toBe(events.reply)
})
