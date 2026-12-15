import type { TestModuleObservation } from '../types/rpc'
import type { SerializedConfig } from './config'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __require = createRequire(import.meta.url)

type Sink = Set<string>

/**
 * Records what a test file depends on, from inside the worker that runs it: the functions V8 saw executing,
 * the files it read, the directories it listed, the environment it read and the processes it started.
 *
 * It only records. Nothing here may change what a test observes, except that V8 precise coverage makes
 * the run slower, so tests with tight timeouts can fail under observation.
 */
export interface Observer {
  takeObservation: () => Promise<TestModuleObservation>
  recordAssertions: (name: string, count: number) => void
  stop: () => Promise<void>
}

let current: Observer | undefined

export function getObserver(): Observer | undefined {
  return current
}

function normalizePath(value: unknown): string | null {
  try {
    let path: string
    if (value instanceof URL) {
      path = fileURLToPath(value)
    } else if (typeof value === 'string') {
      path = value.startsWith('file:') ? fileURLToPath(value) : value
    } else if (Buffer.isBuffer(value)) {
      path = value.toString()
    } else {
      return null
    }
    if (!path) {
      return null
    }
    const absolute = resolve(path).replaceAll('\\', '/')
    if (/\/(?:node_modules|\.git)(?:\/|$)/.test(absolute)) {
      return null
    }
    return absolute
  } catch {
    return null
  }
}

function wrapPathFunctions(target: Record<string, any>, names: string[], sink: () => Sink): void {
  for (const name of names) {
    const original = target[name]
    if (typeof original !== 'function') {
      continue
    }
    const wrapped = function (this: unknown, path: unknown, ...rest: unknown[]) {
      const normalized = normalizePath(path)
      if (normalized !== null) {
        sink().add(normalized)
      }
      return original.call(this, path, ...rest)
    }
    Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original))
    target[name] = wrapped
  }
}

function wrapProcessFunctions(target: Record<string, any>, sink: () => Sink): void {
  for (const name of [
    'spawn',
    'spawnSync',
    'exec',
    'execSync',
    'execFile',
    'execFileSync',
    'fork',
  ]) {
    const original = target[name]
    const wrapped = function (this: unknown, command: unknown, ...rest: unknown[]) {
      const args = Array.isArray(rest[0]) ? ` ${rest[0].join(' ')}` : ''
      sink().add(`${String(command)}${args}`.slice(0, 200))
      return original.call(this, command, ...rest)
    }
    Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original))
    target[name] = wrapped
  }
}

/** Code in a worker thread runs outside this isolate's coverage, so a worker is opaque like a process. */
function wrapWorker(target: Record<string, any>, sink: () => Sink): void {
  const Original = target.Worker
  if (typeof Original !== 'function') {
    return
  }
  target.Worker = class Worker extends Original {
    constructor(filename: unknown, ...rest: unknown[]) {
      sink().add(`worker_threads.Worker ${String(filename)}`.slice(0, 200))
      super(filename, ...rest)
    }
  }
}

let clockRead = false
/** Where repository code read the clock (`path:line`), so the readers can be pinned at their source. */
let clockSites = new Set<string>()
let clockCaptures = 0
/** Stack captures per test file; enough to find the call sites, cheap even when a loop reads the clock. */
const CLOCK_CAPTURES = 200
const CLOCK_SITES = 20

/** `file:///x/y.ts:1:2`, `/x/y.ts:1:2` or `C:\x\y.ts:1:2` at the end of a stack frame. */
const FRAME_PATH = /\(?((?:file:\/\/)?[^\s()]+?):(\d+):\d+\)?$/

/**
 * The wall clock is an input like a file: a test that compares against "now" can pass today and fail
 * tomorrow on the same bytes. Only reads made by repository code count; a library that checks expiry
 * internally does not make every test that uses it a clock reader.
 */
function noteClockRead(wrapper: Function): void {
  if (clockCaptures >= CLOCK_CAPTURES || clockSites.size >= CLOCK_SITES) {
    return
  }
  clockCaptures++
  // The stack starts at whoever called `Date`: the wrapper's own frames are left out.
  const holder: { stack?: string } = {}
  Error.captureStackTrace(holder, wrapper)
  for (const line of (holder.stack ?? '').split('\n').slice(1)) {
    const match = FRAME_PATH.exec(line.trim())
    const raw = match?.[1]
    if (!raw || raw.startsWith('node:')) {
      continue
    }
    const path = normalizePath(raw.startsWith('file:') ? new URL(raw) : raw)
    // The caller decides: repository code counts; a library or the runner itself (fake timers read the
    // real clock when they install) does not.
    if (path !== null && !path.includes('/vitest/dist/') && !path.includes('/packages/vitest/')) {
      clockRead = true
      clockSites.add(`${path}:${match[2]}`)
    }
    return
  }
}

function observeClock(): void {
  const RealDate = globalThis.Date
  const now = function now() {
    noteClockRead(now)
    return RealDate.now()
  }
  const traps: ProxyHandler<DateConstructor> = {
    construct(target, args, newTarget) {
      if (args.length === 0) {
        noteClockRead(traps.construct!)
      }
      return Reflect.construct(target, args, newTarget)
    },
    apply(target, self, args) {
      noteClockRead(traps.apply!)
      return Reflect.apply(target, self, args)
    },
    get(target, key, receiver) {
      return key === 'now' ? now : Reflect.get(target, key, receiver)
    },
  }
  globalThis.Date = new Proxy(RealDate, traps)
}

let reads: Sink = new Set()
let lists: Sink = new Set()
let writes: Sink = new Set()
let processes: Sink = new Set()
let envReads = new Map<string, string | null>()
let envWrites: Sink = new Set()
let hooksInstalled = false

/** Set by Vitest or derived from `.env` files, which count as global inputs, so they prove nothing here. */
const RUNNER_ENV =
  /^(?:VITEST(?:_.*)?|VITE_.*|NODE_ENV|TEST|DEV|PROD|MODE|BASE_URL|SSR|FORCE_COLOR|FORCE_TTY|NO_COLOR|NODE_OPTIONS|NODE_V8_COVERAGE)$/

function observeEnv(): void {
  const { createHash } = __require('node:crypto') as typeof import('node:crypto')
  // Copying the whole environment (`{ ...process.env }`, or `spawn` passing it to a child) reads every
  // variable, including ones that change on every session. That is not a dependency on each of them:
  // a test that starts a process is already proven only for the exact tree, so only direct reads count.
  let copying = false
  const note = (target: NodeJS.ProcessEnv, key: string | symbol) => {
    if (
      copying ||
      typeof key !== 'string' ||
      envReads.has(key) ||
      envWrites.has(key) ||
      RUNNER_ENV.test(key)
    ) {
      return
    }
    const value = target[key]
    envReads.set(key, value === undefined ? null : createHash('sha1').update(value).digest('hex'))
  }
  process.env = new Proxy(process.env, {
    get(target, key) {
      note(target, key)
      return Reflect.get(target, key)
    },
    has(target, key) {
      note(target, key)
      return Reflect.has(target, key)
    },
    ownKeys(target) {
      // A copy reads every key synchronously right after listing them; the flag ends with that turn.
      if (!copying) {
        copying = true
        queueMicrotask(() => {
          copying = false
        })
      }
      return Reflect.ownKeys(target)
    },
    set(target, key, value) {
      if (typeof key === 'string') {
        envWrites.add(key)
      }
      return Reflect.set(target, key, value)
    },
    deleteProperty(target, key) {
      if (typeof key === 'string') {
        envWrites.add(key)
      }
      return Reflect.deleteProperty(target, key)
    },
  })
}

/** Once per worker: with `isolate: false` a worker observes several runs and must not stack wrappers. */
function installHooks(): void {
  if (hooksInstalled) {
    return
  }
  hooksInstalled = true
  const fs: Record<string, any> = __require('node:fs')
  const childProcess: Record<string, any> = __require('node:child_process')
  const { syncBuiltinESMExports } = __require('node:module') as typeof import('node:module')
  wrapPathFunctions(
    fs,
    [
      'readFileSync',
      'readFile',
      'existsSync',
      'statSync',
      'lstatSync',
      'accessSync',
      'createReadStream',
    ],
    () => reads,
  )
  wrapPathFunctions(fs, ['readdirSync', 'readdir', 'opendirSync', 'opendir'], () => lists)
  wrapPathFunctions(fs.promises, ['readFile', 'stat', 'lstat', 'access'], () => reads)
  wrapPathFunctions(fs.promises, ['readdir', 'opendir'], () => lists)
  const writers = [
    'writeFile',
    'appendFile',
    'mkdir',
    'rm',
    'rmdir',
    'unlink',
    'rename',
    'copyFile',
  ]
  wrapPathFunctions(fs, [...writers, ...writers.map((name) => `${name}Sync`)], () => writes)
  wrapPathFunctions(fs.promises, writers, () => writes)
  wrapProcessFunctions(childProcess, () => processes)
  wrapWorker(__require('node:worker_threads'), () => processes)
  syncBuiltinESMExports()
  observeEnv()
  observeClock()
}

function scriptPath(url: string): string | null {
  if (!url || url.startsWith('node:')) {
    return null
  }
  const path = normalizePath(url.split('?')[0])
  return path === null || path.includes('/vitest/dist/') ? null : path
}

/**
 * Starts observing this worker. Returns `undefined` when the coverage provider owns the V8 profiler,
 * because `takePreciseCoverage` would reset its counters. The caller reports such files as unobserved.
 */
export async function startObserver(config: SerializedConfig): Promise<Observer | undefined> {
  if (config.coverage.enabled && config.coverage.provider === 'v8') {
    return undefined
  }

  const inspector: typeof import('node:inspector') = __require('node:inspector')
  let assertions: Record<string, number> = {}

  installHooks()

  const session = new inspector.Session()
  session.connect()
  const post = (method: string, params?: object) =>
    new Promise<any>((resolvePost, reject) => {
      session.post(method, params as any, (error: Error | null, result: unknown) =>
        error ? reject(error) : resolvePost(result),
      )
    })
  await post('Profiler.enable')
  await post('Profiler.startPreciseCoverage', { callCount: true, detailed: false })

  current = {
    async takeObservation() {
      const { result } = await post('Profiler.takePreciseCoverage')
      const functions: Record<string, string[]> = {}
      const observedFunctions: Record<string, string[]> = {}
      for (const script of result) {
        const path = scriptPath(script.url)
        if (path === null) {
          continue
        }
        const names = new Set(functions[path])
        const observed = new Set(observedFunctions[path])
        for (const fn of script.functions) {
          const range = fn.ranges[0]
          if (!fn.functionName || !range) {
            continue
          }
          observed.add(fn.functionName)
          if (range.count > 0) {
            names.add(fn.functionName)
          }
        }
        functions[path] = [...names]
        observedFunctions[path] = [...observed]
      }
      const observation: TestModuleObservation = {
        functions,
        observedFunctions,
        reads: [...reads],
        lists: [...lists],
        writes: [...writes],
        env: Object.fromEntries(envReads),
        processes: [...processes],
        clock: clockRead,
        clockSites: [...clockSites],
        assertions,
        isolated: config.isolate,
      }
      clockRead = false
      clockSites = new Set()
      clockCaptures = 0
      reads = new Set()
      lists = new Set()
      writes = new Set()
      processes = new Set()
      envReads = new Map()
      envWrites = new Set()
      assertions = {}
      return observation
    },
    recordAssertions(name, count) {
      assertions[name] = count
    },
    async stop() {
      current = undefined
      await post('Profiler.stopPreciseCoverage')
      session.disconnect()
    },
  }
  return current
}
