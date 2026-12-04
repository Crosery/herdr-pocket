# Recorded Bugs: `apps/hostd` Slash Execution, Session Rotation, Extreme Edge Cases (`EB-02`..`EB-22`), & Hot-Path Perf (`H1`–`H4`)

Executable reproduction suite: [`tests/bugs/hostd-slash-perf-edge-bugs.test.ts`](./hostd-slash-perf-edge-bugs.test.ts)
Performance regression suite: [`apps/hostd/test/perf-hostd-hotpaths.test.ts`](../../apps/hostd/test/perf-hostd-hotpaths.test.ts)

Run commands:

```sh
node --test tests/bugs/hostd-slash-perf-edge-bugs.test.ts
node --test apps/hostd/test/perf-hostd-hotpaths.test.ts
```

## Summary

| Bug ID | Audit Ref | Severity | Location | Summary |
| --- | --- | --- | --- | --- |
| `BUG-HSP-01` | `RC-3`, `RC-4` | P0 (Slash Sync) | `apps/hostd/src/uniflo.ts:1691-1756`, `apps/hostd/src/host.ts:1777-1807, 2384-2430` | `/clear` 4-stage session-rotation deadlock: explicit hint miss falls through to PID/cwd match re-binding old session, 60s `namedWait` locks out rotated session, and `reconcileStreams` kills cleared stream with `not_found` crash |
| `BUG-HSP-02` | `RC-5` | P1 (Slash Sync) | `apps/hostd/src/host.ts:1627-1685` | Session stream polling only appends unseen event IDs and never emits `session_replace` when transcript is truncated/rewound in place |
| `BUG-HSP-03` | `RC-6` | P1 (Slash UX) | `apps/hostd/src/slashCapture.ts:67-222`, `apps/hostd/src/hcscreen.ts:975-1001` | Interactive pickers (`/resume`, `/rewind`, `/mcp`, `/permissions`, `/memory`, `/config`, Codex `/review`) auto-killed with `Esc`; missing `commandEffect` on `hc`/`herdr`; `isModelArgCmd` misses `/reasoning`; 1.67s poll truncates loading modals; no idle `Ctrl+E Ctrl+U` prompt scrub |
| `BUG-HSP-04` | `EB-16` | P1 (Safety / Race) | `apps/hostd/src/slashCapture.ts:184-190`, `apps/hostd/src/host.ts:2389-2410` | `closeViewer()` sends raw `Esc` even when `dismissSubscreens` returned `"none"` (approval Hard Veto) or `"blocked"` (Esc-Esc guard); slash capture runs while `blocked` and bypasses `sendQueues` |
| `BUG-HSP-05` | `EB-02` | P0 (Critical) | `apps/hostd/src/kittyHost.ts:295-308, 694-715` | `isUtf8ContinuationAt` only inspects 1 byte back, misparsing 3/4-byte UTF-8 ending in `0x9F` + `G` (e.g. `"原生Git"`, `"系统Git"`, `"真实G"`) as C1 APC and swallowing up to 8 MiB of terminal output |
| `BUG-HSP-06` | `EB-04` | P0 (Crash / DoS) | `apps/hostd/src/direct.ts:331` | Unauthenticated LAN `DirectServer.upgrade()` calls `new URL(req.url, "http://x")` without `try/catch`, crashing `hostd` on `GET http://[bad` |
| `BUG-HSP-07` | `EB-07` | P0 (Crash) | `apps/hostd/src/host.ts:528,1285`, `apps/hostd/src/direct.ts:394`, `apps/hostd/src/webrtc.ts:1271,1308,1362,1409` | JSON `"null"` / non-object frames throw uncaught `TypeError` on property access across Direct WS, Relay WS, and WebRTC DataChannels |
| `BUG-HSP-08` | `EB-10` | P1 (Data Loss) | `apps/hostd/src/uniflo.ts:489-517, 562-586, 788-814` | Antigravity full-transcript bsearch discards left half on >32 KiB lines and index cache omits `ino` |
| `BUG-HSP-09` | `EB-11` | P1 (Data Corruption) | `apps/hostd/src/uniflo.ts:1320-1324, 1600-1602, 2001-2004, 2133-2135` | Uniflo live SSE prefix-match leaks subagent/longer-key events into shorter keys; session lookup returns newer prefix collision over exact match |
| `BUG-HSP-10` | `EB-12` | P1 (Session Sync) | `apps/hostd/src/sessionhint.ts:79-111` | `claudeSession(pid)` caches by `mtimeMs` alone (ignoring `size`/`ino` and caching parse failures) and `argvSessionId` pins stale `--resume` IDs across `/clear` & `/new` |
| `BUG-HSP-11` | `EB-13` | P1 (Stream Leak) | `apps/hostd/src/host.ts:1492-1494, 1524-1528, 1710-1716` | `handleStreamSubscribe` `catch` deletes another viewer's active stream metadata/reply routing without ownership fencing |
| `BUG-HSP-12` | `EB-15` | P1 (Security) | `apps/hostd/src/files.ts:503-509, 655, 668, 675, 682` | `smartResolveCache` omits `privateDirs` and skips `realpath`/`inside`/`PRIVATE_NAME` on cache hits (30s symlink escape); `IMAGE_MIME["constructor"]` prototype misclassification |
| `BUG-HSP-13` | `EB-19` | P1 (OOM DoS) | `apps/hostd/src/webrtc.ts:1289-1305` | WebRTC `__chunk` `partials` Map has no max entry count or total aggregate byte cap |
| `BUG-HSP-14` | `EB-20`, `EB-21`, `EB-22`, `Perf #8` | P2 (Resilience / Security) | `apps/hostd/src/uniflo.ts:975-983,1292-1296`, `apps/hostd/src/host.ts:742-783,1331-1366`, `apps/hostd/src/slash.ts:123-165,322-327`, `apps/hostd/src/cli.ts:354` | >64 KiB final JSONL line blanks tail metadata; `AbortSignal`/pending-call/timer leaks; unbounded `slash.ts` reads/cache & traversal harness dir; `cli.ts` `state` omits local agents without Relay self-echo |
| `BUG-HSP-15` | `RC-7`, `H1`–`H4` | P0/P1 (Perf & Live SSE) | `apps/hostd/src/uniflo.ts`, `apps/hostd/src/host.ts`, `apps/hostd/src/models.ts`, `apps/hostd/src/slash.ts` | Live SSE drops local command name (`"命令输出"`); sync FS I/O in 100ms `enrich()`; idle 5s `refreshScreenQueues()` attach storms & 2s live session polling; `O(M*C)` `findCatalogMatch`; `O(K^2)` SSE `buf.slice` & double `sig()` |

---

## Detailed Records

### BUG-HSP-01 (`RC-3`, `RC-4` — `/clear` 4-Stage Session-Rotation Deadlock)
- **Root Cause**: When a process explicitly specifies a rotated session hint not yet indexed in Uniflo, `UnifloAdapter.enrich()` fell through from Step 0 to Pass 1a/1b/2, re-binding the old pre-`/clear` session while `namedWait` locked out re-lookup for 60s. Even when `sessionKey` dropped, `reconcileStreams` closed the stream with `not_found`.
- **Fix**: Block fallback passes on explicit hint miss (`explicitHintMiss`), add `clearNamedNegativeCache()` & `triggerRefreshSoon()`, track `sessionClearedAt` on `Host`, emit `{ kind: "session_cleared", ... }` on active session streams without `not_found` crash, and rebind cleanly on session rotation.

### BUG-HSP-02 (`RC-5` — In-Place Truncation / Rewind Detection)
- **Root Cause**: Session stream polling only forwarded unseen/changed IDs and could never notify clients when rewound/cleared events disappeared from `uniflo.events()`.
- **Fix**: Track last-page event IDs and emit `{ kind: "session_replace", sessionKey, events, reason: "rewind" | "clear" }` when previously visible events vanish.

### BUG-HSP-03 (`RC-6` — Interactive Pickers, `commandEffect`, Loading Poll, `/reasoning`, Prompt Scrub)
- **Root Cause**: `slashCapture.ts` closed all non-approval panels (including `/resume`, `/rewind`, `/mcp`, `/permissions`, `/memory`, `/config`) with `Esc`, lacked structured `commandEffect` via `@herdr-pocket/protocol` `classifySlashAction`, omitted `/reasoning`/`/reasoning-effort` from `isModelArgCmd`, stopped polling at 1.67s during `"Loading…"`, and never cleared stale prompt residue before idle slash sends.
- **Fix**: Add `executeSlashCommand()` using `classifySlashAction` SSOT for both `hc` and `herdr`, keep interactive pickers open (`panelState: "interactive_open"`, `commandEffect.kind: "interactive_open"`), extend polling while loading up to ~4.5s, include `/reasoning`/`/reasoning-effort`, and support idle `Ctrl+E Ctrl+U` prompt scrubbing via `clearPrompt` option in `hcscreen.ts`/`hc.ts`.

### BUG-HSP-04 (`EB-16` — Approval Hard-Veto Bypass & Queue Race)
- **Root Cause**: `closeViewer()` fell through to raw `transport.keys(localId, ["esc"])` when `dismissSubscreens` returned `"none"` or `"blocked"`, and `host.ts` ran `slashCapture` while `blocked` and outside `sendQueues`.
- **Fix**: Honor `"none"` / `"blocked"` vetoes from `dismissSubscreens` without sending raw `Esc`, forbid slash capture when `status === "blocked"`, and serialize slash execution through per-agent `sendQueues`.

### BUG-HSP-05 (`EB-02` — KittyHostStream UTF-8 Corruption)
- **Root Cause**: `isUtf8ContinuationAt()` only inspected 1 byte behind `0x9F`, misclassifying byte 3/4 of valid UTF-8 characters (`生`, `统`, `真`, `原`, `感`, `速`, `迟`, 4-byte emoji) followed by `'G'` as C1 APC `\x9fG`.
- **Fix**: Inspect up to 3 bytes back across `chunk` and `pendingOut` for valid 2-, 3-, and 4-byte UTF-8 lead bytes.

### BUG-HSP-06 (`EB-04` — DirectServer Upgrade URL Crash)
- **Root Cause**: `DirectServer.upgrade()` called `new URL(req.url ?? "/", "http://x")` outside `try/catch`.
- **Fix**: Guard `new URL()` with `try/catch` and return `HTTP/1.1 400 Bad Request` cleanly.

### BUG-HSP-07 (`EB-07` — JSON `null` / Non-Object Frame Crashes)
- **Root Cause**: `JSON.parse("null")` returns `null` without throwing; property reads on `f.type` / `msg.type` threw uncaught `TypeError` across `host.ts`, `direct.ts`, and `webrtc.ts`.
- **Fix**: Validate parsed JSON frames with `Boolean(v && typeof v === "object" && !Array.isArray(v))` before property access.

### BUG-HSP-08 (`EB-10` — Antigravity >32 KiB Line Bsearch & `ino` Cache)
- **Root Cause**: When a 32 KiB binary-search probe landed mid-line on a >32 KiB JSONL entry, both sync and async search discarded `[lo, mid + n)`, and `getOrCreateTranscriptCacheEntry` ignored `st.ino`.
- **Fix**: Expand around `mid` to locate exact enclosing line boundaries `[lineStart, lineEnd)`, index it, and narrow `[lo, hi)` without discarding the left half; key cache invalidation on `(ino, size, mtimeMs)`.

### BUG-HSP-09 (`EB-11` — Uniflo Prefix-Match Contamination)
- **Root Cause**: Live SSE routed any `eventSession.startsWith(k)` to `k`, and lookups used a single-pass `find` matching newer prefix collisions before exact keys.
- **Fix**: Route live SSE strictly by exact key or explicitly resolved `this.named` alias; always resolve exact matches before prefix fallback and forbid crossing `:` subagent boundaries.

### BUG-HSP-10 (`EB-12` — `SessionHints` Cache & `--resume` Pinning)
- **Root Cause**: `claudeSession()` cached `{ mtimeMs, id }` without `size`/`ino` and cached parse failures (`id: undefined`); `argvSessionId` stayed pinned after `/clear`/`/new`.
- **Fix**: Cache valid IDs by `(mtimeMs, size, ino)` without caching parse failures, and add `markSessionReset()` / `invalidatePid()` to drop stale startup `--resume` pins after session reset.

### BUG-HSP-11 (`EB-13` — `handleStreamSubscribe` Error Cleanup Fencing)
- **Root Cause**: `catch` unconditionally deleted `streamMeta`, `streamReply`, `streamReplyBinary`, and `streamPeerBufferedBytes` for `f.id` even when `f.id` belonged to another viewer.
- **Fix**: Fence `catch` cleanup strictly to `this.streamMeta.get(f.id) === ownedMeta` and stop any partially created watcher.

### BUG-HSP-12 (`EB-15` — `files.ts` `smartResolveCache` Symlink Escape & Prototype Keys)
- **Root Cause**: `smartResolveCache` omitted `privateDirs` in cache keys and trusted `stat()` on cache hits without re-checking `realpath`/`inside`/`PRIVATE_NAME`; MIME/language lookups accessed `Object.prototype`.
- **Fix**: Include `privateDirs` in cache key, re-verify `realpath` + `inside` + private checks on every cache hit, and guard all map lookups with `Object.hasOwn`.

### BUG-HSP-13 (`EB-19` — WebRTC `__chunk` Unbounded `partials`)
- **Root Cause**: `partials` capped bytes per chunk `id` only, with no map-size or aggregate byte cap.
- **Fix**: Enforce bounded concurrent partial entries (`16`) and aggregate byte budget (`32 MiB`), decrementing on expiry/completion/eviction/close.

### BUG-HSP-14 (`EB-20`, `EB-21`, `EB-22`, Relay `Perf #8`)
- **Fix**: Walk backward past >64 KiB final JSONL lines in `readJsonlModelAndThinkingTail`; remove `AbortSignal` listener on timer completion in `UnifloAdapter.watch`; reject pending `Host.call` promises and clear reconnect timer on WS close / `Host.stop()`; cap `slash.ts` reads to 4 KiB on regular files only with bounded LRU + inflight dedup + sanitized fallback harness dirs; include local `host.agents` in `cli.ts` `state` response.
