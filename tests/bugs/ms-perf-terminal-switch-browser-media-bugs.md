# Millisecond-Level Performance & Media Player Bug Ledger

Tracks concrete latency bottlenecks and media playback bugs across 4 pillars:
- **Pillar 1 (`B-PTY-*`)**: `Cmd+T` / Split / New Session creation latency (cold shell & subprocess overhead)
- **Pillar 2 (`B-SW-*`)**: Terminal ↔ ChatUI switch latency, reflows, & incremental timeline folding
- **Pillar 3 (`B-BRW-*`)**: Browser space creation & cold-start CDP waterfall latency
- **Pillar 4 (`B-MED-*`)**: Audio/Music display & Video preview bugs + scrubbing/Range streaming stutter

All findings are verified against repository source code and guarded by deterministic automated tests (`tests/bugs/ms-perf-terminal-switch-browser-media-bugs.test.ts`, `apps/hostd/test/perf-fast-pty-and-browser.test.ts`, `apps/desktop/test/perf-switch-and-media-player.test.ts`, and `apps/desktop/src-tauri/tests/perf_pty_and_media_range.rs`).

---

## Pillar 1: `Cmd+T` / Split / New Session Creation (`B-PTY-*`)

### `B-PTY-01` — Cold shell startup on every `Cmd+T` / `Cmd+D` (Warm Standby PTY Pool)
- **Symptom**: Opening a new local terminal (`Cmd+T`) or splitting a pane (`Cmd+D`) waits 0.5–3.0 s for a brand-new interactive shell to finish startup scripts before showing a prompt.
- **Root cause**: `apps/desktop/src-tauri/src/local_term.rs` (`local_term_create_shell`) always executes a cold `terminal.run` + `terminal.attach` on demand with no pre-warmed standby shell pool.
- **Required fix**: Maintain a bounded Warm Standby Shell Pool (`WARM_POOL_TARGET >= 1`) in `local_term.rs` tagged with `pocket.standby=1`, pre-attached in the background on warmup and refilled after claim; claim via `terminal.label` (removing `pocket.standby` and applying space/tab labels) + `terminal.keep`, resize + silent `cd` transition when `cwd` differs, and kill all unclaimed standby shells in `shutdown()`.

### `B-PTY-02` — Standby warm shells must never pollute sidebar / agents list / session restore
- **Symptom**: Pre-warmed idle `hc` terminals would leak into `HcAdapter.terminals`, sidebar lists, relay snapshots, and crash recovery if not filtered.
- **Root cause**: `apps/hostd/src/hc.ts` (`setAll`) accepted every live `hc` terminal regardless of internal standby markers.
- **Required fix**: Filter out any terminal carrying `labels["pocket.standby"] === "1"` in `HcAdapter.setAll`; once claimed (`pocket.standby` removed), the terminal immediately becomes visible.

### `B-PTY-03` — Subprocess spawn overhead on `hc.spawnTerminal` and `hc.label`
- **Symptom**: `hostd` spawns a brand-new `hc` OS process for every `spawnTerminal` and `label` call even when a persistent `hc connect` RPC child is already running.
- **Root cause**: `apps/hostd/src/hc.ts` called `run(this.hcBin, ["run", ...])` and `run(this.hcBin, ["label", ...])` directly instead of using the existing persistent channel0 JSON-RPC transport (`terminal.run`, `terminal.label`).
- **Required fix**: Route `spawnTerminal` and `label` through `this.oneShot("terminal.run", ...)` and `this.oneShot("terminal.label", ...)` first, falling back cleanly to the CLI subprocess only on transport/protocol failure.

### `B-PTY-04` — Repeated Herdr window-closed probing & serial doc lookup in `agent.create`
- **Symptom**: Creating a new session when the desktop Herdr window is closed repeats the failing window IPC call and serializes `docGet` before `spawnTerminal`.
- **Root cause**: `apps/hostd/src/host.ts` (`newTerminal`) did not cache transient `NoDesktopApp` / window-closed probes and waited for `docGet` before spawning the terminal.
- **Required fix**: Cache transient Herdr-window-closed state for a short TTL (invalidated immediately on success/change) and parallelize `docGet` with `spawnTerminal` when falling back to direct `hc` launch.

### `B-PTY-05` — Local AI session creation in `NewAgentModal` always routes through remote-style RPC waterfall
- **Symptom**: Creating a new local session (without worktree or initial task) in `NewAgentModal` waits on `rpcCall(hostId, "agent.create")` relay/hostd round-trips instead of direct local `hc` channel0 launch.
- **Root cause**: `apps/desktop/src/views/AgentsView.tsx` (`NewAgentModal.submit`) never used `native.localTermCreateShell` with `argv` for local sessions.
- **Required fix**: Add a clean local direct fast path in `NewAgentModal` (for local Mac + `!useWorktree` + `!task` + recognized local launcher `argv` via pure helper `resolveLocalDirectLauncherArgv`) with automatic fallback to `agent.create` RPC on any error.

### `B-PTY-06` — POSIX shell quoting safety for warm standby `cwd` transitions
- **Symptom**: Claiming a standby shell for a directory containing spaces, single quotes, `$()`, or backticks could break `cd` or allow command injection if naively interpolated.
- **Root cause**: Untrusted/arbitrary folder paths passed to `cd` must be strictly single-quoted.
- **Required fix**: `build_standby_cd_command` escapes every `'` as `'\''`, prefixes with a space (`HIST_IGNORE_SPACE`), rejects NUL/newline bytes, and clears stale standby output.

---

## Pillar 2: Terminal ↔ ChatUI Instant Switch & Render Isolation (`B-SW-*`)

### `B-SW-01` — `display: none` layout destruction & composer unmount/remount on Chat ↔ Terminal toggle
- **Symptom**: Switching between Terminal and ChatUI triggers full synchronous WebKit layout/style recalculation and tears down/remounts the entire `.t3-composer-shell` tree.
- **Root cause**: `apps/desktop/src/views/AgentsView.tsx` toggled `display: none` on `.chat-scroll-wrap` and conditionally unmounted `.t3-composer-shell` when `activeMode !== "chat"`.
- **Required fix**: Keep both `.chat-scroll-wrap` and `.t3-composer-shell` mounted once `chatVisited` is true inside a dedicated `.chat-pane-layer` that toggles `.is-active` / `.is-hidden` (`visibility: hidden; content-visibility: hidden; contain: layout style paint; pointer-events: none; z-index: -1`), matching `TerminalSurface`'s zero-reflow composite layer pattern.

### `B-SW-02` — Off-screen chat rows re-layout synchronously during mode switches
- **Symptom**: Long conversations with hundreds of bubbles stall frame paint when returning to ChatUI.
- **Root cause**: `apps/desktop/src/styles/chat-tools.css` did not apply `content-visibility: auto` or layout containment to timeline rows.
- **Required fix**: Add `.chat-pane-layer` composite rules and `content-visibility: auto; contain-intrinsic-size: auto 72px; contain: layout style;` on timeline rows (`.bubble-row`, `.act-group`, `.t3-inline-thought`).

### `B-SW-03` — Full `O(N)` `foldConvEvents` recomputation breaks row memoization
- **Symptom**: Appending 1 event or switching back to ChatUI re-folds the entire 500–4,000 event history from index 0, allocating brand-new `ChatRow` objects for every historical turn and forcing React reconciliation across the whole list.
- **Root cause**: `apps/desktop/src/lib/chatFold.ts` only exposed full-scan `foldConvEvents`.
- **Required fix**: Implement `foldConvEventsIncremental(prevCache, events, mode)` that caches frozen prefix rows up to the last safe turn boundary, verifies no new event mutates earlier `call_id`s or crosses the 15 s lookahead window, preserves referential equality (`===`) on unchanged prefix rows, and matches full `foldConvEvents` bit-for-bit across all 3 `ChatDisplayMode`s.

### `B-SW-04` — Incremental folding latency budget (`<2ms` on 2,000-event conversation)
- **Symptom**: Single-event streaming updates on long sessions burned 10–40 ms per burst in JS folding.
- **Root cause**: Lack of prefix checkpoint reuse in `foldConvEvents`.
- **Required fix**: `foldConvEventsIncremental` folds 1-event appends on a 2,000-event stream in `<2ms` (and faster than full re-fold).

### `B-SW-05` — Premature 2.5 s Chat DOM destruction (`chatDomHibernated`) causes 200 ms tab-return jank
- **Symptom**: Switching away from a Chat tab for 3 seconds destroyed the entire Chat DOM (`null`), causing a synchronous 150–250 ms full-DOM rebuild inside `useLayoutEffect` upon switching back.
- **Root cause**: `AgentsView.tsx` set `chatDomHibernated = true` after only `2500ms` of inactivity even for recently used tabs.
- **Required fix**: Use `foldConvEventsIncremental` in `AgentsView.tsx` and raise `chatDomHibernated` idle threshold to `60_000ms` (with `.v3-tab-layer.is-hidden` already setting `content-visibility: hidden; contain: layout style paint`), keeping recent tab returns sub-frame (`<16ms`) while still reclaiming very old idle tabs.

### `B-SW-06` — Slow local terminal pre-warm & redundant scroll reflow on Chat re-entry
- **Symptom**: Switching from Chat to Terminal within the first 180 ms missed pre-warming, and returning to Chat with unchanged scroll state triggered extra DOM writes.
- **Root cause**: `AgentsView.tsx` waited `180ms` before pre-warming local `TerminalSurface`.
- **Required fix**: Lower local terminal pre-warm delay to `40ms` so opening an agent pane pre-warms its local terminal almost immediately without blocking first paint.

---

## Pillar 3: Browser Space Creation & Opening (`B-BRW-*`)

### `B-BRW-01` — Uncached Chromium binary & CEF endpoint discovery on every browser call
- **Symptom**: Every `browser.act(open)` and `browser.status` re-probed `cef-bridge.json` over HTTP (up to 700 ms timeout) and scanned filesystem paths for Chrome/Playwright binaries.
- **Root cause**: `CdpBrowserPool` (`apps/hostd/src/portal/cdpBrowser.ts`) performed uncached discovery on every call.
- **Required fix**: Cache discovered binary/CEF resolution with a short TTL (`15_000ms`) plus immediate invalidation on launch/connect failure or env override change.

### `B-BRW-02` — 9 sequential CDP round-trips during `CdpSession.connect`
- **Symptom**: Opening every new browser tab awaited 9 independent CDP commands serially (`Page.enable`, `Runtime.enable`, `DOM.enable`, `Network.enable`, `Emulation.setFocusEmulationEnabled`, `Browser.getVersion`, `Emulation.setUserAgentOverride`, `Page.addScriptToEvaluateOnNewDocument`, `Emulation.setDeviceMetricsOverride`).
- **Root cause**: `CdpSession.connect` (`apps/hostd/src/portal/cdpBrowser.ts`) executed each `await this.cdp(...)` sequentially and re-queried `Browser.getVersion` for every tab.
- **Required fix**: Cache `cleanUa` + `userAgentMetadata` per shared browser process and run all independent CDP initialization calls concurrently in a single `Promise.all(...)` batch.

### `B-BRW-03` — Redundant HTTP `/json/list` polling loop in `resolvePageWsUrl`
- **Symptom**: After `Target.createTarget` returned `targetId`, `CdpBrowserPool` polled `GET /json/list` with 80 ms retries even though `ws://${browserHost}/devtools/page/${targetId}` is already deterministic.
- **Root cause**: `resolvePageWsUrl` always fetched `/json/list` before falling back to the direct WS URL.
- **Required fix**: Connect directly to `ws://${browserHost}/devtools/page/${targetId}` on standard Chromium targets (falling back to `/json/list` only if direct connection fails).

### `B-BRW-04` — Warm standby `about:blank` page pool (with strict popup & space isolation)
- **Symptom**: Creating a new browser space still incurred target creation + WebSocket handshake + CDP domain setup latency on the critical path.
- **Root cause**: `CdpBrowserPool` had no warm standby page pool.
- **Required fix**: Pre-warm 1 connected `about:blank` `CdpSession` for the persistent default context, track its `targetId` in `standbyTargetIds` so `Target.targetCreated` never treats it as a popup and `AiBrowserEngine.spaces` never exposes it, claim it in `<10ms` on `open()`, refill asynchronously, and dispose cleanly on `closeAll()` / `cleanupSharedBrowser()`.

### `B-BRW-05` — Blocking `captureOnce(true)` on `about:blank` & non-blocking `fastOpen` for user space creation
- **Symptom**: Opening a blank space or user-created space blocked RPC return on a synchronous JPEG screenshot (`captureOnce(true)`) and up to 4 s `loadEventFired` wait.
- **Root cause**: `CdpSession.connect` always awaited `captureOnce(true)` (even on `about:blank`) and always waited for `waitForLoadSignal(4_000)`.
- **Required fix**: Skip blocking `captureOnce(true)` when initial URL is `about:blank`, and support `fastOpen` (non-blocking navigation commit) for user-initiated space creation while preserving full load-wait semantics for AI agent calls (`actor !== "user"`).

### `B-BRW-06` — `BrowserSpacesHub` freezes modal until cookie sync + full page load finish
- **Symptom**: Clicking "创建浏览器空间" kept the modal stuck on "创建中..." for 3–10 s while waiting for cookie injection and full page load before switching into the new tab.
- **Root cause**: `apps/desktop/src/components/BrowserSpacesHub.tsx` (`handleCreateSubmit`) awaited `autoCookieSync` and `browser.act(navigate)` before calling `setCreateOpen(false)`, `openAiBrowserTab`, and `closeBrowserHub`.
- **Required fix**: Close the modal and open the live AI Browser tab immediately after `spaceId` is created, then run cookie injection strictly before initial `navigate` in the background (preserving 100% cookie-before-navigation login fidelity!).

---

## Pillar 4: Music/Audio Display & Video Preview Bugs + ms-Level Optimization (`B-MED-*`)

### `B-MED-01` — Audio scrubber `seeked` event wired to `onPause` (play state & progress loop killed on seek!)
- **Symptom**: Dragging or clicking the audio progress bar while music is playing flips the play button to paused and freezes the progress bar while audio keeps playing!
- **Root cause**: `apps/desktop/src/components/PocketMediaPlayer.tsx` bound `a.addEventListener("seeked", onPause)` where `onPause` calls `setPlaying(false)`!
- **Required fix**: Bind `"seeked"` to a dedicated `onSeeked` handler that clears waiting state, syncs scrub position, and preserves active playback + progress ticks.

### `B-MED-02` — `PocketAudioPlayer` missing `src` reset, `readyState >= 1` sync, `preload="metadata"`, error/buffer UI, and `onPointerCancel`
- **Symptom**: Switching audio tracks keeps stale duration/progress/play state; cached tracks display `00:00.00 / 00:00.00`; failed streams show no error state; pointer cancel leaves dragging stuck.
- **Root cause**: `PocketAudioPlayer` lacked `useEffect([src])`, `preload="metadata"`, initial `readyState >= 1` hydration, `buffered` bar, `waiting`/`hasError` UI, keyboard shortcuts, and `onPointerCancel`.
- **Required fix**: Bring `PocketAudioPlayer` to full feature & lifecycle parity with `PocketVideoPlayer`.

### `B-MED-03` — Playback speed (`rate`) change tears down and re-registers all media listeners
- **Symptom**: Changing playback speed (`1.0x -> 1.5x`) causes a playback UI hitch and cancels/restarts `rAF`/`rvfc`.
- **Root cause**: Both `PocketVideoPlayer` and `PocketAudioPlayer` included `rate` in the dependency array of their main media-listener `useEffect`.
- **Required fix**: Track `rateRef` and apply `playbackRate` in a lightweight dedicated `useEffect([rate])` without tearing down event listeners.

### `B-MED-04` — 60–120 Hz `currentTime` seek storm during scrubbing causes severe video/audio stutter
- **Symptom**: Dragging the video or audio progress bar causes severe stuttering and HTTP 206 storms.
- **Root cause**: `onPointerMove` wrote `el.currentTime = target` synchronously on every single pointer pixel event.
- **Required fix**: Implement `createMediaScrubController` in `apps/desktop/src/lib/mediaPlayerController.ts`: paint CSS `--pk-pct` / timecode / tooltip on every pointer frame (`120fps`), throttle live media seeks (`65ms`, preferring `fastSeek` while dragging video), and commit exact `el.currentTime` immediately on `pointerup` / `pointercancel`.

### `B-MED-05` — Overlapping `rAF`/`rvfc` loops & unmount ghost audio / hardware decoder leak
- **Symptom**: Rapid `play`/`seeked` transitions spawn overlapping `rAF` loops; closing or switching away from a media tab can leave ghost audio playing or hardware decoders held.
- **Root cause**: `tickFrame` did not cancel existing `rafId`/`rvfcId` before scheduling the next loop, and unmount cleanup did not pause/release `<video>`/`<audio>` elements.
- **Required fix**: Enforce single active loop invariant (`cancelScheduledFrame` before rescheduling) and run deterministic `releaseMediaElement(el)` (`pause`, `removeAttribute("src")`, `load`) on unmount.

### `B-MED-06` — Stale React `duration` state blocks early seeks
- **Symptom**: Seeking immediately after load can jump to `0` if React `duration` state hasn't re-rendered yet.
- **Root cause**: Pointer handlers multiplied by React state `duration` instead of reading `el.duration` live.
- **Required fix**: Use `resolveLiveMediaDuration(el, stateDuration)` across all seek and scrub handlers.

### `B-MED-07` — Rust `pocket-local://` unbounded explicit byte Range reads & non-fast `HEAD` requests
- **Symptom**: Explicit wide Range requests (e.g. `Range: bytes=0-524288000` on a 500 MB video) attempt to read hundreds of MB into memory synchronously; `HEAD` probes read the full file body unnecessarily.
- **Root cause**: `apps/desktop/src-tauri/src/lib.rs` (`parse_byte_range` and `serve_pocket_local`) only capped open-ended ranges (`bytes=N-`), not explicit wide ranges (`bytes=0-524288000`), and ignored HTTP `HEAD` method.
- **Required fix**: Cap all returned Range spans in `parse_byte_range` to `MAX_LOCAL_RANGE_CHUNK` (while preserving exact small probes like `bytes=0-1`), and short-circuit `HEAD` requests with headers + `content-length` and empty body.

### `B-MED-08` — Local codec decode error triggers huge base64 RPC fallback freeze in `WorkbenchView`
- **Symptom**: Opening an unsupported local video container (e.g. `.mkv`) triggers `onError` → `setStreamError(true)` → downloads megabytes of base64 into JS memory just to fail decoding again.
- **Root cause**: `WorkbenchView.tsx` unconditionally set `streamError = true` on any `<video>`/`<audio>` `onError`, ignoring `MediaError.code`.
- **Required fix**: Use `shouldFallbackFromLocalMediaError(mediaErrorCode)` so codec/decode errors (`3 = MEDIA_ERR_DECODE`, `4 = MEDIA_ERR_SRC_NOT_SUPPORTED`) display the crisp player error badge immediately without triggering a wasteful base64 fallback, while network/abort errors (`1`, `2`, or unknown `undefined`) still fall back cleanly.
