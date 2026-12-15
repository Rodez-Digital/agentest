import type { MemoryBudget } from './coordination.ts'
import type { SuiteName } from './types.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openRepository } from './ledger.ts'

export const CONFIG_FILE = 'agt.config.json'

/** Optional, at the repository root. Most projects need no file at all. */
export interface AgtConfig extends MemoryBudget {
  /** The directory that holds the Vitest config, when it is not the repository root. */
  directory?: string
  /** Vitest projects to check. */
  project?: string[]
  /** Engines to run in order. Vitest only when absent. */
  suites?: SuiteName[]
}

export interface ResolvedConfig extends AgtConfig {
  /** Where to run. */
  cwd: string
}

export function loadConfig(cwd: string): ResolvedConfig {
  const { root } = openRepository(cwd)
  let config: AgtConfig = {}
  try {
    config = JSON.parse(readFileSync(join(root, CONFIG_FILE), 'utf8')) as AgtConfig
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`cannot read ${CONFIG_FILE}: ${(error as Error).message}`)
    }
  }
  return { ...config, cwd: config.directory ? join(root, config.directory) : cwd }
}
