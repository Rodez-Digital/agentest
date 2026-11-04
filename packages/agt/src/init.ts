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
  }
  catch (error) {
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

/** Merges into what is there: other hooks stay, and running it twice changes nothing. */
function mergeHooks(path: string, command: string, matcher?: string): void {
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
  const hooks = settings.hooks ?? {}
  for (const [event, group] of Object.entries(wanted)) {
    hooks[event] = [...(hooks[event] ?? []).filter((item: unknown) => !isOurs(item)), group]
  }
  writeSettings(path, { ...settings, hooks })
}

export function init(options: InitOptions): string[] {
  const { root } = openRepository(options.cwd)
  const written: string[] = []
  const prefix = options.directory ? `${options.directory}/` : ''
  const bin = `${prefix}node_modules/agt/bin/agt.mjs`
  if (!existsSync(join(root, bin))) {
    throw new Error(`${bin} not found: install agt in ${options.directory ?? 'the project'} first`)
  }

  if (options.directory) {
    const path = join(root, CONFIG_FILE)
    writeSettings(path, { ...readSettings(path), directory: options.directory })
    written.push(CONFIG_FILE)
  }
  if (options.agents.includes('claude-code')) {
    // $CLAUDE_PROJECT_DIR keeps the command portable between machines and shells.
    mergeHooks(
      join(root, '.claude', 'settings.json'),
      `node "$CLAUDE_PROJECT_DIR/${bin}" hook`,
      'Write|Edit|MultiEdit|NotebookEdit',
    )
    written.push('.claude/settings.json')
  }
  if (options.agents.includes('codex')) {
    mergeHooks(join(root, '.codex', 'hooks.json'), `node ${bin} hook`)
    written.push('.codex/hooks.json')
  }
  if (options.mcp) {
    const path = join(root, '.mcp.json')
    const settings = readSettings(path)
    writeSettings(path, {
      ...settings,
      mcpServers: { ...settings.mcpServers, agt: { command: 'node', args: [bin, 'mcp'] } },
    })
    written.push('.mcp.json')
  }
  return written
}
