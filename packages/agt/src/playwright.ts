import type { CheckOptions, CheckResult, OwedTest } from './check.ts'
import type { Failure, Verdict } from './types.ts'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { captureState, openRepository } from './ledger.ts'
import { buildVerdict, failureGroup } from './verdict.ts'

interface BrowserError {
  message?: string
  location?: { file: string; line: number }
}

interface BrowserResult {
  status: string
  projectName: string
  results: { status: string; errors?: BrowserError[] }[]
}

interface BrowserSuite {
  specs?: { file: string; title: string; tests: BrowserResult[] }[]
  suites?: BrowserSuite[]
}

interface BrowserReport {
  config: { rootDir: string; workers: number }
  suites: BrowserSuite[]
  errors: BrowserError[]
}

const require = createRequire(import.meta.url)
const cli = () => require.resolve('@playwright/test/cli')

/** Printed on the `pw:webserver` debug channel when a configured server already answered and was reused. */
const REUSED_SERVER = /WebServer is already available/
const STDERR_LIMIT = 64 * 1024

interface PlaywrightExit {
  exit: number
  stderr: string
  reusedServer: boolean
}

function killTree(pid: number | undefined): void {
  if (pid === undefined) {
    return
  }
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
    } else {
      process.kill(-pid, 'SIGKILL')
    }
  } catch {
    // Already gone.
  }
}

/**
 * The report goes to a file, so stdout is discarded and a verbose suite cannot overflow a buffer. Every way
 * out takes the process tree down: a browser or web server left behind keeps its port, and the next run
 * would test whatever it still serves.
 */
function runPlaywright(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<PlaywrightExit> {
  return new Promise((resolveExit, reject) => {
    const posix = process.platform !== 'win32'
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
      // Its own process group on POSIX, so one signal reaches the server and browsers it started.
      detached: posix,
      windowsHide: true,
    })
    let stderr = ''
    let reusedServer = false
    child.stderr!.setEncoding('utf8')
    child.stderr!.on('data', (chunk: string) => {
      reusedServer ||= REUSED_SERVER.test(stderr.slice(-200) + chunk)
      stderr = (stderr + chunk).slice(-STDERR_LIMIT)
    })
    // Interrupting agt takes the tree down, then lets the signal do what it would have done.
    const listeners = new Map<NodeJS.Signals, () => void>()
    const detach = () => {
      for (const [signal, listener] of listeners) {
        process.off(signal, listener)
      }
    }
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      const listener = () => {
        detach()
        killTree(child.pid)
        process.kill(process.pid, signal)
      }
      listeners.set(signal, listener)
      process.once(signal, listener)
    }
    child.once('error', (error) => {
      detach()
      killTree(child.pid)
      reject(error)
    })
    child.once('close', (code, signal) => {
      detach()
      if (posix) {
        killTree(child.pid) // anything the runner left in its group
      }
      if (code === null) {
        reject(new Error(`Playwright was terminated by ${signal}: ${stderr.slice(-1000)}`))
        return
      }
      resolveExit({ exit: code, stderr: stderr.trim(), reusedServer })
    })
  })
}

export function installBrowsers(cwd: string, browsers: string[]): number {
  const result = spawnSync(
    process.execPath,
    [cli(), 'install', ...(browsers.length ? browsers : ['chromium'])],
    {
      cwd,
      stdio: 'inherit',
    },
  )
  if (result.error) {
    throw result.error
  }
  return result.status ?? 70
}

function* specs(suites: BrowserSuite[]): Generator<NonNullable<BrowserSuite['specs']>[number]> {
  for (const suite of suites) {
    yield* suite.specs ?? []
    yield* specs(suite.suites ?? [])
  }
}

function repoPath(root: string, absolute: string): string | undefined {
  const path = relative(root, absolute).replaceAll('\\', '/')
  if (path !== '..' && !path.startsWith('../') && !isAbsolute(path)) {
    return path
  }
}

/** E2E reaches code through a browser/server boundary, so an earlier pass is not used as evidence. */
export async function checkPlaywright(options: CheckOptions): Promise<CheckResult> {
  const started = performance.now()
  const { root, store } = openRepository(options.cwd)
  const state = captureState(root)
  const parent = join(store, 'playwright')
  mkdirSync(parent, { recursive: true })
  const run = mkdtempSync(join(parent, 'run-'))
  const json = join(run, 'report.json')
  let retain = false
  try {
    const { exit, stderr, reusedServer } = await runPlaywright(
      [
        cli(),
        'test',
        '--reporter=json',
        '--output',
        join(run, 'artifacts'),
        ...(options.dry ? ['--list'] : []),
      ],
      options.cwd,
      {
        ...process.env,
        FORCE_COLOR: '0',
        PLAYWRIGHT_JSON_OUTPUT_FILE: json,
        DEBUG: [process.env.DEBUG, 'pw:webserver'].filter(Boolean).join(','),
      },
    )

    let report: BrowserReport
    try {
      report = JSON.parse(readFileSync(json, 'utf8'))
    } catch {
      throw new Error(`Playwright did not produce a report (exit ${exit}): ${stderr.slice(-1000)}`)
    }

    const inventory = new Map<string, OwedTest>()
    const ran = new Set<string>()
    const failures: Failure[] = []
    const unproven = new Map<string, Verdict['unproven'][number]>()
    for (const spec of specs(report.suites)) {
      const absolute = resolve(report.config.rootDir, spec.file)
      const testFile = repoPath(root, absolute) ?? absolute
      for (const test of spec.tests) {
        const id = JSON.stringify([test.projectName, testFile])
        inventory.set(id, {
          test: testFile,
          project: test.projectName,
          suite: 'playwright',
          reasons: [{ kind: 'unobserved-suite', suite: 'playwright' }],
        })
        if (options.dry) {
          continue
        }
        const last = test.results.at(-1)
        if (last && last.status !== 'skipped') {
          ran.add(id)
        }
        if (test.status === 'unexpected') {
          const error = last?.errors?.[0]
          const message = error?.message ?? last?.status ?? 'Playwright test failed'
          if (/Executable doesn't exist|Host system is missing dependencies/.test(message)) {
            unproven.set(id, {
              test: testFile,
              reason: 'browser unavailable; run agt install-browsers',
            })
            continue
          }
          const location = error?.location
          failures.push({
            test: spec.title,
            testFile,
            file: location
              ? (repoPath(root, resolve(options.cwd, location.file)) ?? testFile)
              : testFile,
            line: location?.line,
            message,
            group: failureGroup(message),
            suspects: [],
          })
        }
        // `expected` includes a `test.fail()` that failed as declared; `flaky` passed on a retry, as Vitest
        // retries count; `skipped` covers skip and fixme. Anything else is a status this code does not know.
        else if (!['expected', 'flaky', 'skipped'].includes(test.status)) {
          unproven.set(id, {
            test: testFile,
            reason: `Playwright test ${test.status}: ${spec.title}`,
          })
        }
      }
    }

    const issues = [...unproven.values()]
    for (const error of report.errors) {
      issues.push({ test: '(playwright)', reason: error.message?.split('\n')[0] ?? 'runner error' })
    }
    const owed = [...inventory.values()]
    if (options.dry) {
      issues.push(...owed.map(({ test }) => ({ test, reason: 'Playwright requires a fresh run' })))
    }
    if (reusedServer) {
      issues.push({
        test: '(playwright)',
        reason:
          'Playwright reused a web server agt did not start, so the pages it tested may come from other code; stop that server or set webServer.reuseExistingServer to false',
      })
    }
    if (exit !== 0 && !failures.length && !issues.length) {
      issues.push({ test: '(playwright)', reason: `runner exited with code ${exit}` })
    }
    if (!options.dry && captureState(root) !== state) {
      issues.push({ test: '(playwright)', reason: 'working tree changed while Playwright ran' })
    }

    const verdict = buildVerdict({
      state,
      total: inventory.size,
      ran: ran.size,
      reused: 0,
      failures,
      weakened: [],
      unproven: issues,
      workers: report.config.workers,
      waitedMs: 0,
      durationMs: performance.now() - started,
    })
    retain = !options.dry && verdict.verdict !== 'proven'
    if (retain) {
      verdict.artifacts = [run]
    }
    return { verdict, owed }
  } finally {
    if (!retain) {
      rmSync(run, { recursive: true, force: true })
    }
  }
}
