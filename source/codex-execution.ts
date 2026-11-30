import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'

const sessionMetadata = z.object({ type: z.literal('session_meta'), payload: z.object({ id: z.string() }) })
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
  codexDirectory = process.env.CODEX_HOME ?? join(homedir(), '.codex')) {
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

    const header = Buffer.alloc(Math.min(stat.size, headerBytes))
    const firstLineEnd = header.subarray(0, readSync(file, header, 0, header.length, 0)).indexOf(10)
    if (firstLineEnd < 0) return
    const first = JSON.parse(header.toString('utf8', 0, firstLineEnd))
    const metadata = sessionMetadata.safeParse(first).data
    if (metadata?.payload.id !== threadId) return

    const start = Math.max(0, stat.size - tailBytes)
    const tail = Buffer.alloc(stat.size - start)
    const lines = tail.toString('utf8', 0, readSync(file, tail, 0, tail.length, start)).split('\n')
    lines.pop() // Ignore an append still in progress.
    if (start > 0) lines.shift()
    return { first, lines, truncated: start > 0 }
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
