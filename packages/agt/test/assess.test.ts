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
    hash: (path) => (path in now ? `h:${now[path]}` : null),
    listing: (path) => (path in now ? `l:${now[path]}` : null),
    text: (path) => now[path] ?? null,
    blob: (hash) => before[hash] ?? null,
    env: (name) => env[name] ?? null,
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
const blobs = (...texts: string[]) => Object.fromEntries(texts.map((text) => [`h:${text}`, text]))

describe('a private literal behind a registered callback', () => {
  const before = 'const WIDTH = 1000\nexport function resize() { return WIDTH }'
  const after = before.replace('1000', '900')
  const registry = `
    import { resize } from './image'
    export function register(add: (callback: () => number) => void) { add(() => resize()) }
  `
  const assess = (
    previous: string,
    current: string,
    observedFunctions?: string[],
    executed: string[] = [],
  ) => {
    const tree = fakeTree({ 'image.ts': current, 'registry.ts': registry }, blobs(previous))
    const assessor = new Assessor(tree, 'env', 'st', ['image.ts', 'registry.ts'])
    return assessor.assess(
      evidence({
        'image.ts': { ...dependency(previous, executed), observedFunctions },
        'registry.ts': dependency(registry, ['register']),
      }),
    )
  }

  test('reuses evidence for registration and explains an actual invocation', () => {
    expect(assess(before, after, ['resize'])).toEqual([])
    expect(assess(before, after, ['resize'], ['resize'])).toEqual([
      {
        kind: 'dependency-path',
        path: [
          { file: 'image.ts', kind: 'change', symbol: 'WIDTH' },
          { file: 'image.ts', kind: 'execution', symbol: 'resize' },
          { file: 't.test.ts', kind: 'test' },
        ],
      },
    ])
  })

  test('keeps the conservative route when coverage lacks the function', () => {
    for (const observed of [undefined, []]) {
      expect(assess(before, after, observed)).toMatchObject([{ kind: 'dependency-path' }])
    }
  })

  test('keeps checking when the scope or evaluation of the literal can change', () => {
    for (const source of [
      `export ${before}`,
      `${before}\nexport { WIDTH }`,
      `${before}\nexport const layout = { width: WIDTH }`,
      `${before}\nexport function read() { return eval('WIDTH') }`,
      `${before}\nexport const callback = () => WIDTH`,
      // Readers outside a named function body: a default parameter, a class field, a getter, a block.
      `const WIDTH = 1000\nexport function resize(width = WIDTH) { return width }`,
      `${before}\nexport class Box { width = WIDTH }`,
      `${before}\nexport const box = { get width() { return WIDTH } }`,
      `${before}\nif (globalThis.wide) { globalThis.width = WIDTH }`,
    ]) {
      expect(assess(source, source.replace('1000', '900'), ['resize'])).not.toEqual([])
    }
  })

  test('applies only when the literal is the one byte that changed', () => {
    expect(assess(before, `// tuned\n${after}`, ['resize'])).not.toEqual([])
    const both = `const WIDTH = 1000\nconst HEIGHT = Math.max(1, 2)\nexport function resize() { return WIDTH + HEIGHT }`
    expect(
      assess(both, both.replace('1000', '900').replace('Math.max(1, 2)', 'Math.max(1, 3)'), [
        'resize',
      ]),
    ).not.toEqual([])
  })

  test('applies only to modules, whose top-level bindings stay private', () => {
    const script = 'const WIDTH = 1000\nfunction resize() { return WIDTH }'
    expect(assess(script, script.replace('1000', '900'), ['resize'])).not.toEqual([])
  })

  test('needs coverage of every reader, not just one', () => {
    const two = `${before}\nexport function scale() { return WIDTH * 2 }`
    expect(assess(two, two.replace('1000', '900'), ['resize'])).not.toEqual([])
    expect(assess(two, two.replace('1000', '900'), ['resize', 'scale'])).toEqual([])
  })
})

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
  const before =
    'export const KEYS = ["a"]\nexport function keys() { return KEYS }\nexport function other() { return 1 }'
  const after =
    'export const KEYS = ["a", "b"]\nexport function keys() { return KEYS }\nexport function other() { return 1 }'

  test('owes only tests that executed something reading it', () => {
    const tree = fakeTree({ 'hub.ts': after }, blobs(before))
    const assessor = new Assessor(tree, 'env', 'st', ['hub.ts'])
    expect(assessor.assess(evidence({ 'hub.ts': dependency(before, ['keys']) }))).toEqual([
      { kind: 'function-changed', file: 'hub.ts', name: 'keys' },
    ])
    expect(assessor.assess(evidence({ 'hub.ts': dependency(before, ['other']) }))).toEqual([])
  })

  test('follows the binding into another module, through an alias', () => {
    const importer =
      'import { KEYS as K } from "./hub"\nexport function read() { return K }\nexport function idle() {}'
    const barrelFree = fakeTree({ 'hub.ts': after, 'use.ts': importer }, blobs(before))
    const assessor = new Assessor(barrelFree, 'env', 'st', ['hub.ts', 'use.ts'])
    const modules = (executed: string[]) => ({
      'hub.ts': dependency(before),
      'use.ts': { hash: `h:${importer}`, executed },
    })
    expect(assessor.assess(evidence(modules(['read'])))).toMatchObject([
      {
        kind: 'dependency-path',
        path: [
          { file: 'hub.ts', symbol: 'KEYS' },
          { file: 'use.ts', symbol: 'K' },
          { file: 'use.ts', symbol: 'read' },
          { file: 't.test.ts', kind: 'test' },
        ],
      },
    ])
    expect(assessor.assess(evidence(modules(['idle'])))).toEqual([])
  })

  test('tracks computed namespace access through a barrel without owing the neighboring function', () => {
    const originBefore = 'export const RATE = 1'
    const originAfter = 'export const RATE = 2'
    const barrel = 'export * as pricing from "./rates"'
    const consumer = `
      import { pricing as table } from "./index"
      export function quote(key: string) { return table[key] }
      export function unrelated() { return 7 }
    `
    const tree = fakeTree(
      { 'rates.ts': originAfter, 'index.ts': barrel, 'quote.ts': consumer },
      blobs(originBefore),
    )
    const assessor = new Assessor(tree, 'env', 'st', ['rates.ts', 'index.ts', 'quote.ts'])
    const evidenceFor = (executed: string) =>
      evidence(
        {
          'rates.ts': dependency(originBefore),
          'index.ts': dependency(barrel),
          'quote.ts': dependency(consumer, [executed]),
        },
        { test: `${executed}.test.ts` },
      )
    expect(assessor.assess(evidenceFor('quote'))).toMatchObject([
      {
        kind: 'dependency-path',
        path: [
          { file: 'rates.ts', symbol: 'RATE' },
          { file: 'index.ts', symbol: 'pricing' },
          { file: 'quote.ts', symbol: 'table' },
          { file: 'quote.ts', symbol: 'quote' },
          { file: 'quote.test.ts', kind: 'test' },
        ],
      },
    ])
    expect(assessor.assess(evidenceFor('unrelated'))).toEqual([])
  })

  test('uses previous source to explain removal even when a barrel was rewired', () => {
    const source = 'export const RATE = 1'
    const priorBarrel = 'export * as pricing from "./rates"'
    const currentBarrel = 'export * as pricing from "./replacement"'
    const consumer =
      'import { pricing as table } from "./index"\nexport function quote(key: string) { return table[key] }'
    const tree = fakeTree(
      { 'index.ts': currentBarrel, 'quote.ts': consumer, 'replacement.ts': source },
      blobs(source, priorBarrel, consumer),
    )
    const assessor = new Assessor(tree, 'env', 'st', ['rates.ts', 'index.ts', 'quote.ts'])
    const result = assessor.assess(
      evidence({
        'rates.ts': dependency(source),
        'index.ts': dependency(priorBarrel),
        'quote.ts': dependency(consumer, ['quote']),
      }),
    )
    expect(result).toEqual(
      expect.arrayContaining([
        { kind: 'module-removed', file: 'rates.ts' },
        expect.objectContaining({
          kind: 'dependency-path',
          snapshot: 'before',
          path: [
            { file: 'rates.ts', symbol: 'RATE', kind: 'change' },
            { file: 'index.ts', symbol: 'pricing', kind: 'export' },
            { file: 'quote.ts', symbol: 'table', kind: 'import' },
            { file: 'quote.ts', symbol: 'quote', kind: 'execution' },
            { file: 't.test.ts', kind: 'test' },
          ],
        }),
      ]),
    )
  })

  test('selects a consumer of a removed namespace export through the previous graph', () => {
    const previous = 'export const RATE = 1\nexport const OTHER = 0'
    const current = 'export const OTHER = 0'
    const consumer =
      'import * as table from "./rates"\nexport function quote(key: string) { return table[key] }'
    const tree = fakeTree({ 'rates.ts': current, 'quote.ts': consumer }, blobs(previous, consumer))
    const assessor = new Assessor(tree, 'env', 'st', ['rates.ts', 'quote.ts'])
    expect(
      assessor.assess(
        evidence({
          'rates.ts': dependency(previous),
          'quote.ts': dependency(consumer, ['quote']),
        }),
      ),
    ).toMatchObject([{ kind: 'dependency-path', snapshot: 'before' }])
  })
})

describe('the wall clock', () => {
  const at = (day: string) => ({ ...fakeTree({}), day: () => day })
  test('a proof that read the clock expires with its day; one that did not never does', () => {
    const read = evidence({}, { clock: '2026-12-15' })
    expect(new Assessor(at('2026-12-15'), 'env', 'st', []).assess(read)).toEqual([])
    expect(new Assessor(at('2026-12-16'), 'env', 'st', []).assess(read)).toEqual([
      { kind: 'clock-changed', day: '2026-12-15' },
    ])
    expect(new Assessor(at('2026-12-16'), 'env', 'st', []).assess(evidence({}))).toEqual([])
  })
})

describe('code that runs at load', () => {
  test('owes tests that load a class whose base class changed', () => {
    const before = `
      class Standard { total() { return 1 } }
      class Discounted { total() { return 2 } }
      export class Checkout extends Standard {}
    `
    const after = before.replace('extends Standard', 'extends Discounted')
    const tree = fakeTree({ 'checkout.ts': after }, blobs(before))
    const assessor = new Assessor(tree, 'env', 'st', ['checkout.ts'])
    expect(
      assessor.assess(evidence({ 'checkout.ts': dependency(before, ['total']) })),
    ).toMatchObject([{ kind: 'module-changed', file: 'checkout.ts' }])
  })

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
    const before =
      'export const LIMIT = compute(1)\nexport function a() { return LIMIT }\nexport function b() {}'
    const after =
      'export const LIMIT = compute(2)\nexport function a() { return LIMIT }\nexport function b() {}'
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

  test('needs no probe when a proof that holds loaded the module at these bytes', () => {
    const before = 'export const LIMIT = compute(1)\nexport function b() {}'
    const after = 'export const LIMIT = compute(2)\nexport function b() {}'
    const tree = fakeTree({ 'm.ts': after }, blobs(before))
    const assessor = new Assessor(tree, 'env', 'st', ['m.ts'])
    assessor.assess(evidence({ 'm.ts': dependency(before, ['b']) }, { id: 'stale' }))
    assessor.noteProof(evidence({ 'm.ts': dependency(after, ['b']) }, { id: 'current' }))
    expect(assessor.loadProbes(new Set()).size).toBe(0)
  })

  test('a record withdrawn in favour of another proof registers no probe', () => {
    const before = 'export const LIMIT = compute(1)\nexport function b() {}'
    const after = 'export const LIMIT = compute(2)\nexport function b() {}'
    const tree = fakeTree({ 'm.ts': after }, blobs(before))
    const assessor = new Assessor(tree, 'env', 'st', ['m.ts'])
    const stale = evidence({ 'm.ts': dependency(before, ['b']) }, { id: 'stale' })
    assessor.assess(stale)
    assessor.forget(stale)
    expect(assessor.loadProbes(new Set()).size).toBe(0)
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
    expect(new Assessor(fakeTree({}), 'env', 'st', []).assess(record)).toEqual([
      { kind: 'failed-last-run' },
    ])
  })

  test('an environment variable a test read is compared by hash', () => {
    const record = evidence({}, { env: { API_URL: 'old', UNSET: null } })
    const tree = fakeTree({}, {}, { API_URL: 'new' })
    expect(new Assessor(tree, 'env', 'st', []).assess(record)).toEqual([
      { kind: 'env-changed', name: 'API_URL' },
    ])
  })

  test('files read and directories listed are compared by content', () => {
    const tree = fakeTree({ 'a.json': 'new', dir: 'new' })
    const record = evidence(
      {},
      { reads: { 'a.json': 'h:old', 'gone.txt': null }, lists: { dir: 'l:old' } },
    )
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

describe('evidence that arrives after planning (another check proved it)', () => {
  // The test reads an exported constant whose value differs here: planning saw no evidence, so the
  // assessor knew none of these modules.
  const before = 'export const value = 1\n'
  const after = 'export const value = 2\n'
  const testFile =
    "import { value } from './dep'\nimport { expect, test } from 'vitest'\ntest('t', () => expect(value).toBeGreaterThan(0))\n"
  const shared = evidence(
    { 'dep.ts': dependency(before), 't.test.ts': dependency(testFile) },
    { test: 't.test.ts' },
  )
  const tree = () => fakeTree({ 'dep.ts': after, 't.test.ts': testFile }, blobs(before))

  test('owes the test once its modules are included', () => {
    const assessor = new Assessor(tree(), 'env', 'st', [])
    assessor.include(Object.keys(shared.modules))
    expect(assessor.assess(shared).map((reason) => reason.kind)).toEqual(['dependency-path'])
  })

  test('including modules clears what was worked out over the narrower set', () => {
    const assessor = new Assessor(tree(), 'env', 'st', ['dep.ts'])
    // Over a set without the test file there is no route to it: this is the gap include() closes.
    expect(assessor.assess(shared)).toEqual([])
    assessor.include(['t.test.ts'])
    expect(assessor.assess(shared).map((reason) => reason.kind)).toEqual(['dependency-path'])
  })
})

describe('a manifest as environment', () => {
  test('ignores what neither Node nor Vite reads, keeps the rest', async () => {
    const { manifestForEnvironment } = await import('../src/ledger.ts')
    const of = (json: object) => manifestForEnvironment(Buffer.from(JSON.stringify(json)))
    expect(of({ name: 'p', version: '1.0.0', scripts: { t: 'x' } })).toEqual(
      of({ name: 'p', version: '2.0.0' }),
    )
    expect(of({ name: 'p', type: 'module' })).not.toEqual(of({ name: 'p', type: 'commonjs' }))
    expect(of({ name: 'p', exports: './a.js' })).not.toEqual(of({ name: 'p', exports: './b.js' }))
    expect(manifestForEnvironment(Buffer.from('not json'))).toEqual(Buffer.from('not json'))
    // Dependency ranges count unless a lockfile stands for them.
    const ranged = (range: string, locked: boolean) =>
      manifestForEnvironment(
        Buffer.from(JSON.stringify({ name: 'p', dependencies: { q: range } })),
        locked,
      )
    expect(ranged('1.0.0', true)).toEqual(ranged('1.0.1', true))
    expect(ranged('1.0.0', false)).not.toEqual(ranged('1.0.1', false))
  })
})

describe('paths that changed while tests ran', () => {
  test('names added, removed and rewritten paths, not unchanged ones', async () => {
    const { changedPaths } = await import('../src/ledger.ts')
    const before = new Map([
      ['same.txt', ' M a'],
      ['rewritten.txt', ' M a'],
      ['removed.txt', '?? a'],
    ])
    const after = new Map([
      ['same.txt', ' M a'],
      ['rewritten.txt', ' M b'],
      ['added.txt', '?? a'],
    ])
    expect([...changedPaths(before, after)].sort()).toEqual([
      'added.txt',
      'removed.txt',
      'rewritten.txt',
    ])
  })
})
