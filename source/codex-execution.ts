import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'

const sessionMetadata = z.object({
  type: z.literal('session_meta'),
  payload: z.object({ id: z.string(), subagent_history_start_ordinal: z.unknown().optional() }),
})
const executionEvent = z.object({
  type: z.literal('event_msg'),
  payload: z.object({
    type: z.literal('item_completed'), thread_id: z.string(), turn_id: z.string(),
    item: z.object({ type: z.literal('CommandExecution'), id: z.string(), exit_code: z.unknown().optional(), status: z.unknown().optional() }),
  }),
})
const exitCode = z.int32()
const headerBytes = 256 * 1024
const tailBytes = 1024 * 1024

/** Reads a verified header and complete lines from a bounded tail. */
export function codexTranscript(path: string, threadId: string,
  codexDirectory = process.env.CODEX_HOME ?? join(homedir(), '.codex'),
  options?: { skipInheritedHistory: boolean }) {
  if (!isAbsolute(path) || !basename(path).startsWith('rollout-') ||
      !basename(path).endsWith('-' + threadId + '.jsonl')) return
  let file: number | undefined
  try {
    const root = realpathSync(join(codexDirectory, 'sessions'))
    const candidate = realpathSync(path)
    const relativePath = relative(root, candidate)
    if (!relativePath || isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith('..' + sep)) return
    if (basename(path) !== basename(candidate)) return
    file = openSync(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(file)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) return

    const prefixBuffer = Buffer.alloc(Math.min(stat.size, options?.skipInheritedHistory ? tailBytes : headerBytes))
    const prefix = prefixBuffer.subarray(0, readSync(file, prefixBuffer, 0, prefixBuffer.length, 0))
    const firstLineEnd = prefix.indexOf(10)
    if (firstLineEnd < 0 || firstLineEnd >= headerBytes) return
    const first = JSON.parse(prefix.toString('utf8', 0, firstLineEnd))
    const metadata = sessionMetadata.safeParse(first).data
    if (metadata?.payload.id !== threadId) return

    let ownedStart = 0
    const ordinal = metadata.payload.subagent_history_start_ordinal
    if (options?.skipInheritedHistory && ordinal !== undefined) {
      const boundary = z.int().nonnegative().safeParse(ordinal)
      if (!boundary.success) return
      // Codex copies parent records into child rollouts before this zero-based ordinal.
      for (let record = 0; record < boundary.data; record++) {
        const lineEnd = prefix.indexOf(10, ownedStart)
        if (lineEnd < 0) return
        ownedStart = lineEnd + 1
      }
    }

    const start = Math.max(ownedStart, stat.size - tailBytes)
    const truncated = start > ownedStart
    const tail = prefix.length === stat.size ? prefix.subarray(start) : Buffer.alloc(stat.size - start)
    const length = prefix.length === stat.size ? tail.length : readSync(file, tail, 0, tail.length, start)
    const lines = tail.toString('utf8', 0, length).split('\n')
    lines.pop() // Ignore an append still in progress.
    if (truncated) lines.shift()
    return { first, lines, truncated }
  } catch {
    return undefined
  } finally {
    if (file !== undefined) closeSync(file)
  }
}

/** Reads only the matching terminal execution metadata from an active local Codex session. */
export function codexExecutionExit(path: string, threadId: string, turnId: string, callId: string, codexDirectory?: string) {
  const transcript = codexTranscript(path, threadId, codexDirectory)
  if (!transcript) return
  try {
    const { lines } = transcript
    let result: number | undefined
    let matched = false
    for (const line of lines) {
      if (!line.includes(callId)) continue
      const event = executionEvent.safeParse(JSON.parse(line)).data?.payload
      if (!event || event.thread_id !== threadId || event.turn_id !== turnId || event.item.id !== callId) continue
      if (matched) return
      matched = true
      const code = exitCode.safeParse(event.item.exit_code).data
      if (code !== undefined && event.item.status === (code === 0 ? 'completed' : 'failed')) result = code
    }
    return result
  } catch {
    return undefined
  }
}
