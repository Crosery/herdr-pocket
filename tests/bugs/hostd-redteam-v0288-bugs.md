# Hostd Red-Team Regression Ledger (v0.2.88)

Permanent executable bug-reproduction ledger paired with `tests/bugs/hostd-redteam-v0288-bugs.test.ts`.
Every case executes real `apps/hostd` production code against hermetic local HTTP/WebSocket fixtures (zero source-regex theater).

## B-RT-01: Live Uniflo `session` stream false-rewind wipes ChatUI to ~30 cleaned events & drops pagination metadata
- **Forensic symptom**: Active sessions in v0.2.87 Desktop ChatUI (`2560x1440` display) repeatedly truncated to only 10–11 compact rows at the top of the viewport with a `1581x677 px` pure-white blank void below, no `对话开头` divider, and scroll-up history permanently disabled.
- **Root causes**:
  1. `apps/hostd/src/host.ts` polls `this.uniflo.events(curKey, 40)` where `UnifloAdapter.events()` strips `kind === "usage"` (~25% of every turn), so `r.events.length` is almost always `< 40` even while `r.more === true`. Checking `if (r.events.length < 40)` instead of `!r.more` misclassifies every normal sliding-window advance as `rewound = true` and emits `session_replace (reason: "rewind")` with only ~30 events.
  2. When >40 events arrive in the same timestamp second with strictly advancing monotonic `pos`, `newestTs <= lastPageTailTs` also triggers a false `session_replace`.
  3. Genuine `session_replace` frames omit `more` and `nextBefore`, clearing `olderCursor` on Desktop and Mobile.

## B-RT-02: `ChunkedPutManager.finish()` and `terminal.put` crash 100% on files > 8 MB (8 MB + 1 B & 160 MB)
- **Forensic symptom**: Uploading a 159.3 MB `.mp4` screen recording on macOS streamed cleanly to 99% and failed deterministically with `hc put failed: {"error":{"kind":"invalid_params","message":"at most 8 MB per put"}}`.
- **Root cause**: `apps/hostd/src/put.ts` (`ChunkedPutManager.finish()`) and `apps/hostd/src/host.ts` (`terminal.put`) unconditionally delegate `source === "hc"` uploads to `hc put`, even when file size exceeds `hc put`'s 8 MB hard limit, instead of routing/falling back to atomic move into `filesDir` (`putLocal`).

## B-RT-03: Hostd daemon log blindness on failed RPCs, slow RPCs, and file uploads
- **Forensic symptom**: During 9 consecutive 159 MB `terminal.putFinish` failures and a `3,307 ms` `browser.act` stall, the hostd daemon log recorded zero diagnostic lines.
- **Root cause**: `Host.note()` in `apps/hostd/src/host.ts` writes exclusively to the in-memory relay log ring buffer (`this.logs.push`) and never mirrors warnings, errors, file-put failures, or slow RPCs (`>= 1000 ms`) to `this.log()`.

## B-RT-04: CDP browser initial `1280x820` viewport jump (`62%` fillRatio) and blocking multi-second `browser.act`
- **Forensic symptom**: Opening an AI Chromium space on a `2293x1314` stage emitted an initial `1280x820` frame (`fillRatio = 0.624`), and interactive navigation/reload RPCs stalled for up to `3,307 ms`.
- **Root cause**: `CdpSession` hardcodes `VIEWPORT_W = 1280` / `VIEWPORT_H = 820` before the first `Page.startScreencast` instead of honoring caller-provided stage geometry, and `reload()` / interactive navigation block on `waitForLoadSignal(10_000)` + `captureOnce(true)`.
