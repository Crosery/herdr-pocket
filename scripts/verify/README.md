# Unified Verification Scripts (`scripts/verify/`)

Deterministic, cross-platform verification entry points shared by local developers, coding agents, and GitHub Actions CI.

All scripts use Node.js built-in ESM modules (`node >= 22.18`) with **zero external dependencies** and never interact with live agents or external networks.

## Scripts Overview

| Script | Root `pnpm` alias | Purpose |
| --- | --- | --- |
| `scripts/verify/lib.mjs` | — | Shared step runner, timing, summary table / `--json` output, test-count ratchet, bug-ledger helpers, strict exit propagation |
| `scripts/verify/fast.mjs` | `pnpm verify:fast` | L1 + L2 fast gate: root typecheck, workspace package tests, desktop TS + Rust tests, mobile typecheck + unit tests |
| `scripts/verify/pr.mjs` | `pnpm verify:pr` | Full PR gate: `fast.mjs`, `tests/contracts/*.test.ts`, `tests/guardrails/*.test.ts`, `tests/bugs/*-bugs.test.ts` (blocking), `test-guard.mjs`, `hygiene.mjs`, optional `--with-build` |
| `scripts/verify/test-guard.mjs` | `pnpm verify:guard` | Anti-tampering guardrail blocking unauthorized edits/deletions to protected test paths |
| `scripts/verify/hygiene.mjs` | `pnpm verify:hygiene` | Per-module source/test ratio table (including Rust inline `#[test]`), package test-script check, anti-fake/anti-flake audit, bug-ledger summary, sensitive-leak scan |
| `scripts/verify/nightly.mjs` | `pnpm verify:nightly` | Nightly deep verification: repeat-consistency flake check (`--repeat 3`), optional `--stress-new <N>` shuffled burn-in, `tests/simulation/*.test.ts`, `hygiene.mjs`, optional mutation-testing hook |

> Note: Flags can be passed directly (`pnpm verify:fast --filter hostd`), with a `--` separator (`pnpm verify:fast -- --filter hostd`), or by invoking `node scripts/verify/fast.mjs --filter hostd` directly. All entry scripts strip a single leading `--` forwarded by package managers.

---

## Script Reference

### `fast.mjs` — Fast L1 + L2 Gate

Runs the deterministic local/CI fast suites in order:

1. `root:typecheck` — `pnpm typecheck`
2. `pkg:protocol` — `pnpm --filter @herdr-pocket/protocol test`
3. `pkg:update` — `pnpm --filter @herdr-pocket/update test`
4. `pkg:relay` — `pnpm --filter @herdr-pocket/relay test`
5. `pkg:hostd` — `pnpm --filter @herdr-pocket/hostd test`
6. `desktop:typecheck` — `pnpm typecheck` in `apps/desktop`
7. `desktop:test` — `pnpm test` in `apps/desktop`
8. `rust:test` — `cargo test` in `apps/desktop/src-tauri`
9. `mobile:typecheck` — `pnpm typecheck` in `apps/mobile`
10. `mobile:test` — `node --test test/*.test.ts` in `apps/mobile`

Missing `node_modules` or a missing `cargo` binary fails with an actionable message unless explicitly bypassed with the matching `--skip-*` flag. All `node --test` steps enforce a minimum executed test count (`>= 1`) so empty files or premature `process.exit(0)` calls cannot pass silently.

Flags:
- `--filter <name>`: run only matching step IDs or names (repeatable or comma-separated, e.g. `--filter hostd,mobile:test`)
- `--skip-desktop`: skip `apps/desktop` typecheck and TS tests
- `--skip-rust`: skip `apps/desktop/src-tauri` `cargo test`
- `--skip-mobile`: skip `apps/mobile` typecheck and unit tests
- `--fail-fast`: stop after the first failing step
- `--list`: print available step IDs and exit `0`
- `--json`: emit machine-readable JSON summary to stdout
- `-h`, `--help`: print usage help

---

### `pr.mjs` — Pull Request Gate

Runs:
1. `scripts/verify/fast.mjs`
2. `tests/contracts/*.test.ts` (skipped cleanly if absent unless `--require-root-tests` is passed)
3. `tests/guardrails/*.test.ts` (skipped cleanly if absent unless `--require-root-tests` is passed)
4. `tests/bugs/*-bugs.test.ts` (blocking green bug regression suite — every file must pass with exit `0` and `>= 1` executed tests; `desktop-bugs.test.ts` runs with `--import ./apps/desktop/test/_loader.mjs` and `mobile-bugs.test.ts` with `--disable-warning=MODULE_TYPELESS_PACKAGE_JSON`; remains strictly read-only under `test-guard.mjs`)
5. `scripts/verify/test-guard.mjs`
6. `scripts/verify/hygiene.mjs`
7. Optional `--with-build`: `apps/desktop` `pnpm build` and `pnpm build:harmony`

Flags:
- `--base <ref>`: base git ref forwarded to `test-guard.mjs` (`<ref>...HEAD`)
- `--staged`: inspect staged changes in `test-guard.mjs`
- `--strict`: forwarded to `test-guard.mjs` (block added protected test files too)
- `--allow-test-edit`: forwarded to `test-guard.mjs` (audit-logged override)
- `--require-root-tests`: fail if `tests/contracts/*.test.ts`, `tests/guardrails/*.test.ts`, or `tests/bugs/*-bugs.test.ts` matches zero files
- `--with-build`: run `apps/desktop` `pnpm build` and `pnpm build:harmony`
- `--bugs`: backward-compatible alias/no-op (`tests/bugs/*-bugs.test.ts` now run by default in `pr.mjs`)
- `--bugs-only`: run only the blocking `tests/bugs/*-bugs.test.ts` regression suite and fail if any bug regresses
- `--skip-desktop`, `--skip-rust`, `--skip-mobile`, `--filter <name>`: forwarded to `fast.mjs`
- `--fail-fast`, `--json`, `-h` / `--help`

---

### `test-guard.mjs` — Anti-Tampering Test Guardrail

Protects existing test suites from unauthorized modifications or deletions by coding agents.

Protected path patterns:
- `tests/**`
- `packages/*/test/**`
- `apps/*/test/**`
- `apps/desktop/src-tauri/tests/**`

Default policy:
- **Adding** brand-new test files (`A`) is allowed (`--allow-added` defaults to `true`) to support TDD and coverage expansion.
- **Modifying, deleting, or renaming** existing protected test files (`M`, `D`, `R`, `T`) is **BLOCKED** (exit `1`) unless explicitly authorized.
- Explicit authorization via `ALLOW_TEST_EDIT=1` or `--allow-test-edit` allows the run to exit `0` and prints a prominent `[AUDIT NOTICE]` listing every affected test file.
- `--strict` (or `--no-allow-added`) blocks newly added protected test files as well.

Flags & Environment:
- `--base <ref>`: compare committed branch/PR diff `<ref>...HEAD` (requires base ref fetched, e.g. `fetch-depth: 0` in CI)
- `--staged`: inspect staged index changes (`git diff --cached`)
- *(default, neither `--base` nor `--staged`)*: inspect working tree changes against `HEAD` plus untracked files
- `--allow-added` / `--no-allow-added`: allow or block newly added protected test files (default: `true`)
- `--strict`: block all changes under protected paths, including additions
- `--allow-test-edit`: authorize protected test edits (audit-logged)
- `ALLOW_TEST_EDIT=1` (or `true`): environment equivalent of `--allow-test-edit`; `0`, `false`, or empty leaves protection enforced
- `--json`, `-h` / `--help`

---

### `hygiene.mjs` — Repository Verification Hygiene Audit

Produces a full hygiene report and enforces repository-wide test standards:

1. **Module Source vs Test Ratio Table**: counts source files/lines, test files/lines, line ratios, and Rust inline `#[test]` / `#[tokio::test]` cases in `apps/desktop/src-tauri/src` (plus root `tests/` and `tests/bugs/` when present).
2. **Package Test Script Check**: verifies every package under `packages/*` and `apps/*` that has a `test/` (or `tests/`) directory with test files defines a runnable `scripts.test` entry in `package.json` (and any referenced `--import ./path` loader exists).
3. **Bug Ledger Summary (read-only)**: reports the count of recorded reproduction files, test cases, and ledger markdown docs under `tests/bugs/` without failing the gate.
4. **Anti-Fake / Anti-Flake Static Audit**:
   - Blocks committed `.only(` (`test.only`, `it.only`, `describe.only`) and assertion-free test files across all suites.
   - Blocks unseeded `Math.random()` and `process.exit(0)` inside `tests/**` and `safety-*.test.*`.
   - Prints non-blocking advisories for legacy test files referencing `Math.random()`.
5. **Sensitive-Leak Scan**: scans git-tracked files for forbidden secret files (raw `.env`, `*.db.key`, `*.local.md`, private key containers), PEM private key headers, cloud/API tokens, hardcoded personal home directory paths, and hardcoded RFC1918 private IPs in non-test files, while respecting documented `AGENTS.md` public exceptions (`RELEASE_REPO`, example placeholders such as `pocket.example.com`, loopback addresses, and CIDR ranges).

Flags:
- `--json`: emit structured JSON report
- `-h`, `--help`

---

### `nightly.mjs` — Nightly Deep Verification

Deep verification entry point designed for scheduled runs and pre-merge flake burn-in:

1. **Repeat-Consistency Flake Check**: executes `fast.mjs` `--repeat <N>` consecutive times (default `3`) and reports whether results were consistently passing, consistently failing, or **FLAKY**.
2. **Optional Shuffled Burn-in (`--stress-new <N>`)**: discovers new/modified passing `*.test.ts` files (excluding `tests/bugs/`) and runs them `N` consecutive times in deterministic seeded-shuffled order (`--seed <N>`, `retry = 0`).
3. **Root Simulation Suite**: executes `tests/simulation/*.test.ts` if present (skipped cleanly if empty).
4. **Hygiene Audit**: runs `scripts/verify/hygiene.mjs`.
5. **Optional Mutation-Testing Hook**:
   - Without `--mutation-min`: skips cleanly (exit `0`) with a notice when neither Stryker, `VERIFY_MUTATION_CMD`, nor `VERIFY_MUTATION_REPORT` is configured.
   - With `--mutation-min <pct>` (e.g. `--mutation-min 80`): enforces that the mutation score meets or exceeds `<pct>%` (and fails if no mutation runner/report is available).

Flags & Environment:
- `--repeat <N>`: consecutive fast-gate runs (default: `3`)
- `--stress-new <N>`: burn-in new/modified `*.test.ts` files `N` times in shuffled order
- `--base <ref>`: git base ref for `--stress-new` (`<ref>...HEAD`)
- `--seed <N>`: deterministic integer seed for shuffled burn-in (default: `20260101`)
- `--mutation-min <pct>`: require mutation score `>= <pct>%` (0–100)
- `--skip-desktop`, `--skip-rust`, `--skip-mobile`, `--filter <name>`: forwarded to `fast.mjs`
- `--fail-fast`, `--json`, `-h` / `--help`
- `VERIFY_MUTATION_CMD`: custom command for mutation testing (for example Stryker or `cargo-mutants`)
- `VERIFY_MUTATION_REPORT`: path to an existing Stryker JSON report file

---

## Exit Codes

| Code | Meaning |
| --- | --- |
| `0` | All executed verification checks passed (or optional hooks skipped cleanly / test-guard override authorized with audit notice) |
| `1` | One or more verification checks, guardrails, hygiene checks, or thresholds failed |
| `2` | Invalid CLI usage, unknown option, mutually exclusive flags, or `--filter` matching zero steps |

---

## CI Mapping

| Workflow / Trigger | Verification Commands | Notes |
| --- | --- | --- |
| `.github/workflows/ci.yml` (`server` job) | `pnpm typecheck`, workspace package tests (`protocol`, `update`, `relay`, `hostd`), `node --test tests/contracts/*.test.ts`, `node --test tests/guardrails/*.test.ts`, `node --test tests/bugs/protocol-update-bugs.test.ts tests/bugs/relay-hostd-bugs.test.ts`, `node scripts/verify/hygiene.mjs` | Runs on every push to `main` and every pull request |
| `.github/workflows/ci.yml` (PR `test-guard` step) | `node scripts/verify/test-guard.mjs --base "origin/${{ github.base_ref }}"` | Requires base history (`fetch-depth: 0`); sets `ALLOW_TEST_EDIT=1` only when the PR carries label `allow-test-edit` |
| `.github/workflows/ci.yml` (`desktop` & `mobile` jobs) | `pnpm typecheck`, `pnpm test`, blocking `node --import ./apps/desktop/test/_loader.mjs --test tests/bugs/desktop-bugs.test.ts` (repo root) & `mobile-bugs.test.ts` (`--disable-warning=MODULE_TYPELESS_PACKAGE_JSON`) (+ desktop `pnpm build` & `pnpm build:harmony`) | Matches `fast.mjs` / `pr.mjs` desktop & mobile gates and `pr.mjs --with-build` |
| `.github/workflows/ci.yml` (`desktop-rust` job) | `cargo test` in `apps/desktop/src-tauri` | Dedicated Ubuntu job with Tauri Linux system libs matching `fast.mjs` `rust:test` |
| `.github/workflows/nightly.yml` (scheduled / manual) | `tests/contracts/*.test.ts`, `tests/guardrails/*.test.ts`, `node scripts/verify/pr.mjs --bugs-only --require-root-tests`, `node scripts/verify/nightly.mjs`, and desktop/Harmony builds | Daily deep repeat-consistency, blocking bug regression suite, simulation, hygiene, and optional mutation hook |
| `.github/workflows/auto-release.yml` (manual CD preflight) | Workspace `pnpm typecheck` + package tests (`protocol`, `relay`, `hostd`, `update`), `tests/contracts/*.test.ts`, `tests/guardrails/*.test.ts`, all 4 `tests/bugs/*-bugs.test.ts` suites, `node scripts/verify/hygiene.mjs`, `shellcheck`, and `apps/mobile` + `apps/desktop` typecheck/tests | Matches CI blocking checks before cutting a release tag |
