# agt

An AI-native test framework, built on a fork of Vitest. Your tests stay as they are; `agt` answers one question:

> What does this tree still owe?

```sh
agt check
```

```text
FAILING st_3f1c9a: 2 ran, 896 still proven, 898 total, 4.1s

FAIL src/cart/discount.ts:18
  discount > caps at 50%
  expected 60 to be 50
  suspect: src/cart/discount.ts: applyDiscount changed
```

## Why it is different

**Evidence is checked against bytes, not commits.** While a test runs, the runner records what it depended on: the
functions that executed, the files it read, the directories it listed, the environment variables it read, the processes
it started. A test stays proven until one of those changes, whoever changed it. Dirty trees, shared trees and several
agents at once need no special handling.

**A failure comes with its suspects.** What made a test owed is the change it executed, so `agt` can name it.

**A pass that proves less is not a pass.** If assertions drop, a test disappears, a test becomes skipped or a snapshot
is rewritten, the verdict is `weakened`, and rerunning does not clear it. Only `agt accept --reason "..."` does, and
that goes on record in `.git/agt/accepted.jsonl`.

**It never claims more than it saw.** A test that started a process is proven only for the exact tree it ran on, since
what the process read cannot be observed. A file changed during a run makes the result `unproven`. If `agt` cannot run,
it says so and gives no verdict.

## Verdicts

| Verdict | Exit | Meaning |
| --- | --- | --- |
| `proven` | 0 | Every test has passing evidence for these bytes |
| `failing` | 1 | A test failed |
| `unproven` | 2 | Nothing failed, but something could not be proven for this tree |
| `weakened` | 3 | Everything passed, but what the tests assert got weaker |
| | 64 | Usage error |
| | 70 | `agt` could not run |

## Connecting an agent

```sh
agt init --claude-code --mcp                      # the Vitest config is at the repository root
agt init --directory platform --claude-code       # or in a subdirectory
```

- **Hooks** (Claude Code, Codex): when a turn that edited files or ran a shell ends, `agt` proves the tree; a turn that
  only read costs nothing. It blocks the stop once per state, and only for failures this session caused, so an agent in
  a shared tree is told about other sessions' failures but not held to them. `init` replaces AgentTest's hooks and MCP
  server if it finds them, and keeps everything else.
- **MCP** (`agt_check`, `agt_owed`): for agents without hooks. `agt accept` is not a tool on purpose.

## Configuration

None needed. `agt.config.json` at the repository root is optional:

```json
{ "directory": "platform", "project": ["unit"], "reserveGb": 18, "workerGb": 3 }
```

`reserveGb` and `workerGb` shape the worker count: `agt` runs fewer workers when memory is tight and never refuses a run.
The project's own `maxWorkers` stays the ceiling. Checks on one worktree run one at a time; a waiting session reuses what
the other proved.

## Limits

- A test that started a process, or that ran with `isolate: false`, reruns whenever anything in the tree changes.
- VM pools, browser mode and the V8 coverage provider are not observed, so those tests stay `unproven`.
- A worker's observation slows it by about 1.6×, so `agt` doubles test and hook timeouts.
- `import * as ns` with computed `ns[key]` access is not followed.
- Changes to `globalSetup`'s imports are seen only when Vite reports them as config dependencies.
- `agt accept` does not stop an agent from accepting its own weakening. It makes the act visible.
