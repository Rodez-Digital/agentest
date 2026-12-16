import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CONFIG_FILE } from './config.ts'
import { openRepository } from './ledger.ts'

export interface InitOptions {
  cwd: string
  /** The directory that holds the Vitest config, relative to the repository root. */
  directory?: string
  agents: ('claude-code' | 'codex')[]
  mcp: boolean
}

type Settings = Record<string, any>

function readSettings(path: string): Settings {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Settings
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {}
    }
    throw new Error(`cannot parse ${path}: ${(error as Error).message}`)
  }
}

function writeSettings(path: string, value: Settings): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

const isOurs = (group: unknown) => JSON.stringify(group).includes('agt/bin/agt.mjs')
/** AgentTest, which agt replaces. Left in place, its hooks fail on every event once it is uninstalled. */
const isAgentTest = (group: unknown) => JSON.stringify(group).includes('agenttest.mjs')

/**
 * Merges into what is there: other hooks stay, AgentTest's go, and running it twice changes nothing.
 * Returns how many AgentTest entries it removed.
 */
function mergeHooks(path: string, command: string, matcher?: string): number {
  const settings = readSettings(path)
  const entry = (timeout: number, match?: string) => ({
    ...(match ? { matcher: match } : {}),
    hooks: [{ type: 'command', command, timeout }],
  })
  const wanted: Record<string, object> = {
    PostToolUse: entry(30, matcher),
    Stop: entry(900),
    SessionEnd: entry(10),
  }
  const hooks: Record<string, unknown[]> = settings.hooks ?? {}
  let removed = 0
  for (const event of Object.keys(hooks)) {
    const kept = hooks[event]!.filter((item) => !isAgentTest(item))
    removed += hooks[event]!.length - kept.length
    if (kept.length > 0) {
      hooks[event] = kept
    } else {
      delete hooks[event]
    }
  }
  for (const [event, group] of Object.entries(wanted)) {
    hooks[event] = [...(hooks[event] ?? []).filter((item) => !isOurs(item)), group]
  }
  writeSettings(path, { ...settings, hooks })
  return removed
}

export function init(options: InitOptions): string[] {
  const { root } = openRepository(options.cwd)
  const written: string[] = []
  const prefix = options.directory ? `${options.directory}/` : ''
  // The published package, or an install aliased as `agt` (`"agt": "npm:@rodez-digital/agt"`, a tarball).
  const candidates = [`${prefix}node_modules/@rodez-digital/agt/bin/agt.mjs`, `${prefix}node_modules/agt/bin/agt.mjs`]
  const bin = candidates.find((path) => existsSync(join(root, path)))
  if (!bin) {
    throw new Error(
      `${candidates[0]} not found: install @rodez-digital/agt in ${options.directory ?? 'the project'} first`,
    )
  }

  if (options.directory) {
    const path = join(root, CONFIG_FILE)
    writeSettings(path, { ...readSettings(path), directory: options.directory })
    written.push(CONFIG_FILE)
  }
  const replaced = (file: string, count: number) =>
    count > 0 ? `${file} (replaced ${count} AgentTest ${count === 1 ? 'entry' : 'entries'})` : file
  if (options.agents.includes('claude-code')) {
    // $CLAUDE_PROJECT_DIR keeps the command portable between machines and shells.
    const removed = mergeHooks(
      join(root, '.claude', 'settings.json'),
      `node "$CLAUDE_PROJECT_DIR/${bin}" hook`,
      // Shells too: they can change files without naming them, which makes the turn worth checking.
      'Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell',
    )
    written.push(replaced('.claude/settings.json', removed))
  }
  if (options.agents.includes('codex')) {
    const removed = mergeHooks(join(root, '.codex', 'hooks.json'), `node ${bin} hook`)
    written.push(replaced('.codex/hooks.json', removed))
  }
  if (options.mcp) {
    const path = join(root, '.mcp.json')
    const settings = readSettings(path)
    const servers: Record<string, unknown> = { ...settings.mcpServers }
    let removed = 0
    for (const [name, server] of Object.entries(servers)) {
      if (isAgentTest(server)) {
        delete servers[name]
        removed++
      }
    }
    writeSettings(path, {
      ...settings,
      mcpServers: { ...servers, agt: { command: 'node', args: [bin, 'mcp'] } },
    })
    written.push(replaced('.mcp.json', removed))
  }
  return written
}
