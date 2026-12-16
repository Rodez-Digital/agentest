# Contributing

Issues and pull requests about `agt` are welcome. Bugs in Vitest itself, unrelated to `agt`, belong
[upstream](https://github.com/vitest-dev/vitest).

- **Report a bug** with the `agt` version, your Node version and OS, the command you ran, and its output.
  `agt check --dry --json` shows why tests were owed, which usually explains a surprise.
- **Before a pull request,** open an issue for anything larger than a fix, so we can agree on the approach.
  Soundness comes first: a change that can let a test count as proven when it should rerun needs a test that
  fails without it.
- **Run the tests** of what you changed: the agt unit and end-to-end suites described in the
  [README](README.md#developing).

By contributing you agree that your contribution is licensed under the MIT licence of this repository.
