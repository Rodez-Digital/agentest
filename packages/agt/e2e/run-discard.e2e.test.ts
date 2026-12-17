import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, test } from 'vitest'

// What one test file does to the run must not cost the others their proofs: a file that rewrites a tracked
// file costs only the tests that read it, and an unhandled error from an isolated file's own worker costs
// only that file.
const here = dirname(fileURLToPath(import.meta.url))
const bin = resolve(here, '../bin/agt.mjs')
let repo: string

function write(path: string, content: string) {
  const file = join(repo, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function check() {
  const result = spawnSync(process.execPath, [bin, 'check', '--json'], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, AGT_MACHINE_DIR: join(repo, '.git', 'agt-machine') },
  })
  if (!result.stdout) {
    throw new Error(`agt printed no verdict: ${result.stderr}`)
  }
  return JSON.parse(result.stdout)
}

const unprovenTests = (verdict: { unproven: { test: string; reason: string }[] }) =>
  verdict.unproven.map((entry) => entry.test).sort()

beforeAll(() => {
  repo = mkdtempSync(join(here, '.repo-discard-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' })
  git('init', '-q')
  git('config', 'user.email', 'agt@test.invalid')
  git('config', 'user.name', 'agt')
  git('config', 'commit.gpgsign', 'false')
  write('package.json', '{"name":"fixture","type":"module"}')
  write('.gitignore', 'node_modules\n')
  write('vitest.config.mjs', 'export default {}')
  write('generated.txt', 'committed\n')
  write(
    'independent.test.js',
    "import { expect, test } from 'vitest'\ntest('i', () => expect(1).toBe(1))\n",
  )
  write(
    'reads-generated.test.js',
    `import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
test('r', () => expect(readFileSync(new URL('./generated.txt', import.meta.url), 'utf8')).toBeTruthy())
`,
  )
  git('add', '-A')
  git('commit', '-qm', 'fixture')
})

afterAll(() => {
  rmSync(repo, { recursive: true, force: true })
})

test('a file that rewrites a tracked file costs only the tests that read it', () => {
  write(
    'generates.test.js',
    `import { writeFileSync } from 'node:fs'
import { test } from 'vitest'
test('g', async () => {
  await new Promise((done) => setTimeout(done, 300))
  writeFileSync(new URL('./generated.txt', import.meta.url), 'regenerated ' + Date.now() + '\\n')
})
`,
  )
  const first = check()
  // The verdict still says the tree changed; only the reader loses its proof.
  expect(unprovenTests(first)).toEqual(['(check)', '(run)', 'reads-generated.test.js'])
  // The independent file and the generator kept their proofs; the reader is owed.
  const second = check()
  expect(second.tests).toMatchObject({ reused: 2 })
  rmSync(join(repo, 'generates.test.js'))
  execFileSync('git', ['-C', repo, 'checkout', '--', 'generated.txt'])
})

test('an unhandled error from an isolated file costs only that file', () => {
  write(
    'throws.test.js',
    `import { test } from 'vitest'
test('t', async () => {
  setTimeout(() => {
    throw new Error('boom from a timer')
  }, 0)
  await new Promise((done) => setTimeout(done, 100))
})
`,
  )
  const first = check()
  expect(first.unproven).toEqual([
    { test: 'throws.test.js', reason: expect.stringContaining('boom from a timer') },
  ])
  // Every other file was proved by that run: only the file with the error is owed again.
  const second = check()
  expect(second.tests).toMatchObject({ ran: 1 })
  rmSync(join(repo, 'throws.test.js'))
})
