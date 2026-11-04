import { parseArgs } from 'node:util'
import { accept, check } from './check.ts'
import { loadConfig } from './config.ts'
import { runHook } from './hooks.ts'
import { init } from './init.ts'
import { Ledger, openRepository } from './ledger.ts'
import { runMcpServer } from './mcp.ts'
import { exitCode, formatVerdict } from './verdict.ts'

const USAGE = `agt: what does this tree still owe?

  agt check [--json] [--all] [--dry] [--project <name>]
      Runs the tests whose evidence no longer holds for these bytes, and reuses the proof of the rest.
      --dry reports what is owed and why, and runs nothing. --all ignores evidence.
  agt accept --reason "<why>"
      Records that the reported weakenings were intended.
  agt init [--directory <dir>] [--claude-code] [--codex] [--mcp]
      Connects agents to agt. --directory is where the Vitest config lives, if not the repository root.
  agt gc
      Removes stored content no evidence refers to.
  agt hook      Handles a Claude Code or Codex hook on stdin.
  agt mcp       Serves the MCP tools on stdio.

Exit: 0 proven, 1 failing, 2 unproven, 3 weakened, 64 usage, 70 could not run.`

async function readStdin(): Promise<string> {
  let raw = ''
  for await (const chunk of process.stdin) {
    raw += chunk
  }
  return raw
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv
  const { values: flags } = parseArgs({
    args: rest,
    options: {
      'json': { type: 'boolean', default: false },
      'all': { type: 'boolean', default: false },
      'dry': { type: 'boolean', default: false },
      'project': { type: 'string', multiple: true },
      'reason': { type: 'string' },
      'directory': { type: 'string' },
      'claude-code': { type: 'boolean', default: false },
      'codex': { type: 'boolean', default: false },
      'mcp': { type: 'boolean', default: false },
    },
    strict: false,
  })
  const cwd = process.cwd()

  try {
    switch (command) {
      case 'check': {
        const config = loadConfig(cwd)
        const { verdict, owed } = await check({
          ...config,
          all: flags.all === true,
          dry: flags.dry === true,
          project: (flags.project as string[] | undefined) ?? config.project,
        })
        console.log(
          flags.json
            ? JSON.stringify(flags.dry ? { ...verdict, owed } : verdict)
            : formatVerdict(verdict),
        )
        return exitCode(verdict.verdict)
      }
      case 'accept': {
        if (typeof flags.reason !== 'string' || !flags.reason.trim()) {
          console.error('agt accept needs --reason')
          return 64
        }
        console.log(`accepted ${accept({ cwd, reason: flags.reason }).accepted}`)
        return 0
      }
      case 'init': {
        const agents = [
          ...(flags['claude-code'] ? ['claude-code' as const] : []),
          ...(flags.codex ? ['codex' as const] : []),
        ]
        const written = init({
          cwd,
          directory: flags.directory as string | undefined,
          agents,
          mcp: flags.mcp === true,
        })
        console.log(written.length > 0 ? `wrote ${written.join(', ')}` : 'nothing to do: pass --claude-code, --codex or --mcp')
        return 0
      }
      case 'gc': {
        const { removed, kept } = new Ledger(openRepository(cwd).store).collectGarbage()
        console.log(`removed ${removed}, kept ${kept}`)
        return 0
      }
      case 'hook':
        return await runHook(await readStdin(), cwd)
      case 'mcp':
        return await runMcpServer(cwd)
      default:
        console.error(USAGE)
        return 64
    }
  }
  catch (error) {
    // Never a verdict: a tool that could not run has proven nothing.
    console.error(`agt could not run: ${error instanceof Error ? error.message : String(error)}`)
    return 70
  }
}
