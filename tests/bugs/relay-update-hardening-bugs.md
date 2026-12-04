# Confirmed Bugs & Hardening Catalog — Relay & Updater (`apps/relay/src/**`, `packages/update/src/**`)

All bugs below were audited against unmodified `apps/relay/src/**` and `packages/update/src/**` and verified with deterministic failing-first reproduction tests in [relay-update-hardening-bugs.test.ts](relay-update-hardening-bugs.test.ts), [apps/relay/test/hardening-and-perf.test.ts](../../apps/relay/test/hardening-and-perf.test.ts), and [packages/update/test/security-version-path.test.ts](../../packages/update/test/security-version-path.test.ts).

Run all reproductions from the repository root:

```sh
node --test tests/bugs/relay-update-hardening-bugs.test.ts
```

## Summary

| Bug ID | Severity | Location | Category | Repro Test |
| --- | --- | --- | --- | --- |
| `EB-03` | Critical | `apps/relay/src/server.ts:285, 411, 1615-1616` | Unauthenticated remote WS upgrade crash (`ERR_INVALID_URL`) | `EB-03` |
| `EB-06` | Critical | `apps/relay/src/server.ts:1393, 1830-1840` | Uncaught `TypeError` crash on malformed `rpc_result.error` | `EB-06` |
| `EB-07` | Critical | `apps/relay/src/assistant/live.ts:194-225`, `realtime.ts:996-1002` | Uncaught `TypeError` crash on JSON `null` voice WS frames | `EB-07` |
| `EB-08` | Critical | `packages/update/src/index.ts:270, 429-456`, `untar.ts:319-328` | Path traversal in `version` causes arbitrary recursive `rmSync` | `EB-08` |
| `EB-13` | High | `apps/relay/src/server.ts:1887` | Relay `relayId` (`vsN:id`) collision overwrites active stream | `EB-13` |
| `EB-14` | High | `apps/relay/src/server.ts:1504, 1670-1679, 1725-1729, 1780-1841` | Host takeover strands RPCs & lets superseded socket overwrite state | `EB-14` |
| `EB-17` | High | `apps/relay/src/releases.ts:234, 570, 651-684, 809-835` | Silent SHA-256 skip, unbounded `gunzipSync`, prune/download HTTP 500 race | `EB-17` |
| `EB-19` | High | `apps/relay/src/identity.ts:113-138`, `server.ts:587-596` | Unbounded `/v1/identity/challenge` Map memory exhaustion DoS | `EB-19` |
| `EB-24` | Medium | `apps/relay/src/assistant/configstore.ts:354` | Non-iterable `change.providers` throws uncaught `TypeError` (HTTP 500) | `EB-24` |
| `PERF-R1` | Perf (P1) | `apps/relay/src/server.ts:127-130, 1787-1793, 1822-1828, 1960, 2042-2065` | Redundant `stream_event` stringify, double 200KB scan, host self-echo, `randomUUID` per RPC | `PERF-R1` |

---

## Detailed Reports

### `EB-03` — Unauthenticated Relay Process Crash on Malformed WebSocket Upgrade URL
- **Severity**: Critical
- **Location**: `apps/relay/src/server.ts:285`, `apps/relay/src/server.ts:411`, `apps/relay/src/server.ts:1615-1616`
- **Expected**: Malformed upgrade URLs such as `GET http://[bad HTTP/1.1` are rejected with `400 Bad Request` and the socket is closed cleanly while Relay stays online; malformed HTTP URLs return HTTP 400.
- **Actual**: `handleUpgrade` calls synchronous `new URL(req.url ?? "/", "http://relay")` outside `try/catch` before auth, throwing an uncaught `TypeError [ERR_INVALID_URL]` that terminates Relay.

### `EB-06` — Relay Crashes on Malformed `rpc_result.error` Missing String `message`
- **Severity**: Critical
- **Location**: `apps/relay/src/server.ts:1393`, `apps/relay/src/server.ts:1830-1840`
- **Expected**: `rpc_result` errors without a string `message` (e.g. `{"code":"internal"}` or `{"code":"internal","message":123}`) are normalized safely without crashing Relay.
- **Actual**: `rpcEvent` calls `error.message.slice(0, 200)` unconditionally inside the WebSocket message handler, throwing uncaught `TypeError` and terminating Relay.

### `EB-07` (Relay) — Voice WebSocket Crashes on JSON `null` / Non-Object Frames
- **Severity**: Critical
- **Location**: `apps/relay/src/assistant/live.ts:194-225`, `apps/relay/src/assistant/realtime.ts:996-1002`
- **Expected**: Non-object JSON frames (`null`, numbers, booleans, arrays) from either the phone or upstream voice WebSocket are safely ignored without crashing Relay.
- **Actual**: `JSON.parse("null")` succeeds and property access (`msg.action`, `msg.data`) throws uncaught `TypeError`, terminating Relay.

### `EB-08` — Updater Arbitrary Recursive Directory Deletion via Unvalidated `version` Path Traversal
- **Severity**: Critical
- **Location**: `packages/update/src/index.ts:270, 429-431, 453-456`, `packages/update/src/untar.ts:319-328`
- **Expected**: Release `version` strings from tarballs (`package.json`) and release APIs (`tag_name`) are strictly validated as safe SemVer (rejecting `/`, `\`, `..`, `\0`), and resolved release paths are verified to remain strictly inside `<root>/releases` before any `rmSync`, extract, or rename.
- **Actual**: A crafted bundle or API response specifying `version: "../../victim"` resolves `join(root, "releases", name)` outside `releases/` and deletes `victim` recursively via `rmSync`.

### `EB-13` (Relay) — `relayId` Generation Collision Across Viewers
- **Severity**: High
- **Location**: `apps/relay/src/server.ts:1887`
- **Expected**: Relay allocates a collision-free `relayId` (`while (this.streams.has(relayId))`) so a viewer subscribing with `"s1"` can never collide with an existing stream whose `frame.id` was `"vs1:s1"`.
- **Actual**: A single ternary check computes `vs${++this.streamSeq}:${frame.id}` without checking whether that generated key already exists in `this.streams`, overwriting another viewer's active stream mapping.

### `EB-14` — Relay Host Reconnect Takeover Strands RPCs & Lets Superseded Socket Overwrite State
- **Severity**: High
- **Location**: `apps/relay/src/server.ts:1504, 1670-1679, 1725-1729, 1780-1841`
- **Expected**: On host reconnect takeover, Relay immediately fails pending RPCs bound to the replaced host socket (`failPendingForHost` + `failPendingForCaller`) and fences superseded sockets so buffered frames (`agents`, `rpc_result`, `stream_open`, `stream_event`) from the dying socket cannot mutate the new host's state.
- **Actual**: Pending RPCs dispatched to the superseded host hang until timeout (up to 180s), and late frames on the replaced socket overwrite the new host's `agents` snapshot and RPC/stream state.

### `EB-17` — Relay `ReleaseCache` Silent SHA-256 Bypass, Unbounded `gunzipSync`, and Prune/Download Race
- **Severity**: High
- **Location**: `apps/relay/src/releases.ts:234, 570, 651-684, 809-835`
- **Expected**: Binary release assets fail closed when `SHA256SUMS` cannot be fetched or lacks the asset entry, cache hits honor `expectedShaOverride`, `gunzipSync` enforces a bounded `maxOutputLength`, and `pruneOldVersions` never deletes tags actively being downloaded/read.
- **Actual**: `fetchExpectedSha` swallows errors and returns `null`, caching unverified binaries permanently; `gunzipSync` decompresses without an output limit; `pruneOldVersions` can delete cached files mid-download causing HTTP 500 `ENOENT`.

### `EB-19` (Relay) — Unbounded `/v1/identity/challenge` Memory Exhaustion DoS
- **Severity**: High
- **Location**: `apps/relay/src/identity.ts:113-138`, `apps/relay/src/server.ts:587-596`
- **Expected**: `ChallengeStore` enforces a hard maximum entry cap with FIFO/LRU eviction and `POST /v1/identity/challenge` enforces bounded per-IP issuance rate limiting (HTTP 429).
- **Actual**: Unauthenticated floods insert unbounded challenge entries with 120s TTL and never trigger rate limiting.

### `EB-24` — `ConfigStore.apply` Throws Uncaught `TypeError` (HTTP 500) on Non-Iterable `providers`
- **Severity**: Medium
- **Location**: `apps/relay/src/assistant/configstore.ts:354`
- **Expected**: Non-array `change.providers` (e.g. `{}`, `123`, `null`) raises `ConfigError(400, "bad_request", ...)` and returns HTTP 400.
- **Actual**: `for (const p of change.providers ?? [])` throws uncaught `TypeError`, surfacing as HTTP 500.

### `PERF-R1` — Relay Hot-Path Forwarding & Broadcast Overhead (`Perf #8`)
- **Severity**: High (Performance)
- **Location**: `apps/relay/src/server.ts:127-130, 1787-1793, 1822-1828, 1960, 2042-2065`, `apps/relay/src/eventlog.ts:50-53`
- **Expected**: Zero-re-stringify raw wire passthrough for `stream_event` when `s.callerId === frame.id`, O(1) parsed-frame kind check in `shouldBypassWsCompression`, no `agents` broadcast echo back to the publishing host socket, compact monotonic RPC IDs, and O(1) short-string guard in `clipText`.
