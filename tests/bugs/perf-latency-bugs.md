# Confirmed Performance & Latency Regression Catalog (`PERF-01` .. `PERF-05`)

All performance defects below were isolated through code-level profiling and verified with deterministic, hermetic failing-first quantitative benchmarks in [perf-latency-bugs.test.ts](perf-latency-bugs.test.ts) against unmodified production source code.

## Running Benchmarks & Gates

From the repository root:

```sh
# Capture structured baseline metrics table (exits 0 even when budgets fail)
node scripts/verify/perf.mjs --report-only

# Machine-readable JSON report
node scripts/verify/perf.mjs --report-only --json

# Strict performance budget gate (exits 1 if any budget fails)
node scripts/verify/perf.mjs

# Execute directly via Node's built-in test runner (compatible with pr.mjs --bugs-only)
node --test tests/bugs/perf-latency-bugs.test.ts
```

## Summary (Unmodified Baseline vs Target Budgets)

| Perf ID | Severity | Root Cause Location (`file:line`) | Key Metric | Baseline (Unmodified) | Target Budget | Current Status |
| --- | --- | --- | --- | ---: | --- | --- |
| `PERF-01A` | Critical | `apps/desktop/src/lib/direct.ts:115,160,167,467,830-888,1319-1325`; `apps/desktop/src/lib/relay.ts:1307-1323,1345-1401` | `terminal.input p95` / `max` under 15% WebRTC UDP loss + bulk traffic vs 30ms Relay | `2525.88ms` / `2525.88ms` (p50 `32.65ms`) | `p95 <= 200ms`, `max <= 450ms` (`p50 <= 120ms`) | **FAIL** (`p95`, `max`) |
| `PERF-01B` | Critical | `apps/hostd/src/webrtc.ts:218-341` (`patchWeriftSctpInternals` vs `werift@0.22.2` SCTP) | SCTP initial RTO; 5%-loss RPC `p95` / `max` | `3000ms`; `1022.46ms` / `1022.46ms` | `RTO <= 500ms`, `p95 <= 400ms`, `max <= 800ms` | **FAIL** (all 3) |
| `PERF-02` | High | `apps/desktop/src/components/TerminalSurface.tsx:685-713` | 20-keystroke burst (`1 char/10ms`, `40ms` RTT) total flush / RPC count | `929.21ms` / `20 rpcs` | `<= 280ms` / `<= 8 rpcs` (exact order preserved) | **FAIL** (both) |
| `PERF-03` | High | `apps/hostd/src/portal/index.ts:503`; `apps/hostd/src/hc.ts:994,1006-1010,1050-1088`; `apps/hostd/src/uniflo.ts:385,413,444-536`; `apps/hostd/src/hcscreen.ts:455` | `terminal.input p99`; `HcAdapter.docGet p95`; `event-loop p99` / `max` | `13.38ms`; `32.70ms`; `23.33ms` / `23.33ms` | `input p99 <= 10ms`, `docGet p95 <= 15ms`, `elP99 <= 25ms`, `elMax <= 80ms` | **FAIL** (`input p99`, `docGet p95`; `elP99` borders `23-30ms` on fast NVMe) |
| `PERF-04` | Medium | `apps/relay/src/store.ts:70-71,157-160`; `apps/hostd/src/host.ts:1335` | On-disk `Store.putEvents(200)` `p50` / `p95`; relay fwd `p95` / `p99` | `10.87ms` / `38.49ms` (`synchronous=2`); fwd `0.94ms` / `11.30ms` | `putEvents p50 <= 5ms`, `p95 <= 15ms`; `fwd p95 <= 5ms`, `p99 <= 15ms` | **FAIL** (`putEvents p50`, `p95`; loopback `fwd` meets budget) |
| `PERF-05` | High | `apps/desktop/src/lib/portalClient.ts:969,992-1018`; `apps/desktop/src/shell/herdrDocSync.ts:353-362,457-473` | Post-recovery `portal.list` polls (25s); extra `herdr.doc.get` calls (10 unchanged-host updates) | `5 rpcs`; `10 rpcs` | `<= 1 rpcs`; `<= 1 rpcs` | **FAIL** (both) |

> **Honest sub-metric notes**: On fast local Apple Silicon loopback, `PERF-01A` `terminal.input p50` (`32.65ms`), `PERF-03` `event-loop max` (`23.33ms`, and `elP99` oscillates `23-30ms` around the `25ms` threshold), and `PERF-04` pure loopback `relay fwd p95/p99` (`0.94ms` / `11.30ms`) currently meet their sub-budgets while the primary defect metrics in every scenario (`6/6` tests) fail red reliably. None of those passing sub-metrics were weakened or artificially forced to fail; they remain active guardrails against future regressions.

---

## Detailed Defect Specifications & Optimization Directions

### `PERF-01A` — Lossy WebRTC P2P HoL Stall & Missing Proactive Quality-Gate Failover
- **Severity**: Critical
- **Locations**:
  - `apps/desktop/src/lib/direct.ts:115` (`HEALTH_PROBE_RPC_METHODS` omits `files.read`, `herdr.doc.get`, `portal.list`, `session.children`, `browser.status`)
  - `apps/desktop/src/lib/direct.ts:160,167` (`PING_MS = 20_000`, `WEBRTC_SLOW_RPC_MS = 1_500`)
  - `apps/desktop/src/lib/direct.ts:467` (single ordered `hp-rpc` DataChannel multiplexes interactive keystrokes and bulk RPCs/streams)
  - `apps/desktop/src/lib/direct.ts:830-888,1319-1325` (`pc.getStats()` only logged at open/eviction; continuous UDP loss never feeds `isDegradedForInteractive()`)
  - `apps/desktop/src/lib/relay.ts:1307-1323,1345-1401` (blind P2P re-dial/rehome loop; fallback `relayCall` timing misattributed under initial `t0`)
- **Benchmark**: Full in-process `Relay` (`30ms` RTT, `0%` loss) + `WebRtcDirectServer` + `SocketClient`/`DirectLink` (`werift` loopback with seeded Mulberry32 `15%` UDP packet loss + `30ms` RTT). After initial handshake ping settles, runs a `3.1s` background bulk RPC window (`files.read`, `herdr.doc.get`, `portal.list`) with live `pc.getStats()` reporting exact dropped packets, then measures 10 interactive `terminal.input` RPCs (requiring `0` failed/timed-out inputs).
- **Baseline vs Budget**: Baseline `terminal.input p95 = 2525.88ms` (up to `6002ms` timeout), `max = 2525.88ms` vs budget `p95 <= 200ms`, `max <= 450ms`. Once a probe finally trips degradation, Relay latency immediately drops to `~33ms` (`p50 = 32.65ms`).
- **Optimization Direction**:
  1. Continuously sample `pc.getStats()` (every 2–5s) + rolling `appRtt` vs `relayRtt`, and monitor all RPC methods (not just 3 allowlisted methods) with a tighter slow-RPC threshold (`<= 600ms`).
  2. Immediately bypass WebRTC for interactive traffic (or fail over to healthy Relay) whenever rolling UDP loss exceeds `2%`, `appRtt > max(250ms, 2 * relayRtt)`, or bulk RPCs stall.
  3. Separate interactive terminal traffic onto a dedicated high-priority DataChannel (`hp-fast`) isolated from bulk RPC/stream traffic (`hp-bulk`), and apply mobile parity in `apps/mobile/src/lib/{direct,relay}.ts`.

### `PERF-01B` — `werift@0.22.2` SCTP `RTO_INITIAL=3000ms` / `RTO_MIN=1000ms` & `cwnd=1200` Collapse
- **Severity**: Critical
- **Location**: `apps/hostd/src/webrtc.ts:218-341` (`patchWeriftSctpInternals`)
- **Root Cause**:
  - `werift@0.22.2` initializes `SCTP_RTO_INITIAL = 3` (`3,000ms`) and enforces `SCTP_RTO_MIN = 1` (`1,000ms` floor) inside `timer3Start` and `updateRto`. `patchWeriftSctpInternals` only patched `timer3Restart`, leaving `rto = 3s` and `timer3Start` untouched.
  - `timer3Expired` collapses `cwnd = 1200` (1 packet) and re-marks already-SACKed `sentQueue` chunks `retransmit = true`, degrading host-to-client delivery to 1 packet per RTT + 200ms browser delayed-SACK (`~4.8 KB/s`).
  - `sackMisOrdered.sort()` sorts numeric TSNs lexicographically without a numeric comparator.
- **Benchmark**: Direct loopback `werift` pair with `patchWeriftSctpInternals` applied on host, deterministic seeded Mulberry32 `5%` host-to-client packet loss (`20ms` RTT), concurrent 16KB bulk bursts + 10 interactive `terminal.input` RPCs.
- **Baseline vs Budget**: Baseline `SCTP initial RTO = 3000ms` (`<= 500ms`), `5%-loss RPC p95 = 1022.46ms` (`<= 400ms`), `max = 1022.46ms` (`<= 800ms`).
- **Optimization Direction**: Clamp `RTO_INITIAL` (`<= 300ms`) and `RTO_MIN` (`<= 150ms`) in `patchWeriftSctpInternals` (`timer3Start`, `timer3Restart`, `updateRto`), keep `cwnd >= 4 * MTU` on single timeout without re-marking SACKed chunks, and fix numeric `sackMisOrdered` sorting.

### `PERF-02` — Stop-and-Wait `terminal.input` Serialization in `TerminalSurface`
- **Severity**: High
- **Location**: `apps/desktop/src/components/TerminalSurface.tsx:685-713`
- **Root Cause**: `sendInput` pushes each keystroke into `relayPendingRef`, awaits a full `terminal.input` RPC round-trip for one single entry at a time, and sleeps an additional `setTimeout(..., 4)` between entries without coalescing queued keystrokes.
- **Benchmark**: Exercises the real `TerminalSurface.tsx` `sendInput` handler over `SocketClient` with a deterministic `40ms` RTT mock Relay transport, injecting 20 rapid keystrokes (`1 char / 10ms` = `190ms` typing window).
- **Baseline vs Budget**: Baseline `total flush latency = 929.21ms` (`<= 280ms`), `20` sequential RPCs (`<= 8 rpcs`; zero-delay coalescing theoretical optimum over `190ms / 40ms` is `~6` RPCs finishing in `~240ms`), exact byte order preserved.
- **Optimization Direction**: Coalesce contiguous queued entries in `relayPendingRef` with matching `auto` flags while an RPC is in flight and remove the artificial `4ms` inter-batch sleep (or pipeline sequence-numbered inputs over the ordered channel).

### `PERF-03` — Hostd Event-Loop Blocking, Per-Call `hc connect` Spawning & Concurrent `terminal.input` Jitter
- **Severity**: High
- **Locations**:
  - `apps/hostd/src/portal/index.ts:503` (synchronous `execFileSync("ps", ...)` up to 8 hops in `resolveAgentForHook`)
  - `apps/hostd/src/hc.ts:994,1006-1010,1050-1088` (`HcAdapter.docGet` and `list` spawn a brand-new `hc connect` child process per RPC via `oneShot`)
  - `apps/hostd/src/uniflo.ts:385,413,444-536` (synchronous `openSync`/`readSync` scan of `transcript_full.jsonl` in `hydrateAntigravityEvents`)
  - `apps/hostd/src/hcscreen.ts:455` (full-buffer UTF-8 string decode on every PTY chunk just to scan `\x1b[?2004h/l`)
- **Benchmark**: Runs `monitorEventLoopDelay({ resolution: 10 })` + periodic `10ms` `HcScreens.input` probes while concurrently driving `5x PortalManager.handleHookOpen` on an 8-deep process chain, `hydrateAntigravityEvents` on a 24MB temp `transcript_full.jsonl`, `20x 52KB` `HcScreens.watchRaw` PTY bursts, and `10x HcAdapter.docGet`.
- **Baseline vs Budget**: Baseline `terminal.input p99 = 13.38ms` (`<= 10ms`), `HcAdapter.docGet p95 = 32.70ms` (`<= 15ms`), `event-loop p99 = 23.33ms` (`<= 25ms`, fluctuates `23-30ms` on fast hardware), `event-loop max = 23.33ms` (`<= 80ms`).
- **Optimization Direction**:
  1. Reuse a persistent `hc connect` session (framed or line-mode JSON-RPC) for `docGet`/`docSet`/`list` instead of spawning `oneShot` subprocesses (`p95` drops from `30-180ms` to `<3ms`).
  2. Replace `execFileSync("ps", ...)` in `PortalManager.resolveAgentForHook` with async `execFile` and move `hydrateAntigravityEvents` to async chunked `fs.promises` I/O.
  3. Scan raw `Buffer` with `Buffer.lastIndexOf` in `hcscreen.ts:455` instead of decoding every PTY chunk to UTF-8.

### `PERF-04` — Relay Unbatched SQLite Event Writes Under `PRAGMA synchronous = FULL`
- **Severity**: Medium
- **Locations**: `apps/relay/src/store.ts:70-71,157-160`; `apps/hostd/src/host.ts:1335`
- **Root Cause**: `Store` enables `PRAGMA journal_mode = WAL` without setting `PRAGMA synchronous = NORMAL` (leaving `synchronous = 2` FULL), and `Store.putEvents(rows)` runs up to 200 bare `stmt.run(...)` calls without wrapping them in a `BEGIN IMMEDIATE ... COMMIT` transaction — causing up to 200 sequential `fsync` commits per batch on the Relay's single Node event loop.
- **Benchmark**: Runs a live in-process `Relay` backed by an on-disk temp SQLite DB, interleaving `10x Store.putEvents(200)` batches with `100` interactive `terminal.input` RPCs and `40x 16KB` `terminal_data` stream frames.
- **Baseline vs Budget**: Baseline `Store.putEvents(200) p50 = 10.87ms` (`<= 5ms`), `p95 = 38.49ms` (`<= 15ms`), `sqliteSynchronous = 2`. Pure loopback `relay fwd p95 = 0.94ms` (`<= 5ms`), `p99 = 11.30ms` (`<= 15ms`).
- **Optimization Direction**: Set `PRAGMA synchronous = NORMAL` alongside WAL, wrap `Store.putEvents(rows)` in a single `BEGIN IMMEDIATE ... COMMIT` transaction (`p95` drops from `38ms+` to `<1ms` locally and `>50x` faster on cloud disk), and demote routine fast `rpc.read` logs from `info` to `debug`.

### `PERF-05` — Client Polling Storms (`portal.list` Recovery Loop & `herdr.doc.get` Device Churn)
- **Severity**: High
- **Locations**:
  - `apps/desktop/src/lib/portalClient.ts:969,992-1018` (`streamFailed` flips `true` on any transient error and is never cleared when `st.kind === "live"` resumes -> polls `portal.list` every 5s indefinitely)
  - `apps/desktop/src/shell/herdrDocSync.ts:353-362,457-473` (`useHerdrDocSync` depends on the raw `devices` object reference `[link, devices, localHostId]` -> re-fetches `herdr.doc.get` on every online host whenever any device heartbeat or viewer status updates)
- **Benchmark**:
  - `PERF-05A`: Exercises real `subscribeAgentPortalUpdates` over `startRelayLink`, injects one transient `stream_open` error followed by `stream_open` live recovery, then advances 5 deterministic fallback timer ticks (25s simulated).
  - `PERF-05B`: Mounts real `useHerdrDocSync()` with 1 online host, then dispatches 10 `liveStore.devices` heartbeat/viewer updates leaving the online host set unchanged.
- **Baseline vs Budget**: Baseline `5` post-recovery `portal.list` polls (`<= 1 rpcs`) and `10` redundant `herdr.doc.get` calls (`<= 1 rpcs`).
- **Optimization Direction**: Reset `streamFailed = false` (and stop/pause the recovery timer) whenever `st.kind === "live"` arrives in `portalClient.ts`; memoize the sorted online host ID key in `useHerdrDocSync()` so unrelated `devices` updates never re-trigger `syncAllOnlineHosts()`.
