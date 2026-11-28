import { maximumCaptureBatch, maximumCaptureLosses, type CapturedEvent, type CaptureLoss } from './capture-policy'

type Details = Omit<CapturedEvent, 'projectRoot' | 'sessionId' | 'observedAt' | 'sequence'>
type Context = { sessionId: string; projectRoot: string }
type Writer = (input: string) => Promise<{ exitCode: number }>
type Closing = { boundary?: CapturedEvent; unload: boolean }

const bufferLimit = 128

function reviewEvidence(event: CapturedEvent) {
  return event.kind === 'turn.start' || event.kind === 'turn.complete' ||
    (event.kind === 'session.append' && (event.actor === 'user' || event.actor === 'model' || event.actor === 'agent')) ||
    (event.kind === 'tool.call' && (event.tool === 'test' || event.tool === 'build' || event.tool === 'git'))
}

/** Holds a bounded queue within one loaded Mod and writes it outside the event continuation. */
export function createCapture() {
  let pending: CapturedEvent[] = []
  const gaps = new Map<string, Context & { dropped: number }>()
  let losses: CaptureLoss[] = []
  const retried = new WeakSet<CapturedEvent>()
  let sequence = 0
  let writing: Promise<void> | undefined

  function lose(origin: Context, count: number) {
    const gap = gaps.get(origin.projectRoot)
    if (gap) gap.dropped += count
    else if (gaps.size < maximumCaptureBatch) gaps.set(origin.projectRoot, {
      projectRoot: origin.projectRoot, sessionId: origin.sessionId, dropped: count,
    })
  }

  function recordLoss({ projectRoot, sessionId, kind, sourceId, agentId, reason }: CaptureLoss) {
    if (losses.length >= maximumCaptureLosses || !/^[\w.:-]{1,256}$/.test(sourceId) ||
        (agentId !== undefined && !/^[\w.:-]{1,256}$/.test(agentId))) {
      lose({ projectRoot, sessionId }, 1)
    } else {
      losses.push({ projectRoot, sessionId, kind, sourceId, agentId, reason })
    }
  }

  function discard(predicate: (event: CapturedEvent) => boolean, reason: CaptureLoss['reason']) {
    const routine = pending.findIndex(event => predicate(event) && !reviewEvidence(event))
    const oldest = routine === -1 ? pending.findIndex(predicate) : routine
    const [event] = pending.splice(oldest, 1)
    if (event) recordLoss({ ...event, reason })
  }

  async function flush(writer: Writer, closing?: Closing) {
    if (writing && !closing) return
    while (writing) await writing
    const boundary = closing?.boundary
    const project = boundary?.projectRoot ?? pending[0]?.projectRoot ?? losses[0]?.projectRoot ?? gaps.keys().next().value
    if (project === undefined) return
    const capacity = maximumCaptureBatch - (boundary ? 1 : 0)
    if (boundary && closing?.unload) {
      // An unloading Mod has one write left. Prefer review evidence and keep
      // the closing boundary in the same bounded write.
      const excess = pending.filter(event => event.projectRoot === project).length - capacity
      for (let index = 0; index < excess; index++) discard(event => event.projectRoot === project, 'shutdown_limit')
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
    const previousLosses = losses.filter(loss => loss.projectRoot === project)
    losses = losses.filter(loss => loss.projectRoot !== project)
    const write = async () => {
      try {
        const result = await writer(JSON.stringify({ events: batch, gaps: previousGaps, losses: previousLosses }))
        if (result.exitCode !== 0) throw new Error('capture_write_failed')
      } catch {
        for (const previous of previousGaps) lose(previous, previous.dropped)
        for (const previous of previousLosses) recordLoss(previous)
        const retry: CapturedEvent[] = []
        for (const event of batch) {
          if (!closing?.unload && !retried.has(event)) {
            retried.add(event)
            retry.push(event)
          } else recordLoss({ ...event, reason: 'writer_failed' })
        }
        pending = [...retry, ...pending]
        while (pending.length > bufferLimit) discard(() => true, 'buffer_full')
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
    pending.push(observe(origin, details))
    if (pending.length > bufferLimit) discard(() => true, 'buffer_full')
  }

  /** Reserves space for the closing boundary in the final bounded write. */
  function finish(origin: Context | undefined, details: Details, writer: Writer, unload: boolean) {
    return flush(writer, { boundary: origin && observe(origin, details), unload })
  }

  return { context, enqueue, flush, finish }
}
