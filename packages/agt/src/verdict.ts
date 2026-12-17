import type { Evidence, Failure, Verdict, Weakening } from './types.ts'
import { createHash } from 'node:crypto'

/** An answer an agent can afford to read. The ledger keeps everything else. */
export const MAX_FAILURES = 10

/** Failures with one cause usually differ only in names and numbers, so those do not split a group. */
export function failureGroup(message: string): string {
  const shape = message
    .split('\n')[0]!
    .replace(/(['"`]).*?\1/g, '<v>')
    .replace(/\d+/g, '<n>')
  return createHash('sha1').update(shape).digest('hex').slice(0, 8)
}

/** Compares what a test file asserts now with the strongest it has been. Facts only, no judgment. */
export function compareStrength(evidence: Evidence): Weakening[] {
  const out: Weakening[] = []
  const file = evidence.test
  const skippedNow = new Set(evidence.skipped)
  for (const [test, from] of Object.entries(evidence.baseline)) {
    const to = evidence.assertions[test]
    if (skippedNow.has(test)) {
      out.push({ kind: 'test-skipped', file, test })
    } else if (to === undefined) {
      // A failing test throws before its count is recorded; it is reported as a failure instead.
      if (evidence.outcome === 'passed') {
        out.push({ kind: 'test-removed', file, test })
      }
    } else if (to < from) {
      out.push({ kind: 'assertions-dropped', file, test, from, to })
    }
  }
  for (const [snapshot, hash] of Object.entries(evidence.snapshots)) {
    const now = evidence.reads[snapshot]
    if (now !== undefined && now !== hash) {
      out.push({ kind: 'snapshot-rewritten', file, snapshot })
    }
  }
  return out
}

/** The first version of a snapshot stands until accepted, so `-u` cannot quietly move what a test pins. */
export function nextSnapshots(
  previous: Record<string, string> | undefined,
  reads: Evidence['reads'],
): Record<string, string> {
  const snapshots = { ...previous }
  for (const [path, hash] of Object.entries(reads)) {
    if (path.endsWith('.snap') && hash !== null) {
      snapshots[path] ??= hash
    }
  }
  return snapshots
}

/** Keeps the old count of a test that got weaker, and of one that failed or went missing. */
export function nextBaseline(
  previous: Record<string, number> | undefined,
  assertions: Record<string, number>,
): Record<string, number> {
  const baseline = { ...previous }
  for (const [test, count] of Object.entries(assertions)) {
    baseline[test] = Math.max(baseline[test] ?? 0, count)
  }
  return baseline
}

export function buildVerdict(input: {
  state: string
  total: number
  ran: number
  reused: number
  failures: Failure[]
  weakened: Weakening[]
  unproven: Verdict['unproven']
  workers: number
  waitedMs: number
  durationMs: number
  machine?: Verdict['machine']
}): Verdict {
  const { failures, weakened, unproven } = input
  // One failure per cause first, so a cap never hides a whole cause behind copies of another.
  const seen = new Set<string>()
  const distinct: Failure[] = []
  const copies: Failure[] = []
  for (const failure of failures) {
    if (seen.has(failure.group)) {
      copies.push(failure)
    } else {
      seen.add(failure.group)
      distinct.push(failure)
    }
  }
  const shown = [...distinct, ...copies].slice(0, MAX_FAILURES)
  return {
    verdict:
      failures.length > 0
        ? 'failing'
        : unproven.length > 0
          ? 'unproven'
          : weakened.length > 0
            ? 'weakened'
            : 'proven',
    state: input.state,
    tests: { total: input.total, ran: input.ran, reused: input.reused },
    failures: shown,
    omittedFailures: failures.length - shown.length,
    failingFiles: [...new Set(failures.map((failure) => failure.testFile))].sort(),
    weakened,
    unproven,
    workers: input.workers,
    waitedMs: input.waitedMs,
    durationMs: input.durationMs,
    ...(input.machine && { machine: input.machine }),
  }
}

export function exitCode(verdict: Verdict['verdict']): number {
  return { proven: 0, failing: 1, unproven: 2, weakened: 3 }[verdict]
}

export function describeSuspect(reason: Failure['suspects'][number]): string {
  switch (reason.kind) {
    case 'function-changed':
      return `${reason.file}: ${reason.name} changed`
    case 'binding-used':
      return `${reason.file}: ${reason.name} via ${reason.usedIn}`
    case 'dependency-path': {
      const path = reason.path
        .map((step) => (step.kind === 'test' ? step.file : `${step.file}#${step.symbol}`))
        .join(' → ')
      return reason.snapshot === 'before' ? `${path} (before the change)` : path
    }
    case 'module-changed':
      return `${reason.file}: ${reason.detail}`
    case 'module-removed':
      return `${reason.file}: removed`
    case 'read-changed':
      return `${reason.file}: file it reads changed`
    case 'listing-changed':
      return `${reason.dir}: directory it lists changed`
    case 'test-changed':
      return `${reason.file}: the test itself changed`
    case 'opaque-tree-changed':
      return `it runs \`${reason.process}\` and the tree changed`
    case 'env-changed':
      return `environment variable ${reason.name} changed`
    case 'clock-changed':
      return `it read the clock on ${reason.day}, and the day has changed`
    case 'audit-sample':
      return `audit: re-running a proof imported in bundle ${reason.bundle.slice(0, 12)}`
    default:
      return reason.kind
  }
}

/** The default output. An agent reads this, so every line is a fact it can act on. */
export function formatVerdict(v: Verdict): string {
  const lines = [
    `${v.verdict.toUpperCase()} ${v.state}: ${v.tests.ran} ran, ${v.tests.reused} still proven, ${v.tests.total} total, ${Math.round(v.durationMs / 100) / 10}s`,
  ]
  if (v.suites && v.suites.length > 1) {
    for (const suite of v.suites) {
      const detail =
        suite.verdict === 'unavailable'
          ? suite.reason
          : `${suite.tests.ran} ran, ${suite.tests.reused} reused, ${suite.tests.total} total`
      lines.push(`  ${suite.suite}: ${suite.verdict} (${detail})`)
    }
  }
  for (const failure of v.failures) {
    const at = failure.line ? `${failure.file}:${failure.line}` : failure.file
    lines.push('', `FAIL ${at}`, `  ${failure.test}`, `  ${failure.message.split('\n')[0]}`)
    if (failure.diff) {
      lines.push(...failure.diff.split('\n').map((line) => `  ${line}`))
    }
    for (const suspect of failure.suspects.slice(0, 3)) {
      lines.push(`  suspect: ${describeSuspect(suspect)}`)
    }
  }
  if (v.omittedFailures > 0) {
    lines.push('', `${v.omittedFailures} more failures not shown`)
  }
  for (const item of v.weakened) {
    const what =
      item.kind === 'test-file-deleted'
        ? `test file deleted: ${item.file}`
        : item.kind === 'snapshot-rewritten'
          ? `snapshot rewritten: ${item.snapshot}`
          : item.kind === 'assertions-dropped'
            ? `assertions ${item.from} -> ${item.to}: ${item.file} > ${item.test}`
            : `${item.kind === 'test-skipped' ? 'now skipped' : 'removed'}: ${item.file} > ${item.test}`
    lines.push(`WEAKENED ${what}`)
  }
  for (const item of v.unproven) {
    lines.push(`UNPROVEN ${item.test}: ${item.reason}`)
  }
  for (const path of v.artifacts ?? []) {
    lines.push(`Artifacts: ${path}`)
  }
  return lines.join('\n')
}
