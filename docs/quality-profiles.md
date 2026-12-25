# Executable Project Quality Profiles

Profiles reuse a project's actual tools and configurations. They do not install
ESLint/TypeScript into consumer projects, infer a universal `npm test`, import
JavaScript configuration during discovery or claim that command success proves
human readability.

```sh
loom quality discover
loom quality inspect --profile config/quality-profile.json
loom quality bind --profile config/quality-profile.json --spec-dir specs/change
loom quality run --spec-dir specs/change
loom quality check --spec-dir specs/change
```

Use `--cwd` for another project. Profile paths are canonical forward-slash
project-relative files. Binding writes only `quality-inputs.json` in the
selected spec, without creating `.loom`; replacement requires `--replace`.
Freeze after implementation and before verification. Rebinding changed facts
invalidates prior approvals and evidence rather than silently updating them.

## Profile Contract

`config/quality-profile.schema.json` defines schema version 1:

- `id`, `stack`, `scope`: declared adoption context and actual source paths.
- `config_files`: actual configs/lockfiles used by the checks.
- `checks`: unique IDs, category, executable, argv and optional timeout.
- `not_applicable`: an explicit reason for each omitted category. Every
  category must be checked or explicitly excluded, never silently missing.
- `rules`: source file, severity, guidance and mechanical/human distinction.
  A mechanical rule names its actual check; check executions have distinct argv.
  A human rule is not relabeled as
  machine validation.
- `examples`: two or three distinct nonempty real files, purpose and rule references.
- `exceptions`: explicit human-rule records, not machine-check bypasses.

Required categories are `lint`, `format`, `typecheck`, `test`, `security` and
`architecture` (each must have checks or one explicit `not_applicable` reason).
`mutation` is an optional category for project-native mutation testing tools
(such as Stryker or mutmut): it may be omitted without a `not_applicable` entry
(leaving mutation testing `not_assessed`), but cannot declare both checks and a
`not_applicable` reason.
At least one actual check and human-maintainability rule are required. A
profile describes commands and their limits; it does not prove that an
arbitrary command sufficiently implements its declared category. Review tool
configs and use negative tests when establishing a profile.

Binding hashes the profile, configs, rule sources, examples, exceptions and
every regular file in its declared code scopes. This includes Git-ignored
source within those scopes. Symlinks, Git internals, dependencies and runtime
artifact scopes are rejected. Bindings are limited to 5000 scoped files and
64 MiB of total input; select smaller explicit scopes for larger projects.
The shared snapshot also binds `quality-inputs.json`. Config/example/source
changes require explicit rebinding and corresponding approval refresh.
Approval and handoff freshness also recheck the actual referenced input bytes,
not just the manifest file. Editing a bound config without rebinding therefore
invalidates old approvals/handoffs and cannot refresh them as current facts.
Optional adoption does not retroactively rewrite records created before any
binding existed. Explicitly review and reapprove or refresh affected stage
records after initial adoption; legacy records are not quality-policy approval.

Python, Rust, Go, frontend and CLI projects may use their own commands and
existing files. Discovery reports paths and package scripts without claiming
installation, successful execution or semantic suitability.

## Execution And Gates

Quality execution runs each argv command through the existing real verification
runner, serializes spec writes and records actual exit/log/snapshot evidence.
It does not auto-fix code. A provisional failing bundle replaces an old view
before execution so a launch error does not leave an apparently current PASS.

`quality-report.json` must contain every declared check exactly once. Validation
checks the binding, actual receipt hash, argv/cwd, successful v2 execution,
current snapshot/log bytes and the newest available matching command result.
A newer or same-time conflicting rejection blocks an older passing candidate.
Removing history is not prevented by writable local JSON; external protected
history is still required for anti-deletion/replay authority.

Local inspection reports authentication separately from integrity.
`quality run --signing-key <external-private.pem>` and
`quality check --public-key <trusted-public.pem> --require-trusted` exercise
the signed path. The opt-in `quality-profile-pass` pipeline validator requires
`LOOM_RECEIPT_PUBLIC_KEY` PEM content from a trusted parent/CI environment.
Unsigned local bundles cannot satisfy that strict gate. The profile, binding,
verifier and issuer keys need genuine external permissions; signatures do not
make arbitrary test code safe.

Machine checks do not assess human naming, responsibility, control flow,
abstraction necessity, error recovery or test readability. Genuine reviewers
must cite code and explain how a future maintainer can modify and recover the
behavior. The quality report always keeps `human_review: not_assessed`;
separate reviewer receipts remain the corresponding trust mechanism.

## Exception Records

An exception file declares `schema_version: 1`, `rule_id`, `decision: approved`,
`approved_by`, `reason`, actual `scope` paths and an unexpired `expires_at`.
It is captured in the binding but actor strings are not authentication.
Proposed, missing, expired or malformed records fail validation. Machine
checks still execute and failures remain failures. Changing a human guideline
or exception is a reviewable policy change, not automatic learning.

## Repository Adoption

The repository's `config/quality-profile.json` is an explicit initial adoption
profile, not a claim that all legacy code is formatted or type-safe:

- `npm run lint` checks production, scripts, hooks and tests with ESLint.
  `config/lint-baseline.json` lists visible historical diagnostics and exact
  file hashes. A touched file cannot reuse its old debt allowance. New quality
  implementation/tests cannot be grandfathered. Only an explicit reviewed
  `--write-baseline` operation updates that data; CI never does so.
  Initial adoption records 104 diagnostics across existing files, including
  earlier roadmap work. This is visible debt at adoption, not an assertion
  that those files meet the new rules. Diagnostics include unused bindings,
  empty catch/block handling and complexity hotspots.
- `npm run format:check` checks every file in
  `config/quality-adoption.json`; it never rewrites files. Its scope is reported
  explicitly rather than pretending all historical code is adopted.
- `npm run typecheck` uses strict JSDoc `@ts-check` boundaries. The config's
  `checkJs: false` leaves imported legacy JS unchecked; checked public modules
  and the remaining adoption work are explicit. This is not a full TypeScript
  migration or an assertion that every source file is typed.
- `npm run check:dependencies` uses TypeScript's AST parser for static local
  imports/exports/requires, detects cycles and forbidden directions, and
  rejects new unreviewed dynamic expressions. Known core-to-skill coupling
  and reviewed dynamic dispatch are explicit debt in
  `config/architecture-policy.json`, not hidden all-edges exemptions.
  Imported local code outside scanned roots or Git discovery is rejected,
  including ignored imports; comments and strings are not dependency edges.
- `npm run check:guidance` checks canonical review generation, short entries,
  actual guide declarations and shared policy blocks without claiming semantic
  or real-agent verification. It shares the same existing-tool discipline.
- `npm run quality` runs those five repository checks. The executable profile
  additionally runs tests and dependency security auditing as separate checks.
  Authoritative formatter/type scopes are the current adoption and TypeScript
  file lists, not a fixed historical file count. Strict JSDoc also covers the
  guidance renderer/check boundary, not all imported legacy modules.

Development tooling requires a supported Node release compatible with the
pinned ESLint 10 toolchain (Node 22.13+ in the 22.x line, or Node 24+).
The production CLI's Node >=22 contract is unchanged. Confirm the actual
executable used for development checks; multiple installed runtimes and npm
child processes can select different Node versions. A successful command on
an unsupported version is not a supported-toolchain guarantee.
See the repository [daily development guide](daily-development.md) for local
commands and the [verification status](verification-status.md) for dated
observations. Neither guide initializes a consumer workflow or runs the full
profile implicitly.

TypeScript 6 is pinned because the repository AST tool uses its existing
programmatic API; Prettier is pinned to keep formatting reproducible.

Official references consulted 2026-10-27:

- https://eslint.org/version-support/
- https://eslint.org/docs/latest/use/getting-started
- https://prettier.io/docs/install
- https://www.typescriptlang.org/tsconfig/checkJs.html
- https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/
