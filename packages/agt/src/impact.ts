import type { Declarations } from './declarations.ts'
import type { ImpactResolver } from './impact-resolution.ts'
import type { ImpactStep } from './types.ts'
import { posix } from 'node:path'
import ts from 'typescript'
import { isModuleLink, mentions } from './declarations.ts'

interface Binding {
  file: string
  symbol: string
  exported: boolean
}

interface Hop {
  binding: Binding
  kind: 'import' | 'export' | 'reference'
}
type Step = Exclude<ImpactStep, { kind: 'test' }>

export interface ImpactRoute {
  file: string
  symbol: string
  atLoad: boolean
  path: Step[]
}

const sourceFile = /\.[cm]?[jt]sx?$/
const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']
const bindingId = ({ file, symbol, exported }: Binding) => `${file}\0${symbol}\0${exported}`

/** Explicit ESM links. Nodes use module identity as well as binding names. */
export class ImpactGraph {
  private readonly edges = new Map<string, Hop[]>()
  private readonly stars = new Map<string, Hop[]>()
  private readonly modules: Set<string>
  private readonly references = new Map<string, Hop[]>()

  constructor(
    files: readonly string[],
    text: (file: string) => string | null,
    private declarations: (file: string) => Declarations | null,
    private resolveImport?: ImpactResolver,
  ) {
    this.modules = new Set(files.filter((file) => sourceFile.test(file)))
    for (const file of this.modules) {
      const source = text(file)
      if (source !== null) {
        this.index(file, source)
      }
    }
  }

  private targets(file: string, specifier: string): string[] {
    const aliased = this.resolveImport?.(file, specifier, this.modules)
    const paths =
      aliased ?? (/^\.\.?\//.test(specifier) ? [posix.join(posix.dirname(file), specifier)] : [])
    const alternatives: Record<string, string[]> = {
      '.js': ['.ts', '.tsx'],
      '.jsx': ['.ts', '.tsx'],
      '.mjs': ['.mts'],
      '.cjs': ['.cts'],
    }
    const candidates = paths.flatMap((path) => {
      const extension = posix.extname(path)
      return [
        path,
        ...extensions.flatMap((ext) => [`${path}${ext}`, `${path}/index${ext}`]),
        ...(alternatives[extension] ?? []).map(
          (ext) => `${path.slice(0, -extension.length)}${ext}`,
        ),
      ]
    })
    return candidates.filter((candidate) => this.modules.has(candidate))
  }

  private add(source: Binding, hop: Hop): void {
    const wildcard = source.exported && source.symbol === '*'
    const map = wildcard ? this.stars : this.edges
    const id = wildcard ? source.file : bindingId(source)
    const existing = map.get(id)
    if (existing) {
      existing.push(hop)
    } else {
      map.set(id, [hop])
    }
  }

  private index(file: string, text: string): void {
    const source = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      false,
      file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    )
    const module = (symbol: string, exported: boolean): Binding => ({ file, symbol, exported })
    for (const node of source.statements) {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = node.importClause
        if (!clause || clause.isTypeOnly) {
          continue
        }
        for (const target of this.targets(file, node.moduleSpecifier.text)) {
          const link = (symbol: string, local: string) =>
            this.add(
              { file: target, symbol, exported: true },
              { binding: module(local, false), kind: 'import' },
            )
          if (clause.name) {
            link('default', clause.name.text)
          }
          const named = clause.namedBindings
          if (named && ts.isNamespaceImport(named)) {
            link('*', named.name.text)
          } else if (named) {
            for (const item of named.elements) {
              if (!item.isTypeOnly) {
                link((item.propertyName ?? item.name).text, item.name.text)
              }
            }
          }
        }
      } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
        const specifier = node.moduleSpecifier
        const targets =
          specifier && ts.isStringLiteral(specifier)
            ? this.targets(file, specifier.text)
            : specifier
              ? []
              : [file]
        for (const target of targets) {
          const link = (symbol: string, name: string) =>
            this.add(
              { file: target, symbol, exported: Boolean(specifier) },
              { binding: module(name, true), kind: 'export' },
            )
          const clause = node.exportClause
          if (!clause || ts.isNamespaceExport(clause)) {
            link('*', clause?.name.text ?? '*')
          } else {
            for (const item of clause.elements) {
              if (!item.isTypeOnly) {
                link((item.propertyName ?? item.name).text, item.name.text)
              }
            }
          }
        }
      } else {
        const modifiers = ts.canHaveModifiers(node) && ts.getModifiers(node)
        if (
          !modifiers ||
          !modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
        ) {
          continue
        }
        const names = ts.isVariableStatement(node)
          ? node.declarationList.declarations.map((declaration) => declaration.name)
          : ts.isFunctionDeclaration(node) ||
              ts.isClassDeclaration(node) ||
              ts.isEnumDeclaration(node)
            ? [node.name]
            : []
        const isDefault = modifiers.some(
          (modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword,
        )
        for (const name of names) {
          if (name && ts.isIdentifier(name)) {
            this.add(module(name.text, false), {
              binding: module(isDefault ? 'default' : name.text, true),
              kind: 'export',
            })
          }
        }
      }
    }
  }

  private consumers(binding: Binding): Hop[] {
    const id = bindingId(binding)
    const linked = this.edges.get(id) ?? []
    if (binding.exported) {
      const wildcard = (this.stars.get(binding.file) ?? []).flatMap((hop) => {
        if (hop.binding.symbol !== '*') {
          return [hop]
        }
        // `export * from` forwards names unchanged, but never forwards default.
        return binding.symbol === 'default'
          ? []
          : [{ ...hop, binding: { ...hop.binding, symbol: binding.symbol } }]
      })
      return [...linked, ...wildcard]
    }
    let local = this.references.get(id)
    if (!local) {
      local = []
      for (const [symbol, declaration] of this.declarations(binding.file) ?? []) {
        if (
          symbol !== binding.symbol &&
          !isModuleLink(declaration.text) &&
          mentions(declaration.text, [binding.symbol])
        ) {
          local.push({
            binding: { file: binding.file, symbol, exported: false },
            kind: 'reference',
          })
        }
      }
      this.references.set(id, local)
    }
    return [...linked, ...local]
  }

  from(file: string, changed: ReadonlySet<string>): ImpactRoute[] {
    interface Visit {
      binding: Binding
      kind: Hop['kind'] | 'change'
      previous?: Visit
    }
    const queue: Visit[] = [...changed].map((symbol) => ({
      binding: { file, symbol, exported: false },
      kind: 'change',
    }))
    const visited = new Set(queue.map(({ binding }) => bindingId(binding)))
    const routes: ImpactRoute[] = []
    for (let index = 0; index < queue.length; index++) {
      const visit = queue[index]!
      const { binding } = visit
      const declaration =
        !binding.exported && binding.file !== file
          ? this.declarations(binding.file)?.get(binding.symbol)
          : undefined
      if (declaration && !isModuleLink(declaration.text)) {
        const path: Step[] = []
        for (let item: Visit | undefined = visit; item; item = item.previous) {
          const step = { kind: item.kind, file: item.binding.file, symbol: item.binding.symbol }
          if (path[0]?.file !== step.file || path[0]?.symbol !== step.symbol) {
            path.unshift(step)
          } else if (step.kind === 'change') {
            path[0].kind = 'change'
          }
        }
        const atLoad = declaration.kind !== 'function'
        path[path.length - 1]!.kind = atLoad ? 'load' : 'execution'
        routes.push({ file: binding.file, symbol: binding.symbol, atLoad, path })
      }
      for (const hop of this.consumers(binding)) {
        const id = bindingId(hop.binding)
        if (!visited.has(id)) {
          visited.add(id)
          queue.push({ ...hop, previous: visit })
        }
      }
    }
    // Prefer a route with observed execution over another route to a loaded module.
    return routes.sort((a, b) => Number(a.atLoad) - Number(b.atLoad))
  }
}
