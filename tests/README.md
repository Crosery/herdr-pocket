# Herdr Pocket Root Verification Suite (`tests/`)

`tests/` is the repository-level cross-package verification zone (Layers 3–5, repository guardrails, and the bug-reproduction ledger slot).

Package-local `test/` directories (`packages/*/test/`, `apps/*/test/`, and inline Rust `#[test]` modules in `apps/desktop/src-tauri/src/`) stay in place as fast Layer-2 hermetic unit suites so every workspace package remains independently testable.

## 5-Layer Verification Model

| Layer | Scope | Location | Runtime & Isolation Rules |
|---|---|---|---|
| **L1 — Strict Typecheck & Compiler** | TypeScript strict checks (`tsc`, `strict`, `noUncheckedIndexedAccess`), Rust compiler & `clippy`, discriminated unions and single-boundary parsing | Root `pnpm typecheck`, `apps/desktop`, `apps/mobile`, `apps/desktop/src-tauri` | Static only; zero runtime side effects. |
| **L2 — Package-Local Hermetic Suites** | Fast in-memory unit tests (70–80% of suite) testing pure functional cores across the 4-quadrant matrix (happy path, zero/empty/extreme/unicode, off-by-one `N-1/N/N+1`, explicit error paths) | `packages/protocol/test/`, `packages/update/test/`, `apps/relay/test/`, `apps/hostd/test/`, `apps/desktop/test/`, `apps/mobile/test/`, Rust `#[test]` | Pure in-memory or loopback fakes; zero live external services, fixed ports, or real agents. |
| **L3 — Cross-Package Contracts** | Wire framing, `PROTOCOL_VERSION`, RPC/stream parity, pairing links, `terminal.put` limits, and release manifest/checksum/mirror contracts across `protocol`, `update`, `relay`, and `hostd` | `tests/contracts/*.test.ts` | Pure static + in-memory execution via `node --test`; eliminates cross-package mock drift with zero external network calls or live daemons. |
| **L4 — End-to-End & Golden Masters** | Multi-process/packaging journeys and Canonical Semantic Snapshot regressions | `tests/e2e/`, `tests/golden/`, plus existing `.github/windows-agents/e2e.ts` & `.github/windows-install-test.ps1` | Loopback-only fake agents, semantic waits (no blind `sleep`), and normalized snapshots with volatile fields stripped. |
| **L5 — Fault Simulation & Repo Guardrails** | Seeded PBT/DST fault-injection simulations and repository-wide hygiene, sanitization, AGPL-3.0, and test-structure guardrails | `tests/simulation/*.test.ts`, `tests/guardrails/*.test.ts` | Seeded deterministic PRNG (never unseeded `Math.random()`), virtual clocks, offline metadata checks, zero network calls. |

## Directory Layout

```text
tests/
├── README.md                 # This specification
├── package.json              # Private ESM marker ("type": "module", zero deps) for clean node --test runs
├── contracts/                # L3: cross-package protocol, wire, and update contracts (*.test.ts)
├── e2e/                      # L4: multi-process and packaging E2E conventions & suites
├── golden/                   # L4: Canonical Semantic Snapshot conventions & suites
├── simulation/               # L5: seeded PBT/DST fault-injection simulation suites (*.test.ts)
├── guardrails/               # L5: repo hygiene, sanitization, AGPL-3.0, and structure checks (*.test.ts)
└── bugs/                     # Optional slot: confirmed bug repros (<domain>-bugs.test.ts + <domain>-bugs.md)
```

### Bug-Recording Slot (`tests/bugs/`)

Confirmed existing bugs reproduced against unmodified `src/` are recorded under `tests/bugs/` as paired files:

- `tests/bugs/<domain>-bugs.test.ts` — minimal, deterministic failing test asserting the expected correct behavior from spec/contract.
- `tests/bugs/<domain>-bugs.md` — concise, public-repo-sanitized ledger describing the reproduction, affected code location, and expected vs. actual behavior.

Every `<domain>-bugs.test.ts` MUST have a matching `<domain>-bugs.md` companion (and vice versa), enforced by `tests/guardrails/repo-hygiene.test.ts`. `tests/bugs/` stays outside the passing PR gate (`tests/contracts` and `tests/guardrails`) so recorded reproductions can be executed on demand to prove bugs still reproduce without breaking unrelated PR checks. Once a bug is fixed in `src/`, its regression test graduates into the relevant L2 or L3 passing suite and is removed from `tests/bugs/`.

## Read-Only Test Protection Policy & Anti-Pitfall Defenses

Existing test suites are treated as an immutable safety net guarded by three core defenses:

1. **Read-Only Test Protection (Anti-Reward-Hacking)**:
   - **Protected paths**: `tests/**`, `packages/*/test/**`, `apps/*/test/**`, `apps/desktop/src-tauri/tests/**`.
   - **Default rule**: adding brand-new test files is allowed (encouraging TDD and coverage expansion); **modifying or deleting** existing protected test files is blocked by `scripts/verify/test-guard.mjs` (`pnpm verify:guard`).
   - **Explicit override**: when a legitimate specification change requires editing an existing test, authorize it explicitly:
     - Locally: `ALLOW_TEST_EDIT=1 pnpm verify:guard` or `node scripts/verify/test-guard.mjs --allow-test-edit` (with `--base <ref>` to compare against a branch/commit).
     - In Pull Requests: apply the `allow-test-edit` PR label after human review.
   - Committed `.only(` filters, `process.exit(0)` early exits, and assertion-free test files are blocked by guardrails.
2. **Anti-Oracle-Contamination & Mental-Mutation Mindset**:
   - Derive expected outputs from wire contracts, specs, and safety invariants first — never copy buggy `src/` output into a passing assertion.
   - Apply a mental mutation check to every assertion: if a boundary operator flips (`>` to `>=`), an arithmetic sign inverts, or a validation guard is removed, the test must fail. Avoid theatre checks such as `assert.ok(result !== undefined)` alone.
3. **Zero-Flake & Quarantine Law**:
   - Ban unseeded `Math.random()`, hardcoded `setTimeout` sync sleeps, fixed ports, shared `/tmp` paths, and `retry > 0` masking on main gates.
   - New suites must pass consecutively with zero flakiness (and survive repeated/shuffled nightly burn-in). Any flaky test is fixed or quarantined immediately rather than retried silently.
   - **Safety invariant**: never send keys or text to real agents during automated tests.

## How to Run Suites

All root suites run directly on Node `>= 22.18` / `24` with zero additional npm dependencies.

### Direct Root Commands

```sh
# L3 cross-package contracts
node --test tests/contracts/*.test.ts

# L5 repository hygiene, AGPL-3.0, and structure guardrails
node --test tests/guardrails/*.test.ts

# L5 fault simulation suites (when *.test.ts files are present)
node --test tests/simulation/*.test.ts

# Optional: run recorded bug reproductions on demand
node --test tests/bugs/*-bugs.test.ts
```

### Unified Verification Pipeline (`scripts/verify/`)

```sh
pnpm verify:fast      # node scripts/verify/fast.mjs       — L1 + L2 fast gate
pnpm verify:pr        # node scripts/verify/pr.mjs         — fast + contracts + guardrails + test-guard + hygiene
pnpm verify:guard     # node scripts/verify/test-guard.mjs — read-only test protection check
pnpm verify:hygiene   # node scripts/verify/hygiene.mjs    — source/test ratios & hygiene summary
pnpm verify:nightly   # node scripts/verify/nightly.mjs    — repeat flake check, simulation, hygiene, mutation hook
```

## Conventions & Public-Repo Sanitization

- Executable test files MUST use `*.test.ts`; shared non-test helpers MUST be prefixed with `_` (e.g., `_helpers.ts`).
- `herdr-pocket` is a public AGPL-3.0 repository. Never place private domains, internal IPs, real personal/team names, local machine paths, or real tokens in test code, fixtures, comments, or commit messages. Use documented placeholders such as `pocket.example.com` and loopback addresses (`127.0.0.1` / `localhost`).
