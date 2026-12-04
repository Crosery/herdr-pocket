# v0.2.93 Bug Ledger — Native Browser `target="_blank"`, Loopback Range Video Decode, Indexed File Resolution, Caret Detachment, Mobile Polish & Unified `hrp` CLI

Paired executable regression & destructive chaos suite:
- `tests/bugs/v0293-browser-video-caret-mobile-hrp-bugs.test.ts`

## Defects Covered

1. **B-293-01 (Native Browser `target="_blank"` / `window.open` clicks silently dropped on macOS WKWebView)**:
   - Clicking search results with `target="_blank"` (e.g. Bing -> Bilibili) in Native Browser mode produced zero navigation or subtab events on macOS WKWebView.
   - Fix: 3-layer defense-in-depth in `apps/desktop/src-tauri/src/browser.rs` (`setJavaScriptCanOpenWindowsAutomatically(true)`, isolated `WKContentWorld::defaultClientWorld` `WKUserScript` intercepting `<a target>` / `<base target>` / `composedPath()` / `__hp_open_popup__`, page-world `window.open` two-step stub without exposing bridge token, `route_new_window_url` 450ms dedupe, and `MAX_PANELS = 24`).
2. **B-293-02 (Desktop QuickTime/large `.mp4` "无法解码此视频流" + cluttered video card & DropRail clipping)**:
   - `blob:tauri://` URLs fail hardware decoding in macOS WKWebView `AVPlayer` for large / QuickTime-branded `.mp4` recordings, and `.hp-drop-rail` clipped close badges.
   - Fix: authenticated `127.0.0.1:0` HTTP/1.1 Range media server (`apps/desktop/src-tauri/src/local_media.rs`) with `POST /stage/<token>`, `206 Partial Content` streaming, constant-time token checks, exit cleanup; sleek 16:10 poster-first `ChatInlineVideoCard` + tokenized `chat-video.css` + padded `.hp-drop-rail`.
3. **B-293-03 (Indexed/attached local files failing with "找不到了")**:
   - `~/.local/state/herdr-pocket/files` and `~/.local/state/herdr-core` were missing from both `hostd`'s `defaultAgentArtifactRoots()` and Tauri's `resolve_safe_local_target_inner`, and clicking an uploading video passed a bare filename to remote `files.read`.
   - Fix: added artifact root resolution in `apps/hostd/src/files.ts` and `apps/desktop/src-tauri/src/commands.rs` (keeping `.env` / private keys / config dirs strictly blocked) and routed uploading video clicks to `PocketLightbox`.
4. **B-293-04 (Desktop composer caret detaching from mirrored text)**:
   - `.composer-att-backdrop` used `inset: 0` with `overflow-y: hidden` while `<textarea>` reserved scrollbar width, causing cumulative wrap divergence and caret detachment.
   - Fix: exact `backdrop.style.width = ${textarea.clientWidth}px` + scroll sync + `evaluateComposerMirrorDrift` self-healing guard + `composer.mirror.drift` telemetry in `composerMirror.ts`, `ComposerAttBackdrop.tsx`, `btw-slash.css`, and `AgentsView.tsx`.
5. **B-293-05 (Mobile Assistant minimal-white card contrast parity & keyboard/return transition jolt)**:
   - Minimal-white cards lacked clear elevation borders vs PC, and global `LayoutAnimation.configureNext` + stale keyboard padding caused jarring jumps on keyboard close and back navigation.
   - Fix: tokenized `surface2` + `1px divider` card surfaces, removed global `LayoutAnimation`, added monotonic `showSeq` + pure focus-transition guard (`keyboardMetrics.ts`), `tabBarHideOnKeyboard: Platform.OS === "android"`, and `Keyboard.dismiss()` on blur.
6. **B-293-06 (Mobile Markdown preview raw HTML tags & broken layout)**:
   - Raw HTML tags (`<br>`, `<img>`, `<a>`, `<details>`, `<table>`, etc.) rendered poorly or leaked tags in mobile Markdown previews.
   - Fix: pure O(n) `normalizeMarkdownHtml` (`apps/mobile/src/lib/markdownHtml.ts`) converting common HTML into clean GFM while preserving fenced code blocks, inline code, and TS/Rust generics and stripping unsafe schemes/scripts.
7. **B-293-07 (Mobile terminal icons/Nerd Font symbols turning into mismatched emoji/circles)**:
   - Monochrome terminal icons and Nerd Font glyphs fell back to mismatched color emoji fonts or tofu boxes.
   - Fix: bundled subsetted `PocketTermSymbols.ttf` (SIL OFL 1.1 + MIT, exact `MapleMono` metrics, 1,900 codepoints) + `splitTerminalSymbolRuns` with `\uFE0E` VS15 monochrome preservation wired into `TermRow`.
8. **B-293-08 (Unified `hrp` CLI, `hrp plugin <id>`, minimal `SKILL.md`, and optional AI Browser recommendation)**:
   - Primary CLI renamed/aliased to `hrp` (`herdr-pocket` preserved), `xcu`-inspired tri-mode (`--json`/`--ai`/`--human`) output, unified `hrp plugin <cli-name> <verb>` namespace + `docs/plugin-cli-spec.md`, <= 40-line opt-in `hrp` skill with strict negative triggers, and subtle dismissible optional helper ONLY inside an installed `ai-browser` card.
