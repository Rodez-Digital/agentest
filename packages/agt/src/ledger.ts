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

/** Writes through a rename, so a concurrent reader sees the old record or the new one, never half. */
function writeAtomic(path: string, data: string | Buffer): void {
  const temporary = `${path}.${randomUUID()}.tmp`
  writeFileSync(temporary, data)
  renameSync(temporary, path)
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
export function captureState(root: string): string {
  const head = git(root, 'rev-parse', '--revs-only', 'HEAD').trim()
  const status = git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all')
  const hash = createHash('sha1').update(head)
  for (const entry of status.split('\0').filter(Boolean).sort()) {
    const path = entry.slice(3)
    hash.update(entry.slice(0, 3)).update(path)
    try {
      hash.update(readFileSync(join(root, path)))
    } catch {
      hash.update('\0absent')
    }
  }
  return `st_${hash.digest('hex').slice(0, 20)}`
}

const GLOBAL_INPUT =
  /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|\.npmrc|\.nvmrc|\.node-version|(?:ts|js)config[^/]*\.json|\.env[^/]*|(?:vitest|vite)\.(?:config|workspace)\.[^/]+)$/

/**
 * Inputs no observation can see, because Vite reads them outside any worker or the test inherits them.
 * A change owes everything. The working directory is one: a test can pass from one directory and fail
 * from another.
 */
export function environmentId(
  root: string,
  extraFiles: readonly string[] = [],
  directory = '',
): string {
  // Older evidence could omit temp paths or come from a run with unhandled errors.
  const hash = createHash('sha1').update(
    `observer-v2 proof-v2 ${process.version} ${process.platform} ${process.arch} ${directory}`,
  )
  const projectFiles = git(root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z')
    .split('\0')
    .filter((path) => GLOBAL_INPUT.test(path))
  for (const path of [...new Set([...projectFiles, ...extraFiles])].sort()) {
    hash.update(path)
    try {
      // `resolve`, not `join`: an extra input outside the repository arrives as an absolute path.
      hash.update(readFileSync(resolve(root, path)))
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
  private blobDir: string

  constructor(store: string) {
    this.evidenceDir = join(store, 'evidence')
    this.blobDir = join(store, 'blobs')
    mkdirSync(this.evidenceDir, { recursive: true })
    mkdirSync(this.blobDir, { recursive: true })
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

  write(evidence: Evidence): void {
    writeAtomic(join(this.evidenceDir, `${evidence.id}.json`), JSON.stringify(evidence))
  }

  remove(id: string): void {
    rmSync(join(this.evidenceDir, `${id}.json`), { force: true })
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
      this.readAll().flatMap((record) =>
        Object.values(record.modules).map((module) => module.hash),
      ),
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
