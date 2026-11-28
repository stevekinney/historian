import { maximumCaptureBatch, type CapturedEvent } from './capture-policy'

type Details = Omit<CapturedEvent, 'projectRoot' | 'sessionId' | 'observedAt' | 'sequence'>
type Context = { sessionId: string; projectRoot: string }
type Writer = (input: string) => Promise<{ exitCode: number }>
type Closing = { boundary?: CapturedEvent; unload: boolean }

const bufferLimit = 128

/** Holds a bounded queue within one loaded Mod and writes it outside the event continuation. */
export function createCapture() {
  let pending: CapturedEvent[] = []
  const gaps = new Map<string, Context & { dropped: number }>()
  let sequence = 0
  let writing: Promise<void> | undefined

  function lose(origin: Context, count: number) {
    const gap = gaps.get(origin.projectRoot)
    if (gap) gap.dropped += count
    else if (gaps.size < maximumCaptureBatch) gaps.set(origin.projectRoot, {
      projectRoot: origin.projectRoot, sessionId: origin.sessionId, dropped: count,
    })
  }

  async function flush(writer: Writer, closing?: Closing) {
    if (writing && !closing) return
    while (writing) await writing
    const boundary = closing?.boundary
    const project = boundary?.projectRoot ?? pending[0]?.projectRoot ?? gaps.keys().next().value
    if (project === undefined) return
    const capacity = maximumCaptureBatch - (boundary ? 1 : 0)
    if (boundary && closing?.unload) {
      // An unloading Mod has one write left. Keep the latest evidence and the
      // closing boundary together, and count the older events as a capture gap.
      const excess = pending.filter(event => event.projectRoot === project).length - capacity
      if (excess > 0) {
        let remaining = excess
        pending = pending.filter(event => event.projectRoot !== project || remaining-- <= 0)
        lose(boundary, excess)
      }
    }
    const batch: CapturedEvent[] = []
    for (let index = 0; index < pending.length && batch.length < capacity;) {
      const event = pending[index]
      if (event?.projectRoot === project) {
        batch.push(event)
        pending.splice(index, 1)
      } else {
        index++
      }
    }
    if (boundary) batch.push(boundary)
    const gap = gaps.get(project)
    gaps.delete(project)
    const previousGaps = gap ? [gap] : []
    const write = async () => {
      try {
        const result = await writer(JSON.stringify({ events: batch, gaps: previousGaps }))
        if (result.exitCode !== 0) throw new Error('capture_write_failed')
      } catch {
        for (const previous of previousGaps) lose(previous, previous.dropped)
        for (const event of batch) lose(event, 1)
      }
    }
    writing = write()
    try {
      await writing
    } finally {
      writing = undefined
    }
  }

  async function context(session: Promise<string> | string, project: Promise<string>): Promise<Context | undefined> {
    try {
      const [sessionId, projectRoot] = await Promise.all([session, project])
      return { sessionId, projectRoot }
    } catch {
      return undefined
    }
  }

  function observe(origin: Context, details: Details): CapturedEvent {
    return { ...origin, ...details, observedAt: Date.now(), sequence: ++sequence }
  }

  function enqueue(origin: Context | undefined, details: Details) {
    if (!origin) return
    if (pending.length >= bufferLimit) {
      lose(origin, 1)
      return
    }
    pending.push(observe(origin, details))
  }

  /** Reserves space for the closing boundary in the final bounded write. */
  function finish(origin: Context | undefined, details: Details, writer: Writer, unload: boolean) {
    return flush(writer, { boundary: origin && observe(origin, details), unload })
  }

  return { context, enqueue, flush, finish }
}
