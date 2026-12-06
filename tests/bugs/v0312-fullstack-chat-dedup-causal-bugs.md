# v0.3.12 Bug Ledger — Full-Stack Causal Watermark ChatUI Deduplication & Ordering

## Summary

| Bug ID | Severity | Location | Origin Commit / Author | Root Cause | Status |
| --- | --- | --- | --- | --- | --- |
| `B-312-CAUSAL-01` | P0 (`protocol`/`hostd`) | `packages/protocol/src/index.ts`, `apps/hostd/src/host.ts`, `apps/hostd/src/uniflo.ts` | `6d18789` / `6f53d88` (`Crosery`) | `terminal.send` never returned a server-side causal watermark (`hostTs`, `baselineEventId`, `baselinePos`, `sessionKey`) captured before PTY injection, leaving cold-open and cross-device clients unable to separate pre-send history from post-send echoes under arbitrary clock skew. | Fixed in `v0.3.12-beta.1` |
| `B-312-CAUSAL-02` | P0 (`mobile`) | `apps/mobile/src/lib/{store,outbox,chatFold,mobileChatDedup}.ts`, `apps/mobile/src/components/chat.tsx` | `e456f26` (`Crosery`) | Mobile `Row` and `convForFollow` dropped Uniflo `pos`/`endPos`; legacy unanchored fallback rejected active turns followed by `thinking`/`tools` when `agentStatus` lagged; missing `AppState` foreground resume refetch left optimistic bubbles stranded after background reconnects. | Fixed in `v0.3.12-beta.1` |
| `B-312-CAUSAL-03` | P0 (`desktop`) | `apps/desktop/src/lib/{chatFold,chatQueue,chatQueueLogic}.ts`, `apps/desktop/src/views/AgentsView.tsx` | `19b5833` (`Crosery`) | Desktop cold-open `buildSendOptions()` emitted a misleading empty `baselineRowIds: []` before initial load, and auto-drain/steer/interrupt paths lacked server watermarks, falling back to local clock comparisons under skew. | Fixed in `v0.3.12-beta.1` |
