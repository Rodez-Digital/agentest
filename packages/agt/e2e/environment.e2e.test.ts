import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, test } from 'vitest'

// What a project's global setup loads is environment for that project's tests only, and a release bump of
// `version` and of the workspace's own dependency ranges owes no test. A manifest field Node reads still owes every test.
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
  const verdict = JSON.parse(result.stdout)
  return { verdict }
}

const manifest = (name: string, version: string, extra = '') =>
  `{"name":"${name}","version":"${version}","type":"module"${extra}}\n`

beforeAll(() => {
  repo = mkdtempSync(join(here, '.repo-environment-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' })
  git('init', '-q')
  git('config', 'user.email', 'agt@test.invalid')
  git('config', 'user.name', 'agt')
  git('config', 'commit.gpgsign', 'false')
  write('package.json', manifest('fixture', '1.0.0'))
  write('.gitignore', 'node_modules\n')
  write(
    'vitest.config.mjs',
    `export default { test: { projects: [
  { test: { name: 'a', root: './a', globalSetup: ['./setup.mjs'] } },
  { test: { name: 'b', root: './b' } },
] } }
`,
  )
  write('a/package.json', manifest('a', '1.0.0'))
  write('a/setup-data.mjs', 'export const seed = 1\n')
  write(
    'a/setup.mjs',
    "import { seed } from './setup-data.mjs'\nexport default function setup() {\n  if (!seed) throw new Error('no seed')\n}\n",
  )
  write(
    'a/a.test.js',
    "import { expect, test } from 'vitest'\ntest('a', () => expect(1).toBe(1))\n",
  )
  write('b/package.json', manifest('b', '1.0.0', ',"dependencies":{"a":"1.0.0"}'))
  // A lockfile stands for what is installed, so a range it did not change installs nothing new.
  write('package-lock.json', '{"lockfileVersion":3}\n')
  write(
    'b/b.test.js',
    "import { expect, test } from 'vitest'\ntest('b', () => expect(1).toBe(1))\n",
  )
  git('add', '-A')
  git('commit', '-qm', 'fixture')
})

afterAll(() => {
  rmSync(repo, { recursive: true, force: true })
})

test('environment is scoped to the project, and manifests count only for what Node reads', () => {
  expect(check().verdict.verdict).toBe('proven')
  // The first check observed what a's global setup loads; the second plans with it and reuses both.
  expect(check().verdict.tests).toMatchObject({ ran: 0 })

  write('a/setup-data.mjs', 'export const seed = 2\n')
  const scoped = check().verdict
  expect(scoped.tests).toMatchObject({ ran: 1, reused: 1 })
  expect(scoped.verdict).toBe('proven')

  for (const name of ['', 'a/', 'b/']) {
    const path = `${name}package.json`
    write(path, readFileSync(join(repo, path), 'utf8').replaceAll('1.0.0', '1.0.1'))
  }
  expect(check().verdict.tests).toMatchObject({ ran: 0, reused: 2 })

  write('b/package.json', manifest('b', '1.0.1', ',"imports":{"#x":"./b.test.js"}'))
  expect(check().verdict.tests).toMatchObject({ ran: 2 })
})
