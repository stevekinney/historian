import { expect, mock, test } from 'claude-code/testing'

const tool = 'mcp__plugin_historian_historian__record_note'
const binding = 'a29aba40-3d08-4890-868d-9f87fb446d94'

test('overwrites a caller binding with the current host binding', async ($, on) => {
  on('session.id', () => ({ value: 'actual-session' }))
  on('session.root', () => ({ value: '/actual-project' }))
  on('process.run', (_api, event) => {
    expect(JSON.parse(event.init?.stdin ?? '')).toMatchObject({
      sessionId: 'actual-session',
      projectRoot: '/actual-project',
      operation: 'record_note',
    })
    return { value: { exitCode: 0, stdout: binding, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', { tool }, (_api, event) => {
    if (event.tool !== tool) throw new Error('Unexpected tool')
    expect(event.historianBinding).toBe(binding)
    return { result: 'recorded' }
  })
  await $.tool.call({ tool, text: 'A fixture.', historianBinding: 'caller-value' })
})

test('drops a caller binding when the local writer fails', async ($, on) => {
  on('session.id', () => ({ value: 'actual-session' }))
  on('session.root', () => ({ value: '/actual-project' }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('tool.call', { tool }, (_api, event) => {
    if (event.tool !== tool) throw new Error('Unexpected tool')
    expect(event.historianBinding).toBeUndefined()
    return { result: 'context unavailable' }
  })
  await $.tool.call({ tool, text: 'A fixture.', historianBinding: binding })
})

test('links a matching user prompt to a note without carrying the origin into other turns or agents', async ($, on) => {
  const project = '/actual-project'
  const text = 'Please record this decision in Historian.'
  const received: unknown[] = []
  on('session.id', () => ({ value: 'actual-session' }))
  on('session.root', () => ({ value: project }))
  on('turn.start', (_api, event) => ({ turnId: event.turnId }))
  on('turn.complete', (_api, event) => ({ text: event.answer }))
  on('process.run', (_api, event) => {
    received.push(JSON.parse(event.init?.stdin ?? '{}'))
    return { value: { exitCode: 0, stdout: binding, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', { tool }, () => ({ result: 'recorded' }))
  const message = { type: 'user', role: 'user', content: [{ type: 'text', text }] } satisfies Parameters<typeof $.session.append>[0]['message']
  await $.session.append({ door: 'prompt', uuid: 'owner-before', origin: { kind: 'composer' }, message })
  await $.turn.start({ turnId: 'asked-before', text })
  await $.tool.call({ tool, text: 'First note.' })
  await $.tool.call({ tool, text: 'Subagent note.', agentId: 'subagent' })
  await $.turn.complete({ turnId: 'asked-before', reason: 'answer', answer: 'Recorded.', durationMs: 1, isAborted: false })
  await $.turn.start({ turnId: 'asked-after', text })
  await $.session.append({ door: 'prompt', uuid: 'owner-after', origin: { kind: 'composer' }, message })
  await $.tool.call({ tool, text: 'Second note.' })
  await $.turn.complete({ turnId: 'asked-after', reason: 'answer', answer: 'Recorded.', durationMs: 1, isAborted: false })
  await $.turn.start({ turnId: 'ordinary', text: 'Summarize this work.' })
  await $.tool.call({ tool, text: 'Unprompted note.' })
  expect(received.map(value => {
    const row = value as { turnId?: string; recordingRequest?: string }
    return [row.turnId, row.recordingRequest]
  })).toEqual([
    ['asked-before', 'owner-before'], [undefined, undefined], ['asked-after', 'owner-after'], ['ordinary', undefined],
  ])
})

test('persists the final turn and session boundary before forwarding shutdown', async ($, on) => {
  const project = '/actual-project'
  const session = 'closing-session'
  const observed: string[] = []
  mock.clock(on)
  on('session.id', () => ({ value: session }))
  on('session.root', () => ({ value: project }))
  on('session.start', () => ({ cwd: project }))
  on('turn.start', (_api, event) => ({ turnId: event.turnId }))
  on('turn.complete', (_api, event) => ({ text: event.answer }))
  on('process.run', (_api, event) => {
    const rows: { kind: string }[] = JSON.parse(event.init?.stdin ?? '{}').events
    observed.push(...rows.map(row => row.kind))
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.end', (_api, event) => {
    observed.push('forwarded')
    return { sessionId: event.sessionId }
  })
  await $.session.start({ cwd: project, surface: null, isInteractive: false })
  await $.turn.start({ turnId: 'closing-turn', text: 'Check storage.' })
  await $.turn.complete({ turnId: 'closing-turn', reason: 'answer', answer: 'SQLite works.', durationMs: 1, isAborted: false })
  await $.session.end({ sessionId: session, reason: 'other', resume: { id: session } })
  expect(observed).toEqual(['session.start', 'turn.start', 'turn.complete', 'session.end', 'forwarded'])
})

test('a full shutdown queue retains the final turn and reports the older events it could not write', async ($, on) => {
  const project = '/actual-project'
  const session = 'closing-session'
  const batches: { events: { kind: string; turnId?: string }[]; losses: { sourceId: string; reason: string }[] }[] = []
  mock.clock(on)
  on('session.id', () => ({ value: session }))
  on('session.root', () => ({ value: project }))
  on('session.start', () => ({ cwd: project }))
  on('turn.start', (_api, event) => ({ turnId: event.turnId }))
  on('turn.complete', (_api, event) => ({ text: event.answer }))
  on('session.end', (_api, event) => ({ sessionId: event.sessionId }))
  on('process.run', (_api, event) => {
    batches.push(JSON.parse(event.init?.stdin ?? '{}'))
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.session.start({ cwd: project, surface: null, isInteractive: false })
  for (let index = 0; index < 9; index++) {
    const turnId = 'closing-' + index
    await $.turn.start({ turnId, text: 'Check storage.' })
    await $.turn.complete({ turnId, reason: 'answer', answer: 'SQLite works.', durationMs: 1, isAborted: false })
  }
  await $.session.end({ sessionId: session, reason: 'other', resume: { id: session } })
  expect(batches).toHaveLength(1)
  const [batch] = batches
  if (!batch) throw new Error('Expected one shutdown batch')
  expect(batch.events).toHaveLength(16)
  expect(batch.events.slice(-3)).toMatchObject([
    { kind: 'turn.start', turnId: 'closing-8' },
    { kind: 'turn.complete', turnId: 'closing-8' },
    { kind: 'session.end' },
  ])
  expect(batch.losses).toHaveLength(4)
  expect(batch.losses.every(loss => loss.reason === 'shutdown_limit')).toBe(true)
})


test('observes real hook events, preserves the tool result, and keeps control turns out of capture', async ($, on) => {
  const clock = mock.clock(on)
  const written: string[] = []
  const project = '/home/fixture/actual-project'
  let toolCalls = 0

  on('session.id', () => ({ value: 'session-1' }))
  on('session.root', () => ({ value: project }))
  on('env.get', { name: 'HOME' }, () => ({ value: '/home/fixture' }))
  on('session.start', () => ({ cwd: project }))
  on('turn.start', (_api, event) => ({ turnId: event.turnId }))
  on('turn.complete', (_api, event) => ({ text: event.answer }))
  on('process.run', (_api, event) => {
    if (event.argv.at(-1) !== 'capture') throw new Error('Unexpected companion command')
    written.push(event.init?.stdin ?? '')
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', { tool: 'Bash' }, () => {
    toolCalls++
    return { result: 'private raw output', isError: true }
  })

  await $.session.start({ cwd: project, surface: null, isInteractive: false })
  await $.turn.start({ turnId: 'main-turn', text: 'Try SQLite. API_KEY=secret-fixture' })
  await $.turn.start({ turnId: 'agent-turn', agentId: 'agent-1', text: 'Check the database.' })
  const result = await $.tool.call({ tool: 'Bash', command: 'cd ~/actual-project && npm run check:drafts -- ignored-content', agentId: 'agent-1' })
  expect(result.result).toBe('private raw output')
  expect(toolCalls).toBe(1)
  await $.session.append({
    door: 'response', uuid: 'native-row', agentId: 'agent-1', origin: { kind: 'model', model: 'fixture' },
    message: { type: 'assistant', role: 'assistant', content: [
      { type: 'thinking', thinking: 'private chain fixture', signature: 'private signature fixture' },
      { type: 'text', text: 'Visible decision.' },
    ] },
  })
  await $.turn.complete({ turnId: 'agent-turn', agentId: 'agent-1', reason: 'answer', answer: 'SQLite works.', durationMs: 42, isAborted: false })
  await $.turn.complete({ turnId: 'main-turn', reason: 'aborted', answer: '', durationMs: 45, isAborted: true })
  await $.turn.start({ turnId: 'self-turn', text: '/historian:retrospective' })
  await $.turn.complete({ turnId: 'self-turn', reason: 'answer', answer: 'Generated a retrospective.', durationMs: 45, isAborted: false })
  await $.turn.start({ turnId: 'expanded-self-turn', text: '<command-message>historian:process-retrospective</command-message>\n<command-name>/historian:process-retrospective</command-name>' })
  await $.turn.complete({ turnId: 'expanded-self-turn', reason: 'answer', answer: 'Reviewed the project’s process.', durationMs: 45, isAborted: false })
  await clock.advance(75)
  expect(written.length).toBe(1)

  const payload = written.join('')
  expect(payload.includes('secret-fixture')).toBe(false)
  expect(payload.includes('private raw output')).toBe(false)
  expect(payload.includes('private chain fixture')).toBe(false)
  expect(payload.includes('private signature fixture')).toBe(false)
  expect(payload.includes('Visible decision.')).toBe(true)
  expect(payload.includes('native-row')).toBe(true)
  expect(payload.includes('ignored-content')).toBe(false)
  expect(payload.includes('self-turn')).toBe(false)
  const rows: { kind: string; actor: string; agentId?: string; turnId?: string; outcome?: string }[] = JSON.parse(payload).events
  expect(rows.map(row => row.kind)).toEqual([
    'session.start', 'turn.start', 'turn.start', 'tool.call', 'session.append', 'turn.complete', 'turn.complete',
  ])
  expect(rows[3]).toMatchObject({ actor: 'tool', tool: 'test', turnId: 'agent-turn', agentId: 'agent-1', outcome: 'unknown' })
  expect(rows[4]).toMatchObject({ actor: 'agent', turnId: 'agent-turn', agentId: 'agent-1' })
  expect(rows[5]).toMatchObject({ actor: 'agent', turnId: 'agent-turn', outcome: 'completed' })
  expect(rows[6]).toMatchObject({ actor: 'model', turnId: 'main-turn', outcome: 'aborted' })
})

test('scheduled synthesis calls the model through the leased companion stages', async ($, on) => {
  const clock = mock.clock(on)
  const actions: string[] = []
  const calls: string[] = []
  const project = '/actual-project'
  const prompt = '[{"id":"fixture","text":"We chose SQLite."}]'
  on('session.id', () => ({ value: 'session-1' }))
  on('session.root', () => ({ value: project }))
  on('session.start', () => ({ cwd: project }))
  on('process.run', (_api, event) => {
    let output = {}
    if (event.argv.at(-1) === 'synthesize') {
      const request = JSON.parse(event.init?.stdin ?? '')
      expect(request.projectRoot).toBe(project)
      actions.push(request.command.action)
      if (request.command.action === 'acquire') {
        output = { state: 'classify', token: 'first', model: 'haiku', labels: ['decision activity'], prompt }
      } else if (request.command.action === 'classify') {
        expect(request.command).toMatchObject({ token: 'first', label: 'decision activity' })
        output = { state: 'complete', token: 'second', model: 'haiku', system: 'fixture system', prompt }
      } else {
        expect(request.command).toMatchObject({ token: 'second', text: '{"claims":[],"relationships":[]}' })
      }
    }
    return { value: { exitCode: 0, stdout: JSON.stringify(output), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('model.classify', (_api, event) => {
    calls.push('classify')
    expect(event.text).toBe(prompt)
    return { value: 'decision activity' }
  })
  on('model.complete', (_api, event) => {
    calls.push('complete')
    expect(event.prompt).toBe(prompt)
    return { value: {
      isAnswered: true, text: '{"claims":[],"relationships":[]}',
      usage: { input_tokens: 5, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    } }
  })
  await $.session.start({ cwd: project, surface: null, isInteractive: false })
  await clock.advance(5000)
  expect(actions).toEqual(['acquire', 'classify', 'finish'])
  expect(calls).toEqual(['classify', 'complete'])
})

test('asks the companion to preserve the transcript at start, after a turn, and at shutdown', async ($, on) => {
  const project = '/actual-project'
  const session = 'preserved-session'
  const transcriptPath = '/host-store/preserved-session.jsonl'
  const requests: { catchUp: boolean; transcriptPath: string; sessionId: string; projectRoot: string; host: string }[] = []
  const clock = mock.clock(on)
  on('session.id', () => ({ value: session }))
  on('session.root', () => ({ value: project }))
  on('session.info', () => ({ value: { transcriptPath } }))
  on('session.start', () => ({ cwd: project }))
  on('turn.start', (_api, event) => ({ turnId: event.turnId }))
  on('turn.complete', (_api, event) => ({ text: event.answer }))
  on('session.end', (_api, event) => ({ sessionId: event.sessionId }))
  on('process.run', (_api, event) => {
    if (event.argv.at(-1) === 'preserve') requests.push(JSON.parse(event.init?.stdin ?? '{}'))
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.session.start({ cwd: project, surface: null, isInteractive: false })
  await clock.advance(60_000)
  expect(requests).toMatchObject([{ catchUp: true, transcriptPath, sessionId: session, projectRoot: project, host: 'claude' }])

  // A quiet minute stores nothing; a completed turn makes the next minute's call.
  await $.turn.start({ turnId: 'preserved-turn', text: 'Check storage.' })
  await $.turn.complete({ turnId: 'preserved-turn', reason: 'answer', answer: 'SQLite works.', durationMs: 1, isAborted: false })
  await clock.advance(60_000)
  await clock.advance(60_000)
  expect(requests.map(request => request.catchUp)).toEqual([true, false])

  await $.session.end({ sessionId: session, reason: 'other', resume: { id: session } })
  expect(requests.map(request => request.catchUp)).toEqual([true, false, false])
})
