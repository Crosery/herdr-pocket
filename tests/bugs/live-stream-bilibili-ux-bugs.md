# Live ChatUI SSE Streaming, Bilibili Browser Click/Tab Focus & Concise UI Copy Bug Ledger

- **Executable suite**: `tests/bugs/live-stream-bilibili-ux-bugs.test.ts`
- **Scope**: Live ChatUI arrival streaming across Desktop and Mobile (JSONL block flushes + incremental SSE chunks without replaying history), Bilibili browser click/popup/tab switching across Native WKWebView and AI CDP Chromium, and concise browser creation UI copy free of hardcoded FPS caps.

## Failure Modes & Regression Cases Covered

### `B-UX-01` — Live ChatUI shows zero visible streaming output on JSONL block flushes / turn-end arrivals
- **Target**: `apps/desktop/src/lib/smoothStream.ts`, `apps/mobile/src/lib/smoothStream.ts`, `apps/desktop/src/components/ChatTimeline.tsx`, `apps/desktop/src/views/AgentsView.tsx`, `apps/mobile/src/components/chat.tsx`
- **Defect**: `useSmoothStreamText` always mounted at `displayedLen = targetText.length`, and snapped immediately on `streaming = false`. Harnesses (Claude Code / Codex / OMP / DeepSeek via Uniflo) that flush complete JSONL assistant or thinking blocks on a row's first render animated 0 characters, making ChatUI appear completely static.
- **Expected**: Track per-session live arrivals via `createLiveArrivalTracker` / `updateLiveArrivalTracker` (with `emptyReady` support for brand-new empty chats). Initial history hydration, agent/subagent switches, full `session_replace`, and prepended older history (`loadOlderEvents`) NEVER animate (zero fake replay). Freshly arrived `assistant` and `thinking` rows (standalone and folded inside `activity_group`) animate smoothly from char 0 to 100% (`animateFromStart: true`, `allowDrainAfterStop: true`) at uncapped display Hz while preserving instant snap on `instant` / reduced-motion / hidden-tab / shrink / rewrite.

### `B-UX-02` — Bilibili search/video clicks ignored and clicking Tab 1 fails to switch/focus
- **Target**: `apps/desktop/src-tauri/src/browser.rs`, `apps/desktop/src/lib/bridge.ts`, `apps/desktop/src/views/WorkbenchView.tsx`, `apps/desktop/src/shell/ShellWork.tsx`, `apps/hostd/src/portal/cdpBrowser.ts`, `apps/hostd/src/aiBrowserEngine.ts`, `apps/desktop/src/components/AiBrowserTabPane.tsx`
- **Defect**:
  1. Native WKWebView `.on_new_window` routed `target="_blank"` / `window.open` (used by Bilibili search submit and every video card) to the external system browser while leaving Pocket frozen on the old page.
  2. Native subtab bar (`WorkbenchView.tsx`) marked `isCur = st.id === tab.id || st.id === browserSpace.activeTabId` and gated clicks behind `if (!isCur)`, locking out Tab 1 whenever the two diverged.
  3. AI Browser Chromium launch args lacked `--disable-popup-blocking`, and `tabs.switch` / popup attach NEVER called `Target.activateTarget` or `Page.bringToFront`, leaving backgrounded `p1` unfocused/stale.
  4. Concurrent un-serialized `down` and `up` pointer RPCs could execute `mouseReleased` before `mousePressed` (or without preceding `mouseMoved`), causing Chromium to drop clicks.
  5. `AiBrowserTabPane.tsx` gated subtab clicks behind `if (!pg.active)` and omitted `active` / `space?.pages.length` from `stageRect` measurement dependencies.
- **Expected**: Route native `on_new_window` URLs into in-app subtabs (`new_window` event -> `onOpenSubTabUrl`), serialize discrete pointer/key inputs in both `AiBrowserTabPane` and `CdpSession`, pass `--disable-popup-blocking`, call `Target.activateTarget` + `Page.bringToFront` + `emitSpaceChanged` + `captureOnce(true)` on tab switch, and allow reliable subtab switching back to Tab 1.

### `B-UX-03` — Bloated browser modal copy and hardcoded `120fps` / `45fps` / `24fps` / `10fps` UI caps
- **Target**: `apps/desktop/src/components/BrowserSpacesHub.tsx`, `apps/desktop/src/components/AiBrowserTabPane.tsx`, `apps/desktop/src/views/WorkbenchView.tsx`
- **Defect**: Browser creation dialog and toolbars displayed multi-sentence descriptions and hardcoded `120fps` / `45fps` / `24fps` / `10fps` limits despite uncapped rendering.
- **Expected**: Concise human UI labels (`原生浏览器`, `AI 浏览器`, `无痕空间`, `原生`, `远程`) with zero hardcoded FPS cap copy or verbose essay descriptions.
