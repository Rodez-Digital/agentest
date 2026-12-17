import type { Evidence, Failure } from '../src/types.ts'
import { describe, expect, test } from 'vitest'
import {
  buildVerdict,
  compareStrength,
  exitCode,
  failureGroup,
  formatVerdict,
  MAX_FAILURES,
  nextBaseline,
  nextSnapshots,
} from '../src/verdict.ts'

function evidence(extra: Partial<Evidence>): Evidence {
  return {
    schema: 1,
    id: 'e',
    test: 't.test.ts',
    project: '',
    outcome: 'passed',
    at: '',
    environment: '',
    state: '',
    processes: [],
    reads: {},
    lists: {},
    modules: {},
    env: {},
    assertions: {},
    baseline: {},
    snapshots: {},
    skipped: [],
    durationMs: 0,
    ...extra,
  }
}

const verdictOf = (input: Partial<Parameters<typeof buildVerdict>[0]>) =>
  buildVerdict({
    state: 'st',
    total: 3,
    ran: 1,
    reused: 2,
    failures: [],
    weakened: [],
    unproven: [],
    workers: 1,
    waitedMs: 0,
    durationMs: 10,
    ...input,
  })

const failure = (message: string): Failure => ({
  test: 't',
  testFile: 'a.test.ts',
  file: 'a.test.ts',
  message,
  group: failureGroup(message),
  suspects: [],
})

describe('strength', () => {
  test('rising assertions raise the baseline and a drop keeps it', () => {
    expect(nextBaseline({ a: 3 }, { a: 5, b: 1 })).toEqual({ a: 5, b: 1 })
    expect(nextBaseline({ a: 5 }, { a: 2 })).toEqual({ a: 5 })
  })

  test('a weakening survives a rerun, because the baseline does', () => {
    const first = evidence({ assertions: { a: 5 }, baseline: nextBaseline(undefined, { a: 5 }) })
    const weaker = evidence({
      assertions: { a: 1 },
      baseline: nextBaseline(first.baseline, { a: 1 }),
    })
    const rerun = evidence({
      assertions: { a: 1 },
      baseline: nextBaseline(weaker.baseline, { a: 1 }),
    })
    expect(compareStrength(rerun)).toEqual([
      { kind: 'assertions-dropped', file: 't.test.ts', test: 'a', from: 5, to: 1 },
    ])
  })

  test('reports a skipped test and a removed one', () => {
    const record = evidence({ baseline: { a: 1, b: 1 }, skipped: ['a'] })
    expect(compareStrength(record)).toEqual([
      { kind: 'test-skipped', file: 't.test.ts', test: 'a' },
      { kind: 'test-removed', file: 't.test.ts', test: 'b' },
    ])
  })

  test('a rewritten snapshot stays reported, because its first version stands', () => {
    const first = nextSnapshots(undefined, { 'a.snap': 'h1', 'data.json': 'x' })
    expect(first).toEqual({ 'a.snap': 'h1' })
    const rerun = nextSnapshots(first, { 'a.snap': 'h2' })
    expect(compareStrength(evidence({ snapshots: rerun, reads: { 'a.snap': 'h2' } }))).toEqual([
      { kind: 'snapshot-rewritten', file: 't.test.ts', snapshot: 'a.snap' },
    ])
  })

  test('a failing test is a failure, not a weakening', () => {
    expect(compareStrength(evidence({ outcome: 'failed', baseline: { a: 1 } }))).toEqual([])
  })
})

describe('verdict', () => {
  test('never says proven while anything is unproven or weakened', () => {
    expect(verdictOf({}).verdict).toBe('proven')
    expect(verdictOf({ unproven: [{ test: 'a', reason: 'r' }] }).verdict).toBe('unproven')
    expect(verdictOf({ weakened: [{ kind: 'test-file-deleted', file: 'a' }] }).verdict).toBe(
      'weakened',
    )
    expect(verdictOf({ failures: [failure('x')] }).verdict).toBe('failing')
  })

  test('exit codes keep the verdicts apart', () => {
    expect(
      ['proven', 'failing', 'unproven', 'weakened'].map((v) => exitCode(v as 'proven')),
    ).toEqual([0, 1, 2, 3])
  })

  test('a cap never hides a cause behind copies of another', () => {
    const copies = Array.from({ length: MAX_FAILURES + 5 }, (_, i) => ({
      ...failure(`expected ${i} to be 1`),
      testFile: `copy-${String(i).padStart(2, '0')}.test.ts`,
    }))
    const verdict = verdictOf({ failures: [...copies, failure('database refused')] })
    expect(verdict.failures).toHaveLength(MAX_FAILURES)
    expect(verdict.failures.map((item) => item.message)).toContain('database refused')
    expect(verdict.omittedFailures).toBe(6)
    // The cap is for reading; every failing file is still listed.
    expect(verdict.failingFiles).toEqual(['a.test.ts', ...copies.map((item) => item.testFile)])
  })

  test('groups by shape, so differing values are one cause', () => {
    expect(failureGroup('expected 1 to be "a"')).toBe(failureGroup('expected 22 to be "b"'))
    expect(failureGroup('expected 1 to be 2')).not.toBe(failureGroup('cannot read x'))
  })

  test('the text output names the suspect', () => {
    const verdict = verdictOf({
      failures: [
        { ...failure('boom'), suspects: [{ kind: 'function-changed', file: 'a.ts', name: 'f' }] },
      ],
    })
    expect(formatVerdict(verdict)).toContain('suspect: a.ts: f changed')
  })
})
