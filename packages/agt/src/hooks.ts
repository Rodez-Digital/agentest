import type { Failure, Reason, Verdict } from './types.ts'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { check } from './check.ts'
import { loadConfig } from './config.ts'
import { captureState, openRepository } from './ledger.ts'
import { formatVerdict } from './verdict.ts'

/**
 * Claude Code and Codex command hooks. They share event names, `session_id`, `cwd` and the
 * `decision: "block"` output, and Codex reports `apply_patch` edits in `tool_input.command`.
 * Only documented fields are read; anything else is ignored, and a hook never breaks a session.
 */
interface Payload {
  session_id?: unknown
  hook_event_name?: unknown
  cwd?: unknown
  tool_name?: unknown
  tool_input?: Record<string, unknown>
  tool_response?: unknown
}

interface Session {
  /** Files this session reported editing. In a shared tree, these separate its failures from others'. */
  files: string[]
  /** It ran a shell, which can change files without saying which. */
  shell?: boolean
  /** The last state this session was told about, so an unchanged tree is never checked twice. */
  lastState: string | null
  /** States it was already stopped on: once per state, so a stop can never loop. */
  blockedOn: string[]
}

const MAX_BLOCKS = 5
const MAX_REASON = 4000

const safeId = (id: unknown) => (typeof id === 'string' && /^[\w.-]{1,128}$/.test(id) ? id : null)

function readSession(path: string): Session {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Session
  } catch {
    return { files: [], lastState: null, blockedOn: [] }
  }
}

function writeSession(path: string, session: Session): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(session))
}

/** Paths in an apply_patch envelope (`*** Update File: x`). */
export function patchedFiles(patch: string): string[] {
  const out = new Set<string>()
  for (const match of patch.matchAll(
    /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/gm,
  )) {
    out.add(match[1]!)
  }
  return [...out]
}

export function editedFiles(payload: Payload): string[] {
  const input = payload.tool_input ?? {}
  for (const name of ['file_path', 'notebook_path', 'path']) {
    const value = input[name]
    if (typeof value === 'string' && value) {
      return [value]
    }
  }
  const response = payload.tool_response as { filePath?: unknown } | null | undefined
  if (typeof response?.filePath === 'string') {
    return [response.filePath]
  }
  if (payload.tool_name === 'apply_patch' && typeof input.command === 'string') {
    return patchedFiles(input.command)
  }
  return []
}

function reasonPath(reason: Reason): string | null {
  return 'file' in reason ? reason.file : 'dir' in reason ? reason.dir : null
}

function failureIsOurs(failure: Failure, files: ReadonlySet<string>): boolean {
  // With nothing to attribute it to, blaming nobody would hide it.
  if (failure.suspects.length === 0) {
    return true
  }
  return (
    files.has(failure.testFile) ||
    files.has(failure.file) ||
    failure.suspects.some((suspect) => {
      const path = reasonPath(suspect)
      return path !== null && files.has(path)
    })
  )
}

const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'shell', 'local_shell', 'exec_command'])

/**
 * A turn that changed nothing owes nothing. Checking it would make every read-only turn pay for a
 * check; other sessions' changes are theirs to prove.
 */
export function shouldCheck(session: Session): boolean {
  return session.files.length > 0 || session.shell === true
}

export type StopDecision =
  | { kind: 'none' }
  | { kind: 'block'; reason: string }
  | { kind: 'message'; text: string }

/**
 * What ending a turn means for this verdict. Blocks only on what this session caused, so an agent in a
 * shared tree is never held responsible for another session's edits; it is told about them instead.
 */
export function decideStop(verdict: Verdict, session: Session): StopDecision {
  if (verdict.verdict === 'proven') {
    return { kind: 'none' }
  }
  const files = new Set(session.files)
  const ours =
    verdict.omittedFailures > 0 ||
    verdict.failures.some((failure) => failureIsOurs(failure, files)) ||
    verdict.weakened.some((item) => files.has(item.file))
  const text = formatVerdict(verdict)
  if (
    !ours ||
    verdict.verdict === 'unproven' ||
    session.blockedOn.includes(verdict.state) ||
    session.blockedOn.length >= MAX_BLOCKS
  ) {
    return { kind: 'message', text: text.slice(0, MAX_REASON) }
  }
  const advice =
    verdict.verdict === 'weakened'
      ? 'Restore what the tests assert. If the weakening is intended, tell the user why; only they should run `agt accept`.'
      : 'Fix the code. If the behaviour change is intended, say so rather than weakening the test.'
  return { kind: 'block', reason: `${text}\n\n${advice}`.slice(0, MAX_REASON) }
}

export async function runHook(raw: string, fallbackCwd: string): Promise<number> {
  let payload: Payload
  try {
    payload = JSON.parse(raw) as Payload
  } catch {
    console.error('agt: ignoring a hook payload that is not JSON')
    return 1
  }
  const id = safeId(payload.session_id)
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : fallbackCwd
  if (id === null) {
    return 0
  }

  let root: string
  let store: string
  try {
    ;({ root, store } = openRepository(cwd))
  } catch {
    return 0 // not a repository: stay out of the way
  }
  const path = join(store, 'sessions', `${id}.json`)
  const event = payload.hook_event_name

  if (event === 'PostToolUse') {
    const edited = editedFiles(payload)
      .map((file) => relative(root, resolve(cwd, file)).replaceAll('\\', '/'))
      .filter((file) => !file.startsWith('..'))
    const shell = typeof payload.tool_name === 'string' && SHELL_TOOLS.has(payload.tool_name)
    if (edited.length > 0 || shell) {
      const session = readSession(path)
      writeSession(path, {
        ...session,
        files: [...new Set([...session.files, ...edited])],
        shell: session.shell === true || shell,
      })
    }
    return 0
  }

  if (event === 'SessionEnd') {
    rmSync(path, { force: true })
    return 0
  }

  if (event !== 'Stop') {
    return 0
  }

  const session = readSession(path)
  if (!shouldCheck(session)) {
    return 0
  }
  try {
    if (session.lastState === captureState(root)) {
      return 0
    }
    const config = loadConfig(cwd)
    const { verdict } = await check({ ...config })
    const decision = decideStop(verdict, session)
    writeSession(path, {
      ...session,
      lastState: verdict.state,
      blockedOn:
        decision.kind === 'block' ? [...session.blockedOn, verdict.state] : session.blockedOn,
    })
    if (decision.kind === 'block') {
      process.stdout.write(`${JSON.stringify({ decision: 'block', reason: decision.reason })}\n`)
    } else if (decision.kind === 'message') {
      process.stdout.write(`${JSON.stringify({ systemMessage: decision.text })}\n`)
    }
  } catch (error) {
    // Never blocks: a tool that could not run proved nothing, and the agent should be told only that.
    process.stdout.write(
      `${JSON.stringify({ systemMessage: `agt could not run: ${(error as Error).message}` })}\n`,
    )
  }
  return 0
}
