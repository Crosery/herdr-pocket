# Uncapped Native Refresh Rate & Comfortable Streaming Visuals (`B-UHZ-01`..`B-UHZ-05`)

## Summary

Regression & adversarial stress ledger locking uncapped high-refresh-rate delivery (144Hz / 165Hz / 240Hz / 360Hz / 480Hz+) across browser portal streams, CEF host/engine, and ChatUI SSE streaming, plus visual comfort & zero-jump settle guarantees for Desktop, H5/Harmony, and Mobile.

## Bugs Locked

- **`B-UHZ-01`**: `PortalManager.subscribe` / dynamic config / window loop (`apps/hostd/src/portal/index.ts`), `portalClient.ts`, `AiBrowserTabPane.tsx`, `cef_host.rs`, `cdpBrowser.ts`, and CEF `engine.rs` previously hard-capped local refresh rates at `60` / `120` fps (`Math.min(120, ...)`, `Math.max(16, ...)`, `Math.min(60, ...)`, `.clamp(30, 120)`). Verified uncapped up to `480fps` / native display Hz (`144/165/240/360/480Hz`).
- **`B-UHZ-02`**: `smoothStream.ts` (Desktop & Mobile) previously used a linear step capped at `8000 chars/s` with abrupt deceleration. Verified analytical exponential ease-out (`backlog * (1 - exp(-dt / targetLagMs))`) runs identically across `60Hz / 120Hz / 144Hz / 240Hz / 360Hz / 480Hz` with uncapped burst catch-up and smooth deceleration into rest.
- **`B-UHZ-03`**: `displayRefreshRate.ts` `probeViaRaf()` rejected frame deltas `< 3ms` (dropping 360Hz/480Hz samples). Verified `dt >= 2` acceptance while preserving `quantizeRefreshRateHz` contracts.
- **`B-UHZ-04`**: ChatUI streaming visuals previously used a harsh step-blinking vertical pipe and flat unmasked thinking blocks that could jump padding/height when streaming ended or freeze invisible on unfocused blur. Verified liquid-sheen `"思考中…"`, soft breathing orb indicator (`border-radius: 999px`), shared zero-jump reading-card geometry, scroll-edge fade masks (`.has-fade-top` / `.has-fade-bottom`), isolated `StreamingElapsed` in both standalone and grouped thinking rows, blurred/idle animation pause, zero hardcoded `#fff/#000`, reduced-motion fallback, and Mobile soft orb + zero-jump thinking card parity.
- **`B-UHZ-05`**: Destructive 480Hz / 64KB adversarial burst with astral CJK + ZWJ grapheme clusters + sub-millisecond jitter + `NaN`/backward clock injection drains completely and monotonically within `< 80ms` total JS across Desktop & Mobile engines.
