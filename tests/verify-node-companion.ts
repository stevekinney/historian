import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { backup, DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { archiveFilename } from '../source/archive-storage.ts'
import { resolveProject } from '../source/project-identity.ts'

const source = process.argv[2]
assert(!process.versions.bun, 'Run this verifier with Node.')
assert(source && isAbsolute(source), 'Pass the absolute path to an existing history.sqlite.')
const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'historian-node-')))
const project = join(fixture, 'project')
const host = fileURLToPath(new URL('../source/host.ts', import.meta.url))
const dataDirectory = join(fixture, 'archives')
const claudeSession = randomUUID()
const companion = fileURLToPath(new URL('../source/node-companion.ts', import.meta.url))
const hostEnvironment = {
  HOME: fixture, PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: join(fixture, 'claude'),
  CODEX_HOME: join(fixture, 'codex'), HISTORIAN_DATA_DIRECTORY: dataDirectory, HISTORIAN_CAPTURE_MODE: 'classic',
  CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
}
const run = promisify(execFile)
const options = { env: hostEnvironment, cwd: project, timeout: 45_000 }

function locate(tool: string) {
  const located = spawnSync('which', [tool], { encoding: 'utf8' })
  assert.equal(located.status, 0, tool + ' must be available to the verifier.')
  return located.stdout.trim()
}

function payload(result: { isError?: boolean; content: { text: string }[] }) {
  assert(!result.isError)
  return JSON.parse(result.content[0].text)
}

async function verifyCodex(codex: string, expected: object, expectedOutcome: object) {
  const child = spawn(codex, ['app-server'], { cwd: project, env: hostEnvironment })
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  async function nextMessage() {
    const line = await lines.next()
    assert(!line.done, 'Codex exited before the expected response.')
    return JSON.parse(line.value)
  }
  async function request(method: string, params: object) {
    const current = ++id
    child.stdin.write(JSON.stringify({ id: current, method, params }) + '\n')
    while (true) {
      const message = await nextMessage()
      if (message.id !== current) continue
      assert(!message.error, JSON.stringify(message.error))
      return message.result
    }
  }
  const deadline = setTimeout(() => child.kill(), 45_000)
  child.stderr.resume()
  try {
    await request('initialize', { clientInfo: { name: 'historian-node-test', version: '0.1.0' }, capabilities: { experimentalApi: true } })
    child.stdin.write('{"method":"initialized"}\n')
    const { data } = await request('hooks/list', { cwds: [project] })
    const hooks: { key: string; currentHash: string; command: string; sourcePath: string }[] = data[0].hooks
    assert.equal(hooks.length, 1)
    const [hook] = hooks
    assert.equal(hook.sourcePath, join(hostEnvironment.CODEX_HOME, 'hooks.json'))
    assert.equal(hook.command, (await sessionHook('codex')).SessionStart[0].hooks[0].command)
    await request('config/batchWrite', {
      edits: [{ keyPath: 'hooks.state', mergeStrategy: 'upsert', value: { [hook.key]: { trusted_hash: hook.currentHash } } }],
      reloadUserConfig: true,
    })
    const { thread } = await request('thread/start', { cwd: project, ephemeral: true })
    const result = await request('mcpServer/tool/call', {
      threadId: thread.id, server: 'historian_node', tool: 'archive_summary', arguments: {},
    })
    assert.deepEqual(payload(result), expected)
    const tools = await request('mcpServer/tool/call', {
      threadId: thread.id, server: 'historian_node', tool: 'recent_outcomes', arguments: { limit: 1 },
    })
    assert.deepEqual(payload(tools).outcomes, [expectedOutcome])
    const { turn } = await request('turn/start', {
      threadId: thread.id, input: [{ type: 'text', text: 'Check local archive capture.', text_elements: [] }],
    })
    while (true) {
      const message = await nextMessage()
      if (message.method === 'turn/completed' && message.params.turn.id === turn.id) {
        assert.equal(message.params.turn.status, 'completed', JSON.stringify(message.params.turn.error))
        break
      }
    }
    return thread.id as string
  } finally {
    clearTimeout(deadline)
    child.kill()
    await closed
  }
}

async function verifyClaude(claude: string) {
  let modelInvoked = false
  const server = createServer((request, response) => {
    request.resume()
    if (request.url?.startsWith('/v1/messages/count_tokens')) {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}')
      return
    }
    if (!request.url?.startsWith('/v1/messages')) {
      response.writeHead(404).end()
      return
    }
    modelInvoked = true
    const usage = { input_tokens: 1, output_tokens: 1 }
    const events = [
      { type: 'message_start', message: { id: 'msg_historian_fixture', type: 'message', role: 'assistant', model: 'fixture', content: [], stop_reason: null, usage } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Archive capture checked.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage },
      { type: 'message_stop' },
    ]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
      .end(events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join(''))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address !== 'string')
  try {
    await run(claude, [
      '--settings', JSON.stringify({ hooks: await sessionHook('claude') }),
      '--session-id', claudeSession, '--strict-mcp-config', '--tools', '',
      '-p', 'Check local archive capture.',
    ], { ...options, env: { ...hostEnvironment, ANTHROPIC_API_KEY: 'local-fixture', ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + address.port } })
    assert(modelInvoked, 'Claude did not call the loopback fixture.')
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

async function sessionHook(provider: 'claude' | 'codex') {
  const result = await run(process.execPath, [host, 'local', 'hooks', provider], options)
  return { SessionStart: JSON.parse(result.stdout).hooks.SessionStart }
}

const codexModel = createServer((request, response) => {
  if (request.method !== 'POST' || request.url !== '/v1/responses') {
    response.writeHead(404).end()
    return
  }
  request.resume()
  const events = [
    { type: 'response.created', response: { id: 'resp_fixture' } },
    { type: 'response.output_item.done', item: {
      id: 'msg_fixture', type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'Archive capture checked.' }],
    } },
    { type: 'response.completed', response: { id: 'resp_fixture' } },
  ]
  response.writeHead(200, { 'content-type': 'text/event-stream' })
    .end(events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join(''))
})

try {
  for (const directory of [project, hostEnvironment.CLAUDE_CONFIG_DIR, hostEnvironment.CODEX_HOME]) mkdirSync(directory)
  const runtimes = join(fixture, 'runtimes')
  mkdirSync(runtimes)
  symlinkSync(process.execPath, join(runtimes, 'node'))
  hostEnvironment.PATH = runtimes + ':' + hostEnvironment.PATH
  await run('/bin/sh', ['-c', '! command -v bun >/dev/null 2>&1'], options)
  const { archiveId } = resolveProject(project)
  const archive = archiveFilename(dataDirectory, archiveId)
  mkdirSync(dirname(archive), { recursive: true })
  const command = { command: process.execPath, args: [companion, archive] }
  {
    const live = new DatabaseSync(source, { readOnly: true, timeout: 2500 })
    try { await backup(live, archive) } finally { live.close() }
  }
  const snapshot = new DatabaseSync(archive, { readOnly: true })
  const counts = snapshot.prepare(`
    SELECT count(*) AS observations, count(DISTINCT session_id) AS sessions,
      count(note) AS notes, count(image_sha256) AS attachments FROM observations
  `).get()
  assert(counts && typeof counts.observations === 'number' && typeof counts.sessions === 'number')
  const schemaVersion = snapshot.prepare('PRAGMA user_version').get()?.user_version
  assert(schemaVersion === 1 || schemaVersion === 2)
  const expected = { schemaVersion, ...counts, observations: counts.observations, sessions: counts.sessions }
  const observation = snapshot.prepare(`
    SELECT id, session_id, result FROM observations
    WHERE json_extract(result, '$.kind') = 'tool.call'
    ORDER BY recorded_at DESC, rowid DESC LIMIT 1
  `).get()
  snapshot.close()
  assert('observations' in expected && Number(expected.observations) > 0, 'Use an archive with existing observations.')
  assert(observation && typeof observation.result === 'string', 'Use an archive with a recorded tool outcome.')
  const receipt = JSON.parse(observation.result)
  const expectedOutcome = {
    id: observation.id, session: observation.session_id, recorder: receipt.captureMode ?? null,
    tool: receipt.tool ?? null, outcome: receipt.outcome ?? null, exitCode: receipt.exitCode ?? null,
  }
  await new Promise<void>(resolve => codexModel.listen(0, '127.0.0.1', resolve))
  const address = codexModel.address()
  assert(address && typeof address !== 'string')
  const config = join(hostEnvironment.CODEX_HOME, 'config.toml')
  writeFileSync(config, `model = "fixture-model"\nmodel_provider = "fixture"\n[features]\nhooks = true\n[model_providers.fixture]\nname = "Fixture"\nbase_url = "http://127.0.0.1:${address.port}/v1"\nwire_api = "responses"\n[mcp_servers.historian_node]\ncommand = ${JSON.stringify(command.command)}\nargs = ${JSON.stringify(command.args)}\n`)
  writeFileSync(join(hostEnvironment.CODEX_HOME, 'hooks.json'), JSON.stringify({ hooks: await sessionHook('codex') }))
  const codexSession = await verifyCodex(locate('codex'), expected, expectedOutcome)
  const claudeExpected = { ...expected, schemaVersion: 2, observations: expected.observations + 2, sessions: expected.sessions + 2 }
  await verifyClaude(locate('claude'))
  using recorded = new DatabaseSync(archive, { readOnly: true })
  const rows = recorded.prepare(`
    SELECT session_id, json_extract(result, '$.captureMode') AS host,
      json_extract(result, '$.kind') AS kind, json_extract(result, '$.archiveId') AS archive
    FROM observations WHERE session_id IN (?, ?) ORDER BY session_id
  `).all('classic:' + claudeSession, 'codex:' + codexSession).map(row => ({ ...row }))
  assert.deepEqual(rows, [
    { session_id: 'classic:' + claudeSession, host: 'classic', kind: 'session.start', archive: archiveId },
    { session_id: 'codex:' + codexSession, host: 'codex', kind: 'session.start', archive: archiveId },
  ])
  assert.equal(recorded.prepare('SELECT count(*) AS count FROM observations').get()?.count, claudeExpected.observations)
  assert.equal(recorded.prepare('PRAGMA user_version').get()?.user_version, claudeExpected.schemaVersion)
  assert.equal(recorded.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
  console.log('Claude Code and Codex recorded distinct session starts in the same existing archive. ' + JSON.stringify(claudeExpected))

  const note = 'Verify an explicit Node archive write.'
  const input = JSON.stringify({ text: note, retryKey: randomUUID() })
  const noteArguments = [host, 'local', 'note']
  const firstNote = spawnSync(process.execPath, noteArguments, { ...options, input, encoding: 'utf8' })
  const retriedNote = spawnSync(process.execPath, noteArguments, { ...options, input, encoding: 'utf8' })
  assert.equal(firstNote.status, 0, firstNote.stderr)
  assert.equal(retriedNote.status, 0, retriedNote.stderr)
  assert.deepEqual(JSON.parse(firstNote.stdout), JSON.parse(retriedNote.stdout))
  const noteId = JSON.parse(firstNote.stdout).id
  assert.equal(recorded.prepare('SELECT note FROM observations WHERE id = ?').get(noteId)?.note, note)
  assert.equal(recorded.prepare('SELECT count(*) AS count FROM observations').get()?.count, claudeExpected.observations + 1)
  console.log('Node also recorded a manual note and returned the same receipt on retry.')
} finally {
  codexModel.closeAllConnections()
  await new Promise<void>(resolve => codexModel.close(() => resolve()))
  rmSync(fixture, { recursive: true, force: true })
}
