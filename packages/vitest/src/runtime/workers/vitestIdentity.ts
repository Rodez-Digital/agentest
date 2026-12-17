import module from 'node:module'
import { pathToFileURL } from 'node:url'
import { resolve } from 'pathe'
import { distDir } from '../../paths'

const VITEST_SPECIFIER = /^(?:vitest(?:\/|$)|@vitest\/)/

let registered = false

/**
 * Makes every importer in this worker get the Vitest that runs it. Dependencies in `node_modules` are
 * loaded by Node, so a bare `vitest` inside one (`@testing-library/jest-dom/vitest`, `vitest-axe`, any
 * `expect.extend` helper) resolves from that package's location: when the project has its own Vitest,
 * that copy is a different module with its own `expect`, and the matchers it registers never reach the
 * tests. Resolves those specifiers from Vitest's own package instead, and leaves any it cannot resolve
 * there (a `@vitest/*` package Vitest does not depend on) to the importer.
 */
export function resolveVitestFromItself(): void {
  if (registered || typeof module.registerHooks !== 'function') {
    return
  }
  registered = true
  const self = pathToFileURL(resolve(distDir, 'index.js')).href
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (VITEST_SPECIFIER.test(specifier) && context.parentURL !== self) {
        try {
          return nextResolve(specifier, { ...context, parentURL: self })
        }
        catch {
          // not something Vitest itself can resolve: the importer's own resolution decides
        }
      }
      return nextResolve(specifier, context)
    },
  })
}
