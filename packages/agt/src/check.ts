import type { TestModule, TestModuleObservation, TestSpecification, Vitest } from 'vitest/node'
import type { TreeView } from './assess.ts'
import type { MemoryBudget } from './coordination.ts'
import type { Evidence, Failure, Reason, Verdict, Weakening } from './types.ts'
import { appendFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { Writable } from 'node:stream'
import { createVitest } from 'vitest/node'
import { Assessor } from './assess.ts'
import { withWorktreeLock, workerBudget } from './coordination.ts'
import { captureState, environmentId, Ledger, openRepository, sha1, WorkingTree } from './ledger.ts'
import { buildVerdict, compareStrength, failureGroup, nextBaseline, nextSnapshots } from './verdict.ts'

export interface CheckOptions extends MemoryBudget {
  cwd: string
  project?: string[]
  /** Runs every test, whatever the evidence says. */
  all?: boolean
  /** Reports what is owed and why, and runs nothing. */
  dry?: boolean
}

export interface OwedTest {
  test: string
  project: string
  reasons: Reason[]
}

export interface CheckResult {
  verdict: Verdict
  owed: OwedTest[]
}

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/
/** Precise coverage slows a run by ~1.6× (ADR 0015), which must not turn into timeouts. */
const OBSERVATION_TIMEOUT_FACTOR = 2
const MAX_DIFF = 1200

const discard = () => new Writable({ write: (_chunk, _encoding, done) => done() })

function toRelative(root: string, path: string): string | null {
  const rel = relative(root, path).replaceAll('\\', '/')
  return rel.startsWith('..') || /^[a-z]:/i.test(rel) ? null : rel
}

const key = (project: string, test: string) => Ledger.evidenceId(project, test)

function modifiedSince(root: string, paths: Iterable<string>, since: number): string | null {
  for (const path of paths) {
    try {
      if (statSync(join(root, path)).mtimeMs >= since) {
        return path
      }
    }
    catch {
      // Deleted while running is caught by the hash comparison on the next check.
    }
  }
  return null
}

interface Recorded {
  evidence: Evidence
  changedDuringRun: string | null
}

function buildEvidence(input: {
  root: string
  ledger: Ledger
  tree: TreeView
  project: string
  /** Set by the project's own config, so it says nothing about the machine. */
  projectEnv: ReadonlySet<string>
  test: string
  observation: TestModuleObservation
  module: TestModule
  environment: string
  state: string
  startedAt: number
  previous: Evidence | undefined
}): Recorded {
  const { root, ledger, tree, observation } = input
  const written = new Set(observation.writes.map(path => toRelative(root, path)))
  const inputs = (paths: string[]) =>
    paths.map(path => toRelative(root, path)).filter(path => path !== null && !written.has(path)) as string[]

  const reads: Evidence['reads'] = {}
  for (const path of inputs(observation.reads)) {
    reads[path] = tree.hash(path)
  }
  const lists: Evidence['lists'] = {}
  for (const path of inputs(observation.lists)) {
    lists[path] = tree.listing(path)
  }
  const modules: Evidence['modules'] = {}
  for (const [path, executed] of Object.entries(observation.functions)) {
    const rel = toRelative(root, path)
    const hash = rel === null ? null : tree.hash(rel)
    if (rel === null || hash === null) {
      continue
    }
    modules[rel] = { hash, executed }
    const text = SOURCE.test(rel) ? tree.text(rel) : null
    if (text !== null) {
      ledger.storeBlob(hash, text)
    }
  }
  const env = Object.fromEntries(
    Object.entries(observation.env).filter(([name]) => !input.projectEnv.has(name)),
  )

  const skipped: string[] = []
  for (const test of input.module.children.allTests()) {
    if (test.result().state === 'skipped') {
      skipped.push(test.fullName)
    }
  }
  const processes = [...observation.processes]
  if (!observation.isolated) {
    processes.push('(modules shared with other test files, isolate: false)')
  }

  return {
    evidence: {
      schema: 1,
      id: key(input.project, input.test),
      test: input.test,
      project: input.project,
      outcome: input.module.state() === 'failed' ? 'failed' : 'passed',
      at: new Date().toISOString(),
      environment: input.environment,
      state: input.state,
      processes,
      reads,
      lists,
      modules,
      env,
      assertions: observation.assertions,
      baseline: nextBaseline(input.previous?.baseline, observation.assertions),
      snapshots: nextSnapshots(input.previous?.snapshots, reads),
      skipped,
      durationMs: input.module.diagnostic().duration,
    },
    changedDuringRun: modifiedSince(root, [...Object.keys(modules), ...Object.keys(reads)], input.startedAt),
  }
}

type ReportedError = {
  message?: string
  diff?: string
  stacks?: { file: string; line: number }[]
}

function failuresOf(module: TestModule, test: string, root: string, suspects: Reason[]): Failure[] {
  const out: Failure[] = []
  const add = (name: string, error: ReportedError | undefined, line?: number) => {
    const frame = error?.stacks?.[0]
    const message = error?.message ?? 'failed without an error'
    out.push({
      test: name,
      testFile: test,
      file: (frame && toRelative(root, frame.file)) ?? test,
      line: frame?.line ?? line,
      message,
      diff: error?.diff?.slice(0, MAX_DIFF),
      group: failureGroup(message),
      suspects,
    })
  }
  for (const error of module.errors()) {
    add('(the test file failed to load)', error)
  }
  for (const testCase of module.children.allTests()) {
    const result = testCase.result()
    if (result.state === 'failed') {
      add(testCase.fullName, result.errors[0], testCase.location?.line)
    }
  }
  return out
}

interface Owed {
  specification: TestSpecification
  test: string
  reasons: Reason[]
}

function planOwed(
  evidence: Map<string, Evidence>,
  specifications: TestSpecification[],
  root: string,
  assessor: Assessor,
  all: boolean,
): Map<string, Owed> {
  const owed = new Map<string, Owed>()
  const byId = new Map<string, Omit<Owed, 'reasons'>>()
  for (const specification of specifications) {
    const test = toRelative(root, specification.moduleId)
    if (test === null) {
      continue
    }
    const id = key(specification.project.name, test)
    byId.set(id, { specification, test })
    const record = evidence.get(id)
    const reasons: Reason[] = record ? assessor.assess(record) : [{ kind: 'no-evidence' }]
    if (reasons.length > 0 || all) {
      owed.set(id, { specification, test, reasons })
    }
  }
  for (const [id, reason] of assessor.loadProbes(new Set(owed.keys()))) {
    const entry = byId.get(id)
    if (entry) {
      owed.set(id, { ...entry, reasons: [reason] })
    }
  }
  return owed
}

async function checkOnce(options: CheckOptions, waitedMs: number): Promise<CheckResult> {
  const started = performance.now()
  const { root, store } = openRepository(options.cwd)
  const ledger = new Ledger(store)
  const observations = new Map<string, TestModuleObservation>()

  // Workers inherit this process's directory. `root` alone leaves them where the command was typed,
  // and tests that resolve paths from `process.cwd()` then fail or, worse, pass against other files.
  const invokedFrom = process.cwd()
  process.chdir(options.cwd)

  let vitest: Vitest | undefined
  try {
    vitest = await createVitest(
      {
        root: options.cwd,
        watch: false,
        reporters: [{}],
        includeTaskLocation: true,
        project: options.project,
        experimental: { observe: true },
      },
      {},
      { stdout: discard(), stderr: discard() },
    )
    vitest.onTestModuleObservation((project, filepath, observation) => {
      const test = toRelative(root, filepath)
      if (test !== null) {
        observations.set(key(project.name, test), observation)
      }
    })
    let workers = 0
    for (const project of vitest.projects) {
      project.config.testTimeout *= OBSERVATION_TIMEOUT_FACTOR
      project.config.hookTimeout *= OBSERVATION_TIMEOUT_FACTOR
      project.config.maxWorkers = workerBudget(project.config.maxWorkers, options)
      workers = Math.max(workers, project.config.maxWorkers)
    }
    await vitest.standalone()

    const state = captureState(root)
    const configInputs = vitest.projects
      .flatMap(project => [...project.config.globalSetup, ...(project.vite.config.configFileDependencies ?? [])])
      .map(path => toRelative(root, path))
      .filter(path => path !== null) as string[]
    const environment = environmentId(root, configInputs, toRelative(root, options.cwd) ?? options.cwd)

    const specifications = await vitest.globTestSpecifications()
    const projects = new Map(vitest.projects.map(project => [project.name, project]))
    const stored = ledger.readAll().filter(record => projects.has(record.project))
    const evidence = new Map(stored.map(record => [record.id, record]))
    const allModules = [...new Set(stored.flatMap(record => Object.keys(record.modules)))]
    const tree = new WorkingTree(root, ledger)
    const assessor = new Assessor(tree, environment, state, allModules)
    const owed = planOwed(evidence, specifications, root, assessor, options.all === true)
    const owedList = [...owed.values()].map(({ specification, test, reasons }) => ({
      test,
      project: specification.project.name,
      reasons,
    }))

    const present = new Set(specifications.flatMap((specification) => {
      const test = toRelative(root, specification.moduleId)
      return test === null ? [] : [key(specification.project.name, test)]
    }))
    const weakened: Weakening[] = stored
      .filter(record => !present.has(record.id) && record.outcome === 'passed')
      .map(record => ({ kind: 'test-file-deleted', file: record.test }))

    const failures: Failure[] = []
    const unproven: Verdict['unproven'] = []
    let ran = 0

    if (!options.dry) {
      const startRun = Date.now()
      const run = owed.size > 0
        ? await vitest.runTestSpecifications([...owed.values()].map(entry => entry.specification))
        : { testModules: [], unhandledErrors: [] }
      ran = run.testModules.length

      const after = new WorkingTree(root, ledger)
      const afterState = captureState(root)
      const finished = new Set<string>()
      for (const module of run.testModules) {
        const test = toRelative(root, module.moduleId)
        if (test === null) {
          continue
        }
        const id = key(module.project.name, test)
        finished.add(id)
        const suspects = (owed.get(id)?.reasons ?? []).filter(reason =>
          reason.kind !== 'no-evidence' && reason.kind !== 'failed-last-run')
        failures.push(...failuresOf(module, test, root, suspects))

        const observation = observations.get(id)
        if (!observation) {
          unproven.push({ test, reason: 'not observed: a VM pool or the V8 coverage provider ran it' })
          continue
        }
        const moduleState = module.state()
        if (moduleState !== 'passed' && moduleState !== 'failed' && moduleState !== 'skipped') {
          unproven.push({ test, reason: `did not finish (${moduleState})` })
          continue
        }
        const { evidence: record, changedDuringRun } = buildEvidence({
          root,
          ledger,
          tree: after,
          project: module.project.name,
          projectEnv: new Set(Object.keys(module.project.config.env ?? {})),
          test,
          observation,
          module,
          environment,
          state: afterState,
          startedAt: startRun,
          previous: evidence.get(id),
        })
        if (changedDuringRun !== null) {
          unproven.push({ test, reason: `${changedDuringRun} changed while it ran` })
          continue
        }
        ledger.write(record)
        evidence.set(id, record)
      }
      for (const [id, { test }] of owed) {
        if (!finished.has(id)) {
          unproven.push({ test, reason: 'did not run' })
        }
      }
      for (const error of run.unhandledErrors) {
        const message = error instanceof Error ? error.message : String(error)
        unproven.push({ test: '(run)', reason: `unhandled error: ${message.split('\n')[0]}` })
      }
    }

    for (const record of evidence.values()) {
      if (present.has(record.id)) {
        weakened.push(...compareStrength(record))
      }
    }

    return {
      owed: owedList,
      verdict: buildVerdict({
        state,
        total: specifications.length,
        ran,
        failures,
        weakened,
        unproven: options.dry
          ? owedList.map(({ test, reasons }) => ({ test, reason: reasons[0]?.kind ?? 'owed' }))
          : unproven,
        workers,
        waitedMs,
        durationMs: performance.now() - started,
      }),
    }
  }
  finally {
    await vitest?.close()
    process.chdir(invokedFrom)
  }
}

/** Answers one question: what does this tree still owe? Runs that, and keeps the proof of the rest. */
export async function check(options: CheckOptions): Promise<CheckResult> {
  if (options.dry) {
    return checkOnce(options, 0)
  }
  const { root, store } = openRepository(options.cwd)
  const lock = join(store, 'locks', `${sha1(root).slice(0, 20)}.lock`)
  return withWorktreeLock(lock, waitedMs => checkOnce(options, waitedMs))
}

/**
 * Records that a weakening was intended. It lowers the baseline, so it is an act with a reason on record,
 * not a side effect of running something.
 */
export function accept(options: { cwd: string; reason: string }): { accepted: number } {
  const { root, store } = openRepository(options.cwd)
  const ledger = new Ledger(store)
  const tree = new WorkingTree(root, ledger)
  let accepted = 0
  const log = join(store, 'accepted.jsonl')
  for (const record of ledger.readAll()) {
    const deleted = tree.hash(record.test) === null
    const weakenings: Weakening[] = deleted
      ? [{ kind: 'test-file-deleted', file: record.test }]
      : compareStrength(record)
    if (weakenings.length === 0) {
      continue
    }
    accepted += weakenings.length
    appendFileSync(log, `${JSON.stringify({ at: new Date().toISOString(), reason: options.reason, weakenings })}\n`)
    if (deleted) {
      ledger.remove(record.id)
    }
    else {
      ledger.write({
        ...record,
        baseline: { ...record.assertions },
        snapshots: Object.fromEntries(
          Object.keys(record.snapshots).flatMap((path) => {
            const hash = record.reads[path] ?? record.snapshots[path]
            return hash === undefined ? [] : [[path, hash]]
          }),
        ),
      })
    }
  }
  return { accepted }
}
