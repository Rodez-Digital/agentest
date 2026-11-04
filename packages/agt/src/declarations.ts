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
      ts.isCallExpression(child)
      || ts.isNewExpression(child)
      || ts.isTaggedTemplateExpression(child)
      || ts.isAwaitExpression(child)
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
      ts.isInterfaceDeclaration(node)
      || ts.isTypeAliasDeclaration(node)
      || node.kind === ts.SyntaxKind.EndOfFileToken
      || ((ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) === true)
      || (ts.isExportDeclaration(node) && node.isTypeOnly)
    ) {
      return
    }
    if (ts.isFunctionDeclaration(node)) {
      if (!node.body) {
        return
      }
      const isDefault = node.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)
      if (node.name && !isDefault) {
        out.set(node.name.text, { kind: 'function', text: node.getText(source) })
      }
      else {
        statement(node)
      }
      return
    }
    if (ts.isClassDeclaration(node) && node.name) {
      let rest = ''
      for (const member of node.members) {
        const isMethod
          = ts.isMethodDeclaration(member) || ts.isGetAccessor(member) || ts.isSetAccessor(member)
        if (isMethod && member.body && ts.isIdentifier(member.name)) {
          out.set(member.name.text, { kind: 'function', text: member.getText(source) })
        }
        else {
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
        const isFunction
          = initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
        out.set(declaration.name.text, {
          kind: isFunction
            ? 'function'
            : !initializer || isPure(initializer)
                ? 'data'
                : 'computed',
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

export interface ModuleChange {
  /** Top-level code changed, so every module that loads this one is affected. */
  loadTime: string | null
  /** Changed declarations and everything in the module that references them. */
  affected: Set<string>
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
        functions: new Set(),
        mayBreakLoad: true,
      }
    }
    affected.add(name)
  }

  for (let grew = true; grew;) {
    grew = false
    for (const [name, declaration] of after) {
      if (
        !affected.has(name)
        && declaration.kind !== 'statement'
        && mentions(declaration.text, affected)
      ) {
        affected.add(name)
        grew = true
      }
    }
  }

  // A statement that reads an affected binding runs at load for everyone.
  for (const declaration of after.values()) {
    if (declaration.kind === 'statement' && !isModuleLink(declaration.text) && mentions(declaration.text, affected)) {
      return {
        loadTime: declaration.text.slice(0, 80),
        affected,
        functions: new Set(),
        mayBreakLoad: true,
      }
    }
  }

  const kindOf = (name: string) => (after.get(name) ?? before.get(name))?.kind
  return {
    loadTime: null,
    affected,
    functions: new Set([...affected].filter(name => kindOf(name) === 'function')),
    mayBreakLoad: [...affected].some(name => kindOf(name) === 'computed'),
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
