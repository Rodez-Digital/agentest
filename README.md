# AgenTest

**Tests that prove bytes, not commits.**

[![npm](https://img.shields.io/npm/v/@rodez-digital/agt/next?label=%40rodez-digital%2Fagt&color=0d3b2a)](https://www.npmjs.com/package/@rodez-digital/agt)
[![License: MIT](https://img.shields.io/badge/license-MIT-0d3b2a)](LICENSE)
[![Node](https://img.shields.io/badge/node-%5E22.12%20%7C%20%5E24%20%7C%20%3E%3D26-0d3b2a)](packages/agt/package.json)

`agt` is a test runner for teams that ship with AI coding agents. While each test file runs, it records
what that file actually depended on. When the code changes, it reruns only the tests whose inputs changed
and reuses the proof of the rest, and it tells you which change a failure points to.

```text
$ npx agt check
FAILING st_3f1c9a: 2 ran, 896 still proven, 898 total, 4.1s

FAIL src/cart/discount.ts:18
  discount > caps at 50%
  expected 60 to be 50
  suspect: src/cart/discount.ts: applyDiscount changed
```

Your tests stay as they are: `agt` runs your existing Vitest suite (and Playwright specs, if you want them).

> **Preview.** AgenTest is not released yet. Until `0.1.0`, install the `next` tag shown below; the
> package's `latest` tag is an earlier name reservation.

**[Documentation](https://agentest.dev/docs/)** · **[How proof works](packages/agt/docs/evidence-spec.md)** ·
**[AgenTest Team](https://agentest.dev/)**

## Quick start

In a Git repository with Vitest tests:

```sh
npm install --save-dev @rodez-digital/agt@next
npx agt check          # the first run proves every test file
```

Change something and check again. Only the test files whose recorded inputs changed run:

```sh
npx agt check --dry    # what the tree still owes, and why; runs nothing
npx agt check          # reruns what is owed, reuses the rest
```

Connect an agent, so it proves the tree before it hands work back:

```sh
npx agt init --claude-code    # or --codex, or --mcp for agents without hooks
```

## Why it is different

- **Evidence is checked against bytes, not commits.** A run records, per test file, the functions it
  executed, the files it read, the directories it listed, the environment variables it read and the
  processes it started. A test stays proven until one of those changes, whoever changed it. Dirty trees,
  branch switches and several agents in one tree need no special handling.
- **A failure comes with its suspects.** What made a test owed is the change it executed, so `agt` names it,
  and for imports it can show the path: `rates.ts#RATE → pricing.ts#pricing → … → quote.test.ts`.
- **Proofs survive branches and merges.** A test file keeps up to eight earlier passing proofs, so a revert
  or a merge reruns only what both sides changed.
- **A pass that proves less is not a pass.** Fewer assertions, a skipped or deleted test, or a rewritten
  snapshot gives `weakened`, and rerunning does not clear it; only `agt accept --reason "…"` does, on record.
- **It never claims more than it saw.** What it cannot observe, it reruns. If it cannot run, it says so and
  gives no verdict.

## Measured

- **Merges.** On a production suite of about 900 test files, across six measured branch pairs, merges reran
  219 test files instead of 1,600, with no missed failure where the full suite was run to check.
- **Pull requests with shared proofs.** On a 12-file suite, a pull request that pulled the proofs CI had
  published ran 4 test files and reused 8, in 13.2 s against 38–43 s for the full run.

## Verdicts

| Verdict    | Exit | Meaning                                                          |
| ---------- | ---- | ---------------------------------------------------------------- |
| `proven`   | 0    | Every test file has passing evidence for these bytes.            |
| `failing`  | 1    | A test failed.                                                   |
| `unproven` | 2    | Nothing failed, but something could not be proven for this tree. |
| `weakened` | 3    | Everything passed, but what the tests assert got weaker.         |
|            | 64   | Usage error.                                                     |
|            | 70   | `agt` could not run.                                             |

## In CI, and AgenTest Team

`agt` works on its own, locally and in any CI. **AgenTest Team** is the paid service on top: CI publishes
each fresh check and its proofs through GitHub OIDC, with no stored secret; pull requests and agents reuse
those proofs instead of rerunning them; and the whole team reads one register of what was proven. Team is
priced per person; agents and CI runs are never billed. See
[CI and Team](https://agentest.dev/docs/ci-and-team/team/).

Proofs only travel between identical environments (same Node version, platform, architecture and
lockfiles), so a Linux CI bundle helps Linux CI jobs and Linux agent sandboxes, not a laptop on another
operating system. Imported proofs are claims: every check reruns a random sample of them, and one
refutation revokes the bundle and everything from the same producer.

## Limits

- A test that started a process, or ran with `isolate: false`, reruns whenever anything in the tree changes.
- VM pools, browser mode and the V8 coverage provider are not observed, so those tests stay `unproven`.
- Observation slows a worker by about 1.6×, so `agt` doubles test and hook timeouts.
- Playwright specs run every time: the application under test is outside the test process.

All of them, with the reasons: [Limits](https://agentest.dev/docs/how-proof-works/limits/).

## This repository

A fork of [Vitest](https://github.com/vitest-dev/vitest) 5.1. The fork adds an observer to the runner, and
[`packages/agt`](packages/agt) builds the `agt` command line on it. The published package bundles the fork,
so it never replaces the `vitest` your project depends on.

Most of the tree is Vitest as upstream ships it. AgenTest's changes live in `packages/agt`, in
`packages/vitest` (the observer) and in `packages/mocker`. Bugs in Vitest itself belong
[upstream](https://github.com/vitest-dev/vitest/issues); bugs in `agt`
[here](https://github.com/Rodez-Digital/agentest/issues).

### Developing

Node `^22.12`, `^24` or `>=26`, and the pnpm version pinned in `package.json`:

```sh
pnpm install --frozen-lockfile
pnpm build
cd packages/agt
node ../vitest/vitest.mjs run                                        # unit tests
cd e2e && node ../../vitest/vitest.mjs run --config vitest.config.ts # end-to-end tests
```

Releases go to npm from [`agt-release.yml`](.github/workflows/agt-release.yml) when a maintainer pushes an
`agt-v<version>` tag; each version is staged and approved with two-factor authentication.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md)

## Licence

MIT, like Vitest. See [LICENSE](LICENSE). AgenTest is a product of [Rodez Digital LLC](https://www.rodezdigital.com/).
