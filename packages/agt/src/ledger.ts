import type { TreeView } from './assess.ts'
import type { Evidence } from './types.ts'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'

function sha1(data: string | Buffer): string {
  return createHash('sha1').update(data).digest('hex')
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
}

const PAUSE = new Int32Array(new SharedArrayBuffer(4))

/** Writes through a rename, so a concurrent reader sees the old record or the new one, never half. */
function writeAtomic(path: string, data: string | Buffer): void {
  const temporary = `${path}.${randomUUID()}.tmp`
  writeFileSync(temporary, data)
  // On Windows a rename onto a file another process is replacing or reading at that moment fails with
  // EPERM/EACCES/EBUSY (checks in sibling worktrees share one ledger). The other writer is done within
  // milliseconds; retry briefly, then give up with the original error.
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temporary, path)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= 40 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) {
        rmSync(temporary, { force: true })
        throw error
      }
      Atomics.wait(PAUSE, 0, 0, Math.min(5 * (attempt + 1), 50))
    }
  }
}

/** What is known about a bundle of proofs imported from another machine. */
export interface BundleState {
  id: string
  producer: string
  importedAt: string
  records: number
  /**
   * Unaudited proofs are reused only alongside a re-run sample. Audited ones keep being sampled, more
   * lightly, by every check that reuses them. Revoked ones are never used again.
   */
  status: 'unaudited' | 'audited' | 'revoked'
  /** `sampled` and `checks` accumulate over every check that sampled the bundle. */
  audit?: { at: string; sampled: number; checks?: number; reason?: string }
}

export interface Repository {
  root: string
  store: string
}

export function openRepository(cwd: string): Repository {
  const root = git(cwd, 'rev-parse', '--show-toplevel').trim().replaceAll('\\', '/')
  const common = git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim()
  return { root, store: join(common, 'agt') }
}

export function cleanCommit(root: string): string {
  const commit = git(root, 'rev-parse', '--verify', 'HEAD').trim()
  if (
    git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none')
  ) {
    throw new Error('Shared checks require a clean Git checkout')
  }
  return commit
}

/** HEAD plus every uncommitted difference, by content. Same bytes, same state, in any worktree. */
/**
 * The working tree's state beyond HEAD: each path `git status` lists, with its status and a hash of its
 * bytes. Two captures name the paths that changed between them.
 */
export function captureStateEntries(root: string): {
  state: string
  head: string
  entries: Map<string, string>
} {
  const head = git(root, 'rev-parse', '--revs-only', 'HEAD').trim()
  const status = git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all')
  const hash = createHash('sha1').update(head)
  const entries = new Map<string, string>()
  for (const entry of status.split('\0').filter(Boolean).sort()) {
    const path = entry.slice(3)
    hash.update(entry.slice(0, 3)).update(path)
    let bytes: Buffer | string
    try {
      bytes = readFileSync(join(root, path))
    } catch {
      bytes = '\0absent'
    }
    hash.update(bytes)
    entries.set(path, `${entry.slice(0, 3)}${createHash('sha1').update(bytes).digest('hex')}`)
  }
  return { state: `st_${hash.digest('hex').slice(0, 20)}`, head, entries }
}

export function captureState(root: string): string {
  return captureStateEntries(root).state
}

/** Paths whose status or bytes differ between two captures of the same HEAD. */
export function changedPaths(before: Map<string, string>, after: Map<string, string>): Set<string> {
  const changed = new Set<string>()
  for (const [path, value] of after) {
    if (before.get(path) !== value) {
      changed.add(path)
    }
  }
  for (const path of before.keys()) {
    if (!after.has(path)) {
      changed.add(path)
    }
  }
  return changed
}

const GLOBAL_INPUT =
  /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|\.npmrc|\.nvmrc|\.node-version|(?:ts|js)config[^/]*\.json|\.env[^/]*|(?:vitest|vite)\.(?:config|workspace)\.[^/]+)$/

/** Vite writes a bundled config next to the config while loading it, and deletes it once loaded. */
const BUNDLED_CONFIG = /\.timestamp-[^/]*$/

const MANIFEST = /(?:^|\/)package\.json$/

/**
 * Fields of a package manifest that neither Node nor Vite reads to resolve or run a module: release commits
 * bump `version` in every package, and that alone must not owe every test. Code that reads one of them does
 * so through an observed import or file read, or through a config or global setup that loads the manifest;
 * those inputs are hashed whole.
 */
const MANIFEST_METADATA = [
  'version',
  'description',
  'keywords',
  'author',
  'contributors',
  'maintainers',
  'license',
  'repository',
  'homepage',
  'bugs',
  'funding',
  'scripts',
  'publishConfig',
  'files',
]

/**
 * Dependency ranges decide what an install puts in `node_modules`, which no hash here reads: the lockfile
 * stands for it. With a lockfile, a range that changes while the lockfile does not (a release bumping the
 * workspace's own packages) installs nothing new. Without one, the ranges are all there is.
 */
const MANIFEST_DEPENDENCIES = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'optionalDependencies',
]

const LOCKFILE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock)$/

/**
 * What of a manifest's bytes the environment depends on: all of it unless it parses as an object.
 * `locked`: the repository has a lockfile, which then stands for the dependency ranges.
 */
export function manifestForEnvironment(bytes: Buffer, locked = false): Buffer | string {
  try {
    const json: unknown = JSON.parse(bytes.toString('utf8'))
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      const fields = json as Record<string, unknown>
      for (const field of locked
        ? [...MANIFEST_METADATA, ...MANIFEST_DEPENDENCIES]
        : MANIFEST_METADATA) {
        delete fields[field]
      }
      return `manifest:${JSON.stringify(fields)}`
    }
  } catch {}
  return bytes
}

/** The repository's files that are environment for every test: lockfiles, manifests, configs. */
export function environmentFiles(root: string): string[] {
  return git(root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z')
    .split('\0')
    .filter((path) => GLOBAL_INPUT.test(path) && !BUNDLED_CONFIG.test(path))
}

/**
 * Inputs no observation can see, because Vite reads them outside any worker or the test inherits them.
 * A change owes everything this environment covers. The working directory is one: a test can pass from one
 * directory and fail from another. `extraFiles` are one project's own inputs (its global setup, the files
 * its config loads) and are hashed whole, manifests included; `listed` is `environmentFiles(root)`, to read
 * the listing once for many projects.
 */
export function environmentId(
  root: string,
  extraFiles: readonly string[] = [],
  directory = '',
  listed: readonly string[] = environmentFiles(root),
): string {
  // Older evidence could omit temp paths, unhandled errors or clock reads.
  const hash = createHash('sha1').update(
    `observer-v3 proof-v2 env-v2 ${process.version} ${process.platform} ${process.arch} ${directory}`,
  )
  const whole = new Set(extraFiles)
  const locked = listed.some((path) => LOCKFILE.test(path))
  for (const path of [...new Set([...listed, ...extraFiles])].sort()) {
    hash.update(path)
    try {
      // `resolve`, not `join`: an extra input outside the repository arrives as an absolute path.
      const bytes = readFileSync(resolve(root, path))
      hash.update(
        !whole.has(path) && MANIFEST.test(path) ? manifestForEnvironment(bytes, locked) : bytes,
      )
    } catch {
      hash.update('\0absent')
    }
  }
  return `env_${hash.digest('hex').slice(0, 20)}`
}

/** Reads the working tree once per run, so one check sees one set of bytes per file. */
export class WorkingTree implements TreeView {
  private texts = new Map<string, string | null>()
  private hashes = new Map<string, string | null>()
  private listings = new Map<string, string | null>()

  constructor(
    private root: string,
    private ledger: Ledger,
  ) {}

  private absolute(path: string) {
    return resolve(this.root, path)
  }

  hash(path: string): string | null {
    if (!this.hashes.has(path)) {
      try {
        this.hashes.set(path, sha1(readFileSync(this.absolute(path))))
      } catch {
        this.hashes.set(path, null)
      }
    }
    return this.hashes.get(path)!
  }

  listing(dir: string): string | null {
    if (!this.listings.has(dir)) {
      try {
        this.listings.set(dir, sha1(readdirSync(this.absolute(dir)).sort().join('\0')))
      } catch {
        this.listings.set(dir, null)
      }
    }
    return this.listings.get(dir)!
  }

  text(path: string): string | null {
    if (!this.texts.has(path)) {
      try {
        this.texts.set(path, readFileSync(this.absolute(path), 'utf8'))
      } catch {
        this.texts.set(path, null)
      }
    }
    return this.texts.get(path)!
  }

  blob(hash: string): string | null {
    return this.ledger.readBlob(hash)
  }

  env(name: string): string | null {
    const value = process.env[name]
    return value === undefined ? null : sha1(value)
  }
}

/**
 * One file per test and content-addressed blobs: concurrent sessions replace whole records
 * and never need a lock to stay correct.
 */
export class Ledger {
  private evidenceDir: string
  private alternateDir: string
  private bundleDir: string
  private blobDir: string

  /** Earlier passing proofs kept per test file, newest first. Enough for a few branches and reverts. */
  static readonly MAX_ALTERNATES = 8

  constructor(store: string) {
    this.evidenceDir = join(store, 'evidence')
    this.alternateDir = join(store, 'alternates')
    this.bundleDir = join(store, 'bundles')
    this.blobDir = join(store, 'blobs')
    mkdirSync(this.evidenceDir, { recursive: true })
    mkdirSync(this.blobDir, { recursive: true })
  }

  /**
   * Proofs a test file earned on other bytes. Evidence is addressed by content, so a proof from another
   * branch, or from before a revert, still holds wherever its dependencies hash the same.
   */
  alternates(id: string): Evidence[] {
    const dir = join(this.alternateDir, id)
    let files: string[]
    try {
      files = readdirSync(dir)
    } catch {
      return []
    }
    const out: Evidence[] = []
    for (const file of files.filter((name) => name.endsWith('.json'))) {
      try {
        out.push(JSON.parse(readFileSync(join(dir, file), 'utf8')) as Evidence)
      } catch {
        // Unreadable evidence proves nothing.
      }
    }
    return out.sort((a, b) => b.at.localeCompare(a.at))
  }

  keepAlternate(record: Evidence): void {
    const dir = join(this.alternateDir, record.id)
    mkdirSync(dir, { recursive: true })
    const json = JSON.stringify(record)
    writeAtomic(join(dir, `${sha1(json).slice(0, 20)}.json`), json)
    for (const extra of this.alternates(record.id).slice(Ledger.MAX_ALTERNATES)) {
      rmSync(join(dir, `${sha1(JSON.stringify(extra)).slice(0, 20)}.json`), { force: true })
    }
  }

  /** Every alternate in the ledger, for bundle export and revocation. */
  allAlternates(): Evidence[] {
    let ids: string[]
    try {
      ids = readdirSync(this.alternateDir)
    } catch {
      return []
    }
    return ids.flatMap((id) => this.alternates(id))
  }

  readBundle(id: string): BundleState | undefined {
    try {
      return JSON.parse(readFileSync(join(this.bundleDir, `${id}.json`), 'utf8')) as BundleState
    } catch {
      return undefined
    }
  }

  writeBundle(state: BundleState): void {
    mkdirSync(this.bundleDir, { recursive: true })
    writeAtomic(join(this.bundleDir, `${state.id}.json`), JSON.stringify(state))
  }

  /** Every bundle this ledger has imported, for the producer's reputation. */
  allBundles(): BundleState[] {
    let files: string[]
    try {
      files = readdirSync(this.bundleDir).filter((file) => file.endsWith('.json'))
    } catch {
      return []
    }
    return files.flatMap((file) => this.readBundle(file.slice(0, -'.json'.length)) ?? [])
  }

  /** Revokes a bundle: its proofs leave the ledger for good. */
  revokeBundle(state: BundleState, audit: NonNullable<BundleState['audit']>): void {
    this.writeBundle({ ...state, status: 'revoked', audit })
    for (const record of this.allAlternates()) {
      if (record.origin?.bundle === state.id) {
        this.dropAlternates(record.id, (alternate) => alternate.origin?.bundle === state.id)
      }
    }
  }

  /** Removes the alternates `superseded` returns true for. */
  dropAlternates(id: string, superseded: (record: Evidence) => boolean): void {
    const dir = join(this.alternateDir, id)
    for (const record of this.alternates(id)) {
      if (superseded(record)) {
        rmSync(join(dir, `${sha1(JSON.stringify(record)).slice(0, 20)}.json`), { force: true })
      }
    }
  }

  static evidenceId(project: string, test: string): string {
    return sha1(`${project}\0${test}`).slice(0, 20)
  }

  readAll(): Evidence[] {
    const out: Evidence[] = []
    for (const file of readdirSync(this.evidenceDir)) {
      if (!file.endsWith('.json')) {
        continue
      }
      try {
        out.push(JSON.parse(readFileSync(join(this.evidenceDir, file), 'utf8')) as Evidence)
      } catch {
        // Unreadable evidence proves nothing; the test simply counts as never run.
      }
    }
    return out
  }

  /** The latest record for one test file, as it is on disk now (another check may have just written it). */
  read(id: string): Evidence | undefined {
    try {
      return JSON.parse(readFileSync(join(this.evidenceDir, `${id}.json`), 'utf8')) as Evidence
    } catch {
      return undefined
    }
  }

  write(evidence: Evidence): void {
    writeAtomic(join(this.evidenceDir, `${evidence.id}.json`), JSON.stringify(evidence))
  }

  remove(id: string): void {
    rmSync(join(this.evidenceDir, `${id}.json`), { force: true })
    rmSync(join(this.alternateDir, id), { recursive: true, force: true })
  }

  /**
   * Per project, the files its global setup evaluated in the last run that observed it. They run in
   * the main process, outside any test's observation, so they count as environment inputs.
   */
  readGlobalSetupInputs(): Record<string, string[]> {
    try {
      const value = JSON.parse(
        readFileSync(join(this.evidenceDir, '..', 'global-setup.json'), 'utf8'),
      )
      return value && typeof value === 'object' ? value : {}
    } catch {
      return {}
    }
  }

  writeGlobalSetupInputs(inputs: Record<string, string[]>): void {
    writeAtomic(join(this.evidenceDir, '..', 'global-setup.json'), JSON.stringify(inputs))
  }

  storeBlob(hash: string, content: Buffer | string): void {
    const path = join(this.blobDir, hash)
    if (!existsSync(path)) {
      writeAtomic(path, content)
    }
  }

  readBlob(hash: string): string | null {
    try {
      return readFileSync(join(this.blobDir, hash), 'utf8')
    } catch {
      return null
    }
  }

  /** Blobs no evidence refers to can never be compared against again. */
  collectGarbage(): { removed: number; kept: number } {
    const live = new Set(
      this.readAll()
        .flatMap((record) => [record, ...this.alternates(record.id)])
        .flatMap((record) => Object.values(record.modules).map((module) => module.hash)),
    )
    let removed = 0
    let kept = 0
    for (const blob of readdirSync(this.blobDir)) {
      if (live.has(blob)) {
        kept++
      } else {
        rmSync(join(this.blobDir, blob), { force: true })
        removed++
      }
    }
    return { removed, kept }
  }
}

export { sha1 }
