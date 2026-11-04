import type { Declarations, ModuleChange } from './declarations.ts'
import type { Evidence, Reason } from './types.ts'
import { aliasesIn, diffModule, isModuleLink, mentions, parseDeclarations } from './declarations.ts'

/** The tree as it is now, plus the bytes evidence was recorded against. */
export interface TreeView {
  hash: (path: string) => string | null
  listing: (dir: string) => string | null
  text: (path: string) => string | null
  /** Content by the hash recorded in evidence. */
  blob: (hash: string) => string | null
  /** Hash of an environment variable, as workers will see it. */
  env: (name: string) => string | null
}

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/

interface BindingUse {
  functions: Set<string>
  atLoad: boolean
}

interface KnownChange {
  change: ModuleChange | null
  detail: string
  uses: Map<string, BindingUse>
}

/** V8 names accessors `get x`; declarations name them `x`. */
const plainName = (name: string) => name.replace(/^(?:get|set) /, '')

/**
 * Decides, for each test, whether its evidence still holds for these bytes. Nothing here compares commits:
 * a test is owed when something it depended on is different, whoever changed it and however.
 */
export class Assessor {
  private changes = new Map<string, KnownChange>()
  private declarations = new Map<string, Declarations | null>()
  /** Modules changed in a way that could break their load, with the tests that load them. */
  private loadRisks = new Map<string, Evidence[]>()

  constructor(
    private tree: TreeView,
    private environment: string,
    private state: string,
    /** Every module any evidence loaded: a changed binding can be used in any of them. */
    private allModules: readonly string[],
  ) {}

  assess(evidence: Evidence): Reason[] {
    if (evidence.environment !== this.environment) {
      return [{ kind: 'environment-changed' }]
    }

    const reasons: Reason[] = []
    if (evidence.outcome === 'failed') {
      reasons.push({ kind: 'failed-last-run' })
    }
    if (evidence.processes.length > 0 && evidence.state !== this.state) {
      reasons.push({ kind: 'opaque-tree-changed', process: evidence.processes[0]! })
    }
    for (const [name, hash] of Object.entries(evidence.env)) {
      if (this.tree.env(name) !== hash) {
        reasons.push({ kind: 'env-changed', name })
      }
    }
    for (const [file, hash] of Object.entries(evidence.reads)) {
      if (this.tree.hash(file) !== hash) {
        reasons.push({ kind: 'read-changed', file })
      }
    }
    for (const [dir, hash] of Object.entries(evidence.lists)) {
      if (this.tree.listing(dir) !== hash) {
        reasons.push({ kind: 'listing-changed', dir })
      }
    }
    for (const [file, dependency] of Object.entries(evidence.modules)) {
      const hash = this.tree.hash(file)
      if (hash === dependency.hash) {
        continue
      }
      if (hash === null) {
        reasons.push({ kind: 'module-removed', file })
      }
      else if (file === evidence.test) {
        reasons.push({ kind: 'test-changed', file })
      }
      else {
        reasons.push(...this.moduleReasons(evidence, file, dependency.hash, hash))
      }
    }
    return reasons
  }

  /** One test per module whose load may be broken and that no owed test loads. Picks the fastest. */
  loadProbes(owed: ReadonlySet<string>): Map<string, Reason> {
    const probes = new Map<string, Reason>()
    for (const [file, loaders] of this.loadRisks) {
      if (loaders.some(evidence => owed.has(evidence.id))) {
        continue
      }
      const fastest = loaders.toSorted((a, b) => a.durationMs - b.durationMs)[0]
      if (fastest && !probes.has(fastest.id)) {
        probes.set(fastest.id, { kind: 'load-probe', file })
      }
    }
    return probes
  }

  private moduleReasons(evidence: Evidence, file: string, before: string, now: string): Reason[] {
    const known = this.changeOf(file, before, now)
    const { change } = known
    if (change === null) {
      return [{ kind: 'module-changed', file, detail: known.detail }]
    }
    if (change.loadTime !== null) {
      return [{ kind: 'module-changed', file, detail: change.loadTime }]
    }
    if (change.mayBreakLoad) {
      const loaders = this.loadRisks.get(file) ?? []
      loaders.push(evidence)
      this.loadRisks.set(file, loaders)
    }

    const reasons: Reason[] = []
    const executed = new Set(evidence.modules[file]!.executed.map(plainName))
    for (const name of change.functions) {
      if (executed.has(name)) {
        reasons.push({ kind: 'function-changed', file, name })
      }
    }
    // These become suspects, so one cause should not appear twice through the code that calls it.
    if (reasons.length > 0) {
      return reasons
    }
    for (const [usedIn, use] of known.uses) {
      const dependency = evidence.modules[usedIn]
      if (!dependency) {
        continue
      }
      if (use.atLoad) {
        reasons.push({ kind: 'binding-used', file, name: '(at load)', usedIn })
        continue
      }
      const ran = new Set(dependency.executed.map(plainName))
      for (const name of use.functions) {
        if (ran.has(name)) {
          reasons.push({ kind: 'binding-used', file, name, usedIn })
        }
      }
    }
    return reasons
  }

  private changeOf(file: string, before: string, now: string): KnownChange {
    const key = `${file}\0${before}\0${now}`
    const cached = this.changes.get(key)
    if (cached) {
      return cached
    }
    const known = this.computeChange(file, before)
    this.changes.set(key, known)
    return known
  }

  private computeChange(file: string, before: string): KnownChange {
    const uses = new Map<string, BindingUse>()
    if (!SOURCE.test(file)) {
      return { change: null, detail: 'not a source module', uses }
    }
    const old = this.tree.blob(before)
    const current = this.tree.text(file)
    if (old === null || current === null) {
      return { change: null, detail: 'previous content is not recorded', uses }
    }
    const change = diffModule(parseDeclarations(old, file), parseDeclarations(current, file))
    if (change.loadTime === null && change.affected.size > 0) {
      this.collectUses(file, change.affected, uses)
    }
    return { change, detail: '', uses }
  }

  private collectUses(file: string, affected: ReadonlySet<string>, uses: Map<string, BindingUse>): void {
    const names = new Set(affected)
    const others = this.allModules.filter(module => module !== file && SOURCE.test(module))

    // Aliases can chain through barrels, so grow the set of names until it settles.
    for (let grew = true; grew;) {
      grew = false
      for (const module of others) {
        for (const alias of this.linksOf(module, names)) {
          if (!names.has(alias)) {
            names.add(alias)
            grew = true
          }
        }
      }
    }

    for (const module of others) {
      const text = this.tree.text(module)
      if (text === null || !mentions(text, names)) {
        continue
      }
      const declarations = this.parsed(module)
      if (declarations === null) {
        continue
      }
      for (const [name, declaration] of declarations) {
        if (isModuleLink(declaration.text) || !mentions(declaration.text, names)) {
          continue
        }
        const use = uses.get(module) ?? { functions: new Set<string>(), atLoad: false }
        if (declaration.kind === 'function') {
          use.functions.add(name)
        }
        else {
          use.atLoad = true
        }
        uses.set(module, use)
      }
    }
  }

  private linksOf(module: string, names: ReadonlySet<string>): string[] {
    const text = this.tree.text(module)
    if (text === null || !mentions(text, names)) {
      return []
    }
    const declarations = this.parsed(module)
    const found: string[] = []
    for (const declaration of declarations?.values() ?? []) {
      if (isModuleLink(declaration.text)) {
        found.push(...aliasesIn(declaration.text, names))
      }
    }
    return found
  }

  private parsed(module: string): Declarations | null {
    if (!this.declarations.has(module)) {
      const text = this.tree.text(module)
      this.declarations.set(module, text === null ? null : parseDeclarations(text, module))
    }
    return this.declarations.get(module)!
  }
}
