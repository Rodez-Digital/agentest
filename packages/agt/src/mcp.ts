import { createInterface } from 'node:readline'
import { check } from './check.ts'
import { loadConfig } from './config.ts'

/**
 * A minimal Model Context Protocol server over stdio, for agents without lifecycle hooks. `agt accept` is
 * deliberately not a tool: lowering what the tests must prove should not be one tool call away for the
 * agent being checked.
 */
const TOOLS = [
  {
    name: 'agt_check',
    description:
      'Prove the working tree, uncommitted changes included. Runs only tests whose evidence no longer holds for these bytes, and returns a verdict: proven, failing (with the changes each failing test depended on), weakened (what the tests assert got weaker) or unproven. Call it when a change is finished, not after each edit.',
    inputSchema: {
      type: 'object',
      properties: { all: { type: 'boolean', description: 'Run every test, ignoring evidence.' } },
      additionalProperties: false,
    },
  },
  {
    name: 'agt_owed',
    description: 'Which tests the tree still owes and exactly why. Runs nothing.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
]

interface Request {
  id?: string | number | null
  method: string
  params?: { name?: string; arguments?: { all?: boolean }; protocolVersion?: string }
}

const text = (value: unknown, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  ...(isError ? { isError } : {}),
})

async function callTool(cwd: string, name: string, args: { all?: boolean }) {
  const config = loadConfig(cwd)
  if (name === 'agt_check') {
    return text((await check({ ...config, all: args.all === true })).verdict)
  }
  if (name === 'agt_owed') {
    return text((await check({ ...config, dry: true })).owed)
  }
  return text(`unknown tool ${name}`, true)
}

async function handle(cwd: string, request: Request): Promise<unknown> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: request.id ?? null, result })
  switch (request.method) {
    case 'initialize':
      return reply({
        protocolVersion: request.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'agt', version: '0.0.0' },
      })
    case 'ping':
      return reply({})
    case 'tools/list':
      return reply({ tools: TOOLS })
    case 'tools/call':
      try {
        return reply(
          await callTool(cwd, String(request.params?.name), request.params?.arguments ?? {}),
        )
      } catch (error) {
        return reply(text(`agt could not run: ${(error as Error).message}`, true))
      }
    default:
      return request.id === undefined
        ? undefined
        : {
            jsonrpc: '2.0',
            id: request.id,
            error: { code: -32601, message: `method not found: ${request.method}` },
          }
  }
}

export async function runMcpServer(cwd: string): Promise<number> {
  let queue = Promise.resolve()
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) {
      continue
    }
    queue = queue.then(async () => {
      let request: Request
      try {
        request = JSON.parse(line) as Request
      } catch {
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`,
        )
        return
      }
      const response = await handle(cwd, request)
      if (response !== undefined) {
        process.stdout.write(`${JSON.stringify(response)}\n`)
      }
    })
  }
  await queue
  return 0
}
