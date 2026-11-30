import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { z } from 'zod'

const note = 'Installed Node plugin wrote this note.'
const noteTool = 'mcp__plugin_historian_historian__record_note'
const notePrompt = 'Please record this note in Historian: ' + note
export const codexNoteText = 'Installed Codex plugin wrote this note.'
export const codexImagePath = 'historian-screenshot.png'
export const codexImageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4AWP4DwQACfsD/c8LaHIAAAAASUVORK5CYII=', 'base64')

/** Checks the MCP App resource and the exact installed evidence round trip. */
export async function verifyInstalledTimeline(codexInstall: string, project: string, environment: Record<string, string>, decision: string, source: string) {
  const client = new Client({ name: 'historian-timeline-test', version: '1' })
  try {
    await client.connect(new StdioClientTransport({
      command: join(codexInstall, 'dist/historian'), args: ['serve', 'codex'], cwd: codexInstall, env: environment,
    }))
    const { tools } = await client.listTools()
    const timeline = tools.find(tool => tool.name === 'open_historian_timeline')
    const uri = 'ui://historian/timeline.html'
    assert.deepEqual(timeline?._meta?.ui, { resourceUri: uri })
    assert(timeline?.annotations?.readOnlyHint)
    assert.deepEqual(tools.find(tool => tool.name === 'read_timeline_evidence')?._meta?.ui, { visibility: ['app'] })
    const { contents: [resource] } = await client.readResource({ uri })
    assert.equal(resource.mimeType, 'text/html;profile=mcp-app')
    assert('text' in resource && resource.text.includes('Back to previous evidence'))

    const open = (_meta?: Record<string, unknown>) => client.callTool({ name: 'open_historian_timeline', _meta })
    const threadId = randomUUID()
    const turnId = randomUUID()
    const metadata = { callId: 'timeline-test', 'x-codex-turn-metadata': { session_id: threadId, thread_id: threadId, turn_id: turnId } }
    assert((await open(metadata)).isError, 'A model request cannot establish its own project binding.')
    const binding = await client.callTool({
      name: 'bind_codex_turn', arguments: { cwd: project, session_id: threadId, turn_id: turnId }, _meta: { threadId },
    })
    assert(!binding.isError)
    assert((await open()).isError, 'An open request requires host metadata even after binding.')
    const result = await open(metadata)
    assert(!result.isError, JSON.stringify(result.content))
    const { panel, entries } = z.object({ panel: z.uuid(), entries: z.array(z.object({ id: z.string() })) }).parse(result._meta)
    assert(entries.some(entry => entry.id === decision))
    assert(!JSON.stringify(result.content).includes(panel))

    const read = (id: string, token = panel) => client.callTool({ name: 'read_timeline_evidence', arguments: { panel: token, id } })
    assert((await read(decision, randomUUID())).isError)
    assert((await read(randomUUID())).isError)
    const record = z.object({ id: z.string(), references: z.array(z.object({ id: z.string() })), provenance: z.object({ session: z.string().nullish() }) })
    const selectedResult = await read(decision)
    assert(!selectedResult.isError, JSON.stringify(selectedResult.content))
    const selected = record.parse(selectedResult._meta?.record)
    assert.equal(selected.id, decision)
    assert(selected.references.some(reference => reference.id === source))
    const linkedResult = await read(source)
    assert(!linkedResult.isError, JSON.stringify(linkedResult.content))
    const linked = record.parse(linkedResult._meta?.record)
    assert.equal(linked.id, source)
    assert(linked.provenance.session && !linked.provenance.session.startsWith('codex:'))
    assert.deepEqual(record.parse((await read(decision))._meta?.record), selected)
    console.log('Installed Codex timeline resolved the decision, its linked Claude evidence, and the same decision again.')
  } finally {
    await client.close()
  }
}

/** Checks the installed server with deliberately invalid MCP request metadata. */
export async function verifyRejectedCodexWrites(codexInstall: string, project: string, environment: Record<string, string>) {
  const client = new Client({ name: 'historian-negative-fixture', version: '1' })
  const transport = new StdioClientTransport({
    command: join(codexInstall, 'dist/historian'), args: ['serve', 'codex'], cwd: codexInstall, env: environment,
  })
  try {
    await client.connect(transport)
    const threadId = randomUUID()
    const turnId = randomUUID()
    const hookArguments = { cwd: project, session_id: threadId, turn_id: turnId }
    const hookMetadata = { threadId }
    const turnMetadata = { session_id: threadId, thread_id: threadId, turn_id: turnId }
    const callMetadata = { callId: 'call_negative', 'x-codex-turn-metadata': turnMetadata }
    const bind = (arguments_: typeof hookArguments, _meta?: Record<string, unknown>) =>
      client.callTool({ name: 'bind_codex_turn', arguments: arguments_, _meta })
    const rejected = (result: Awaited<ReturnType<Client['callTool']>>) => {
      assert.equal(result.isError, true)
      assert.deepEqual(result.structuredContent, { code: 'historian_context_unavailable' })
    }

    rejected(await bind(hookArguments))
    rejected(await bind(hookArguments, { threadId: randomUUID() }))
    rejected(await bind(hookArguments, { ...hookMetadata, ...callMetadata }))
    rejected(await bind({ ...hookArguments, cwd: './untrusted' }, hookMetadata))
    const attempts = [
      { name: 'record_note', arguments: { text: 'A rejected note.' } },
      { name: 'save_image', arguments: { data: codexImageBytes.toString('base64'), mimeType: 'image/png' } },
    ]
    for (const attempt of attempts) rejected(await client.callTool({ ...attempt, _meta: callMetadata }))
    assert(!(await bind(hookArguments, hookMetadata)).isError)
    rejected(await bind({ ...hookArguments, cwd: environment.HOME }, hookMetadata))
    const otherThread = randomUUID()
    rejected(await bind({ ...hookArguments, session_id: otherThread }, { threadId: otherThread }))
    for (const attempt of attempts) {
      for (const _meta of [
        undefined,
        { 'x-codex-turn-metadata': turnMetadata },
        { ...callMetadata, threadId: otherThread },
        { ...callMetadata, 'x-codex-turn-metadata': { ...turnMetadata, session_id: otherThread } },
        { ...callMetadata, 'x-codex-turn-metadata': { ...turnMetadata, session_id: otherThread, thread_id: otherThread } },
        { ...callMetadata, 'x-codex-turn-metadata': { ...turnMetadata, turn_id: randomUUID() } },
        { ...callMetadata, 'x-codex-turn-metadata': { ...turnMetadata, cwd: environment.HOME } },
        { ...callMetadata, 'x-codex-turn-metadata': { ...turnMetadata, cwd: join(project, 'missing') } },
      ]) rejected(await client.callTool({ ...attempt, _meta }))
    }
    assert(!(await bind({ ...hookArguments, turn_id: randomUUID() }, hookMetadata)).isError)
    for (const attempt of attempts) rejected(await client.callTool({ ...attempt, _meta: callMetadata }))
  } finally {
    await client.close()
  }
}

function sendEvents(response: ServerResponse, events: { type: string }[]) {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
    .end(events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join(''))
}

async function withModel(
  handle: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
  verify: (base: string) => Promise<void>,
) {
  let failure: unknown
  const server = createServer((request, response) => {
    void Promise.resolve().then(() => handle(request, response)).catch(error => {
      failure = error
      response.writeHead(400).end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address !== 'string')
  try {
    await verify('http://127.0.0.1:' + address.port)
    if (failure) throw failure
  } catch (error) {
    throw failure ?? error
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

async function verifyClaude(claude: string, project: string, environment: Record<string, string>) {
  const session = randomUUID()
  let receivedNote = false
  await withModel(async (request, response) => {
    if (request.url?.startsWith('/v1/messages/count_tokens')) {
      response.end('{"input_tokens":1}')
      return
    }
    assert(request.url?.startsWith('/v1/messages'))
    let input = ''
    for await (const chunk of request) input += chunk.toString()
    const body = JSON.parse(input)
    const result = body.messages.flatMap((message: { content: unknown }) => message.content)
      .find((block: { type?: string; tool_use_id?: string }) => block?.type === 'tool_result' && block.tool_use_id === 'toolu_historian_note')
    const requestNote = !result &&
      body.tools?.some((tool: { name: string }) => tool.name === noteTool) &&
      body.messages.some((message: { role: string; content: unknown }) =>
        message.role === 'user' && JSON.stringify(message.content).includes(notePrompt))
    if (result) {
      assert(!result.is_error, JSON.stringify(result.content))
      receivedNote = true
    }
    const usage = { input_tokens: 1, output_tokens: 1 }
    const block = requestNote ? { type: 'tool_use', id: 'toolu_historian_note', name: noteTool, input: {} } : { type: 'text', text: '' }
    const delta = requestNote
      ? { type: 'input_json_delta', partial_json: JSON.stringify({ text: note }) }
      : { type: 'text_delta', text: 'Recorded.' }
    const events = [
      { type: 'message_start', message: { id: 'msg_historian_fixture', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage } },
      { type: 'content_block_start', index: 0, content_block: block },
      { type: 'content_block_delta', index: 0, delta },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: requestNote ? 'tool_use' : 'end_turn', stop_sequence: null }, usage },
      { type: 'message_stop' },
    ]
    sendEvents(response, events)
  }, async base => {
    const debug = join(environment.CLAUDE_CONFIG_DIR, 'clean-install-debug.log')
    const child = spawn(claude, ['-p', '--model', 'haiku', '--session-id', session, '--permission-mode', 'dontAsk',
      '--tools', '', '--allowedTools', noteTool, '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--verbose', '--debug-file', debug], {
      cwd: project,
      env: { ...environment, ANTHROPIC_API_KEY: 'local-fixture', ANTHROPIC_BASE_URL: base, ENABLE_TOOL_SEARCH: 'false' },
    })
    const closed = new Promise<number | null>(resolve => child.once('close', resolve))
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let stderr = ''
    child.on('error', error => { stderr += error.message })
    child.stderr.on('data', chunk => { stderr += chunk.toString() })
    function send(message: object) {
      child.stdin.write(JSON.stringify(message) + '\n')
    }
    async function receive() {
      const line = await lines.next()
      assert(!line.done, 'Claude closed its stream before completing the release check.')
      return JSON.parse(line.value)
    }
    async function control(subtype: string) {
      const requestId = randomUUID()
      send({ type: 'control_request', request_id: requestId, request: { subtype } })
      while (true) {
        const message = await receive()
        if (message.type !== 'control_response' || message.response.request_id !== requestId) continue
        assert.equal(message.response.subtype, 'success', JSON.stringify(message.response))
        return message.response.response
      }
    }
    const deadline = setTimeout(() => child.kill(), 45_000)
    try {
      await control('initialize')
      // In print mode Claude can start a turn while plugin MCP connections are pending.
      while (true) {
        const { mcpServers } = await control('mcp_status')
        const server = mcpServers.find((entry: { name: string }) => entry.name === 'plugin:historian:historian')
        if (server?.status === 'connected') break
        assert(!server || server.status === 'pending', JSON.stringify(server))
        await delay(100)
      }
      send({ type: 'user', message: { role: 'user', content: notePrompt } })
      while ((await receive()).type !== 'result') { /* drain the tool and model events */ }
      send({ type: 'user', message: { role: 'user', content: 'Reply with the readiness result for the usage fixture.' } })
      while ((await receive()).type !== 'result') { /* drain the completed second turn */ }
      await delay(350)
      child.stdin.end()
      assert.equal(await closed, 0)
      assert(receivedNote, 'The model fixture did not receive an installed tool result.')
    } catch (error) {
      const diagnostics = existsSync(debug) ? readFileSync(debug, 'utf8').split('\n')
        .filter(line => /historian.*(?:mcp|plugin|mod|error|failed)|(?:mcp|plugin|mod|error|failed).*historian/i.test(line))
        .slice(-12).join('\n') : ''
      throw new Error(['Claude did not complete the installed note call.', String(error), stderr, diagnostics].join('\n'), { cause: error })
    } finally {
      clearTimeout(deadline)
      child.kill()
      await closed
    }
  })
  return session
}

async function verifyCodex(codex: string, codexInstall: string, project: string, environment: Record<string, string>) {
  let context: { session: string; turn: string; calls: Map<string, string> } | undefined
  const calls = new Map<string, string>()
  const operations = [
    { tool: 'record_note', arguments: { text: codexNoteText } },
    { tool: 'save_image', arguments: { path: codexImagePath, sourceKind: 'screenshot' } },
  ]
  let requested = 0
  writeFileSync(join(project, codexImagePath), codexImageBytes)
  await withModel(async (request, response) => {
    assert.equal(request.url, '/v1/responses')
    let input = ''
    for await (const chunk of request) input += chunk.toString()
    const body = JSON.parse(input)
    const operation = operations[requested]
    const callId = 'call_historian_' + requested
    const historian = body.tools.find((tool: { name?: string; type: string }) => tool.type === 'namespace' && tool.name === 'mcp__historian')
    if (operation) assert(historian?.tools.some((tool: { name: string }) => tool.name === operation.tool),
      'Codex did not advertise Historian’s ' + operation.tool + ' tool.')
    const item = operation ? {
      id: 'fc_historian_' + requested, type: 'function_call', name: operation.tool, namespace: historian.name,
      call_id: callId, arguments: JSON.stringify(operation.arguments),
    } : {
      id: 'msg_fixture', type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'Recorded.' }],
    }
    if (operation) {
      calls.set(operation.tool, callId)
      requested++
    }
    const events = [
      { type: 'response.created', response: { id: 'resp_fixture' } },
      { type: 'response.output_item.added', item },
      { type: 'response.output_item.done', item },
      { type: 'response.completed', response: { id: 'resp_fixture', usage: {
        input_tokens: 11, input_tokens_details: { cached_tokens: 2 },
        output_tokens: 3, output_tokens_details: { reasoning_tokens: 1 }, total_tokens: 14,
      } } },
    ]
    sendEvents(response, events)
  }, async base => {
    const child = spawn(codex, ['app-server', '--enable', 'hooks', '-c', 'model="fixture-model"', '-c', 'model_provider="fixture"',
      '-c', 'model_providers.fixture=' + `{name="Fixture",base_url="${base}/v1",wire_api="responses"}`], {
      cwd: project, env: { ...environment, CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG: '1' },
    })
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk.toString() })
    let id = 0
    async function receive() {
      const line = await lines.next()
      assert(!line.done, 'Codex app server closed: ' + stderr)
      return JSON.parse(line.value)
    }
    async function request(method: string, params: object) {
      const current = ++id
      child.stdin.write(JSON.stringify({ id: current, method, params }) + '\n')
      while (true) {
        const message = await receive()
        if (message.id !== current) continue
        assert(!message.error, JSON.stringify(message.error))
        return message.result
      }
    }
    const deadline = setTimeout(() => child.kill(), 45_000)
    try {
      await request('initialize', { clientInfo: { name: 'historian-node-install-test', version: '0.1.0' }, capabilities: { experimentalApi: true } })
      child.stdin.write('{"method":"initialized"}\n')
      const { data } = await request('hooks/list', { cwds: [project] })
      const hooks: { key: string; currentHash: string; command: string | null; sourcePath: string }[] = data[0].hooks
      const manifest = JSON.parse(readFileSync(join(codexInstall, 'hooks.json'), 'utf8'))
      const commands = 'SubagentStop' in manifest.hooks ? 6 : 5
      assert.equal(hooks.length, commands + 1, JSON.stringify(hooks))
      for (const hook of hooks) {
        assert.equal(hook.sourcePath, join(codexInstall, 'hooks.json'))
      }
      assert.equal(hooks.filter(hook => hook.command === 'exec "$PLUGIN_ROOT/dist/historian" capture hook codex').length, commands)
      const trust = Object.fromEntries(hooks.map(hook => [hook.key, { trusted_hash: hook.currentHash }]))
      await request('config/batchWrite', {
        edits: [{ keyPath: 'hooks.state', mergeStrategy: 'upsert', value: trust }], reloadUserConfig: true,
      })
      const { thread } = await request('thread/start', { cwd: project, ephemeral: false })
      const { turn } = await request('turn/start', {
        threadId: thread.id, input: [{ type: 'text', text: 'Check the installed plugin.', text_elements: [] }],
      })
      const completed = new Set<string>()
      while (true) {
        const message = await receive()
        const item = message.params?.item
        if (message.method === 'item/completed' && item?.type === 'mcpToolCall') {
          assert.equal(item.status, 'completed', JSON.stringify(item))
          assert(!item.result?.isError, JSON.stringify(item))
          completed.add(item.tool)
        }
        if (message.method === 'turn/completed' && message.params.turn.id === turn.id) {
          assert.equal(message.params.turn.status, 'completed', JSON.stringify(message.params.turn.error))
          break
        }
      }
      assert.deepEqual([...completed].sort(), operations.map(operation => operation.tool).sort())
      context = { session: thread.id, turn: turn.id, calls }
    } finally {
      clearTimeout(deadline)
      child.kill()
      await closed
    }
  })
  assert(context)
  return context
}

/** Exercises the actual installed Claude MCP tool and the trusted Codex lifecycle hook using loopback model fixtures. */
export async function verifyInstalledNodeHosts({ claude, codex, codexInstall, project, environment }: {
  claude: string; codex: string; codexInstall: string; project: string; environment: Record<string, string>
}) {
  return {
    claude: await verifyClaude(claude, project, environment),
    codex: await verifyCodex(codex, codexInstall, project, environment),
  }
}
