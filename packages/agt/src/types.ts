/** Everything is deterministic and observed. Paths are relative to the repository root, with forward slashes. */

export interface ModuleDependency {
  hash: string
  /** Names of the module's functions that executed. */
  executed: string[]
  /** Function names present in precise coverage, even when their call count was zero. */
  observedFunctions?: string[]
}

/** What one test file proved, against which bytes. One record per test file, replaced by the next run. */
export interface Evidence {
  schema: 1
  id: string
  test: string
  project: string
  outcome: 'passed' | 'failed'
  /** A newer attempt started without leaving trustworthy replacement evidence. */
  pending?: true
  at: string
  /** Fails `assess` as a whole when different: runtime, lockfiles, configuration. */
  environment: string
  /** Whole-tree state. The only proof for an opaque test, whose processes cannot be observed. */
  state: string
  processes: string[]
  /** `null` is a file that was probed and did not exist: creating it changes the result. */
  reads: Record<string, string | null>
  lists: Record<string, string | null>
  modules: Record<string, ModuleDependency>
  /** Environment variables read, by hash of the value. Values are never stored. */
  env: Record<string, string | null>
  /** UTC day (YYYY-MM-DD) of a run in which repository code read the wall clock; the proof expires with it. */
  clock?: string
  /** Where repository code read the clock, as `path:line` (capped). */
  clockSites?: string[]
  assertions: Record<string, number>
  /**
   * The strongest each test has been: rises by itself, falls only through `agt accept`. A rerun
   * replaces the evidence, so without this an agent could clear a weakening by running twice.
   */
  baseline: Record<string, number>
  /** Snapshot files as last accepted. A snapshot pins behaviour, so rewriting one is a weakening. */
  snapshots: Record<string, string>
  skipped: string[]
  durationMs: number
  /** Set on a proof imported from another machine: the bundle it came in and who produced it. */
  origin?: { bundle: string; producer: string }
}

export type ImpactStep =
  | {
      kind: 'change' | 'import' | 'export' | 'reference' | 'execution' | 'load'
      file: string
      symbol: string
    }
  | { kind: 'test'; file: string }

export type Reason =
  | { kind: 'no-evidence' }
  | { kind: 'failed-last-run' }
  | { kind: 'unproven-last-run' }
  | { kind: 'environment-changed' }
  | { kind: 'env-changed'; name: string }
  | { kind: 'clock-changed'; day: string }
  | { kind: 'opaque-tree-changed'; process: string }
  | { kind: 'test-changed'; file: string }
  | { kind: 'read-changed'; file: string }
  | { kind: 'listing-changed'; dir: string }
  | { kind: 'module-removed'; file: string }
  | { kind: 'module-changed'; file: string; detail: string }
  | { kind: 'function-changed'; file: string; name: string }
  | { kind: 'binding-used'; file: string; name: string; usedIn: string }
  | { kind: 'dependency-path'; path: ImpactStep[]; snapshot?: 'before' }
  | { kind: 'load-probe'; file: string }
  | { kind: 'unobserved-suite'; suite: SuiteName }
  | { kind: 'audit-sample'; bundle: string }

export type SuiteName = 'vitest' | 'playwright'

export interface SuiteTimings {
  setupMs: number
  planMs: number
  runnerMs: number
  evidenceMs: number
  /** Sums across files, so concurrent workers can exceed elapsed runner time. */
  workerTotalsMs: {
    prepare: number
    environment: number
    setup: number
    collect: number
    tests: number
  }
}

export type SuiteSummary =
  | {
      suite: SuiteName
      verdict: Verdict['verdict']
      state: string
      tests: Verdict['tests']
      durationMs: number
      timings?: SuiteTimings
    }
  | { suite: SuiteName; verdict: 'unavailable'; reason: string }

export interface Failure {
  test: string
  /** The test file. */
  testFile: string
  /** Where it failed, which may be outside the test file. */
  file: string
  line?: number
  message: string
  /** Expected against actual, cut to stay readable. */
  diff?: string
  /** Same value for failures that are likely one cause. */
  group: string
  /** What changed that this test depended on. Empty when the test was not invalidated by a change. */
  suspects: Reason[]
}

export type Weakening =
  | { kind: 'test-file-deleted'; file: string }
  | { kind: 'test-removed'; file: string; test: string }
  | { kind: 'test-skipped'; file: string; test: string }
  | { kind: 'assertions-dropped'; file: string; test: string; from: number; to: number }
  | { kind: 'snapshot-rewritten'; file: string; snapshot: string }

export interface Verdict {
  /**
   * - `proven`    every test has passing evidence for these exact bytes;
   * - `failing`   a test failed;
   * - `weakened`  everything passed, but what the tests assert got weaker;
   * - `unproven`  nothing failed, but some test could not be proven for this tree.
   */
  verdict: 'proven' | 'failing' | 'weakened' | 'unproven'
  state: string
  tests: { total: number; ran: number; reused: number }
  failures: Failure[]
  /** Failures left out so the answer stays short; the ledger has them. */
  omittedFailures: number
  /**
   * Every test file with a failure, `failures` capped or not: what a script or another agent needs to
   * compare runs, one line per file.
   */
  failingFiles: string[]
  weakened: Weakening[]
  unproven: { test: string; reason: string }[]
  /** Workers the run used, after the memory budget. */
  workers: number
  /** Time spent waiting for another session's check on this worktree. */
  waitedMs: number
  durationMs: number
  /** This check's share of the machine's worker slots, shared with every agt check on it. */
  machine?: {
    slots: number
    /** Workers' time waiting for a slot, summed. */
    waitedMs: number
    /** Most slots held at once. */
    peak: number
    /** Most other checks seen wanting slots at once. */
    sharedWith: number
    /** Time spent waiting for other checks to finish work this one also owed. */
    claimWaitMs?: number
    /** Owed files another check proved for the same bytes while this one waited, so they did not run here. */
    sharedProofs?: number
  }
  /** Runner artifacts retained for diagnosis. */
  artifacts?: string[]
  suites?: SuiteSummary[]
}
