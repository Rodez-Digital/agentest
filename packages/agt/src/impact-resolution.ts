import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import ts from 'typescript'

/** Unmatched imports return undefined; a matched alias can intentionally have no in-repo target. */
export type ImpactResolver = (
  file: string,
  specifier: string,
  observed: ReadonlySet<string>,
) => string[] | undefined

interface ResolutionConfig {
  alias: readonly { find: string | RegExp; replacement: string; customResolver?: unknown }[]
  tsconfigPaths?: boolean
}

export function impactResolver(root: string, config: ResolutionConfig): ImpactResolver {
  const repository = resolve(root)
  const optionsByDirectory = new Map<string, ts.CompilerOptions | undefined>()
  const inRepository = (path: string) => {
    const result = relative(root, path).replaceAll('\\', '/')
    return result !== '..' && !result.startsWith('../') && !isAbsolute(result) ? result : undefined
  }
  function typescriptOptions(directory: string): ts.CompilerOptions | undefined {
    if (optionsByDirectory.has(directory)) {
      return optionsByDirectory.get(directory)
    }
    const file = ['tsconfig.json', 'jsconfig.json']
      .map((name) => join(directory, name))
      .find(ts.sys.fileExists)
    const options = file
      ? ts.getParsedCommandLineOfConfigFile(
          file,
          {},
          {
            ...ts.sys,
            readDirectory: () => [],
            onUnRecoverableConfigFileDiagnostic: () => {},
          },
        )?.options
      : directory === repository || directory === dirname(directory)
        ? undefined
        : typescriptOptions(dirname(directory))
    optionsByDirectory.set(directory, options)
    return options
  }

  return (file, specifier, observed) => {
    const importer = resolve(root, file)
    for (const { find, replacement, customResolver } of config.alias) {
      const matcher = typeof find === 'string' ? find : new RegExp(find.source, find.flags)
      const matches =
        typeof matcher === 'string'
          ? specifier === matcher || specifier.startsWith(`${matcher}/`)
          : matcher.test(specifier)
      if (!matches) {
        continue
      }
      if (customResolver) {
        return []
      }
      if (matcher instanceof RegExp) {
        matcher.lastIndex = 0
      }
      const target = specifier.replace(matcher, replacement)
      const path = isAbsolute(target) ? inRepository(target) : undefined
      return path === undefined ? [] : [path]
    }
    if (!config.tsconfigPaths || /^\.\.?\//.test(specifier) || isAbsolute(specifier)) {
      return
    }
    const options = typescriptOptions(dirname(importer))
    if (!options?.paths && !options?.baseUrl) {
      return
    }
    const result = ts.resolveModuleName(specifier, importer, options, {
      fileExists: (path) => {
        const candidate = inRepository(path)
        return candidate !== undefined && observed.has(candidate)
      },
      readFile: () => undefined,
    }).resolvedModule
    const target = result && inRepository(result.resolvedFileName)
    return target ? [target] : undefined
  }
}
