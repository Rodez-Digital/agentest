<p align="center">
  <a href="https://agentest.dev">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg">
      <img alt="AgenTest: tests that prove bytes, not commits." src=".github/assets/banner-light.svg" width="100%">
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@rodez-digital/agt"><img alt="npm" src="https://img.shields.io/npm/v/@rodez-digital/agt/next?label=%40rodez-digital%2Fagt&color=0d3b2a&labelColor=184633"></a>
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-0d3b2a?labelColor=184633"></a>
  <a href="packages/agt/package.json"><img alt="Node ^22.12, ^24 or >=26" src="https://img.shields.io/badge/node-%5E22.12%20%7C%20%5E24%20%7C%20%E2%89%A526-0d3b2a?labelColor=184633"></a>
  <a href="https://github.com/vitest-dev/vitest"><img alt="Built on Vitest 5.1" src="https://img.shields.io/badge/built%20on-Vitest%205.1-0d3b2a?labelColor=184633"></a>
</p>

<p align="center">
  <a href="https://agentest.dev/docs/"><b>Documentation</b></a>
  &nbsp;·&nbsp;
  <a href="https://agentest.dev/docs/getting-started/install/"><b>Getting started</b></a>
  &nbsp;·&nbsp;
  <a href="packages/agt/docs/evidence-spec.md"><b>How proof works</b></a>
  &nbsp;·&nbsp;
  <a href="https://agentest.dev/"><b>AgenTest Team</b></a>
</p>

<br>

**`agt` is a test runner for teams that ship with AI coding agents.** While each test file runs, it records
what that file actually depended on. When the code changes, it reruns only the tests whose inputs changed,
reuses the proof of everything else, and names the change a failure points to.

Your tests stay as they are: `agt` runs your existing Vitest suite, and your Playwright specs if you want them.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/terminal-dark.svg">
    <img alt="agt check output: FAILING, 2 ran, 896 still proven of 898. The failure in discount.ts names its suspect: applyDiscount changed." src=".github/assets/terminal-light.svg" width="100%">
  </picture>
</p>

> [!NOTE]
> **Preview.** AgenTest is not released yet. Until `0.1.0` is out, install the `next` tag as shown below;
> the package's `latest` tag is an earlier name reservation.

## Quick start

In a Git repository with Vitest tests:

```sh
npm install --save-dev @rodez-digital/agt@next
npx agt check          # the first run proves every test file
```

Change something, then:

```sh
npx agt check --dry    # what the tree still owes, and why; runs nothing
npx agt check          # reruns what is owed, reuses the rest
```

Let your agent prove the tree before it hands work back:

```sh
npx agt init --claude-code    # or --codex; --mcp for agents without hooks
```

## Why it is different

|                                                |                                                                                                                                                                                                                                    |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Evidence is checked against bytes, not commits** | Each test file records the functions it executed, the files it read, the directories it listed, the environment variables it read and the processes it started. It stays proven until one of those changes, whoever changed it: dirty trees, branch switches and several agents in one tree need no special handling. |
| **A failure comes with its suspects**          | What made a test owed is the change it executed, so `agt` names it, and for imports shows the path: `rates.ts#RATE → pricing.ts#pricing → … → quote.test.ts`.                                                                       |
| **Proofs survive branches and merges**         | A test file keeps up to eight earlier passing proofs, so a revert or a merge reruns only what both sides changed.                                                                                                                   |
| **A pass that proves less is not a pass**      | Fewer assertions, a skipped or deleted test, or a rewritten snapshot gives `weakened`. Rerunning does not clear it; only `agt accept --reason "…"` does, on record.                                                                  |
| **It never claims more than it saw**           | What it cannot observe, it reruns. If it cannot run, it says so and gives no verdict.                                                                                                                                              |

## Measured

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/measured-dark.svg">
    <img alt="Six merges on a ~900-file suite reran 219 test files instead of 1,600. A pull request with shared proofs took 13.2 s instead of 38 to 43 s." src=".github/assets/measured-light.svg" width="100%">
  </picture>
</p>

- **Merges.** Six real branch pairs on a production suite of about 900 test files. Proving each merge reran
  219 test files in total, against the 1,600 the two branches owed between them, with no missed failure where
  the full suite was run to check.
- **Pull requests.** A 12-file suite in GitHub Actions. With the proofs CI had published pulled from
  AgenTest Team, a one-module change ran 4 test files and reused 8, in 13.2 s instead of a 38–43 s full run.

## Verdicts

Every check ends in one line, and its exit code is the verdict.

| Verdict    | Exit | Means                                                            |
| ---------- | :--: | ---------------------------------------------------------------- |
| `proven`   |  0   | Every test file has passing evidence for these bytes.            |
| `failing`  |  1   | A test failed.                                                   |
| `unproven` |  2   | Nothing failed, but something could not be proven for this tree. |
| `weakened` |  3   | Everything passed, but what the tests assert got weaker.         |
|            |  64  | Usage error.                                                     |
|            |  70  | `agt` could not run.                                             |

## AgenTest Team

`agt` works on its own, locally and in any CI. **[AgenTest Team](https://agentest.dev/)** is the paid service
on top of it:

- **CI publishes every fresh check, and its proofs,** through GitHub OIDC. No secret is stored.
- **Pull requests and agents reuse those proofs** instead of rerunning them.
- **The whole team reads one register** of what was proven, with the impact map of each change.

Priced per person: agents and CI runs are never billed. Data is stored in the EU.
[Set up Team →](https://agentest.dev/docs/ci-and-team/team/)

<details>
<summary><b>Limits</b></summary>
<br>

- A test that started a process, or ran with `isolate: false`, reruns whenever anything in the tree changes.
- VM pools, browser mode and the V8 coverage provider are not observed, so those tests stay `unproven`.
- Observation slows a worker by about 1.6×, so `agt` doubles test and hook timeouts.
- Playwright specs run every time: the application under test is outside the test process.
- Proofs only travel between identical environments (Node version, platform, architecture, lockfiles): a
  Linux CI bundle helps Linux CI jobs and Linux agent sandboxes, not a laptop on another operating system.

All of them, with the reasons: [Limits](https://agentest.dev/docs/how-proof-works/limits/).

</details>

<details>
<summary><b>This repository</b></summary>
<br>

A fork of [Vitest](https://github.com/vitest-dev/vitest) 5.1. The fork adds an observer to the runner, and
[`packages/agt`](packages/agt) builds the `agt` command line on it. The published package bundles the fork, so
it never replaces the `vitest` your project depends on.

Most of the tree is Vitest as upstream ships it. AgenTest's changes live in `packages/agt`, in
`packages/vitest` (the observer) and in `packages/mocker`. Bugs in Vitest itself belong
[upstream](https://github.com/vitest-dev/vitest/issues); bugs in `agt`
[here](https://github.com/Rodez-Digital/agentest/issues).

</details>

<details>
<summary><b>Developing</b></summary>
<br>

Node `^22.12`, `^24` or `>=26`, and the pnpm version pinned in `package.json`:

```sh
pnpm install --frozen-lockfile
pnpm build
cd packages/agt
node ../vitest/vitest.mjs run                                        # unit tests
cd e2e && node ../../vitest/vitest.mjs run --config vitest.config.ts # end-to-end tests
```

Releases go to npm from [`agt-release.yml`](.github/workflows/agt-release.yml) when a maintainer pushes an
`agt-v<version>` tag. Each version is staged with signed provenance and approved with two-factor
authentication.

</details>

<br>

<p align="center">
  <a href="CONTRIBUTING.md">Contributing</a> &nbsp;·&nbsp; <a href="SECURITY.md">Security</a> &nbsp;·&nbsp; <a href="CODE_OF_CONDUCT.md">Code of conduct</a>
</p>

<p align="center">
  <sub>MIT, like Vitest &nbsp;·&nbsp; AgenTest is a product of <a href="https://www.rodezdigital.com/">Rodez Digital LLC</a></sub>
</p>
