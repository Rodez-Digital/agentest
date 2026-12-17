# Many agents, one machine

Several coding agents work on one computer, each in its own worktree or branch, and each runs `agt check`
when it finishes a change. Today every check sizes itself alone: four checks started together each see the
same free memory, each start eight workers, and the machine stalls. And two agents owed the same test file on
the same bytes both run it.

The goal for 0.2: any number of agents can run `agt check` at once on one machine without overloading it, no
test file runs twice for the same bytes at the same time, and each agent gets its own answer first.

## What exists (0.1.1)

- One check per worktree at a time (`withWorktreeLock`, `coordination.ts`). A waiting check reassesses when
  it gets the lock, so it reuses what the other one proved.
- The ledger lives in the Git common directory, shared by every worktree. A proof earned in one worktree
  proves the same bytes in another.
- `workerBudget` sizes workers from free memory once, at start, per process.

## Design

No daemon. Processes coordinate through a machine directory (`AGT_MACHINE_DIR`, default
`%LOCALAPPDATA%\agt\machine` on Windows, `$XDG_STATE_HOME/agt/machine` or `~/.local/state/agt/machine`
elsewhere). Every entry carries its owner's PID; an entry whose owner is dead is free. Nothing has to be
started or stopped, and a killed agent releases everything it held.

### 1. Worker slots (machine budget)

- The machine has `N` slots: `min(cores - 1, (total memory - reserve) / per-worker)`, at least 1.
  Overridable with `agt.config.json` `machine.workers` or `AGT_MACHINE_WORKERS`.
- A slot is a file `slots/<k>.lock` holding the PID. Taking one is an exclusive create, as with the worktree
  lock.
- The Vitest fork gets a worker gate: `vitest.setWorkerGate({ acquire })`. `Pool.schedule()` awaits
  `acquire()` before it starts each test file's worker and calls the returned release when the file
  finishes. So the gate holds per file, live, across every Vitest on the machine, not once per check.
- Fair share: a session may hold at most `ceil(N / live sessions)` slots while another session is waiting,
  and always gets its first slot as soon as any slot frees.
- Memory guard: beyond a session's first slot, a new slot is taken only while free memory stays above the
  reserve plus one worker. Workers that are running are never killed.
- A check that waits says so: `verdict.machine = { slots, waitedMs, sessions }`.

### 2. In-flight claims (no duplicate work)

- Before running, a check claims each owed file: `claims/<hash of project + test + environment>.json`
  (PID, worktree, start time).
- Files another live session has claimed go last. When that claim is released, the check reloads the ledger
  and reassesses those files against its own tree. If the other run proved the same bytes, they count as
  reused; otherwise they run here.
- Correct by construction: assessment, not the claim, decides. A claim only changes order and waiting.

### 3. Visibility

- Each check writes `sessions/<pid>.json`: worktree, branch, phase (waiting for slots, running, waiting for
  claims), files owed, running and done, since when.
- `agt status [--json]` lists the machine's sessions, slots in use, free memory and claims. The MCP server
  exposes the same, so an agent can decide to wait instead of starting another check.
- The verdict lists files proven by another session while this one waited (`sharedFrom`).

### 4. Own changes first

- Owed files that test what this tree changed (`test-changed`, `function-changed`, `module-changed`) run
  before those owed for other reasons, so the agent's own answer arrives first; with `--fail-fast` a
  failure there ends the check early.

## Phases

| Phase | Deliverable | Proof |
|---|---|---|
| 0 | Multi-agent benchmark: K worktrees of one repo, each with a different real commit, K checks started together. Baseline: K plain `vitest run` and K `agt check` 0.1.1. | Peak memory, total and per-agent time, duplicated files, crashes and timeouts. |
| 1 | Worker gate in the fork, slots and fair share in agt, memory guard, `verdict.machine`. | Unit tests for the budget and fair share; e2e: three checks in three worktrees never exceed `N` workers together. Benchmark: peak memory within budget. |
| 2 | In-flight claims and reassessment after waiting. | e2e: two worktrees on the same commit, the second runs nothing the first is running. Benchmark: duplicated files near zero. |
| 3 | Session registry, `agt status`, MCP `status`, `sharedFrom`. | e2e on the registry; stale entries of killed processes disappear. |
| 4 | Own changes first, optional fail-fast. | Time to first failure in the benchmark. |
| 5 | 0.2 release: also the benchmark fixes (jest-dom false failures, per-project environment, evidence kept on unrelated writes and errors). | Rerun the five public repos and the multi-agent benchmark. |

## Open questions

- Per-worker cost varies (jsdom app tests use far more than node unit tests). Phase 1 uses a fixed estimate;
  measuring each worker's peak RSS and learning per project is a later refinement.
- `isolate: false` keeps one worker across files; phase 1 releases its slot per file, which undercounts that
  worker between files.
- Agents on different machines already share proofs through Team bundles; this design is one machine only.
