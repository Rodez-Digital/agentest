import type { TreeView } from '../src/assess.ts'
import type { Evidence } from '../src/types.ts'
import { describe, expect, test } from 'vitest'
import { Assessor } from '../src/assess.ts'
import { aliasesIn, diffModule, parseDeclarations } from '../src/declarations.ts'

function fakeTree(
  now: Record<string, string>,
  before: Record<string, string> = {},
  env: Record<string, string> = {},
): TreeView {
  return {
    hash: path => (path in now ? `h:${now[path]}` : null),
    listing: path => (path in now ? `l:${now[path]}` : null),
    text: path => now[path] ?? null,
    blob: hash => before[hash] ?? null,
    env: name => env[name] ?? null,
  }
}

function evidence(modules: Evidence['modules'], extra: Partial<Evidence> = {}): Evidence {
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
    reads: {},
    lists: {},
    modules,
    env: {},
    assertions: {},
    baseline: {},
    snapshots: {},
    skipped: [],
    durationMs: 1,
    ...extra,
  }
}

const dependency = (text: string, executed: string[] = []) => ({ hash: `h:${text}`, executed })
const blobs = (...texts: string[]) => Object.fromEntries(texts.map(text => [`h:${text}`, text]))

describe('a function change', () => {
  const before = 'export function a() { return 1 }\nexport function b() { return 2 }'
  const after = 'export function a() { return 1 }\nexport function b() { return 3 }'

  test('owes the test that executed it', () => {
    const tree = fakeTree({ 'm.ts': after }, blobs(before))
    const assessor = new Assessor(tree, 'env', 'st', ['m.ts'])
    expect(assessor.assess(evidence({ 'm.ts': dependency(before, ['b']) }))).toEqual([
      { kind: 'function-changed', file: 'm.ts', name: 'b' },
    ])
  })

  test('owes nothing to a test that loaded the module but never ran it', () => {
    const tree = fakeTree({ 'm.ts': after }, blobs(before))
    const assessor = new Assessor(tree, 'env', 'st', ['m.ts'])
    expect(assessor.assess(evidence({ 'm.ts': dependency(before, ['a']) }))).toEqual([])
  })

  test('matches V8 accessor names', () => {
    const was = 'export class C { get x() { return 1 } }'
    const now = 'export class C { get x() { return 2 } }'
    const tree = fakeTree({ 'm.ts': now }, blobs(was))
    const assessor = new Assessor(tree, 'env', 'st', ['m.ts'])
    expect(assessor.assess(evidence({ 'm.ts': dependency(was, ['get x']) }))).toEqual([
      { kind: 'function-changed', file: 'm.ts', name: 'x' },
    ])
  })
})

describe('a data change in a hub module', () => {
  const before = 'export const KEYS = ["a"]\nexport function keys() { return KEYS }\nexport function other() { return 1 }'
  const after = 'export const KEYS = ["a", "b"]\nexport function keys() { return KEYS }\nexport function other() { return 1 }'

  test('owes only tests that executed something reading it', () => {
    const tree = fakeTree({ 'hub.ts': after }, blobs(before))
    const assessor = new Assessor(tree, 'env', 'st', ['hub.ts'])
    expect(assessor.assess(evidence({ 'hub.ts': dependency(before, ['keys']) }))).toEqual([
      { kind: 'function-changed', file: 'hub.ts', name: 'keys' },
    ])
    expect(assessor.assess(evidence({ 'hub.ts': dependency(before, ['other']) }))).toEqual([])
  })

  test('follows the binding into another module, through an alias', () => {
    const importer = 'import { KEYS as K } from "./hub"\nexport function read() { return K }\nexport function idle() {}'
    const barrelFree = fakeTree({ 'hub.ts': after, 'use.ts': importer }, blobs(before))
    const assessor = new Assessor(barrelFree, 'env', 'st', ['hub.ts', 'use.ts'])
    const modules = (executed: string[]) => ({
      'hub.ts': dependency(before),
      'use.ts': { hash: `h:${importer}`, executed },
    })
    expect(assessor.assess(evidence(modules(['read'])))).toEqual([
      { kind: 'binding-used', file: 'hub.ts', name: 'read', usedIn: 'use.ts' },
    ])
    expect(assessor.assess(evidence(modules(['idle'])))).toEqual([])
  })
})

describe('code that runs at load', () => {
  test('a changed statement owes every test that loads the module', () => {
    const before = 'export function a() {}\nsetup(1)'
    const after = 'export function a() {}\nsetup(2)'
    const tree = fakeTree({ 'm.ts': after }, blobs(before))
    const assessor = new Assessor(tree, 'env', 'st', ['m.ts'])
    expect(assessor.assess(evidence({ 'm.ts': dependency(before) }))).toMatchObject([
      { kind: 'module-changed', file: 'm.ts' },
    ])
  })

  test('a changed computed value keeps selection narrow but owes one load probe', () => {
    const before = 'export const LIMIT = compute(1)\nexport function a() { return LIMIT }\nexport function b() {}'
    const after = 'export const LIMIT = compute(2)\nexport function a() { return LIMIT }\nexport function b() {}'
    const tree = fakeTree({ 'm.ts': after }, blobs(before))
    const assessor = new Assessor(tree, 'env', 'st', ['m.ts'])
    const slow = evidence({ 'm.ts': dependency(before, ['b']) }, { id: 'slow', durationMs: 90 })
    const fast = evidence({ 'm.ts': dependency(before, ['b']) }, { id: 'fast', durationMs: 5 })
    expect(assessor.assess(slow)).toEqual([])
    expect(assessor.assess(fast)).toEqual([])
    expect([...assessor.loadProbes(new Set()).keys()]).toEqual(['fast'])
  })

  test('needs no probe when an owed test already loads the module', () => {
    const before = 'export const LIMIT = compute(1)\nexport function b() {}'
    const after = 'export const LIMIT = compute(2)\nexport function b() {}'
    const tree = fakeTree({ 'm.ts': after }, blobs(before))
    const assessor = new Assessor(tree, 'env', 'st', ['m.ts'])
    const record = evidence({ 'm.ts': dependency(before, ['b']) }, { id: 'owed' })
    assessor.assess(record)
    expect(assessor.loadProbes(new Set(['owed'])).size).toBe(0)
  })

  test('a literal value cannot break the load, so it owes no probe', () => {
    const before = 'export const N = 1\nexport function b() {}'
    const after = 'export const N = 2\nexport function b() {}'
    const tree = fakeTree({ 'm.ts': after }, blobs(before))
    const assessor = new Assessor(tree, 'env', 'st', ['m.ts'])
    assessor.assess(evidence({ 'm.ts': dependency(before, ['b']) }))
    expect(assessor.loadProbes(new Set()).size).toBe(0)
  })
})

describe('what cannot be reasoned about stays conservative', () => {
  test('a module whose previous content was not recorded', () => {
    const tree = fakeTree({ 'm.ts': 'new' })
    const assessor = new Assessor(tree, 'env', 'st', ['m.ts'])
    expect(assessor.assess(evidence({ 'm.ts': dependency('old') }))).toEqual([
      { kind: 'module-changed', file: 'm.ts', detail: 'previous content is not recorded' },
    ])
  })

  test('a changed file a test imports that is not source', () => {
    const tree = fakeTree({ 'data.json': '{"a":2}' })
    const assessor = new Assessor(tree, 'env', 'st', ['data.json'])
    expect(assessor.assess(evidence({ 'data.json': dependency('{"a":1}') }))).toMatchObject([
      { kind: 'module-changed', file: 'data.json' },
    ])
  })

  test('an opaque test is proven only for the whole tree it ran on', () => {
    const tree = fakeTree({})
    const record = evidence({}, { processes: ['git ls-files'], state: 'st-old' })
    expect(new Assessor(tree, 'env', 'st-old', []).assess(record)).toEqual([])
    expect(new Assessor(tree, 'env', 'st-new', []).assess(record)).toEqual([
      { kind: 'opaque-tree-changed', process: 'git ls-files' },
    ])
  })

  test('a different environment invalidates everything', () => {
    expect(new Assessor(fakeTree({}), 'env-2', 'st', []).assess(evidence({}))).toEqual([
      { kind: 'environment-changed' },
    ])
  })

  test('a failed test stays owed even when nothing changed', () => {
    const record = evidence({}, { outcome: 'failed' })
    expect(new Assessor(fakeTree({}), 'env', 'st', []).assess(record)).toEqual([{ kind: 'failed-last-run' }])
  })

  test('an environment variable a test read is compared by hash', () => {
    const record = evidence({}, { env: { API_URL: 'old', UNSET: null } })
    const tree = fakeTree({}, {}, { API_URL: 'new' })
    expect(new Assessor(tree, 'env', 'st', []).assess(record)).toEqual([
      { kind: 'env-changed', name: 'API_URL' },
    ])
  })

  test('files read and directories listed are compared by content', () => {
    const tree = fakeTree({ 'a.json': 'new', 'dir': 'new' })
    const record = evidence({}, { reads: { 'a.json': 'h:old', 'gone.txt': null }, lists: { dir: 'l:old' } })
    expect(new Assessor(tree, 'env', 'st', []).assess(record)).toEqual([
      { kind: 'read-changed', file: 'a.json' },
      { kind: 'listing-changed', dir: 'dir' },
    ])
  })
})

describe('declarations', () => {
  test('erases types, so a type-only change owes nothing', () => {
    const change = diffModule(
      parseDeclarations('export type A = string\nexport function f() {}', 'm.ts'),
      parseDeclarations('export type A = number\nexport function f() {}', 'm.ts'),
    )
    expect(change.affected.size).toBe(0)
    expect(change.loadTime).toBe(null)
  })

  test('a default export of an affected binding runs at load', () => {
    const change = diffModule(
      parseDeclarations('const a = 1\nexport default a', 'm.ts'),
      parseDeclarations('const a = 2\nexport default a', 'm.ts'),
    )
    expect(change.loadTime).toBe('export default a')
  })

  test('reads aliases of tracked names only', () => {
    expect(aliasesIn('export { a as b, c as d } from "./x"', new Set(['a']))).toEqual(['b'])
  })
})
