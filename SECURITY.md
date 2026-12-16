# Security policy

Please report vulnerabilities in `agt` (the `@rodez-digital/agt` package) or in AgenTest Team privately, by
email to [hello@rodezdigital.com](mailto:hello@rodezdigital.com) with "Security" in the subject, or through
GitHub's private vulnerability reporting on this repository. Do not open a public issue.

Include what you found, how to reproduce it and its impact. We acknowledge reports within three working
days and will tell you when a fix ships.

Only the latest published version of `@rodez-digital/agt` receives fixes.

A vulnerability in Vitest itself that also exists upstream should be reported to the Vitest team as
described in [their security policy](https://github.com/vitest-dev/vitest/security/policy).

## What `agt` trusts

`agt` runs your test code with your permissions, as Vitest does: a test file, its imports and its config
are trusted. The evidence ledger in `.git/agt` is trusted as much as the repository it lives in.

Proof bundles imported with `agt evidence import` or `agt evidence pull` are **not** trusted. They are
claims: every check reruns a sample of what it reuses, and one refutation revokes the bundle and every
bundle from the same producer. A bundle that makes `agt` report a test as proven without that test passing
on the same bytes, beyond what the sampled audit can detect, is a vulnerability.
