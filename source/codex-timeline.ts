import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { openArchive } from './archive.ts'
import { recordReference } from './history-lookup.ts'
import { ArchiveError, type ProjectIdentity } from './project-identity.ts'

const uri = 'ui://historian/timeline.html'
const filters = { limit: 20, offset: 0 }
const annotations = { readOnlyHint: true, openWorldHint: false }
const panelLimit = 12

function result(text: string, metadata?: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text }], ...(metadata ? { _meta: metadata } : {}) }
}

function failure(error: unknown) {
  return { ...result(error instanceof ArchiveError ? error.message : 'historian_timeline_unavailable'), isError: true }
}

/** Registers a project-bound timeline and read-only evidence tools for the Codex view. */
export function registerCodexTimeline(
  server: McpServer,
  dataDirectory: string,
  getProject: () => ProjectIdentity,
  hasTurn: (metadata: unknown) => boolean,
) {
  // Tokens travel only in the app view's metadata and are valid only on this stdio connection.
  const panels = new Map<string, Set<string>>()

  server.registerResource('Historian timeline', uri, {}, () => ({
    contents: [{
      uri,
      mimeType: 'text/html;profile=mcp-app',
      text: readFileSync('dist/timeline.html', 'utf8'),
      _meta: {
        ui: { csp: { connectDomains: [], resourceDomains: [] } },
        'openai/ui': { availableDisplayModes: ['inline', 'fullscreen'], preferredDisplayMode: 'inline' },
      },
    }],
  }))

  server.registerTool('open_historian_timeline', {
    title: 'Open Historian timeline',
    description: 'Open recent entries and their linked evidence from the current project’s local Historian archive.',
    inputSchema: {},
    annotations,
    _meta: { ui: { resourceUri: uri }, 'openai/ui': { preferredModelDisplayMode: 'inline' } },
  }, (_arguments, extra) => {
    if (!hasTurn(extra._meta)) return failure(new ArchiveError('historian_context_unavailable'))
    try {
      using archive = openTimelineArchive(dataDirectory, getProject())
      const data = archive.pane(filters, false)
      if (!('entries' in data) || !data.entries) return failure(undefined)
      const panel = randomUUID()
      panels.set(panel, new Set(data.entries.map(entry => entry.id)))
      if (panels.size > panelLimit) {
        const oldest = panels.keys().next()
        if (!oldest.done) panels.delete(oldest.value)
      }
      return result('Historian timeline opened with ' + data.entries.length + ' recent entries.', { panel, entries: data.entries })
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('read_timeline_evidence', {
    title: 'Read timeline evidence',
    description: 'Read an archived record or linked evidence accessible to this Historian panel.',
    inputSchema: { panel: z.uuid(), id: recordReference },
    annotations,
    _meta: { ui: { visibility: ['app'] } },
  }, ({ panel, id }) => {
    const records = panels.get(panel)
    if (!records?.has(id)) return failure(new ArchiveError('historian_reference_unavailable'))
    try {
      using archive = openTimelineArchive(dataDirectory, getProject())
      const data = archive.pane(filters, false, id)
      if (!('record' in data) || !data.record) return failure(undefined)
      for (const reference of data.record.references) records.add(reference.id)
      return result('Source evidence loaded.', { record: data.record })
    } catch (error) {
      return failure(error)
    }
  })
}

function openTimelineArchive(dataDirectory: string, identity: ProjectIdentity) {
  const archive = openArchive(dataDirectory, identity)
  return Object.assign(archive, { [Symbol.dispose]: archive.close })
}
