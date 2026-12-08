type Session = { sessionId: string; projectRoot: string; transcriptPath: string }

// A POSIX path, a Windows drive path, or a Windows network path. The companion checks the path again with `isAbsolute`.
const absolutePath = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/

/**
 * Asks the companion to store the bytes of the session's transcript it has not
 * yet acknowledged. One call runs at a time, and a killed call is repaired by the next.
 * Resolves to false when another call was running, so the caller keeps its reason to ask again.
 */
export function createPreservation() {
  let running = false
  return async function preserve(
    session: () => Promise<Session>, run: (input: string) => Promise<unknown>, catchUp: boolean, budgetBytes: number,
  ) {
    if (running) return false
    running = true
    try {
      const { sessionId, projectRoot, transcriptPath } = await session()
      // A session that keeps no transcript on this machine reports an empty path.
      if (typeof transcriptPath !== 'string' || !absolutePath.test(transcriptPath)) return true
      await run(JSON.stringify({ projectRoot, sessionId, host: 'claude', transcriptPath, catchUp, budgetBytes }))
    } catch {
      // The next call resumes from the last acknowledged byte.
    } finally {
      running = false
    }
    return true
  }
}
