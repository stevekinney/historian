import { expect, test } from 'bun:test'
import { createPreservation } from '../plugin/hooks/preservation'

test('reports a call it skipped, so the caller asks again, and accepts every absolute path form', async () => {
  const preserve = createPreservation()
  const sent: string[] = []
  let release = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  const session = (transcriptPath: string) => async () => ({ sessionId: 's', projectRoot: '/p', transcriptPath })
  const first = preserve(session('/host/s.jsonl'), async input => {
    sent.push(JSON.parse(input).transcriptPath)
    await held
  }, false, 1)
  await Promise.resolve()
  // The second call arrives while the first is still running.
  expect(await preserve(session('/host/s.jsonl'), async () => { throw new Error('must not run') }, false, 1)).toBe(false)
  release()
  expect(await first).toBe(true)
  for (const path of ['C:\\Users\\dev\\s.jsonl', 'C:/Users/dev/s.jsonl', '\\\\server\\share\\s.jsonl']) {
    expect(await preserve(session(path), async input => { sent.push(JSON.parse(input).transcriptPath) }, false, 1)).toBe(true)
  }
  expect(await preserve(session(''), async () => { throw new Error('must not run') }, false, 1)).toBe(true)
  expect(await preserve(session('relative/s.jsonl'), async () => { throw new Error('must not run') }, false, 1)).toBe(true)
  expect(sent).toEqual(['/host/s.jsonl', 'C:\\Users\\dev\\s.jsonl', 'C:/Users/dev/s.jsonl', '\\\\server\\share\\s.jsonl'])
})
