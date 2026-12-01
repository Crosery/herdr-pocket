# Testing and Verification Guide

This document defines Herdr Pocket's layered verification architecture, directory boundaries, anti-tampering and quality guardrails, bug-reproduction ledger convention, unified verification commands, and phased quality roadmap. It applies to both human contributors and AI coding agents.

All verification gates follow the safety and public-repository rules in [AGENTS.md](../AGENTS.md): tests must remain hermetic, never send text or keys to real agents, introduce zero non-AGPL dependencies, and contain no private domains, internal IPs, local machine paths, or secrets.

---

## 1. Five-Layer Verification Architecture

Verification is organized from fastest and narrowest (L1) to broadest and deepest (L5). Every defect should be caught at the lowest layer that can faithfully reproduce it.

| Layer | Scope | Location | Runtime Characteristics |
| --- | --- | --- | --- |
| **L1 — Compiler & Static Analysis** | TypeScript strict typechecking (`packages/*`, `apps/relay`, `apps/hostd`, `apps/desktop`, `apps/mobile`), Rust compilation (`apps/desktop/src-tauri`), shell/PowerShell linting in CI | Workspace `tsconfig.json`, `apps/desktop/src-tauri`, `.github/workflows/ci.yml` | Seconds; catches wire/type drift and illegal states before execution |
| **L2 — Package-Local Hermetic Tests** | Single-package unit, boundary, and in-memory behavior tests | `packages/*/test/*.test.ts`, `apps/*/test/*.test.ts`, inline Rust `#[test]` in `apps/desktop/src-tauri/src/` | Fast (seconds), pure memory, zero network, zero real agents |
| **L3 — Cross-Package Contracts** | Wire protocol, versioning, and update contracts across `protocol`, `update`, `relay`, and `hostd` | `tests/contracts/*.test.ts` | Pure static / in-memory assertions; eliminates cross-package mock drift |
| **L4 — End-to-End & Golden Master** | Multi-process relay/hostd/client flows (fake agents only) and canonical snapshot fixtures | `tests/e2e/`, `tests/golden/`, plus existing Windows CI harnesses under `.github/` | Slower; exercises full process boundaries and normalized serialized artifacts |
| **L5 — Simulation, Guardrails & Nightly** | Seeded property tests, deterministic fault simulation, public-repo/license guardrails, multi-run burn-in flake checks, optional mutation testing | `tests/simulation/*.test.ts`, `tests/guardrails/*.test.ts`, `scripts/verify/nightly.mjs` | Guardrails run on every PR; burn-in repeats and simulations run nightly |

### Layer Standards

- **L1 (Static & Compiler)**: Root `pnpm typecheck` covers the pnpm workspace (`@herdr-pocket/protocol`, `@herdr-pocket/update`, `@herdr-pocket/relay`, `@herdr-pocket/hostd`). Because `apps/desktop` and `apps/mobile` are excluded from the root pnpm workspace, their `tsc --noEmit` checks and `apps/desktop/src-tauri` Rust compilation are invoked explicitly by `scripts/verify/fast.mjs` and CI. CI also lints `scripts/*.sh` with `shellcheck` and `scripts/install-host.ps1` with `PSScriptAnalyzer`.
- **L2 (Package-Local Hermetic)**: Each TypeScript package runs `node --test` directly on Node `>=22.18` (Node 24 in CI) with zero extra test-framework dependencies (`apps/desktop` uses its lightweight `test/_loader.mjs` hook). Rust unit tests live inline under `apps/desktop/src-tauri/src/` and run via `cargo test`.
  - **4-Quadrant Coverage Matrix**: Cover (1) happy path, (2) zero/empty/null/extreme/adversarial inputs (`""`, `[]`, `0`, `-1`, `NaN`, `Infinity`, huge payloads, Unicode surrogates, zero-width/control chars), (3) off-by-one boundary triples (`N-1`, `N`, `N+1` around thresholds), and (4) explicit error paths.
  - **Entropy Control**: Strip all 4 nondeterminism sources — inject fake clocks, use seeded PRNGs (never unseeded `Math.random()`), perform zero external network I/O, and isolate filesystem/socket state with `mkdtemp()` + cleanup and ephemeral port `0`.
- **L3 (Cross-Package Contracts)**: Lives in `tests/contracts/`. Whenever [packages/protocol/src/index.ts](../packages/protocol/src/index.ts) changes, contract tests verify that `@herdr-pocket/update`, `@herdr-pocket/relay`, and `@herdr-pocket/hostd` remain wire-compatible without spawning live servers.
- **L4 (E2E & Golden Master)**:
  - `tests/e2e/`: Cross-platform fake-agent E2E flows. Wait on semantic state transitions rather than hardcoded `sleep` timers. Existing Windows runner E2E harnesses ([.github/windows-agents/e2e.ts](../.github/windows-agents/e2e.ts) and [.github/windows-install-test.ps1](../.github/windows-install-test.ps1)) remain in place to keep CI workflows stable.
  - `tests/golden/`: Canonical golden-master fixtures. Normalize or strip volatile fields (timestamps, random IDs, PIDs, CRLF differences) before structural diffing.
- **L5 (Simulation, Guardrails & Nightly)**:
  - `tests/guardrails/*.test.ts`: Static repository invariants — public-repo sanitization, AGPL-3.0 dependency license compatibility, banned test anti-patterns (such as committed `.only(`), and `tests/` layout conventions — with zero network calls.
  - **Property-Based Testing (PBT)**: Zero-dependency seeded PRNG loops checking oracle-free laws — **Roundtrip** (`decode(encode(x)) === x`), **Idempotence** (`f(f(x)) === f(x)`), **Conservation / Structural Invariants** (counts, bounds, acyclic structures, ownership isolation), and **Differential Oracle** checks.
  - **Deterministic Simulation Testing (DST)** (`tests/simulation/*.test.ts`): Single-threaded event loop + virtual clock + seeded fault injector (drop, reorder, duplicate, torn frames, relay restart) verified by **Safety** (no silent data loss, state corruption, or ownership leak) and **Liveness** (no reconnect livelock; convergence after recovery) invariants. Record failing seeds as regression cases.
  - **Nightly Deep Gate** (`scripts/verify/nightly.mjs`, scheduled via `.github/workflows/nightly.yml`): Runs multi-pass burn-in flake checks over fast suites, executes `tests/simulation/*.test.ts` when present, runs hygiene reporting, and exposes an optional mutation-testing threshold hook.

---

## 2. Ownership and Directory Boundary Matrix

Keep package tests, cross-package suites, known-bug repros, verification scripts, and release tooling strictly separated:

| Path | Role | Allowed Contents | Must Not Contain |
| --- | --- | --- | --- |
| `packages/*/test/`, `apps/*/test/`, `apps/desktop/src-tauri/src` (`#[test]`), `apps/desktop/src-tauri/tests/` | **L2 package-local tests** | Fast, isolated unit, boundary, and property tests for that single package or crate (including `safety-*.test.ts` expansion suites) | Multi-package integration tests, release scripts, live network calls, real-agent I/O |
| `tests/{contracts,e2e,golden,simulation,guardrails}` | **L3–L5 passing repository suites** | Cross-package contracts, multi-process fake-agent E2E flows, canonical golden fixtures, DST simulations, repo-wide guardrails; see `tests/README.md` | Single-package unit tests that belong in `packages/*/test/` or `apps/*/test/`; external npm test frameworks; unresolved failing bug repros |
| `tests/bugs/` | **Executable bug-reproduction ledger** | Paired `<domain>-bugs.test.ts` (minimal failing reproductions asserting expected behavior against unmodified `src/`) and `<domain>-bugs.md` (sanitized bug catalog) | Unverified/fabricated failures, production-code edits, or private/internal data |
| `scripts/verify/` | **Unified verification pipeline** | Zero-dependency Node ESM scripts (`lib.mjs`, `fast.mjs`, `pr.mjs`, `test-guard.mjs`, `hygiene.mjs`, `nightly.mjs`) and `scripts/verify/README.md` | Packaging, signing, release manifest, or host/relay installer logic |
| Top-level `scripts/*` | **Release, asset & install tooling** | `pack-release.sh`, `prepare-release.mjs`, `set-version.mjs`, `build-release-manifest.mjs`, `detect-release-channels.mjs`, `sync-carried-release-assets.mjs`, `install-*.{sh,ps1}`, `ios-sign-and-upload.sh`, `dmg-settings.py`, `gen-client-assets.py` | Test runners or CI verification orchestration (those belong in `scripts/verify/`) |
| `.github/windows-agents/`, `.github/windows-install-test.ps1` | **Windows CI harnesses** | Existing Windows runner install/service/update and fake-agent E2E harnesses used by [ci.yml](../.github/workflows/ci.yml) | Unrelated cross-platform unit or contract tests |
| `.github/workflows/ci.yml`, `.github/workflows/nightly.yml` | **CI & nightly automation** | Thin workflow triggers invoking the same `pnpm` / `scripts/verify/` entry points used locally | Duplicated ad-hoc verification logic that diverges from local commands |

### Quick Placement Rule

- Testing one package's internal logic -> put it in that package's `test/` directory (or Rust `#[test]` module).
- Testing wire/schema/version compatibility across two or more packages -> `tests/contracts/`.
- Testing full relay <-> hostd <-> client flows with fake agents -> `tests/e2e/`.
- Locking canonical serialized formats or deterministic fixtures -> `tests/golden/`.
- Testing seeded fault schedules or protocol safety/liveness invariants -> `tests/simulation/`.
- Enforcing repo-wide hygiene, licensing, or structure policies -> `tests/guardrails/`.
- Recording a verified existing bug reproduced against unmodified `src/` without fixing `src/` yet -> `tests/bugs/<domain>-bugs.{test.ts,md}`.

---

## 3. Anti-Tampering Guardrails, Bug Ledger & TDD Workflow

### Read-Only Test Protection Policy

Existing tests encode accepted behavioral contracts. Modifying or deleting existing test files solely to make a failing check pass is prohibited without explicit authorization.

`pnpm verify:guard` (`node scripts/verify/test-guard.mjs`) inspects the git diff and protects the following path patterns:

- `tests/**`
- `packages/*/test/**`
- `apps/*/test/**`
- `apps/desktop/src-tauri/tests/**`

Default guardrail behavior:

| Change to Protected Path | Default (`pnpm verify:guard`) | Strict (`--strict`) | Authorized Override |
| --- | --- | --- | --- |
| **Add** a brand-new test file | Allowed (supports TDD & coverage growth) | Blocked (exit 1) | `ALLOW_TEST_EDIT=1` or `--allow-test-edit` |
| **Modify** an existing test file | Blocked (exit 1) | Blocked (exit 1) | `ALLOW_TEST_EDIT=1` or `--allow-test-edit` (CI: PR label `allow-test-edit`) |
| **Delete** an existing test file | Blocked (exit 1) | Blocked (exit 1) | `ALLOW_TEST_EDIT=1` or `--allow-test-edit` (CI: PR label `allow-test-edit`) |

Authorization rules:

1. **Local verification**: pass `ALLOW_TEST_EDIT=1 pnpm verify:guard` or `node scripts/verify/test-guard.mjs --allow-test-edit`. The script prints an explicit audit notice rather than failing silently.
2. **Pull requests in CI**: `.github/workflows/ci.yml` runs `node scripts/verify/test-guard.mjs --base "origin/${{ github.base_ref }}"` on `pull_request` events. Only a maintainer applying the `allow-test-edit` PR label enables `ALLOW_TEST_EDIT=1` in CI.
3. **Rationale required**: whenever an intentional specification change requires updating an existing test, state the behavioral change clearly in the PR description.

### Three Core Anti-Pitfall Rules

1. **Anti-Reward-Hacking**: Never weaken assertions, add `.only`/`.skip` to silence failures, short-circuit test execution with `process.exit(0)`, or silently run `0` tests. Verification scripts enforce non-zero exit propagation and hygiene/guardrail checks.
2. **Anti-Oracle-Contamination & Mutation Mindset**: Derive expected outputs from protocol contracts, specifications, and safety invariants first — never copy buggy current behavior from `src/` into a passing assertion. Mentally mutate every branch/operator (`>` to `>=`, `+` to `-`, removing a guard) and verify the test would fail; avoid vacuous assertions (`!== null`, `>= 0` when an exact value or invariant is known).
3. **Zero-Flake & Burn-In Discipline**: Do not depend on wall-clock timing, hardcoded `sleep`/`setTimeout` waits, unseeded `Math.random()`, fixed TCP ports, shared `/tmp` filenames, or `retry > 0` on PR gates. Run new suites consecutively (at least twice locally; multi-pass burn-in in nightly) to prove zero flakiness.

### Bug-Recording Ledger (`tests/bugs/`)

When auditing unmodified production code (test-only bug discovery) and uncovering a confirmed defect:

1. **Do not modify `src/`** during a test-only discovery pass, and do not codify the buggy behavior as a passing test.
2. **Add an executable failing reproduction** to `tests/bugs/<domain>-bugs.test.ts` asserting the expected spec-compliant behavior. Run it to prove it fails strictly because of the real defect (not a setup or import error).
3. **Record the bug** in the paired sanitized ledger `tests/bugs/<domain>-bugs.md` with Bug ID, severity, `file:line`, test case name, expected vs actual behavior, and root cause (zero internal paths, tokens, or private identifiers).
4. **Isolation from `verify:pr`**: `pnpm verify:pr` runs passing gates (`fast`, `contracts`, `guardrails`, `test-guard`, `hygiene`) so known open bugs in `tests/bugs/` do not block unrelated PRs, while `tests/bugs/*-bugs.test.ts` remain runnable on demand to confirm every cataloged bug still reproduces.
5. **Graduation on fix**: When a recorded bug is fixed in a subsequent PR, move its reproduction test from `tests/bugs/` into the corresponding L2 package `test/` or L3 `tests/contracts/` passing suite and update the ledger entry (using authorized test-edit approval when removing the old ledger entry).

### TDD Bug-Fix Workflow

Follow this sequence when implementing a bug fix:

1. **Reproduce with a failing test first**: write a new minimal test file at the lowest layer that reproduces the defect (L2 package `test/` for local logic, L3 `tests/contracts/` for cross-package contracts), or start from an existing reproduction in `tests/bugs/`. Adding new test files is permitted by default by `pnpm verify:guard`.
2. **Implement the minimal fix**: update production code until the new reproduction test and all pre-existing tests pass. Never delete, skip, or loosen existing assertions to work around a failure.
3. **Check sibling patterns**: inspect parallel implementations for the same defect class before finishing:
   - Cross-process protocol changes: check `packages/protocol/src/index.ts`, `apps/relay`, `apps/hostd`, `apps/desktop`, and `apps/mobile` (including mock mode).
   - UI primitive or visual fixes: check both desktop (including HarmonyOS bundle) and mobile clients against [docs/design/ui-component-rules.md](design/ui-component-rules.md).
4. **Run unified verification**: execute `pnpm verify:fast` during iteration and `pnpm verify:pr` before opening or updating a pull request.

---

## 4. Unified Command Reference

All root verification commands delegate to zero-dependency Node ESM scripts under `scripts/verify/` so local runs, AI agents, and GitHub Actions execute identical steps.

| Command | Script | What It Runs | Typical Use |
| --- | --- | --- | --- |
| `pnpm verify:fast` | `scripts/verify/fast.mjs` | L1+L2 gate: root `pnpm typecheck`, workspace package tests (`protocol`, `update`, `relay`, `hostd`), `apps/desktop` typecheck + TS tests, `apps/desktop/src-tauri` `cargo test`, `apps/mobile` typecheck + tests | Run on every change during development |
| `pnpm verify:pr` | `scripts/verify/pr.mjs` | Full PR gate: `fast.mjs`, `tests/contracts/*.test.ts`, `tests/guardrails/*.test.ts`, `test-guard.mjs`, `hygiene.mjs`, plus optional desktop/Harmony builds (excludes unresolved `tests/bugs/` repros) | Run before opening or merging a PR |
| `pnpm verify:guard` | `scripts/verify/test-guard.mjs` | Diff audit blocking unauthorized edits/deletions of protected test paths | Run before commit and in PR CI |
| `pnpm verify:hygiene` | `scripts/verify/hygiene.mjs` | Per-module source/test file & line ratio table (including inline Rust `#[test]` counts), public-repo leak & anti-pattern scan, package test-script check, and bug-ledger summary | Run in PR gate and periodic repo audits |
| `pnpm verify:nightly` | `scripts/verify/nightly.mjs` | Deep verification: multi-run burn-in flake check over fast suites, `tests/simulation/*.test.ts` (when present), `hygiene.mjs`, and optional mutation-testing hook | Daily scheduled CI and pre-release hardening |

### Common Flags and Environment Variables

Pass script-specific flags directly after the `pnpm` script name (pnpm forwards trailing arguments to the script without requiring `--`), or invoke the script directly with `node`. See `scripts/verify/README.md` for complete option details.

```sh
# Fast gate (full L1+L2)
pnpm verify:fast

# Fast gate targeted subset or environment skips
pnpm verify:fast --filter relay
pnpm verify:fast --skip-rust --skip-mobile
pnpm verify:fast --skip-desktop --json

# Full PR gate (add --with-build to include desktop & HarmonyOS web bundles;
# --bugs / --bugs-only run tests/bugs/ observationally without turning the PR gate red)
pnpm verify:pr
pnpm verify:pr --with-build --require-root-tests
pnpm verify:pr --bugs
pnpm verify:pr --bugs-only

# Anti-tampering test guard
pnpm verify:guard
pnpm verify:guard --staged
pnpm verify:guard --base origin/main
pnpm verify:guard --strict
ALLOW_TEST_EDIT=1 pnpm verify:guard --base origin/main
pnpm verify:guard --allow-test-edit

# Hygiene & nightly checks (use --stress-new <N> for shuffled burn-in of changed tests)
pnpm verify:hygiene
pnpm verify:nightly
pnpm verify:nightly --repeat 3
pnpm verify:nightly --stress-new 3
pnpm verify:nightly --mutation-min 80
```

### Direct Package-Level Commands

When iterating inside a single excluded client app or inspecting a domain bug ledger:

```sh
# Desktop TypeScript tests & typecheck
cd apps/desktop && pnpm typecheck && pnpm test

# Desktop Rust unit tests
cd apps/desktop/src-tauri && cargo test

# Mobile TypeScript tests & typecheck
cd apps/mobile && pnpm typecheck && pnpm test

# Reproduce a specific domain bug ledger on demand (expected to fail until fixed)
node --test tests/bugs/protocol-update-bugs.test.ts
```

### CI Workflow Mapping

- **Push & Pull Request ([.github/workflows/ci.yml](../.github/workflows/ci.yml))**:
  - `server`: workspace `pnpm typecheck`, package tests (`@herdr-pocket/protocol`, `@herdr-pocket/update`, `@herdr-pocket/relay`, `@herdr-pocket/hostd`), root `tests/contracts/*.test.ts` and `tests/guardrails/*.test.ts`, `node scripts/verify/hygiene.mjs`, shell script `shellcheck`, release bundle check, and on `pull_request` `node scripts/verify/test-guard.mjs --base "origin/${{ github.base_ref }}"` (honoring the `allow-test-edit` PR label).
  - `desktop`: `pnpm typecheck`, `pnpm test`, `pnpm build`, and `pnpm build:harmony`.
  - `desktop-rust`: runs on `ubuntu-24.04` with Linux Tauri system dependencies and executes `cargo test` in `apps/desktop/src-tauri`.
  - `mobile`: `pnpm typecheck` and `pnpm test`.
  - `windows` & `windows-agents`: hostd/update tests, PowerShell lint, bundle install/service/update test, and fake-agent E2E flow.
  - `image`: Relay container build check.
- **Nightly (`.github/workflows/nightly.yml`)**: runs daily at `0 19 * * *` UTC (and on `workflow_dispatch`) on `ubuntu-24.04` (with Rust/Tauri system dependencies) and read-only permissions, executing `tests/contracts/*.test.ts`, `tests/guardrails/*.test.ts`, `node scripts/verify/nightly.mjs`, and `apps/desktop` `pnpm build` & `pnpm build:harmony`.

---

## 5. Safety & License Requirements for Tests

- **No real-agent interaction**: never send text, keystrokes, or commands to live user agents during automated tests. Use in-memory doubles or fake agents (see `.github/windows-agents/fake-agent.mjs` for an example).
- **Public-repository sanitization**: keep test code, bug ledgers, fixtures, snapshots, and comments free of private domains, internal hostnames, private IPs, local filesystem paths, and real credentials. Use placeholder domains such as `pocket.example.com` and loopback addresses (`127.0.0.1`, `localhost`) where needed. Public repository identifiers documented in [AGENTS.md](../AGENTS.md) (`RELEASE_REPO`, container image, Android package ID) are the only permitted real addresses.
- **AGPL-3.0 compatibility**: Herdr Pocket is licensed under `AGPL-3.0-only` ([LICENSE](../LICENSE)). Prefer Node built-in `node:test` / `node:assert` and Rust's built-in test harness. Any new dev or test dependency must use an AGPL-compatible license (MIT, BSD, ISC, Apache-2.0, MPL-2.0, LGPL/GPL-3.0) and be approved before adding.

---

## 6. Phased Coverage & Mutation-Testing Roadmap

Quality gates expand in three phases so fast inner-loop verification stays quick while deeper assurance matures incrementally:

### Phase 1 — Unified Foundation (Active)

- Standardize local, agent, and CI verification on `scripts/verify/` and root `pnpm verify:*` commands.
- Run all L1+L2 suites across workspace packages, desktop, mobile, and Rust, plus L3 cross-package contracts (`tests/contracts/`) and repository guardrails (`tests/guardrails/`).
- Enforce read-only test protection (`pnpm verify:guard` + PR label `allow-test-edit`), maintain executable bug ledgers in `tests/bugs/`, and track per-module test coverage ratios via `pnpm verify:hygiene`.
- Run nightly multi-pass burn-in flake detection (`pnpm verify:nightly`).

### Phase 2 — Coverage Baselines & L4 Expansion

- Capture per-package line and branch coverage reports using Node built-in coverage (`node --test --experimental-test-coverage`) and Rust coverage tooling in CI/nightly without slowing down `pnpm verify:fast`.
- Establish ratchet baselines for critical packages (`@herdr-pocket/protocol`, `@herdr-pocket/update`, `@herdr-pocket/relay`, `@herdr-pocket/hostd`) and under-tested client libraries (`apps/mobile`, `apps/desktop`) so regressions surface early.
- Populate `tests/golden/` with canonical fixtures (wire serialization, assistant prompt slots, transcript normalization) and expand cross-platform fake-agent E2E scenarios in `tests/e2e/`.

### Phase 3 — Simulation & Mutation Testing

- Expand seeded property and state-machine simulation suites in `tests/simulation/` targeting relay restarts, reconnect storms, stream frame reordering/backpressure, and pairing/token rotation.
- Integrate scheduled mutation testing (for example, Stryker for TypeScript packages and `cargo-mutants` for critical Rust modules) into `scripts/verify/nightly.mjs`, activating threshold enforcement (`--mutation-min 80`) on high-risk protocol, auth, and updater logic once runner baselines are established.
