import type { Evidence } from './types.ts'

export interface ClockReport {
  testFiles: number
  readers: number
  /** Call sites by the number of test files whose proof expires because of them, most first. */
  sites: { site: string; testFiles: number }[]
  /** Readers recorded before call sites were observed; rerun them to attribute them. */
  unattributed: number
}

/** Which call sites make proofs expire daily, so the clock can be pinned where it matters most. */
export function clockReport(records: readonly Evidence[]): ClockReport {
  const bySite = new Map<string, number>()
  let readers = 0
  let unattributed = 0
  for (const record of records) {
    if (record.clock === undefined) {
      continue
    }
    readers++
    if (!record.clockSites?.length) {
      unattributed++
      continue
    }
    for (const site of new Set(record.clockSites)) {
      bySite.set(site, (bySite.get(site) ?? 0) + 1)
    }
  }
  const sites = [...bySite]
    .map(([site, testFiles]) => ({ site, testFiles }))
    .sort((a, b) => b.testFiles - a.testFiles || a.site.localeCompare(b.site))
  return { testFiles: records.length, readers, sites, unattributed }
}

export function formatClockReport(report: ClockReport, limit = 20): string {
  if (report.readers === 0) {
    return `No test file reads the wall clock (${report.testFiles} with evidence).`
  }
  const lines = [
    `${report.readers} of ${report.testFiles} test files read the wall clock, so their proofs expire every day.`,
    'Test files  Call site',
    ...report.sites
      .slice(0, limit)
      .map(({ site, testFiles }) => `${String(testFiles).padStart(10)}  ${site}`),
  ]
  if (report.sites.length > limit) {
    lines.push(`  … ${report.sites.length - limit} more sites (--json lists all)`)
  }
  if (report.unattributed) {
    lines.push(
      `${report.unattributed} readers have no recorded call site; run agt check --all once.`,
    )
  }
  return lines.join('\n')
}
