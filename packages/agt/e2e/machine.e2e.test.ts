import { execFileSync, spawn } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, test } from 'vitest'

// Several agents, one machine: real `agt check` processes in separate worktrees of one repository, started
// together. Every test file records how many test files on the machine are running at that moment.
const here = dirname(fileURLToPath(import.meta.url))
const bin = resolve(here, '../bin/agt.mjs')
const FILES = 6
let repo: string
let worktrees: string[]
let scratch: string

function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' })
}

// Counts running files through marker files: create one, count them, hold, remove it.
const PROBE = (name: string) => `
import { mkdirSync, readdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
test('${name}', async () => {
  const dir = join(process.env.AGT_E2E_PROBE, 'active')
  mkdirSync(dir, { recursive: true })
  const me = join(dir, process.pid + '-${name}-' + Math.random().toString(36).slice(2))
  writeFileSync(me, '')
  appendFileSync(join(process.env.AGT_E2E_PROBE, 'running.log'), readdirSync(dir).length + '\\n')
  await new Promise((done) => setTimeout(done, 400))
  rmSync(me)
  expect(1).toBe(1)
})
`

beforeAll(() => {
  repo = mkdtempSync(join(here, '.repo-machine-'))
  git(repo, 'init', '-q')
  git(repo, 'config', 'user.email', 'agt@test.invalid')
  git(repo, 'config', 'user.name', 'agt')
  git(repo, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(repo, 'package.json'), '{"name":"fixture","type":"module"}')
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n')
  writeFileSync(join(repo, 'vitest.config.mjs'), 'export default {}')
  for (let index = 0; index < FILES; index++) {
    writeFileSync(join(repo, `probe-${index}.test.mjs`), PROBE(`probe-${index}`))
  }
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'probes')
  worktrees = ['b', 'c'].map((name) => {
    const path = `${repo}-${name}`
    git(repo, 'worktree', 'add', '-q', '--detach', path)
    return path
  })
  worktrees.unshift(repo)
  scratch = mkdtempSync(join(tmpdir(), 'agt-machine-e2e-'))
})

afterAll(() => {
  for (const path of [...worktrees].reverse()) {
    rmSync(path, { recursive: true, force: true })
  }
  rmSync(scratch, { recursive: true, force: true })
})

const check = (cwd: string, env: Record<string, string>) =>
  run(cwd, env, 'check', '--all', '--json')

function run(cwd: string, env: Record<string, string>, ...args: string[]): Promise<any> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd,
      env: { ...process.env, ...env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', fail)
    child.on('close', () => {
      try {
        done(JSON.parse(stdout))
      } catch {
        fail(new Error(`no verdict from ${cwd}: ${stderr || stdout}`))
      }
    })
  })
}

/**
 * Gives every worktree its own bytes, so no check can reuse another's work and each runs all its files: the
 * slot tests measure the budget alone. The same-bytes tests restore the committed files.
 */
function setBytes(distinct: boolean) {
  worktrees.forEach((cwd, index) => {
    git(cwd, 'checkout', '--', '.')
    if (distinct) {
      for (let file = 0; file < FILES; file++) {
        appendFileSync(join(cwd, `probe-${file}.test.mjs`), `// worktree ${index}\n`)
      }
    }
  })
}

/** Starts one check per worktree at once; returns their verdicts and the most files seen running together. */
async function agentsTogether(slots: number) {
  setBytes(true)
  const probe = join(scratch, `probe-${slots}`)
  mkdirSync(probe, { recursive: true })
  const env = {
    AGT_MACHINE_DIR: join(scratch, `machine-${slots}`),
    AGT_MACHINE_WORKERS: String(slots),
    AGT_E2E_PROBE: probe,
  }
  const verdicts = await Promise.all(worktrees.map((cwd) => check(cwd, env)))
  const counts = readFileSync(join(probe, 'running.log'), 'utf8').trim().split('\n').map(Number)
  return { verdicts, counts, peak: Math.max(...counts) }
}

test('checks from several agents together never run more files than the machine has slots', async () => {
  const { verdicts, counts, peak } = await agentsTogether(2)
  expect(verdicts.map((verdict) => verdict.verdict)).toEqual(['proven', 'proven', 'proven'])
  expect(counts).toHaveLength(FILES * worktrees.length)
  expect(peak).toBeLessThanOrEqual(2)
  for (const verdict of verdicts) {
    expect(verdict.machine).toMatchObject({ slots: 2 })
    expect(verdict.machine.peak).toBeLessThanOrEqual(2)
  }
  // Three checks on two slots: some of them waited for one.
  expect(verdicts.reduce((sum, verdict) => sum + verdict.machine.waitedMs, 0)).toBeGreaterThan(0)
})

test('control: with room for all of them, the same checks do overlap', async () => {
  const { peak } = await agentsTogether(12)
  expect(peak).toBeGreaterThan(2)
})

test('agents on the same bytes run each test file once between them, and both get the answer', async () => {
  // The two tests above leave proofs in the shared ledger; start from none, so every file is owed.
  rmSync(join(repo, '.git', 'agt'), { recursive: true, force: true })
  setBytes(false)
  const probe = join(scratch, 'probe-shared')
  mkdirSync(probe, { recursive: true })
  const env = {
    AGT_MACHINE_DIR: join(scratch, 'machine-shared'),
    AGT_MACHINE_WORKERS: '12',
    AGT_E2E_PROBE: probe,
  }
  const pair = worktrees.slice(0, 2)
  const verdicts = await Promise.all(pair.map((cwd) => run(cwd, env, 'check', '--json')))
  const executions = readFileSync(join(probe, 'running.log'), 'utf8').trim().split('\n').length
  expect(verdicts.map((verdict) => verdict.verdict)).toEqual(['proven', 'proven'])
  expect(executions).toBe(FILES)
  expect(verdicts.reduce((sum, verdict) => sum + verdict.tests.ran, 0)).toBe(FILES)
  expect(verdicts.reduce((sum, verdict) => sum + (verdict.machine.sharedProofs ?? 0), 0)).toBe(
    FILES,
  )
})

test('a check that runs its own work and then work it waited for counts and reports each file once', async () => {
  // Each agent has one file of its own (probe-0 differs) and five it shares with the other, one of which
  // fails: a failed proof is never shared, so whoever waited for it runs it in a second batch.
  rmSync(join(repo, '.git', 'agt'), { recursive: true, force: true })
  setBytes(false)
  const pair = worktrees.slice(0, 2)
  pair.forEach((cwd, index) => {
    appendFileSync(join(cwd, 'probe-0.test.mjs'), `// agent ${index}\n`)
    writeFileSync(
      join(cwd, 'probe-5.test.mjs'),
      `import { expect, test } from 'vitest'\ntest('fails', async () => {\n  await new Promise((done) => setTimeout(done, 400))\n  expect(1).toBe(2)\n})\n`,
    )
  })
  const probe = join(scratch, 'probe-batches')
  mkdirSync(probe, { recursive: true })
  const env = {
    AGT_MACHINE_DIR: join(scratch, 'machine-batches'),
    AGT_MACHINE_WORKERS: '12',
    AGT_E2E_PROBE: probe,
  }
  const verdicts = await Promise.all(pair.map((cwd) => run(cwd, env, 'check', '--json')))
  setBytes(false)
  for (const verdict of verdicts) {
    expect(verdict.verdict).toBe('failing')
    expect(verdict.tests.ran).toBeLessThanOrEqual(verdict.tests.total)
    expect(
      verdict.failures.filter(
        (failure: { testFile: string }) => failure.testFile === 'probe-5.test.mjs',
      ),
    ).toHaveLength(1)
  }
})

test('a waiting agent runs a file the other noted as failing at once, not after the other is done', async () => {
  rmSync(join(repo, '.git', 'agt'), { recursive: true, force: true })
  setBytes(false)
  const probe = join(scratch, 'probe-notes')
  mkdirSync(probe, { recursive: true })
  const stamp = (name: string, at: string) =>
    `appendFileSync(join(process.env.AGT_E2E_PROBE, 'times.log'), '${name} ${at} ' + Date.now() + '\\n')`
  const pair = worktrees.slice(0, 2)
  for (const cwd of pair) {
    for (let file = 0; file < FILES; file++) {
      rmSync(join(cwd, `probe-${file}.test.mjs`))
    }
    writeFileSync(
      join(cwd, 'slow.test.mjs'),
      `import { appendFileSync } from 'node:fs'\nimport { join } from 'node:path'\nimport { test } from 'vitest'\ntest('slow', async () => {\n  ${stamp('slow', 'start')}\n  await new Promise((done) => setTimeout(done, 3000))\n  ${stamp('slow', 'end')}\n})\n`,
    )
    writeFileSync(
      join(cwd, 'fails.test.mjs'),
      `import { appendFileSync } from 'node:fs'\nimport { join } from 'node:path'\nimport { expect, test } from 'vitest'\ntest('fails', () => {\n  ${stamp('fails', 'start')}\n  expect(1).toBe(2)\n})\n`,
    )
  }
  const machineDir = join(scratch, 'machine-notes')
  const env = { AGT_MACHINE_DIR: machineDir, AGT_MACHINE_WORKERS: '12', AGT_E2E_PROBE: probe }
  const first = run(pair[0], env, 'check', '--json')
  // The second agent starts once the first holds both files.
  const claims = join(machineDir, 'claims')
  for (let tries = 0; tries < 600; tries++) {
    if (
      existsSync(claims) &&
      readdirSync(claims).filter((name) => name.endsWith('.lock')).length === 2
    ) {
      break
    }
    await new Promise((done) => setTimeout(done, 50))
  }
  const second = run(pair[1], env, 'check', '--json')
  const verdicts = await Promise.all([first, second])
  for (const cwd of pair) {
    rmSync(join(cwd, 'slow.test.mjs'))
    rmSync(join(cwd, 'fails.test.mjs'))
  }
  setBytes(false)

  const times = readFileSync(join(probe, 'times.log'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split(' '))
  const at = (name: string, edge: string) =>
    times.filter(([n, e]) => n === name && e === edge).map(([, , ms]) => Number(ms))
  expect(verdicts.map((verdict) => verdict.verdict)).toEqual(['failing', 'failing'])
  expect(at('slow', 'start')).toHaveLength(1)
  expect(verdicts[1].machine.sharedProofs).toBe(1)
  const fails = at('fails', 'start')
  expect(fails).toHaveLength(2)
  expect(Math.max(...fails)).toBeLessThan(at('slow', 'end')[0])
})

test('a waiting agent runs a file whose proof will not hold for its bytes before the other is done', async () => {
  // Both trees have the same test file (one claim key), but it reads a module that differs between them:
  // the other agent's proof cannot hold here, which its provisional proof shows long before its batch ends.
  rmSync(join(repo, '.git', 'agt'), { recursive: true, force: true })
  setBytes(false)
  const probe = join(scratch, 'probe-provisional')
  mkdirSync(probe, { recursive: true })
  const stamp = (name: string, at: string) =>
    `appendFileSync(join(process.env.AGT_E2E_PROBE, 'times.log'), '${name} ${at} ' + Date.now() + '\\n')`
  const pair = worktrees.slice(0, 2)
  pair.forEach((cwd, index) => {
    for (let file = 0; file < FILES; file++) {
      rmSync(join(cwd, `probe-${file}.test.mjs`))
    }
    writeFileSync(
      join(cwd, 'slow.test.mjs'),
      `import { appendFileSync } from 'node:fs'\nimport { join } from 'node:path'\nimport { test } from 'vitest'\ntest('slow', async () => {\n  ${stamp('slow', 'start')}\n  await new Promise((done) => setTimeout(done, 3000))\n  ${stamp('slow', 'end')}\n})\n`,
    )
    writeFileSync(join(cwd, 'dep.mjs'), `export const value = ${index + 1}\n`)
    writeFileSync(
      join(cwd, 'diverge.test.mjs'),
      `import { appendFileSync } from 'node:fs'\nimport { join } from 'node:path'\nimport { expect, test } from 'vitest'\nimport { value } from './dep.mjs'\ntest('diverge', () => {\n  ${stamp('diverge', 'start')}\n  expect(value).toBeGreaterThan(0)\n})\n`,
    )
  })
  const machineDir = join(scratch, 'machine-provisional')
  const env = { AGT_MACHINE_DIR: machineDir, AGT_MACHINE_WORKERS: '12', AGT_E2E_PROBE: probe }
  const first = run(pair[0], env, 'check', '--json')
  const claims = join(machineDir, 'claims')
  for (let tries = 0; tries < 600; tries++) {
    if (
      existsSync(claims) &&
      readdirSync(claims).filter((name) => name.endsWith('.lock')).length === 2
    ) {
      break
    }
    await new Promise((done) => setTimeout(done, 50))
  }
  const second = run(pair[1], env, 'check', '--json')
  const verdicts = await Promise.all([first, second])
  for (const cwd of pair) {
    for (const name of ['slow.test.mjs', 'dep.mjs', 'diverge.test.mjs']) {
      rmSync(join(cwd, name))
    }
  }
  setBytes(false)

  const times = readFileSync(join(probe, 'times.log'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split(' '))
  const at = (name: string, edge: string) =>
    times.filter(([n, e]) => n === name && e === edge).map(([, , ms]) => Number(ms))
  expect(verdicts.map((verdict) => verdict.verdict)).toEqual(['proven', 'proven'])
  expect(at('slow', 'start')).toHaveLength(1)
  expect(verdicts[1].machine.sharedProofs).toBe(1)
  const diverge = at('diverge', 'start')
  expect(diverge).toHaveLength(2)
  expect(Math.max(...diverge)).toBeLessThan(at('slow', 'end')[0])
})

test('with a global setup, the waiting agent still reuses what the other proved for these bytes', async () => {
  // The other check keys its proofs by what its global setup loaded, known only after it ran; the waiter
  // planned before that. On a fresh ledger the two environments differ unless the waiter recomputes.
  rmSync(join(repo, '.git', 'agt'), { recursive: true, force: true })
  setBytes(false)
  const pair = worktrees.slice(0, 2)
  for (const cwd of pair) {
    writeFileSync(join(cwd, 'setup-data.txt'), 'seed\n')
    writeFileSync(
      join(cwd, 'global-setup.mjs'),
      `import { readFileSync } from 'node:fs'\nexport default function setup() {\n  readFileSync(new URL('./setup-data.txt', import.meta.url), 'utf8')\n}\n`,
    )
    writeFileSync(
      join(cwd, 'vitest.config.mjs'),
      `export default { test: { globalSetup: ['./global-setup.mjs'] } }\n`,
    )
  }
  const probe = join(scratch, 'probe-setup')
  mkdirSync(probe, { recursive: true })
  const machineDir = join(scratch, 'machine-setup')
  const env = { AGT_MACHINE_DIR: machineDir, AGT_MACHINE_WORKERS: '12', AGT_E2E_PROBE: probe }
  const first = run(pair[0], env, 'check', '--json')
  const claims = join(machineDir, 'claims')
  for (let tries = 0; tries < 600; tries++) {
    if (
      existsSync(claims) &&
      readdirSync(claims).filter((name) => name.endsWith('.lock')).length === FILES
    ) {
      break
    }
    await new Promise((done) => setTimeout(done, 50))
  }
  const second = run(pair[1], env, 'check', '--json')
  const verdicts = await Promise.all([first, second])
  for (const cwd of pair) {
    rmSync(join(cwd, 'setup-data.txt'))
    rmSync(join(cwd, 'global-setup.mjs'))
  }
  setBytes(false)

  const executions = readFileSync(join(probe, 'running.log'), 'utf8').trim().split('\n').length
  expect(verdicts.map((verdict) => verdict.verdict)).toEqual(['proven', 'proven'])
  expect(verdicts[1].machine.sharedProofs).toBe(FILES)
  expect(executions).toBe(FILES)
})

test('control: without the shared machine directory, the same two agents both run everything', async () => {
  rmSync(join(repo, '.git', 'agt'), { recursive: true, force: true })
  setBytes(false)
  const probe = join(scratch, 'probe-apart')
  mkdirSync(probe, { recursive: true })
  const pair = worktrees.slice(0, 2)
  const verdicts = await Promise.all(
    pair.map((cwd, index) =>
      run(
        cwd,
        {
          AGT_MACHINE_DIR: join(scratch, `machine-apart-${index}`),
          AGT_MACHINE_WORKERS: '12',
          AGT_E2E_PROBE: probe,
        },
        'check',
        '--json',
      ),
    ),
  )
  const executions = readFileSync(join(probe, 'running.log'), 'utf8').trim().split('\n').length
  expect(verdicts.map((verdict) => verdict.verdict)).toEqual(['proven', 'proven'])
  expect(executions).toBe(2 * FILES)
})
