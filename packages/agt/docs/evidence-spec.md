# Test evidence: specification v0 (draft)

Status: draft, 2026-12-15. Describes `schema: 1` as implemented by `agt` and states the rules any
producer or consumer must follow. Sections marked **(planned)** are not implemented.

## 1. The idea

Version control addresses code by content. This specification addresses **proofs** by content.

A test run produces one _evidence record_ per test file: what the file asserted, and the content
hash of everything it was observed to depend on. A tree is **proven** when every test file has
passing evidence whose dependencies still hash to the same bytes in that tree. Nothing here refers
to commits, branches or diffs: the same bytes prove the same thing in any checkout, dirty or not.

The question every consumer answers is: **what does this tree still owe?** A test file is _owed_
when it has no valid evidence for the tree. Everything not owed is _reused_.

## 2. Terms

| Term     | Meaning                                                                                            |
| -------- | -------------------------------------------------------------------------------------------------- |
| tree     | The bytes of a working directory, plus the process environment the tests read.                     |
| evidence | One record per (project, test file): §3.                                                           |
| owed     | A test file whose evidence does not hold for the tree (§4), with the reasons.                      |
| proven   | No test file is owed, none failed, and no assertion weakened.                                      |
| opaque   | A test file whose dependencies cannot be fully observed (it started a process or a worker thread). |
| ledger   | The set of evidence records for one repository, plus content-addressed blobs (§6).                 |

Paths are relative to the repository root with `/` separators. Hashes are lowercase hex SHA-1 of
the raw bytes unless stated (v1 will move to SHA-256, §8).

## 3. The record

```ts
interface Evidence {
  schema: 1
  id: string              // sha1(`${project}\0${test}`), first 20 hex chars
  test: string            // test file path
  project: string         // runner project name, '' for the default project
  outcome: 'passed' | 'failed'
  pending?: true          // a newer attempt started and left no trustworthy result
  at: string              // ISO time the run started
  environment: string     // §3.1
  state: string           // §3.2
  processes: string[]     // processes and worker threads started; non-empty makes it opaque
  reads: Record<string, string | null>   // file → hash; null = probed and absent
  lists: Record<string, string | null>   // directory → hash of the sorted entry names
  modules: Record<string, {              // every module the test file evaluated
    hash: string
    executed: string[]                   // named functions with a call count > 0
    observedFunctions?: string[]         // named functions present in coverage, count ≥ 0
  }>
  env: Record<string, string | null>     // variable → sha1(value); null = read and unset
  clock?: string                         // UTC day of a run in which repository code read the wall clock
  assertions: Record<string, number>     // per test: assertions made in this run
  baseline: Record<string, number>       // per test: the most it has ever made (§5)
  snapshots: Record<string, string>      // snapshot file → hash as last accepted
  skipped: string[]
  durationMs: number
}
```

Values of environment variables, test output and source text are never stored in a record.
Previous module sources are stored separately as blobs (§6) so a consumer can explain a change.

### 3.1 Environment identity

`environment` is a hash over inputs no observation inside a test can see, so a change to any of them
invalidates every record at once:

- the runtime: Node version, platform, architecture, and an observer/proof version string;
- the working directory the tests run from;
- every file matching lockfiles, package manifests, `.npmrc`, Node version files, `tsconfig*` /
  `jsconfig*`, `.env*`, and Vite/Vitest config files, at any depth, tracked or untracked;
- the runner's config file dependencies and the `.env` files the runner loads for each project,
  **including files Git ignores**;
- every module each project's global setup evaluated, including its dynamic imports.

### 3.2 State

`state` is a hash of `HEAD` plus the path, status and bytes of every uncommitted change. It is used
only for opaque records, which can be proven for the exact tree and nothing else.

## 4. Validity: when does a record hold?

A consumer MUST treat a record as owed, with at least one reason, when any of these is true. The
list is ordered cheapest first; evaluation may stop at the first reason, but tools should collect
all of them because they name the suspects of a failure.

1. There is no record for the (project, test file). → `no-evidence`
2. `pending` is set. → `unproven-last-run`
3. `outcome` is `failed`. → `failed-last-run`
4. `environment` differs from the tree's environment identity. → `environment-changed`
5. `processes` is non-empty and `state` differs from the tree's state. → `opaque-tree-changed`
6. Any `env` entry differs from the hash of the variable's current value. → `env-changed`
   `clock` is set and is not today's UTC day. → `clock-changed`
7. Any `reads` or `lists` entry differs from the tree. → `read-changed`, `listing-changed`
8. The test file's own hash differs. → `test-changed`
9. A module in `modules` is absent from the tree. → `module-removed`
10. A module's hash differs, unless the change is **proven irrelevant** by §4.1.

### 4.1 Changes a consumer MAY prove irrelevant

A changed module may be excused only by an argument that cannot produce a false negative. The
reference implementation accepts three, all from the source before (blob) and after:

- **Unexecuted functions.** Only function bodies changed, no load-time code changed, the change
  cannot break the module's load, and none of the changed functions — nor any function that refers
  to a changed binding, transitively through imports and re-exports — appears in `executed`.
- **Load probe.** If a change _could_ break the module's load (anything other than an edit that
  provably evaluates without throwing, such as a literal value), one test that loads the module is owed even when no other rule owes one, because a
  failure to load affects every loader alike.
- **Private literals in uncalled readers.** Only literal initialisers of non-exported top-level
  `const` declarations changed, every other byte is identical, the file is an ES module, every read
  of those constants is inside a named function body, `eval` does not appear, and every such reader
  is in `observedFunctions` and absent from `executed`.

When the previous source is not available, or a rule's preconditions are not all met, the record
is owed. **Over-selection is a cost; under-selection is a defect.**

### 4.2 Weakening

A record that holds can still make the tree not proven:

- a test's assertion count fell below its `baseline`, a test disappeared or became skipped, a test
  file was deleted, or a snapshot file changed outside an accepted update → `weakened`.

`baseline` only rises on its own. Lowering it requires an explicit, logged acceptance with a reason.

## 5. Producing evidence

A producer MUST:

- observe the test inside the runner process that executes it (module evaluation, precise function
  coverage, file reads, directory listings, writes, env reads, processes, worker threads);
- discard what a run observed if the tree's state changed while it ran, or the runner reported an
  unhandled error; such a test is _unproven_, and its earlier record is marked `pending`, not
  replaced;
- record a file it read as `null` when it probed and the file did not exist;
- treat a copy of the whole environment as no read (only direct reads are dependencies);
- record a clock read when `Date.now()`, `new Date()` or `Date()` is called by repository code, not by a
  library or by the runner (fake timers replace the clock and are not reads);
- never store a record for a test file whose observation is missing.

## 6. The ledger

- One file per record, replaced atomically; content-addressed blobs for module sources. Concurrent
  sessions on one repository never need a lock to stay correct: a reader sees an old or a new record.
- `gc` deletes blobs no record refers to.
- The global setup inputs of §3.1 are stored alongside, per project, as observed in the last run.

## 7. Composition

Records are addressed by content, so a test file may hold several: the latest, and up to eight
earlier passing ones (_alternates_) earned on other bytes. A test file is not owed when **any** of
them holds for the tree (§4). Branch switches, reverts and merges then reuse proofs earned elsewhere:
for a merge A ⊕ B, a test file is owed only when no proof from either side (or the base) holds, which
is the case exactly when both sides changed something it depends on.

Rules:

- An alternate is only a passing, settled record. When the latest record holds for these bytes
  except for its outcome (it failed or was interrupted on them), no alternate is consulted: the
  newest result on the same bytes wins, so an older pass cannot hide a flaky failure.
- When a test file runs, alternates that hold for the bytes it ran on are dropped, and the record it
  replaces is kept as an alternate only if it does not hold for those bytes.
- Strength (§4.2) is always judged against the latest record's baseline and accepted snapshots.

## 8. Sharing and trust

Shared records answer "who produced this?" but cannot, by signature alone, answer "was it computed
honestly?": any code running in the producing job can report a false verdict. Trust therefore comes
from **audit**, not from the producer.

- **Bundle.** `agt evidence export` packs a ledger's passing, settled records (latest and alternates)
  and the module sources they reference into one gzip JSON file, `format: 'agt-evidence-bundle'`,
  `version: 1`. Its identity is the SHA-1 of its uncompressed content. Blobs whose text does not hash
  to their name are dropped on import.
- **Import.** `agt evidence import` stores the records as alternates (§7) with
  `origin: { bundle, producer }` and records the bundle as `unaudited`. The producer name is a label,
  never a credential.
- **Audit.** A check that would reuse proofs from an unaudited bundle re-runs a random sample of them:
  at least three, or 5% of those reused, never more than exist. A sampled test refutes its proof if it
  fails, or if it observes a module, file, directory, variable or process the proof omitted. One
  refutation revokes the bundle: its records leave the ledger and every test the check reused from it
  is reported unproven. A sample with no refutation marks the bundle `audited`. If the run is
  interrupted, nothing reused from an unaudited bundle stands.
- **Rolling audit.** An audited bundle is still sampled by every check that reuses its proofs: 1% of
  them, at least one. The bundle's `audit.sampled` and `audit.checks` accumulate, and a refutation
  at any time revokes it. An interrupted run leaves an audited bundle as it was.
- **Producer reputation.** A revocation revokes every other bundle with the same producer, and a
  bundle imported later from that producer arrives revoked, with none of its proofs stored. For a
  bundle imported from a file the producer is a label, so this holds against a faulty producer, not
  a lying one; for a bundle pulled through Team it is the verified workflow (below).
- **Guarantee.** A producer that falsified a fraction f of the proofs a check reuses is caught by the
  first audit with probability 1 - (1 - f)^k, for k sampled proofs, and by the n-th check that reuses
  the bundle with probability 1 - (1 - f)^(k + k'(n - 1)), for k' rolling samples per check. Measured
  on an 898-file suite (ADR 0018): at f = 10% the first audit revoked the bundle; at f = 1% it
  accepted 4 of 5 forged bundles, which is why the audit rolls.

- **Through Team.** `agt check --share --share-proofs` publishes the ledger's passing proofs after a
  proven fresh run. The workflow declares the bundle (commit, SHA-256, exact size) with its GitHub OIDC
  token; Team accepts it only from the repository's configured workflow on its publishing branch, for
  the commit the token names, records the verified `workflow_ref` as the producer and returns a
  short-lived upload URL. `agt evidence pull` fetches the newest uploaded bundle with the read token,
  refuses bytes whose size or SHA-256 differ from the declaration, and imports it with the producer
  `github:<workflow_ref>`, ignoring the label inside the bundle. Reputation therefore binds to a
  workflow Team verified, not to a name anyone can write.

Planned: a record digest inside the bundle, and verifying the producer offline (a signature carried
by the bundle itself) so trust does not depend on reaching Team.

Until a bundle is audited, a shared report read through Team stays informational: reading one never
makes a local tree proven.
