import type { TreeView } from '../src/assess.ts'
import type { Evidence } from '../src/types.ts'
import { expect, test } from 'vitest'
import { Assessor } from '../src/assess.ts'
import { alternateProof } from '../src/check.ts'

const tree = (files: Record<string, string>): TreeView => ({
  hash: (path) => (path in files ? `h:${files[path]}` : null),
  listing: () => null,
  text: (path) => files[path] ?? null,
  blob: () => null,
  env: () => null,
})

function record(bytes: string, extra: Partial<Evidence> = {}): Evidence {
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
    reads: { 'data.json': `h:${bytes}` },
    lists: {},
    modules: {},
    env: {},
    assertions: { t: 1 },
    baseline: { t: 1 },
    snapshots: {},
    skipped: [],
    durationMs: 1,
    ...extra,
  }
}

const assessor = new Assessor(tree({ 'data.json': 'X' }), 'env', 'st', [])

test('an earlier pass on these bytes proves the test when the latest record is about other bytes', () => {
  const head = record('Y', { baseline: { t: 3 } })
  const proof = alternateProof(head, assessor.assess(head), [record('X')], assessor)
  expect(proof?.reads).toEqual({ 'data.json': 'h:X' })
  expect(proof?.baseline).toEqual({ t: 3 }) // strength is judged against the latest history
})

test('an earlier pass never hides the latest failure or interruption on the same bytes', () => {
  for (const head of [record('X', { outcome: 'failed' }), record('X', { pending: true })]) {
    expect(alternateProof(head, assessor.assess(head), [record('X')], assessor)).toBeUndefined()
  }
})

test('only passing, settled alternates that hold for these bytes count', () => {
  const head = record('Y')
  const reasons = assessor.assess(head)
  for (const alternate of [
    record('Z'),
    record('X', { outcome: 'failed' }),
    record('X', { pending: true }),
    record('X', { environment: 'other' }),
  ]) {
    expect(alternateProof(head, reasons, [alternate], assessor)).toBeUndefined()
  }
})
