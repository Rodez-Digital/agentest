import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import { afterAll, beforeAll, expect, test } from 'vitest'

// Runs the real CLI against a real repository. Needs `dist` of vitest and agt, so it has its own config.
// The repository lives inside this package so that test files resolve `vitest` from the workspace.
const here = dirname(fileURLToPath(import.meta.url))
const bin = resolve(here, '../bin/agt.mjs')
let repo: string

const HUB = (keys: string, other = '1') => `
export const KEYS = ${keys}
export function keys() { return KEYS }
export function other() { return ${other} }
`

function write(path: string, content: string) {
  const file = join(repo, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function agtIn(cwd: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [bin, ...args, '--json'], { cwd, encoding: 'utf8' })
  const verdict = result.stdout ? JSON.parse(result.stdout) : null
  return { status: result.status, stderr: result.stderr, verdict }
}

const agt = (...args: string[]) => agtIn(repo, ...args)

function git(...args: string[]) {
  execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' })
}

beforeAll(() => {
  repo = mkdtempSync(join(here, '.repo-'))
  git('init', '-q')
  git('config', 'user.email', 'agt@test.invalid')
  git('config', 'user.name', 'agt')
  git('config', 'commit.gpgsign', 'false')
  write('package.json', '{"name":"fixture","type":"module"}')
  write('.gitignore', 'node_modules\n')
  write('vitest.config.mjs', 'export default {}')
  write('data.json', '{"limit":1}')
  write('src/hub.ts', HUB('["a"]'))
  write(
    'uses-keys.test.ts',
    `
    import { expect, test } from 'vitest'
    import { keys } from './src/hub'
    test('keys', () => { expect(keys()).toHaveLength(1); expect(keys()[0]).toBe('a') })
  `,
  )
  write(
    'uses-other.test.ts',
    `
    import { expect, test } from 'vitest'
    import { other } from './src/hub'
    test('other', () => { expect(other()).toBe(1) })
  `,
  )
  write(
    'reads-data.test.ts',
    `
    import { readFileSync } from 'node:fs'
    import { expect, test } from 'vitest'
    test('data', () => { expect(JSON.parse(readFileSync('data.json', 'utf8')).limit).toBe(1) })
  `,
  )
}, 60_000)

afterAll(() => {
  rmSync(repo, { recursive: true, force: true })
})

test('proves the tree before the first commit and invalidates untracked project inputs', () => {
  const dry = agt('check', '--dry')
  expect(dry.status).toBe(2)
  expect(dry.verdict).toMatchObject({ verdict: 'unproven', tests: { total: 3, ran: 0, reused: 0 } })

  const first = agt('check')
  expect(first.stderr).toBe('')
  expect(first.status).toBe(0)
  expect(first.verdict).toMatchObject({ verdict: 'proven', tests: { total: 3, ran: 3, reused: 0 } })

  expect(agt('check').verdict).toMatchObject({ verdict: 'proven', tests: { ran: 0, reused: 3 } })

  write('package.json', '{"name":"fixture-renamed","type":"module"}')
  expect(agt('check').verdict).toMatchObject({ verdict: 'proven', tests: { ran: 3, reused: 0 } })

  git('add', '-A')
  git('commit', '-qm', 'fixture')
})

test('a project under the system temp directory still observes its source dependencies', () => {
  const project = mkdtempSync(join(tmpdir(), 'agt-project-'))
  try {
    execFileSync('git', ['init', '-q', project])
    mkdirSync(join(project, 'node_modules'))
    symlinkSync(resolve(here, '../../vitest'), join(project, 'node_modules/vitest'), 'junction')
    writeFileSync(join(project, '.gitignore'), 'node_modules/\n')
    writeFileSync(join(project, 'math.mjs'), 'export function total() { return 7 }')
    writeFileSync(
      join(project, 'math.test.mjs'),
      `
      import { existsSync, mkdirSync } from 'node:fs'
      import { expect, test } from 'vitest'
      import { total } from './math.mjs'
      test('initializes a cache in the dependency directory', () => {
        expect(existsSync('node_modules')).toBe(true)
        mkdirSync('node_modules/.test-cache', { recursive: true })
      })
      test('total', () => expect(total()).toBe(7))
    `,
    )
    expect(agtIn(project, 'check').status).toBe(0)
    writeFileSync(join(project, 'math.mjs'), 'export function total() { return 8 }')
    expect(agtIn(project, 'check').status).toBe(1)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('keeps evidence for a registered callback that did not execute', () => {
  const project = mkdtempSync(join(here, '.repo-'))
  try {
    execFileSync('git', ['init', '-q', project])
    writeFileSync(join(project, 'package.json'), '{"type":"module"}')
    writeFileSync(join(project, '.gitignore'), 'node_modules/\n')
    const image = join(project, 'image.ts')
    const source = (width: number) =>
      `const WIDTH = ${width}\nexport function resize() { return WIDTH }`
    writeFileSync(image, source(1000))
    writeFileSync(
      join(project, 'registry.ts'),
      `
      import { resize } from './image'
      export function register(add: (callback: () => number) => void) { add(() => resize()) }
    `,
    )
    writeFileSync(
      join(project, 'registration.test.ts'),
      `
      import { expect, test } from 'vitest'
      import { register } from './registry'
      test('registers a resize callback', () => register(callback => expect(typeof callback).toBe('function')))
    `,
    )
    writeFileSync(
      join(project, 'resize.test.ts'),
      `
      import { expect, test } from 'vitest'
      import { register } from './registry'
      test('resizes to the expected width', () => register(callback => expect(callback()).toBe(1000)))
    `,
    )
    const baseline = agtIn(project, 'check')
    expect(baseline.verdict).toMatchObject({ verdict: 'proven', tests: { total: 2, ran: 2 } })
    writeFileSync(image, source(900))
    expect(agtIn(project, 'check', '--dry').verdict.owed).toMatchObject([
      {
        test: 'resize.test.ts',
        reasons: [
          {
            kind: 'dependency-path',
            path: [
              { kind: 'change', file: 'image.ts', symbol: 'WIDTH' },
              { kind: 'execution', file: 'image.ts', symbol: 'resize' },
              { kind: 'test', file: 'resize.test.ts' },
            ],
          },
        ],
      },
    ])
    const incremental = agtIn(project, 'check')
    const full = agtIn(project, 'check', '--all')
    expect(incremental.verdict.tests).toEqual({ total: 2, ran: 1, reused: 1 })
    expect(full.verdict.tests).toEqual({ total: 2, ran: 2, reused: 0 })
    expect(incremental.verdict.failures).toMatchObject([{ testFile: 'resize.test.ts' }])
    expect(full.verdict.failures).toMatchObject([{ testFile: 'resize.test.ts' }])
    expect(incremental.status).toBe(1)
    expect(full.status).toBe(1)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('traces an impact through Vite and TypeScript aliases and agrees with a full run', () => {
  const project = mkdtempSync(join(here, '.repo-'))
  try {
    execFileSync('git', ['init', '-q', project])
    writeFileSync(join(project, 'package.json'), '{"type":"module"}')
    writeFileSync(join(project, '.gitignore'), 'node_modules/\n')
    writeFileSync(
      join(project, 'vitest.config.mjs'),
      `
      import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
      export default {
        resolve: {
          alias: { '@rates': fileURLToPath(new URL('./rates.ts', import.meta.url)) },
          tsconfigPaths: true,
        },
      }
    `,
    )
    writeFileSync(
      join(project, 'tsconfig.json'),
      '{"compilerOptions":{"paths":{"@shared/*":["./*"]}}}',
    )
    const rates = join(project, 'rates.ts')
    const ratesFile = (rate?: number) =>
      `export const OTHER = 0\n${rate === undefined ? '' : `export const RATE = ${rate}`}`
    writeFileSync(rates, ratesFile(1))
    writeFileSync(join(project, 'pricing.ts'), 'export * as pricing from "@rates"')
    writeFileSync(
      join(project, 'checkout.ts'),
      `
      import { pricing as table } from '@shared/pricing'
      export function quote(key: string) { return table[key as keyof typeof table] }
      export function label() { return 'Checkout' }
    `,
    )
    writeFileSync(
      join(project, 'quote.test.ts'),
      `
      import { expect, test } from 'vitest'
      import { quote } from './checkout'
      test('original rate', () => expect(quote('RA' + 'TE')).toBe(1))
    `,
    )
    writeFileSync(
      join(project, 'label.test.ts'),
      `
      import { expect, test } from 'vitest'
      import { label } from './checkout'
      test('checkout label', () => expect(label()).toBe('Checkout'))
    `,
    )
    const baseline = agtIn(project, 'check')
    expect(baseline.verdict).toMatchObject({ verdict: 'proven', tests: { total: 2, ran: 2 } })
    writeFileSync(rates, ratesFile(2))
    const dry = agtIn(project, 'check', '--dry')
    expect(dry.verdict.owed).toMatchObject([
      {
        test: 'quote.test.ts',
        reasons: [
          {
            kind: 'dependency-path',
            path: [
              { file: 'rates.ts', symbol: 'RATE', kind: 'change' },
              { file: 'pricing.ts', symbol: 'pricing' },
              { file: 'checkout.ts', symbol: 'table' },
              { file: 'checkout.ts', symbol: 'quote' },
              { file: 'quote.test.ts', kind: 'test' },
            ],
          },
        ],
      },
    ])
    const text = spawnSync(process.execPath, [bin, 'check', '--dry'], {
      cwd: project,
      encoding: 'utf8',
    })
    expect(text.stdout).toMatch(
      /impact: rates\.ts#RATE → pricing\.ts#pricing → checkout\.ts#table → checkout\.ts#quote → quote\.test\.ts/,
    )
    const reportFile = join(project, '.git', 'impact.html')
    const visual = spawnSync(process.execPath, [bin, 'impact', '--output', reportFile], {
      cwd: project,
      encoding: 'utf8',
    })
    expect(visual.status, visual.stderr || visual.stdout).toBe(0)
    const html = readFileSync(reportFile, 'utf8')
    const payload = JSON.parse(
      html.match(/<script type="application\/json" id="impact-data">([^]*?)<\/script>/)![1]!,
    )
    expect(payload.selected.map((test: { file: string }) => test.file)).toEqual(['quote.test.ts'])
    expect(payload.observed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          test: 'label.test.ts',
          modules: expect.arrayContaining([{ file: 'checkout.ts', functions: ['label'] }]),
        }),
      ]),
    )
    const incremental = agtIn(project, 'check')
    const full = agtIn(project, 'check', '--all')
    expect(incremental.verdict.tests).toEqual({ total: 2, ran: 1, reused: 1 })
    expect(full.verdict.tests).toEqual({ total: 2, ran: 2, reused: 0 })
    expect(
      incremental.verdict.failures.map((failure: { testFile: string }) => failure.testFile),
    ).toEqual(['quote.test.ts'])
    expect(full.verdict.failures.map((failure: { testFile: string }) => failure.testFile)).toEqual([
      'quote.test.ts',
    ])
    expect(incremental.status).toBe(1)
    expect(full.status).toBe(1)
    writeFileSync(rates, ratesFile(1))
    expect(agtIn(project, 'check').status).toBe(0)

    writeFileSync(rates, ratesFile())
    const removed = agtIn(project, 'check', '--dry')
    expect(removed.verdict.owed).toMatchObject([
      {
        test: 'quote.test.ts',
        reasons: expect.arrayContaining([
          expect.objectContaining({ kind: 'dependency-path', snapshot: 'before' }),
        ]),
      },
    ])
    const partialAfterRemoval = agtIn(project, 'check')
    const fullAfterRemoval = agtIn(project, 'check', '--all')
    expect(partialAfterRemoval.verdict.tests).toEqual({ total: 2, ran: 1, reused: 1 })
    expect(fullAfterRemoval.verdict.tests).toEqual({ total: 2, ran: 2, reused: 0 })
    expect(
      partialAfterRemoval.verdict.failures.map((failure: { testFile: string }) => failure.testFile),
    ).toEqual(['quote.test.ts'])
    expect(
      fullAfterRemoval.verdict.failures.map((failure: { testFile: string }) => failure.testFile),
    ).toEqual(['quote.test.ts'])
    expect(partialAfterRemoval.status).toBe(1)
    expect(fullAfterRemoval.status).toBe(1)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('one check runs the configured unit and browser suites', () => {
  const project = mkdtempSync(join(here, '.repo-'))
  try {
    execFileSync('git', ['init', '-q', project])
    mkdirSync(join(project, 'node_modules'))
    mkdirSync(join(project, 'node_modules/@rodez-digital'), { recursive: true })
    symlinkSync(resolve(here, '..'), join(project, 'node_modules/@rodez-digital/agt'), 'junction')
    writeFileSync(join(project, '.gitignore'), 'node_modules/\n')
    writeFileSync(join(project, 'agt.config.json'), '{"suites":["vitest","playwright"]}')
    writeFileSync(
      join(project, 'vitest.config.mjs'),
      "export default { test: { include: ['unit.test.mjs'] } }",
    )
    writeFileSync(
      join(project, 'unit.test.mjs'),
      `
      import { expect, test } from '@rodez-digital/agt/unit'
      test('unit', () => expect(2 + 2).toBe(4))
    `,
    )
    writeFileSync(
      join(project, 'playwright.config.mjs'),
      `
      import { defineConfig } from '@rodez-digital/agt/browser'
      export default defineConfig({ testMatch: '**/browser.spec.mjs', workers: 1 })
    `,
    )
    const writeSpec = (expected: string) =>
      writeFileSync(
        join(project, 'browser.spec.mjs'),
        `
      import { expect, test } from '@rodez-digital/agt/browser'
      test('browser', async ({ page }) => {
        await page.setContent('<h1>AgentTest</h1>')
        await expect(page.getByRole('heading')).toHaveText('${expected}', { timeout: 500 })
      })
    `,
      )
    writeSpec('AgentTest')
    const plan = agtIn(project, 'check', '--dry')
    expect(plan.status).toBe(2)
    expect(plan.verdict.tests).toMatchObject({ total: 2, ran: 0, reused: 0 })
    expect(agtIn(project, 'check').verdict).toMatchObject({
      verdict: 'proven',
      tests: { total: 2, ran: 2, reused: 0 },
    })
    expect(agtIn(project, 'check').verdict).toMatchObject({
      verdict: 'proven',
      tests: { total: 2, ran: 1, reused: 1 },
      suites: [
        {
          suite: 'vitest',
          verdict: 'proven',
          tests: { ran: 0, reused: 1 },
          timings: { runnerMs: 0 },
        },
        { suite: 'playwright', verdict: 'proven', tests: { ran: 1, reused: 0 } },
      ],
    })
    writeSpec('Wrong heading')
    const failed = agtIn(project, 'check')
    expect(failed.status).toBe(1)
    expect(failed.verdict.failures[0]).toMatchObject({ testFile: 'browser.spec.mjs' })
    expect(failed.verdict.suites).toMatchObject([
      { suite: 'vitest', verdict: 'proven' },
      { suite: 'playwright', verdict: 'failing' },
    ])
    writeSpec('AgentTest')
    expect(agtIn(project, 'check').status).toBe(0)

    writeFileSync(
      join(project, 'playwright.config.mjs'),
      "throw new Error('injected config failure')",
    )
    const unavailable = agtIn(project, 'check')
    expect(unavailable.status).toBe(2)
    expect(unavailable.verdict).toMatchObject({
      verdict: 'unproven',
      suites: [
        { suite: 'vitest', verdict: 'proven' },
        { suite: 'playwright', verdict: 'unavailable' },
      ],
    })
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

function browserOnlyProject(): string {
  const project = mkdtempSync(join(here, '.repo-'))
  execFileSync('git', ['init', '-q', project])
  mkdirSync(join(project, 'node_modules'))
  mkdirSync(join(project, 'node_modules/@rodez-digital'), { recursive: true })
    symlinkSync(resolve(here, '..'), join(project, 'node_modules/@rodez-digital/agt'), 'junction')
  writeFileSync(join(project, '.gitignore'), 'node_modules/\n')
  writeFileSync(join(project, 'agt.config.json'), '{"suites":["playwright"]}')
  return project
}

test('skipped, fixme and declared failures do not keep a browser suite unproven', () => {
  const project = browserOnlyProject()
  try {
    writeFileSync(
      join(project, 'playwright.config.mjs'),
      `
      import { defineConfig } from '@rodez-digital/agt/browser'
      export default defineConfig({ testMatch: '**/*.spec.mjs', workers: 1 })
    `,
    )
    writeFileSync(
      join(project, 'states.spec.mjs'),
      `
      import { expect, test } from '@rodez-digital/agt/browser'
      test('passes', () => expect(1).toBe(1))
      test.skip('skipped', () => {})
      test.fixme('fixme', () => {})
      test('declared failure', () => { test.fail(); expect(1).toBe(2) })
    `,
    )
    const result = agtIn(project, 'check')
    expect(result.verdict?.unproven).toEqual([])
    expect(result.status).toBe(0)
    expect(result.verdict).toMatchObject({ verdict: 'proven' })
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('a browser suite that reused a server agt did not start proves nothing', async () => {
  const foreign = spawn(
    process.execPath,
    [
      '-e',
      `require('node:http').createServer((q, s) => s.end('foreign')).listen(0, '127.0.0.1', function () { console.log(this.address().port) })`,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  )
  const project = browserOnlyProject()
  try {
    const port = await new Promise<number>((done) => {
      foreign.stdout!.once('data', (chunk) => done(Number(String(chunk).trim())))
    })
    const url = `http://127.0.0.1:${port}`
    writeFileSync(
      join(project, 'server.mjs'),
      `
      import { createServer } from 'node:http'
      createServer((q, s) => s.end('own')).listen(${port}, '127.0.0.1')
    `,
    )
    writeFileSync(
      join(project, 'playwright.config.mjs'),
      `
      import { defineConfig } from '@rodez-digital/agt/browser'
      export default defineConfig({
        testMatch: '**/*.spec.mjs',
        workers: 1,
        webServer: { command: 'node server.mjs', url: '${url}', reuseExistingServer: true },
      })
    `,
    )
    writeFileSync(
      join(project, 'server.spec.mjs'),
      `
      import { expect, test } from '@rodez-digital/agt/browser'
      test('server answers', async ({ request }) => {
        expect((await request.get('${url}')).ok()).toBe(true)
      })
    `,
    )
    const reused = agtIn(project, 'check')
    expect(reused.status).toBe(2)
    expect(reused.verdict.unproven).toEqual([
      expect.objectContaining({
        test: '(playwright)',
        reason: expect.stringContaining('reused a web server'),
      }),
    ])

    foreign.kill()
    await new Promise((done) => foreign.once('exit', done))
    const own = agtIn(project, 'check')
    expect(own.verdict?.unproven).toEqual([])
    expect(own.status).toBe(0)
  } finally {
    foreign.kill()
    rmSync(project, { recursive: true, force: true })
  }
})

function vitestProject(): string {
  const project = mkdtempSync(join(here, '.repo-'))
  execFileSync('git', ['init', '-q', project])
  mkdirSync(join(project, 'node_modules'))
  symlinkSync(resolve(here, '../../vitest'), join(project, 'node_modules/vitest'), 'junction')
  writeFileSync(join(project, '.gitignore'), 'node_modules/\n')
  return project
}

test('proofs compose: branches, their merge and reverts rerun only what no earlier proof covers', () => {
  const project = vitestProject()
  try {
    const module = (name: string, value: number) =>
      writeFileSync(join(project, `${name}.mjs`), `export function ${name}() { return ${value} }\n`)
    const spec = (name: string, imports: string[]) =>
      writeFileSync(
        join(project, `${name}.test.mjs`),
        `import { expect, test } from 'vitest'
        ${imports.map((i) => `import { ${i} } from './${i}.mjs'`).join('\n')}
        test('${name}', () => { ${imports.map((i) => `expect(${i}()).toBeTypeOf('number')`).join('; ')} })`,
      )
    module('a', 1)
    module('b', 1)
    spec('ta', ['a'])
    spec('tb', ['b'])
    spec('tab', ['a', 'b'])
    const ran = () => {
      const result = agtIn(project, 'check')
      expect(result.verdict).toMatchObject({ verdict: 'proven' })
      return result.verdict.tests.ran
    }
    expect(ran()).toBe(3) // base
    module('a', 2)
    expect(ran()).toBe(2) // branch A: ta, tab
    module('a', 1)
    module('b', 2)
    expect(ran()).toBe(2) // branch B: tb, tab; ta reuses its base proof
    module('a', 2)
    expect(ran()).toBe(1) // merge A ⊕ B: only tab, whose dependencies both sides changed
    module('b', 1)
    expect(ran()).toBe(0) // revert to A: every test has a proof for these bytes
    module('a', 1)
    expect(ran()).toBe(0) // revert to base
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('only repository code reading the real clock makes a proof expire with its day', () => {
  const project = vitestProject()
  try {
    mkdirSync(join(project, 'node_modules/clock-lib'))
    writeFileSync(
      join(project, 'node_modules/clock-lib/index.mjs'),
      'export const expired = (at) => at < Date.now()',
    )
    writeFileSync(
      join(project, 'node_modules/clock-lib/package.json'),
      '{"name":"clock-lib","type":"module","exports":"./index.mjs"}',
    )
    const spec = (name: string, body: string, imports = '') =>
      writeFileSync(
        join(project, `${name}.test.mjs`),
        `import { expect, test, vi } from 'vitest'\n${imports}\ntest('${name}', () => { ${body} })`,
      )
    spec('reads', 'expect(new Date().getFullYear()).toBeGreaterThan(2000)')
    spec('reads-now', 'expect(Date.now()).toBeGreaterThan(0)')
    spec('library', 'expect(expired(0)).toBe(true)', "import { expired } from 'clock-lib'")
    spec(
      'fake',
      "vi.useFakeTimers(); vi.setSystemTime(new Date('2020-01-01')); expect(new Date().getFullYear()).toBe(2020); vi.useRealTimers()",
    )
    spec('fixed', "expect(new Date('2020-01-01').getUTCFullYear()).toBe(2020)")
    mkdirSync(join(project, 'src'))
    writeFileSync(
      join(project, 'src/time.ts'),
      'type Stamp = { at: Date }\ninterface Clock { now(): Stamp }\nexport const stamp = (): Stamp => ({ at: new Date() })\n',
    )
    for (const name of ['helper-one', 'helper-two']) {
      spec(name, 'expect(stamp().at).toBeInstanceOf(Date)', "import { stamp } from './src/time.ts'")
    }
    expect(agtIn(project, 'check').verdict).toMatchObject({ verdict: 'proven', tests: { ran: 7 } })
    const report = spawnSync(process.execPath, [bin, 'clock', '--json'], {
      cwd: project,
      encoding: 'utf8',
    })
    expect(report.status).toBe(0)
    expect(JSON.parse(report.stdout)).toMatchObject({
      testFiles: 7,
      readers: 4,
      unattributed: 0,
      sites: expect.arrayContaining([{ site: 'src/time.ts:3', testFiles: 2 }]),
    })
    const store = join(project, '.git', 'agt', 'evidence')
    const clocks = Object.fromEntries(
      readdirSync(store).map((file) => {
        const record = JSON.parse(readFileSync(join(store, file), 'utf8'))
        return [record.test, record.clock ?? null]
      }),
    )
    const today = new Date().toISOString().slice(0, 10)
    expect(clocks).toEqual({
      'reads.test.mjs': today,
      'reads-now.test.mjs': today,
      'library.test.mjs': null,
      'fake.test.mjs': null,
      'fixed.test.mjs': null,
      'helper-one.test.mjs': today,
      'helper-two.test.mjs': today,
    })
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('imported proofs are audited by a re-run sample, and one refuted proof revokes the bundle', () => {
  const fill = (project: string, value: number) => {
    writeFileSync(join(project, 'value.mjs'), `export function value() { return ${value} }\n`)
    for (const name of ['t1', 't2', 't3', 't4']) {
      writeFileSync(
        join(project, `${name}.test.mjs`),
        `import { expect, test } from 'vitest'\nimport { value } from './value.mjs'\ntest('${name}', () => expect(value()).toBe(1))`,
      )
    }
  }
  const evidence = (project: string, ...args: string[]) =>
    spawnSync(process.execPath, [bin, 'evidence', ...args, '--json'], {
      cwd: project,
      encoding: 'utf8',
    })
  const producer = vitestProject()
  const honest = vitestProject()
  const victim = vitestProject()
  try {
    fill(producer, 1)
    expect(agtIn(producer, 'check').verdict).toMatchObject({ verdict: 'proven', tests: { ran: 4 } })
    const bundle = join(producer, 'proofs.agtev')
    expect(JSON.parse(evidence(producer, 'export', '--output', bundle).stdout).records).toBe(4)

    // Same bytes elsewhere: a sample of three runs, the fourth proof is reused, the bundle is audited.
    fill(honest, 1)
    expect(JSON.parse(evidence(honest, 'import', bundle).stdout)).toMatchObject({
      records: 4,
      status: 'unaudited',
    })
    const audit = agtIn(honest, 'check')
    expect(audit.verdict).toMatchObject({ verdict: 'proven', tests: { ran: 3, reused: 1 } })
    expect(JSON.parse(evidence(honest, 'import', bundle).stdout).status).toBe('audited')
    // Audited, the bundle is still sampled by each check that reuses it: here the one proof that still
    // comes from it (the three sampled tests now have local evidence).
    expect(agtIn(honest, 'check').verdict).toMatchObject({ verdict: 'proven', tests: { ran: 1, reused: 3 } })
    const state = JSON.parse(
      readFileSync(join(honest, '.git', 'agt', 'bundles', `${JSON.parse(evidence(honest, 'import', bundle).stdout).bundle}.json`), 'utf8'),
    )
    expect(state).toMatchObject({ status: 'audited', audit: { sampled: 4, checks: 2 } })

    // A forged bundle claims the tests pass on bytes where they fail.
    fill(victim, 2)
    const forged = JSON.parse(gunzipSync(readFileSync(bundle)).toString('utf8'))
    const victimHash = createHash('sha1')
      .update(readFileSync(join(victim, 'value.mjs')))
      .digest('hex')
    for (const record of forged.records) {
      record.modules['value.mjs'].hash = victimHash
    }
    const forgedFile = join(victim, 'forged.agtev')
    writeFileSync(forgedFile, gzipSync(JSON.stringify(forged)))
    evidence(victim, 'import', forgedFile)
    const caught = agtIn(victim, 'check')
    expect(caught.status).toBe(1)
    expect(caught.verdict.tests).toMatchObject({ ran: 3, reused: 1 })
    expect(caught.verdict.unproven).toEqual([
      expect.objectContaining({ reason: expect.stringContaining('revoked by audit') }),
    ])
    expect(JSON.parse(evidence(victim, 'import', forgedFile).stdout).status).toBe('revoked')
    // Revoked proofs are gone: the fourth test now runs and fails like the others.
    expect(agtIn(victim, 'check').verdict).toMatchObject({ verdict: 'failing', tests: { ran: 4 } })
  } finally {
    for (const project of [producer, honest, victim]) {
      rmSync(project, { recursive: true, force: true })
    }
  }
})

test('a bundle carries the global setup inputs, so a fresh ledger computes the proofs environment', () => {
  const fill = (project: string) => {
    writeFileSync(join(project, 'vitest.config.mjs'), "export default { test: { globalSetup: ['./setup.mjs'] } }\n")
    writeFileSync(join(project, 'seed.mjs'), 'export const seed = 1\n')
    writeFileSync(join(project, 'setup.mjs'), "import { seed } from './seed.mjs'\nexport default function () { return () => seed }\n")
    writeFileSync(join(project, 'value.mjs'), 'export function value() { return 1 }\n')
    for (const name of ['t1', 't2', 't3', 't4']) {
      writeFileSync(
        join(project, `${name}.test.mjs`),
        `import { expect, test } from 'vitest'\nimport { value } from './value.mjs'\ntest('${name}', () => expect(value()).toBe(1))`,
      )
    }
  }
  const producer = vitestProject()
  const consumer = vitestProject()
  try {
    fill(producer)
    expect(agtIn(producer, 'check').verdict).toMatchObject({ verdict: 'proven', tests: { ran: 4 } })
    const bundle = join(producer, 'proofs.agtev')
    spawnSync(process.execPath, [bin, 'evidence', 'export', '--output', bundle], { cwd: producer })
    fill(consumer)
    spawnSync(process.execPath, [bin, 'evidence', 'import', bundle], { cwd: consumer })
    // Without the producer's global setup inputs every proof was environment-changed: 4 ran, 0 reused.
    expect(agtIn(consumer, 'check').verdict).toMatchObject({ verdict: 'proven', tests: { ran: 3, reused: 1 } })
  } finally {
    for (const project of [producer, consumer]) {
      rmSync(project, { recursive: true, force: true })
    }
  }
})

test('a revoked bundle takes its producer down: sibling bundles are revoked and new ones arrive revoked', () => {
  const fill = (project: string, names: string[]) => {
    writeFileSync(join(project, 'value.mjs'), 'export function value() { return 1 }\n')
    for (const name of names) {
      writeFileSync(
        join(project, `${name}.test.mjs`),
        `import { expect, test } from 'vitest'\nimport { value } from './value.mjs'\ntest('${name}', () => expect(value()).toBe(1))`,
      )
    }
  }
  const evidence = (project: string, ...args: string[]) =>
    JSON.parse(
      spawnSync(process.execPath, [bin, 'evidence', ...args, '--json'], { cwd: project, encoding: 'utf8' })
        .stdout,
    )
  const first = vitestProject()
  const second = vitestProject()
  const victim = vitestProject()
  try {
    fill(first, ['t1', 't2', 't3', 't4'])
    fill(second, ['u1', 'u2', 'u3', 'u4'])
    fill(victim, ['t1', 't2', 't3', 't4', 'u1', 'u2', 'u3', 'u4'])
    for (const project of [first, second]) {
      expect(agtIn(project, 'check').verdict).toMatchObject({ verdict: 'proven' })
    }
    const honest = join(first, 'honest.agtev')
    evidence(first, 'export', '--output', honest, '--producer', 'ci-a')
    // The same producer's second bundle hides a dependency: its proofs claim not to read value.mjs.
    const forgedFile = join(second, 'forged.agtev')
    evidence(second, 'export', '--output', forgedFile, '--producer', 'ci-a')
    const forged = JSON.parse(gunzipSync(readFileSync(forgedFile)).toString('utf8'))
    for (const record of forged.records) {
      delete record.modules['value.mjs']
    }
    writeFileSync(forgedFile, gzipSync(JSON.stringify(forged)))

    const honestId = evidence(victim, 'import', honest).bundle
    evidence(victim, 'import', forgedFile)
    const caught = agtIn(victim, 'check')
    // Three sampled from each bundle; the forged sample is refuted, which revokes both bundles.
    expect(caught.verdict.tests).toMatchObject({ ran: 6, reused: 2 })
    expect(caught.verdict.unproven).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: expect.stringContaining('revoked by audit') }),
        expect.objectContaining({ reason: expect.stringContaining('from the same producer (ci-a)') }),
      ]),
    )
    expect(evidence(victim, 'import', honest)).toMatchObject({ bundle: honestId, status: 'revoked' })
    // A new bundle from that producer is not trusted.
    writeFileSync(join(first, 'extra.test.mjs'), "import { expect, test } from 'vitest'\ntest('x', () => expect(1).toBe(1))")
    agtIn(first, 'check')
    const later = join(first, 'later.agtev')
    evidence(first, 'export', '--output', later, '--producer', 'ci-a')
    expect(evidence(victim, 'import', later)).toMatchObject({ records: 0, status: 'revoked' })
    // Nothing from ci-a is reused any more: the six sampled tests stand on their own runs, and the two
    // whose proofs were revoked run now.
    expect(agtIn(victim, 'check').verdict).toMatchObject({ verdict: 'proven', tests: { ran: 2, reused: 6 } })
  } finally {
    for (const project of [first, second, victim]) {
      rmSync(project, { recursive: true, force: true })
    }
  }
})

test('CI shares its proofs through Team; a pull imports them as the verified workflow and checks the bytes', async () => {
  const { createServer } = await import('node:http')
  const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  const workflow = 'Example/Repo/.github/workflows/agt.yml@refs/heads/main'
  let declared: { commit: string; sha256: string; size: number; records: number } | undefined
  let stored: Buffer | undefined
  let served: Buffer | undefined
  const checks: unknown[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const body = Buffer.concat(chunks)
    const auth = request.headers.authorization
    const json = (status: number, data: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
    }
    if (request.url === '/v1/checks' && auth === 'Bearer write-token') return json(201, checks.push(JSON.parse(String(body))))
    if (request.url === '/v1/bundles' && auth === 'Bearer write-token') {
      declared = JSON.parse(String(body))
      return json(201, { id: 'run-1', upload: { url: `${base}upload`, headers: { 'content-type': 'application/gzip' } } })
    }
    if (request.url === '/upload' && request.method === 'PUT') {
      stored = body
      return json(200, {})
    }
    if (request.url === '/v1/bundles/latest' && auth === 'Bearer read-token') {
      return json(200, {
        id: 'run-1',
        ...declared,
        producer: workflow,
        createdAt: '2026-12-16T10:00:00.000Z',
        download: `${base}download`,
      })
    }
    if (request.url === '/download') return response.writeHead(200).end(served)
    json(404, { error: 'not found' })
  })
  server.listen(0, '127.0.0.1')
  await new Promise((done) => server.once('listening', done))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`
  const run = (cwd: string, args: string[], env: Record<string, string>) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const child = spawn(process.execPath, [bin, ...args], { cwd, env: { ...process.env, ...env } })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (data) => (stdout += data))
      child.stderr.on('data', (data) => (stderr += data))
      child.on('close', (status) => done({ status, stdout, stderr }))
    })
  const fill = (project: string) => {
    writeFileSync(join(project, 'value.mjs'), 'export function value() { return 1 }\n')
    for (const name of ['t1', 't2', 't3']) {
      writeFileSync(
        join(project, `${name}.test.mjs`),
        `import { expect, test } from 'vitest'\nimport { value } from './value.mjs'\ntest('${name}', () => expect(value()).toBe(1))`,
      )
    }
  }
  const producer = vitestProject()
  const consumer = vitestProject()
  try {
    fill(producer)
    for (const args of [
      ['config', 'user.email', 'agt@test.invalid'],
      ['config', 'user.name', 'agt'],
      ['config', 'commit.gpgsign', 'false'],
      ['add', '.'],
      ['commit', '-qm', 'fixture'],
    ]) {
      execFileSync('git', ['-C', producer, ...args], { stdio: 'ignore' })
    }
    const shared = await run(producer, ['check', '--share', '--share-proofs', '--json'], {
      AGT_TEAM_URL: base,
      AGT_TEAM_WRITE_TOKEN: 'write-token',
      AGT_TEAM_REPOSITORY: 'Example/Repo',
    })
    expect(shared.stderr).toContain('agt shared 3 proofs')
    expect(shared.status).toBe(0)
    expect(checks).toHaveLength(1)
    // The declaration and the upload describe the same bytes.
    expect(declared).toMatchObject({ records: 3, size: stored!.length, sha256: sha256(stored!) })

    fill(consumer)
    served = stored
    const pulled = await run(consumer, ['evidence', 'pull', '--json'], {
      AGT_TEAM_URL: base,
      AGT_TEAM_READ_TOKEN: 'read-token',
    })
    expect(pulled.status).toBe(0)
    // Attributed to the workflow Team verified, not to the label the bundle carries.
    const imported = JSON.parse(pulled.stdout)
    expect(imported).toMatchObject({ records: 3, status: 'unaudited' })
    const state = JSON.parse(
      readFileSync(join(consumer, '.git', 'agt', 'bundles', `${imported.bundle}.json`), 'utf8'),
    )
    expect(state.producer).toBe(`github:${workflow}`)
    expect(agtIn(consumer, 'check').verdict).toMatchObject({ verdict: 'proven', tests: { ran: 3, reused: 0 } })

    // Bytes that differ from what the workflow declared are refused before anything is imported.
    const other = vitestProject()
    try {
      fill(other)
      served = gzipSync(Buffer.from('{"format":"agt-evidence-bundle","version":1,"records":[]}'))
      const refused = await run(other, ['evidence', 'pull'], {
        AGT_TEAM_URL: base,
        AGT_TEAM_READ_TOKEN: 'read-token',
      })
      expect(refused.status).not.toBe(0)
      expect(refused.stderr).toContain('does not match what the publishing workflow declared')
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  } finally {
    server.close()
    for (const project of [producer, consumer]) {
      rmSync(project, { recursive: true, force: true })
    }
  }
})

test('when no configured engine can produce a result, the check could not run', () => {
  const project = browserOnlyProject()
  try {
    writeFileSync(
      join(project, 'playwright.config.mjs'),
      "throw new Error('injected config failure')",
    )
    const result = agtIn(project, 'check')
    expect(result.status).toBe(70)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('agt impact replaces its own map and never another file', () => {
  const project = vitestProject()
  try {
    writeFileSync(
      join(project, 'one.test.mjs'),
      "import { expect, test } from 'vitest'\ntest('one', () => expect(1).toBe(1))",
    )
    const impact = (output: string) =>
      spawnSync(process.execPath, [bin, 'impact', '--output', output], {
        cwd: project,
        encoding: 'utf8',
      })
    const map = join(project, 'impact.html')
    expect(impact(map).status).toBe(0)
    expect(impact(map).status).toBe(0)
    const foreign = join(project, 'index.html')
    writeFileSync(foreign, '<h1>keep me</h1>')
    const refused = impact(foreign)
    expect(refused.status).toBe(64)
    expect(refused.stderr).toContain('not an agt impact map')
    expect(readFileSync(foreign, 'utf8')).toBe('<h1>keep me</h1>')
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('a module the global setup loads, even dynamically, is part of what the tree proved', () => {
  const project = vitestProject()
  try {
    writeFileSync(
      join(project, 'vitest.config.mjs'),
      "export default { test: { globalSetup: ['./global-setup.mjs'] } }",
    )
    writeFileSync(
      join(project, 'global-setup.mjs'),
      `export async function setup({ provide }) {
        const { value } = await import('./seed.mjs')
        provide('seed', value)
      }`,
    )
    writeFileSync(join(project, 'seed.mjs'), "export const value = 'one'")
    writeFileSync(
      join(project, 'seed.test.mjs'),
      `import { expect, inject, test } from 'vitest'
      test('seed', () => expect(inject('seed')).toBe('one'))`,
    )
    expect(agtIn(project, 'check').verdict).toMatchObject({ verdict: 'proven', tests: { ran: 1 } })
    expect(agtIn(project, 'check').verdict).toMatchObject({ tests: { ran: 0, reused: 1 } })

    writeFileSync(join(project, 'seed.mjs'), "export const value = 'two'")
    const changed = agtIn(project, 'check')
    expect(changed.verdict).toMatchObject({ tests: { ran: 1, reused: 0 } })
    expect(changed.status).toBe(1)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('a test that starts a worker thread is not proven by evidence the worker could not leave', () => {
  const project = vitestProject()
  try {
    // A literal edit to a private constant read only inside a function the test thread never calls
    // would otherwise reuse evidence: the worker that does call it runs outside the observed isolate.
    const reader = (width: number) =>
      `const WIDTH = ${width}\nexport function width() { return WIDTH }\n`
    writeFileSync(join(project, 'reader.mjs'), reader(1000))
    writeFileSync(
      join(project, 'worker.mjs'),
      `import { parentPort } from 'node:worker_threads'
      import { width } from './reader.mjs'
      parentPort.postMessage(width())`,
    )
    writeFileSync(
      join(project, 'worker.test.mjs'),
      `import { Worker } from 'node:worker_threads'
      import { expect, test } from 'vitest'
      import './reader.mjs'
      test('worker width', async () => {
        const worker = new Worker(new URL('./worker.mjs', import.meta.url))
        const [width] = await Promise.all([
          new Promise((done) => worker.once('message', done)),
          new Promise((done) => worker.once('exit', done)),
        ])
        expect(width).toBe(1000)
      })`,
    )
    expect(agtIn(project, 'check').verdict).toMatchObject({ verdict: 'proven', tests: { ran: 1 } })
    writeFileSync(join(project, 'reader.mjs'), reader(2000))
    const changed = agtIn(project, 'check')
    expect(changed.verdict).toMatchObject({ tests: { ran: 1, reused: 0 } })
    expect(changed.status).toBe(1)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('an ignored .env file that Vite loads is part of what the tree proved', () => {
  const project = mkdtempSync(join(here, '.repo-'))
  try {
    execFileSync('git', ['init', '-q', project])
    mkdirSync(join(project, 'node_modules'))
    symlinkSync(resolve(here, '../../vitest'), join(project, 'node_modules/vitest'), 'junction')
    writeFileSync(join(project, '.gitignore'), 'node_modules/\n.env.local\n')
    writeFileSync(join(project, '.env.local'), 'VITE_GREETING=hello\n')
    writeFileSync(
      join(project, 'env.test.mjs'),
      `
      import { expect, test } from 'vitest'
      test('greeting', () => expect(import.meta.env.VITE_GREETING).toBe('hello'))
    `,
    )
    expect(agtIn(project, 'check').verdict).toMatchObject({ verdict: 'proven', tests: { ran: 1 } })
    expect(agtIn(project, 'check').verdict).toMatchObject({ tests: { ran: 0, reused: 1 } })

    writeFileSync(join(project, '.env.local'), 'VITE_GREETING=bye\n')
    const changed = agtIn(project, 'check')
    expect(changed.verdict).toMatchObject({ tests: { ran: 1, reused: 0 } })
    expect(changed.status).toBe(1)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('a runner error cannot seed or revive passing evidence', () => {
  const project = mkdtempSync(join(here, '.repo-'))
  try {
    execFileSync('git', ['init', '-q', project])
    writeFileSync(join(project, '.gitignore'), 'node_modules/\n')
    writeFileSync(
      join(project, 'task.test.mjs'),
      `
      import { existsSync } from 'node:fs'
      import { setTimeout as sleep } from 'node:timers/promises'
      import { expect, test } from 'vitest'
      test('passes its assertion', async () => {
        expect(1).toBe(1)
        if (existsSync('.git/runner-crash')) {
          setTimeout(() => { throw new Error('injected runner error') }, 0)
          await sleep(50)
        }
      })
    `,
    )
    const fault = join(project, '.git/runner-crash')
    writeFileSync(fault, '')
    const cold = agtIn(project, 'check')
    expect(cold.stderr).toBe('')
    expect(cold.status).toBe(2)
    // The error came from the file's own isolated worker, so it is that file's.
    expect(cold.verdict.unproven).toEqual([
      { test: 'task.test.mjs', reason: 'unhandled error while it ran: injected runner error' },
    ])
    expect(agtIn(project, 'check').status).toBe(2)

    rmSync(fault)
    expect(agtIn(project, 'check').status).toBe(0)
    writeFileSync(fault, '')
    expect(agtIn(project, 'check', '--all').status).toBe(2)
    expect(agtIn(project, 'check').status).toBe(2)
    rmSync(fault)
    expect(agtIn(project, 'check').verdict).toMatchObject({
      verdict: 'proven',
      tests: { ran: 1, reused: 0 },
    })
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('discovered specs outside the repository are never silently proven', () => {
  const fixture = mkdtempSync(join(here, '.repo-'))
  const project = join(fixture, 'project')
  const outside = join(fixture, 'outside')
  try {
    mkdirSync(project)
    mkdirSync(outside)
    execFileSync('git', ['init', '-q', project])
    writeFileSync(join(project, '.gitignore'), 'node_modules/\n')
    writeFileSync(
      join(project, 'vitest.config.mjs'),
      `
      import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
      export default { test: { projects: [{
        root: fileURLToPath(new URL('../outside/', import.meta.url)),
        test: { name: 'outside', include: ['*.test.mjs'] },
      }] } }
    `,
    )
    writeFileSync(
      join(outside, 'external.test.mjs'),
      `
      import { expect, test } from 'vitest'
      test('external', () => expect(1).toBe(1))
    `,
    )
    for (const flags of [[], ['--dry']]) {
      const result = agtIn(project, 'check', ...flags)
      expect(result.status).toBe(2)
      expect(result.verdict).toMatchObject({
        verdict: 'unproven',
        tests: { total: 1, ran: 0, reused: 0 },
        unproven: [{ reason: 'Vitest spec is outside the repository' }],
      })
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

test('a changed function owes only the test that executed it', () => {
  write('src/hub.ts', HUB('["a"]', '1 + 0'))
  const dry = agt('check', '--dry')
  expect(dry.verdict).toMatchObject({ verdict: 'unproven', tests: { total: 3, ran: 0, reused: 2 } })
  expect(dry.verdict.owed).toMatchObject([
    {
      test: 'uses-other.test.ts',
      reasons: [{ kind: 'function-changed', file: 'src/hub.ts', name: 'other' }],
    },
  ])
  expect(agt('check').verdict).toMatchObject({ verdict: 'proven', tests: { ran: 1, reused: 2 } })
})

test('a changed data value owes only the test that read it, and a failure names the suspect', () => {
  write('src/hub.ts', HUB('["b"]', '1 + 0'))
  const failing = agt('check')
  expect(failing.status).toBe(1)
  expect(failing.verdict).toMatchObject({ verdict: 'failing', tests: { ran: 1 } })
  expect(failing.verdict.failures[0]).toMatchObject({
    test: 'keys',
    suspects: [{ kind: 'function-changed', file: 'src/hub.ts', name: 'keys' }],
  })

  // A failure stays owed until it passes, even with nothing changed.
  expect(agt('check').verdict).toMatchObject({ verdict: 'failing', tests: { ran: 1 } })

  write('src/hub.ts', HUB('["a"]', '1 + 0'))
  expect(agt('check').verdict.verdict).toBe('proven')
})

test('a changed file read from disk owes the test that read it', () => {
  write('data.json', '{"limit":1,"unrelated":true}')
  expect(agt('check').verdict).toMatchObject({ verdict: 'proven', tests: { ran: 1, reused: 2 } })
})

test('a weakened test is reported, survives a rerun, and clears only by accepting it', () => {
  write(
    'uses-keys.test.ts',
    `
    import { expect, test } from 'vitest'
    import { keys } from './src/hub'
    test('keys', () => { expect(keys()).toHaveLength(1) })
  `,
  )
  const weakened = agt('check')
  expect(weakened.status).toBe(3)
  expect(weakened.verdict).toMatchObject({
    verdict: 'weakened',
    weakened: [{ kind: 'assertions-dropped', test: 'keys', from: 2, to: 1 }],
  })

  expect(agt('check').status).toBe(3)

  const accepted = spawnSync(process.execPath, [bin, 'accept', '--reason', 'covered elsewhere'], {
    cwd: repo,
    encoding: 'utf8',
  })
  expect(accepted.status).toBe(0)
  expect(agt('check').verdict.verdict).toBe('proven')
})

test('an environment variable a test read is part of what it proved', () => {
  write(
    'reads-env.test.ts',
    `
    import { expect, test } from 'vitest'
    test('env', () => { expect(process.env.AGT_FIXTURE ?? 'unset').toBeTypeOf('string') })
  `,
  )
  expect(agt('check').status).toBe(0)
  const changed = spawnSync(process.execPath, [bin, 'check', '--json'], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, AGT_FIXTURE: 'set' },
  })
  expect(JSON.parse(changed.stdout)).toMatchObject({ verdict: 'proven', tests: { ran: 1 } })
  rmSync(join(repo, 'reads-env.test.ts'))
  spawnSync(process.execPath, [bin, 'accept', '--reason', 'fixture cleanup'], { cwd: repo })
})

test('the stop hook blocks once on what the session broke', () => {
  const hook = (event: object) =>
    spawnSync(process.execPath, [bin, 'hook'], {
      cwd: repo,
      encoding: 'utf8',
      input: JSON.stringify(event),
    })
  const base = { session_id: 's1', cwd: repo }
  hook({
    ...base,
    hook_event_name: 'PostToolUse',
    tool_input: { file_path: join(repo, 'src/hub.ts') },
  })
  write('src/hub.ts', HUB('["a"]', '2'))

  const first = hook({ ...base, hook_event_name: 'Stop' })
  expect(JSON.parse(first.stdout)).toMatchObject({ decision: 'block' })
  expect(JSON.parse(first.stdout).reason).toContain('src/hub.ts')

  expect(hook({ ...base, hook_event_name: 'Stop' }).stdout).toBe('')

  write('src/hub.ts', HUB('["a"]', '1 + 0'))
  expect(agt('check').status).toBe(0)
})

test('init replaces AgentTest and keeps everything else', () => {
  const agentTest = {
    hooks: [
      {
        type: 'command',
        command: 'node platform/node_modules/x/bin/agenttest.mjs hook claude-code',
      },
    ],
  }
  write(
    '.claude/settings.json',
    JSON.stringify({
      hooks: {
        SessionStart: [agentTest],
        Stop: [agentTest, { hooks: [{ type: 'command', command: 'keep-me' }] }],
      },
    }),
  )
  write(
    '.mcp.json',
    JSON.stringify({
      mcpServers: {
        agenttest: { command: 'node', args: ['x/agenttest.mjs', 'mcp'] },
        other: { command: 'o' },
      },
    }),
  )
  mkdirSync(join(repo, 'node_modules/agt/bin'), { recursive: true })
  writeFileSync(join(repo, 'node_modules/agt/bin/agt.mjs'), '')
  const run = spawnSync(process.execPath, [bin, 'init', '--claude-code', '--mcp'], {
    cwd: repo,
    encoding: 'utf8',
  })
  expect(run.stdout).toContain('replaced 2 AgentTest entries')
  const settings = JSON.parse(readFileSync(join(repo, '.claude/settings.json'), 'utf8'))
  expect(JSON.stringify(settings)).not.toContain('agenttest.mjs')
  expect(settings.hooks.SessionStart).toBeUndefined()
  expect(JSON.stringify(settings.hooks.Stop)).toContain('keep-me')
  expect(Object.keys(JSON.parse(readFileSync(join(repo, '.mcp.json'), 'utf8')).mcpServers)).toEqual(
    ['other', 'agt'],
  )
  rmSync(join(repo, '.claude'), { recursive: true })
  rmSync(join(repo, '.mcp.json'))
  rmSync(join(repo, 'node_modules'), { recursive: true })
})

test('init points the hooks at the published package when it is installed under its scope', () => {
  mkdirSync(join(repo, 'node_modules/@rodez-digital/agt/bin'), { recursive: true })
  writeFileSync(join(repo, 'node_modules/@rodez-digital/agt/bin/agt.mjs'), '')
  const run = spawnSync(process.execPath, [bin, 'init', '--claude-code'], { cwd: repo, encoding: 'utf8' })
  expect(run.status).toBe(0)
  const settings = JSON.parse(readFileSync(join(repo, '.claude/settings.json'), 'utf8'))
  expect(JSON.stringify(settings.hooks.Stop)).toContain('node_modules/@rodez-digital/agt/bin/agt.mjs')
  rmSync(join(repo, '.claude'), { recursive: true })
  rmSync(join(repo, 'node_modules'), { recursive: true })
})

test('init merges hooks and keeps what was there', () => {
  write(
    '.claude/settings.json',
    '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"keep-me"}]}]}}',
  )
  mkdirSync(join(repo, 'node_modules/agt/bin'), { recursive: true })
  writeFileSync(join(repo, 'node_modules/agt/bin/agt.mjs'), '')
  const run = spawnSync(process.execPath, [bin, 'init', '--claude-code', '--mcp'], {
    cwd: repo,
    encoding: 'utf8',
  })
  expect(run.status).toBe(0)
  const settings = JSON.parse(readFileSync(join(repo, '.claude/settings.json'), 'utf8'))
  expect(JSON.stringify(settings.hooks.Stop)).toContain('keep-me')
  expect(JSON.stringify(settings.hooks.Stop)).toContain('agt/bin/agt.mjs')
  spawnSync(process.execPath, [bin, 'init', '--claude-code'], { cwd: repo })
  expect(
    JSON.parse(readFileSync(join(repo, '.claude/settings.json'), 'utf8')).hooks.Stop,
  ).toHaveLength(2)
  rmSync(join(repo, '.claude'), { recursive: true })
  rmSync(join(repo, '.mcp.json'))
  rmSync(join(repo, 'node_modules'), { recursive: true })
})

test('a deleted test file is a weakening', () => {
  rmSync(join(repo, 'reads-data.test.ts'))
  expect(agt('check').verdict).toMatchObject({
    verdict: 'weakened',
    weakened: [{ kind: 'test-file-deleted', file: 'reads-data.test.ts' }],
  })
})

test('tests run from the configured directory, wherever agt was started', () => {
  write('agt.config.json', '{"directory":"sub"}')
  write('sub/vitest.config.mjs', 'export default {}')
  write('sub/here.txt', 'found')
  write(
    'sub/cwd.test.ts',
    `
    import { readFileSync } from 'node:fs'
    import { expect, test } from 'vitest'
    test('cwd', () => { expect(readFileSync('here.txt', 'utf8')).toBe('found') })
  `,
  )
  const { verdict } = agt('check')
  expect(verdict.failures).toEqual([])
  expect(verdict.tests).toMatchObject({ total: 1, ran: 1 })
})
