import ts from 'typescript'

export type DeclarationKind =
  /** Runs only when called; the V8 record says whether it ran. */
  | 'function'
  /** A value built from literals: it cannot throw at load. */
  | 'data'
  /** A value computed at load: changing what feeds it can break every module that loads it. */
  | 'computed'
  /** Other top-level code: imports, exports, statements. Runs at load for everyone. */
  | 'statement'

export interface Declaration {
  kind: DeclarationKind
  text: string
}

export type Declarations = Map<string, Declaration>

function isPure(node: ts.Node): boolean {
  let pure = true
  const visit = (child: ts.Node): void => {
    if (
      ts.isCallExpression(child) ||
      ts.isNewExpression(child) ||
      ts.isTaggedTemplateExpression(child) ||
      ts.isAwaitExpression(child)
    ) {
      pure = false
      return
    }
    if (ts.isFunctionLike(child)) {
      return
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return pure
}

/** Top-level units of a module. Types are erased, so they are not declarations. */
export function parseDeclarations(text: string, path: string): Declarations {
  const kind = path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, kind)
  const out: Declarations = new Map()
  let statements = 0
  const statement = (node: ts.Node) => {
    out.set(`statement:${statements++}`, { kind: 'statement', text: node.getText(source) })
  }

  source.forEachChild((node) => {
    if (
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      node.kind === ts.SyntaxKind.EndOfFileToken ||
      (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) === true ||
      (ts.isExportDeclaration(node) && node.isTypeOnly)
    ) {
      return
    }
    if (ts.isFunctionDeclaration(node)) {
      if (!node.body) {
        return
      }
      const isDefault = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
      if (node.name && !isDefault) {
        out.set(node.name.text, { kind: 'function', text: node.getText(source) })
      } else {
        statement(node)
      }
      return
    }
    if (ts.isClassDeclaration(node) && node.name) {
      // The class header selects the prototype chain when the module loads,
      // even when none of the class's own method bodies changed.
      out.set(`class-load:${node.name.text}`, {
        kind: 'statement',
        text: text.slice(node.getStart(source), node.members.pos),
      })
      let rest = ''
      for (const member of node.members) {
        const isMethod =
          ts.isMethodDeclaration(member) || ts.isGetAccessor(member) || ts.isSetAccessor(member)
        if (isMethod && member.body && ts.isIdentifier(member.name)) {
          out.set(member.name.text, { kind: 'function', text: member.getText(source) })
        } else {
          rest += member.getText(source)
        }
      }
      out.set(node.name.text, { kind: 'computed', text: rest })
      return
    }
    if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) {
          statement(node)
          return
        }
        const initializer = declaration.initializer
        const isFunction =
          initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
        out.set(declaration.name.text, {
          kind: isFunction ? 'function' : !initializer || isPure(initializer) ? 'data' : 'computed',
          text: declaration.getText(source),
        })
      }
      return
    }
    statement(node)
  })
  return out
}

export function mentions(text: string, names: Iterable<string>): boolean {
  for (const name of names) {
    let at = text.indexOf(name)
    while (at >= 0) {
      const before = text[at - 1] ?? ' '
      const after = text[at + name.length] ?? ' '
      if (!/[\w$]/.test(before) && !/[\w$]/.test(after)) {
        return true
      }
      at = text.indexOf(name, at + 1)
    }
  }
  return false
}

// Mask only literal tokens, so every other byte (including exports and function bodies) must match.
function privateLiterals(source: ts.SourceFile, changed: ReadonlySet<string>) {
  const declarations = new Set<ts.Identifier>()
  let masked = ''
  let end = 0
  for (const node of source.statements) {
    if (
      !ts.isVariableStatement(node) ||
      node.modifiers?.length ||
      !(node.declarationList.flags & ts.NodeFlags.Const)
    ) {
      continue
    }
    for (const { name, initializer } of node.declarationList.declarations) {
      if (
        !ts.isIdentifier(name) ||
        !changed.has(name.text) ||
        !initializer ||
        !(ts.isNumericLiteral(initializer) || ts.isStringLiteral(initializer))
      ) {
        continue
      }
      declarations.add(name)
      masked += `${source.text.slice(end, initializer.getStart(source))}\0`
      end = initializer.end
    }
  }
  if (declarations.size !== changed.size) {
    return
  }
  return { declarations, masked: masked + source.text.slice(end) }
}

/** Certifies literal-only edits whose values are read exclusively inside named function bodies. */
export function privateLiteralReaders(
  old: string,
  now: string,
  file: string,
  changed: ReadonlySet<string>,
) {
  const parse = (text: string) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest)
  const before = privateLiterals(parse(old), changed)
  const source = parse(now)
  const current = privateLiterals(source, changed)
  if (!ts.isExternalModule(source) || !current || before?.masked !== current.masked) {
    return
  }

  const { declarations } = current
  const readers = new Map<string, Set<string>>()
  let unknown = false
  function visit(node: ts.Node, owner?: string): void {
    if (ts.isIdentifier(node)) {
      if (node.text === 'eval') {
        unknown = true
      } else if (changed.has(node.text) && !declarations.has(node)) {
        if (!owner) {
          unknown = true
        } else {
          const names = readers.get(node.text) ?? new Set()
          names.add(owner)
          readers.set(node.text, names)
        }
      }
    }
    if (!unknown) {
      ts.forEachChild(node, (child) => visit(child, owner))
    }
  }
  for (const node of source.statements) {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      const { name, body } = node
      ts.forEachChild(node, (child) => visit(child, child === body ? name.text : undefined))
    } else {
      visit(node)
    }
    if (unknown) {
      return
    }
  }
  return readers.size === changed.size ? readers : undefined
}

export interface ModuleChange {
  /** Top-level code changed, so every module that loads this one is affected. */
  loadTime: string | null
  /** Changed declarations and everything in the module that references them. */
  affected: Set<string>
  /** Declarations whose own source changed, before propagating their impact. */
  changed: Set<string>
  /** The affected ones that are functions: only tests that executed them can notice. */
  functions: Set<string>
  /** An affected value is computed at load, so the change could break the module's load. */
  mayBreakLoad: boolean
}

export function diffModule(before: Declarations, after: Declarations): ModuleChange {
  const affected = new Set<string>()
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(name)
    const b = after.get(name)
    if (a?.text === b?.text) {
      continue
    }
    if ((b ?? a)!.kind === 'statement') {
      return {
        loadTime: (b ?? a)!.text.slice(0, 80),
        affected,
        changed: new Set(affected),
        functions: new Set(),
        mayBreakLoad: true,
      }
    }
    affected.add(name)
  }

  const changed = new Set(affected)
  for (let grew = true; grew;) {
    grew = false
    for (const [name, declaration] of after) {
      if (
        !affected.has(name) &&
        declaration.kind !== 'statement' &&
        mentions(declaration.text, affected)
      ) {
        affected.add(name)
        grew = true
      }
    }
  }

  // A statement that reads an affected binding runs at load for everyone.
  for (const declaration of after.values()) {
    if (
      declaration.kind === 'statement' &&
      !isModuleLink(declaration.text) &&
      mentions(declaration.text, affected)
    ) {
      return {
        loadTime: declaration.text.slice(0, 80),
        affected,
        changed,
        functions: new Set(),
        mayBreakLoad: true,
      }
    }
  }

  const kindOf = (name: string) => (after.get(name) ?? before.get(name))?.kind
  return {
    loadTime: null,
    affected,
    changed,
    functions: new Set([...affected].filter((name) => kindOf(name) === 'function')),
    mayBreakLoad: [...affected].some((name) => kindOf(name) === 'computed'),
  }
}

/** `import` and `export ... from` only link names; nothing in them reads a value. */
export function isModuleLink(text: string): boolean {
  return /^(?:import\b|export\s*\{|export\s*\*)/.test(text)
}

/**
 * Names under which a statement re-exposes `names`, as in `import { a as b }` or `export { a as b } from`.
 * Without these an alias would hide its uses, and a test that depends on the binding would be missed.
 */
export function aliasesIn(text: string, names: ReadonlySet<string>): string[] {
  const found: string[] = []
  for (const match of text.matchAll(/([\w$]+)\s+as\s+([\w$]+)/g)) {
    if (names.has(match[1]!)) {
      found.push(match[2]!)
    }
  }
  return found
}
