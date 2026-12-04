# Desktop & Mobile Phase 2 Red-Team Attack Ledger (`v0.2.88` post-merge)

- **Executable suite**: `tests/bugs/desktop-redteam-phase2-bugs.test.ts`
- **Scope**: Adversarial re-attack against merged `v0.2.88` desktop & mobile fixes (`sessionEventsCache`, `shellStore`, `App.tsx`, `chatImages`, `videoAttachments`, `uploadLargeFile`, `ChatTimeline`, real Headless Chromium layout).

## Bugs & Attacks Covered

### `B-RT2-03` — Shared-`pos` tail clamping permanently loses sibling events on scroll-up
- **Target**: `apps/desktop/src/lib/sessionEventsCache.ts` (`setCachedSessionEvents`) & `apps/desktop/src/views/AgentsView.tsx` (hibernation trim)
- **Defect**: Fixed-count `.slice(-160)` / `.slice(-120)` cuts inside a multi-event Uniflo step sharing the same `pos` and sets `olderCursor = clamped[0].pos`. Because Uniflo `/events?before=<pos>` uses strict `<`, every trimmed event sharing `clamped[0].pos` is permanently unrecoverable.
- **Expected**: Either retain all leading siblings sharing `clamped[0].pos` (preferred) or advance the clamp boundary to a clean `pos` transition so `olderCursor` strictly separates retained events from older events.

### `B-RT2-04` — `closeBrowserHub("explicit")` wrongly arms 260ms Radix dismiss debounce
- **Target**: `apps/desktop/src/shell/shellStore.ts` (`closeBrowserHub`, `toggleBrowserHub`)
- **Defect**: `closeBrowserHub(reason)` sets `lastBrowserHubDismissAt = Date.now()` unconditionally for both `"explicit"` and `"dismiss"`, causing `Cmd+Opt+B` (`toggleBrowserHub()`) within 260ms of clicking a card, closing via `X`, or pressing `Esc` to be silently swallowed.
- **Expected**: Only `reason === "dismiss"` should arm `lastBrowserHubDismissAt`; `"explicit"` should clear it to `0`.

### `B-RT2-05` — `App.tsx` focus cookie sync ignores split-pane native web tabs
- **Target**: `apps/desktop/src/App.tsx` (`onAutoCookieRefresh`)
- **Defect**: Checks only top-level `shellStore.get().tabs.some((t) => t.kind === "web")`, which returns `false` when a native browser pane is split beside an Agent tab (`tab.kind === "agent"` with a `web` leaf inside `tabLeaves(tab)`).
- **Expected**: Inspect `tabLeaves(t).some((l) => l.content.kind === "web")`.

### `B-RT2-06a` & `B-RT2-06b` — Video paths containing `#` are destroyed on Desktop & Mobile
- **Target**: `apps/desktop/src/lib/chatImages.ts` (`cleanVideoTarget`, regexes) & `apps/mobile/src/lib/videoAttachments.ts` (`cleanMobileAttachmentLine`)
- **Defect**: `.replace(/[?#].*$/, "")` strips everything from `#` onward, turning `/Users/demo/Movies/Screen Recording #1.mp4` into `/Users/demo/Movies/Screen Recording `, failing extension validation and rendering zero `<video>` previews.
- **Expected**: Only strip trailing URL query/fragment when preceded by an actual video extension (or preserve literal `#` inside local filesystem paths).

### `B-RT2-07` — `uploadRemoteFile` skips `ensureLocalHostDeviceId()` when store is uncached
- **Target**: `apps/desktop/src/lib/uploadLargeFile.ts` (`uploadRemoteFile`)
- **Defect**: Reads `localHostIdStore.get()` synchronously; if called before async startup hydration resolves, `isLocalHost` evaluates `false` and permits WebRTC/P2P classification for the local machine.
- **Expected**: Resolve `localHostIdStore.get() ?? (native.available() ? await ensureLocalHostDeviceId() : null)` at the top of `uploadRemoteFile`.

### `B-RT2-08` — Real Headless Chrome chaos verification
- **Target**: `ChatTimeline.tsx`, `chat-video.css`, `chatFold.ts`, `chatLayoutTelemetry.ts`
- **Coverage**: 4K portrait (`2160×3840`) `<video>` CSS containment (`<= 340px` width, `<= 224px` stage height, zero horizontal overflow), 500 tool-only events collapse + `underfilled_with_more` detection, genuinely short 2-message chat zero-false-alarm, and hostile/fenced video URL rejection.
