# Claude Code + DeepSeek Phase 3 Red-Team Attack Ledger

- **Executable suite**: `tests/bugs/claude-deepseek-redteam-phase3-bugs.test.ts`
- **Scope**: Adversarial re-attack against `#61` (`cc-ds-chat-auditor`) across Desktop & Mobile `chatFold.ts`, `turnTelemetry.ts`, and `modelsMeta.ts`.

## Bugs & Attacks Covered

### `B-RT3-06` — DeepSeek R1 prompt-prefilled orphan `</think>` dumps raw reasoning into Assistant bubble
- **Target**: `apps/desktop/src/lib/chatFold.ts` (`splitInlineThinking`) & `apps/mobile/src/lib/chatFold.ts` (`splitMobileInlineThinking`)
- **Defect**: DeepSeek R1 chat templates frequently prefill `<think>\n` in the prompt so completion emits `reasoning...\n</think>\n\nanswer` without an opening `<think>`. Both parsers short-circuit on `!lower.includes("<think")` and render the raw reasoning + `</think>` as visible assistant output.
- **Expected**: Extract the leading non-code text before a top-level orphan `</think>` / `</thinking>` as a `thinking` block while ignoring code-quoted `` `</think>` `` in normal prose.

### `B-RT3-07` — Code-quoted `</think>` & nested `<think>` inside reasoning blocks corrupt both thinking and answer
- **Target**: `apps/desktop/src/lib/chatFold.ts` & `apps/mobile/src/lib/chatFold.ts`
- **Defect**: Inner closing-tag scan uses raw `lower.indexOf("</think")` without tracking Markdown code fences, inline backtick spans, or nested `<think>` depth, prematurely closing at inline `` `</think>` `` or nested `</think>` and leaking half the thought into the answer bubble.
- **Expected**: Respect code fences, inline code spans, and nested tag depth inside `<think>`/`<thinking>` blocks.

### `B-RT3-08` — `foldConvEventsIncremental` suffers 100% cache miss across DeepSeek turns reusing `call_0`
- **Target**: `apps/desktop/src/lib/chatFold.ts` (`foldConvEventsInternal`, `foldConvEventsIncremental`)
- **Defect**: `barrierCallIds` tracks every seen `call_id` before the barrier and invalidates the entire incremental cache whenever any later turn reuses `call_0`. Because `finalizeOpenSteps()` already closed all prefix calls before a finalized `assistant_message` barrier, a later turn's `tool_call`/`tool_result` with `call_0` can ONLY mutate a prefix step if its `tool_result` event `id` matches a prefix step's `result.id` (streaming update to the same result event).
- **Expected**: Track prefix completed `result.id`s (instead of all historical `call_id`s) for barrier invalidation so multi-turn DeepSeek sessions reuse cached prefix rows with bit-for-bit `foldConvEvents` equivalence.

### `B-RT3-09` — Double-stringified JSON & stringified `todos`/`edits` arrays break Edit diffs & Todo checklists
- **Target**: `apps/desktop/src/lib/chatFold.ts` (`parseToolInputObject`, `extractInlineEditDiff`, `extractTodoEntries`)
- **Defect**: `parseToolInputObject` rejects double-encoded JSON strings (`"\"{...}\""`) and `extractTodoEntries`/`extractInlineEditDiff` fail when nested `todos`/`edits` properties arrive as JSON-stringified arrays (`"[...]"`).
- **Expected**: Unwrap up to 2 JSON string layers safely and parse JSON-stringified `todos` / `edits` / `ReplacementChunks` arrays.

### `B-RT3-10` — Gateway DeepSeek model IDs & 150 KB CPU bomb verification
- **Target**: `turnTelemetry.ts`, `modelsMeta.ts`, `chatFold.ts`
- **Coverage**: Verifies gateway-prefixed DeepSeek model IDs (`deepseek-ai/DeepSeek-R1`, `Pro/deepseek-ai/DeepSeek-V3.1`, `deepseek-v4.1-flash`, `volcengine/deepseek-r1-250120`) and enforces `<120ms` O(n) execution on 150 KB adversarial tag/backtick input.
