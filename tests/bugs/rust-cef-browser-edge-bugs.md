# Recorded Bugs: Tauri Rust, Standalone CEF 158 Engine & Cookie Edge Cases

Executable failing-first TDD regression suite: [`tests/bugs/rust-cef-browser-edge-bugs.test.ts`](./rust-cef-browser-edge-bugs.test.ts)

All 13 test cases across 8 bug groups (`Dogfood #1 / B-RUST-03a`, `B-RUST-03b`, `B-RUST-01`, `B-RUST-02`, `B-RUST-04`, `B-RUST-05a/b`, `B-CEF-01a/b`, `B-CEF-02`) assert the **true target contract** and fail strictly on `ERR_ASSERTION` against unmodified HEAD (`b57c25b`) while keeping `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` compiling cleanly (`apps/desktop/src-tauri/src/lib.rs` keeps `browser`, `cef_host`, and `cookies` private, so Rust unit tests belong inline under each module's `#[cfg(test)]` block when fixes land).

## Reproduction Command

Run directly from repository root (zero external loader flags required):

```sh
node --test tests/bugs/rust-cef-browser-edge-bugs.test.ts
```

## Summary

| Bug ID | Severity | Location (`file:line`) | Test Cases | Status |
| --- | --- | --- | --- | --- |
| `Dogfood #1 / B-RUST-03a` | Critical | `apps/desktop/src-tauri/src/cef_host.rs:38,42,47`; `plugins/pocket/ai-browser/protocol.ts:8`; `plugins/pocket/ai-browser/cef/Cargo.toml:6`; `plugins/pocket/ai-browser/cef/scripts/package-cef.sh:27` | `B-RUST-03a.1`, `B-RUST-03a.2` | Verified Failing |
| `B-RUST-03b` | Critical | `apps/desktop/src-tauri/src/cef_host.rs:133-134,474-479,2631-2659,2662-2757` | `B-RUST-03b.1`, `B-RUST-03b.2`, `B-RUST-03b.3` | Verified Failing |
| `B-RUST-01` | Critical (P0) | `apps/desktop/src-tauri/src/cef_host.rs:2804-2883,2966-2983` | `B-RUST-01` | Verified Failing |
| `B-RUST-02` | Critical (P0) | `apps/desktop/src-tauri/src/cef_host.rs:516-608` | `B-RUST-02` | Verified Failing |
| `B-RUST-04` | High (P1) | `apps/desktop/src-tauri/src/browser.rs:1938-1974` | `B-RUST-04` | Verified Failing |
| `B-RUST-05` | Medium (P2) | `apps/desktop/src-tauri/src/browser.rs:466-502`; `apps/desktop/src-tauri/src/cookies/mod.rs:1171-1216` | `B-RUST-05a`, `B-RUST-05b` | Verified Failing |
| `B-CEF-01` | Critical (P0) | `plugins/pocket/ai-browser/cef/engine/src/ipc.rs:165-255` | `B-CEF-01a`, `B-CEF-01b` | Verified Failing |
| `B-CEF-02` | Critical (P0) | `plugins/pocket/ai-browser/cef/engine/src/engine.rs:46-53` | `B-CEF-02` | Verified Failing |

---

## Pinned Target Contracts & Detailed Records

### 1. Dogfood Bug #1 / `B-RUST-03a` (Critical): CEF `0.1.1` Version Sync & Archive Headroom
- **Locations**:
  - `apps/desktop/src-tauri/src/cef_host.rs:38,42,47`
  - `plugins/pocket/ai-browser/protocol.ts:8`
  - `plugins/pocket/ai-browser/cef/Cargo.toml:6` (also refresh `plugins/pocket/ai-browser/cef/Cargo.lock` `herdr-pocket-cef` version on bump)
  - `plugins/pocket/ai-browser/cef/scripts/package-cef.sh:27`
- **Tests**: `B-RUST-03a.1`, `B-RUST-03a.2`
- **Expected**:
  - All 4 version sources match identically and are `>= "0.1.1"` because `plugins/pocket/ai-browser/cef/engine/src/ipc.rs` exposes post-`0.1.0` `/v1/tabs/{id}/eval` and `/v1/tabs/{id}/zoom` endpoints.
  - `UNMARKED_ENGINE_VERSION` in `apps/desktop/src-tauri/src/cef_host.rs:42` MUST remain `"0.1.0"` so existing pre-marker `cef-v0.1.0` installs still report `needs_update = true`.
  - `MAX_ARCHIVE_BYTES` in `apps/desktop/src-tauri/src/cef_host.rs:47` is bumped to `>= 512 * 1024 * 1024` (512 MiB) so Linux CEF bundles (~365 MiB on `0.1.0`) have safe headroom.
- **Actual (`b57c25b`)**: All 4 files declare `"0.1.0"` and `MAX_ARCHIVE_BYTES = 380 * 1024 * 1024` (only ~15 MiB headroom).

### 2. `B-RUST-03b` (Critical): Live `health.version` Check, Inherited `bridge.pid` Stop & Atomic Backup/Swap Upgrade
- **Locations**: `apps/desktop/src-tauri/src/cef_host.rs:133-134,474-479,2631-2659,2662-2757`
- **Tests**: `B-RUST-03b.1`, `B-RUST-03b.2`, `B-RUST-03b.3`
- **Expected**:
  1. **`current_status_inner()`**: Compute `needs_update` as `true` whenever EITHER disk `downloaded_version` OR live running `health.version` is older than `CEF_ENGINE_VERSION` via `version_older`. Include an inline `#[test]` in `cef_host.rs` verifying stale live `health.version` forces `needs_update = true` even when disk `.engine-version` is current.
  2. **`cef_engine_stop()`**: Read `bridge.pid` (removing unused/dead-code suppression on `CefBridgeFile.pid`) in addition to `SPAWNED_PID`, poll/wait in a loop for process exit instead of sleeping a fixed `400ms`, and remove stale `cef-bridge.json` via `bridge_file_path()` + `fs::remove_file(...)`. Include an inline `#[test]` in `cef_host.rs` covering stop PID targeting (`bridge.pid` fallback) and stale `cef-bridge.json` cleanup.
  3. **`cef_engine_install()`**:
     - Resolve the explicit `version` parameter (`ver`) BEFORE the `if force != Some(true)` early-return check and compare installed/running version against `&ver` (not only hardcoded zero-arg `installed_engine_outdated()`).
     - Replace destructive `fs::remove_dir_all(&root)` + `fs::rename(&stage_dir, &root)` with an atomic backup/swap: rename existing `&root` to a sibling backup directory, rename `&stage_dir` to `&root`, roll back (`fs::rename(&backup, &root)`) on failure, and delete `&backup` only after the swap succeeds.
     - Include an inline `#[test]` in `cef_host.rs` verifying atomic swap and rollback on failure.
- **Actual (`b57c25b`)**: `current_status_inner()` ignores live `health.version`; `cef_engine_stop()` ignores `bridge.pid`, sleeps 400ms blindly, and leaves stale `cef-bridge.json` on disk; `cef_engine_install()` wipes `&root` before `fs::rename(&stage_dir, &root)` with no rollback and short-circuits on zero-arg `installed_engine_outdated()` before resolving `version`.

### 3. `B-RUST-01` (Critical / P0): Path Traversal / Unvalidated `tab_id` on 9 of 11 CEF Tauri Commands
- **Locations**: `apps/desktop/src-tauri/src/cef_host.rs:2804-2883,2966-2983`
- **Test**: `B-RUST-01`
- **Expected**: All 11 CEF Tauri tab commands (`cef_tab_navigate`, `cef_tab_resize`, `cef_tab_input`, `cef_tab_popout`, `cef_tab_close`, `cef_tab_ui`, `cef_tab_ui_resolve`, `cef_tab_devtools`, `cef_tab_frame_png`, `cef_tab_eval`, `cef_tab_set_zoom`) call `validate_cef_tab_id(&tab_id)?` BEFORE interpolating into `/v1/tabs/{id}/...` and interpolate only the validated identifier. *(Defense-in-depth recommendation: also validate `tab_id` in `cef_surface_*` / `mac_surface` helpers that construct `/v1/tabs/` URLs.)*
- **Actual (`b57c25b`)**: Only `cef_tab_eval` and `cef_tab_set_zoom` call `validate_cef_tab_id`; the other 9 commands interpolate raw `tab_id` directly into `/v1/tabs/{tab_id}/...`.

### 4. `B-RUST-02` (Critical / P0): Infinite CEF Crash-Loop Spawn Storm
- **Location**: `apps/desktop/src-tauri/src/cef_host.rs:516-608`
- **Test**: `B-RUST-02`
- **Expected**: `ensure_running_bridge()` maintains crash-loop / backoff state, checks cooldown BEFORE `cmd.spawn()` (returning an immediate error while cooling down), detects early child exit (`try_wait`) / startup failure, escalates a capped exponential backoff across consecutive failures, resets failure state on healthy bridge connection (and fresh install), and ships an inline `#[test]` in `cef_host.rs` verifying escalation, active cooldown gating, and reset.
- **Actual (`b57c25b`)**: `ensure_running_bridge()` has zero failure tracking, zero cooldown/backoff gate, and polls for 15s on every 1.2s tab-list tick when CEF crashes immediately.

### 5. `B-RUST-04` (High / P1): `browser.rs` `wrap_eval_js()` Semicolon-in-String Misclassification
- **Location**: `apps/desktop/src-tauri/src/browser.rs:1938-1974`
- **Test**: `B-RUST-04`
- **Expected**: `wrap_eval_js()` replaces naive `trimmed.contains(';')` with a quote- and escape-aware scanner (tracking `'`, `"`, `` ` ``, and `\\`) so expressions like `location.href.split(';')[0]`, `'a;b'`, `"x;y"`, and `` `a;b` `` wrap as expressions (`var __r=(...)`) while multi-statement scripts (`const a = 1; return a;`, `return 1;`) still wrap as statement blocks. Includes an inline `#[test]` in `browser.rs` covering semicolon-in-string expressions.
- **Actual (`b57c25b`)**: `trimmed.contains(';')` wraps any expression containing `;` inside a string literal into `(function(){\n...\n})()` with no `return`, silently returning `null`.

### 6. `B-RUST-05` (Medium / P2): `browser.rs` URL Normalization & `cookies/mod.rs` JSON Import Edge Cases
- **Locations**:
  - `apps/desktop/src-tauri/src/browser.rs:466-502`
  - `apps/desktop/src-tauri/src/cookies/mod.rs:1171-1216`
- **Tests**: `B-RUST-05a`, `B-RUST-05b`
- **Expected**:
  - `browser.rs` `normalize_input()`: Accept only `about:blank` as an `about:` URL (routing invalid `about:*` such as `about:srcdoc` safely to search instead of hitting `REFUSED` in `allowed()`); recognize `[::1]` IPv6 localhost as a host and default its scheme to `http`. Include inline `#[test]` coverage in `browser.rs` for both `[::1]` and `about:srcdoc`.
  - `cookies/mod.rs` `parse_json_cookie_file()`: Normalize millisecond Unix timestamps (`> 1e11`) to seconds (`/ 1000.0`) before expiry comparison and storage; prepend `/` to relative cookie paths that lack a leading `/`. Include inline `#[test]` coverage in `cookies/mod.rs` for both millisecond expiry and relative paths.
- **Actual (`b57c25b`)**: `normalize_input()` passes `about:srcdoc` straight through to `allowed()` (`REFUSED`) and sends `[::1]:8080` to web search; `parse_json_cookie_file()` stores raw millisecond timestamps unmodified and preserves relative cookie paths without a leading `/`.

### 7. `B-CEF-01` (Critical / P0): CEF HTTP IPC `Content-Length` Overflow & Unbounded Thread Spawn DoS
- **Location**: `plugins/pocket/ai-browser/cef/engine/src/ipc.rs:165-255`
- **Tests**: `B-CEF-01a`, `B-CEF-01b`
- **Expected**:
  - `handle_connection()`: Zero unchecked `he + content_len` arithmetic; use `checked_add` plus an explicit max body/request size cap (`MAX_REQ_BYTES` / `MAX_BODY_BYTES`), returning HTTP `413 Payload Too Large` (or `400 Bad Request` on invalid `Content-Length`).
  - `start_server()`: Enforce a bounded concurrency cap (`MAX_CONCURRENT_CONNECTIONS` / `MAX_IPC_WORKERS`) via atomic permit guard with HTTP `503 Service Unavailable` rejection on saturation or a bounded worker thread pool — no unbounded `std::thread::spawn` per accepted socket.
  - Include inline `#[cfg(test)]` unit tests in `ipc.rs` covering `Content-Length` overflow/cap rejection and connection cap enforcement.
- **Actual (`b57c25b`)**: `ipc.rs:205,254` computes unchecked `he + content_len` (panic in debug / wrap in release on huge `Content-Length`), `ipc.rs:170` spawns unbounded OS threads per connection, and `ipc.rs` has zero `#[cfg(test)]` tests.

### 8. `B-CEF-02` (Critical / P0): CEF `NaN` / Non-Finite `dpr` Poisoning in `clamp_viewport()`
- **Location**: `plugins/pocket/ai-browser/cef/engine/src/engine.rs:46-53` *(defense-in-depth sibling: line `2376`)*
- **Test**: `B-CEF-02`
- **Expected**: `clamp_viewport()` guards finiteness before clamping (`let dpr = if dpr.is_finite() { dpr.clamp(1.0, 3.0) } else { 1.0 };`) so `f32::NAN`, `f32::INFINITY`, and `f32::NEG_INFINITY` normalize safely to `1.0` without collapsing `max_logical_w/h` to `0` (`160x120`) or poisoning `TabSummary` JSON. Includes an inline `#[test]` in `engine.rs` exercising `clamp_viewport(..., f32::NAN)`.
- **Actual (`b57c25b`)**: `f32::NAN.clamp(1.0, 3.0)` returns `NaN` in Rust, collapsing the tab viewport to `160x120` and storing `dpr = NaN` in `TabRecord`.
