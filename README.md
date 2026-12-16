# AgenTest

**Tests that prove bytes, not commits.** `agt` is a test runner for teams that ship with AI coding agents.
While each test file runs, it records what that file depended on: the functions it executed, the files it
read, the environment it saw. A change then reruns only the tests whose recorded inputs changed, and reuses
the proof of the rest.

```sh
npm install --save-dev @rodez-digital/agt
npx agt check
```

```text
PROVEN st_9c2e41: 48 ran, 850 still proven, 898 total, 21.0s
```

- **Documentation:** [agentest.dev/docs](https://agentest.dev/docs/)
- **The `agt` package:** [packages/agt](packages/agt)
- **How proof works, specified:** [packages/agt/docs/evidence-spec.md](packages/agt/docs/evidence-spec.md)
- **AgenTest Team** (shared proofs from CI, the register of checks; paid): [agentest.dev](https://agentest.dev/)

## What this repository is

A fork of [Vitest](https://github.com/vitest-dev/vitest) 5.1. The fork adds an observer to the runner, and
`packages/agt` builds the `agt` command line on top of it. The published package bundles the fork, so it
does not replace the `vitest` your project may already depend on.

Most of the tree is Vitest as upstream ships it. Changes made for AgenTest live in `packages/agt`, in
`packages/vitest` (the observer) and in `packages/mocker`. Bugs in Vitest itself belong
[upstream](https://github.com/vitest-dev/vitest/issues); bugs in `agt` belong
[here](https://github.com/Rodez-Digital/agentest/issues).

## Developing

Node 22.12 or later and pnpm:

```sh
pnpm install
pnpm build
cd packages/agt
node ../vitest/vitest.mjs run          # agt unit tests
cd e2e && node ../../vitest/vitest.mjs run --config vitest.config.ts   # agt end-to-end tests
```

Releases are published to npm by `.github/workflows/agt-release.yml` when a maintainer pushes an
`agt-v<version>` tag; each version is staged and approved with two-factor authentication.

## Licence

MIT, as Vitest. See [LICENSE](LICENSE). AgenTest is a product of Rodez Digital LLC.
