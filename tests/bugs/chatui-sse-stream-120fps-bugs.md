# ChatUI 60-120fps SSE Streaming & Live Expandable Thinking Bug Ledger

- **Executable suite**: `tests/bugs/chatui-sse-stream-120fps-bugs.test.ts`
- **Scope**: Cross-platform (Desktop, H5/Harmony, Mobile) 60-120fps smooth SSE text reveal, live expandable `"思考中…"` thinking blocks, split-tail Markdown memoization, and adversarial/chaos resilience.

## Failure Modes & Regression Cases Covered

### `B-SSE-01` — 120Hz fractional truncation stall
- **Target**: `apps/desktop/src/lib/smoothStream.ts` & `apps/mobile/src/lib/smoothStream.ts` (`stepSmoothStream`)
- **Defect**: On 120Hz ProMotion (`dt = 8.333ms`), naive integer rounding (`Math.floor(speed * dt / 1000)`) drops sub-1-char steps to `0` on every frame when `speed < 120 chars/s`, stalling reveal permanently.
- **Expected**: Persist fractional `carry` across frames so 60Hz, 75Hz, 120Hz, and 144Hz reveal identically without stalling.

### `B-SSE-02` — UTF-16 surrogate pair splitting on emoji and astral CJK
- **Target**: `clampSurrogateSafeIndex` & `stepSmoothStream` (Desktop + Mobile)
- **Defect**: Slicing a streaming UTF-16 string between a high surrogate (`0xD800..0xDBFF`) and low surrogate (`0xDC00..0xDFFF`) renders corrupted replacement glyphs (`U+FFFD`) flickering at the cursor during live streaming.
- **Expected**: Every frame boundary is surrogate-pair, CRLF, and variation-selector safe (`hasLoneSurrogate === false`).

### `B-SSE-03` — Expanded live thinking block snaps shut on streaming deltas or `partial -> final`
- **Target**: `apps/desktop/src/components/ChatTimeline.tsx` (`ThinkingRowItem`, `InlineThinkingEntry`) & `apps/mobile/src/components/chat.tsx` (`ThinkingPill`, `ToolGroup`)
- **Defect**: Unconditional `useEffect(() => setOpen(Boolean(defaultOpen)), [defaultOpen])` overwrites the user's explicit expand/collapse state whenever `defaultOpen` or row streaming metadata transitions.
- **Expected**: Track `userToggledRef` + `syncCollapsibleDefaultOpen` so once the user expands or collapses a thinking block, their choice survives 50+ streaming ticks and the `partial -> final` transition.

### `B-SSE-04` — Fake typewriter replay on history load, tab switch, or session switch
- **Target**: `useSmoothStreamText` & `createSmoothStreamState` (Desktop + Mobile)
- **Defect**: Initializing `displayedLen = 0` causes existing historical conversations or newly focused tabs to re-type already received text from character 0.
- **Expected**: Mount at `displayedLen = targetText.length` (100% instant render), animating ONLY live incremental growth on active streaming rows, and snapping immediately on `!streaming`, `prefers-reduced-motion: reduce`, or hidden tab / backgrounded app.

### `B-SSE-05` — Split-tail Markdown slicing inside an open fenced code block
- **Target**: `splitStableMarkdownPrefix` (Desktop + Mobile)
- **Defect**: Splitting streaming Markdown on any `\n\n` breaks fenced code blocks (` ``` ` / `~~~`) containing blank lines, fracturing syntax highlighting and leaving unmatched fences.
- **Expected**: Track fence open/close state (CommonMark rules) and split ONLY at blank lines outside code fences; incremental scan from `splitIndex + 1` stays bit-for-bit identical to full scan while running `< 15ms` for 120 frames over a 10KB doc.

### `B-SSE-06` — Adversarial clock jitter, wake/suspend spike, text shrink, and non-prefix rewrite
- **Target**: `stepSmoothStream` & `isStreamingPrefixCompatible` (Desktop + Mobile)
- **Defect**: Backward/NaN timestamps, 60-second sleep-wake `dt` spikes, text shrinks, or non-prefix message rewrites can cause backward cursor jumps, negative slices, or mid-word morphing artifacts.
- **Expected**: Strictly monotonic non-decreasing reveal on growing text, `maxFrameDtMs` clamping on suspend spikes, and immediate clean snap on shrink or non-prefix rewrite.

### `B-SSE-07` — Inline `<think>` unclosed -> closed + answer transition & compact `activity_group` streaming handoff
- **Target**: `apps/desktop/src/lib/chatFold.ts` & `apps/mobile/src/lib/chatFold.ts`
- **Defect**: Inline `<think>` blocks streaming inside `partial: true` `assistant_message` events need live `streaming: true` while unclosed, then cleanly drop `streaming` while keeping identical row ID `${e.id}:think:0` once `</think>` closes and the assistant answer starts streaming.
- **Expected**: `foldConvEvents`, `foldConvEventsIncremental`, and Mobile `foldEvents` maintain exact parity and hand off `streaming` cleanly without altering `splitInlineThinking` public return shape.

### `B-SSE-08` — Isolated 120fps leaf isolation & cross-end `isWorking` live wiring
- **Target**: `apps/desktop/src/components/ChatTimeline.tsx`, `apps/desktop/src/views/AgentsView.tsx`, `apps/desktop/src/styles/chat-stream.css`, `apps/mobile/src/components/chat.tsx`
- **Defect**: Running `requestAnimationFrame` inside parent `ChatTimelineRows` or `AgentsView` re-renders every historical row 120 times/sec.
- **Expected**: Isolate `useSmoothStreamText` strictly inside leaf components (`StreamingThinkingDetail`, `StreamingThinkingPreview`, `StreamingAssistantBody`, `StreamingMobileThinkingBody`, `StreamingMobileAssistantBody`), pass `isWorking` from `AgentsView` to `ChatTimelineRows`, and verify Desktop + Mobile parity.
