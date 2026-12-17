import type { MemoryBudget } from './coordination.ts'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { availableParallelism, freemem, homedir, totalmem } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { isAlive } from './coordination.ts'

const GIGABYTE = 1024 ** 3

/**
 * Where every agt process on this machine meets. Entries hold their owner's PID; an entry whose owner died is
 * free, so nothing has to be started, stopped or cleaned up.
 */
export function machineDir(
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): string {
  if (env.AGT_MACHINE_DIR) {
    return env.AGT_MACHINE_DIR
  }
  if (platform === 'win32') {
    return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'agt', 'machine')
  }
  return join(env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'agt', 'machine')
}

/** Workers for all checks on the machine together: a core left for the agents, memory left for the rest. */
export function machineSlots(
  budget: MemoryBudget,
  env: NodeJS.ProcessEnv = process.env,
  machine = { cores: availableParallelism(), memory: totalmem() },
): number {
  const fromEnv = Number(env.AGT_MACHINE_WORKERS)
  if (Number.isInteger(fromEnv) && fromEnv > 0) {
    return fromEnv
  }
  if (budget.machineWorkers !== undefined) {
    return Math.max(1, Math.floor(budget.machineWorkers))
  }
  const reserve = (budget.reserveGb ?? 4) * GIGABYTE
  const worker = (budget.workerGb ?? 2) * GIGABYTE
  return Math.max(1, Math.min(machine.cores - 1, Math.floor((machine.memory - reserve) / worker)))
}

export interface MachineStats {
  /** Slots on the machine. */
  slots: number
  /** Time this check's workers spent waiting for a slot, summed. */
  waitedMs: number
  /** Most slots this check held at once. */
  peak: number
  /** Most other checks seen wanting slots at once. */
  sharedWith: number
  /** Time spent waiting for other checks to finish work this one also owed. */
  claimWaitMs?: number
  /** Owed files another check proved for the same bytes while this one waited. */
  sharedProofs?: number
  /**
   * Why proofs another check wrote were not taken, by reason: `none`/`pending`/`failed` (nothing usable in the
   * ledger) or `assess:<kind>` (it does not hold for these bytes, with the assessment's first reason).
   */
  sharedRefused?: Record<string, number>
}

export interface MachineSessionOptions extends MemoryBudget {
  dir?: string
  slots?: number
  /** For tests: who this session is and how the machine looks. */
  pid?: number
  alive?: (pid: number) => boolean
  freeMemory?: () => number
  pollMs?: number
}

/**
 * One check's share of the machine's worker slots. A slot is `slots/<k>.lock` holding the PID; workers ask
 * for one before they start and give it back when their file finishes, so the budget holds live across every
 * check, not once per check.
 *
 * Fair share: while other checks want slots, a check holds at most its share of them; its first slot is
 * always granted as soon as one frees, so no check starves. Beyond the first, a slot is taken only while free
 * memory stays above the reserve plus one worker. Running workers are never stopped.
 */
export class MachineSession {
  readonly slots: number
  private readonly dir: string
  private readonly pid: number
  private readonly alive: (pid: number) => boolean
  private readonly freeMemory: () => number
  private readonly reserve: number
  private readonly worker: number
  private readonly pollMs: number
  private readonly held = new Set<number>()
  private readonly claims = new Set<string>()
  private waiting = 0
  private stats: MachineStats

  constructor(options: MachineSessionOptions = {}) {
    this.dir = options.dir ?? machineDir()
    this.slots = options.slots ?? machineSlots(options)
    this.pid = options.pid ?? process.pid
    this.alive = options.alive ?? isAlive
    this.freeMemory = options.freeMemory ?? freemem
    this.reserve = (options.reserveGb ?? 4) * GIGABYTE
    this.worker = (options.workerGb ?? 2) * GIGABYTE
    this.pollMs = options.pollMs ?? 100
    this.stats = { slots: this.slots, waitedMs: 0, peak: 0, sharedWith: 0 }
    mkdirSync(join(this.dir, 'slots'), { recursive: true })
    mkdirSync(join(this.dir, 'wanting'), { recursive: true })
    mkdirSync(join(this.dir, 'claims'), { recursive: true })
  }

  get report(): MachineStats {
    return {
      ...this.stats,
      ...(this.stats.sharedRefused && { sharedRefused: { ...this.stats.sharedRefused } }),
    }
  }

  noteSharedProofs(count: number): void {
    this.stats.sharedProofs = (this.stats.sharedProofs ?? 0) + count
  }

  noteSharedRefused(reason: string): void {
    const refused = (this.stats.sharedRefused ??= {})
    refused[reason] = (refused[reason] ?? 0) + 1
  }

  /** Resolves when one more worker of this check may start; the returned function gives the slot back. */
  async acquire(): Promise<() => void> {
    const started = performance.now()
    let delay = 10
    this.waiting++
    try {
      for (;;) {
        const slot = this.tryTake()
        if (slot !== undefined) {
          this.stats.waitedMs += performance.now() - started
          return () => this.give(slot)
        }
        this.markWanting(true)
        await sleep(delay)
        delay = Math.min(delay * 2, this.pollMs)
      }
    } finally {
      this.waiting--
      if (this.waiting === 0) {
        this.markWanting(false)
      }
    }
  }

  /** Gives back every slot and claim and withdraws from the machine. Safe to call more than once. */
  close(): void {
    for (const slot of [...this.held]) {
      this.give(slot)
    }
    this.releaseClaims()
    this.markWanting(false)
  }

  /**
   * Claims a unit of work (a test file on given bytes) for this check. False when another live check holds
   * it: that one is running the same work now. A claim only orders work; the ledger decides what holds.
   */
  claim(work: string): boolean {
    const path = this.claimPath(work)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(path, String(this.pid), { flag: 'wx' })
        this.claims.add(work)
        return true
      } catch {
        const owner = readPid(path)
        if (owner === this.pid) {
          this.claims.add(work)
          return true
        }
        if (owner === undefined ? ageMs(path) <= 5000 : this.alive(owner)) {
          return false
        }
        removeLock(path)
      }
    }
    return false
  }

  /** Whether another live check still holds this work. */
  heldByOther(work: string): boolean {
    const path = this.claimPath(work)
    const owner = readPid(path)
    if (owner === undefined) {
      return existsSync(path) && ageMs(path) <= 5000
    }
    return owner !== this.pid && this.alive(owner)
  }

  /** Resolves once no other live check holds any of `work`, or after `timeoutMs`. Returns the time waited. */
  async waitForOthers(work: readonly string[], timeoutMs: number): Promise<number> {
    const started = performance.now()
    let delay = 20
    while (work.some((unit) => this.heldByOther(unit)) && performance.now() - started < timeoutMs) {
      await sleep(delay)
      delay = Math.min(delay * 2, this.pollMs * 5)
    }
    const waited = performance.now() - started
    this.stats.claimWaitMs = (this.stats.claimWaitMs ?? 0) + waited
    return waited
  }

  releaseClaims(): void {
    for (const work of this.claims) {
      if (readPid(this.claimPath(work)) === this.pid) {
        removeLock(this.notePath(work))
        removeLock(this.proofPath(work))
        removeLock(this.claimPath(work))
      }
    }
    this.claims.clear()
  }

  /**
   * Tells checks waiting for a claimed unit of work how it ended, before this check's batch is over. Only
   * scheduling reads it: a waiter runs a file whose note says it did not pass at once, since a proof that
   * did not pass is never shared. Proofs themselves still come only from the ledger.
   */
  note(work: string, outcome: 'passed' | 'not-passed'): void {
    if (!this.claims.has(work)) {
      return
    }
    try {
      writeFileSync(this.notePath(work), outcome)
    } catch {}
  }

  /**
   * Publishes the proof a claimed file just earned, before this check's batch is over and so before the
   * batch could still be discarded (tree changed, unhandled error). Only scheduling reads it: a waiter that
   * finds it does not hold for its own bytes runs the file at once. Proofs are taken only from the ledger.
   */
  publish(work: string, proof: string): void {
    if (!this.claims.has(work)) {
      return
    }
    const path = this.proofPath(work)
    try {
      writeFileSync(`${path}.${this.pid}.tmp`, proof)
      renameSync(`${path}.${this.pid}.tmp`, path)
    } catch {
      removeLock(`${path}.${this.pid}.tmp`)
    }
  }

  /** The provisional proof another live check published for work it still holds. */
  provisional(work: string): string | undefined {
    if (!this.heldByOther(work)) {
      return undefined
    }
    try {
      return readFileSync(this.proofPath(work), 'utf8')
    } catch {
      return undefined
    }
  }

  /** The outcome another live check noted for work it still holds. */
  noteOf(work: string): 'passed' | 'not-passed' | undefined {
    if (!this.heldByOther(work)) {
      return undefined
    }
    try {
      const outcome = readFileSync(this.notePath(work), 'utf8')
      return outcome === 'passed' || outcome === 'not-passed' ? outcome : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Resolves with the units of `work` that need no more waiting: no other live check holds them, or the one
   * that does noted they did not pass, or `alsoReady` says so (the caller found the provisional proof does
   * not hold for its bytes). Resolves with all of them once `deadline` (a performance.now() time) is past.
   * The time spent counts as claimWaitMs.
   */
  async waitForAny(
    work: readonly string[],
    deadline: number,
    alsoReady: (work: string) => boolean = () => false,
  ): Promise<string[]> {
    const started = performance.now()
    let delay = 20
    let ready: string[] = []
    for (;;) {
      ready = work.filter(
        (unit) => !this.heldByOther(unit) || this.noteOf(unit) === 'not-passed' || alsoReady(unit),
      )
      if (ready.length > 0 || performance.now() >= deadline) {
        break
      }
      await sleep(delay)
      delay = Math.min(delay * 2, this.pollMs * 5)
    }
    this.stats.claimWaitMs = (this.stats.claimWaitMs ?? 0) + (performance.now() - started)
    return ready.length > 0 ? ready : [...work]
  }

  private claimPath(work: string): string {
    return join(this.dir, 'claims', `${work}.lock`)
  }

  private notePath(work: string): string {
    return join(this.dir, 'claims', `${work}.note`)
  }

  private proofPath(work: string): string {
    return join(this.dir, 'claims', `${work}.proof`)
  }

  private tryTake(): number | undefined {
    const owners = this.owners()
    const others = new Set(
      [...owners.values(), ...this.wanting()].filter((pid) => pid !== this.pid),
    )
    this.stats.sharedWith = Math.max(this.stats.sharedWith, others.size)
    if (this.held.size > 0) {
      const share = Math.ceil(this.slots / (others.size + 1))
      if (this.held.size >= share) {
        return undefined
      }
      if (this.freeMemory() - this.reserve < this.worker) {
        return undefined
      }
    }
    for (let slot = 0; slot < this.slots; slot++) {
      if (!owners.has(slot) && this.take(slot)) {
        this.held.add(slot)
        this.stats.peak = Math.max(this.stats.peak, this.held.size)
        return slot
      }
    }
    return undefined
  }

  private give(slot: number): void {
    // A slot whose lock could not be removed stays held: close() tries again.
    if (this.held.has(slot) && removeLock(this.slotPath(slot))) {
      this.held.delete(slot)
    }
  }

  private slotPath(slot: number): string {
    return join(this.dir, 'slots', `${slot}.lock`)
  }

  /** Live owners of slots in range, by slot. Clears slots whose owner died. */
  private owners(): Map<number, number> {
    const owners = new Map<number, number>()
    for (const name of safeList(join(this.dir, 'slots'))) {
      const slot = Number.parseInt(name, 10)
      if (!Number.isInteger(slot) || slot < 0 || slot >= this.slots) {
        continue
      }
      const owner = readPid(this.slotPath(slot))
      if (owner === undefined) {
        // Empty means being written right now, unless it stayed empty: then its writer died mid-way.
        if (ageMs(this.slotPath(slot)) > 5000) {
          removeLock(this.slotPath(slot))
        } else {
          owners.set(slot, -1)
        }
      } else if (owner === this.pid ? this.held.has(slot) : this.alive(owner)) {
        owners.set(slot, owner)
      } else {
        removeLock(this.slotPath(slot))
      }
    }
    return owners
  }

  private take(slot: number): boolean {
    try {
      writeFileSync(this.slotPath(slot), String(this.pid), { flag: 'wx' })
      return true
    } catch {
      return false
    }
  }

  private wanting(): number[] {
    const pids: number[] = []
    for (const name of safeList(join(this.dir, 'wanting'))) {
      const pid = Number(name)
      if (!Number.isInteger(pid) || pid <= 0) {
        continue
      }
      if (pid === this.pid || this.alive(pid)) {
        pids.push(pid)
      } else {
        removeLock(join(this.dir, 'wanting', name))
      }
    }
    return pids
  }

  private markWanting(on: boolean): void {
    const path = join(this.dir, 'wanting', String(this.pid))
    if (on) {
      // Advisory: a flag another check is reading right now can refuse the write on Windows.
      try {
        writeFileSync(path, '')
      } catch {}
    } else {
      removeLock(path)
    }
  }
}

const PAUSE = new Int32Array(new SharedArrayBuffer(4))

/**
 * Removes a lock file. On Windows, removing a file another process has open at that moment (a check reading
 * its owner) fails with EPERM/EACCES/EBUSY; the reader is done within milliseconds, so retry briefly. Never
 * throws: this runs inside Vitest's pool, where a throw becomes an unhandled error that discards the run.
 * False when the file is still there.
 */
export function removeLock(
  path: string,
  remove: (path: string) => void = (target) => rmSync(target, { force: true }),
): boolean {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      remove(path)
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') {
        return !existsSync(path)
      }
      Atomics.wait(PAUSE, 0, 0, Math.min(5 * (attempt + 1), 50))
    }
  }
  return false
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function ageMs(path: string): number {
  try {
    return Date.now() - statSync(path).mtimeMs
  } catch {
    return 0
  }
}

function readPid(path: string): number | undefined {
  try {
    const pid = Number(readFileSync(path, 'utf8'))
    return pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}
