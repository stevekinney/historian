export const maximumExcerptBytes = 2048
export const maximumCaptureBatch = 16

export type CaptureKind =
  | 'session.start' | 'session.end' | 'session.compact' | 'session.stop'
  | 'turn.start' | 'turn.complete' | 'session.append' | 'tool.call' | 'agent.spawn'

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
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number }
}

const privatePath = /(?:^|[/\\])(?:\.env(?:\.[^/\\]+)?|\.npmrc|\.netrc|\.ssh|\.aws|credentials(?:\.json)?|secrets?(?:\.[^/\\]+)?|id_(?:rsa|ed25519)|[^/\\]+\.(?:pem|key|p12|pfx))(?:$|[/\\])/i
const assignment = /\b((?:[A-Z0-9_]*(?:API[_-]?KEY|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|SECRET(?:[_-]?KEY)?|PASSWORD|PASSWD|CREDENTIALS?)|TOKEN|AUTHORIZATION)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|(?:bearer\s+)?[^\s,;]+)+/gi
const recognizedToken = /\b(?:sk-(?:ant-|proj-)?[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|github_pat_[a-z0-9_]{12,}|xox[baprs]-[a-z0-9-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/gi
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8')

/** Removes credential patterns before truncating the excerpt on a UTF-8 boundary. */
export function excerpt(value: string, limit = maximumExcerptBytes) {
  const redacted = value.slice(0, 32_768)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted private key]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, '$1[redacted]@')
    .replace(/\bBearer\s+[a-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(assignment, '$1[redacted]')
    .replace(recognizedToken, '[redacted]')
    .replace(/[^\s"'<>]+/g, word => privatePath.test(word.replace(/[),;:]$/, '')) ? '[excluded path]' : word)
    .trim()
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

export function isHistorianRequest(value: string) {
  return /^\s*(?:\/historian(?:\b|:)|<command-message>historian:)/i.test(value) ||
    /\b(?:mcp__plugin_historian_|historian (?:history|retrospective|process retrospective|decision map|record_note|save_image|search_history|get_history|generate_artifact)|(?:retrospective|decision map) (?:with|using) historian)\b/i.test(value)
}
