import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

function check(cwd: string, env: Record<string, string>): Promise<any> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [bin, 'check', '--all', '--json'], {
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

/** Starts one check per worktree at once; returns their verdicts and the most files seen running together. */
async function agentsTogether(slots: number) {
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
