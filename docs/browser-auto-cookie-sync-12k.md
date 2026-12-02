# 12,000-Scenario Deterministic Auto Cookie Sync Simulation Suite

Executable suite: `tests/simulation/browser-auto-cookie-sync-12k.test.ts`

## Overview

This Layer 5 simulation suite executes **12,000 deterministic stateful desktop-lifecycle scenarios** (**140,000+ stateful steps** when Phase 2 is green) for **Default Automatic Full Chrome Cookie Sync** against `apps/desktop/src/lib/autoCookieSync.ts` with zero live network calls, zero real-agent interaction, zero wall-clock timers, and zero unseeded randomness.

- **PRNG**: Deterministic Mulberry32 seeded from `SIM_SEED` (default `20261202`), with per-harness salt and per-iteration seed mixing so every scenario and failure is independently reproducible.
- **Diagnostic format**: Every assertion prints `seed=<n> harness=<id> iter=<i> step=<k>: <detail> | input=... | expected=... | actual=...`.
- **Self-contained runner compatibility**: Registers `node:module` `registerHooks` (using `typescript` via `apps/desktop/package.json` when present, with native `stripTypeScriptTypes` fallback in fresh worktrees without `node_modules`) so the suite executes cleanly via plain `node --test` from the repository root with zero extra flags and is auto-discovered by `pnpm verify:nightly`.
- **Performance budget**: Full 12,000-scenario execution completes in `< 4 seconds` (measured ~1.03 s against a compliant controller using virtual clocks and deterministic microtask scheduling).

### Commands

```sh
# Run all 4 simulation harnesses from repository root (default seed 20261202)
node --test tests/simulation/browser-auto-cookie-sync-12k.test.ts

# Reproduce any specific seed
SIM_SEED=20261202 node --test tests/simulation/browser-auto-cookie-sync-12k.test.ts

# Verify repository hygiene & guardrails
pnpm verify:hygiene
node --test tests/guardrails/repo-hygiene.test.ts
```

---

## Pinned Phase 2 Contract (`apps/desktop/src/lib/autoCookieSync.ts`)

The suite pins and exercises the desktop auto-cookie-sync controller contract:

- `AUTO_COOKIE_SYNC_STORAGE_KEY = "hp-auto-cookie-sync-v1"`
- `makeAutoCookieTargetKey(target: "native" | "cef" | "cdp", spaceId?: string): string`
- `createAutoCookieSyncController({ backend, getConfig, storage, now, throttleMs, backoffScheduleMs })` returning:
  - `syncTarget({ target, spaceId?, isLocalHost?, trigger, interactive?, reloadPanels?, force? })`
  - `getState()` -> `{ records, permissionDenied, permissionDeniedSource?, permissionDeniedReason?, lastOutcome, inFlightTargets }`
  - `clearPermissionDenied()`
  - `subscribe(cb)` -> unsubscribe function

### Status & Trigger Domain
- **Targets**: `"native" | "cef" | "cdp"`
- **Triggers**: `"startup" | "first-panel" | "space-open" | "focus" | "manual"`
- **Statuses**: `"synced" | "unchanged" | "disabled" | "remote_skipped" | "no_source" | "needs_panel" | "permission_denied" | "source_locked" | "throttled" | "error"`
- **Default backoff schedule**: `[5 * 60_000, 15 * 60_000, 30 * 60_000]` (5m -> 15m -> 30m)
- **Default focus throttle**: `60_000` ms (60s)

---

## Harness Matrix (Baseline on `5247aa2`)

| Harness | Lifecycle Scope | Scenarios | Target Module | Baseline Status on `5247aa2` |
|---|---|---:|---|---|
| `SIM-AC-01` | Startup, WAL mutation, focus-throttle & restart persistence | 3,000 | `apps/desktop/src/lib/autoCookieSync.ts` | FAIL RED (module absent) |
| `SIM-AC-02` | Keychain cache, denial anti-spam latch, Win32 lock backoff & manual recovery | 3,000 | `apps/desktop/src/lib/autoCookieSync.ts` | FAIL RED (module absent) |
| `SIM-AC-03` | Concurrent single-flight, multi-engine & ephemeral space isolation | 3,000 | `apps/desktop/src/lib/autoCookieSync.ts` | FAIL RED (module absent) |
| `SIM-AC-04` | Privacy kill-switch, toggle flip, profile switching & error-scrubbing | 3,000 | `apps/desktop/src/lib/autoCookieSync.ts` | FAIL RED (module absent) |
| **Total** | **4 deterministic stateful harnesses** | **12,000** | **`apps/desktop/src/lib/autoCookieSync.ts`** | **4/4 FAIL RED (failing-first TDD)** |

---

## Harness Specifications & Verified Invariants

### 1. `SIM-AC-01` — Startup, WAL Mutation, Focus-Throttle & Restart Persistence (3,000 Scenarios)
- **Simulated Inputs**:
  - 50% macOS 14+ proactive startup (`"startup"` syncs directly with no open panel) vs 50% Windows/Linux/macOS <14 (`"startup"` returns `"needs_panel"`, followed by immediate `"first-panel"` recovery strictly inside `throttleMs`).
  - 10% pre-install `"no_source"` (`getSourceFingerprint` returns `null`, zero backend syncs).
  - 3-file Chrome SQLite disk model (`Cookies`, `Cookies-wal`, `Cookies-journal`) producing `<db_len>:<db_mtime>|<wal_len>:<wal_mtime>|<journal_len>:<journal_mtime>` fingerprints, with randomized WAL-only, journal-only, and main DB mutations.
  - Rapid window focus bursts (2-4 calls inside `throttleMs`), post-throttle unchanged checks, mutations during the throttle window, post-throttle WAL syncs, and simulated full app restarts rehydrating `localStorage` (`hp-auto-cookie-sync-v1`).
- **Verified Invariants**:
  - `0` backend `runAutoSync` calls when the 3-file fingerprint is unchanged (both on focus and across simulated app restarts).
  - `0` backend calls (`getSourceFingerprint` and `runAutoSync`) during active focus throttle windows, without starving the next check once `throttleMs` elapses.
  - `first-panel` recovery after `needs_panel` succeeds immediately without waiting for `throttleMs`.
  - `0` background tab reloads (`reloadPanels === false` on every background trigger).
  - `localStorage` persists ONLY metadata (`sourceId`, `sourceLabel?`, `fingerprint`, `syncedAt`, `imported`, `domains`) with zero cookie values, zero secret sentinels, and zero persisted session denial flags.

### 2. `SIM-AC-02` — Keychain Cache, Denial Anti-Spam Latch, Win32 Lock Backoff & Manual Recovery (3,000 Scenarios)
- **Simulated Inputs** (3 balanced modes x 1,000 scenarios each):
  - **Mode 0 (Keychain cache + mid-session denial)**: Initial Keychain allow (in-process key cache keeps `keychainReads === 1` across repeated WAL refreshes), followed by mid-session Keychain rejection (`-128`, `-25293`, `-25308`), a non-interactive multi-target trigger storm, manual `interactive: true` recovery, and resumed background sync.
  - **Mode 1 (Cold-start denial + anti-spam storm)**: Immediate startup Keychain denial across `-128` / `-25293` / `-25308`, 4-6 non-interactive triggers across `"native"`, `"cef"`, `"cdp"`, optional still-denied manual retry that stays latched, and recovery via either `trigger: "manual", interactive: true` or `clearPermissionDenied()`.
  - **Mode 2 (Win32 `source_locked` exponential backoff)**: Sharing violation (OS error 32) across 3 consecutive lock failures probing boundaries at `60s..5m`, `5m..15m`, and `15m..30m`, followed by background or manual bypass recovery and proof that subsequent locks reset the ladder back to `5m`.
- **Verified Invariants**:
  - Post-denial non-interactive backend calls are strictly `0` (`0` fingerprint reads, `0` sync calls — zero OS prompt spam).
  - `source_locked` strictly enforces exponential backoff (`5m -> 15m -> 30m`) with `0` backend syncs inside each backoff window and full reset to `5m` after successful recovery.
  - Explicit `trigger: "manual", interactive: true` (and `clearPermissionDenied()`) clears the denial latch and recovers cleanly.

### 3. `SIM-AC-03` — Concurrent Single-Flight, Multi-Engine & Ephemeral Space Isolation (3,000 Scenarios)
- **Simulated Inputs**:
  - Deterministic deferred-Promise queue with PRNG-shuffled microtask completion order (zero wall-clock timers).
  - Same-target concurrent bursts of 2-6 overlapping calls across `"native"`, persistent `"cef"`, ephemeral `"cef"` (`spaceId`), and local `"cdp"` (`spaceId`).
  - Simultaneous multi-engine + multi-ephemeral + remote host (`isLocalHost: false`) storm across 5 local targets (2 callers each) plus 3 remote calls (including `trigger: "manual", force: true`).
  - Post-storm ephemeral space creation against a freshly mutated WAL to verify persistent store non-interference.
- **Verified Invariants**:
  - Target keys are algebraically distinct across engines and `spaceId`s; empty `spaceId` normalizes to the persistent engine key.
  - `maxConcurrentPerTarget <= 1` for EVERY target key; overlapping callers coalesce into strictly 1 backend sync while distinct targets proceed concurrently without a global mutex.
  - `inFlightTargets` accurately reflects active keys while running and drains to empty upon settlement.
  - Remote hosts (`isLocalHost: false`) always return `"remote_skipped"` with strictly `0` fingerprint and `0` sync calls.
  - Ephemeral CEF and local CDP syncs always pass their exact `spaceId` and NEVER write into or mutate persistent `"cef"` or `"native"` stores or controller records.

### 4. `SIM-AC-04` — Privacy Kill-Switch, Toggle Flip, Profile Switching & Error-Scrubbing (3,000 Scenarios)
- **Simulated Inputs**:
  - Dynamic config flips across `cookieImport: "ask" | "off"`, `autoImportCookies: true | false`, and `autoImportSource: "auto" | "chrome" | "chrome:Profile 1" | "edge:Default"`.
  - Cross-profile switching where 50% of scenarios intentionally collide the new profile's fingerprint string with the old profile's fingerprint to verify `sourceId` invalidation.
  - Four fault-injection channels embedding unique secret cookie-value sentinels (`SECRET_COOKIE_VAL_*`) inside standard cookie/credential error formats (`Cookie:`, `Set-Cookie:`, `"value":"..."`, `value=...`, `encrypted_value=...`, `Bearer ...`, `cookie=...`, `token=...`, `secret=...`):
    1. `backend.runAutoSync` returning `{ status: "error", reason }`
    2. `backend.runAutoSync` throwing `Error`
    3. `backend.getSourceFingerprint` throwing `Error`
    4. `backend.runAutoSync` returning `{ status: "permission_denied", reason }`
- **Verified Invariants**:
  - `0` fingerprint reads and `0` backend syncs whenever `cookieImport === "off"` (all triggers, including manual) or `autoImportCookies === false` (all automatic triggers).
  - Switching `autoImportSource` to a different `sourceId` invalidates the stale source fingerprint (does not reuse prior `lastFingerprint`) and re-syncs cleanly even when fingerprint strings match.
  - Thrown backend errors never produce unhandled rejections or wedge `inFlightTargets`.
  - ZERO secret cookie-value sentinels leak into `syncTarget` outcomes, `getState()`, or `localStorage` (`hp-auto-cookie-sync-v1`).

---

## Recorded Red Failure Proof on `5247aa2`

Running `node --test tests/simulation/browser-auto-cookie-sync-12k.test.ts` on commit `5247aa2` (before Phase 2 adds `apps/desktop/src/lib/autoCookieSync.ts`) fails RED cleanly across all 4 harnesses (`4/4` `ERR_ASSERTION`, zero syntax or loader crashes):

- `SIM-AC-01`: `AssertionError [ERR_ASSERTION]: seed=20261202 harness=SIM-AC-01 iter=0 step=module-import: missing Phase 2 module apps/desktop/src/lib/autoCookieSync.ts`
- `SIM-AC-02`: `AssertionError [ERR_ASSERTION]: seed=20261202 harness=SIM-AC-02 iter=0 step=module-import: missing Phase 2 module apps/desktop/src/lib/autoCookieSync.ts`
- `SIM-AC-03`: `AssertionError [ERR_ASSERTION]: seed=20261202 harness=SIM-AC-03 iter=0 step=module-import: missing Phase 2 module apps/desktop/src/lib/autoCookieSync.ts`
- `SIM-AC-04`: `AssertionError [ERR_ASSERTION]: seed=20261202 harness=SIM-AC-04 iter=0 step=module-import: missing Phase 2 module apps/desktop/src/lib/autoCookieSync.ts`
