import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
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

function agt(...args: string[]) {
  const result = spawnSync(process.execPath, [bin, ...args, '--json'], { cwd: repo, encoding: 'utf8' })
  const verdict = result.stdout ? JSON.parse(result.stdout) : null
  return { status: result.status, stderr: result.stderr, verdict }
}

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
  write('uses-keys.test.ts', `
    import { expect, test } from 'vitest'
    import { keys } from './src/hub'
    test('keys', () => { expect(keys()).toHaveLength(1); expect(keys()[0]).toBe('a') })
  `)
  write('uses-other.test.ts', `
    import { expect, test } from 'vitest'
    import { other } from './src/hub'
    test('other', () => { expect(other()).toBe(1) })
  `)
  write('reads-data.test.ts', `
    import { readFileSync } from 'node:fs'
    import { expect, test } from 'vitest'
    test('data', () => { expect(JSON.parse(readFileSync('data.json', 'utf8')).limit).toBe(1) })
  `)
  git('add', '-A')
  git('commit', '-qm', 'fixture')
}, 60_000)

afterAll(() => {
  rmSync(repo, { recursive: true, force: true })
})

test('proves the tree, then owes nothing', () => {
  const first = agt('check')
  expect(first.stderr).toBe('')
  expect(first.status).toBe(0)
  expect(first.verdict).toMatchObject({ verdict: 'proven', tests: { total: 3, ran: 3, reused: 0 } })

  expect(agt('check').verdict).toMatchObject({ verdict: 'proven', tests: { ran: 0, reused: 3 } })
})

test('a changed function owes only the test that executed it', () => {
  write('src/hub.ts', HUB('["a"]', '1 + 0'))
  const dry = agt('check', '--dry')
  expect(dry.verdict.owed).toMatchObject([
    { test: 'uses-other.test.ts', reasons: [{ kind: 'function-changed', file: 'src/hub.ts', name: 'other' }] },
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
  write('uses-keys.test.ts', `
    import { expect, test } from 'vitest'
    import { keys } from './src/hub'
    test('keys', () => { expect(keys()).toHaveLength(1) })
  `)
  const weakened = agt('check')
  expect(weakened.status).toBe(3)
  expect(weakened.verdict).toMatchObject({
    verdict: 'weakened',
    weakened: [{ kind: 'assertions-dropped', test: 'keys', from: 2, to: 1 }],
  })

  expect(agt('check').status).toBe(3)

  const accepted = spawnSync(process.execPath, [bin, 'accept', '--reason', 'covered elsewhere'], { cwd: repo, encoding: 'utf8' })
  expect(accepted.status).toBe(0)
  expect(agt('check').verdict.verdict).toBe('proven')
})

test('an environment variable a test read is part of what it proved', () => {
  write('reads-env.test.ts', `
    import { expect, test } from 'vitest'
    test('env', () => { expect(process.env.AGT_FIXTURE ?? 'unset').toBeTypeOf('string') })
  `)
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
    spawnSync(process.execPath, [bin, 'hook'], { cwd: repo, encoding: 'utf8', input: JSON.stringify(event) })
  const base = { session_id: 's1', cwd: repo }
  hook({ ...base, hook_event_name: 'PostToolUse', tool_input: { file_path: join(repo, 'src/hub.ts') } })
  write('src/hub.ts', HUB('["a"]', '2'))

  const first = hook({ ...base, hook_event_name: 'Stop' })
  expect(JSON.parse(first.stdout)).toMatchObject({ decision: 'block' })
  expect(JSON.parse(first.stdout).reason).toContain('src/hub.ts')

  expect(hook({ ...base, hook_event_name: 'Stop' }).stdout).toBe('')

  write('src/hub.ts', HUB('["a"]', '1 + 0'))
  expect(agt('check').status).toBe(0)
})

test('init replaces AgentTest and keeps everything else', () => {
  const agentTest = { hooks: [{ type: 'command', command: 'node platform/node_modules/x/bin/agenttest.mjs hook claude-code' }] }
  write('.claude/settings.json', JSON.stringify({
    hooks: { SessionStart: [agentTest], Stop: [agentTest, { hooks: [{ type: 'command', command: 'keep-me' }] }] },
  }))
  write('.mcp.json', JSON.stringify({ mcpServers: { agenttest: { command: 'node', args: ['x/agenttest.mjs', 'mcp'] }, other: { command: 'o' } } }))
  mkdirSync(join(repo, 'node_modules/agt/bin'), { recursive: true })
  writeFileSync(join(repo, 'node_modules/agt/bin/agt.mjs'), '')
  const run = spawnSync(process.execPath, [bin, 'init', '--claude-code', '--mcp'], { cwd: repo, encoding: 'utf8' })
  expect(run.stdout).toContain('replaced 2 AgentTest entries')
  const settings = JSON.parse(readFileSync(join(repo, '.claude/settings.json'), 'utf8'))
  expect(JSON.stringify(settings)).not.toContain('agenttest.mjs')
  expect(settings.hooks.SessionStart).toBeUndefined()
  expect(JSON.stringify(settings.hooks.Stop)).toContain('keep-me')
  expect(Object.keys(JSON.parse(readFileSync(join(repo, '.mcp.json'), 'utf8')).mcpServers)).toEqual(['other', 'agt'])
  rmSync(join(repo, '.claude'), { recursive: true })
  rmSync(join(repo, '.mcp.json'))
  rmSync(join(repo, 'node_modules'), { recursive: true })
})

test('init merges hooks and keeps what was there', () => {
  write('.claude/settings.json', '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"keep-me"}]}]}}')
  mkdirSync(join(repo, 'node_modules/agt/bin'), { recursive: true })
  writeFileSync(join(repo, 'node_modules/agt/bin/agt.mjs'), '')
  const run = spawnSync(process.execPath, [bin, 'init', '--claude-code', '--mcp'], { cwd: repo, encoding: 'utf8' })
  expect(run.status).toBe(0)
  const settings = JSON.parse(readFileSync(join(repo, '.claude/settings.json'), 'utf8'))
  expect(JSON.stringify(settings.hooks.Stop)).toContain('keep-me')
  expect(JSON.stringify(settings.hooks.Stop)).toContain('agt/bin/agt.mjs')
  spawnSync(process.execPath, [bin, 'init', '--claude-code'], { cwd: repo })
  expect(JSON.parse(readFileSync(join(repo, '.claude/settings.json'), 'utf8')).hooks.Stop).toHaveLength(2)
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
  write('sub/cwd.test.ts', `
    import { readFileSync } from 'node:fs'
    import { expect, test } from 'vitest'
    test('cwd', () => { expect(readFileSync('here.txt', 'utf8')).toBe('found') })
  `)
  const { verdict } = agt('check')
  expect(verdict.failures).toEqual([])
  expect(verdict.tests).toMatchObject({ total: 1, ran: 1 })
})
