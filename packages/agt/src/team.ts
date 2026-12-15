import type { ResolvedConfig } from './config.ts'
import type { sharedImpactMap } from './impact-report.ts'
import type { Verdict } from './types.ts'
import { githubActionsToken } from './github.ts'
import { cleanCommit, openRepository, sha1 } from './ledger.ts'

function endpoint(tokenName: 'AGT_TEAM_READ_TOKEN' | 'AGT_TEAM_WRITE_TOKEN') {
  const configured = process.env.AGT_TEAM_URL
  const token = process.env[tokenName]
  const github = tokenName === 'AGT_TEAM_WRITE_TOKEN' && process.env.AGT_TEAM_GITHUB_AUDIENCE
  if (!configured || (!token && !github)) {
    throw new Error(`Set AGT_TEAM_URL and ${tokenName} to use shared checks`)
  }
  const base = new URL(configured)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
  if (
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback))
  ) {
    throw new Error('AGT_TEAM_URL must be HTTPS (HTTP is allowed on loopback only)')
  }
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/`
  return async (path: string, report?: object): Promise<unknown> => {
    const bearer = token ?? (await githubActionsToken())
    const response = await fetch(new URL(path, base), {
      method: report ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(report ? { 'content-type': 'application/json' } : {}),
      },
      body: report && JSON.stringify(report),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) {
      throw new Error(`AGT Team returned HTTP ${response.status}`)
    }
    return response.json()
  }
}

/** CI can publish a fresh observation of a committed tree, never a proof lifted from an earlier run. */
export function prepareShare(
  config: ResolvedConfig,
): (verdict: Verdict, impact?: ReturnType<typeof sharedImpactMap>) => Promise<void> {
  const publish = endpoint('AGT_TEAM_WRITE_TOKEN')
  const repository = process.env.AGT_TEAM_REPOSITORY ?? process.env.GITHUB_REPOSITORY
  if (!repository) {
    throw new Error('Set AGT_TEAM_REPOSITORY to identify the repository')
  }
  const { root } = openRepository(config.cwd)
  const commit = cleanCommit(root)
  const state = `st_${sha1(commit).slice(0, 20)}`

  return async (verdict, impact) => {
    if (
      cleanCommit(root) !== commit ||
      verdict.state !== state ||
      (impact && impact.state !== state)
    ) {
      throw new Error('The checkout changed during the check; run again from a clean commit')
    }
    if (verdict.verdict === 'proven' && verdict.tests.ran === 0) {
      throw new Error('A shared passing check must execute at least one test file')
    }
    await publish('v1/checks', {
      repository,
      commit,
      state,
      verdict: verdict.verdict,
      projects: config.project ?? [],
      durationMs: Math.round(verdict.durationMs),
      runner: { node: process.version, os: process.platform, arch: process.arch },
      suites: verdict.suites?.map((suite) =>
        suite.verdict === 'unavailable'
          ? { suite: suite.suite, verdict: suite.verdict }
          : { suite: suite.suite, verdict: suite.verdict, tests: suite.tests },
      ),
      ...(impact && { impact }),
    })
  }
}

export async function sharedChecks(cwd: string, commit?: string): Promise<unknown> {
  const read = endpoint('AGT_TEAM_READ_TOKEN')
  const sha = commit ?? cleanCommit(openRepository(cwd).root)
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) {
    throw new Error('Pass a full commit SHA with --commit')
  }
  return read(`v1/checks/${sha}`)
}
