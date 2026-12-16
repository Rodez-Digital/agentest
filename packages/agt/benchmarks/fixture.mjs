import { execFileSync } from 'node:child_process'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const packageDir = fileURLToPath(new URL('../', import.meta.url))
export const barrierDir = '.git/agt-bench'
export const leafSource = 'src/part-0.mjs'
export const leafTest = 'unit/part-0.test.mjs'
export const barrierSource = 'src/barrier.mjs'
export const barrierTest = 'unit/barrier.test.mjs'
export const browserTest = 'browser/journey.spec.mjs'

export function write(root, file, body) {
  const path = join(root, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}

export function partSource(value) {
  return `export function read() { return ${value} }\n`
}

export function partTest(index, withAssertions = true) {
  const shared = index % 4 === 1
  return `
import { expect, test } from '@rodez-digital/agt/unit'
import { read } from '../src/part-${index}.mjs'
${shared ? "import { readFileSync } from 'node:fs'" : ''}

test('part ${index}', () => {
  ${withAssertions ? `expect(read()).toBe(${index + 7})` : 'read()'}
  ${shared ? "expect(JSON.parse(readFileSync(new URL('../shared.json', import.meta.url), 'utf8')).limit).toBe(10)" : ''}
})
`
}

export function createFixture(root, { size, browser, agtPackage }) {
  write(
    root,
    'package.json',
    JSON.stringify({ name: 'agt-benchmark', private: true, type: 'module' }),
  )
  write(root, '.gitignore', 'node_modules/\n')
  if (agtPackage) {
    const npm = process.env.npm_execpath
    if (!npm?.endsWith('npm-cli.js')) {
      throw new Error('Use npm run bench -- --tarball <file> to install a standalone package')
    }
    try {
      execFileSync(
        process.execPath,
        [npm, 'install', '--save-dev', '--ignore-scripts', '--no-audit', '--no-fund', agtPackage],
        {
          cwd: root,
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      )
    } catch (error) {
      throw new Error(
        `Could not install standalone AGT: ${error.stderr?.toString().trim() || error.message}`,
      )
    }
  } else {
    mkdirSync(join(root, 'node_modules'))
    mkdirSync(join(root, 'node_modules/@rodez-digital'), { recursive: true })
    symlinkSync(packageDir, join(root, 'node_modules/@rodez-digital/agt'), 'junction')
  }

  write(
    root,
    'agt.config.json',
    JSON.stringify({ suites: browser ? ['vitest', 'playwright'] : ['vitest'] }),
  )
  write(
    root,
    'vitest.config.mjs',
    `
import { defineConfig } from '@rodez-digital/agt/unit/config'
export default defineConfig({ test: { include: ['unit/**/*.test.mjs'], maxWorkers: 1 } })
`,
  )
  write(root, 'shared.json', '{"limit":10}\n')
  for (let index = 0; index < size; index++) {
    write(root, `src/part-${index}.mjs`, partSource(index + 7))
    write(root, `unit/part-${index}.test.mjs`, partTest(index))
  }
  write(root, barrierSource, partSource(7))
  write(
    root,
    barrierTest,
    `
import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, test } from '@rodez-digital/agt/unit'
import { read } from '../src/barrier.mjs'

test('checks a value while edits may be in flight', async () => {
  expect(read()).toBe(7)
  if (existsSync('${barrierDir}/runner-error')) {
    setTimeout(() => { throw new Error('injected benchmark runner error') }, 0)
    await sleep(50)
  }
  if (!process.env.AGT_BENCH_BARRIER) return
  writeFileSync('${barrierDir}/ready', '')
  const deadline = Date.now() + 10_000
  while (!existsSync('${barrierDir}/release')) {
    if (Date.now() >= deadline) throw new Error('benchmark barrier timed out')
    await sleep(20)
  }
})
`,
  )
  if (browser) {
    write(
      root,
      'playwright.config.mjs',
      `
import { defineConfig } from '@rodez-digital/agt/browser'
export default defineConfig({ testDir: 'browser', workers: 1, use: { browserName: 'chromium', trace: 'retain-on-failure' } })
`,
    )
    write(root, 'browser/index.html', '<h1>AgentTest</h1>\n')
    write(
      root,
      browserTest,
      `
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { expect, test } from '@rodez-digital/agt/browser'

test('loads the application page', async ({ page }) => {
  const html = await readFile(new URL('./index.html', import.meta.url))
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end(html)
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    await page.goto('http://127.0.0.1:' + server.address().port)
    await expect(page.getByRole('heading', { name: 'AgentTest' })).toBeVisible({ timeout: 500 })
  }
  finally {
    await new Promise(resolve => server.close(resolve))
  }
})
`,
    )
  }
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] })
  git('init', '--quiet')
  git('config', '--local', 'core.autocrlf', 'false')
  git('add', '--all')
  git(
    '-c',
    'user.name=AGT Benchmark',
    '-c',
    'user.email=benchmark@example.invalid',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=.git/no-hooks',
    'commit',
    '--quiet',
    '--message',
    'Baseline',
  )
  mkdirSync(join(root, barrierDir))
}
