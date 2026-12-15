import type { SnapshotResult } from '@vitest/snapshot'
import type { FetchFunctionOptions, FetchResult } from 'vite/module-runner'
import type {
  BaselineData,
  CancelReason,
  File,
  TaskEventPack,
  TaskResultPack,
  TestArtifact,
  TestBenchmark,
} from '../runtime/runner/types'
import type { OTELCarrier } from '../utils/traces'
import type {
  AfterSuiteRunMeta,
  AsyncLeak,
  FetchCachedFileSystemResult,
  ResolveFunctionResult,
  UserConsoleLog,
} from './general'

/** What one test file was seen to depend on while it ran. Paths are absolute, with forward slashes. */
export interface TestModuleObservation {
  /** Every evaluated module, with the names of its functions that executed. */
  functions: Record<string, string[]>
  /** Named functions covered by the profiler, including zero calls. */
  observedFunctions?: Record<string, string[]>
  /** Files read or probed. */
  reads: string[]
  /** Directories listed. */
  lists: string[]
  /** Paths written or removed by the test itself, so they are its outputs rather than its inputs. */
  writes: string[]
  /** Environment variables read, by SHA-1 of the value (`null` when unset). Values never leave the worker. */
  env: Record<string, string | null>
  /** Processes started. What they read cannot be observed. */
  processes: string[]
  /** Repository code read the real wall clock (`Date.now()`, `new Date()`, `Date()`). */
  clock?: boolean
  /** Where repository code read it, as `absolute/path:line`; capped, so not every site. */
  clockSites?: string[]
  /** `expect` calls of the last attempt of each test that finished without throwing, by full name. */
  assertions: Record<string, number>
  /** False when modules were shared with other files, so loads by earlier files are not in `functions`. */
  isolated: boolean
}

export interface RuntimeRPC {
  fetch: (
    id: string,
    importer: string | undefined,
    environment: string,
    options?: FetchFunctionOptions,
    otelCarrier?: OTELCarrier,
  ) => Promise<FetchResult | FetchCachedFileSystemResult>
  resolve: (
    id: string,
    importer: string | undefined,
    environment: string,
  ) => Promise<ResolveFunctionResult | null>
  /**
   * Returns the modules of the given test files' import graphs that the server
   * has already processed, so a fresh worker can load them from disk without
   * paying a `fetch` round-trip per module.
   */
  fetchWarmModules: (
    environment: string,
    files: string[],
  ) => Promise<Record<string, FetchResult | FetchCachedFileSystemResult>>
  /**
   * Transforms the import graphs of the given test files ahead of the
   * worker's own fetches. Fired by vm pool workers before their environment
   * setup, so the server transforms modules while the worker is busy
   * importing its environment package.
   */
  prewarmModuleGraph: (environment: string, files: string[]) => Promise<void>
  transform: (id: string) => Promise<{ code?: string }>

  onUserConsoleLog: (log: UserConsoleLog) => void
  onUnhandledError: (err: unknown, type: string) => void
  onAsyncLeaks: (leak: AsyncLeak[]) => void
  onTestModuleDependencies: (filepath: string, dependencies: string[]) => void
  onTestModuleObservation: (filepath: string, observation: TestModuleObservation) => void
  onQueued: (file: File) => void
  onCollected: (files: File[]) => Promise<void>
  onAfterSuiteRun: (meta: AfterSuiteRunMeta) => void
  onTestBenchmark: (testId: string, bench: TestBenchmark) => void
  onTaskArtifactRecord: <Artifact extends TestArtifact>(
    testId: string,
    artifact: Artifact,
  ) => Promise<Artifact>
  onTaskUpdate: (pack: TaskResultPack[], events: TaskEventPack[]) => Promise<void>
  onCancel: (reason: CancelReason) => void
  getCountOfFailedTests: () => number

  snapshotSaved: (snapshot: SnapshotResult) => void
  resolveSnapshotPath: (testPath: string) => string

  readBenchmarkResult: (relativePath: string) => Promise<BaselineData | null>
  writeBenchmarkResult: (relativePath: string, data: BaselineData) => Promise<void>

  ensureModuleGraphEntry: (id: string, importer: string) => void
}

export interface RunnerRPC {
  onCancel: (reason: CancelReason) => void
}
