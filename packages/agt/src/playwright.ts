import type { CheckOptions, CheckResult, OwedTest } from './check.ts'
import type { Failure, Verdict } from './types.ts'
import { execFile, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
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

const exec = promisify(execFile)
const require = createRequire(import.meta.url)
const cli = () => require.resolve('@playwright/test/cli')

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
    let exit = 0
    let stderr = ''
    try {
      await exec(
        process.execPath,
        [
          cli(),
          'test',
          '--reporter=json',
          '--output',
          join(run, 'artifacts'),
          ...(options.dry ? ['--list'] : []),
        ],
        {
          cwd: options.cwd,
          env: { ...process.env, FORCE_COLOR: '0', PLAYWRIGHT_JSON_OUTPUT_FILE: json },
          maxBuffer: 8 * 1024 * 1024,
        },
      )
    } catch (error) {
      const childError = error as Error & { code?: number | string; stderr?: string }
      if (typeof childError.code !== 'number') {
        throw error
      }
      exit = childError.code
      stderr = childError.stderr?.trim() ?? ''
    }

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
        } else if (test.status !== 'expected' || last?.status !== 'passed') {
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
