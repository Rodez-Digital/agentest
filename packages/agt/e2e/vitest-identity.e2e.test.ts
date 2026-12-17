import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, test } from 'vitest'

// A project that has its own Vitest installed, and a matcher library in node_modules that extends `expect`
// from `vitest` (as @testing-library/jest-dom/vitest does). Node loads that library natively, so a bare
// `vitest` inside it resolves from its own location: the project's copy, not the Vitest agt runs. The
// matchers then land on another `expect` and every test using them fails under agt only.
const here = dirname(fileURLToPath(import.meta.url))
const bin = resolve(here, '../bin/agt.mjs')
let repo: string

function write(path: string, content: string) {
  const file = join(repo, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

beforeAll(() => {
  repo = mkdtempSync(join(here, '.repo-identity-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' })
  git('init', '-q')
  git('config', 'user.email', 'agt@test.invalid')
  git('config', 'user.name', 'agt')
  git('config', 'commit.gpgsign', 'false')
  write('package.json', '{"name":"fixture","type":"module"}')
  write('.gitignore', 'node_modules\n')
  write('vitest.config.mjs', 'export default {}')
  // The project's own Vitest: a different module with its own `expect`.
  write(
    'node_modules/vitest/package.json',
    '{"name":"vitest","version":"0.0.0-project","type":"module","exports":{".":"./index.js"}}',
  )
  write('node_modules/vitest/index.js', 'export const expect = { extend() {} }\n')
  write(
    'node_modules/matchers/package.json',
    '{"name":"matchers","type":"module","exports":{".":"./index.js"}}',
  )
  write(
    'node_modules/matchers/index.js',
    `import { expect } from 'vitest'
expect.extend({
  toBeOne(received) {
    return { pass: received === 1, message: () => 'expected ' + received + ' to be one' }
  },
})
`,
  )
  // What `vitest run` sets for every test; nuxt, among others, behaves differently without it.
  write(
    'env.test.js',
    `import { expect, test } from 'vitest'
test('runs with the environment vitest run gives it', () => {
  expect([process.env.NODE_ENV, process.env.VITEST, process.env.TEST]).toEqual(['test', 'true', 'true'])
})
`,
  )
  write(
    'one.test.js',
    `import 'matchers'
import { expect, test } from 'vitest'
test('one', () => {
  expect(1).toBeOne()
})
`,
  )
  git('add', '-A')
  git('commit', '-qm', 'fixture')
})

afterAll(() => {
  rmSync(repo, { recursive: true, force: true })
})

test('tests run as under vitest run: one Vitest, and its environment variables', () => {
  const result = spawnSync(process.execPath, [bin, 'check', '--json'], {
    cwd: repo,
    encoding: 'utf8',
    // As from a shell: this e2e itself runs under Vitest, which already set these.
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !['NODE_ENV', 'VITEST', 'TEST'].includes(name),
        ),
      ),
      AGT_MACHINE_DIR: join(repo, '.git', 'agt-machine'),
    },
  })
  const verdict = JSON.parse(result.stdout)
  expect(verdict.failures).toEqual([])
  expect(verdict.verdict).toBe('proven')
})
