import { fallbackEvents } from './fallback-capture.ts'

const shellArgument = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'"

/** Generates standalone capture hook settings for this installed executable. */
export function hookConfiguration(hostname: string | undefined) {
  if (hostname !== 'claude' && hostname !== 'codex') throw new Error('Expected manage hooks claude or codex')
  const host = hostname === 'claude' ? 'classic' : hostname
  const entry = process.versions.bun ? [] : [process.argv[1]]
  const handler = { type: 'command', command: [process.execPath, ...entry, 'capture', 'hook', host].map(shellArgument).join(' ') }
  const events = host === 'classic' ? [...fallbackEvents, 'PostToolUseFailure'] : [...fallbackEvents, 'SubagentStop']
  const matcher = host === 'classic' ? '^(Bash|Edit|Write|NotebookEdit)$' : '^(Bash|apply_patch)$'
  return { hooks: Object.fromEntries(events.map(event => [event, [{
    ...(event.startsWith('PostToolUse') ? { matcher } : {}), hooks: [handler],
  }]])) }
}
