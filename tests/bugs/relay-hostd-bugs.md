# Confirmed Bugs Catalog — Relay & Hostd (`apps/relay/src/**`, `apps/hostd/src/**`)

All bugs below were discovered by static inspection and verified with deterministic failing reproduction tests in [relay-hostd-bugs.test.ts](relay-hostd-bugs.test.ts) against unmodified production source code.

Run all reproductions from the repository root:

```sh
node --test tests/bugs/relay-hostd-bugs.test.ts
```

## Summary

| Bug ID | Severity | Location | Category | Repro Test |
| --- | --- | --- | --- | --- |
| `BUG-RH-01` | Critical | `apps/relay/src/server.ts:1687-1692`, `1740-1741` | Uncaught WS DoS crash | `BUG-RH-01` |
| `BUG-RH-02` | Critical | `apps/relay/src/assistant/plugins.ts:120-122` | Infinite loop / event-loop DoS | `BUG-RH-02` |
| `BUG-RH-03` | High | `apps/relay/src/assistant/plugins.ts:162-206` | SSRF IPv6 blocklist bypass | `BUG-RH-03` |
| `BUG-RH-04` | High | `apps/relay/src/identity.ts:189-192` | WebAuthn signCount downgrade bypass | `BUG-RH-04` |
| `BUG-RH-05` | Medium | `apps/relay/src/transcribe.ts:152` | DataView out-of-bounds crash | `BUG-RH-05` |
| `BUG-RH-06` | Medium | `apps/relay/src/store.ts:171` | SQL `LIKE` wildcard stripping bug | `BUG-RH-06` |
| `BUG-RH-07` | Medium | `apps/relay/src/server.ts:1937` | Prototype lookup `NaN` RPC timeout | `BUG-RH-07` |
| `BUG-RH-08` | Medium | `apps/relay/src/assistant/speech.ts:195` | Prototype lookup returns `Function` verdict | `BUG-RH-08` |
| `BUG-RH-09` | High | `apps/hostd/src/files.ts:250-278` | Workspace symlink bypasses `PRIVATE_NAME` | `BUG-RH-09` |
| `BUG-RH-10` | High | `apps/hostd/src/portal/p2pFiles.ts:180-235`, `430` | Portal bypasses `.agents/credentials` guard | `BUG-RH-10` |
| `BUG-RH-11` | High | `apps/hostd/src/uniflo.ts:641-647` | SVG XSS sanitizer bypass (`/` & quote-adjacent `on*`) | `BUG-RH-11` |
| `BUG-RH-12` | High | `apps/hostd/src/portal/p2pFiles.ts:513`, `516` | `$&` replacement injection bypasses `escapeScriptClose` | `BUG-RH-12` |
| `BUG-RH-13` | High | `apps/hostd/src/vt.ts:245`, `359`, `405`, `456-480` | VT resize cursor/alt-screen crash & CSI ICH stack overflow | `BUG-RH-13` |
| `BUG-RH-14` | High | `apps/hostd/src/host.ts:1321` | RPC dispatcher `Object.prototype` lookup | `BUG-RH-14` |
| `BUG-RH-15` | High | `apps/hostd/src/webrtc.ts:65-66` | Infinite loop in `splitWebRtcRpcPayload` | `BUG-RH-15` |
| `BUG-RH-16` | Medium | `apps/hostd/src/put.ts:420` | Uncaught `URIError` on malformed percent-encoding | `BUG-RH-16` |

---

## Detailed Reports

### `BUG-RH-01` — Relay crashes with uncaught `TypeError` on WebSocket JSON `null` frame
- **Severity**: Critical
- **Location**: `apps/relay/src/server.ts:1687-1692`, `apps/relay/src/server.ts:1740-1741`
- **Test Case**: `BUG-RH-01: Relay must not crash with uncaught TypeError when a WS peer sends JSON null`
- **Expected**: Non-object JSON frames (such as `null`) are rejected with a `bad_request` error frame (or safely ignored) while keeping the Relay process alive.
- **Actual**: `JSON.parse("null")` returns `null` without throwing, and `onFrame` executes `switch (frame.type)` inside the `ws.on("message")` listener, throwing an uncaught `TypeError: Cannot read properties of null (reading 'type')` that terminates the Relay process.
- **Root Cause**: `ws.on("message")` does not verify `frame && typeof frame === "object" && !Array.isArray(frame)` before calling `this.onFrame(conn, frame)`.

### `BUG-RH-02` — Infinite loop in `normalizeWebhooks` on colliding `>=20`-char IDs
- **Severity**: Critical
- **Location**: `apps/relay/src/assistant/plugins.ts:120-122`
- **Test Case**: `BUG-RH-02: normalizeWebhooks must terminate instead of infinite-looping on colliding >=20-char IDs`
- **Expected**: Three webhook entries with colliding sanitized IDs terminate promptly with 3 distinct IDs.
- **Actual**: The `while (seen.has(id)) id = `${id.slice(0, 20)}_${out.length + 1}`` loop repeats indefinitely and freezes the Node.js event loop (`ETIMEDOUT` in bounded subprocess).
- **Root Cause**: Because `out.length` does not change inside the `while` loop and `id.slice(0, 20)` truncates back to the same 20-char prefix, once `prefix + "_" + (out.length + 1)` is already in `seen`, every iteration generates the identical already-seen string forever.

### `BUG-RH-03` — SSRF IPv6 blocklist bypass in `isBlockedIp` / `assertPublicHttpUrl`
- **Severity**: High
- **Location**: `apps/relay/src/assistant/plugins.ts:162-206`
- **Test Case**: `BUG-RH-03: isBlockedIp & assertPublicHttpUrl must block non-canonical/IPv4-compatible IPv6 loopback & metadata`
- **Expected**: Non-canonical IPv6 loopback (`0::1`, `::0001`), uncompressed IPv4-mapped IPv6 (`0:0:0:0:0:ffff:127.0.0.1`, `0:0:0:0:0:ffff:169.254.169.254`), and IPv4-compatible IPv6 (`http://[::127.0.0.1]/`, normalized by `URL` to `::7f00:1`) are blocked.
- **Actual**: `isBlockedIp` returns `false` for all of them, and `assertPublicHttpUrl("http://[::127.0.0.1]/")` resolves successfully (`http://[::7f00:1]/`).
- **Root Cause**: `isBlockedIp` uses ad-hoc string prefix/regex checks (`ip.startsWith("::ffff:")`, `/^0+(:0+)*:1$/`) instead of parsing IPv6 addresses into canonical 128-bit values (8 hextets) and checking RFC reserved/mapped/compatible/loopback ranges.

### `BUG-RH-04` — WebAuthn `verifyPasskeyAssertion` allows `signCount === 0` downgrade after `prevSignCount > 0`
- **Severity**: High
- **Location**: `apps/relay/src/identity.ts:189-192`
- **Test Case**: `BUG-RH-04: verifyPasskeyAssertion must reject signCount === 0 downgrade when prevSignCount > 0`
- **Expected**: Per W3C WebAuthn Level 2 §7.2 step 21, if either `signCount > 0` or `prevSignCount > 0`, any assertion with `signCount <= prevSignCount` (including `signCount === 0` when `prevSignCount === 5`) must fail (`{ ok: false }`).
- **Actual**: Returns `{ ok: true, nextSignCount: 5 }`.
- **Root Cause**: Line 190 guards with `if (signCount > 0 && params.prevSignCount > 0 && signCount <= params.prevSignCount)` using `&&` instead of `(signCount > 0 || params.prevSignCount > 0)`.

### `BUG-RH-05` — `wavDurationMs` throws `RangeError` on truncated `fmt ` chunk at end of buffer
- **Severity**: Medium
- **Location**: `apps/relay/src/transcribe.ts:152`
- **Test Case**: `BUG-RH-05: wavDurationMs must return undefined instead of throwing RangeError on truncated fmt chunk at end`
- **Expected**: Malformed or truncated WAV headers return `undefined` without throwing.
- **Actual**: Throws `RangeError: Offset is outside the bounds of the DataView`.
- **Root Cause**: `view.getUint32(off + 16, true)` reads bytes `[off + 16, off + 20)`, which requires `off + 20 <= buf.length`, but line 152 checks only `off + 16 <= buf.length`.

### `BUG-RH-06` — `Store.queryEvents(kind)` strips `_` instead of SQL-escaping it
- **Severity**: Medium
- **Location**: `apps/relay/src/store.ts:171`
- **Test Case**: `BUG-RH-06: Store.queryEvents(kind) must escape underscores instead of stripping them`
- **Expected**: Querying `kind: "voice_call"` returns `"voice_call"` and its dotted child `"voice_call.start"`, excluding `"voicecall.unrelated"`.
- **Actual**: Returns `["voice_call", "voicecall.unrelated"]`, missing `"voice_call.start"` and leaking `"voicecall.unrelated"`.
- **Root Cause**: Line 171 builds `${q.kind.replace(/[%_]/g, "")}.%` instead of escaping `%` and `_` with a SQL `ESCAPE` clause, even though `_` is a legal event kind character in `clipKind` (`apps/relay/src/eventlog.ts:207`).

### `BUG-RH-07` — `Relay.routeRpc` computes `NaN` timeout (1ms) for `Object.prototype` method names
- **Severity**: Medium
- **Location**: `apps/relay/src/server.ts:1937`
- **Test Case**: `BUG-RH-07: Relay routeRpc must not compute NaN (1ms instant timeout) for Object.prototype method names`
- **Expected**: An unknown RPC method such as `"toString"` uses the configured `rpcTimeoutMs` (5000ms) so the host's `"unsupported"` reply (40ms) reaches the caller.
- **Actual**: `SLOW_RPC_MS["toString"]` resolves to `Object.prototype.toString` (a function), making `Math.max(5000, Function)` evaluate to `NaN`, emitting `TimeoutNaNWarning` and firing the timeout in 1ms (`error.code === "timeout"`).
- **Root Cause**: `SLOW_RPC_MS` is a plain object indexed without `Object.hasOwn(SLOW_RPC_MS, frame.method)`.

### `BUG-RH-08` — `parseWake` returns a `Function` as `verdict` when first line matches an `Object.prototype` property
- **Severity**: Medium
- **Location**: `apps/relay/src/assistant/speech.ts:195`
- **Test Case**: `BUG-RH-08: parseWake must treat Object.prototype keys like 'constructor' as unknown text, not return a Function verdict`
- **Expected**: An unrecognized first line like `"constructor"` falls back to `verdict: "stopped"` (string) and keeps the line in `say`.
- **Actual**: `VERDICTS["constructor"]` resolves to `Object.prototype.constructor`, returning `typeof res.verdict === "function"`.
- **Root Cause**: `VERDICTS` is a plain object indexed directly (`VERDICTS[firstNorm]`) without `Object.hasOwn`.

### `BUG-RH-09` — Workspace-internal symlink bypasses `PRIVATE_NAME` check in `resolveInside` / `readFileSlice`
- **Severity**: High
- **Location**: `apps/hostd/src/files.ts:250-278`
- **Test Case**: `BUG-RH-09: resolveInside / readFileSlice must refuse workspace-internal symlinks targeting private files like .env`
- **Expected**: A symlink inside the workspace pointing to `.env` (or `id_rsa`, `*.key`, `*.pem`) is rejected with `FilesError("forbidden")`.
- **Actual**: Both `resolveInside` and `readFileSlice` succeed and return the plaintext contents of `.env`.
- **Root Cause**: The relative-path branch checks `parts.some(isPrivateName)` only on the un-resolved path segments before `realpath()`, and only re-checks `isPrivateName` inside `if (matchedExtra)` — omitting the post-`realpath()` check when the target stays inside `realRoot`.

### `BUG-RH-10` — `PortalFileTicketStore.resolveCapAsset` omits `isPrivateAgentCredentialsPath` check
- **Severity**: High
- **Location**: `apps/hostd/src/portal/p2pFiles.ts:180-235`, `apps/hostd/src/portal/p2pFiles.ts:430`
- **Test Case**: `BUG-RH-10: PortalFileTicketStore.resolveCapAsset must enforce isPrivateAgentCredentialsPath`
- **Expected**: Holding a portal ticket for a normal workspace file must reject requests for `.agents/credentials/oauth.json`.
- **Actual**: `resolveCapAsset` resolves and serves `.agents/credentials/oauth.json`.
- **Root Cause**: Unlike `apps/hostd/src/files.ts`, `portal/p2pFiles.ts` checks `isPrivateName` but never invokes `isPrivateAgentCredentialsPath(realFile)`.

### `BUG-RH-11` — `safeIconSvg` XSS sanitizer bypassed by `/` or quote-adjacent event handlers
- **Severity**: High
- **Location**: `apps/hostd/src/uniflo.ts:641-647`
- **Test Case**: `BUG-RH-11: safeIconSvg must reject event-handler attributes separated by '/' or quote without whitespace`
- **Expected**: `<svg/onload=alert(1)></svg>` and `<svg id="x"onload=alert(1)></svg>` are rejected (`undefined`).
- **Actual**: Both strings pass validation and are returned verbatim.
- **Root Cause**: The denylist regex `/<!|\son\w+\s*=|href|url\s*\(|javascript:|data:/i` requires leading whitespace `\s` before `on\w+=`, whereas HTML5/SVG tokenizers treat `/` and closing attribute quotes as attribute delimiters.

### `BUG-RH-12` — `bundleHtmlForRelay` expands `$&` in inlined JS/CSS, corrupting code and bypassing `escapeScriptClose`
- **Severity**: High
- **Location**: `apps/hostd/src/portal/p2pFiles.ts:513`, `apps/hostd/src/portal/p2pFiles.ts:516` (also `:448`, `:472-476`, `:487`, `:499`, `:526`)
- **Test Case**: `BUG-RH-12: bundleHtmlForRelay must not corrupt JS or inject </script> when inlined JS contains '$&'`
- **Expected**: Inlining a script containing literal `"$&"` preserves `"$&"` unchanged inside the `<script>` tag.
- **Actual**: `html.replace(m[0], ...)` treats `$&` as a replacement pattern and substitutes `m[0]` (`<script src="./app.js"></script>`), corrupting the JS and injecting an unescaped `</script>` closing tag.
- **Root Cause**: Passing a raw string instead of a replacer callback `() => ...` to `String.prototype.replace`.

### `BUG-RH-13` — VT `Screen` crashes on resize + saved cursor / alt-screen exit and overflows stack on large CSI ICH
- **Severity**: High
- **Location**: `apps/hostd/src/vt.ts:245`, `359`, `405`, `456-480`
- **Test Case**: `BUG-RH-13: VT Screen must clamp saved cursor on resize, resize alt buffer, and cap large CSI ICH counts`
- **Expected**: Restoring a saved cursor (`ESC 8` / `CSI u`) after shrinking `resize()`, exiting alt-screen after growing `resize()`, and handling large CSI `@` counts (`\x1b[200000@`) all clamp safely without throwing.
- **Actual**:
  1. `ESC 7` + shrink `resize()` + `ESC 8` + text throws `TypeError: Cannot set properties of undefined (setting '0')` at `vt.ts:184`.
  2. Alt-screen + grow `resize()` + leave alt-screen + write on lower row throws `TypeError: Cannot set properties of undefined (setting '0')`.
  3. `\x1b[200000@` throws `RangeError: Maximum call stack size exceeded` at `vt.ts:359`.
- **Root Cause**: `resize()` does not clamp `this.saved` or resize `this.alt`; `ESC 8` / `CSI u` do not clamp restored coordinates; CSI `@` spreads an unclamped `Array.from({ length: n(0) })` into `row.splice(...)`.

### `BUG-RH-14` — `Host.handleRpc` invokes `Object.prototype` properties for unknown method names
- **Severity**: High
- **Location**: `apps/hostd/src/host.ts:1321`
- **Test Case**: `BUG-RH-14: Host.handleRpc must reject Object.prototype method names as 'unsupported'`
- **Expected**: Calling RPC method `"constructor"` (or `"toString"`, `"valueOf"`) fails with `{ error: { code: "unsupported" } }`.
- **Actual**: `this.handlers["constructor"]` resolves to `Object`, invokes `Object(params, from)`, and returns a successful `{ type: "rpc_result", id: "r1", result: { probe: 1 } }`.
- **Root Cause**: Plain object property lookup `(this.handlers as Record<string, ...>)[f.method]` without `Object.hasOwn(this.handlers, f.method)`.

### `BUG-RH-15` — Infinite loop in `splitWebRtcRpcPayload` when `maxBytes < 1024` (or `< 3072` on CJK)
- **Severity**: High
- **Location**: `apps/hostd/src/webrtc.ts:65-66`
- **Test Case**: `BUG-RH-15: splitWebRtcRpcPayload must terminate cleanly when maxBytes < 1024 (or < 3072 on multibyte UTF-8)`
- **Expected**: `splitWebRtcRpcPayload("a".repeat(2000), 1500, 500)` splits the string into chunks each `<= 500` UTF-8 bytes and returns promptly.
- **Actual**: Hangs indefinitely (`ETIMEDOUT` in bounded subprocess).
- **Root Cause**: Line 66 computes `end = start + Math.max(1024, Math.floor((end - start) * 0.6))`. Whenever 1024 characters exceed `maxBytes`, `end` stays permanently pinned at `start + 1024` while the `while` condition remains true forever.

### `BUG-RH-16` — `ChunkedPutManager.handleHttpRequest` throws uncaught `URIError` on malformed percent-encoding
- **Severity**: Medium
- **Location**: `apps/hostd/src/put.ts:420`
- **Test Case**: `BUG-RH-16: ChunkedPutManager.handleHttpRequest must return 400/404 instead of throwing URIError on bad percent-encoding`
- **Expected**: `POST /v1/direct-put/%E0%A4%A` responds cleanly with HTTP `400` or `404`.
- **Actual**: `decodeURIComponent("%E0%A4%A")` throws `URIError: URI malformed`, causing an HTTP `500` error response.
- **Root Cause**: Missing `try/catch` around `decodeURIComponent(...)` in `handleHttpRequest`.
