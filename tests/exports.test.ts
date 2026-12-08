import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { openArchive } from '../source/archive'
import type { IncomingEvidence } from '../source/capture-record'
import { captureBatch } from '../source/capture-record'
import { resolveProject } from '../source/project-identity'
import { exportFixture } from './export-fixture'
import type { ArtifactData } from '../source/artifact-snapshot'

const publication = z.object({ path: z.string(), manifestId: z.string(), omissions: z.array(z.string()) })

test('the pane companion reads scoped pages and cited evidence without publishing an export', () => {
  const fixture = exportFixture()
  const env = { ...process.env, HISTORIAN_DATA_DIRECTORY: join(dirname(fixture.projectRoot), 'archive') }
  function read(input: Record<string, unknown>) {
    return Bun.spawnSync([process.execPath, resolve('source/host.ts'), 'pane'], {
      env, stdin: Buffer.from(JSON.stringify({ projectRoot: fixture.projectRoot, decisionsOnly: true, ...input })),
    })
  }
  try {
    const filters = { topic: 'Storage', session: 'storage-session', limit: 1, offset: 0 }
    const first = read({ filters })
    expect(first.exitCode, first.stderr.toString()).toBe(0)
    const page = JSON.parse(first.stdout.toString())
    expect(page).toMatchObject({ nextOffset: 1, coverage: { lost: 1 }, entries: [
      { id: fixture.postgresClaim, revised: true },
    ] })
    const second = read({ filters: { ...filters, offset: 1 } })
    expect(second.exitCode, second.stderr.toString()).toBe(0)
    expect(JSON.parse(second.stdout.toString())).toMatchObject({ nextOffset: null, entries: [{ id: fixture.sqliteClaim }] })
    const evidence = read({ filters, archiveId: page.archiveId, recordId: fixture.postgresClaim })
    expect(evidence.exitCode, evidence.stderr.toString()).toBe(0)
    expect(JSON.parse(evidence.stdout.toString())).toMatchObject({ record: {
      text: 'Adopted PostgreSQL.', effectiveText: 'Clarification. PostgreSQL is for shared hosting only.',
      references: expect.arrayContaining([{ id: fixture.current, label: expect.stringContaining('switched to PostgreSQL') }]),
    } })
    expect(read({ filters: { ...filters, session: 'parallel-session' }, recordId: fixture.current }).exitCode).toBe(1)
    expect(read({ filters, archiveId: 'unrelated-archive', recordId: fixture.current }).exitCode).toBe(1)
    expect(existsSync(join(fixture.projectRoot, 'historian-exports'))).toBe(false)
  } finally {
    fixture.close()
  }
})

test('episode lookup and exports join cross-session decisions only through included supporting evidence', () => {
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'historian-episode-')))
  const archive = openArchive(join(projectRoot, 'archive'), resolveProject(projectRoot))
  const accepted = z.object({ state: z.literal('done'), claims: z.tuple([z.string()]) })
  try {
    // Each decision gets its own moment: two recorded in one millisecond are ordered by their random IDs.
    let moment = Date.now()
    function decide(sessionId: string, text: string, key: string, shared?: { evidenceId: string; quote: string }) {
      const now = moment += 10
      const binding = archive.bind({ projectRoot, sessionId, toolUseId: key, operation: 'record_note' })
      const record = archive.record('record_note', binding, text, { now, metadata: { evidenceIds: shared ? [shared.evidenceId] : [] } })
      const citation = { evidenceId: record.id, quote: text }
      const decided = accepted.parse(archive.decide(
        archive.bind({ projectRoot, sessionId, toolUseId: key + ':decide', operation: 'record_decisions' }),
        { claims: [{ key, topic: 'Storage', statement: text, status: 'adopted', attribution: 'model', confidence: 'explicit', evidence: shared ? [citation, shared] : [citation], rationale: null }], relationships: [] },
        now + 1,
      ))
      return { citation, claimId: decided.claims[0] }
    }
    const first = decide('offline', 'Use SQLite for offline storage.', 'offline')
    const followup = decide('followup', 'Use the existing SQLite decision for imports.', 'followup', first.citation)
    const unrelated = decide('parallel', 'Use S3 for binary storage.', 'parallel')
    const episodeId = 'episode:' + first.claimId
    const search = archive.read('search_history', archive.bind({
      projectRoot, sessionId: 'reader', toolUseId: crypto.randomUUID(), operation: 'search_history',
    }), { topic: 'Storage' })
    expect(search).toMatchObject({ matches: expect.arrayContaining([expect.objectContaining({ id: first.claimId, episodeId })]) })
    const read = (id: string, evidenceDepth: number, session?: string) => archive.read('get_history', archive.bind({
      projectRoot, sessionId: 'reader', toolUseId: crypto.randomUUID(), operation: 'get_history',
    }), { id, evidenceDepth, ...(session ? { scope: { session } } : {}) })
    expect(read(episodeId, 1)).toMatchObject({
      kind: 'episode', evidence: [{ id: first.citation.evidenceId }], evidenceOmitted: true, truncated: false,
      members: [{ id: first.claimId }, { id: followup.claimId }], relationships: [],
      inferredLinks: [{ evidenceId: first.citation.evidenceId }],
    })
    expect(read('episode:' + unrelated.claimId, 0)).toMatchObject({
      members: [{ id: unrelated.claimId }], inferredLinks: [], evidence: [], evidenceOmitted: true,
    })
    const scopedRead = read(episodeId, 12, 'offline')
    expect(scopedRead).toMatchObject({
      kind: 'episode', members: [{ id: first.claimId }], inferredLinks: [], evidence: [{ id: first.citation.evidenceId }], scopeOmitted: true,
    })
    expect(JSON.stringify(scopedRead)).not.toContain('Use the existing SQLite decision for imports.')
    expect(() => read(followup.claimId, 0, 'followup')).toThrow('historian_reference_unavailable')
    expect(() => read('episode:' + crypto.randomUUID() + ':missing', 0)).toThrow('historian_reference_unavailable')
    function publish(selection: Record<string, unknown>) {
      const binding = archive.bind({ projectRoot, sessionId: 'reader', toolUseId: crypto.randomUUID(), operation: 'generate_artifact' })
      const output = publication.parse(archive.artifact(binding, selection))
      const data: ArtifactData = JSON.parse(readFileSync(join(output.path, 'history.json'), 'utf8'))
      return { data, markdown: readFileSync(join(output.path, 'history.md'), 'utf8'), html: readFileSync(join(output.path, 'index.html'), 'utf8') }
    }
    const whole = publish({ topic: 'Storage' })
    expect(whole.data.episodes).toMatchObject([
      { id: episodeId, members: [first.claimId, followup.claimId], inferredLinks: [{ evidenceId: first.citation.evidenceId }] },
      { members: [unrelated.claimId], inferredLinks: [] },
    ])
    expect(whole.data.edges).toEqual([])
    expect(whole.markdown).toContain('Inferred grouping')
    expect(whole.html).toContain('Shared citation')
    const scoped = publish({ topic: 'Storage', session: 'followup' })
    expect(scoped.data.episodes).toEqual([])
    expect(scoped.markdown).not.toContain('Use the existing SQLite decision for imports.')
    expect(scoped.markdown).not.toContain(first.citation.quote)
  } finally {
    archive.close()
    rmSync(projectRoot, { recursive: true, force: true })
  }
})

test('portable reports cite the snapshot, apply revisions, include opted-in media, and replay exact bytes', () => {
  const fixture = exportFixture()
  try {
    const preview = fixture.export({ preview: true, includeImages: true })
    // Two decisions, a correction and an image are listed. The activity they cite comes along as evidence.
    expect(preview).toMatchObject({ count: 4, images: 1, omissions: [expect.stringMatching(/^Captured activity not listed: 1 records/)] })
    // A limit asks for the latest records of every kind instead.
    expect(fixture.export({ preview: true, includeImages: true, limit: 100 })).toMatchObject({ count: 7, images: 1, omissions: [] })
    expect(existsSync(join(fixture.projectRoot, 'historian-exports'))).toBe(false)
    const output = publication.parse(fixture.export({ kind: 'decision-map', includeImages: true }))
    const markdown = readFileSync(join(output.path, 'history.md'), 'utf8')
    const html = readFileSync(join(output.path, 'index.html'), 'utf8')
    const data = JSON.parse(readFileSync(join(output.path, 'history.json'), 'utf8'))
    const manifest = JSON.parse(readFileSync(join(output.path, 'manifest.json'), 'utf8'))
    expect(markdown).toContain('PostgreSQL is for shared hosting only')
    expect(markdown).toContain('Rationale: Unknown')
    expect(html).toContain('Adopted PostgreSQL')
    expect(html).toContain('&lt;script&gt;fixture()&lt;/script&gt;')
    expect(html).toContain('Directed relationships and supporting evidence')
    expect(data.edges).toEqual([{ from: fixture.postgresClaim, to: fixture.sqliteClaim, type: 'supersedes', evidence: [fixture.current] }])
    expect(data.episodes).toEqual([expect.objectContaining({
      members: expect.arrayContaining([fixture.sqliteClaim, fixture.postgresClaim]), inferredLinks: [],
    })])
    expect(data.gaps).toBe(1)
    expect(data.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: fixture.previous, provenance: expect.objectContaining({ source: 'capture', actor: 'user', session: 'storage-session', sourceId: 'one', sequence: 1, event: 'turn.start' }) }),
      expect.objectContaining({ id: fixture.postgresClaim, attributedTo: 'user', provenance: expect.objectContaining({ source: 'synthesis', actor: 'model' }) }),
      expect.objectContaining({ id: fixture.image.id, provenance: expect.objectContaining({ source: 'attachment', actor: 'model' }) }),
    ]))
    expect(html).toContain('<dt>Actor</dt><dd>user</dd>')
    expect(markdown).toContain('- Actor · user')
    for (const content of [markdown, html, JSON.stringify(data), JSON.stringify(manifest)]) expect(content).not.toContain('/Users/example')
    expect(Object.keys(manifest.files)).toHaveLength(4)
    expect(readFileSync(join(output.path, data.media[0].name)).byteLength).toBe(fixture.image.image?.byteCount ?? 0)
    expect(fixture.export({ kind: 'decision-map', includeImages: true })).toEqual(output)
    expect(fixture.export({ snapshot: output.manifestId })).toEqual(output)
    writeFileSync(join(output.path, 'history.md'), 'tampered')
    expect(() => fixture.export({ snapshot: output.manifestId })).toThrow('historian_snapshot_unavailable')
  } finally {
    fixture.close()
  }
})

test('a date selection uses cited observation time and omits relationships with excluded endpoints', () => {
  const fixture = exportFixture()
  try {
    const output = publication.parse(fixture.export({ topic: 'Storage', from: fixture.now, to: fixture.now }))
    const data = JSON.parse(readFileSync(join(output.path, 'history.json'), 'utf8'))
    expect(data.entries.map((entry: { id: string; at: number }) => [entry.id, entry.at])).toEqual([[fixture.postgresClaim, fixture.now]])
    expect(data.edges).toEqual([])
    expect(data.omissions).toContain('Relationship endpoint omitted: ' + fixture.postgresClaim + ' → ' + fixture.sqliteClaim)
    expect(data.omissions).toContain('Revision omitted: ' + fixture.correction.id)
    expect(JSON.stringify(data.evidence)).not.toContain('We chose SQLite for offline storage.')
    expect(data.media).toEqual([])
    const earlier = publication.parse(fixture.export({ topic: 'Storage', from: fixture.now - 1000, to: fixture.now - 1000 }))
    const earlierData: ArtifactData = JSON.parse(readFileSync(join(earlier.path, 'history.json'), 'utf8'))
    expect(earlierData.entries.map(entry => [entry.id, entry.at])).toEqual([[fixture.sqliteClaim, fixture.now - 1000]])
    const scopedEpisode = fixture.read({ id: 'episode:' + fixture.postgresClaim, scope: { from: fixture.now, to: fixture.now } })
    expect(scopedEpisode).toMatchObject({
      members: [{ id: fixture.postgresClaim, effectiveText: 'Adopted PostgreSQL.', revisions: [] }],
      relationships: [], scopeOmitted: true,
    })
    expect(JSON.stringify(scopedEpisode)).not.toContain('Adopted SQLite.')
  } finally {
    fixture.close()
  }
})

test('an export preserves proposal, trial, adoption, reversal, abandonment, and revisit as distinct cited events', () => {
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'historian-decision-lifecycle-')))
  const archive = openArchive(join(projectRoot, 'archive'), resolveProject(projectRoot))
  const context = { projectRoot, sessionId: 'storage', actor: 'user' as const }
  const start = Date.UTC(2026, 0, 12)
  const events = [
    ['proposal', 'proposed', 'I propose we use SQLite for the archive.'],
    ['trial', 'tried', 'We tried SQLite with the test archive.'],
    ['adoption', 'adopted', 'We chose SQLite because offline access is required.'],
    ['replacement', 'adopted', 'We chose PostgreSQL instead of SQLite because remote writes are required.'],
    ['abandonment', 'abandoned', 'We abandoned PostgreSQL because the shared service was cancelled.'],
    ['revisit', 'revisited', 'We reopened the SQLite evaluation without approving a new choice.'],
  ] as const
  try {
    const captures: IncomingEvidence[] = events.map(([key, _status, text], index) => ({
      ...context, kind: key === 'revisit' ? 'turn.complete' : 'session.append', sourceId: key,
      observedAt: start + index, sequence: index + 1, text, path: undefined,
      ...(key === 'revisit' ? { outcome: 'completed' } : {}),
    }))
    expect(archive.capture(captures)).toBe(events.length)
    const references = new Map(archive.history().flatMap(({ receipt }) => 'sourceId' in receipt ? [[receipt.sourceId, receipt.id]] : []))
    const claims = events.map(([key, status, statement]) => {
      const evidenceId = z.uuid().parse(references.get(key))
      const evidence = [{ evidenceId, quote: statement }]
      const reason = statement.split(' because ')[1]
      return { key, topic: 'Storage', status, statement, attribution: 'user', confidence: 'explicit', evidence,
        rationale: reason ? { text: reason, evidence: [{ evidenceId, quote: reason }] } : null }
    })
    const relationships = [
      { from: 'replacement', to: 'adoption', type: 'supersedes', evidence: claims[3].evidence },
      { from: 'abandonment', to: 'replacement', type: 'abandons', evidence: claims[4].evidence },
    ]
    const decided = z.object({ state: z.literal('done'), claims: z.array(z.string()).length(events.length) }).parse(archive.decide(
      archive.bind({ ...context, toolUseId: 'decide', operation: 'record_decisions' }), { claims, relationships },
    ))
    const claimId = (key: string) => z.string().parse(decided.claims[claims.findIndex(claim => claim.key === key)])
    const binding = archive.bind({ ...context, toolUseId: 'export', operation: 'generate_artifact' })
    const output = publication.parse(archive.artifact(binding, { topic: 'Storage' }))
    const data: ArtifactData = JSON.parse(readFileSync(join(output.path, 'history.json'), 'utf8'))
    expect(data.entries.map(({ id, at, status, reason }) => ({ id, at, status, reason }))).toEqual(
      claims.map((claim, index) => ({ id: claimId(claim.key), at: start + index, status: claim.status,
        reason: claim.rationale?.text ?? null })),
    )
    for (const [index, claim] of claims.entries()) {
      const [citation] = claim.evidence
      expect(data.entries[index].evidence).toContain(citation.evidenceId)
      expect(data.evidence.find(item => item.id === citation.evidenceId)?.text).toBe(citation.quote)
    }
    expect(data.edges.map(({ from, to, type, evidence }) => ({ from, to, type, evidence }))).toEqual(
      relationships.map(edge => ({ ...edge, from: claimId(edge.from), to: claimId(edge.to),
        evidence: edge.evidence.map(citation => citation.evidenceId) })),
    )
    expect(data.omissions).toEqual([])
  } finally {
    archive.close()
    rmSync(projectRoot, { recursive: true, force: true })
  }
})

test('a bounded export ignores 10,000 unrelated observations across linked worktrees', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'historian-export-scale-')))
  const base = join(directory, 'base')
  const linked = join(directory, 'linked')
  const other = join(directory, 'unrelated')
  const data = join(directory, 'archives')
  mkdirSync(base)
  mkdirSync(other)
  const env = { ...process.env, GIT_CONFIG_COUNT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  function git(...args: string[]) {
    const result = Bun.spawnSync(['git', '-C', base, ...args], { env, stdout: 'pipe', stderr: 'pipe' })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
  }
  try {
    git('init', '--initial-branch=trunk')
    git('-c', 'user.name=Historian', '-c', 'user.email=historian@example.invalid', 'commit', '--allow-empty', '-m', 'Fixture')
    git('worktree', 'add', '-b', 'linked', linked)
    for (const projectRoot of [base, linked]) {
      const archive = openArchive(data, resolveProject(projectRoot))
      try {
        for (let offset = 0; offset < 5000; offset += 100) {
          const captured: IncomingEvidence[] = Array.from({ length: 100 }, (_unused, index) => ({
            kind: 'turn.start', projectRoot, sourceId: 'event-' + (offset + index),
            sessionId: projectRoot === base ? 'base-session' : 'linked-session', actor: 'user',
            sequence: offset + index, observedAt: 1000 + offset + index, path: undefined, text: 'Unrelated archive event',
          }))
          expect(archive.capture(captured)).toBe(100)
        }
      } finally {
        archive.close()
      }
    }
    const archive = openArchive(data, resolveProject(base))
    const unrelated = openArchive(data, resolveProject(other))
    try {
      const foreign = unrelated.bind({ projectRoot: other, sessionId: 'foreign', toolUseId: 'note', operation: 'record_note' })
      unrelated.record('record_note', foreign, 'Foreign archive text')
      const note = archive.bind({ projectRoot: base, sessionId: 'base-session', toolUseId: 'note', operation: 'record_note' })
      const receipt = archive.record('record_note', note, 'Portable report target')
      const concurrent = Bun.spawn([process.execPath, resolve('source/host.ts'), 'manage', 'history'], {
        env: { ...env, HISTORIAN_DATA_DIRECTORY: data }, cwd: other, stdout: 'pipe', stderr: 'pipe',
      })
      const binding = archive.bind({ projectRoot: base, sessionId: 'base-session', toolUseId: 'export', operation: 'generate_artifact' })
      const bundle = publication.parse(archive.artifact(binding, { query: 'Portable report target', limit: 1 }))
      expect(archive.status().observations).toBe(10001)
      const output = readFileSync(join(bundle.path, 'history.json'), 'utf8')
      const content = JSON.parse(output)
      expect(content.entries).toHaveLength(1)
      expect(content.entries[0].id).toBe(receipt.id)
      expect(output).not.toContain('Unrelated archive event')
      expect(output).not.toContain('Foreign archive text')
      expect(await concurrent.exited).toBe(0)
      expect(await new Response(concurrent.stdout).text()).toContain('Foreign archive text')
    } finally {
      archive.close()
      unrelated.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('an export without a limit reads the whole selected range, and a limit says what it left out', () => {
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'historian-whole-range-')))
  const archive = openArchive(join(projectRoot, 'archive'), resolveProject(projectRoot))
  const publication = z.object({ path: z.string() })
  const bind = (operation: 'record_note' | 'generate_artifact') =>
    archive.bind({ projectRoot, sessionId: 'long-session', toolUseId: crypto.randomUUID(), operation })
  try {
    // More notes than three pages of the lookup hold.
    for (let index = 0; index < 230; index++) archive.record('record_note', bind('record_note'), 'Step ' + index + ' of the long build.', { now: Date.now() - 230 + index })
    const read = (input: object) => {
      const data: ArtifactData = JSON.parse(readFileSync(join(publication.parse(archive.artifact(bind('generate_artifact'), input)).path, 'history.json'), 'utf8'))
      return data
    }
    // Routine activity nobody cited is counted, not listed.
    expect(archive.capture(captureBatch.parse({ events: [1, 2, 3].map(sequence => ({
      projectRoot, sessionId: 'long-session', sourceId: 'routine-' + sequence, sequence, kind: 'tool.call', actor: 'tool', tool: 'test', outcome: 'success', observedAt: Date.now(),
    })) }).events)).toBe(3)
    const whole = read({})
    expect(whole.entries).toHaveLength(230)
    expect(whole.omissions).toEqual(['Captured activity not listed: 3 records that no decision or note cites. The timeline and build guide cover them.'])
    expect(whole.entries.at(0)?.text).toBe('Step 0 of the long build.')
    expect(whole.entries.at(-1)?.text).toBe('Step 229 of the long build.')
    expect(whole.omissions.filter(item => item.startsWith('Selection limit'))).toEqual([])
    const latest = read({ limit: 20 })
    expect(latest.entries.filter(entry => entry.kind === 'note').map(entry => entry.text)).toEqual(Array.from({ length: 17 }, (_unused, index) => `Step ${213 + index} of the long build.`))
    expect(latest.entries.filter(entry => entry.kind === 'observation')).toHaveLength(3)
    expect(latest.omissions).toContain('Selection limit reached: the latest 20 records are shown')
  } finally {
    archive.close()
    rmSync(projectRoot, { recursive: true, force: true })
  }
})
