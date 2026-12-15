import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { barrierDir } from './fixture.mjs'

function git(root, args, input) {
  return execFileSync('git', args, {
    cwd: root,
    input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

function inside(root, path) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\')
}

function commit(root, revision) {
  return git(root, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`]).trim()
}

export function prepareReplay(source, destination, revision) {
  const npm = process.env.npm_execpath
  if (!npm?.endsWith('npm-cli.js')) {
    throw new Error('Use npm run bench -- --repo <directory> --commit <revision> for a replay')
  }
  const repo = git(source, ['rev-parse', '--show-toplevel']).trim()
  const baseCommit = commit(repo, revision)
  git(source, [
    '-c',
    'core.longpaths=true',
    'clone',
    '--quiet',
    '--shared',
    '--no-checkout',
    '--',
    repo,
    destination,
  ])
  git(destination, [
    '-c',
    'core.hooksPath=.git/no-hooks',
    'checkout',
    '--quiet',
    '--detach',
    baseCommit,
  ])
  git(destination, ['config', '--local', 'core.longpaths', 'true'])
  const file = join(destination, 'agt.config.json')
  const config = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  const cwd = resolve(destination, config.directory ?? '.')
  if (!inside(destination, cwd)) {
    throw new Error('The AGT project directory must be inside the replay clone')
  }
  if (!existsSync(join(cwd, 'package-lock.json'))) {
    throw new Error('Replay requires an npm lockfile in the AGT project directory')
  }
  try {
    execFileSync(process.execPath, [npm, 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
  } catch (error) {
    throw new Error(
      `Could not install replay dependencies: ${error.stderr?.toString().trim() || error.message}`,
    )
  }
  mkdirSync(join(destination, barrierDir))
  const suites = config.suites ?? ['vitest']
  if (
    !Array.isArray(suites) ||
    !suites.length ||
    suites.some((suite) => !['vitest', 'playwright'].includes(suite))
  ) {
    throw new Error('Replay supports the Vitest and Playwright suites configured in AGT')
  }
  return { cwd, suites, projects: config.project ?? [], baseCommit }
}

export function replayPatch(root, revision, files, reverse) {
  const id = commit(root, revision)
  const patch = git(root, [
    'diff',
    '--binary',
    '--full-index',
    '--no-ext-diff',
    `${id}^`,
    id,
    '--',
    ...files,
  ])
  if (!patch) {
    return { id, skip: 'no changes match the requested paths' }
  }
  const args = reverse ? ['--reverse'] : []
  try {
    git(root, ['apply', '--index', '--check', ...args, '-'], patch)
  } catch (error) {
    return { id, skip: error.stderr?.toString().trim() || error.message }
  }
  git(root, ['apply', '--index', ...args, '-'], patch)
  return {
    id,
    restore: () => git(root, ['apply', '--index', ...(reverse ? [] : ['--reverse']), '-'], patch),
  }
}
