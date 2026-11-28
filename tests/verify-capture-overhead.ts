import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'

const fixture = mkdtempSync(join(tmpdir(), 'historian-capture-overhead-'))
const measurement = z.object({ workload: z.enum(['turns-a', 'turns-b', 'tools']), samples: z.array(z.number()), firstBoundaryMs: z.number().nullable(), tools: z.number(), modelCalls: z.number() })
try {
  let baselineP95: number | undefined
  for (const mode of ['baseline', 'capture', 'stalled-synthesis']) {
    const enabled = mode !== 'baseline'
    const stalled = mode === 'stalled-synthesis'
    const plugin = join(fixture, mode)
    mkdirSync(join(plugin, 'hooks'), { recursive: true })
    cpSync(resolve('plugin/.claude-plugin'), join(plugin, '.claude-plugin'), { recursive: true })
    cpSync(resolve('plugin/hooks/hooks.json'), join(plugin, 'hooks/hooks.json'))
    if (enabled) {
      for (const file of ['capture.ts', 'capture-policy.ts', 'synthesis-worker.ts', 'history-pane.ts', 'register.ts']) {
        cpSync(resolve('plugin/hooks', file), join(plugin, 'hooks', file))
      }
    } else {
      writeFileSync(join(plugin, 'hooks/register.ts'), 'export function register() {}')
    }
    writeFileSync(join(plugin, 'hooks/overhead.test.ts'), `
      import { expect, mock, test } from 'claude-code/testing'

      for (const workload of ['turns-a', 'turns-b', 'tools']) test('${mode} completes the ' + workload + ' workload', async ($, on) => {
        const clock = mock.clock(on)
        const entered = Promise.withResolvers()
        const release = Promise.withResolvers()
        let modelPending = false
        let modelCalls = 0
        let modelCommits = 0
        let tools = 0
        let observed = 0
        let gaps = 0
        const projectRoot = '/historian-synthetic'
        on('session.id', () => ({ value: 'fixture' }))
        on('session.root', () => ({ value: projectRoot }))
        on('session.start', () => ({ cwd: projectRoot }))
        on('turn.start', (_api, event) => ({ turnId: event.turnId }))
        on('turn.complete', (_api, event) => ({ text: event.answer }))
        on('tool.call', { tool: 'Bash' }, () => {
          tools++
          return { isError: true, result: 'fixture failure' }
        })
        on('process.run', (_api, event) => {
          if (event.argv.at(-1) === 'synthesize') {
            const { command } = JSON.parse(event.init?.stdin ?? '{}')
            const job = command.action === 'acquire'
              ? (modelCalls === 0 ? { state: 'complete', token: 'model-token', model: 'haiku', prompt: 'Synthetic evidence.', system: 'Fixture' } : { state: 'idle' })
              : { state: 'done' }
            if (command.action === 'finish') modelCommits++
            return { value: { exitCode: 0, stdout: JSON.stringify(job), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
          }
          const { events, gaps: losses = [] } = JSON.parse(event.init?.stdin ?? '{}')
          observed += events.length
          for (const loss of losses) gaps += loss.dropped
          return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
        })
        on('model.complete', async () => {
          modelCalls++
          modelPending = true
          entered.resolve()
          await release.promise
          modelPending = false
          return { value: { isAnswered: true, text: '{"claims":[],"relationships":[]}', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }
        })
        await $.session.start({ cwd: projectRoot, surface: null, isInteractive: false })
        const tick = ${stalled} ? clock.advance(5000) : undefined
        if (${stalled}) await entered.promise
        const samples: number[] = []
        let firstBoundary = 0
        if (workload !== 'tools') {
          for (let index = 0; index < 60; index++) {
            const turnId = 'turn-' + index
            const before = Date.now()
            await $.turn.start({ turnId, text: 'A synthetic design question' })
            await $.turn.complete({ turnId, reason: 'answer', answer: 'A synthetic decision', durationMs: 1, isAborted: false })
            const elapsed = Date.now() - before
            if (index === 0) firstBoundary = elapsed
            if (index >= 10) samples.push(elapsed)
            if (index % 6 === 0) await clock.advance(75)
          }
        } else {
          for (let index = 0; index < 100; index++) {
            const result = await $.tool.call({ tool: 'Bash', command: 'bun test' })
            expect(result.result).toBe('fixture failure')
          }
        }
        await clock.advance(750)
        expect(samples.length).toBe(workload === 'tools' ? 0 : 50)
        expect(tools).toBe(workload === 'tools' ? 100 : 0)
        expect(gaps).toBe(0)
        expect(observed).toBe(${enabled} ? (workload === 'tools' ? 101 : 121) : 0)
        expect(modelPending).toBe(${stalled})
        expect(modelCalls).toBe(${stalled ? 1 : 0})
        expect(modelCommits).toBe(0)
        release.resolve()
        await tick
        console.log('historian-measurement ' + JSON.stringify({ workload, firstBoundaryMs: workload === 'tools' ? null : firstBoundary, samples, tools, modelCalls }))
      })
    `)
    const prefix = 'historian-measurement '
    const result = Bun.spawnSync(['claude', 'plugin', 'test', plugin], { stdout: 'pipe', stderr: 'pipe' })
    const lines = (result.stdout.toString() + '\n' + result.stderr.toString()).split('\n')
    console.log(lines.filter(line => !line.startsWith(prefix)).join('\n').trim())
    assert.equal(result.exitCode, 0)
    const results = lines.filter(line => line.startsWith(prefix)).map(line => measurement.parse(JSON.parse(line.slice(prefix.length))))
    assert.deepEqual(results.map(item => item.workload).sort(), ['tools', 'turns-a', 'turns-b'])
    const samples = results.flatMap(item => item.samples).sort((left, right) => left - right)
    assert.equal(samples.length, 100)
    assert.equal(results.reduce((count, item) => count + item.tools, 0), 100)
    const p95Ms = samples[94]
    baselineP95 ??= p95Ms
    const addedP95Ms = p95Ms - baselineP95
    console.log(JSON.stringify({ mode, p95Ms, addedP95Ms, samples: samples.length, tools: 100, firstBoundaryMs: results.flatMap(item => item.firstBoundaryMs ?? []) }))
    assert(addedP95Ms <= 100, 'Added warm boundary pair p95 exceeded 100 ms: ' + addedP95Ms + ' ms')
  }
  const projectRoot = join(fixture, 'project')
  mkdirSync(projectRoot)
  const event = {
    projectRoot, sessionId: 'measurement', kind: 'turn.start', sourceId: 'turn', sequence: 1,
    actor: 'user', text: 'Synthetic capture measurement.', observedAt: Date.now(),
  }
  const started = performance.now()
  const writer = Bun.spawnSync([resolve('plugin/dist/historian'), 'capture'], {
    env: { ...process.env, HISTORIAN_DATA_DIRECTORY: join(fixture, 'archive') },
    stdin: Buffer.from(JSON.stringify({ events: [event] })), stdout: 'pipe', stderr: 'pipe',
  })
  assert.equal(writer.exitCode, 0, writer.stderr.toString())
  console.log(JSON.stringify({ platform: process.platform + '/' + process.arch, bun: Bun.version, coldPackagedWriterMs: performance.now() - started }))
} finally {
  rmSync(fixture, { force: true, recursive: true })
}
