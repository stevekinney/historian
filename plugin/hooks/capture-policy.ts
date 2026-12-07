export const maximumExcerptBytes = 2048
export const maximumCaptureBatch = 16
export const maximumCaptureLosses = 128

export type CaptureKind =
  | 'session.start' | 'session.end' | 'session.compact' | 'session.stop'
  | 'turn.start' | 'turn.complete' | 'usage.sample' | 'session.append' | 'tool.call' | 'agent.spawn'

export type CapturedEvent = {
  kind: CaptureKind
  sourceId: string
  sessionId: string
  projectRoot: string
  turnId?: string
  agentId?: string
  actor: 'user' | 'model' | 'agent' | 'tool' | 'host' | 'unknown'
  observedAt: number
  sequence: number
  text?: string
  tool?: string
  path?: string
  outcome?: string
  durationMs?: number
  relatedAgentId?: string
  model?: string
  effort?: string
  provider?: string
  parentSessionId?: string
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number }
}

export type CaptureLoss = Pick<CapturedEvent, 'projectRoot' | 'sessionId' | 'kind' | 'sourceId' | 'agentId'> & {
  reason: 'invalid_event' | 'writer_failed' | 'buffer_full' | 'shutdown_limit'
}

const privatePath = /(?:^|[/\\])(?:\.env(?:\.[^/\\]+)?|\.npmrc|\.netrc|\.ssh|\.aws|credentials(?:\.json)?|secrets?(?:\.[^/\\]+)?|id_(?:rsa|ed25519)|[^/\\]+\.(?:pem|key|p12|pfx))(?:$|[/\\])/i
const assignment = /\b((?:[A-Z0-9_]*(?:API[_-]?KEY|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|SECRET(?:[_-]?KEY)?|PASSWORD|PASSWD|CREDENTIALS?)|TOKEN|AUTHORIZATION)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|(?:bearer\s+)?[^\s,;]+)+/gi
const recognizedToken = /\b(?:sk-(?:ant-|proj-)?[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|github_pat_[a-z0-9_]{12,}|xox[baprs]-[a-z0-9-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/gi
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8')

/** Removes credential patterns from text of any length. */
export function redact(value: string) {
  return value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted private key]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, '$1[redacted]@')
    .replace(/\bBearer\s+[a-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(assignment, '$1[redacted]')
    .replace(recognizedToken, '[redacted]')
    .replace(/[^\s"'<>]+/g, word => privatePath.test(word.replace(/[),;:]$/, '')) ? '[excluded path]' : word)
    .trim()
}

/** Removes credential patterns before truncating the excerpt on a UTF-8 boundary. */
export function excerpt(value: string, limit = maximumExcerptBytes) {
  const redacted = redact(value.slice(0, 32_768))
  const bytes = encoder.encode(redacted)
  if (bytes.length <= limit) return redacted
  let end = limit
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--
  return decoder.decode(bytes.subarray(0, end))
}

/** Returns an allowed project-relative path without reading it. */
export function evidencePath(root: string, value: string) {
  const prefix = root.endsWith('/') ? root : root + '/'
  if (value.startsWith('/') && !value.startsWith(prefix)) return undefined
  const path = (value.startsWith(prefix) ? value.slice(prefix.length) : value).replace(/^\.\//, '')
  if (!path || path.length > 512 || path.includes('\\') || [...path].some(character => character.charCodeAt(0) < 32) ||
      path.split('/').some(part => part === '..' || part === '.git' || part === '') ||
      privatePath.test(path) || /(?:^|\/)historian-exports(?:\/|$)/.test(path) || excerpt(path) !== path) return undefined
  return path
}

function shellTool(command: string) {
  if (/^git\s+(?:status|diff|log|show|add|commit|switch|checkout|merge|rebase)\b/.test(command)) return 'git'
  if (/^(?:(?:bun|npm|pnpm|yarn)\s+(?:(?:run\s+)?test|run\s+check)(?::[\w.-]+)?(?=$|[\s;&|<>])|pytest\b|vitest\b|cargo\s+test\b|go\s+test\b)/.test(command)) return 'test'
  if (/^(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?build|cargo\s+build|tsc|make)\b/.test(command)) return 'build'
}

/** Recognizes a command family without collecting the command or its arguments. */
export function shellEvidence(value: string, projectRoot: string, homeDirectory?: string) {
  let command = value.trim()
  const setup = /^cd[ \t]+(?:--[ \t]+)?(?:'([^'\r\n]+)'|"([^"$\x60\\\r\n]+)"|((?:~\/)?[^\s;&|<>()$*?[\]{}~\\'"\x60]+))[ \t]*&&[ \t]*/.exec(command)
  if (setup) {
    let directory = (setup[1] ?? setup[2] ?? setup[3] ?? '').replace(/\/+$/, '') || '/'
    if (setup[3]?.startsWith('~/')) {
      if (!homeDirectory?.startsWith('/')) return
      directory = homeDirectory.replace(/\/+$/, '') + directory.slice(1)
    }
    if (directory !== '.' && directory !== projectRoot &&
        (!(directory.startsWith('/') || directory.startsWith('./')) || !evidencePath(projectRoot, directory))) return
    command = command.slice(setup[0].length)
  }
  // Keep quoted separators out of the scan. Deeper shell syntax and multiline
  // scripts are opaque, since text inside them need not be a command at all.
  const unquoted = command.replace(/\\[^\r\n]|'[^']*'|"(?:\\.|[^"\\])*"|\d*>&\d+/g, match => ' '.repeat(match.length))
  const opaque = /[(){}\r\n\x60'"#]|<</.test(unquoted)
  const compound = opaque || /[;&|]/.test(unquoted)
  let tool = shellTool(command)
  if (compound && !opaque) {
    const tools = [tool]
    for (const separator of unquoted.matchAll(/&&|\|\||[;&|]/g)) {
      const rest = command.slice(separator.index + separator[0].length).trimStart()
      if (/^cd(?:\s|$)/.test(rest)) return
      tools.push(shellTool(rest))
    }
    // Verification is more useful to a review than routine Git activity.
    tool = tools.find(item => item === 'test' || item === 'build') ?? tools.find(Boolean)
  }
  if (!tool) return
  return { tool, compound, precededByDirectoryChange: Boolean(setup) }
}

export function shellEvidenceOutcome(evidence: ReturnType<typeof shellEvidence>, outcome: string) {
  if (outcome === 'denied') return outcome
  return evidence?.compound || (evidence?.precededByDirectoryChange && outcome === 'error') ? 'unknown' : outcome
}

export function isHistorianRequest(value: string) {
  return /^\s*(?:\/historian(?:\b|:)|<command-message>historian:)/i.test(value) ||
    /\b(?:mcp__plugin_historian_|historian (?:history|retrospective|process retrospective|decision map|record_note|record_decisions|save_image|search_history|search_events|get_event|get_history|generate_artifact)|(?:retrospective|decision map) (?:with|using) historian)\b/i.test(value)
}
