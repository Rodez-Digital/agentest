import type { Failure, Verdict } from '../src/types.ts'
import { describe, expect, test } from 'vitest'
import { workerBudget } from '../src/coordination.ts'
import { decideStop, editedFiles, patchedFiles, shouldCheck } from '../src/hooks.ts'

const GB = 1024 ** 3

function verdict(extra: Partial<Verdict>): Verdict {
  return {
    verdict: 'failing',
    state: 'st',
    tests: { total: 2, ran: 1, reused: 1 },
    failures: [],
    omittedFailures: 0,
    failingFiles: [],
    weakened: [],
    unproven: [],
    workers: 1,
    waitedMs: 0,
    durationMs: 1,
    ...extra,
  }
}

const failure = (extra: Partial<Failure>): Failure => ({
  test: 't',
  testFile: 'a.test.ts',
  file: 'a.test.ts',
  message: 'boom',
  group: 'g',
  suspects: [{ kind: 'function-changed', file: 'src/other.ts', name: 'f' }],
  ...extra,
})

const session = (files: string[], blockedOn: string[] = []) => ({
  files,
  lastState: null,
  blockedOn,
})

describe('ending a turn', () => {
  test('blocks on a failure caused by a file this session edited', () => {
    expect(decideStop(verdict({ failures: [failure({})] }), session(['src/other.ts'])).kind).toBe(
      'block',
    )
  })

  test('only informs about a failure from another session in a shared tree', () => {
    expect(decideStop(verdict({ failures: [failure({})] }), session(['src/mine.ts'])).kind).toBe(
      'message',
    )
  })

  test('a failure with no attribution is not hidden', () => {
    expect(
      decideStop(verdict({ failures: [failure({ suspects: [] })] }), session(['x.ts'])).kind,
    ).toBe('block')
  })

  test('blocks once per state, so a stop cannot loop', () => {
    const state = session(['src/other.ts'], ['st'])
    expect(decideStop(verdict({ failures: [failure({})] }), state).kind).toBe('message')
  })

  test('a weakening in a test this session edited blocks, and leaves accepting to the user', () => {
    const weakened = verdict({
      verdict: 'weakened',
      weakened: [{ kind: 'assertions-dropped', file: 'a.test.ts', test: 't', from: 2, to: 1 }],
    })
    const decision = decideStop(weakened, session(['a.test.ts']))
    expect(decision).toMatchObject({ kind: 'block' })
    expect(decision.kind === 'block' && decision.reason).toContain(
      'only they should run `agt accept`',
    )
  })

  test('unproven never blocks', () => {
    const unproven = verdict({ verdict: 'unproven', unproven: [{ test: 'a', reason: 'r' }] })
    expect(decideStop(unproven, session(['a']))).toMatchObject({ kind: 'message' })
  })

  test('proven says nothing', () => {
    expect(decideStop(verdict({ verdict: 'proven' }), session([]))).toEqual({ kind: 'none' })
  })
})

describe('whether a turn owes a check', () => {
  test('a turn that only read owes nothing', () => {
    expect(shouldCheck(session([]))).toBe(false)
  })

  test('an edit or a shell makes it worth checking', () => {
    expect(shouldCheck(session(['a.ts']))).toBe(true)
    expect(shouldCheck({ ...session([]), shell: true })).toBe(true)
  })
})

describe('edited files', () => {
  test('reads the documented tool fields', () => {
    expect(editedFiles({ tool_input: { file_path: 'a.ts' } })).toEqual(['a.ts'])
    expect(editedFiles({ tool_response: { filePath: 'b.ts' } })).toEqual(['b.ts'])
  })

  test('reads an apply_patch envelope', () => {
    expect(
      patchedFiles('*** Update File: a.ts\n+x\n*** Add File: b.ts\n*** Move to: c.ts'),
    ).toEqual(['a.ts', 'b.ts', 'c.ts'])
  })
})

describe('the worker budget', () => {
  test('shrinks with free memory and never reaches zero', () => {
    expect(workerBudget(8, { reserveGb: 4, workerGb: 2 }, 12 * GB)).toBe(4)
    expect(workerBudget(8, { reserveGb: 4, workerGb: 2 }, GB)).toBe(1)
  })

  test('keeps the project cap as the ceiling', () => {
    expect(workerBudget(3, { reserveGb: 4, workerGb: 2 }, 60 * GB)).toBe(3)
  })
})
