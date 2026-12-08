type Session = { sessionId: string; projectRoot: string; transcriptPath: string }

/**
 * Asks the companion to store the bytes of the session's transcript it has not
 * yet acknowledged. One call runs at a time, and a killed call is repaired by the next.
 */
export function createPreservation() {
  let running = false
  return async function preserve(
    session: () => Promise<Session>, run: (input: string) => Promise<unknown>, catchUp: boolean, budgetBytes: number,
  ) {
    if (running) return
    running = true
    try {
      const { sessionId, projectRoot, transcriptPath } = await session()
      // A session that keeps no transcript on this machine reports an empty path.
      if (typeof transcriptPath !== 'string' || !transcriptPath.startsWith('/')) return
      await run(JSON.stringify({ projectRoot, sessionId, host: 'claude', transcriptPath, catchUp, budgetBytes }))
    } catch {
      // The next call resumes from the last acknowledged byte.
    } finally {
      running = false
    }
  }
}
