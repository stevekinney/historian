import { isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const archive = process.argv[2]
if (process.argv.length !== 3 || !archive || !isAbsolute(archive)) {
  console.error('Usage: node node-companion.ts /absolute/path/to/history.sqlite')
  process.exit(1)
}

const database = new DatabaseSync(archive, { readOnly: true, timeout: 2500 })
database.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;')
const version = database.prepare('PRAGMA user_version').get()?.user_version
if (version !== 1 && version !== 2) {
  database.close()
  console.error('The Node companion requires an existing Historian schema version 1 or 2 archive.')
  process.exit(1)
}

const server = new McpServer({ name: 'historian-node', version: '0.1.0' })
const readOnly = { readOnlyHint: true, openWorldHint: false }
const response = (value: object) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  structuredContent: { ...value },
})

const summary = database.prepare(`
  SELECT count(*) AS observations, count(DISTINCT session_id) AS sessions,
    count(note) AS notes, count(image_sha256) AS attachments
  FROM observations
`)
server.registerTool('archive_summary', {
  description: 'Read aggregate counts from an existing Historian archive.',
  annotations: readOnly,
}, () => response({ schemaVersion: version, ...summary.get() }))

const outcomes = database.prepare(`
  SELECT id, session_id AS session, json_extract(result, '$.captureMode') AS recorder,
    json_extract(result, '$.tool') AS tool, json_extract(result, '$.outcome') AS outcome,
    json_extract(result, '$.exitCode') AS exitCode
  FROM observations
  WHERE json_extract(result, '$.kind') = 'tool.call'
  ORDER BY recorded_at DESC, rowid DESC LIMIT ?
`)
server.registerTool('recent_outcomes', {
  description: 'Read recent recorded tool outcomes and exit codes without exposing command output or archive excerpts.',
  inputSchema: { limit: z.number().int().min(1).max(20).default(5) },
  annotations: readOnly,
}, ({ limit }) => response({ outcomes: outcomes.all(limit) }))

await server.connect(new StdioServerTransport())
