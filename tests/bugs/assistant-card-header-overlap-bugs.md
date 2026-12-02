# Xiaoyang Assistant Card Header Overlap & Page-Switch Bug Ledger (`apps/desktop/src/**`)

Executable failing-first TDD regressions reproducing the visual overlap defect inside the Xiaoyang (`AssistantView`) panel where the card CTA button (`打开相关 Agent →` on notice cards, and sibling `查看目标 Agent` on action cards) paints directly on top of the card header's status pill (`· 还在跑`) whenever jumping from another page, Space, or panel back to the assistant view.

All tests in [`tests/bugs/assistant-card-header-overlap-bugs.test.ts`](./assistant-card-header-overlap-bugs.test.ts) combine:

- Real React SSR rendering of `<AssistantView />` (`react-dom/server` `renderToStaticMarkup` wrapped in `<ToastProvider>`).
- Real state transitions through `shellStore` (`setSelectedSpace`, `showPanel`) and `assistantStore` (`applyAssistantState`) matching the exact navigation steps ("从其他页面跳转到这个页面").
- Deterministic CSS cascade, selector-specificity, `@container assistant-pane` evaluation, and WebKit sticky-layer containment modeling across `app.css`, `shell.css`, `assistant-call.css`, and `mobile-parity.css`.

Every case currently fails strictly on `AssertionError [ERR_ASSERTION]` on commit `93f74bf`.

## Reproduction Command

Run standalone from the repository root (zero external loader required):

```sh
node --test tests/bugs/assistant-card-header-overlap-bugs.test.ts
```

## Summary

| Bug ID | Area | Target Files | Test Case | Status |
| --- | --- | --- | --- | --- |
| `BUG-XIAOYANG-OVLP-001` | Unscoped `.term-key.accent:last-child` Sticky Leak | `apps/desktop/src/styles/app.css`, `apps/desktop/src/views/AssistantView.tsx` | `BUG-XIAOYANG-OVLP-001: unscoped .term-key.accent:last-child must NOT leak position:sticky or horizontal fade shadow onto assistant card buttons outside .term-keybar` | Verified Failing |
| `BUG-XIAOYANG-OVLP-002` | Notice Card Header Overlap & Narrow Geometry | `apps/desktop/src/views/AssistantView.tsx`, `apps/desktop/src/styles/app.css`, `apps/desktop/src/styles/assistant-call.css` | `BUG-XIAOYANG-OVLP-002: real SSR notice card with pulsing status pill ('· 还在跑'), timestamp, and '打开相关 Agent' CTA enforces non-overlapping geometry across 260px-360px drawers and wide views` | Verified Failing |
| `BUG-XIAOYANG-OVLP-003` | Page / Space / Panel Jump Trigger | `apps/desktop/src/views/AssistantView.tsx`, `apps/desktop/src/shell/ShellWork.tsx`, `apps/desktop/src/styles/app.css`, `apps/desktop/src/styles/shell.css` | `BUG-XIAOYANG-OVLP-003: jumping from another Space/panel/page back to Xiaoyang ('从其他页面跳转到这个页面') must remount with zero sticky elements inside .chat-scroll` | Verified Failing |
| `BUG-XIAOYANG-OVLP-004` | Sibling Action Card Sticky CTA & Broken `.between.wrap` | `apps/desktop/src/views/AssistantView.tsx`, `apps/desktop/src/styles/app.css` | `BUG-XIAOYANG-OVLP-004: sibling audit — Assistant Action cards ('查看目标 Agent' button and '.between.wrap' pending status row) must never stick-overlap or fail to wrap in narrow drawers` | Verified Failing |
| `BUG-XIAOYANG-OVLP-005` | Multi-Verdict, Multi-Shell & Narrow Card Width Audit | `apps/desktop/src/views/AssistantView.tsx`, `apps/desktop/src/styles/assistant-call.css`, `apps/desktop/src/styles/app.css` | `BUG-XIAOYANG-OVLP-005: sibling audit across all 7 notice verdicts, legacy kinds, desktop/H5/HarmonyOS shells, and React Native mobile parity` | Verified Failing |
| `BUG-XIAOYANG-OVLP-006` | Decoupled Card CTA & Protected Test Compatibility | `apps/desktop/src/views/AssistantView.tsx`, `apps/desktop/src/styles/app.css`, `apps/desktop/src/styles/assistant-call.css` | `BUG-XIAOYANG-OVLP-006: AssistantView card CTAs must decouple from terminal-keybar .term-key class while preserving protected assistantCallUi contracts` | Verified Failing |

---

## Root-Cause Diagnosis

### 1. Physical Overlap Cause — Unscoped Global `.term-key.accent:last-child` (`app.css:4667-4671`) Reused by Assistant Cards (`AssistantView.tsx:433, 461`)

- In `apps/desktop/src/styles/app.css` (lines 4651–4671), the U16 terminal keybar rule intended to pin the final accent key (Enter) inside a horizontal `.term-keybar` scroll strip was written **without a `.term-keybar` ancestor qualifier**:

  ```css
  .term-key.accent:last-child {
    position: sticky;
    right: 0;
    box-shadow: -8px 0 10px -4px var(--surface);
  }
  ```

- In `apps/desktop/src/views/AssistantView.tsx`, both proactive notice cards (line 461) and confirmation action cards (line 433) reuse `className="term-key accent"` on the **`:last-child`** button inside `<div className="stack">`:
  - Notice card (`AssistantView.tsx:460–464`): `<button className="term-key accent" style={{ alignSelf: "flex-start" }}>打开相关 Agent →</button>`
  - Action card (`AssistantView.tsx:432–437`): `<button className="term-key accent" style={{ alignSelf: "flex-start", ... }}><span>查看目标 Agent</span><ChevronRight size={13} /></button>`
- Because both buttons are `:last-child` of `.stack`, they unexpectedly inherit `position: sticky; right: 0; box-shadow: -8px 0 10px -4px var(--surface);` — even though `.term-keybar` is not even rendered anywhere in `apps/desktop/src/**/*.tsx`.
- In normal flex layout, the button still reserves its `~30px` slot at the bottom of `<div className="stack">` (leaving a visible `~36px` empty gap at the bottom of every card), while its composited sticky layer jumps to `(0, 0)` of `.stack`, painting directly over row 0 (`.between` containing the `.pk-badge` status pill `· 还在跑` and timestamp). The GPU-animated `<span className="status-dot breathe" />` (`opacity` + `transform` keyframe) composites on top of the button's left edge while the badge text and pill sit underneath, alongside the leaked `-8px 0 10px -4px var(--surface)` horizontal fade shadow.

### 2. Why Jumping From Another Page / Space / Panel Triggers It ("从其他页面跳转到这个页面")

- **Conditional unmount -> remount on navigation**:
  - **Desktop Shell v3** (`apps/desktop/src/shell/ShellWork.tsx:3644-3724`, `apps/desktop/src/shell/shellStore.ts:789-802` `resolvePanelForSpace`): switching Spaces where `panelBySpace` transitions from `null | "files" | "git"` to `"assistant"`, or switching right-hand panels via `showPanel`/`togglePanel`, freshly mounts `<AssistantView />` inside `<div className="v3-pane-body v3-panel-body assistant">`.
  - **Legacy Desktop & Mobile H5 / HarmonyOS** (`apps/desktop/src/App.tsx:633`, `apps/desktop/src/mobile/MobileAppShell.tsx:101`): `{tab === "assistant" ? <AssistantView ... /> : null}` similarly unmounts and remounts `<AssistantView />` on every tab jump.
- **Double CSS containment + synchronous mount `scrollTop` jump**:
  - `.v3-pane-body` (`apps/desktop/src/styles/shell.css:2199-2206`) applies `contain: layout paint style;`.
  - `.assistant-pane-root` (`apps/desktop/src/styles/assistant-call.css:4-16`) applies `container-type: inline-size; container-name: assistant-pane;` (a second containment boundary).
  - `.chat-scroll` (`apps/desktop/src/styles/app.css:1021-1029`) has `overflow-y: auto` (implicitly `overflow-x: auto`, making it the scroll container for `position: sticky; right: 0;`).
  - Immediately upon mount with cached `assistantStore.items` (while `loadAssistant()` concurrently fetches and calls `applyAssistantState`), `AssistantView.tsx:177-181` synchronously sets `el.scrollTop = items.length || busy ? el.scrollHeight : 0;`.
  - Under WebKit (`WKWebView`), mounting `position: sticky; right: 0;` (`top: auto`) vertical flex items inside nested `contain: layout paint style` + `container-type: inline-size` with an immediate programmatic `scrollTop` jump corrupts the sticky layer's Y offset to `(0, 0)` of `.stack`, causing every card's `打开相关 Agent →` button to paint directly on top of the top status pill.

### 3. Sibling Audit Findings

1. **Action Card CTA (`AssistantView.tsx:433`)**: `查看目标 Agent` is also `<button className="term-key accent">` as `:last-child` of `.stack` — identical sticky overlap bug.
2. **Action Card Status Row (`AssistantView.tsx:418`, `app.css:80-89`)**: `<div className="between wrap">` expects wrapping for badge + `[取消] [确认执行]`, but `app.css` only defines `.row.wrap { flex-wrap: wrap; }`, leaving `.between.wrap` non-wrapping in `260px-320px` drawers.
3. **Pulsing Status Dot Flex Squish (`PocketUI.tsx:159`, `app.css:828-833`)**: `.status-dot` omits `flex-shrink: 0;`, allowing narrow truncated `.pk-badge` pills to compress the 7px indicator dot.
4. **Narrow Desktop Card Width Parity (`app.css:1031-1046`, `assistant-call.css:134-143` vs `mobile-parity.css:601-613`)**: `.mp-shell .bubble-row.is-card` and `.pk-card` explicitly set `width: 100%`, whereas desktop `.bubble-row.is-card` inherits `align-items: flex-start` with no `width: 100%` on `.pk-card`.
5. **Cross-Platform Matrix**:
   - Desktop Shell v3 (`ShellWork.tsx:3718`): **Affected**
   - Desktop Full-Screen Tab (`App.tsx:633`): **Affected**
   - Mobile H5 / PWA & HarmonyOS NEXT (`MobileAppShell.tsx:101`, `apps/harmony`): **Affected** (bundles `apps/desktop` + `app.css`)
   - React Native iOS/Android (`apps/mobile/src/components/notice.tsx`, `apps/mobile/src/app/(tabs)/index.tsx`): **Clean** (`AgentLink` uses normal-flow `<Pressable>` inside `<View>`, does not load desktop CSS).

### 4. Existing Protected Test Compatibility Notes

Fixes satisfying this suite must preserve all existing contracts in `apps/desktop/test/assistantCallUi.test.ts`, `apps/desktop/test/assistantNoticeVerdicts.test.ts`, `apps/desktop/test/mobileParity.test.ts`, `apps/desktop/test/composer.test.ts`, and `apps/desktop/test/voiceWakeHud.test.ts`:

- Keep `.assistant-pane-root { container-type: inline-size; container-name: assistant-pane; }` and `.v3-panel-body.assistant > .assistant-pane-root { overflow: hidden; }` intact.
- Keep `call-overlay` pane-scoped (`position: absolute; inset: 0;`), zero hardcoded `#fff`/`#000`, and zero emojis.
- Keep all 7 `noticeBadgeVisual` verdicts and tones unchanged.
