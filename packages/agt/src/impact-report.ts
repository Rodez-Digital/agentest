import type { CheckResult } from './check.ts'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { describeSuspect } from './verdict.ts'

const IMPACT_MARKER = '<script type="application/json" id="impact-data">'

export class ImpactOutputExists extends Error {
  constructor(readonly path: string) {
    super(`${path} exists and is not an agt impact map; choose another --output`)
  }
}

export function writeImpactReport(output: string, result: CheckResult): void {
  const template = readFileSync(new URL('../assets/impact.html', import.meta.url), 'utf8')
  const data = {
    state: result.verdict.state,
    total: result.verdict.tests.total,
    reused: result.verdict.tests.reused,
    cautions: result.verdict.unproven.filter((item) => item.test.startsWith('(')),
    selected: result.owed.map(({ test, project, suite, reasons }) => ({
      file: test,
      project,
      suite,
      paths: reasons
        .filter((reason) => reason.kind === 'dependency-path')
        .map((reason) => ({ steps: reason.path, before: reason.snapshot === 'before' })),
      reasons: reasons
        .filter((reason) => reason.kind !== 'dependency-path')
        .map((reason) =>
          reason.kind === 'opaque-tree-changed'
            ? 'An unobserved subprocess ran on a different tree.'
            : describeSuspect(reason),
        ),
    })),
    observed: result.observed ?? [],
  }
  // Paths are repository-controlled. JSON must not be able to close the script element.
  const embedded = JSON.stringify(data).replaceAll('<', '\\u003c')
  // Regenerating a map replaces the previous one; any other file at that path is left alone.
  if (existsSync(output) && !readFileSync(output, 'utf8').includes(IMPACT_MARKER)) {
    throw new ImpactOutputExists(output)
  }
  writeFileSync(
    output,
    template.replace('<!--AGT_IMPACT_DATA-->', () => embedded),
  )
}

const portablePath = (file: string) =>
  file.length <= 320 &&
  // oxlint-disable-next-line no-control-regex -- control characters are what this rejects
  !/[:\\\u0000-\u001F\u007F]/.test(file) &&
  file.split('/').every((part) => part && part !== '.' && part !== '..')
// oxlint-disable-next-line no-control-regex -- control characters are what this rejects
const shortName = (value: string) => value.length <= 160 && !/[\u0000-\u001F\u007F]/.test(value)

/** Project only path labels and recorded relationships. The local view's details stay local. */
export function sharedImpactMap(plan: CheckResult, observed: CheckResult['observed']) {
  let remaining = 128 * 1024 - 256
  let truncated = false
  function bounded<T>(items: Iterable<T>): T[] {
    const result: T[] = []
    for (const item of items) {
      const size = Buffer.byteLength(JSON.stringify(item)) + 1
      if (result.length >= 512 || size > remaining) {
        truncated = true
        continue
      }
      result.push(item)
      remaining -= size
    }
    return result
  }
  const selected = bounded(
    plan.owed
      .flatMap(({ test, project, suite, reasons }) => {
        if (!portablePath(test) || !shortName(project)) {
          truncated = true
          return []
        }
        const paths = reasons.flatMap((reason) => {
          if (reason.kind !== 'dependency-path') {
            return []
          }
          if (
            reason.path.length > 32 ||
            reason.path.some(
              (step) =>
                !portablePath(step.file) || (step.kind !== 'test' && !shortName(step.symbol)),
            )
          ) {
            truncated = true
            return []
          }
          return [{ steps: reason.path, before: reason.snapshot === 'before' }]
        })
        if (paths.length > 12 || reasons.length > 24) {
          truncated = true
        }
        return [
          {
            file: test,
            project,
            suite,
            paths: paths.slice(0, 12),
            reasons: reasons.slice(0, 24).map((reason) => reason.kind),
          },
        ]
      })
      .sort((a, b) => Number(Boolean(b.paths.length)) - Number(Boolean(a.paths.length))),
  )
  const focusFiles = new Set(
    selected.flatMap((test) =>
      test.paths.flatMap((route) =>
        route.steps.filter((step) => step.kind !== 'test').map((step) => step.file),
      ),
    ),
  )
  const context = bounded(
    (observed ?? [])
      .flatMap((entry) => {
        if (!portablePath(entry.test) || !shortName(entry.project)) {
          truncated = true
          return []
        }
        const modules = entry.modules
          .filter((module) => portablePath(module.file))
          .sort((a, b) => Number(focusFiles.has(b.file)) - Number(focusFiles.has(a.file)))
        if (modules.length !== entry.modules.length || modules.length > 64) {
          truncated = true
        }
        return [
          {
            test: entry.test,
            project: entry.project,
            modules: modules.slice(0, 64).map(({ file, functions }) => {
              const valid = functions.filter((item) => item.length > 0 && shortName(item))
              if (valid.length !== functions.length || valid.length > 16) {
                truncated = true
              }
              return { file, functions: valid.slice(0, 16) }
            }),
          },
        ]
      })
      .sort(
        (a, b) =>
          Number(b.modules.some((item) => focusFiles.has(item.file))) -
          Number(a.modules.some((item) => focusFiles.has(item.file))),
      ),
  )
  return {
    state: plan.verdict.state,
    total: plan.verdict.tests.total,
    reused: plan.verdict.tests.reused,
    selectedCount: plan.owed.length,
    truncated,
    selected,
    observed: context,
  }
}
