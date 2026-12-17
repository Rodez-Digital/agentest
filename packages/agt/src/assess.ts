import type { Declarations, ModuleChange } from './declarations.ts'
import type { ImpactResolver } from './impact-resolution.ts'
import type { ImpactRoute } from './impact.ts'
import type { Evidence, Reason } from './types.ts'
import {
  aliasesIn,
  diffModule,
  isModuleLink,
  mentions,
  parseDeclarations,
  privateLiteralReaders,
} from './declarations.ts'
import { ImpactGraph } from './impact.ts'

/** The tree as it is now, plus the bytes evidence was recorded against. */
export interface TreeView {
  hash: (path: string) => string | null
  listing: (dir: string) => string | null
  text: (path: string) => string | null
  /** Content by the hash recorded in evidence. */
  blob: (hash: string) => string | null
  /** Hash of an environment variable, as workers will see it. */
  env: (name: string) => string | null
  /** Today as a UTC day (YYYY-MM-DD). Defaults to the system clock. */
  day?: () => string
}

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/

/** The UTC calendar day of a timestamp, the granularity at which clock reads expire a proof. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

interface BindingUse {
  functions: Set<string>
  atLoad: boolean
}

interface KnownChange {
  change: ModuleChange | null
  detail: string
  uses: Map<string, BindingUse>
  routes?: ImpactRoute[]
  literalRoutes?: ImpactRoute[]
  removed?: Set<string>
}

/** V8 names accessors `get x`; declarations name them `x`. */
const plainName = (name: string) => name.replace(/^(?:get|set) /, '')

function observedRoutes(routes: readonly ImpactRoute[], evidence: Evidence, snapshot?: 'before') {
  const explained = new Set<string>()
  const roots = new Set<string>()
  const reasons: Reason[] = []
  for (const route of routes) {
    const dependency = evidence.modules[route.file]
    if (
      !dependency ||
      !(route.atLoad || dependency.executed.some((name) => plainName(name) === route.symbol))
    ) {
      continue
    }
    explained.add(`${route.file}\0${route.atLoad ? '(at load)' : route.symbol}`)
    const root = route.path[0]!.symbol
    if (!roots.has(root)) {
      roots.add(root)
      reasons.push({
        kind: 'dependency-path',
        path: [...route.path, { file: evidence.test, kind: 'test' }],
        ...(snapshot && { snapshot }),
      })
    }
  }
  return { reasons, explained }
}

/**
 * Decides, for each test, whether its evidence still holds for these bytes. Nothing here compares commits:
 * a test is owed when something it depended on is different, whoever changed it and however.
 */
export class Assessor {
  private changes = new Map<string, KnownChange>()
  private declarations = new Map<string, Declarations | null>()
  private impact = new Map<string, ImpactGraph>()
  /** Modules changed in a way that could break their load, with the tests that load them. */
  private loadRisks = new Map<string, Evidence[]>()
  private loadedAsIs = new Set<string>()

  constructor(
    private tree: TreeView,
    /** The environment proofs must have been earned in, per project or the same for all. */
    private environment: string | ((project: string) => string),
    private state: string,
    /** Every module any evidence loaded: a changed binding can be used in any of them. */
    private allModules: readonly string[],
    private resolveForProject: (project: string) => ImpactResolver | undefined = () => undefined,
  ) {}

  /**
   * Widens the modules a changed binding is looked for in. Evidence that arrives after planning (another
   * check proved it for these bytes) can load modules no stored evidence did; without them the impact
   * graph has no route from a changed binding to its test, and that evidence would pass unseen. Clears
   * what was computed over the narrower set.
   */
  include(modules: Iterable<string>): void {
    const known = new Set(this.allModules)
    const added = [...modules].filter((module) => !known.has(module))
    if (added.length > 0) {
      this.allModules = [...this.allModules, ...added]
      this.changes.clear()
      this.impact.clear()
    }
  }

  /** `environment` overrides the one this check planned with (see check.ts, proofs another check wrote). */
  assess(
    evidence: Evidence,
    environment = typeof this.environment === 'string'
      ? this.environment
      : this.environment(evidence.project),
  ): Reason[] {
    if (evidence.environment !== environment) {
      return [{ kind: 'environment-changed' }]
    }

    const reasons: Reason[] = []
    let previous: ImpactGraph | undefined
    const priorDeclarations = new Map<string, Declarations | null>()
    const priorText = (file: string) => {
      const hash = evidence.modules[file]?.hash
      return hash === undefined ? null : this.tree.blob(hash)
    }
    const prior = (file: string): Declarations | null => {
      if (!priorDeclarations.has(file)) {
        const text = priorText(file)
        priorDeclarations.set(file, text === null ? null : parseDeclarations(text, file))
      }
      return priorDeclarations.get(file)!
    }
    const before = (file: string, bindings: ReadonlySet<string>) => {
      if (!bindings.size) {
        return []
      }
      previous ??= new ImpactGraph(
        Object.keys(evidence.modules),
        priorText,
        prior,
        this.resolveForProject(evidence.project),
      )
      return observedRoutes(previous.from(file, bindings), evidence, 'before').reasons
    }
    if (evidence.pending) {
      reasons.push({ kind: 'unproven-last-run' })
    }
    if (evidence.outcome === 'failed') {
      reasons.push({ kind: 'failed-last-run' })
    }
    if (evidence.processes.length > 0 && evidence.state !== this.state) {
      reasons.push({ kind: 'opaque-tree-changed', process: evidence.processes[0]! })
    }
    if (evidence.clock !== undefined) {
      const today = this.tree.day?.() ?? utcDay(Date.now())
      if (evidence.clock !== today) {
        reasons.push({ kind: 'clock-changed', day: evidence.clock })
      }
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
        if (SOURCE.test(file)) {
          const bindings = new Set(
            [...(prior(file) ?? [])]
              .filter(([, declaration]) => declaration.kind !== 'statement')
              .map(([symbol]) => symbol),
          )
          reasons.push(...before(file, bindings))
        }
      } else if (file === evidence.test) {
        reasons.push({ kind: 'test-changed', file })
      } else {
        const known = this.changeOf(evidence.project, file, dependency.hash, hash)
        reasons.push(...this.moduleReasons(evidence, file, known))
        if (known.removed) {
          reasons.push(...before(file, known.removed))
        }
      }
    }
    return reasons
  }

  /**
   * Withdraws the load risks a record registered. Used when another record proves the same test for
   * this tree: that one loaded every module it depends on at exactly these bytes.
   */
  /**
   * Records that a proof holding for this tree loaded these modules at their current bytes. Such a
   * module's load is proven, so it needs no probe.
   */
  noteProof(evidence: Evidence): void {
    for (const [file, dependency] of Object.entries(evidence.modules)) {
      if (this.tree.hash(file) === dependency.hash) {
        this.loadedAsIs.add(file)
      }
    }
  }

  forget(evidence: Evidence): void {
    for (const [file, loaders] of this.loadRisks) {
      const remaining = loaders.filter((loader) => loader !== evidence)
      if (remaining.length) {
        this.loadRisks.set(file, remaining)
      } else {
        this.loadRisks.delete(file)
      }
    }
  }

  /** One test per module whose load may be broken and that no owed test loads. Picks the fastest. */
  loadProbes(owed: ReadonlySet<string>): Map<string, Reason> {
    const probes = new Map<string, Reason>()
    for (const [file, loaders] of this.loadRisks) {
      if (this.loadedAsIs.has(file) || loaders.some((evidence) => owed.has(evidence.id))) {
        continue
      }
      const fastest = loaders.toSorted((a, b) => a.durationMs - b.durationMs)[0]
      if (fastest && !probes.has(fastest.id)) {
        probes.set(fastest.id, { kind: 'load-probe', file })
      }
    }
    return probes
  }

  private moduleReasons(evidence: Evidence, file: string, known: KnownChange): Reason[] {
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

    const dependency = evidence.modules[file]!
    if (known.literalRoutes && dependency.observedFunctions) {
      const observed = new Set(dependency.observedFunctions)
      if (known.literalRoutes.every((route) => observed.has(route.symbol))) {
        return observedRoutes(known.literalRoutes, evidence).reasons
      }
    }

    const reasons: Reason[] = []
    const executed = new Set(dependency.executed.map(plainName))
    for (const name of change.functions) {
      if (executed.has(name)) {
        reasons.push({ kind: 'function-changed', file, name })
      }
    }
    // These become suspects, so one cause should not appear twice through the code that calls it.
    if (reasons.length > 0) {
      return reasons
    }
    const { explained, reasons: traced } = observedRoutes(known.routes ?? [], evidence)
    reasons.push(...traced)
    for (const [usedIn, use] of known.uses) {
      const dependency = evidence.modules[usedIn]
      if (!dependency) {
        continue
      }
      if (use.atLoad) {
        if (!explained.has(`${usedIn}\0(at load)`)) {
          reasons.push({ kind: 'binding-used', file, name: '(at load)', usedIn })
        }
        continue
      }
      const ran = new Set(dependency.executed.map(plainName))
      for (const name of use.functions) {
        if (ran.has(name) && !explained.has(`${usedIn}\0${name}`)) {
          reasons.push({ kind: 'binding-used', file, name, usedIn })
        }
      }
    }
    return reasons
  }

  private changeOf(project: string, file: string, before: string, now: string): KnownChange {
    const key = `${project}\0${file}\0${before}\0${now}`
    const cached = this.changes.get(key)
    if (cached) {
      return cached
    }
    const known = this.computeChange(project, file, before)
    this.changes.set(key, known)
    return known
  }

  private computeChange(project: string, file: string, before: string): KnownChange {
    const uses = new Map<string, BindingUse>()
    if (!SOURCE.test(file)) {
      return { change: null, detail: 'not a source module', uses }
    }
    const old = this.tree.blob(before)
    const text = this.tree.text(file)
    const current = this.parsed(file)
    if (old === null || text === null || current === null) {
      return { change: null, detail: 'previous content is not recorded', uses }
    }
    const earlier = parseDeclarations(old, file)
    const change = diffModule(earlier, current)
    const removed = new Set(
      [...earlier]
        .filter(([symbol, declaration]) => declaration.kind !== 'statement' && !current.has(symbol))
        .map(([symbol]) => symbol),
    )
    if (change.loadTime === null && change.affected.size > 0) {
      let graph = this.impact.get(project)
      if (!graph) {
        graph = new ImpactGraph(
          this.allModules,
          (path) => this.tree.text(path),
          (path) => this.parsed(path),
          this.resolveForProject(project),
        )
        this.impact.set(project, graph)
      }
      this.collectUses(file, change.affected, uses)
      const live = new Set([...change.changed].filter((symbol) => current.has(symbol)))
      const readers = privateLiteralReaders(old, text, file, change.changed)
      const literalRoutes =
        readers &&
        [...readers].flatMap(([literal, names]) =>
          [...names].map((symbol): ImpactRoute => ({
            file,
            symbol,
            atLoad: false,
            path: [
              { file, symbol: literal, kind: 'change' },
              { file, symbol, kind: 'execution' },
            ],
          })),
        )
      return { change, detail: '', uses, removed, literalRoutes, routes: graph.from(file, live) }
    }
    return { change, detail: '', uses, removed }
  }

  private collectUses(
    file: string,
    affected: ReadonlySet<string>,
    uses: Map<string, BindingUse>,
  ): void {
    const names = new Set(affected)
    const others = this.allModules.filter((module) => module !== file && SOURCE.test(module))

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
        } else {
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
