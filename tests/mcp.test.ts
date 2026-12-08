import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { PNG } from 'pngjs'
import { z } from 'zod'
import { openArchive, operation } from '../source/archive'
import { archiveFilename } from '../source/archive-storage'
import { captureBatch } from '../source/capture-record'
import { resolveProject } from '../source/project-identity'

type StdioFixture = {
  project: string
  archive: ReturnType<typeof openArchive>
  foreign: ReturnType<typeof openArchive>
  client: Client
  binding: (tool: z.infer<typeof operation>, foreignBinding?: boolean) => string
  call: (tool: z.infer<typeof operation>, args: Record<string, unknown>, token?: string) => ReturnType<Client['callTool']>
}

async function withStdio(check: (fixture: StdioFixture) => Promise<void>, prepare?: (project: string) => void) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'historian-mcp-')))
  const project = join(directory, 'project')
  const foreignProject = join(directory, 'foreign')
  const data = join(directory, 'archive')
  mkdirSync(project)
  mkdirSync(foreignProject)
  prepare?.(project)
  const archive = openArchive(data, resolveProject(project))
  const foreign = openArchive(data, resolveProject(foreignProject))
  const client = new Client({ name: 'historian-test', version: '1' })
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve('source/host.ts'), 'serve'], cwd: project,
    env: { HISTORIAN_DATA_DIRECTORY: data, CLAUDE_PROJECT_DIR: project },
    stderr: 'pipe',
  })

  function binding(tool: z.infer<typeof operation>, foreignBinding = false) {
    return (foreignBinding ? foreign : archive).bind({
      projectRoot: foreignBinding ? foreignProject : project,
      sessionId: 'session', toolUseId: randomUUID(), operation: tool,
    })
  }

  async function call(tool: z.infer<typeof operation>, args: Record<string, unknown>, token: string = binding(tool)) {
    return client.callTool({ name: tool, arguments: { ...args, historianBinding: token } })
  }

  try {
    await client.connect(transport)
    await check({ project, archive, foreign, client, binding, call })
  } finally {
    await client.close()
    archive.close()
    foreign.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

test('stdio writes scoped notes and retains amendments and linked images', () =>
  withStdio(async ({ project, foreign, client, binding, call }) => {
    const listed = await client.listTools()
    expect(listed.tools.map(tool => tool.name)).toEqual([
      'record_process_review', 'record_decisions', 'record_note', 'save_image', 'search_history', 'search_events', 'get_event', 'get_history', 'generate_artifact',
      'list_process_experiments', 'get_usage',
    ])
    expect(listed.tools.find(tool => tool.name === 'get_history')?.annotations?.readOnlyHint).toBe(true)
    // An export asked for without a limit covers the whole selection, so the tool must not supply one.
    expect(z.object({ properties: z.object({ limit: z.object({ default: z.unknown().optional() }) }) })
      .parse(listed.tools.find(tool => tool.name === 'generate_artifact')?.inputSchema).properties.limit.default).toBeUndefined()
    expect(listed.tools.find(tool => tool.name === 'get_usage')?.annotations?.readOnlyHint).toBe(true)
    const usage = { session: 'session', from: 0, to: Date.now() }
    expect((await client.callTool({ name: 'get_usage', arguments: usage })).structuredContent)
      .toEqual({ code: 'historian_context_unavailable' })
    expect((await call('get_usage', usage)).structuredContent).toMatchObject({ window: usage })

    const receipt = z.object({ id: z.uuid(), projectRoot: z.string() })
    const request = { text: 'Pick SQLite for offline history.', kind: 'decision', retryKey: 'storage-decision' }
    const first = receipt.parse((await call('record_note', request)).structuredContent)
    expect(first.projectRoot).toBe(project)
    expect(receipt.parse((await call('record_note', request)).structuredContent).id).toBe(first.id)
    expect((await call('record_note', { ...request, text: 'Changed payload' })).structuredContent).toEqual({ code: 'historian_source_conflict' })

    const external = foreign.record('record_note', binding('record_note', true), 'Foreign record')
    expect((await call('record_note', { text: 'Foreign citation', evidenceIds: [external.id] })).structuredContent)
      .toEqual({ code: 'historian_reference_unavailable' })
    // A binding the host issued for another project reads that project and nothing of this one.
    expect((await call('get_history', { id: first.id }, binding('get_history', true))).structuredContent)
      .toEqual({ code: 'historian_reference_unavailable' })
    expect((await call('get_history', { id: first.id }, randomUUID())).structuredContent)
      .toEqual({ code: 'historian_context_unavailable' })

    const correction = receipt.parse((await call('record_note', {
      text: 'Correction. SQLite stays local and the export is portable.', kind: 'correction',
      amends: first.id, evidenceIds: [first.id],
    })).structuredContent)
    const png = new PNG({ width: 2, height: 1 })
    png.data.fill(255)
    const path = join(project, 'chart.png')
    writeFileSync(path, PNG.sync.write(png))
    const imageRequest = { path: 'chart.png', caption: 'Storage choice', anchor: first.id, retryKey: 'chart' }
    const image = receipt.parse((await call('save_image', imageRequest)).structuredContent)
    rmSync(path)
    const stored = await call('get_history', { id: image.id, includeImage: true })
    expect(stored.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'image', mimeType: 'image/png' })]))
    expect(receipt.parse((await call('save_image', imageRequest)).structuredContent).id).toBe(image.id)
    const lookup = binding('get_history')
    const resolved = (await call('get_history', { id: first.id }, lookup)).structuredContent
    expect(resolved).toMatchObject({
      text: request.text,
      provenance: { source: 'note', actor: 'model', session: 'session', worktree: project },
      effectiveText: 'Correction. SQLite stays local and the export is portable.',
      revisions: [{ receipt: { id: correction.id } }],
      attachments: [{ id: image.id, image: { width: 2, height: 1 } }],
    })
    expect((await call('get_history', { id: first.id }, lookup)).structuredContent)
      .toEqual({ code: 'historian_context_unavailable' })
    expect((await call('get_history', { id: correction.id })).structuredContent).toMatchObject({
      evidence: [{ id: first.id, text: request.text }],
    })
  }))

test('a note bound to the project a session moved into is recorded there, by a server launched in the first project', () =>
  withStdio(async ({ project, archive, foreign, call, binding }) => {
    const foreignProject = join(project, '..', 'foreign')
    const receipt = z.object({ id: z.uuid(), projectRoot: z.string() })
    // The host issues the binding for the project the session is in now. The server still runs where the session began.
    const moved = receipt.parse((await call('record_note', { text: 'Recorded after the move.' }, binding('record_note', true))).structuredContent)
    expect(moved.projectRoot).toBe(foreignProject)
    expect(foreign.history().map(row => row.receipt.id)).toContain(moved.id)
    expect(archive.history().map(row => row.receipt.id)).not.toContain(moved.id)
    // A binding is spent once, wherever it was issued, and a search through one finds only its own project.
    const spent = binding('record_note', true)
    await call('record_note', { text: 'Second note after the move.' }, spent)
    expect((await call('record_note', { text: 'Reused binding.' }, spent)).structuredContent).toEqual({ code: 'historian_context_unavailable' })
    archive.record('record_note', binding('record_note'), 'Recorded before the move.')
    expect((await call('search_history', { query: 'recorded' }, binding('search_history', true))).structuredContent)
      .toMatchObject({ matches: [{ id: moved.id }], nextOffset: null })
    expect((await call('search_history', { query: 'before' }, binding('search_history', true))).structuredContent)
      .toMatchObject({ matches: [] })
  }))

test('a binding in another archive is refused unless its own project resolves to that archive', () =>
  withStdio(async ({ project, archive, foreign, call, binding }) => {
    const data = join(project, '..', 'archive')
    const foreignArchive = archiveFilename(data, resolveProject(join(project, '..', 'foreign')).archiveId)
    for (const root of [project, join(project, '..', 'removed'), 'relative']) {
      const token = binding('record_note', true)
      {
        using database = new Database(foreignArchive)
        database.run('UPDATE bindings SET project_root = ? WHERE token = ?', [root, token])
      }
      expect((await call('record_note', { text: 'Refused.' }, token)).structuredContent).toEqual({ code: 'historian_context_unavailable' })
      using database = new Database(foreignArchive, { readonly: true })
      expect(database.query('SELECT 1 FROM bindings WHERE token = ?').get(token)).not.toBeNull()
    }
    expect(archive.history()).toEqual([])
    expect(foreign.history()).toEqual([])
  }))

test('a note bound to a folder inside the launch repository is recorded for that folder', () =>
  withStdio(async ({ project, archive, call }) => {
    const folder = join(project, 'packages', 'application')
    expect(resolveProject(folder).archiveId).toBe(resolveProject(project).archiveId)
    // The Mod binds from the folder the session is in, as the companion's bind command does.
    const nested = openArchive(join(project, '..', 'archive'), resolveProject(folder))
    const token = nested.bind({ projectRoot: folder, sessionId: 'session', toolUseId: randomUUID(), operation: 'record_note' })
    nested.close()
    const receipt = z.object({ id: z.uuid(), projectRoot: z.string() })
      .parse((await call('record_note', { text: 'Recorded inside the launch repository.' }, token)).structuredContent)
    expect(receipt.projectRoot).toBe(folder)
    expect(archive.history().map(row => row.receipt.id)).toEqual([receipt.id])
  }, project => {
    mkdirSync(join(project, 'packages', 'application'), { recursive: true })
    expect(Bun.spawnSync(['git', 'init', '--quiet', project]).exitCode).toBe(0)
  }))

test('a note bound to a folder inside another repository is recorded in that repository', () =>
  withStdio(async ({ project, call }) => {
    const data = join(project, '..', 'archive')
    const folder = join(project, '..', 'repository', 'packages', 'application')
    mkdirSync(folder, { recursive: true })
    expect(Bun.spawnSync(['git', 'init', '--quiet', join(project, '..', 'repository')]).exitCode).toBe(0)
    const nested = openArchive(data, resolveProject(folder))
    try {
      const token = nested.bind({ projectRoot: folder, sessionId: 'session', toolUseId: randomUUID(), operation: 'record_note' })
      const receipt = z.object({ id: z.uuid(), projectRoot: z.string() })
        .parse((await call('record_note', { text: 'Recorded inside the repository.' }, token)).structuredContent)
      expect(receipt.projectRoot).toBe(folder)
      expect(nested.history().map(row => row.receipt.id)).toEqual([receipt.id])
    } finally {
      nested.close()
    }
  }))

test('an open Claude MCP connection retains evidence and accepts Codex writes after git init', () =>
  withStdio(async ({ project, archive, call }) => {
    const request = { text: 'An opening choice.', retryKey: 'opening-choice' }
    const receipt = z.object({ id: z.uuid(), archiveId: z.string() })
    const data = join(project, '..', 'archive')
    const capture = { events: [{
      kind: 'session.append', sourceId: 'opening-prompt', projectRoot: project, sessionId: 'claude-opening',
      actor: 'user', observedAt: Date.now(), sequence: 1, text: 'Start with the archive.',
    }] }
    function writeCapturedPrompt() {
      const writer = Bun.spawnSync([process.execPath, resolve('source/host.ts'), 'capture'], {
        cwd: project, env: { ...process.env, HISTORIAN_DATA_DIRECTORY: data, HISTORIAN_CAPTURE_MODE: 'mod' },
        stdin: Buffer.from(JSON.stringify(capture)),
      })
      expect(writer.exitCode).toBe(0)
    }
    writeCapturedPrompt()
    const opening = archive.history()[0].receipt
    const first = receipt.parse((await call('record_note', request)).structuredContent)
    const initialized = Bun.spawnSync(['git', 'init', '-q'], { cwd: project, env: { ...process.env, GIT_CONFIG_COUNT: '0' } })
    expect(initialized.exitCode).toBe(0)
    writeCapturedPrompt()
    expect(receipt.parse((await call('record_note', request)).structuredContent)).toEqual(first)

    const codex = new Client({ name: 'historian-codex-test', version: '1' })
    const threadId = randomUUID()
    const turnId = randomUUID()
    try {
      await codex.connect(new StdioClientTransport({
        command: process.execPath, args: [resolve('source/host.ts'), 'serve', 'codex'], cwd: project,
        env: { HISTORIAN_DATA_DIRECTORY: data },
      }))
      const bound = await codex.callTool({
        name: 'bind_codex_turn', arguments: { cwd: project, session_id: threadId, turn_id: turnId },
        _meta: { threadId },
      })
      expect(bound.isError).toBeFalsy()
      const linked = await codex.callTool({
        name: 'record_note', arguments: { text: 'A follow-up after Git initialization.', evidenceIds: [first.id] },
        _meta: { callId: 'follow-up', 'x-codex-turn-metadata': { session_id: threadId, thread_id: threadId, turn_id: turnId } },
      })
      const next = receipt.parse(linked.structuredContent)
      expect(next.archiveId).toBe(first.archiveId)
      // A Codex turn records decisions through the same turn binding, with no token in the arguments.
      const decided = await codex.callTool({
        name: 'record_decisions',
        arguments: {
          claims: [{ key: 'follow-up', topic: 'Setup', statement: 'A follow-up note was recorded after Git initialization.', status: 'adopted', attribution: 'unknown', confidence: 'explicit',
            evidence: [{ evidenceId: next.id, quote: 'A follow-up after Git initialization.' }], rationale: null }],
          relationships: [],
        },
        _meta: { callId: 'decide', 'x-codex-turn-metadata': { session_id: threadId, thread_id: threadId, turn_id: turnId } },
      })
      expect(decided.isError, JSON.stringify(decided.content)).toBeFalsy()
      expect(decided.structuredContent).toMatchObject({ state: 'done', duplicates: 0 })
      expect(archive.history().map(({ receipt }) => receipt.id)).toEqual([opening.id, first.id, next.id])
      expect((await call('get_history', { id: next.id })).structuredContent)
        .toMatchObject({ evidence: [{ id: first.id, text: request.text }] })
    } finally {
      await codex.close()
    }
  }))

test('stdio paginates search and reopens frozen exports and cited episodes', () =>
  withStdio(async ({ archive, foreign, binding, call }) => {
    const request = { text: 'Pick SQLite for offline history.' }
    const recordedAt = Date.now() - 1
    const first = archive.record('record_note', binding('record_note'), request.text, { now: recordedAt })
    const correction = archive.record('record_note', binding('record_note'), 'SQLite stays local and the export is portable.', {
      metadata: { kind: 'correction', amends: first.id },
    })
    foreign.record('record_note', binding('record_note', true), 'Foreign record')
    expect((await call('search_history', { query: 'sqlite', limit: 1 })).structuredContent)
      .toMatchObject({ matches: [{ id: correction.id }], nextOffset: 1 })
    expect((await call('search_history', { query: 'sqlite', limit: 1, offset: 1 })).structuredContent)
      .toMatchObject({ matches: [{ id: first.id }], nextOffset: null })
    expect((await call('search_history', { query: 'foreign' })).structuredContent)
      .toMatchObject({ matches: [], nextOffset: null })
    expect((await call('generate_artifact', { preview: true, query: 'sqlite' })).structuredContent)
      .toMatchObject({ count: 2, images: 0 })
    const exported = (await call('generate_artifact', { kind: 'decision-map', query: 'sqlite' })).structuredContent
    const manifestId = z.object({ manifestId: z.string().regex(/^[a-f0-9]{64}$/) }).parse(exported).manifestId
    expect((await call('generate_artifact', { snapshot: manifestId })).structuredContent).toEqual(exported)

    const decided = z.object({ state: z.literal('done'), claims: z.tuple([z.string()]), duplicates: z.literal(0) }).parse((await call('record_decisions', {
      claims: [{ key: 'storage', topic: 'Storage', statement: request.text, status: 'adopted', attribution: 'model', confidence: 'explicit',
        evidence: [{ evidenceId: first.id, quote: request.text }], rationale: null }], relationships: [],
    })).structuredContent)
    const [claimId] = decided.claims
    const episodeId = 'episode:' + claimId
    expect((await call('get_history', { id: episodeId, evidenceDepth: 1 })).structuredContent).toMatchObject({
      id: episodeId, kind: 'episode', members: [{ id: claimId, provenance: { source: 'synthesis', actor: 'model' } }],
      evidence: [{ id: first.id, provenance: { source: 'note', actor: 'model' } }],
    })
    const scoped = { scope: { from: recordedAt, to: recordedAt } }
    expect((await call('get_history', { id: first.id, ...scoped })).structuredContent)
      .toMatchObject({ effectiveText: request.text, revisions: [], scopeOmitted: true })
    expect((await call('get_history', { id: correction.id, ...scoped })).structuredContent)
      .toEqual({ code: 'historian_reference_unavailable' })
    expect((await call('get_history', { id: episodeId }, binding('get_history', true))).structuredContent)
      .toEqual({ code: 'historian_reference_unavailable' })
  }))

test('stdio searches the full record and reads one event, scoped to the project and redacted', () =>
  withStdio(async ({ project, archive, call, binding }) => {
    const sessionId = 'c0ffee00-0000-4000-8000-000000000001'
    const store = join(project, '..', 'host-store')
    mkdirSync(store)
    const transcriptPath = join(store, sessionId + '.jsonl')
    const line = (uuid: string, extra: object) => JSON.stringify({ uuid, timestamp: '2026-12-01T10:00:00Z', cwd: project, gitBranch: 'main', sessionId, ...extra })
    writeFileSync(transcriptPath, [
      line('u1', { type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Deploy the worker.' } }),
      line('a1', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_deploy', name: 'Bash', input: { command: 'wrangler deploy --var TOKEN=ghp_abcdefghijklmnop' } }] } }),
      line('u2', { type: 'user', toolUseResult: 'Error: Exit code 1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_deploy', is_error: true, content: 'Error: Exit code 1' }] } }),
    ].join('\n') + '\n')
    archive.backfill(store, 'claude')
    const found = (await call('search_events', { query: 'wrangler', outcome: 'error' })).structuredContent
    expect(found).toMatchObject({ matches: [{ id: sessionId + ':toolu_deploy', kind: 'command', outcome: 'error', branch: 'main' }], next: null })
    expect(JSON.stringify(found)).not.toContain('abcdefghijklmnop')
    const event = (await call('get_event', { id: sessionId + ':toolu_deploy' })).structuredContent
    expect(event).toMatchObject({ body: 'wrangler deploy --var TOKEN=[redacted]', output: 'Error: Exit code 1' })
    expect((await call('get_event', { id: 'missing' })).isError).toBe(true)
    // A binding issued for another project searches that project, which holds none of this one's events.
    expect((await call('search_events', { query: 'wrangler' }, binding('search_events', true))).structuredContent).toMatchObject({ matches: [] })
  }))

test('a local owner correction takes precedence over a later model amendment and stays in the portable history', () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'historian-owner-correction-')))
  const data = join(project, 'archive')
  const archive = openArchive(data, resolveProject(project))
  const binding = (tool: z.infer<typeof operation>) => archive.bind({
    projectRoot: project, sessionId: 'model-session', toolUseId: randomUUID(), operation: tool,
  })
  try {
    const originalText = 'Pick SQLite for offline history.'
    const ownerText = 'Owner: SQLite applies only to offline test history.'
    const first = archive.record('record_note', binding('record_note'), originalText)
    const owner = Bun.spawnSync([process.execPath, resolve('source/host.ts'), 'manage', 'correct', first.id], {
      cwd: project, env: { ...process.env, HISTORIAN_DATA_DIRECTORY: data },
      stdin: Buffer.from(JSON.stringify({ text: ownerText })),
    })
    expect(owner.exitCode, owner.stderr.toString()).toBe(0)
    const ownerReceipt = z.object({ id: z.uuid(), actor: z.literal('user') }).parse(JSON.parse(owner.stdout.toString()))
    const laterModel = archive.record('record_note', binding('record_note'), 'Model suggestion: use SQLite for all history.', {
      metadata: { kind: 'correction', amends: ownerReceipt.id },
    })
    expect(archive.read('get_history', binding('get_history'), { id: first.id })).toMatchObject({
      text: originalText, effectiveText: ownerText,
      revisions: expect.arrayContaining([
        expect.objectContaining({ receipt: expect.objectContaining({ id: ownerReceipt.id, actor: 'user' }) }),
        expect.objectContaining({ receipt: expect.objectContaining({ id: laterModel.id, actor: 'model' }) }),
      ]),
    })
    const output = z.object({ path: z.string() }).parse(archive.artifact(binding('generate_artifact'), {}))
    const json = JSON.parse(readFileSync(join(output.path, 'history.json'), 'utf8'))
    expect(json.entries.find((entry: { id: string }) => entry.id === first.id)).toMatchObject({
      text: ownerText, original: originalText, revisions: [{ id: ownerReceipt.id, actor: 'user' }, { id: laterModel.id, actor: 'model' }],
    })
  } finally {
    archive.close()
    rmSync(project, { recursive: true, force: true })
  }
})

test('a model-authored note links to a host-attested recording request from its own turn', () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'historian-request-evidence-')))
  const archive = openArchive(join(project, 'archive'), resolveProject(project))
  const context = { projectRoot: project, sessionId: 'host-session', turnId: 'user-turn' }
  try {
    const note = archive.record('record_note', archive.bind({
      ...context, operation: 'record_note', toolUseId: 'write', recordingRequest: 'prompt-source',
    }), 'The project chose SQLite.')
    const read = () => archive.read('get_history', archive.bind({
      ...context, operation: 'get_history', toolUseId: randomUUID(),
    }), { id: note.id })
    expect(read()).toMatchObject({ recordingRequestEvidence: null, provenance: { actor: 'model', recordingRequest: 'prompt-source' } })
    expect(archive.capture(captureBatch.parse({ events: [{
      ...context, actor: 'user', kind: 'session.append', sourceId: 'prompt-source', observedAt: Date.now(), sequence: 1,
      text: 'Please record this decision in Historian.',
    }] }).events)).toBe(1)
    const requestId = archive.history().find(row => 'sourceId' in row.receipt)?.receipt.id
    expect(typeof requestId).toBe('string')
    expect(read()).toMatchObject({ recordingRequestEvidence: requestId, evidence: [
      { id: requestId, provenance: { actor: 'user', turn: 'user-turn' } },
    ] })
    const artifact = z.object({ path: z.string() }).parse(archive.artifact(archive.bind({
      ...context, operation: 'generate_artifact', toolUseId: 'export',
    }), {}))
    const reader = readFileSync(join(artifact.path, 'index.html'), 'utf8')
    expect(reader).toContain('User recording request')
    expect(reader).toContain('href="#e-' + requestId + '"')
  } finally {
    archive.close()
    rmSync(project, { force: true, recursive: true })
  }
})

test('re-extracting the same cited assertion honors its owner correction across claim IDs', () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'historian-correction-replay-')))
  const archive = openArchive(join(project, 'archive'), resolveProject(project))
  const binding = (tool: z.infer<typeof operation>) => archive.bind({
    projectRoot: project, sessionId: 'storage', toolUseId: randomUUID(), operation: tool,
  })
  const text = 'We chose SQLite for offline history. We chose SQLite snapshots for portability.'
  const correction = 'SQLite is only approved for offline test history.'
  const accepted = z.object({ state: z.literal('done'), claims: z.array(z.string()), duplicates: z.number() })
  try {
    const original = archive.record('record_note', binding('record_note'), text)
    const old = { key: 'offline', topic: 'Storage', statement: 'SQLite was approved for offline history.', status: 'adopted',
      attribution: 'model', confidence: 'explicit', evidence: [{ evidenceId: original.id, quote: 'We chose SQLite for offline history.' }],
      rationale: null }
    const extract = (claims: unknown[]) => accepted.parse(archive.decide(binding('record_decisions'), { claims, relationships: [] }))
    const [oldId] = extract([old]).claims
    const amendment = archive.record('record_note', binding('record_note'), correction, {
      actor: 'user', metadata: { kind: 'correction', amends: z.string().parse(oldId) },
    })
    const replay = { ...old, key: 'replay', evidence: [{ evidenceId: original.id, quote: 'SQLite for offline history.' }] }
    const separate = { ...old, key: 'snapshots', statement: 'SQLite snapshots were approved for portability.',
      evidence: [{ evidenceId: original.id, quote: 'We chose SQLite snapshots for portability.' }] }
    // An archive written before decisions were recorded on request can hold the same assertion twice.
    const repeated = randomUUID()
    {
      using database = new Database(archiveFilename(join(project, 'archive'), resolveProject(project).archiveId))
      database.run('INSERT INTO synthesis_result VALUES (?, ?, ?, ?, ?, ?, ?)',
        [repeated, 'repeated', 'earlier-model', 'earlier-recipe', 'decision activity', JSON.stringify({ claims: [replay], relationships: [] }), Date.now()])
      database.run('INSERT INTO synthesis_result_source VALUES (?, ?, ?, ?)', [repeated, JSON.stringify([original.id]), Date.now(), Date.now()])
    }
    const again = extract([replay, separate])
    expect(again.duplicates).toBe(1)
    expect(again.claims).toHaveLength(1)
    const id = repeated + ':' + replay.key
    expect(archive.read('get_history', binding('get_history'), { id })).toMatchObject({
      text: old.statement, effectiveText: correction,
      revisions: [{ receipt: { id: amendment.id, actor: 'user' }, text: correction }],
    })
    const otherId = z.string().parse(again.claims[0])
    expect(archive.read('get_history', binding('get_history'), { id: otherId })).toMatchObject({
      effectiveText: separate.statement, revisions: [],
    })
    const exported = z.object({ path: z.string() }).parse(archive.artifact(binding('generate_artifact'), { topic: 'Storage' }))
    const data = JSON.parse(readFileSync(join(exported.path, 'history.json'), 'utf8'))
    expect(data.entries.find((entry: { id: string }) => entry.id === id)).toMatchObject({
      original: old.statement, text: correction,
    })
  } finally {
    archive.close()
    rmSync(project, { recursive: true, force: true })
  }
})

test('saved process reviews retain scoped evidence, experiments and dated outcomes across archive opens', () =>
  withStdio(async ({ project, archive, foreign, binding, call }) => {
    const evidence = archive.record('record_note', binding('record_note'), 'Rollback owner was named during review.')
    const outside = foreign.record('record_note', binding('record_note', true), 'Other project')
    const proposal = { finding: 0, change: 'Ask for a rollback owner during intake.', successMeasure: 'No plans reopen for missing owners.' }
    const findings = [{ stage: 'intake', kind: 'observation', text: 'The rollback owner was named late.', evidenceIds: [evidence.id] }]
    const review = { scope: { session: 'session', topic: 'Migrations' }, findings, proposals: [proposal] }
    expect((await call('record_process_review', { ...review, scope: { session: 'wrong' } })).structuredContent)
      .toEqual({ code: 'historian_reference_unavailable' })
    expect((await call('record_process_review', { ...review, findings: [{ ...findings[0], evidenceIds: [outside.id] }] })).structuredContent)
      .toEqual({ code: 'historian_reference_unavailable' })
    const { id } = z.object({ id: z.uuid() }).parse((await call('record_process_review', review)).structuredContent)
    const filters = { limit: 5, offset: 0 }
    expect(archive.pane(filters, false, undefined, { action: 'list', offset: 0 })).toMatchObject({
      reviews: [{ id, findings: 1, label: 'Migrations' }],
    })
    const experimentId = randomUUID()
    const experiment = { action: 'experiment' as const, reviewId: id, id: experimentId, ...proposal }
    const outcome = { action: 'outcome' as const, reviewId: id, experimentId, id: randomUUID(), text: 'One of five plans reopened.' }
    expect(archive.pane(filters, false, undefined, experiment)).toEqual({ saved: experimentId })
    expect(archive.pane(filters, false, undefined, experiment)).toEqual({ saved: experimentId })
    expect(archive.pane(filters, false, undefined, outcome)).toEqual({ saved: outcome.id })
    const later = { ...outcome, id: randomUUID(), text: 'The following five plans stayed closed.' }
    expect(archive.pane(filters, false, undefined, later)).toHaveProperty('saved')
    expect((await call('list_process_experiments', { topic: 'migrations' })).structuredContent).toMatchObject({
      experiments: [{ id: experimentId, reviewId: id, ...proposal, outcomes: [{ id: later.id }, { id: outcome.id }] }],
      nextOffset: null,
    })
    expect((await call('list_process_experiments', { topic: 'unrelated' })).structuredContent).toMatchObject({ experiments: [] })
    expect((await call('list_process_experiments', { from: Date.now() + 60_000 })).structuredContent).toMatchObject({
      experiments: [{ id: experimentId, outcomes: [] }],
    })
    expect((await call('list_process_experiments', {}, binding('list_process_experiments', true))).structuredContent)
      .toMatchObject({ experiments: [] })
    const assessment = { experimentId, result: 'missed', recommendation: 'change', reason: 'One plan reopened.', outcomeIds: [outcome.id, later.id] }
    const followUp = { scope: review.scope, findings: [], assessments: [assessment] }
    expect((await call('record_process_review', { ...followUp, assessments: [{ ...assessment, outcomeIds: [randomUUID()] }] })).structuredContent)
      .toEqual({ code: 'historian_reference_unavailable' })
    expect((await call('record_process_review', { ...followUp, assessments: [{ ...assessment, outcomeIds: [] }] })).structuredContent)
      .toEqual({ code: 'historian_invalid_process_assessment' })
    expect((await call('record_process_review', { ...followUp, scope: { ...followUp.scope, from: Date.now() + 60_000 } })).structuredContent)
      .toEqual({ code: 'historian_reference_unavailable' })
    const followUpId = z.object({ id: z.uuid() }).parse((await call('record_process_review', followUp)).structuredContent).id
    const reopened = openArchive(resolve(project, '../archive'), resolveProject(project))
    try {
      expect(reopened.pane(filters, false, undefined, { action: 'read', reviewId: id })).toMatchObject({
        review: { findings, proposals: [proposal], experiments: [{
          id: experimentId, ...proposal, outcomes: [
            { at: expect.any(Number), text: outcome.text },
            { at: expect.any(Number), text: 'The following five plans stayed closed.' },
          ],
        }] },
      })
      expect(() => foreign.pane(filters, false, undefined, { action: 'read', reviewId: id })).toThrow('historian_reference_unavailable')
      expect(reopened.pane(filters, false, undefined, { action: 'read', reviewId: followUpId })).toMatchObject({
        review: { followUps: [{ ...assessment, change: proposal.change, successMeasure: proposal.successMeasure,
          outcomes: [{ id: outcome.id, text: outcome.text }, { id: later.id, text: later.text }] }] },
      })
      expect(() => reopened.pane(filters, false, undefined, { ...outcome, text: 'Different replay' })).toThrow('historian_source_conflict')
      reopened.purge(resolveProject(project).archiveId)
      expect(reopened.pane(filters, false, undefined, { action: 'list', offset: 0 })).toMatchObject({ reviews: [] })
    } finally {
      reopened.close()
    }
  }))
