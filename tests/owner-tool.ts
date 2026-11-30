import assert from 'node:assert/strict'
import { z } from 'zod'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

/** Launches a fresh project-scoped stdio server, independently of any host session. */
export async function ownerTool(command: string[], cwd: string, env: Record<string, string | undefined>,
  name: string, arguments_: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const [executable, ...args] = command
  const client = new Client({ name: 'historian-owner-test', version: '1' })
  try {
    await client.connect(new StdioClientTransport({
      command: executable, args: [...args, 'serve', 'owner'], cwd,
      env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    }))
    const result = await client.callTool({ name, arguments: arguments_ })
    assert(!result.isError, JSON.stringify(result.content))
    assert(result.structuredContent)
    return z.record(z.string(), z.unknown()).parse(result.structuredContent)
  } finally {
    await client.close()
  }
}
