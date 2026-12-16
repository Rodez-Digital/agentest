import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const npm = process.env.npm_execpath
const input = process.argv[2]
if (!input || !npm || basename(npm) !== 'npm-cli.js') {
  throw new Error('Run npm run pack:standalone -- <directory containing the workspace tarballs>')
}

const tarballs = resolve(input)
const out = join(tarballs, 'standalone')
const stage = mkdtempSync(join(tmpdir(), 'agt-pack-'))
const pkg = join(stage, 'package')
const manifestPath = join(pkg, 'package.json')
const agt = readJson(new URL('../package.json', import.meta.url))
const vitest = readJson(new URL('../../vitest/package.json', import.meta.url))
const mocker = readJson(new URL('../../mocker/package.json', import.meta.url))

try {
  // pnpm names a scoped package's tarball without the @ and with the slash as a dash.
  const tarball = `${agt.name.replace(/^@/, '').replace('/', '-')}-${agt.version}.tgz`
  execFileSync('tar', ['-xf', join(tarballs, tarball), '-C', stage])
  const manifest = readJson(manifestPath)
  const bundles = [
    { name: 'vitest', version: vitest.version, file: `vitest-${vitest.version}.tgz` },
    {
      name: '@vitest/mocker',
      version: mocker.version,
      file: `vitest-mocker-${mocker.version}.tgz`,
    },
  ]
  for (const { name, file } of bundles) {
    copyFileSync(join(tarballs, file), join(stage, file))
    manifest.dependencies[name] = `file:../${file}`
  }
  manifest.dependencies['@playwright/test'] = readJson(
    require.resolve('@playwright/test/package.json'),
  ).version
  manifest.bundleDependencies = bundles.map(({ name }) => name)
  // The bundled Vitest imports `vite`. As a plain dependency pinned to the workspace version, npm nests it
  // under this package whenever the project has another vite, inside the bundled area, and leaves it empty:
  // nothing can import vite and agt cannot run. As a peer it always sits beside the project's own, using
  // the project's vite when it is in range and installing one otherwise.
  delete manifest.dependencies.vite
  manifest.peerDependencies = { ...manifest.peerDependencies, vite: vitest.peerDependencies.vite }
  // The workspace package stays private so only this bundled build can be published.
  delete manifest.private
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  execFileSync(process.execPath, [npm, 'install', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: pkg,
    stdio: 'inherit',
  })

  for (const { name, version } of bundles) {
    manifest.dependencies[name] = version
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  mkdirSync(out, { recursive: true })
  execFileSync(process.execPath, [npm, 'pack', '--pack-destination', out], {
    cwd: pkg,
    stdio: 'inherit',
  })
} finally {
  rmSync(stage, { recursive: true, force: true })
}
