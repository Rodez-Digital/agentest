import type { Evidence } from '../src/types.ts'
import { expect, test } from 'vitest'
import { auditSampleSize, refutes, rollingSampleSize } from '../src/check.ts'

function record(extra: Partial<Evidence> = {}): Evidence {
  return {
    schema: 1,
    id: 'e',
    test: 't.test.ts',
    project: '',
    outcome: 'passed',
    at: '',
    environment: 'env',
    state: 'st',
    processes: [],
    reads: { 'data.json': 'h1' },
    lists: {},
    modules: { 'a.ts': { hash: 'h2', executed: [] } },
    env: {},
    assertions: {},
    baseline: {},
    snapshots: {},
    skipped: [],
    durationMs: 1,
    ...extra,
  }
}

test('the audit sample is at least three proofs, or 5% of the reused ones, never more than exist', () => {
  expect(auditSampleSize(1)).toBe(1)
  expect(auditSampleSize(10)).toBe(3)
  expect(auditSampleSize(1000)).toBe(50)
})

test('after its audit, a bundle is still sampled lightly by every check: 1%, at least one', () => {
  expect(rollingSampleSize(0)).toBe(0)
  expect(rollingSampleSize(1)).toBe(1)
  expect(rollingSampleSize(45)).toBe(1)
  expect(rollingSampleSize(852)).toBe(9)
})

test('a re-run refutes a proof that failed, or that omitted a dependency it has', () => {
  const claimed = record()
  expect(refutes(claimed, record())).toBeUndefined()
  expect(refutes(claimed, undefined)).toMatch(/did not produce a result/)
  expect(refutes(claimed, record({ outcome: 'failed' }))).toMatch(/failed on bytes/)
  for (const extra of [
    { modules: { ...claimed.modules, 'b.ts': { hash: 'h3', executed: [] } } },
    { reads: { ...claimed.reads, 'other.json': 'h4' } },
    { lists: { src: 'h5' } },
    { env: { API_URL: 'h6' } },
    { processes: ['git status'] },
  ]) {
    expect(refutes(claimed, record(extra))).toBeDefined()
  }
  // Claiming more than the run observed is conservative, not a lie.
  expect(
    refutes(record({ reads: { 'data.json': 'h1', 'x.json': 'h7' } }), record()),
  ).toBeUndefined()
})
