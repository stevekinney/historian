type Classification = 'decision activity' | 'experiment or outcome' | 'routine work' | 'unclear'
type Stage = {
  token: string
  model: string
  prompt: string
}
type Job = ({ state: 'classify'; labels: Classification[] } & Stage)
  | ({ state: 'complete'; system: string } & Stage)
  | { state: 'idle' | 'busy' | 'paused' | 'done' | 'stale' | 'failed' | 'budget' }

type Dispatch = (input: string) => Promise<{ exitCode: number; stdout: string }>
type Classify = (job: Extract<Job, { state: 'classify' }>) => Promise<string | undefined>
type Answer = { text: string; usage?: {
  input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number
} }
type Complete = (job: Extract<Job, { state: 'complete' }>) => Promise<Answer | undefined>

/** Runs at most one leased job per tick. SQLite owns cross-session admission. */
export function createSynthesisWorker() {
  let running = false
  return async (projectRoot: () => Promise<string>, dispatch: Dispatch, classify: Classify, complete: Complete) => {
    if (running) return
    running = true
    try {
      const root = await projectRoot()
      async function send(command: object): Promise<Job> {
        const result = await dispatch(JSON.stringify({ projectRoot: root, command }))
        if (result.exitCode !== 0) throw new Error('synthesis_dispatch_failed')
        return JSON.parse(result.stdout)
      }

      let job = await send({ action: 'acquire' })
      if (job.state === 'classify') {
        let label: string | undefined
        try {
          label = await classify(job)
        } catch {
          await send({ action: 'fail', token: job.token, reason: 'classifier_failed' })
          return
        }
        job = await send({ action: 'classify', token: job.token, label: job.labels.some(candidate => candidate === label) ? label : null })
      }
      if (job.state !== 'complete') return
      const { token } = job
      let answer: Answer | undefined
      try {
        answer = await complete(job)
      } catch {
        // Leave a typed reason in the archive without logging provider payloads.
      }
      if (answer === undefined) await send({ action: 'fail', token, reason: 'completion_failed' })
      else await send({ action: 'finish', token, ...answer })
    } catch {
      // The lease expires for another worker if the companion is unavailable.
    } finally {
      running = false
    }
  }
}
