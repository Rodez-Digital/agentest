import type { TestModule, TestModuleObservation, TestSpecification, Vitest } from 'vitest/node'
import type { TreeView } from './assess.ts'
import type { MemoryBudget } from './coordination.ts'
import type { BundleState } from './ledger.ts'
import type {
  Evidence,
  Failure,
  Reason,
  SuiteName,
  SuiteSummary,
  SuiteTimings,
  Verdict,
  Weakening,
} from './types.ts'
import { randomInt } from 'node:crypto'
import { appendFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { Writable } from 'node:stream'
import { Assessor, utcDay } from './assess.ts'
import { withWorktreeLock, workerBudget } from './coordination.ts'
import { impactResolver } from './impact-resolution.ts'
import {
  captureState,
  captureStateEntries,
  changedPaths,
  environmentFiles,
  environmentId,
  Ledger,
  openRepository,
  sha1,
  WorkingTree,
} from './ledger.ts'
import { MachineSession } from './machine.ts'
import { checkPlaywright } from './playwright.ts'
import {
  buildVerdict,
  compareStrength,
  failureGroup,
  nextBaseline,
  nextSnapshots,
} from './verdict.ts'

export interface CheckOptions extends MemoryBudget {
  cwd: string
  project?: string[]
  suites?: SuiteName[]
  /** Runs every test, whatever the evidence says. */
  all?: boolean
  /** Reports what is owed and why, and runs nothing. */
  dry?: boolean
  /** Includes recorded file and function relationships for the local impact viewer. */
  includeObservations?: boolean
}

export interface OwedTest {
  test: string
  project: string
  suite?: SuiteName
  reasons: Reason[]
}

export interface CheckResult {
  verdict: Verdict
  owed: OwedTest[]
  timings?: SuiteTimings
  observed?: ObservedTest[]
}

export interface ObservedTest {
  test: string
  project: string
  modules: { file: string; functions: string[] }[]
}

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/
/** Precise coverage slows a run by ~1.6× (ADR 0015), which must not turn into timeouts. */
const OBSERVATION_TIMEOUT_FACTOR = 2
const MAX_DIFF = 1200
/** Longest a check waits for another one to finish work both owe before running it itself. */
const CLAIM_WAIT_MS = 10 * 60 * 1000

const discard = () => new Writable({ write: (_chunk, _encoding, done) => done() })

function runnerErrorMessage(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    return error.message
  }
  return typeof error === 'string' ? error : 'unknown runner error'
}

function toRelative(root: string, path: string): string | null {
  const rel = relative(root, path).replaceAll('\\', '/')
  return rel === '..' || rel.startsWith('../') || isAbsolute(rel) ? null : rel
}

const key = (project: string, test: string) => Ledger.evidenceId(project, test)

type GlobalSetupDependencies = () => string[] | null | undefined

/**
 * The repository files each project's global setup evaluated in this run, or undefined when nothing
 * changed. A project whose setup did not run keeps what was observed before; one whose imports cannot
 * be tracked leaves the run unproven.
 */
function observedGlobalSetup(
  projects: readonly { name: string }[],
  root: string,
  previous: Record<string, string[]>,
  unproven: Verdict['unproven'],
): Record<string, string[]> | undefined {
  const next = { ...previous }
  let changed = false
  for (const project of projects) {
    const dependencies = (
      project as { _globalSetupDependencies?: GlobalSetupDependencies }
    )._globalSetupDependencies?.()
    if (dependencies === undefined) {
      continue
    }
    if (dependencies === null) {
      unproven.push({
        test: '(global setup)',
        reason:
          'its imports could not be observed (native module runner without module.registerHooks)',
      })
      continue
    }
    const files = [
      ...new Set(
        dependencies
          .map((id) => id.replace(/\?.*$/, ''))
          .filter((id) => isAbsolute(id) && !/[\\/]node_modules[\\/]/.test(id))
          .map((id) => toRelative(root, id) ?? id.replaceAll('\\', '/')),
      ),
    ].sort()
    if (JSON.stringify(files) !== JSON.stringify(next[project.name] ?? [])) {
      next[project.name] = files
      changed = true
    }
  }
  return changed ? next : undefined
}

/** The files Vite's `loadEnv` reads for a project, present or not; mirrors Vitest's `getEnvFiles`. */
function viteEnvFiles(config: { envDir?: unknown; mode?: string }): string[] {
  if (typeof config.envDir !== 'string') {
    return []
  }
  const dir = config.envDir
  return ['.env', '.env.local', `.env.${config.mode}`, `.env.${config.mode}.local`].map((file) =>
    join(dir, file),
  )
}

function modifiedSince(root: string, paths: Iterable<string>, since: number): string | null {
  for (const path of paths) {
    try {
      if (statSync(join(root, path)).mtimeMs >= since) {
        return path
      }
    } catch {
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
  const written = new Set(observation.writes.map((path) => toRelative(root, path)))
  const inputs = (paths: string[]) =>
    paths
      .map((path) => toRelative(root, path))
      .filter((path) => path !== null && !written.has(path)) as string[]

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
    const observedFunctions = observation.observedFunctions?.[path]
    modules[rel] = { hash, executed, ...(observedFunctions && { observedFunctions }) }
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
      ...(observation.clock && {
        clock: utcDay(input.startedAt),
        clockSites: (observation.clockSites ?? []).map((site) => {
          const at = site.lastIndexOf(':')
          return `${toRelative(root, site.slice(0, at)) ?? site.slice(0, at)}${site.slice(at)}`
        }),
      }),
      assertions: observation.assertions,
      baseline: nextBaseline(input.previous?.baseline, observation.assertions),
      snapshots: nextSnapshots(input.previous?.snapshots, reads),
      skipped,
      durationMs: input.module.diagnostic().duration,
    },
    changedDuringRun: modifiedSince(
      root,
      [...Object.keys(modules), ...Object.keys(reads)],
      input.startedAt,
    ),
  }
}

interface ReportedError {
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

const OUTCOME_REASONS = new Set<Reason['kind']>(['failed-last-run', 'unproven-last-run'])

/**
 * An earlier passing proof that holds for these bytes, if the latest record does not. Never when the
 * latest record is about these very bytes: its failure (or interrupted attempt) is the newest word on
 * them, and an older pass must not hide a flaky failure.
 */
export function alternateProof(
  head: Evidence | undefined,
  headReasons: Reason[],
  alternates: Evidence[],
  assessor: Assessor,
  revoked: (bundle: string) => boolean = () => false,
): Evidence | undefined {
  if (head && headReasons.every((reason) => OUTCOME_REASONS.has(reason.kind))) {
    return
  }
  for (const record of alternates) {
    if (record.outcome !== 'passed' || record.pending) {
      continue
    }
    if (record.origin && revoked(record.origin.bundle)) {
      continue
    }
    if (assessor.assess(record).length === 0) {
      // Strength is judged against the test's history, which only the latest record carries.
      return head ? { ...record, baseline: head.baseline, snapshots: head.snapshots } : record
    }
    // A candidate that does not hold says nothing about this tree, including about loads.
    assessor.forget(record)
  }
}

/** How many of an unaudited bundle's reused proofs one check re-runs. */
export function auditSampleSize(reused: number, minimum = 3, fraction = 0.05): number {
  return Math.min(reused, Math.max(minimum, Math.ceil(reused * fraction)))
}

/**
 * How many of an audited bundle's reused proofs one check still re-runs. A single audit accepts a
 * lightly forged bundle most of the time (ADR 0018: 4 of 5 at 1% forged); sampling on every check
 * makes the chance of catching it grow with each check instead of stopping at the first.
 */
export function rollingSampleSize(reused: number): number {
  return auditSampleSize(reused, 1, 0.01)
}

function planOwed(
  evidence: Map<string, Evidence>,
  alternates: (id: string) => Evidence[],
  specifications: TestSpecification[],
  root: string,
  assessor: Assessor,
  all: boolean,
  bundles: BundleTrust,
): { owed: Map<string, Owed>; proofs: Map<string, Evidence>; audited: Map<string, Evidence> } {
  const owed = new Map<string, Owed>()
  const proofs = new Map<string, Evidence>()
  const byId = new Map<string, Omit<Owed, 'reasons'>>()
  for (const specification of specifications) {
    const test = toRelative(root, specification.moduleId)
    if (test === null) {
      continue
    }
    const id = key(specification.project.name, test)
    byId.set(id, { specification, test })
    const record = evidence.get(id)
    let reasons: Reason[] = record ? assessor.assess(record) : [{ kind: 'no-evidence' }]
    if (reasons.length > 0) {
      const proof = alternateProof(record, reasons, alternates(id), assessor, bundles.revoked)
      if (proof) {
        proofs.set(id, proof)
        if (record) {
          assessor.forget(record)
        }
        assessor.noteProof(proof)
        reasons = []
      }
    } else if (record) {
      assessor.noteProof(record)
    }
    if (reasons.length > 0 || all) {
      owed.set(id, { specification, test, reasons })
    }
  }

  // An imported proof is a claim. A random sample of the proofs this check would reuse from a bundle
  // runs again: a full audit until the bundle has passed one, a light rolling one after that. The run
  // decides whether the rest may stand.
  const audited = new Map<string, Evidence>()
  const byBundle = new Map<string, string[]>()
  for (const [id, proof] of proofs) {
    if (proof.origin && !bundles.revoked(proof.origin.bundle) && !owed.has(id)) {
      byBundle.set(proof.origin.bundle, [...(byBundle.get(proof.origin.bundle) ?? []), id])
    }
  }
  for (const [bundle, ids] of byBundle) {
    const size = bundles.unaudited(bundle)
      ? auditSampleSize(ids.length)
      : rollingSampleSize(ids.length)
    for (const id of shuffle(ids).slice(0, size)) {
      const entry = byId.get(id)!
      audited.set(id, proofs.get(id)!)
      owed.set(id, { ...entry, reasons: [{ kind: 'audit-sample', bundle }] })
    }
  }
  for (const [id, reason] of assessor.loadProbes(new Set(owed.keys()))) {
    const entry = byId.get(id)
    if (entry) {
      owed.set(id, { ...entry, reasons: [reason] })
    }
  }
  return { owed, proofs, audited }
}

interface BundleTrust {
  revoked: (bundle: string) => boolean
  unaudited: (bundle: string) => boolean
}

function shuffle<T>(items: T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}

/**
 * Compares a re-run sample with the proof it was drawn from. The proof claimed the test passes and
 * depends on nothing beyond what it lists; a failure, or a dependency it omitted, refutes the claim.
 */
export function refutes(claimed: Evidence, observed: Evidence | undefined): string | undefined {
  if (!observed) {
    return 'the sampled test did not produce a result'
  }
  if (observed.outcome !== 'passed') {
    return `${observed.test} failed on bytes the imported proof claimed it passed on`
  }
  for (const [kind, now, then] of [
    ['module', observed.modules, claimed.modules],
    ['file read', observed.reads, claimed.reads],
    ['directory listing', observed.lists, claimed.lists],
    ['environment variable', observed.env, claimed.env],
  ] as const) {
    const omitted = Object.keys(now).find((name) => !(name in then))
    if (omitted !== undefined) {
      return `${observed.test} depends on ${kind} ${omitted}, which the imported proof omitted`
    }
  }
  if (observed.processes.length > 0 && claimed.processes.length === 0) {
    return `${observed.test} starts processes the imported proof did not declare`
  }
}

/**
 * Decides each unaudited bundle from its re-run sample. One refuted proof revokes the whole bundle: its
 * proofs leave the ledger, and the tests this check reused from it are reported unproven. When the run
 * could not decide (tree changed, runner error), nothing reused from an unaudited bundle stands.
 */
function auditBundles(input: {
  ledger: Ledger
  audited: Map<string, Evidence>
  proofs: Map<string, Evidence>
  recorded: Set<string>
  evidence: Map<string, Evidence>
  bundleState: (bundle: string) => BundleState | undefined
  decided: boolean
  unproven: Verdict['unproven']
}): void {
  const { ledger, audited, proofs, recorded, evidence, bundleState, unproven } = input
  const refuted = new Map<string, string | undefined>()
  const sampled = new Map<string, number>()
  for (const [id, claimed] of audited) {
    const bundle = claimed.origin!.bundle
    sampled.set(bundle, (sampled.get(bundle) ?? 0) + 1)
    if (refuted.get(bundle) === undefined) {
      refuted.set(bundle, refutes(claimed, recorded.has(id) ? evidence.get(id) : undefined))
    }
  }
  const at = new Date().toISOString()
  const reusedFrom = (bundle: string) =>
    [...proofs].filter(([id, proof]) => proof.origin?.bundle === bundle && !audited.has(id))
  const revokedNow = new Set<string>()
  for (const [bundle, reason] of refuted) {
    if (revokedNow.has(bundle)) {
      // Already revoked in this check as a sibling of another of its producer's bundles.
      continue
    }
    const state = bundleState(bundle)!
    if (!input.decided) {
      // Only a bundle that never passed an audit loses its proofs to an interrupted run: an audited
      // one keeps the standing its earlier samples earned.
      if (state.status === 'unaudited') {
        for (const [, proof] of reusedFrom(bundle)) {
          unproven.push({
            test: proof.test,
            reason: 'imported proof not audited: the run was interrupted',
          })
        }
      }
      continue
    }
    const sampledBefore = state.status === 'audited' ? (state.audit?.sampled ?? 0) : 0
    const checksBefore = state.status === 'audited' ? (state.audit?.checks ?? 1) : 0
    const audit = {
      at,
      sampled: sampledBefore + sampled.get(bundle)!,
      checks: checksBefore + 1,
    }
    if (reason === undefined) {
      ledger.writeBundle({ ...state, status: 'audited', audit })
      continue
    }
    ledger.revokeBundle(state, { ...audit, reason })
    revokedNow.add(bundle)
    for (const [, proof] of reusedFrom(bundle)) {
      unproven.push({ test: proof.test, reason: `imported proof revoked by audit: ${reason}` })
    }
    // The producer is distrusted with it: every other bundle it made leaves the ledger too. A producer
    // name is a label, not a credential; this holds until bundles carry a signed producer envelope.
    for (const sibling of ledger.allBundles()) {
      if (
        sibling.producer !== state.producer ||
        sibling.id === bundle ||
        sibling.status === 'revoked'
      ) {
        continue
      }
      const why = `bundle ${bundle.slice(0, 12)} from the same producer (${state.producer}) was revoked: ${reason}`
      ledger.revokeBundle(sibling, {
        at,
        sampled: sibling.audit?.sampled ?? 0,
        checks: sibling.audit?.checks,
        reason: why,
      })
      revokedNow.add(sibling.id)
      for (const [, proof] of reusedFrom(sibling.id)) {
        unproven.push({ test: proof.test, reason: `imported proof revoked: ${why}` })
      }
    }
  }
}

async function checkOnce(options: CheckOptions, waitedMs: number): Promise<CheckResult> {
  const started = performance.now()
  const { root, store } = openRepository(options.cwd)
  const ledger = new Ledger(store)
  const observations = new Map<string, TestModuleObservation>()
  // Set once work is claimed: tells waiting checks how each claimed file ended (machine.ts, note).
  let moduleEnded: ((module: TestModule) => void) | undefined
  // Set once work is claimed: publishes a file's provisional proof once its observation has arrived.
  let observed: ((id: string) => void) | undefined

  // Workers inherit this process's directory. `root` alone leaves them where the command was typed,
  // and tests that resolve paths from `process.cwd()` then fail or, worse, pass against other files.
  const invokedFrom = process.cwd()
  process.chdir(options.cwd)
  // What `vitest run` sets before it creates Vite (cli-api.ts). Without it Vite fills in
  // NODE_ENV=development, the pool hands that to every worker, and code that behaves differently under
  // test (nuxt reports its diagnostics through `console` only when NODE_ENV is `test`) fails under agt alone.
  process.env.TEST = 'true'
  process.env.VITEST = 'true'
  process.env.NODE_ENV ??= 'test'

  let vitest: Vitest | undefined
  let machine: MachineSession | undefined
  try {
    const { createVitest } = await import('vitest/node')
    vitest = await createVitest(
      {
        root: options.cwd,
        watch: false,
        reporters: [{ onTestModuleEnd: (module) => moduleEnded?.(module) }],
        includeTaskLocation: true,
        project: options.project,
        experimental: { observe: true },
      },
      {},
      { stdout: discard(), stderr: discard() },
    )
    if (typeof vitest.onTestModuleObservation !== 'function') {
      throw new TypeError('agt requires its Vitest fork: install the standalone agt tarball')
    }
    vitest.onTestModuleObservation((project, filepath, observation) => {
      const test = toRelative(root, filepath)
      if (test !== null) {
        observations.set(key(project.name, test), observation)
        observed?.(key(project.name, test))
      }
    })
    // Every worker on the machine, from every agt check, starts only with a machine slot (machine.ts).
    machine = options.dry ? undefined : new MachineSession(options)
    if (machine) {
      if (typeof vitest.setWorkerGate !== 'function') {
        throw new TypeError('agt requires its Vitest fork: install the standalone agt tarball')
      }
      vitest.setWorkerGate(machine)
    }
    let workers = 0
    for (const project of vitest.projects) {
      project.config.testTimeout *= OBSERVATION_TIMEOUT_FACTOR
      project.config.hookTimeout *= OBSERVATION_TIMEOUT_FACTOR
      // The gate holds the machine to its budget live; this only caps one check at what the machine has.
      project.config.maxWorkers = machine
        ? Math.min(project.config.maxWorkers, machine.slots)
        : workerBudget(project.config.maxWorkers, options)
      workers = Math.max(workers, project.config.maxWorkers)
    }
    await vitest.standalone()

    const state = captureState(root)
    const setupFinished = performance.now()
    // Each project's own inputs: what its config loads and its global setup. A change to one owes that
    // project's tests, not every project's (a codegen global setup in one package used to owe the repository).
    const configInputs = new Map(
      vitest.projects.map((project) => [
        project.name,
        [
          ...[...project.config.globalSetup, ...(project.vite.config.configFileDependencies ?? [])]
            .map((path) => toRelative(root, path))
            .filter((path) => path !== null),
          // Vite loads these into `import.meta.env` in the main process, so no worker observes the read, and
          // they are usually ignored by Git (`.env.local`), so the repository listing misses them too.
          ...viteEnvFiles(project.vite.config).map(
            (path) => toRelative(root, path) ?? path.replaceAll('\\', '/'),
          ),
        ] as string[],
      ]),
    )
    const directory = toRelative(root, options.cwd) ?? options.cwd
    // The listing is read on each call, as the tree stands then, and shared by every project.
    const environmentsFor = (setupInputs: Record<string, string[]>) => {
      const listed = environmentFiles(root)
      return new Map(
        [...configInputs].map(([project, inputs]) => [
          project,
          environmentId(root, [...inputs, ...(setupInputs[project] ?? [])], directory, listed),
        ]),
      )
    }
    const setupInputs = ledger.readGlobalSetupInputs()
    let environments = environmentsFor(setupInputs)
    const environmentOf = (project: string) => environments.get(project) ?? 'env_unknown-project'

    const specifications = await vitest.globTestSpecifications()
    const projects = new Map(vitest.projects.map((project) => [project.name, project]))
    const stored = ledger.readAll().filter((record) => projects.has(record.project))
    const evidence = new Map(stored.map((record) => [record.id, record]))
    const allModules = [...new Set(stored.flatMap((record) => Object.keys(record.modules)))]
    const tree = new WorkingTree(root, ledger)
    const resolvers = new Map(
      vitest.projects.map((project) => [
        project.name,
        impactResolver(root, project.vite.config.resolve),
      ]),
    )
    const assessor = new Assessor(tree, environmentOf, state, allModules, (project) =>
      resolvers.get(project),
    )
    const bundleStates = new Map<string, BundleState | undefined>()
    const bundleState = (bundle: string) => {
      if (!bundleStates.has(bundle)) {
        bundleStates.set(bundle, ledger.readBundle(bundle))
      }
      return bundleStates.get(bundle)
    }
    const { owed, proofs, audited } = planOwed(
      evidence,
      (id) => ledger.alternates(id),
      specifications,
      root,
      assessor,
      options.all === true,
      {
        // A proof whose bundle is not on record was never imported through gt evidence import.
        revoked: (bundle) => (bundleState(bundle)?.status ?? 'revoked') === 'revoked',
        unaudited: (bundle) => bundleState(bundle)?.status === 'unaudited',
      },
    )
    // The record that proves each test for this tree: the latest one, an alternate, or a new run.
    const current = new Map(evidence)
    for (const [id, proof] of proofs) {
      current.set(id, proof)
    }
    const latest = new Map(evidence)
    const owedList = [...owed.values()].map(({ specification, test, reasons }) => ({
      test,
      project: specification.project.name,
      reasons,
    }))

    const present = new Set<string>()
    const unproven: Verdict['unproven'] = []
    for (const specification of specifications) {
      const test = toRelative(root, specification.moduleId)
      if (test === null) {
        unproven.push({
          test: specification.moduleId,
          reason: 'Vitest spec is outside the repository',
        })
      } else {
        present.add(key(specification.project.name, test))
      }
    }
    const weakened: Weakening[] = stored
      .filter((record) => !present.has(record.id) && record.outcome === 'passed')
      .map((record) => ({ kind: 'test-file-deleted', file: record.test }))

    const failures: Failure[] = []
    let ran = 0
    let runnerStarted = performance.now()
    let runnerFinished = runnerStarted
    const workerTotalsMs = { prepare: 0, environment: 0, setup: 0, collect: 0, tests: 0 }

    if (!options.dry) {
      // Work another live check is running now (the same test file on the same bytes, say a sibling
      // worktree of this branch) is left for last: once that check is done, what it proved for these bytes
      // needs no second run here. A claim only orders work; assessment decides what holds.
      const works = new Map<string, string>()
      const mine = new Map<string, Owed>()
      const deferred = new Map<string, Owed>()
      for (const [id, entry] of owed) {
        const prior = evidence.get(id)
        const files = prior ? Object.keys(prior.modules).sort() : [entry.test]
        const bytes = files.map((file) => `${file}\0${tree.hash(file) ?? 'absent'}`).join('\0')
        const work = sha1(
          `${entry.specification.project.name}\0${entry.test}\0${environmentOf(entry.specification.project.name)}\0${bytes}`,
        )
        works.set(id, work.slice(0, 24))
        if (!machine || machine.claim(work.slice(0, 24))) {
          mine.set(id, entry)
        } else {
          deferred.set(id, entry)
        }
      }
      const finished = new Set<string>()
      const recorded = new Set<string>()
      let decided = true
      // Proofs another check wrote for these bytes after this one planned. Only a record that differs from
      // the one planning saw counts, so `--all` still reruns files whose own proof was already valid.
      const planned = new Map([...owed.keys()].map((id) => [id, evidence.get(id)?.at]))
      const takeShared = (batch: Map<string, Owed>) => {
        // The other check keys its proofs by the environment it saw after its global setup ran, which it
        // stores in the ledger. A check starting now would read those inputs and hash them from this tree;
        // a proof keyed by that hash holds here as much as for that next check.
        const observedEnvironments = environmentsFor(ledger.readGlobalSetupInputs())
        let shared = 0
        for (const id of [...batch.keys()]) {
          const record = ledger.read(id)
          if (!record || record.pending || record.outcome !== 'passed') {
            machine?.noteSharedRefused(!record ? 'none' : record.pending ? 'pending' : 'failed')
            continue
          }
          if (record.at === planned.get(id)) {
            continue
          }
          const observedEnvironment = observedEnvironments.get(record.project)
          const environmentNow =
            record.environment === observedEnvironment ? observedEnvironment : undefined
          assessor.include(Object.keys(record.modules))
          const reasons = assessor.assess(record, environmentNow)
          if (reasons.length > 0) {
            machine?.noteSharedRefused(`assess:${reasons[0]!.kind}`)
            assessor.forget(record)
            continue
          }
          assessor.noteProof(record)
          evidence.set(id, record)
          current.set(id, record)
          owed.delete(id)
          batch.delete(id)
          shared++
        }
        machine?.noteSharedProofs(shared)
      }
      runnerStarted = performance.now()
      // A file's proof is published as soon as the file is done, for scheduling only: the module ends
      // and its observation arrives in either order, so whichever comes second publishes.
      const ended = new Map<string, TestModule>()
      let batchStartedAt = Date.now()
      let publishTree = new WorkingTree(root, ledger)
      const publish = (id: string) => {
        const work = works.get(id)
        const module = ended.get(id)
        const observation = observations.get(id)
        if (!machine || !work || !module || !observation || module.state() !== 'passed') {
          return
        }
        try {
          const { evidence: record, changedDuringRun } = buildEvidence({
            root,
            ledger,
            tree: publishTree,
            project: module.project.name,
            projectEnv: new Set(Object.keys(module.project.config.env ?? {})),
            test: toRelative(root, module.moduleId)!,
            observation,
            module,
            environment: environmentOf(module.project.name),
            state,
            startedAt: batchStartedAt,
            previous: evidence.get(id),
          })
          if (changedDuringRun === null) {
            machine.publish(work, JSON.stringify(record))
          }
        } catch {}
      }
      moduleEnded = (module) => {
        const test = toRelative(root, module.moduleId)
        const id = test === null ? undefined : key(module.project.name, test)
        const work = id === undefined ? undefined : works.get(id)
        if (machine && work && id !== undefined) {
          machine.note(work, module.state() === 'passed' ? 'passed' : 'not-passed')
          ended.set(id, module)
          publish(id)
        }
      }
      observed = publish
      // Another check may have finished this work between planning and claiming it.
      if (machine) {
        takeShared(mine)
      }
      await runBatch(mine)
      machine?.releaseClaims()
      // Deferred work is taken up as it becomes known, not all at the end: a file the other check noted as
      // not passing runs here at once (a proof that did not pass is never shared), one it released is reused
      // when its proof holds for these bytes and run otherwise.
      const deadline = performance.now() + CLAIM_WAIT_MS
      // A provisional proof that already fails here for this tree's bytes will fail as a ledger proof too:
      // that file is run now rather than after the other check's whole batch. One that holds is still
      // taken only from the ledger, once the other check has decided its batch. Its environment is the one
      // the other check saw after its global setup; the claim key already matched the planning one.
      const settled = new Map<string, boolean>()
      const wontHold = (unit: string) => {
        if (settled.has(unit)) {
          return settled.get(unit)!
        }
        const text = machine?.provisional(unit)
        if (text === undefined) {
          return false
        }
        let record: Evidence
        try {
          record = JSON.parse(text) as Evidence
        } catch {
          return false
        }
        assessor.include(Object.keys(record.modules))
        const fails = assessor.assess(record, record.environment).length > 0
        if (fails) {
          assessor.forget(record)
        }
        settled.set(unit, fails)
        return fails
      }
      if (machine) {
        while (deferred.size > 0) {
          const ready = new Set(
            await machine.waitForAny(
              [...deferred.keys()].map((id) => works.get(id)!),
              deadline,
              wontHold,
            ),
          )
          const batch = new Map([...deferred].filter(([id]) => ready.has(works.get(id)!)))
          for (const id of batch.keys()) {
            deferred.delete(id)
          }
          takeShared(batch)
          for (const id of batch.keys()) {
            machine.claim(works.get(id)!)
          }
          await runBatch(batch)
          machine.releaseClaims()
        }
      }
      runnerFinished = performance.now()

      // Runs one batch of owed files and records what it proved.
      async function runBatch(batch: Map<string, Owed>) {
        // Invalidate prior proofs before handing their specs to the worker. A crash or interrupted run
        // leaves them owed, with their original baseline intact until a trustworthy result replaces it.
        for (const id of batch.keys()) {
          const previous = evidence.get(id)
          if (previous && !previous.pending) {
            const pending: Evidence = { ...previous, pending: true }
            ledger.write(pending)
            evidence.set(id, pending)
          }
        }
        const startRun = Date.now()
        batchStartedAt = startRun
        publishTree = new WorkingTree(root, ledger)
        const treeBefore = captureStateEntries(root)
        const run =
          batch.size > 0
            ? await vitest!.runTestSpecifications(
                [...batch.values()].map((entry) => entry.specification),
              )
            : { testModules: [], unhandledErrors: [] }
        // Vitest reports every module this instance has run, earlier batches included: keep this batch's.
        const modules = run.testModules.filter((module) => {
          const test = toRelative(root, module.moduleId)
          return test !== null && batch.has(key(module.project.name, test))
        })
        ran += modules.length

        const after = new WorkingTree(root, ledger)
        const treeAfter = captureStateEntries(root)
        const afterState = treeAfter.state
        // A test that writes a tracked file (a generator, a snapshot of a template) changes the tree under
        // the others. Only the tests whose inputs include a changed path lose their proof; a test that
        // starts processes may have read anything, and a moved HEAD changes every file at once.
        const headMoved = treeAfter.head !== treeBefore.head
        const changedInRun = changedPaths(treeBefore.entries, treeAfter.entries)
        const stateChanged = headMoved || changedInRun.size > 0
        const touchesChange = (record: Evidence): string | undefined => {
          if (headMoved) {
            return 'HEAD'
          }
          if (changedInRun.size === 0) {
            return undefined
          }
          if (record.processes.length > 0) {
            return [...changedInRun][0]
          }
          for (const path of [...Object.keys(record.modules), ...Object.keys(record.reads)]) {
            if (changedInRun.has(path)) {
              return path
            }
          }
          for (const directory of Object.keys(record.lists)) {
            const prefix =
              directory === '' || directory === '.' ? '' : `${directory.replace(/\/$/, '')}/`
            const inside = [...changedInRun].find((path) => path.startsWith(prefix))
            if (inside !== undefined) {
              return inside
            }
          }
          return undefined
        }
        // An unhandled error from an isolated test file's own worker is that file's: Vitest tags it with the
        // file, and isolated files never share a worker. Any other error (the main process, a shared worker)
        // could have come from any test, and discards the whole run.
        const erroredFiles = new Map<string, string>()
        const unattributed: unknown[] = []
        for (const error of run.unhandledErrors) {
          const path = (error as { VITEST_TEST_PATH?: unknown }).VITEST_TEST_PATH
          const test = typeof path === 'string' ? toRelative(root, path) : null
          const module =
            test === null
              ? undefined
              : modules.find((candidate) => toRelative(root, candidate.moduleId) === test)
          const id = module && test !== null ? key(module.project.name, test) : undefined
          if (id !== undefined && observations.get(id)?.isolated === true) {
            if (!erroredFiles.has(id)) {
              erroredFiles.set(id, runnerErrorMessage(error).split('\n')[0]!)
            }
          } else {
            unattributed.push(error)
          }
        }
        const interrupted = unattributed.length > 0
        // What a global setup loads is known only once it has run. This run's evidence is keyed by it, and
        // the next check reads it before planning, so a change to any of those files owes every test.
        if (!stateChanged && !interrupted) {
          const observed = observedGlobalSetup(vitest!.projects, root, setupInputs, unproven)
          if (observed) {
            ledger.writeGlobalSetupInputs(observed)
            environments = environmentsFor(observed)
          }
        }
        for (const module of modules) {
          const diagnostic = module.diagnostic()
          workerTotalsMs.prepare += diagnostic.prepareDuration
          workerTotalsMs.environment += diagnostic.environmentSetupDuration
          workerTotalsMs.setup += diagnostic.setupDuration
          workerTotalsMs.collect += diagnostic.collectDuration
          workerTotalsMs.tests += diagnostic.duration
          const test = toRelative(root, module.moduleId)
          if (test === null) {
            continue
          }
          const id = key(module.project.name, test)
          finished.add(id)
          const suspects = (batch.get(id)?.reasons ?? []).filter(
            (reason) =>
              reason.kind !== 'no-evidence' &&
              reason.kind !== 'failed-last-run' &&
              reason.kind !== 'unproven-last-run',
          )
          failures.push(...failuresOf(module, test, root, suspects))
          if (interrupted) {
            continue
          }
          const ownError = erroredFiles.get(id)
          if (ownError !== undefined) {
            unproven.push({ test, reason: `unhandled error while it ran: ${ownError}` })
            continue
          }

          const observation = observations.get(id)
          if (!observation) {
            unproven.push({
              test,
              reason: 'not observed: a VM pool or the V8 coverage provider ran it',
            })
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
            environment: environmentOf(module.project.name),
            state: afterState,
            startedAt: startRun,
            previous: evidence.get(id),
          })
          const touched = changedDuringRun ?? touchesChange(record) ?? null
          if (touched !== null) {
            unproven.push({ test, reason: `${touched} changed while it ran` })
            continue
          }
          ledger.write(record)
          recorded.add(id)
          evidence.set(id, record)
          current.set(id, record)
          // The replaced proof stays usable for the bytes it was earned on; proofs for these bytes
          // are superseded by what just ran on them.
          const replaced = latest.get(id)
          ledger.dropAlternates(id, (alternate) => assessor.assess(alternate).length === 0)
          if (
            replaced &&
            replaced.outcome === 'passed' &&
            !replaced.pending &&
            assessor.assess(replaced).length > 0
          ) {
            ledger.keepAlternate(replaced)
          }
        }
        for (const [id, { test }] of batch) {
          if (!finished.has(id)) {
            unproven.push({ test, reason: 'did not run' })
          }
        }
        for (const error of unattributed) {
          unproven.push({
            test: '(run)',
            reason: `unhandled error: ${runnerErrorMessage(error).split('\n')[0]}`,
          })
        }
        if (stateChanged) {
          const named = headMoved ? 'HEAD' : [...changedInRun].slice(0, 5).join(', ')
          unproven.push({
            test: '(run)',
            reason: `working tree changed while Vitest ran: ${named}`,
          })
        }
        decided &&= !stateChanged && !interrupted
      }

      auditBundles({
        ledger,
        audited,
        proofs,
        recorded,
        evidence,
        bundleState,
        decided,
        unproven,
      })
    }

    for (const record of current.values()) {
      if (present.has(record.id)) {
        weakened.push(...compareStrength(record))
      }
    }

    const finishedAt = performance.now()
    return {
      owed: owedList,
      ...(options.includeObservations && {
        observed: [...current.values()]
          .filter((record) => present.has(record.id))
          .map((record) => ({
            test: record.test,
            project: record.project,
            modules: Object.entries(record.modules)
              .filter(([file]) => file !== record.test)
              .map(([file, dependency]) => ({ file, functions: dependency.executed })),
          })),
      }),
      timings: {
        setupMs: setupFinished - started,
        planMs: runnerStarted - setupFinished,
        runnerMs: owed.size && !options.dry ? runnerFinished - runnerStarted : 0,
        evidenceMs: finishedAt - runnerFinished,
        workerTotalsMs,
      },
      verdict: buildVerdict({
        state,
        total: specifications.length,
        ran,
        reused: present.size - owed.size,
        failures,
        weakened,
        unproven: options.dry
          ? [
              ...unproven,
              ...owedList.map(({ test, reasons }) => ({
                test,
                reason: reasons[0]?.kind ?? 'owed',
              })),
            ]
          : unproven,
        workers,
        waitedMs,
        durationMs: finishedAt - started,
        machine: machine?.report,
      }),
    }
  } finally {
    machine?.close()
    await vitest?.close()
    process.chdir(invokedFrom)
  }
}

const runners = {
  vitest: checkOnce,
  playwright: checkPlaywright,
} satisfies Record<SuiteName, (options: CheckOptions, waitedMs: number) => Promise<CheckResult>>

async function checkSuites(
  options: CheckOptions,
  suites: SuiteName[],
  waitedMs: number,
): Promise<CheckResult> {
  const started = performance.now()
  const { root } = openRepository(options.cwd)
  const initialState = suites.length > 1 ? captureState(root) : undefined
  const results: CheckResult[] = []
  const summaries: SuiteSummary[] = []
  const unavailable: Verdict['unproven'] = []
  for (const suite of suites) {
    try {
      const result = await runners[suite](options, 0)
      const { verdict, state, tests, durationMs } = result.verdict
      summaries.push({ suite, verdict, state, tests, durationMs, timings: result.timings })
      results.push(result)
    } catch (error) {
      const reason = runnerErrorMessage(error)
      summaries.push({ suite, verdict: 'unavailable', reason })
      unavailable.push({ test: `(${suite})`, reason })
    }
  }
  const [firstResult] = results
  if (!firstResult) {
    throw new Error(unavailable.map((item) => `${item.test}: ${item.reason}`).join('; '))
  }

  const verdicts = results.map((result) => result.verdict)
  const state = initialState ?? firstResult.verdict.state
  const unproven = [...unavailable, ...verdicts.flatMap((verdict) => verdict.unproven)]
  if (verdicts.some((verdict) => verdict.state !== state) || captureState(root) !== state) {
    unproven.push({ test: '(check)', reason: 'working tree changed while the suites ran' })
  }
  const verdict = buildVerdict({
    state,
    total: verdicts.reduce((sum, verdict) => sum + verdict.tests.total, 0),
    ran: verdicts.reduce((sum, verdict) => sum + verdict.tests.ran, 0),
    reused: verdicts.reduce((sum, verdict) => sum + verdict.tests.reused, 0),
    failures: verdicts.flatMap((verdict) => verdict.failures),
    weakened: verdicts.flatMap((verdict) => verdict.weakened),
    unproven,
    workers: Math.max(...verdicts.map((verdict) => verdict.workers)),
    waitedMs,
    durationMs: performance.now() - started,
    // Suites run one after another, so the machine share of the Vitest suite is the check's.
    machine: verdicts.find((verdict) => verdict.machine)?.machine,
  })
  verdict.omittedFailures += verdicts.reduce((sum, item) => sum + item.omittedFailures, 0)
  verdict.failingFiles = [...new Set(verdicts.flatMap((item) => item.failingFiles))].sort()
  verdict.suites = summaries
  const artifacts = verdicts.flatMap((item) => item.artifacts ?? [])
  if (artifacts.length) {
    verdict.artifacts = artifacts
  }
  return {
    verdict,
    owed: results.flatMap((result) => result.owed),
    ...(options.includeObservations && {
      observed: results.flatMap((result) => result.observed ?? []),
    }),
  }
}

/** Answers one question: what does this tree still owe? Runs that, and keeps the proof of the rest. */
export async function check(options: CheckOptions): Promise<CheckResult> {
  const suites = options.suites === undefined ? ['vitest' as const] : options.suites
  if (
    !Array.isArray(suites) ||
    !suites.length ||
    new Set(suites).size !== suites.length ||
    suites.some((suite) => !Object.hasOwn(runners, suite))
  ) {
    throw new Error('suites must be a non-empty list of distinct engines: vitest, playwright')
  }
  if (options.dry) {
    return checkSuites(options, suites, 0)
  }
  const { root, store } = openRepository(options.cwd)
  const lock = join(store, 'locks', `${sha1(root).slice(0, 20)}.lock`)
  return withWorktreeLock(lock, (waitedMs) => checkSuites(options, suites, waitedMs))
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
    appendFileSync(
      log,
      `${JSON.stringify({ at: new Date().toISOString(), reason: options.reason, weakenings })}\n`,
    )
    if (deleted) {
      ledger.remove(record.id)
    } else {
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
