import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs, promisify } from 'node:util'
import {
  barrierDir,
  barrierSource,
  barrierTest,
  browserTest,
  createFixture,
  leafSource,
  leafTest,
  partSource,
  partTest,
  write,
} from './fixture.mjs'
import { prepareReplay, replayPatch } from './replay.mjs'

const exec = promisify(execFile)
const { values } = parseArgs({
  options: {
    size: { type: 'string', default: '24' },
    samples: { type: 'string', default: '1' },
    case: { type: 'string', multiple: true },
    browser: { type: 'boolean' },
    tarball: { type: 'string' },
    repo: { type: 'string' },
    base: { type: 'string', default: 'HEAD' },
    commit: { type: 'string', multiple: true },
    file: { type: 'string', multiple: true },
    direction: { type: 'string', default: 'reverse' },
    scratch: { type: 'string' },
    output: { type: 'string' },
    'keep-fixture': { type: 'boolean' },
    help: { type: 'boolean' },
  },
})

const scenarios = [
  'warm',
  'leaf',
  'shared-file',
  'weakening',
  'contended',
  'torn',
  'runner-error',
  'browser',
]
const print = (message) => process.stdout.write(`${message}\n`)
if (values.help) {
  print(`agt benchmark
  --size <n>          Generated unit files (minimum 4; default 24)
  --samples <n>       Independent fixtures to measure (default 1)
  --case <name>       Repeat to select scenarios: ${scenarios.join(', ')}
  --browser           Include a real Chromium suite in every check
  --tarball <file>    Install only this standalone agt package in each fixture
  --output <file>     Write JSON without overwriting an existing file
  --keep-fixture      Keep the temporary repositories and their runner reports

Historical replay (uses the cloned project's lockfile and AGT config):
  --repo <directory>  Clone a local, committed Git repository
  --base <revision>   Commit to check out (default: HEAD)
  --commit <revision> Repeat to replay Git commits
  --file <path>       Repeat to limit the replay to selected Git paths
  --direction <mode>  reverse (default) or forward
  --scratch <dir>     Parent directory for replay clones, useful for sibling tarballs`)
  process.exit(0)
}

function integer(value, minimum, name) {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}`)
  }
  return parsed
}

const size = integer(values.size, 4, '--size')
const samples = integer(values.samples, 1, '--samples')
const replay = values.repo && {
  source: resolve(values.repo),
  base: values.base,
  commits: values.commit ?? [],
  files: values.file ?? [],
  direction: values.direction,
  scratch: values.scratch && resolve(values.scratch),
}
if (
  replay &&
  (!replay.commits.length ||
    !['reverse', 'forward'].includes(replay.direction) ||
    values.case ||
    values.tarball ||
    values.browser)
) {
  throw new Error(
    'Replay requires --commit and reverse or forward direction; it uses the cloned AGT config and lockfile',
  )
}
if (
  !replay &&
  (values.commit ||
    values.file ||
    values.scratch ||
    values.base !== 'HEAD' ||
    values.direction !== 'reverse')
) {
  throw new Error('Replay options require --repo')
}
const browser = values.browser === true
const chosen = new Set(values.case ?? scenarios.filter((name) => browser || name !== 'browser'))
for (const name of chosen) {
  if (!scenarios.includes(name) || (name === 'browser' && !browser)) {
    throw new Error(`Unknown or disabled benchmark case: ${name}`)
  }
}
const agtPackage = values.tarball && resolve(values.tarball)
if (agtPackage && !existsSync(agtPackage)) {
  throw new Error(`Tarball does not exist: ${agtPackage}`)
}
const tarballSha256 =
  agtPackage && createHash('sha256').update(readFileSync(agtPackage)).digest('hex')

const localTemp = join(tmpdir(), 'opencode')
const base = mkdtempSync(join(existsSync(localTemp) ? localTemp : tmpdir(), 'agt-bench-'))
const output = values.output ? resolve(values.output) : `${base}.json`
writeFileSync(output, '', { flag: 'wx' })
const rows = []
const replayClones = []

const env = { ...process.env, FORCE_COLOR: '0' }
delete env.AGT_BENCH_BARRIER

async function node(root, args, extraEnv) {
  const start = performance.now()
  try {
    const result = await exec(process.execPath, args, {
      cwd: root,
      env: { ...env, ...extraEnv },
      timeout: 300_000,
      maxBuffer: 16 * 1024 * 1024,
    })
    return { exit: 0, stdout: result.stdout, wallMs: performance.now() - start }
  } catch (error) {
    if (typeof error.code !== 'number' || error.killed) {
      throw error
    }
    return {
      exit: error.code,
      stdout: error.stdout,
      stderr: error.stderr,
      wallMs: performance.now() - start,
    }
  }
}

function jsonReport(path, run, runner) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error(
      `${runner} produced no usable report (exit ${run.exit}): ${(run.stderr ?? run.stdout ?? '').slice(-1200)}`,
    )
  }
}

function* browserSpecs(suites) {
  for (const suite of suites) {
    yield* suite.specs ?? []
    yield* browserSpecs(suite.suites ?? [])
  }
}

function fixturePath(root, path) {
  return relative(root, path).replaceAll('\\', '/')
}

function makeRunner(
  root,
  { cwd = root, suites = browser ? ['vitest', 'playwright'] : ['vitest'], projects = [] } = {},
) {
  const bin = join(cwd, 'node_modules/@rodez-digital/agt/bin/agt.mjs')
  const require = createRequire(realpathSync(bin))
  const fullVitest = async () => {
    const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs')
    const vitestReport = join(root, barrierDir, 'vitest.json')
    rmSync(vitestReport, { force: true })
    const unitRun = await node(cwd, [
      vitest,
      'run',
      ...projects.flatMap((name) => ['--project', name]),
      '--reporter=json',
      `--outputFile=${vitestReport}`,
    ])
    const unit = jsonReport(vitestReport, unitRun, 'Vitest')
    const failed = unit.testResults
      .filter((item) => item.status === 'failed')
      .map((item) => fixturePath(root, item.name))
    verifyReference('Vitest', unitRun, failed)
    return { failed, wallMs: unitRun.wallMs, files: unit.testResults.length }
  }
  const fullPlaywright = async () => {
    const playwrightReport = join(root, barrierDir, 'playwright.json')
    rmSync(playwrightReport, { force: true })
    const browserRun = await node(
      cwd,
      [
        require.resolve('@playwright/test/cli'),
        'test',
        '--reporter=json',
        '--output',
        join(root, barrierDir, 'browser-artifacts'),
      ],
      { PLAYWRIGHT_JSON_OUTPUT_FILE: playwrightReport },
    )
    const report = jsonReport(playwrightReport, browserRun, 'Playwright')
    const specs = [...browserSpecs(report.suites)]
    const paths = specs.map((spec) => fixturePath(root, resolve(report.config.rootDir, spec.file)))
    const browserFailures = paths.filter((_, index) =>
      specs[index].tests.some((test) => test.status === 'unexpected'),
    )
    verifyReference('Playwright', browserRun, browserFailures, report.errors)
    return {
      failed: [...new Set(browserFailures)],
      wallMs: browserRun.wallMs,
      files: new Set(
        specs.flatMap((spec, index) =>
          spec.tests.map((test) => JSON.stringify([paths[index], test.projectName])),
        ),
      ).size,
    }
  }
  const referenceRunners = { vitest: fullVitest, playwright: fullPlaywright }
  const full = async () => {
    const reference = { failed: [], wallMs: 0, files: 0 }
    for (const suite of suites) {
      const result = await referenceRunners[suite]()
      reference.failed.push(...result.failed)
      reference.wallMs += result.wallMs
      reference.files += result.files
    }
    return reference
  }
  const agt = async (args = [], extraEnv) => {
    const result = await node(cwd, [bin, 'check', '--json', ...args], extraEnv)
    try {
      const {
        verdict,
        state,
        tests,
        owed,
        failures,
        omittedFailures,
        unproven,
        weakened,
        waitedMs,
        artifacts,
        suites,
      } = JSON.parse(result.stdout)
      return {
        exit: result.exit,
        wallMs: result.wallMs,
        verdict,
        state,
        tests,
        owed,
        failures,
        omittedFailures,
        unproven,
        weakened,
        waitedMs,
        artifacts,
        suites,
      }
    } catch {
      throw new Error(
        `agt check produced no usable verdict (exit ${result.exit}): ${(result.stderr ?? result.stdout ?? '').slice(-1200)}`,
      )
    }
  }
  return { agt, full }
}

function verifyReference(engine, run, failures, errors = []) {
  if (errors.length || run.exit !== (failures.length ? 1 : 0)) {
    throw new Error(
      `${engine} reference run could not complete: exit=${run.exit}, ${errors[0]?.message ?? run.stderr ?? ''}`,
    )
  }
}

function record(sample, name, data, issues) {
  const row = { sample, case: name, ...data, issues }
  rows.push(row)
  if (data.skipped) {
    print(`${sample} ${name}: SKIPPED: ${data.skipped}`)
    return
  }
  const ref = data.reference ? ` full=${Math.round(data.reference.wallMs)}ms` : ''
  print(
    `${sample} ${name}: ${Math.round(data.wallMs)}ms${ref}${issues.length ? ` FAILED: ${issues.join('; ')}` : ' OK'}`,
  )
}

function verdictIssues(result, expected, ran) {
  const code = { proven: 0, failing: 1, unproven: 2, weakened: 3 }[expected]
  const issues = []
  if (result.verdict !== expected || result.exit !== code) {
    issues.push(`expected ${expected}/${code}, got ${result.verdict}/${result.exit}`)
  }
  if (ran !== undefined && result.tests.ran !== ran) {
    issues.push(`expected ${ran} files run, got ${result.tests.ran}`)
  }
  return issues
}

function trackedDiff(root) {
  return execFileSync('git', ['diff', '--binary', 'HEAD'], { cwd: root, encoding: 'utf8' })
}

async function compare(root, runner, sample, name, { expected, expectedFailures, commit } = {}) {
  const before = trackedDiff(root)
  const plan = await runner.agt(['--dry'])
  const result = await runner.agt()
  const reference = await runner.full()
  const actual = new Set(reference.failed)
  const selected = new Set(plan.owed.map((item) => item.test))
  const reported = new Set(result.failures.map((item) => item.testFile))
  const notSelected = [...actual].filter((file) => !selected.has(file))
  const failureListComplete = result.omittedFailures === 0
  const notReported = failureListComplete ? [...actual].filter((file) => !reported.has(file)) : null
  const extraFailures = [...reported].filter((file) => !actual.has(file))
  const expectedRuns =
    name === 'warm' ? Number(browser) : name === 'cold' ? reference.files : undefined
  const expectedVerdict =
    expected ?? (actual.size ? 'failing' : result.weakened.length ? 'weakened' : 'proven')
  const issues = verdictIssues(result, expectedVerdict, expectedRuns)
  if (before !== trackedDiff(root)) {
    issues.push('tracked files changed between AGT and its reference run')
  }
  if (
    expected &&
    (actual.size !== (expectedFailures?.length ?? 0) ||
      expectedFailures?.some((file) => !actual.has(file)))
  ) {
    issues.push(
      `the injected change was not reproduced as expected by the full runners: ${[...actual].join(', ') || 'no failures'}`,
    )
  }
  if (
    notSelected.length ||
    notReported?.length ||
    extraFailures.length ||
    (expected && result.failures.length + result.omittedFailures !== actual.size)
  ) {
    issues.push('AGT and the full runners disagree on the failing files')
  }
  if (result.tests.total !== reference.files) {
    issues.push(`inventory differs: AGT ${result.tests.total}, full ${reference.files}`)
  }
  if (
    name === 'weakening' &&
    !result.weakened.some((item) => item.kind === 'assertions-dropped' && item.file === leafTest)
  ) {
    issues.push('the removed assertion was not identified')
  }
  record(
    sample,
    name,
    {
      wallMs: result.wallMs,
      reference,
      result,
      commit,
      planMs: plan.wallMs,
      selected: [...selected],
      notSelected,
      notReported,
      failureListComplete,
      extraFailures,
      falseGreen: result.verdict === 'proven' && (actual.size > 0 || expectedVerdict !== 'proven'),
    },
    issues,
  )
}

async function mutated(root, runner, sample, { name, file, content, expected, failures }) {
  const original = readFileSync(join(root, file))
  write(root, file, content)
  try {
    await compare(root, runner, sample, name, { expected, expectedFailures: failures })
  } finally {
    write(root, file, original)
  }
  const recovery = await runner.agt()
  record(
    sample,
    `${name}/recovery`,
    { wallMs: recovery.wallMs, result: recovery },
    verdictIssues(recovery, 'proven'),
  )
}

async function waitForFile(path) {
  const deadline = performance.now() + 10_000
  while (!existsSync(path)) {
    if (performance.now() > deadline) {
      throw new Error(`Test process did not reach the barrier: ${path}`)
    }
    await sleep(20)
  }
}

async function withBarrier(root, runner, between) {
  const ready = join(root, barrierDir, 'ready')
  const release = join(root, barrierDir, 'release')
  rmSync(ready, { force: true })
  rmSync(release, { force: true })
  const barrier = { AGT_BENCH_BARRIER: '1' }
  const first = runner.agt([], barrier)
  // Keep subprocess rejections handled even while awaiting its signal.
  void first.catch(() => {})
  try {
    await waitForFile(ready)
    return await between(first, barrier, () => writeFileSync(release, ''))
  } finally {
    writeFileSync(release, '')
    await first.catch(() => {})
  }
}

async function runSample(sample) {
  const root = mkdtempSync(join(base, 'fixture-'))
  createFixture(root, { size, browser, agtPackage })
  const runner = makeRunner(root)
  await compare(root, runner, sample, 'cold', { expected: 'proven' })
  if (rows.at(-1).issues.length) {
    throw new Error(`Sample ${sample} could not establish a passing baseline`)
  }
  if (chosen.has('warm')) {
    await compare(root, runner, sample, 'warm', { expected: 'proven' })
  }
  const mutations = [
    {
      name: 'leaf',
      file: leafSource,
      content: partSource(0),
      expected: 'failing',
      failures: [leafTest],
    },
    {
      name: 'shared-file',
      file: 'shared.json',
      content: '{"limit":11}\n',
      expected: 'failing',
      failures: Array.from(
        { length: Math.floor((size + 2) / 4) },
        (_, index) => `unit/part-${4 * index + 1}.test.mjs`,
      ),
    },
    { name: 'weakening', file: leafTest, content: partTest(0, false), expected: 'weakened' },
    {
      name: 'browser',
      file: 'browser/index.html',
      content: '<h1>Wrong heading</h1>',
      expected: 'failing',
      failures: [browserTest],
    },
  ]
  for (const mutation of mutations) {
    if (chosen.has(mutation.name)) {
      await mutated(root, runner, sample, mutation)
    }
  }

  if (chosen.has('contended')) {
    const start = performance.now()
    const [first, second] = await withBarrier(root, runner, async (first, barrier, release) => {
      const second = runner.agt([], barrier)
      void second.catch(() => {})
      await sleep(250)
      release()
      return Promise.all([first, second])
    })
    const browserRuns = browser ? 1 : 0
    const issues = [
      ...verdictIssues(first, 'proven', 1 + browserRuns),
      ...verdictIssues(second, 'proven', browserRuns),
    ]
    record(sample, 'contended', { wallMs: performance.now() - start, first, second }, issues)
  }

  if (chosen.has('torn')) {
    // A changed but equivalent function is owed even if the barrier environment is still current.
    write(root, barrierSource, partSource('7 + 0'))
    let result
    try {
      result = await withBarrier(root, runner, (first, _barrier, release) => {
        write(root, barrierSource, partSource(8))
        release()
        return first
      })
    } finally {
      write(root, barrierSource, partSource(7))
    }
    const issues = verdictIssues(result, 'unproven')
    if (
      !result.unproven.some(
        (item) => item.test === barrierTest && item.reason.includes('changed while it ran'),
      )
    ) {
      issues.push('the in-flight edit was not attributed to the interrupted unit file')
    }
    record(
      sample,
      'torn',
      { wallMs: result.wallMs, result, falseGreen: result.verdict === 'proven' },
      issues,
    )
    const recovery = await runner.agt()
    record(
      sample,
      'torn/recovery',
      { wallMs: recovery.wallMs, result: recovery },
      verdictIssues(recovery, 'proven'),
    )
  }

  if (chosen.has('runner-error')) {
    const fault = join(root, barrierDir, 'runner-error')
    writeFileSync(fault, '')
    try {
      const first = await runner.agt(['--all'])
      const retry = await runner.agt()
      const issues = [
        ...verdictIssues(first, 'unproven'),
        ...verdictIssues(retry, 'unproven', first.tests.total),
      ]
      if (
        !retry.unproven.some(
          (item) => item.reason === 'unhandled error: injected benchmark runner error',
        )
      ) {
        issues.push('the second check did not report the active runner error')
      }
      record(
        sample,
        'runner-error',
        {
          wallMs: first.wallMs + retry.wallMs,
          first,
          retry,
          falseGreen: [first, retry].some((result) => result.verdict === 'proven'),
        },
        issues,
      )
    } finally {
      rmSync(fault, { force: true })
    }
    const recovery = await runner.agt()
    record(
      sample,
      'runner-error/recovery',
      { wallMs: recovery.wallMs, result: recovery },
      verdictIssues(recovery, 'proven'),
    )
  }
}

function latency(times) {
  if (!times.length) {
    return undefined
  }
  const sorted = times.toSorted((a, b) => a - b)
  const percentile = (p) => sorted[Math.ceil(sorted.length * p) - 1]
  return { samples: sorted.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95) }
}

async function runReplaySample(sample) {
  const root = mkdtempSync(join(replay.scratch ?? base, 'agt-replay-'))
  replayClones.push(root)
  const config = prepareReplay(replay.source, root, replay.base)
  const runner = makeRunner(root, config)
  const seed = await runner.agt(['--all'])
  const baseline = verdictIssues(seed, 'proven', seed.tests.total)
  record(
    sample,
    'replay-baseline',
    {
      wallMs: seed.wallMs,
      result: seed,
      commit: config.baseCommit,
    },
    baseline,
  )
  if (baseline.length) {
    throw new Error(
      `Replay base ${config.baseCommit} did not pass; see the report for the baseline failures`,
    )
  }

  let applied = 0
  for (const revision of replay.commits) {
    const change = replayPatch(root, revision, replay.files, replay.direction === 'reverse')
    const name = `replay/${change.id.slice(0, 12)}`
    if (change.skip) {
      record(sample, name, { commit: change.id, skipped: change.skip }, [])
      continue
    }
    applied++
    try {
      await compare(root, runner, sample, name, { commit: change.id })
    } finally {
      change.restore()
    }
    const recovery = await runner.agt()
    const issues = verdictIssues(recovery, 'proven')
    record(
      sample,
      `${name}/recovery`,
      { wallMs: recovery.wallMs, result: recovery, commit: change.id },
      issues,
    )
    if (issues.length) {
      throw new Error(`Replay ${change.id} did not return to a passing baseline`)
    }
  }
  if (!applied) {
    throw new Error('No historical patches applied on the selected base')
  }
}

async function runSamples() {
  for (let sample = 1; sample <= samples; sample++) {
    if (replay) {
      await runReplaySample(sample)
    } else {
      await runSample(sample)
    }
  }
}

function finish(error) {
  const runError = error?.message
  if (runError) {
    console.error(runError)
  }
  const summary = Object.fromEntries(
    [...new Set(rows.map((row) => row.case))].map((name) => {
      const matching = rows.filter((row) => row.case === name)
      return [
        name,
        {
          agt: latency(matching.flatMap((row) => (row.wallMs === undefined ? [] : [row.wallMs]))),
          full: latency(matching.flatMap((row) => (row.reference ? [row.reference.wallMs] : []))),
          failedSamples: matching.filter((row) => row.issues.length).length,
          falseGreens: matching.filter((row) => row.falseGreen).length,
          skippedSamples: matching.filter((row) => row.skipped).length,
        },
      ]
    }),
  )
  const outcome = runError
    ? 'could-not-complete'
    : rows.some((row) => row.issues.length)
      ? 'failed'
      : 'passed'
  writeFileSync(
    output,
    `${JSON.stringify(
      {
        schema: 1,
        outcome,
        error: runError,
        options: replay
          ? { ...replay, samples }
          : { size, samples, browser, cases: [...chosen], agtPackage, tarballSha256 },
        runtime: { node: process.version, platform: process.platform, arch: process.arch },
        summary,
        rows,
      },
      null,
      2,
    )}\n`,
  )
  if (values['keep-fixture']) {
    print(`Fixtures: ${base}`)
    for (const path of replayClones) {
      print(`Replay clone: ${path}`)
    }
  } else {
    for (const path of replayClones) {
      rmSync(path, { recursive: true, force: true })
    }
    rmSync(base, { recursive: true, force: true })
  }
  print(`Report: ${output}`)
  process.exitCode = outcome === 'passed' ? 0 : outcome === 'failed' ? 1 : 2
}

void runSamples()
  .then(() => finish(), finish)
  .catch((error) => {
    console.error(error.message)
    process.exitCode = 2
  })
