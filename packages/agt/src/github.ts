import type { Verdict } from './types.ts'
import { appendFileSync } from 'node:fs'
import { sha1 } from './ledger.ts'

/** Fetch at publish time: the workflow ID token is short-lived, and a suite may take minutes. */
export async function githubActionsToken() {
  const audience = process.env.AGT_TEAM_GITHUB_AUDIENCE
  const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  if (!audience || !requestUrl || !requestToken) {
    throw new Error('GitHub OIDC requires AGT_TEAM_GITHUB_AUDIENCE and a job with id-token: write')
  }
  const url = new URL(requestUrl)
  if (
    url.protocol !== 'https:' ||
    !url.hostname.endsWith('.actions.githubusercontent.com') ||
    url.username ||
    url.password
  ) {
    throw new Error('Invalid GitHub Actions OIDC endpoint')
  }
  url.searchParams.set('audience', audience)
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${requestToken}` },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) {
    throw new Error(`GitHub Actions OIDC returned HTTP ${response.status}`)
  }
  const body: { value?: string } = await response.json()
  if (typeof body.value !== 'string' || !body.value) {
    throw new Error('GitHub Actions OIDC returned no token')
  }
  return body.value
}

export function writeGithubSummary(verdict: Verdict, path: string, commit?: string): void {
  const rows = (verdict.suites ?? []).map((suite) =>
    suite.verdict === 'unavailable'
      ? `| ${suite.suite} | unavailable | — | — | — |`
      : `| ${suite.suite} | ${suite.verdict} | ${suite.tests.ran} | ${suite.tests.reused} | ${suite.tests.total} |`,
  )
  const head = `**Verdict:** \`${verdict.verdict}\` · **State:** \`${verdict.state}\`\n`
  const cleanCheckout =
    commit && /^[a-f0-9]{40}$/.test(commit) && verdict.state === `st_${sha1(commit).slice(0, 20)}`
  const sha = cleanCheckout ? `**Commit:** \`${commit}\`\n` : ''
  appendFileSync(
    path,
    [
      '## AgentTest',
      '',
      `${head}${sha}`,
      '| Suite | Result | Executed | Reused | Total |',
      '| --- | --- | ---: | ---: | ---: |',
      ...rows,
      '',
      '',
    ].join('\n'),
    'utf8',
  )
}
