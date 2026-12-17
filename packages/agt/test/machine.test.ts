import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, test } from 'vitest'
import { MachineSession, machineSlots, removeLock } from '../src/machine.ts'

const GB = 1024 ** 3

function machine(slots: number, dead = new Set<number>()) {
  const dir = mkdtempSync(join(tmpdir(), 'agt-machine-'))
  const session = (pid: number, freeMemory = () => 64 * GB) =>
    new MachineSession({
      dir,
      slots,
      pid,
      alive: (owner) => !dead.has(owner),
      freeMemory,
      pollMs: 5,
    })
  const held = () => readdirSync(join(dir, 'slots')).length
  return { dir, session, held }
}

/** Whether a slot request is still waiting after a few polls. */
async function waits(request: Promise<unknown>): Promise<boolean> {
  return Promise.race([request.then(() => false), sleep(60).then(() => true)])
}

describe('the machine budget', () => {
  test('leaves a core and the memory reserve, and is never zero', () => {
    expect(machineSlots({}, {}, { cores: 24, memory: 64 * GB })).toBe(23)
    expect(machineSlots({}, {}, { cores: 24, memory: 8 * GB })).toBe(2)
    expect(machineSlots({}, {}, { cores: 1, memory: 2 * GB })).toBe(1)
    expect(machineSlots({ workerGb: 4 }, {}, { cores: 24, memory: 64 * GB })).toBe(15)
  })

  test('takes a configured size, and the environment over the config', () => {
    expect(machineSlots({ machineWorkers: 6 }, {}, { cores: 24, memory: 64 * GB })).toBe(6)
    expect(machineSlots({ machineWorkers: 6 }, { AGT_MACHINE_WORKERS: '3' })).toBe(3)
  })
})

describe('sharing worker slots between checks', () => {
  test('never holds more workers than slots across every check on the machine', async () => {
    const { session, held } = machine(3)
    const a = session(101)
    const b = session(202)
    const releases = await Promise.all([a.acquire(), a.acquire(), a.acquire()])
    expect(held()).toBe(3)

    const fourth = a.acquire()
    const other = b.acquire()
    expect(await waits(fourth)).toBe(true)
    expect(await waits(other)).toBe(true)
    expect(held()).toBe(3)

    releases[0]!()
    // The waiting check gets its first worker; the one already holding two is over its share of 3 / 2.
    const releaseOther = await other
    expect(await waits(fourth)).toBe(true)
    expect(held()).toBe(3)

    releaseOther()
    b.close()
    ;(await fourth)()
    a.close()
    expect(held()).toBe(0)
  })

  test('a check over its share waits while another wants slots, then grows back', async () => {
    const { session } = machine(4)
    const a = session(101)
    const b = session(202)
    const mine = await Promise.all([a.acquire(), a.acquire(), a.acquire(), a.acquire()])
    const theirs = b.acquire()
    mine[3]!()
    const theirFirst = await theirs
    mine[2]!()
    // a holds 2 = its share of 4 between two checks: a third waits even with a slot free.
    const third = a.acquire()
    expect(await waits(third)).toBe(true)
    theirFirst()
    b.close()
    ;(await third)()
    a.close()
  })

  test('beyond its first worker, a check waits while free memory is under the reserve', async () => {
    const { session } = machine(4)
    const tight = session(101, () => 5 * GB)
    const first = await tight.acquire()
    const second = tight.acquire()
    expect(await waits(second)).toBe(true)
    first()
    // Alone again, the next worker is a first worker: granted whatever the memory says.
    ;(await second)()
    tight.close()
  })

  test('one check at a time holds a unit of work, and waiting ends when it lets go', async () => {
    const { session } = machine(2)
    const a = session(101)
    const b = session(202)
    expect(a.claim('work-1')).toBe(true)
    expect(a.claim('work-1')).toBe(true)
    expect(b.claim('work-1')).toBe(false)
    expect(b.heldByOther('work-1')).toBe(true)
    expect(b.claim('work-2')).toBe(true)

    const waiting = b.waitForOthers(['work-1'], 5000)
    expect(await waits(waiting)).toBe(true)
    a.releaseClaims()
    await waiting
    expect(b.heldByOther('work-1')).toBe(false)
    expect(b.report.claimWaitMs).toBeGreaterThan(0)
    a.close()
    b.close()
  })

  test('work claimed by a process that died is free to take', () => {
    const { dir, session } = machine(1, new Set([999]))
    const live = session(101)
    writeFileSync(join(dir, 'claims', 'work-1.lock'), '999')
    expect(live.heldByOther('work-1')).toBe(false)
    expect(live.claim('work-1')).toBe(true)
    live.close()
  })

  test('a file the holder noted as not passing is ready at once; one that passed waits for the release', async () => {
    const { session } = machine(2)
    const a = session(101)
    const b = session(202)
    a.claim('work-pass')
    a.claim('work-fail')
    b.note('work-fail', 'not-passed') // not b's claim: ignored
    expect(b.noteOf('work-fail')).toBeUndefined()

    a.note('work-pass', 'passed')
    const waiting = b.waitForAny(['work-pass', 'work-fail'], performance.now() + 5000)
    expect(await waits(waiting)).toBe(true)
    a.note('work-fail', 'not-passed')
    expect(await waiting).toEqual(['work-fail'])

    const rest = b.waitForAny(['work-pass'], performance.now() + 5000)
    expect(await waits(rest)).toBe(true)
    a.releaseClaims()
    expect(await rest).toEqual(['work-pass'])
    // Releasing takes the notes with the claims: a later holder starts clean.
    a.claim('work-fail')
    expect(b.noteOf('work-fail')).toBeUndefined()
    a.close()
    b.close()
  })

  test('a provisional proof is readable by others only while its holder keeps the claim', async () => {
    const { session } = machine(2)
    const a = session(101)
    const b = session(202)
    a.claim('work-1')
    b.publish('work-1', '{"from":"b"}') // not b's claim: ignored
    expect(b.provisional('work-1')).toBeUndefined()
    a.publish('work-1', '{"from":"a"}')
    expect(b.provisional('work-1')).toBe('{"from":"a"}')
    expect(a.provisional('work-1')).toBeUndefined()

    // The caller decides from it that the work is ready before the holder lets go.
    const ready = b.waitForAny(
      ['work-1'],
      performance.now() + 5000,
      (unit) => b.provisional(unit) !== undefined,
    )
    expect(await ready).toEqual(['work-1'])

    a.releaseClaims()
    a.claim('work-1')
    expect(b.provisional('work-1')).toBeUndefined()
    a.close()
    b.close()
  })

  test('past the deadline every unit is ready', async () => {
    const { session } = machine(1)
    const a = session(101)
    const b = session(202)
    a.claim('work-1')
    expect(await b.waitForAny(['work-1'], performance.now() + 30)).toEqual(['work-1'])
    a.close()
    b.close()
  })

  test('waiting for work gives up at the timeout', async () => {
    const { session } = machine(1)
    const a = session(101)
    const b = session(202)
    a.claim('work-1')
    const waited = await b.waitForOthers(['work-1'], 50)
    expect(waited).toBeGreaterThanOrEqual(50)
    expect(b.heldByOther('work-1')).toBe(true)
    a.close()
    b.close()
  })

  test('slots and requests of a process that died are free', async () => {
    const dead = new Set([999])
    const { dir, session, held } = machine(1, dead)
    const live = session(101)
    writeFileSync(join(dir, 'slots', '0.lock'), '999')
    writeFileSync(join(dir, 'wanting', '999'), '')
    const release = await live.acquire()
    expect(held()).toBe(1)
    expect(live.report).toMatchObject({ slots: 1, peak: 1, sharedWith: 0 })
    release()
    live.close()
  })
})

describe('removing a lock another process has open (Windows)', () => {
  const busy = (times: number, code = 'EPERM') => {
    let calls = 0
    return (path: string) => {
      calls++
      if (calls <= times) {
        throw Object.assign(new Error(`${code}: ${path}`), { code })
      }
    }
  }

  test('retries until the reader lets go', () => {
    expect(removeLock(join(tmpdir(), 'agt-missing.lock'), busy(3))).toBe(true)
  })

  test('never throws, and says when the lock is still there', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agt-lock-'))
    const lock = join(dir, '0.lock')
    writeFileSync(lock, '1')
    expect(removeLock(lock, busy(1000))).toBe(false)
    expect(removeLock(lock, busy(1, 'EIO'))).toBe(false)
  })
})
