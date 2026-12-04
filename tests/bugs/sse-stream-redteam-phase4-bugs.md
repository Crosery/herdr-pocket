# Phase-4 Red-Team Bug Ledger: ChatUI 60–120fps SSE Streaming & Thinking Propagation

Paired executable test suite: `tests/bugs/sse-stream-redteam-phase4-bugs.test.ts`

## B-RT4-05 — `splitStableMarkdownPrefix` CommonMark Indented Fence Violation

- **Locations**: `apps/desktop/src/lib/smoothStream.ts`, `apps/mobile/src/lib/smoothStream.ts`
- **Failure**: Trimming unlimited leading spaces/tabs before fence matching violates CommonMark's 0–3 space fence indentation rule:
  1. A 4-space or tab-indented ```` ``` ```` inside an open fenced code block falsely closes the fence, causing `splitStableMarkdownPrefix` to split right inside the code block at the next blank line and corrupt both rendered Markdown halves.
  2. A 4-space indented code block containing ```` ```ts ```` falsely opens an unclosed fence and permanently locks `splitIndex = 0` for the entire remaining document, defeating O(delta) 120fps memoization.
- **Invariant**: Only 0–3 leading ASCII spaces (never tabs or >= 4 spaces) may introduce an opening or closing Markdown code fence.

## B-RT4-06 — `clampSurrogateSafeIndex` Splits Multi-Codepoint Grapheme Clusters

- **Locations**: `apps/desktop/src/lib/smoothStream.ts`, `apps/mobile/src/lib/smoothStream.ts`
- **Failure**: Only guards a single UTF-16 surrogate pair + single `FE0E/FE0F`, tearing apart ZWJ family emoji (`👨‍👩‍👧‍👦`), regional indicator flag pairs (`🇨🇳`, `🇺🇸`), Fitzpatrick skin-tone modifiers (`👍🏽`), keycap sequences (`1️⃣`), and combining diacritical marks (`é`) mid-stream.
- **Invariant**: Reveal slice boundaries must never cut inside a single extended grapheme cluster.

## B-RT4-07 — `stepSmoothStream` NaN Freeze & Non-Monotonic `lastFrameMs` Regression

- **Locations**: `apps/desktop/src/lib/smoothStream.ts`, `apps/mobile/src/lib/smoothStream.ts`
- **Failure**:
  1. Non-finite `state.lastFrameMs` or numeric options (`targetLagMs`, `minCharsPerSec`, `maxCharsPerSec`, `maxFrameDtMs`) produce `NaN` in `Math.max(...)`, bypassing `wholeStep <= 0` (`NaN <= 0` is `false`) and wedging the loop permanently at 0 progress with `carry: NaN, active: true`.
  2. A negative-`dt` clock jitter (`nowMs < state.lastFrameMs`) overwrites `lastFrameMs` backwards, causing the subsequent normal frame to compute a huge `maxFrameDtMs` burst jump.
- **Invariant**: Sanitize all numeric inputs with `Number.isFinite`, and never regress `lastFrameMs` below `state.lastFrameMs`.

## B-RT4-08 — Stuck `"思考中…"` / `running: true` / Blinking Caret After Turn Advances or Ends

- **Locations**: `apps/desktop/src/lib/chatFold.ts`, `apps/desktop/src/components/ChatTimeline.tsx`, `apps/mobile/src/lib/chatFold.ts`
- **Failure**:
  1. When a harness emits `reasoning` (or `assistant_message`) with `partial: true` and then emits `tool_call`, `assistant_message`, `turn_end`, or a subsequent `user_message` without retroactively re-sending `partial: false`, `streaming` / `streamingThinking` / `running` remain stuck `true` forever (`hasFollowingAssistant` stuck `false`, infinite spinner & `"思考中…"` in history across both standard and compact modes).
  2. Even after deleting `r.streaming`, leaving `r.partial === true` on an aborted historical `assistant` row causes Desktop `AssistantRowItem` (`row.streaming || row.partial === true`) to render a permanent blinking `.chat-stream-caret` and `data-streaming="true"`.
- **Invariant**: Any prior `partial: true` reasoning or assistant block must clear `streaming` / `streamingThinking` and finalized `partial` state once a subsequent turn event advances past it (zero rendered carets or `"思考中…"` on completed/aborted historical rows).

## B-RT4-09 — Queued Outgoing Messages vs Committed Turn-2 User Prompts

- **Locations**: `apps/mobile/src/lib/chatFold.ts` (`markMobileTailStreaming`), `apps/desktop/src/views/AgentsView.tsx` (`lastRowsSegIdx`), `apps/desktop/src/components/ChatTimeline.tsx` (`liveTailIdx`)
- **Failure**:
  1. Queueing an outgoing `pending` / `terminal_queued` (Mobile) or `outgoing` / `captured` segment (Desktop) must NOT shut off live tail streaming on the active row beneath it.
  2. Conversely, skipping a committed `user` row (`type: "user"` / `kind: "user"`) reaches backward across the Turn-2 turn boundary and resurrects Turn-1's completed historical `thinking` / `assistant` row as `"思考中…"` / `liveTail: true` whenever the user submits a new prompt and `isWorking` flips to `true`.
- **Invariant**: Skip only queued/overlay items (`pending`, `terminal_queued`, `command_result`, trailing `outgoing`/`captured` segments) — NEVER skip a committed `user` turn boundary.

## B-RT4-10 — Incremental Fold Equivalence & Streaming Clear Across `tool_call` Handoff

- **Location**: `apps/desktop/src/lib/chatFold.ts` (`foldConvEventsIncremental`, `foldConvEventsInternal`)
- **Failure**: Across multi-turn `partial: true -> false` and `reasoning(partial:true) -> tool_call` transitions (including DeepSeek `call_0` reuse), `streamingThinking` / `streaming` remained stuck `true` after `tool_call` began.
- **Invariant**: `foldConvEventsIncremental` must stay bit-for-bit equivalent to `foldConvEvents` across all streaming flips, and starting a `tool_call` after `reasoning(partial:true)` must immediately transition thinking from streaming to finalized.
