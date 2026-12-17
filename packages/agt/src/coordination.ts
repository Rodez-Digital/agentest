import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { freemem } from 'node:os'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const GIGABYTE = 1024 ** 3

export interface MemoryBudget {
  /** Memory left for everything else on the machine. */
  reserveGb?: number
  /** What one worker costs. Workers that import a whole app can cost more. */
  workerGb?: number
  /** Workers for every agt check on this machine together. Sized from cores and memory when absent. */
  machineWorkers?: number
}

/**
 * Fewer workers when the machine is tight, and never zero: a slow answer beats a refused run.
 * `configured` stays the ceiling, since a project may cap workers for reasons of its own.
 */
export function workerBudget(configured: number, budget: MemoryBudget, free = freemem()): number {
  const reserve = (budget.reserveGb ?? 4) * GIGABYTE
  const worker = (budget.workerGb ?? 2) * GIGABYTE
  return Math.max(1, Math.min(configured, Math.floor((free - reserve) / worker)))
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Takes `path` for this process if it is free or its owner died. Never blocks. */
export function tryLock(path: string): boolean {
  try {
    writeFileSync(path, String(process.pid), { flag: 'wx' })
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // Windows reports these while another handle is deleting the file.
    if (code === 'EPERM' || code === 'EACCES') {
      return false
    }
    if (code !== 'EEXIST') {
      throw error
    }
  }
  try {
    const owner = Number(readFileSync(path, 'utf8'))
    // A lock with no content is being written right now, so it counts as held.
    if (owner > 0 && !isAlive(owner)) {
      rmSync(path, { force: true })
    }
  } catch {
    // Released while looking at it; the next attempt takes it.
  }
  return false
}

/**
 * One check per worktree at a time. A session that waits is not wasting the wait: when it gets the lock it
 * reassesses, and everything the other session proved for these bytes is already in the ledger.
 */
export async function withWorktreeLock<T>(
  path: string,
  run: (waitedMs: number) => Promise<T>,
): Promise<T> {
  mkdirSync(dirname(path), { recursive: true })
  const started = performance.now()
  let delay = 50
  while (!tryLock(path)) {
    await sleep(delay)
    delay = Math.min(delay * 2, 1000)
  }
  try {
    return await run(performance.now() - started)
  } finally {
    rmSync(path, { force: true })
  }
}
