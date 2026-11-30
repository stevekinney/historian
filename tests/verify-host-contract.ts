import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'historian-host-')))
const configuration = join(root, 'claude')
const data = join(root, 'archive')
const market = join(root, 'market')
const projectA = join(root, 'one', 'application')
const projectB = join(root, 'two', 'application')
const linked = join(root, 'linked')
const origin = join(root, 'origin')
const toolPrefix = 'mcp__plugin_historian_historian__'
const environment: Record<string, string | undefined> = {
  ...process.env,
  CLAUDE_CONFIG_DIR: configuration,
  HISTORIAN_DATA_DIRECTORY: data,
  GIT_CONFIG_COUNT: '0',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  ENABLE_TOOL_SEARCH: 'false',
}
const eventSchema = z.object({
  type: z.string(),
  subtype: z.string().optional(),
  session_id: z.string().optional(),
  skills: z.array(z.string()).optional(),
  tools: z.array(z.string()).optional(),
  message: z.object({
    content: z.union([z.array(z.object({ type: z.string() }).passthrough()), z.string().transform(() => [])]),
  }).optional(),
}).passthrough()
type Event = z.infer<typeof eventSchema>
const receiptSchema = z.object({
  id: z.string().uuid(),
  archiveId: z.string(),
  projectRoot: z.string(),
  worktreeRoot: z.string(),
  sessionId: z.string().uuid(),
  toolUseId: z.string(),
  turnId: z.string().nullable(),
  actor: z.enum(['user', 'model', 'agent']).optional(),
  recordingRequest: z.string().optional(),
  operation: z.enum(['record_note', 'save_image']),
  image: z.object({ sha256: z.string(), originalSha256: z.string().optional(), mimeType: z.literal('image/png') }).optional(),
})

function run(command: string[], cwd: string = root) {
  const result = Bun.spawnSync(command, { cwd, env: environment, stderr: 'pipe' })
  assert.equal(result.exitCode, 0, command.slice(0, 3).join(' ') + ': ' + result.stderr.toString().slice(-1200))
  return result.stdout.toString()
}

function readReceipts() {
  const projects = join(data, 'projects')
  return readdirSync(projects).flatMap(directory => {
    using database = new Database(join(projects, directory, 'history.sqlite'), { readonly: true })
    return database.query<{ result: string; note: string | null; image: Uint8Array | null }, []>(
      'SELECT result, note, images.bytes AS image FROM observations LEFT JOIN images ON images.sha256 = observations.image_sha256',
    ).all().flatMap(row => {
      const record: unknown = JSON.parse(row.result)
      return typeof record === 'object' && record !== null && 'source' in record && record.source === 'capture'
        ? [] : [{ ...row, receipt: receiptSchema.parse(record) }]
    })
  })
}

async function* events(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  let pending = ''
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true })
    let newline = pending.indexOf('\n')
    while (newline >= 0) {
      const line = pending.slice(0, newline)
      pending = pending.slice(newline + 1)
      if (line.trim()) yield eventSchema.parse(JSON.parse(line))
      newline = pending.indexOf('\n')
    }
  }
  pending += decoder.decode()
  if (pending.trim()) yield eventSchema.parse(JSON.parse(pending))
}

async function withSession<T>(project: string, args: string[], action: (send: (prompt: string) => Promise<Event[]>) => Promise<T>, launchEnvironment = environment) {
  const child = Bun.spawn([
    Bun.which('claude') ?? 'claude', '-p', '--model', 'haiku', '--input-format', 'stream-json',
    '--output-format', 'stream-json', '--verbose', '--tools', '',
    '--allowedTools', ['record_note', 'save_image', 'generate_artifact'].map(name => toolPrefix + name).join(','),
    '--max-turns', '3', ...args,
  ], { cwd: project, env: launchEnvironment, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', signal: AbortSignal.timeout(180_000) })
  const output = events(child.stdout)
  try {
    return await action(async (prompt) => {
      child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } }) + '\n')
      await child.stdin.flush()
      const turn: Event[] = []
      for (;;) {
        const item = await output.next()
        assert(!item.done, 'Claude exited before it returned a result')
        turn.push(item.value)
        if (item.value.type === 'result') return turn
      }
    })
  } finally {
    child.stdin.end()
    assert.equal(await child.exited, 0, 'Claude session failed')
  }
}

function notePrompt(note: string) {
  return `Use the Historian record_note tool exactly once, with text "${note}". The host provides historianBinding. Report the tool response and do not fabricate a receipt.`
}

function verifyWrite(turn: Event[], project: string, operation: 'record_note' | 'save_image') {
  const last = turn.at(-1)
  assert.equal(last?.subtype, 'success')
  const call = turn.flatMap(event => event.message?.content ?? []).find(block => block.type === 'tool_use' && block.name === toolPrefix + operation)
  assert(call, 'Claude did not call ' + operation)
  const row = readReceipts().find(candidate => candidate.receipt.toolUseId === call.id)
  assert(row, 'No persisted receipt for the tool use')
  assert.equal(row.receipt.sessionId, last?.session_id)
  assert.equal(row.receipt.projectRoot, project)
  assert(row.receipt.turnId, 'Receipt has no active turn ID')
  return row
}

try {
  assert(process.env.ANTHROPIC_API_KEY, 'Run the rehearsal with the Anthropic API credential wrapper')
  for (const directory of [configuration, market, origin, join(root, 'one'), join(root, 'two')]) mkdirSync(directory)
  run(['git', 'init', '--initial-branch=trunk'], origin)
  run(['git', '-c', 'user.name=Historian', '-c', 'user.email=historian@example.invalid', 'commit', '--allow-empty', '-m', 'Fixture'], origin)
  run(['git', 'clone', origin, projectA])
  run(['git', 'clone', origin, projectB])
  run(['git', 'worktree', 'add', '-b', 'experiment', linked], projectA)
  cpSync(resolve('.claude-plugin'), join(market, '.claude-plugin'), { recursive: true })
  cpSync(resolve('plugin'), join(market, 'plugin'), { recursive: true })
  const browser = process.env.HISTORIAN_CHROMIUM ??
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  writeFileSync(join(projectA, 'screen.html'), '<!doctype html><title>Fixture</title><h1>Historian screenshot rehearsal</h1>')
  const browserCapture = Bun.spawn(['node', '--input-type=module', '-e', `
    import { chromium } from 'playwright-core'
    const [executablePath, url, path] = process.argv.slice(1)
    const browser = await chromium.launch({ executablePath })
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } })
      await page.goto(url)
      await page.screenshot({ path })
    } finally {
      await browser.close()
    }
  `, browser, pathToFileURL(join(projectA, 'screen.html')).href, join(projectA, 'screen.png')], {
    env: environment, stdout: 'inherit', stderr: 'inherit', signal: AbortSignal.timeout(30_000),
  })
  assert.equal(await browserCapture.exited, 0, 'Browser screenshot failed')
  const digest = createHash('sha256').update(readFileSync(join(projectA, 'screen.png'))).digest('hex')

  run(['claude', 'plugin', 'marketplace', 'add', market])
  run(['claude', 'plugin', 'install', 'historian@lostgradient', '--scope', 'project'], projectA)
  await withSession(projectB, [], async send => {
    const turn = await send('Reply with the single word ready.')
    assert(!turn.find(event => event.subtype === 'init')?.tools?.some(tool => tool.startsWith(toolPrefix)))
  })
  const cleared = await withSession(projectA, [], async send => {
    const turn = await send(notePrompt('Historian rehearsal first note'))
    assert(turn.find(event => event.subtype === 'init')?.skills?.includes('historian:record-history'))
    const first = verifyWrite(turn, projectA, 'record_note')
    assert.equal(first.note, 'Historian rehearsal first note')
    await send('/clear')
    const screenshot = verifyWrite(await send(
      'Use the Historian save_image tool exactly once with path "screen.png". The host provides historianBinding.',
    ), projectA, 'save_image')
    assert.notEqual(screenshot.receipt.sessionId, first.receipt.sessionId, '/clear did not change the effective session')
    assert.equal(screenshot.receipt.image?.originalSha256, digest)
    return screenshot
  })
  rmSync(join(projectA, 'screen.png'))
  assert.equal(createHash('sha256').update(readReceipts().find(row => row.receipt.id === cleared.receipt.id)?.image ?? '').digest('hex'), cleared.receipt.image?.sha256)
  console.log('Project install, /clear, and archived browser screenshot verified')

  await withSession(projectA, ['--continue'], async send => {
    const resumed = verifyWrite(await send(notePrompt('Historian rehearsal resumed note')), projectA, 'record_note')
    assert.equal(resumed.receipt.sessionId, cleared.receipt.sessionId)
  })
  console.log('Implicit resume verified')

  const captureSession = await withSession(projectA, [], async send => {
    const turn = await send('Record no notes. The sample API_KEY=synthetic-redaction-fixture is fake. Reply with "Use SQLite for storage."')
    assert.equal(turn.at(-1)?.subtype, 'success')
    return turn.at(-1)?.session_id
  })
  assert(captureSession)
  const capturedDatabase = join(data, 'projects', cleared.receipt.archiveId, 'history.sqlite')
  {
    using database = new Database(capturedDatabase, { readonly: true })
    const rows = database.query<{ result: string }, [string]>(
      "SELECT result FROM observations WHERE session_id = ? AND json_extract(result, '$.source') = 'capture'",
    ).all(captureSession).map(row => row.result)
    assert(rows.some(row => row.includes('"kind":"turn.start"')))
    assert(rows.some(row => row.includes('"kind":"turn.complete"')))
    assert(rows.some(row => row.includes('"kind":"session.end"')))
    assert(!rows.some(row => row.includes('synthetic-redaction-fixture')))
    assert(rows.some(row => row.includes('[redacted]')))
  }
  console.log('Installed lifecycle hooks captured and redacted a real turn')


  run(['claude', 'plugin', 'install', 'historian@lostgradient', '--scope', 'user'], projectA)
  const independent = await withSession(projectB, [], async send =>
    verifyWrite(await send(notePrompt('Historian rehearsal second project')), projectB, 'record_note'))
  const branch = await withSession(linked, [], async send =>
    verifyWrite(await send(notePrompt('Historian rehearsal linked worktree')), linked, 'record_note'))
  assert.equal(branch.receipt.archiveId, cleared.receipt.archiveId)
  assert.notEqual(independent.receipt.archiveId, branch.receipt.archiveId)
  assert.equal(branch.receipt.worktreeRoot, linked)
  const companion = resolve('plugin/dist/historian')
  const history = z.array(z.object({ receipt: z.unknown() })).transform(rows => rows.flatMap(row => {
    const result = receiptSchema.safeParse(row.receipt)
    return result.success ? [{ receipt: result.data }] : []
  }))
  const linkedHistory = history.parse(JSON.parse(run([companion, 'manage', 'history'], linked)))
  const checkoutHistory = history.parse(JSON.parse(run([companion, 'manage', 'history'], projectA)))
  const independentHistory = history.parse(JSON.parse(run([companion, 'manage', 'history'], projectB)))
  assert.deepEqual(checkoutHistory, linkedHistory)
  assert(checkoutHistory.some(row => row.receipt.id === cleared.receipt.id))
  assert(checkoutHistory.some(row => row.receipt.id === branch.receipt.id))
  assert.deepEqual(independentHistory.map(row => row.receipt.id), [independent.receipt.id])
  console.log('Installed linked worktree shares checkout history and independent clone stays isolated')

  const switchSession = randomUUID()
  const settingsPath = join(configuration, '.claude.json')
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
  settings.hasCompletedOnboarding = true
  settings.theme = 'dark'
  settings.projects ??= {}
  for (const project of [projectA, projectB]) {
    settings.projects[project] = { ...settings.projects[project], hasTrustDialogAccepted: true }
  }
  writeFileSync(settingsPath, JSON.stringify(settings))

  const beforeSwitch = readReceipts().length
  const requestRecorded = join(root, 'interactive-request-recorded')
  const switchFinished = join(root, 'interactive-switch-finished')
  const transcripts = new Bun.Glob('*/' + switchSession + '.jsonl')
  const interactiveEnvironment: Record<string, string | undefined> = {
    ...environment, TERM: 'xterm-256color',
    HISTORIAN_REHEARSAL_API_KEY: process.env.ANTHROPIC_API_KEY,
    HISTORIAN_SWITCH_TARGET: projectB,
    HISTORIAN_SWITCH_SESSION: switchSession,
    HISTORIAN_REQUEST_RECORDED: requestRecorded,
    HISTORIAN_SWITCH_FINISHED: switchFinished,
  }
  delete interactiveEnvironment.ANTHROPIC_API_KEY
  const switchChild = Bun.spawn(['expect', '-c', String.raw`
    log_user 0
    set timeout 25
    set send_slow {1 .025}
    spawn claude --settings {{"apiKeyHelper":"printenv HISTORIAN_REHEARSAL_API_KEY"}} --model haiku --permission-mode dontAsk --tools "" --allowedTools mcp__plugin_historian_historian__record_note --session-id $env(HISTORIAN_SWITCH_SESSION)
    expect {
      -re {❯} {}
      timeout { exit 4 }
    }
    send -s -- "Please record this decision in Historian: Use mcp__plugin_historian_historian__record_note exactly once with text Choose SQLite for the interactive request fixture. Report the actual tool result."
    after 300
    send -- "\r"
    set deadline [expr {[clock milliseconds] + $timeout * 1000}]
    while {![file exists $env(HISTORIAN_REQUEST_RECORDED)]} {
      if {[clock milliseconds] >= $deadline} { exit 5 }
      expect -timeout 1 {eof {exit 5} timeout {}}
    }
    after 1000
    send -s -- "/cd $env(HISTORIAN_SWITCH_TARGET)"
    after 300
    send -- "\r"
    after 2500
    send -s -- {Use mcp__plugin_historian_historian__record_note exactly once with the text "Historian interactive switch fixture". Report the actual tool result.}
    after 300
    send -- "\r"
    set deadline [expr {[clock milliseconds] + $timeout * 1000}]
    while {![file exists $env(HISTORIAN_SWITCH_FINISHED)]} {
      if {[clock milliseconds] >= $deadline} { exit 6 }
      expect -timeout 1 {eof {exit 6} timeout {}}
    }
    after 500
    send -- "\003"
    after 350
    send -- "\003"
    expect eof
  `], { cwd: projectA, env: interactiveEnvironment, stdout: 'ignore', stderr: 'inherit', signal: AbortSignal.timeout(80_000) })
  using monitor = new Database(capturedDatabase, { readonly: true })
  const requestQuery = monitor.query<{ found: number }, [string]>(`
    SELECT 1 AS found FROM observations WHERE session_id = ? AND json_extract(result, '$.recordingRequest') IS NOT NULL LIMIT 1
  `)
  const signalRequest = setInterval(() => {
    if (!existsSync(requestRecorded) && requestQuery.get(switchSession)) writeFileSync(requestRecorded, '')
    if (existsSync(switchFinished)) return
    const [file] = transcripts.scanSync(join(configuration, 'projects'))
    if (!file) return
    const completeLines = readFileSync(join(configuration, 'projects', file), 'utf8').split('\n').slice(0, -1)
    const blocks = completeLines.flatMap(line => {
      const parsed = eventSchema.safeParse(JSON.parse(line))
      return parsed.success && (parsed.data.type === 'assistant' || parsed.data.type === 'user') ? parsed.data.message?.content ?? [] : []
    })
    const call = blocks.find(block => block.type === 'tool_use' && block.name === toolPrefix + 'record_note' &&
      z.object({ text: z.string().regex(/^Historian interactive switch fixture\.?$/) }).safeParse(block.input).success)
    if (call && blocks.some(block => block.type === 'tool_result' && block.tool_use_id === call.id)) writeFileSync(switchFinished, '')
  }, 250)
  try {
    assert.equal(await switchChild.exited, 0, 'Interactive Claude project switch failed')
  } finally {
    clearInterval(signalRequest)
  }
  const paths = [...transcripts.scanSync(join(configuration, 'projects'))]
  assert.equal(paths.length, 1)
  const transcript = readFileSync(join(configuration, 'projects', paths[0]), 'utf8').trim().split('\n')
    .map(line => eventSchema.parse(JSON.parse(line)))
  assert(transcript.some(event => event.subtype === 'local_command' && event.cwd === projectB &&
    String(event.content).includes('Moved to ' + projectB)), 'Claude did not confirm the project switch')
  const calls = transcript.filter(event => event.type === 'assistant' || event.type === 'user')
    .flatMap(event => event.message?.content ?? [])
  const recordingCalls = calls.filter(block => block.type === 'tool_use' && block.name === toolPrefix + 'record_note')
  const [requestedCall, switchCall] = recordingCalls
  assert.equal(recordingCalls.length, 2)
  const afterSwitch = readReceipts()
  const requested = afterSwitch.find(candidate => candidate.receipt.toolUseId === requestedCall.id)
  assert(requested?.receipt.recordingRequest, 'Missing host-attested recording request')
  assert.equal(requested.receipt.actor, 'model')
  assert.equal(requested.receipt.projectRoot, projectA)
  {
    using database = new Database(join(data, 'projects', requested.receipt.archiveId, 'history.sqlite'), { readonly: true })
    const row = database.query<{ result: string }, [string, string]>(
      'SELECT result FROM observations WHERE session_id = ? AND tool_use_id = ?',
    ).get(switchSession, JSON.stringify(['capture', 'session.append', requested.receipt.recordingRequest, null]))
    assert(row, 'The user request did not survive as a source observation')
    const source = z.object({ actor: z.literal('user'), turnId: z.string(), text: z.string() }).parse(JSON.parse(row.result))
    assert.equal(source.turnId, requested.receipt.turnId)
    assert.match(source.text, /Choose SQLite for the interactive request fixture/)
  }
  if (afterSwitch.length === beforeSwitch + 2) {
    const row = afterSwitch.find(candidate => candidate.receipt.toolUseId === switchCall.id)
    assert.equal(row?.receipt.projectRoot, projectB)
    assert.equal(row?.receipt.sessionId, switchSession)
    assert.equal(row?.receipt.recordingRequest, undefined)
  } else {
    assert.equal(afterSwitch.length, beforeSwitch + 1)
    assert(calls.some(block => block.type === 'tool_result' && block.tool_use_id === switchCall.id &&
      String(block.content).includes('historian_context_unavailable')))
  }
  console.log('User-requested model note provenance, user install, second project, and /cd isolation verified')

  const before = readReceipts().length
  await withSession(projectA, ['--settings', '{"disableAllHooks":true}'], async send => {
    const turn = await send(notePrompt('Historian rehearsal with Mod disabled'))
    assert(turn.flatMap(event => event.message?.content ?? []).some(block =>
      block.type === 'tool_result' && String(block.content).includes('historian_context_unavailable')))
  })
  assert.equal(readReceipts().length, before)
  console.log('Disabled Mod rejected the write')

  run(['claude', 'plugin', 'uninstall', 'historian@lostgradient', '--scope', 'project'], projectA)
  run(['claude', 'plugin', 'uninstall', 'historian@lostgradient', '--scope', 'user'], projectA)
  run(['claude', 'plugin', 'install', 'historian@lostgradient', '--scope', 'user'], projectA)
  run(['claude', 'plugin', 'install', 'historian@lostgradient', '--scope', 'local'], projectA)
  const countBeforeOverlap = readReceipts().length
  const overlap = await withSession(projectA, [], async send =>
    verifyWrite(await send(notePrompt('Historian overlap receipt')), projectA, 'record_note'))
  assert.equal(readReceipts().length, countBeforeOverlap + 1)
  assert.equal(readReceipts().filter(row => row.receipt.toolUseId === overlap.receipt.toolUseId).length, 1)
  run(['claude', 'plugin', 'disable', 'historian@lostgradient', '--scope', 'local'], projectA)
  await withSession(projectA, [], async send => {
    const turn = await send('Reply with the single word ready.')
    assert(!turn.find(event => event.subtype === 'init')?.tools?.some(tool => tool.startsWith(toolPrefix)))
  })
  await withSession(projectB, [], async send => {
    const turn = await send('Reply with the single word ready.')
    assert(turn.find(event => event.subtype === 'init')?.tools?.includes(toolPrefix + 'record_note'))
  })
  run(['claude', 'plugin', 'enable', 'historian@lostgradient', '--scope', 'local'], projectA)
  console.log('Local scope overlap deduplicated and local disable overrode user enablement')

  const artifact = await withSession(projectA, [], async send => {
    const selection = { kind: 'decision-map', includeImages: true, session: cleared.receipt.sessionId }
    const turn = await send('Call mcp__plugin_historian_historian__generate_artifact exactly once with these inputs: ' + JSON.stringify(selection) + '. Return its actual result.')
    const blocks = turn.flatMap(event => event.message?.content ?? [])
    const call = blocks.find(block => block.type === 'tool_use' && block.name === toolPrefix + 'generate_artifact')
    assert(call, 'Claude did not call generate_artifact')
    assert.deepEqual(z.object({ kind: z.string(), includeImages: z.boolean(), session: z.string() }).parse(call.input), selection)
    const result = blocks.find(block => block.type === 'tool_result' && block.tool_use_id === call.id)
    assert(result && typeof result.content === 'string', 'Missing export tool receipt')
    return z.object({ path: z.string(), manifestId: z.string() }).parse(JSON.parse(result.content))
  })
  assert(artifact.path.startsWith(join(data, 'projects', cleared.receipt.archiveId, 'exports') + '/'))
  assert(!existsSync(join(projectA, 'historian-exports')))
  assert(existsSync(join(artifact.path, 'index.html')))
  assert(existsSync(join(artifact.path, 'media', (cleared.receipt.image?.sha256 ?? '') + '.png')))
  const withoutBun = { ...environment, PATH: '/usr/bin:/bin' }
  const runtimeCheck = Bun.spawnSync(['/bin/sh', '-c', '! command -v bun && ! command -v bunx'], { env: withoutBun })
  assert.equal(runtimeCheck.exitCode, 0, 'Bun must be absent from the native host PATH')
  const beforeNativeNote = readReceipts().length
  await withSession(projectA, [], async send => {
    verifyWrite(await send(notePrompt('Native Historian recorded this note without Bun on PATH.')), projectA, 'record_note')
  }, withoutBun)
  assert.equal(readReceipts().length, beforeNativeNote + 1)
  console.log('Installed artifact exported the archived screenshot and the native plugin recorded without Bun on PATH')

  const reinstalled = history.parse(JSON.parse(run([companion, 'manage', 'history'], linked)))
  assert(reinstalled.some(row => row.receipt.id === branch.receipt.id))
  assert(reinstalled.some(row => row.receipt.id === cleared.receipt.id))
  assert.deepEqual(history.parse(JSON.parse(run([companion, 'manage', 'history'], projectB))), independentHistory)
  console.log('Project histories survived plugin uninstall and reinstall')
  const modelProbe = join(root, 'model-probe')
  mkdirSync(join(modelProbe, '.claude-plugin'), { recursive: true })
  mkdirSync(join(modelProbe, 'hooks'))
  writeFileSync(join(modelProbe, '.claude-plugin/plugin.json'), JSON.stringify({
    name: 'historian-model-probe', version: '0.1.0', description: 'Live model calls on synthetic data.',
  }))
  writeFileSync(join(modelProbe, 'hooks/hooks.json'), JSON.stringify({ modules: ['./register.ts'] }))
  writeFileSync(join(modelProbe, 'hooks/register.ts'), `
    import type { Register } from 'claude-code'
    export const register: Register = (on) => {
      on('turn.start', async ($, event, next) => {
        const label = await $.model.classify('We decided to use SQLite for the fixture.', ['decision', 'routine'], { model: 'haiku' })
        const completion = await $.model.complete({
          model: 'haiku', prompt: 'Reply with the one word verified.', maxTokens: 20, timeoutMs: 15000,
        })
        await $.fs.write(await $.session.root() + '/model-probe-result.json', JSON.stringify({
          label, text: completion.isAnswered ? completion.text : undefined,
        }))
        return next(event)
      })
    }
  `)
  await withSession(projectB, ['--plugin-dir', modelProbe], async send => {
    assert.equal((await send('Reply with the single word ready.')).at(-1)?.subtype, 'success')
  })
  const modelResult = z.object({ label: z.literal('decision'), text: z.string() }).parse(
    JSON.parse(readFileSync(join(projectB, 'model-probe-result.json'), 'utf8')),
  )
  assert.match(modelResult.text, /\bverified\b/i)
  console.log('Live classifier and completion verified on synthetic evidence')
  run([companion, 'manage', 'purge', cleared.receipt.archiveId], projectA)
  assert.deepEqual(JSON.parse(run([companion, 'manage', 'history'], linked)), [])
  assert.deepEqual(history.parse(JSON.parse(run([companion, 'manage', 'history'], projectB))), independentHistory)
  assert(existsSync(join(artifact.path, 'manifest.json')))
  console.log('Purging the installed archive leaves independent history and owned exports intact')
  rmSync(root, { force: true, recursive: true })
} catch (error) {
  console.error('Preserved failed rehearsal fixtures at ' + root)
  throw error
}
