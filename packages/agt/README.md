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

The evidence format and the rules that decide when a test is owed are specified in
[docs/evidence-spec.md](docs/evidence-spec.md).

## Install

```sh
npm install --save-dev @rodez-digital/agt@next
npx agt check
```

AgenTest is in preview: until `0.1.0` is published, install the `next` tag. The package's `latest` tag is
an earlier name reservation.

The package bundles the Vitest fork and its mocker, so it does not touch the `vitest` your project may
already have. The registry build of `vitest@5.1.0` lacks the observer `agt` needs. Node `^22.12`, `^24` or
`>=26`.

## Install from a local build

From the fork checkout, using the pnpm version pinned in the root `package.json`:

```sh
pnpm install --frozen-lockfile
pnpm build
for package in packages/agt packages/vitest packages/mocker; do
  (cd "$package" && pnpm pack --pack-destination /path/to/tarballs)
done
npm --prefix packages/agt run pack:standalone -- /path/to/tarballs
```

In the consuming Git repository, install the standalone tarball:

```sh
npm install --save-dev /path/to/tarballs/standalone/rodez-digital-agt-0.0.0.tgz
npm exec --no -- agt check
```

The intermediate workspace tarballs are inputs to the packaging step; only the standalone one is installed
or published.

## Running unit and browser suites together

By default `agt check` runs Vitest. To run both engines, add `agt.config.json`:

```json
{ "suites": ["vitest", "playwright"] }
```

Configure each engine with its own test patterns in `vitest.config.*` and `playwright.config.*`, so unit tests
and E2E specs are collected once each. `directory` sets the working directory for both engines. Use
`"suites": ["playwright"]` for a browser-only project. `--project` selects **Vitest** projects; use Playwright's
config to choose which browser projects run.

New tests can import `test` and `expect` from `@rodez-digital/agt/unit` or `@rodez-digital/agt/browser`; use
`@rodez-digital/agt/unit/config` for Vitest's `defineConfig` and `@rodez-digital/agt/browser` for Playwright's.
Playwright Test is a dependency of `@rodez-digital/agt`.
Install the browser binary on demand with `agt install-browsers chromium`.

`agt check --dry` lists the pending files for both engines without running them. Vitest can reuse recorded
evidence; Playwright runs its configured suite each time because the application and server dependencies are
not observed. On a browser failure, AGT keeps the run directory and prints its path: it holds Playwright's JSON report and any traces or screenshots the config records. Counts are file runs: a Playwright file counts once per browser project, a Vitest file once.

The combined verdict includes a status and file counts for each suite. If one engine cannot start,
the other suites still return their results, but the configured check stays unproven unless a
test failed. When no engine can produce a result, AGT exits `70`.
For Vitest, the suite also reports elapsed setup, planning, runner and evidence time, plus the sums
of per-file worker timings. Worker sums can exceed wall time when files run concurrently.

For the [AGT Team prototype](../../team/README.md), trusted CI can run `agt check --share` and developers
can query the result with `agt shared --commit <sha>`. Publishing executes the configured suites afresh;
reading shared checks does not bypass local validation.

## Benchmark the feedback loop

After building the fork, run from the workspace root:

```sh
npm --prefix packages/agt run bench -- --size 24 --samples 3 --output /path/to/agt-benchmark.json
npm --prefix packages/agt run bench -- --size 24 --browser --keep-fixture
npm --prefix packages/agt run bench -- --tarball /path/to/standalone/rodez-digital-agt-0.0.0.tgz --browser
```

Each sample creates a disposable Git project. It compares `agt check` with full Vitest and, with
`--browser`, Playwright against a local HTTP server in Chromium. Chromium must already be installed
for the version under test. By default the fixture uses the workspace build; `--tarball` tests the
standalone consumer install. Use `--case leaf --case shared-file` to select cases, or `--help` to list them.

The JSON report records cold and warm runs, local and shared-input regressions, assertion weakening,
duplicate work under contention, edits during a run, runner errors, and recovery. Each comparison records selection,
missing failures, and wall time; the summary gives p50 and p95 **per case** across independent samples.
The benchmark returns `1` when a contract or comparison fails, and `2` if it cannot complete.
AGT caps the visible failures: for a run beyond that cap, the benchmark compares the inventory and
reported count and marks the exact failure list as incomplete.

The timings are synthetic and use one worker per engine. Warm means AGT already has evidence, not
that the runner stays alive; the two strategies run sequentially and can share operating-system caches.
Use more samples before treating p95 as representative. No real client repository is modified.

### Replay historical changes on a real suite

```sh
npm --prefix packages/agt run bench -- --repo /path/to/local/project --base HEAD \
  --commit <fix-commit> --file src/matching-file.ts --output /path/to/replay.json
```

Replay clones the committed base, installs with `npm ci --ignore-scripts`, and seeds AGT's ledger. It
then reverses each requested commit independently, compares incremental AGT against the full configured
suites, restores the patch, and checks recovery on the base. Use `--direction forward` to apply commits
instead. Use `--file` to keep the fix's regression test while reverting its implementation. Non-applicable
patches are reported as skipped; a replay with no applicable patches exits `2`.

The base must already contain a working AGT install in its npm lockfile. Its `agt.config.json` selects
the working directory, suites, and Vitest projects. Use `--scratch` when a lockfile resolves tarballs
relative to the project, and place the replay clones alongside the original checkout so the same relative
paths work. Replay does not copy ignored local env files or change the source checkout. It reports
latency and failures for that project and change, not across repositories.

## Why it is different

**Evidence is checked against bytes, not commits.** While a test runs, the runner records what it depended on: the
functions that executed, the files it read, the directories it listed, the environment variables it read, the processes
it started. A test stays proven until one of those changes, whoever changed it. Dirty trees, shared trees and several
agents at once need no special handling.

**A failure comes with its suspects.** What made a test owed is the change it executed, so `agt` can name it.

For JavaScript and TypeScript imports and re-exports, AGT can also explain the impact path.
It follows relative imports, Vite aliases pointing inside the repository, and TypeScript path
mappings when Vite's `resolve.tsconfigPaths` is enabled. These settings are taken from the test's
own Vite project.
`agt check --dry --json` exposes `dependency-path` reasons under `owed`; the text output prints
them as `impact:` lines. For example:

```text
impact: rates.ts#RATE → pricing.ts#pricing → checkout.ts#table → checkout.ts#quote → quote.test.ts
```

Module and binding links in this path are inferred from source; the final function was observed in
that test's previous run, or the test loaded a module whose initialization was affected. This is
an explanation of why to rerun, not a recorded runtime call stack. Existing invalidation rules
still apply when a path cannot be resolved.
For an observed module or declaration that was deleted, AGT also searches the source versions in
that test's saved evidence. Paths marked `snapshot: "before"` can therefore explain a dependency
that no longer appears in the current tree.

For literal-only edits to private module constants read exclusively inside named functions, AGT can
reuse evidence when precise coverage recorded zero calls to every reader. Registering a callback
that could call one of those functions does not count as invoking it. Public values, load-time
reads, and missing call-count evidence still use the conservative dependency rules.

Run `agt impact --output impact.html` to generate an interactive map without running tests.
The map highlights the selected test's inferred path and includes nearby recorded relationships for
context. Dashed green links come from the earlier tree. Open the file in a browser; it is
self-contained and does not send its data to Team. Run `agt check` at least once to collect
observations, and put the report outside the tracked tree (or in an ignored directory).

For managed Team repositories, `agt check --share --share-impact` attaches a map to the
CI report. Open **View impact map** on that run in Team. The map contains repository-relative
paths, symbol names, and selection reason codes. The CI verdict still comes from a fresh run of
the configured suites. With no earlier local evidence on the runner, the map shows what the fresh
run observed; highlighted impact paths require a prior ledger on that runner.

**A pass that proves less is not a pass.** If assertions drop, a test disappears, a test becomes skipped or a snapshot
is rewritten, the verdict is `weakened`, and rerunning does not clear it. Only `agt accept --reason "..."` does, and
that goes on record in `.git/agt/accepted.jsonl`.

**It never claims more than it saw.** A test that started a process is proven only for the exact tree it ran on, since
what the process read cannot be observed. A file changed during a run makes the result `unproven`. If `agt` cannot run,
it says so and gives no verdict.

An unhandled Vitest runner error leaves the affected files owed, even when their assertions passed.
An interrupted attempt does not discard the earlier assertion baseline or count as a new proof.

## Verdicts

| Verdict    | Exit | Meaning                                                         |
| ---------- | ---- | --------------------------------------------------------------- |
| `proven`   | 0    | Every test has passing evidence for these bytes                 |
| `failing`  | 1    | A test failed                                                   |
| `unproven` | 2    | Nothing failed, but something could not be proven for this tree |
| `weakened` | 3    | Everything passed, but what the tests assert got weaker         |
|            | 64   | Usage error                                                     |
|            | 70   | `agt` could not run                                             |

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
