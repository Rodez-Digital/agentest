import type { ResolvedConfig } from './config.ts'
import type { sharedImpactMap } from './impact-report.ts'
import type { Verdict } from './types.ts'
import { createHash } from 'node:crypto'
import { importBundleBytes, packBundle } from './bundle.ts'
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
      const { error } = ((await response.json().catch(() => ({}))) ?? {}) as { error?: string }
      throw Object.assign(
        new Error(`AGT Team returned HTTP ${response.status}${error ? `: ${error}` : ''}`),
        { status: response.status },
      )
    }
    return response.json()
  }
}

/** Bundle bytes travel through signed storage URLs: HTTPS on a Google storage host, or loopback. */
function storageUrl(value: unknown): URL {
  const url = new URL(String(value))
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (
    url.username ||
    url.password ||
    !(
      (url.protocol === 'https:' && /(^|\.)storage\.googleapis\.com$/.test(url.hostname)) ||
      (url.protocol === 'http:' && loopback)
    )
  ) {
    throw new Error('AGT Team returned an unexpected storage address')
  }
  return url
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

/**
 * After a fresh shared check, publishes this ledger's passing proofs. Team records the workflow that
 * produced them (verified through GitHub OIDC); the bytes go straight to storage.
 */
export async function publishProofs(cwd: string): Promise<{ id: string; records: number; size: number }> {
  const publish = endpoint('AGT_TEAM_WRITE_TOKEN')
  const commit = cleanCommit(openRepository(cwd).root)
  const { bytes, records } = packBundle(cwd, 'agt check --share')
  const declared = (await publish('v1/bundles', {
    commit,
    sha256: sha256(bytes),
    size: bytes.length,
    records,
  })) as { id: string; upload: { url: string; headers: Record<string, string> } }
  const upload = await fetch(storageUrl(declared.upload.url), {
    method: 'PUT',
    headers: declared.upload.headers,
    body: new Uint8Array(bytes),
    redirect: 'error',
    signal: AbortSignal.timeout(300_000),
  })
  if (!upload.ok) {
    throw new Error(`the proof bundle upload returned HTTP ${upload.status}`)
  }
  return { id: declared.id, records, size: bytes.length }
}

/**
 * Downloads the newest proof bundle CI published to Team and imports it. Its bytes must match the
 * SHA-256 Team recorded from the publishing workflow, and its proofs are attributed to that verified
 * workflow, so one refuted proof distrusts everything that workflow publishes. The proofs are claims:
 * `agt check` audits them like any imported bundle.
 */
export async function pullProofs(cwd: string): Promise<{
  bundle: string
  records: number
  status: string
  commit: string
  producer: string
  publishedAt: string
}> {
  const read = endpoint('AGT_TEAM_READ_TOKEN')
  const latest = (await read('v1/bundles/latest')) as {
    id: string
    commit: string
    sha256: string
    size: number
    producer: string
    createdAt: string
    download: string
  }
  if (!Number.isSafeInteger(latest.size) || latest.size < 1 || latest.size > MAX_PULL_BYTES) {
    throw new Error('AGT Team described a bundle of an unexpected size')
  }
  const response = await fetch(storageUrl(latest.download), {
    redirect: 'error',
    signal: AbortSignal.timeout(300_000),
  })
  if (!response.ok) {
    throw new Error(`the proof bundle download returned HTTP ${response.status}`)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.length !== latest.size || sha256(bytes) !== latest.sha256) {
    throw new Error('the downloaded proof bundle does not match what the publishing workflow declared')
  }
  const result = importBundleBytes(cwd, bytes, {
    name: `bundle ${latest.id}`,
    producer: `github:${latest.producer}`,
  })
  return {
    ...result,
    commit: latest.commit,
    producer: `github:${latest.producer}`,
    publishedAt: latest.createdAt,
  }
}

const MAX_PULL_BYTES = 64 * 1024 * 1024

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
