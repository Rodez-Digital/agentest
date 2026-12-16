import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { exportBundle, importBundle } from './bundle.ts'
import { accept, check } from './check.ts'
import { clockReport, formatClockReport } from './clock.ts'
import { loadConfig } from './config.ts'
import { writeGithubSummary } from './github.ts'
import { runHook } from './hooks.ts'
import { ImpactOutputExists, sharedImpactMap, writeImpactReport } from './impact-report.ts'
import { init } from './init.ts'
import { Ledger, openRepository } from './ledger.ts'
import { runMcpServer } from './mcp.ts'
import { installBrowsers } from './playwright.ts'
import { prepareShare, publishProofs, pullProofs, sharedChecks } from './team.ts'
import { describeSuspect, exitCode, formatVerdict } from './verdict.ts'

const USAGE = `agt: what does this tree still owe?

  agt check [--json] [--all] [--dry] [--project <name>] [--share [--share-impact] [--share-proofs]] [--github-summary]
      Runs the tests whose evidence no longer holds for these bytes, and reuses the proof of the rest.
      --dry reports what is owed and why, and runs nothing. --all ignores evidence.
      --share runs the configured suites fresh and publishes their result for a clean commit.
      --share-impact attaches the impact plan and recorded graph to a managed Team report (requires --share).
      --share-proofs also publishes the passing proofs to Team as a bundle signed by the workflow
      (GitHub OIDC), when the shared check is proven (requires --share).
      --github-summary appends the suite results to the GitHub Actions job summary.
  agt shared [--commit <sha>]
      Reads recorded Team checks for this commit. Does not verify the local tree.
  agt impact --output <file.html> [--project <name>]
      Writes an interactive local map of the planned reruns and nearby recorded dependencies.
  agt accept --reason "<why>"
      Records that the reported weakenings were intended.
  agt init [--directory <dir>] [--claude-code] [--codex] [--mcp]
      Connects agents to agt. --directory is where the Vitest config lives, if not the repository root.
  agt evidence export --output <file> [--producer <name>]
      Packs this ledger's passing proofs, with the sources they were earned on, into a bundle.
  agt evidence import <file>
      Adds a bundle's proofs. They are claims: agt check re-runs a sample of the ones it reuses, and
      one refuted proof revokes the whole bundle.
  agt evidence pull
      Imports the newest proof bundle CI published to Team (AGT_TEAM_URL, AGT_TEAM_READ_TOKEN). Its
      proofs are attributed to the workflow Team verified and audited like any imported bundle.
  agt clock [--json]
      Lists where repository code reads the wall clock. Those tests are re-proven every day; pinning
      the clock at these sources (vi.setSystemTime, an injected now()) makes them deterministic.
  agt gc
      Removes stored content no evidence refers to.
  agt install-browsers [chromium ...]
      Installs browsers for the bundled Playwright version (default: Chromium).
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
      json: { type: 'boolean', default: false },
      all: { type: 'boolean', default: false },
      dry: { type: 'boolean', default: false },
      share: { type: 'boolean', default: false },
      'share-impact': { type: 'boolean', default: false },
      'share-proofs': { type: 'boolean', default: false },
      'github-summary': { type: 'boolean', default: false },
      commit: { type: 'string' },
      output: { type: 'string' },
      project: { type: 'string', multiple: true },
      reason: { type: 'string' },
      producer: { type: 'string' },
      directory: { type: 'string' },
      'claude-code': { type: 'boolean', default: false },
      codex: { type: 'boolean', default: false },
      mcp: { type: 'boolean', default: false },
    },
    strict: false,
  })
  const cwd = process.cwd()

  try {
    switch (command) {
      case 'check': {
        if ((flags['share-impact'] || flags['share-proofs']) && !flags.share) {
          console.error('agt check --share-impact and --share-proofs require --share')
          return 64
        }
        if (flags.share && (flags.dry || flags.project)) {
          console.error(
            'agt check --share cannot be combined with --dry or --project; it runs the configured suites',
          )
          return 64
        }
        const summary = flags['github-summary'] && process.env.GITHUB_STEP_SUMMARY
        if (flags['github-summary'] && (!summary || flags.dry)) {
          console.error(
            'agt check --github-summary requires GITHUB_STEP_SUMMARY and cannot be combined with --dry',
          )
          return 64
        }
        const config = loadConfig(cwd)
        const publish = flags.share ? prepareShare(config) : undefined
        const plan = flags['share-impact'] ? await check({ ...config, dry: true }) : undefined
        const { verdict, owed, observed } = await check({
          ...config,
          all: flags.all === true || flags.share === true,
          dry: flags.dry === true,
          includeObservations: Boolean(plan),
          project: (flags.project as string[] | undefined) ?? config.project,
        })
        if (flags.json) {
          console.log(JSON.stringify(flags.dry ? { ...verdict, owed } : verdict))
        } else {
          console.log(formatVerdict(verdict))
          if (flags.dry) {
            for (const { reasons } of owed) {
              for (const reason of reasons) {
                if (reason.kind === 'dependency-path') {
                  console.log(`  impact: ${describeSuspect(reason)}`)
                }
              }
            }
          }
        }
        const code = exitCode(verdict.verdict)
        let outputFailed = false
        if (summary) {
          try {
            writeGithubSummary(verdict, summary, process.env.GITHUB_SHA)
          } catch (error) {
            console.error(`agt could not write the GitHub summary: ${(error as Error).message}`)
            outputFailed = true
          }
        }
        if (publish) {
          try {
            await publish(verdict, plan && sharedImpactMap(plan, observed))
          } catch (error) {
            console.error(`agt could not share this check: ${(error as Error).message}`)
            outputFailed = true
          }
          // Only a proven fresh run is worth reusing elsewhere; the report above is shared either way.
          if (flags['share-proofs'] && !outputFailed && verdict.verdict === 'proven') {
            try {
              const shared = await publishProofs(cwd)
              console.error(`agt shared ${shared.records} proofs (${(shared.size / 1024 / 1024).toFixed(1)} MB, bundle ${shared.id})`)
            } catch (error) {
              console.error(`agt could not share the proofs: ${(error as Error).message}`)
              // A Team without proof bundles enabled is not a failed run; anything else is.
              outputFailed ||= (error as { status?: number }).status !== 404
            }
          }
        }
        return code || (outputFailed ? 70 : 0)
      }
      case 'impact': {
        if (typeof flags.output !== 'string' || !/\.html$/i.test(flags.output)) {
          console.error('agt impact requires --output <file.html>')
          return 64
        }
        const output = resolve(cwd, flags.output)
        const config = loadConfig(cwd)
        const result = await check({
          ...config,
          dry: true,
          includeObservations: true,
          project: (flags.project as string[] | undefined) ?? config.project,
        })
        try {
          writeImpactReport(output, result)
        } catch (error) {
          if (error instanceof ImpactOutputExists) {
            console.error(`agt impact: ${error.message}`)
            return 64
          }
          throw error
        }
        console.log(output)
        return 0
      }
      case 'shared': {
        console.log(
          JSON.stringify(
            await sharedChecks(cwd, flags.commit as string | undefined),
            null,
            flags.json ? undefined : 2,
          ),
        )
        return 0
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
        console.log(
          written.length > 0
            ? `wrote ${written.join(', ')}`
            : 'nothing to do: pass --claude-code, --codex or --mcp',
        )
        return 0
      }
      case 'evidence': {
        const [action, file] = rest
        if (action === 'export' && typeof flags.output === 'string') {
          const output = resolve(cwd, flags.output)
          const { records } = exportBundle(cwd, output, flags.producer as string | undefined)
          console.log(
            flags.json
              ? JSON.stringify({ output, records })
              : `wrote ${records} proofs to ${output}`,
          )
          return 0
        }
        if (action === 'import' && file && !file.startsWith('-')) {
          const result = importBundle(cwd, resolve(cwd, file))
          console.log(
            flags.json
              ? JSON.stringify(result)
              : `imported ${result.records} proofs (bundle ${result.bundle.slice(0, 12)}, ${result.status})`,
          )
          return 0
        }
        if (action === 'pull') {
          const result = await pullProofs(cwd)
          console.log(
            flags.json
              ? JSON.stringify(result)
              : `imported ${result.records} proofs from ${result.producer} (commit ${result.commit.slice(0, 10)}, bundle ${result.bundle.slice(0, 12)}, ${result.status})`
          )
          return 0
        }
        console.error('usage: agt evidence export --output <file> | agt evidence import <file> | agt evidence pull')
        return 64
      }
      case 'clock': {
        const report = clockReport(new Ledger(openRepository(cwd).store).readAll())
        console.log(flags.json ? JSON.stringify(report) : formatClockReport(report))
        return 0
      }
      case 'gc': {
        const { removed, kept } = new Ledger(openRepository(cwd).store).collectGarbage()
        console.log(`removed ${removed}, kept ${kept}`)
        return 0
      }
      case 'install-browsers':
        return installBrowsers(loadConfig(cwd).cwd, rest)
      case 'hook':
        return await runHook(await readStdin(), cwd)
      case 'mcp':
        return await runMcpServer(cwd)
      default:
        console.error(USAGE)
        return 64
    }
  } catch (error) {
    // Never a verdict: a tool that could not run has proven nothing.
    console.error(`agt could not run: ${error instanceof Error ? error.message : String(error)}`)
    return 70
  }
}
