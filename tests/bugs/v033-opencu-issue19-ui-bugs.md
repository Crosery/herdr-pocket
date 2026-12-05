# v0.3.3 Permanent Regression Ledger — GitHub Issue #19 OpenCU v0.9.2 Desktop & Mobile UI Audit Fixes

## Scope

Cross-package deterministic regression & adversarial stress tests protecting every Desktop & Mobile UI, `portalClient`, WebRTC `direct`, and `extensions` finding from GitHub Issue #19 (OpenCU `v0.9.2` audit by `Daily-AC`):

- **B-330-UI-01 (`portalClient.ts` [P1-8])**: Local macOS screen-recording capture fast-path (`subscribePortalFrames` / `shouldUseLocalMacWindowCapture`) must strictly guard with `!item.computerUse` so local macOS OpenCU and Android ADB portals are never hijacked into a 1.2s local screen-recording error loop.
- **B-330-UI-02 (`portalClient.ts` [P2-5])**: `ingestPortalStreamEvent` (`updated`), `reconcilePortalItemsForHost`, and `refreshHostPortals` must monotonically propagate `nextItem.updatedAt` (via `mergePortalItemUpdatedAt`) instead of freezing `prevItem.updatedAt`, so `agentHandoff` re-surfaces after dismissal and PiP / modal sorting reflect actual state updates while preserving `openedAtById` stack stability.
- **B-330-UI-03 (`direct.ts` [P2-3])**: `WEBRTC_LONG_SERVER_METHODS` must include `"cu.act"`, `"cu.install"`, and `"cu.doctor"` so slow OpenCU RPCs (`> 600ms`) never falsely trigger WebRTC P2P quality-gate degradation back to Relay.
- **B-330-UI-04 (`aiBrowserPip.ts` & `MobilePortalModal.tsx` [P1-8])**: OpenCU platform/mode labels must accurately distinguish Windows `foreground` (`"Windows 前台"`) from `agent-desktop` (`"Windows 虚拟桌面"`), distinguish Android Display 0 (`"Android 主屏"`) from virtual agent-desktop display (`displayId > 0`, `"Android 虚拟屏"`), and remove the dead `"Linux 虚拟桌面"` branch (always `"Linux X11"`), with 100% Desktop/Mobile parity.
- **B-330-UI-05 (`AiBrowserFloatingPiP.tsx`, `PortalTabPane.tsx`, `PortalViewerModal.tsx` [P1-8] & [P2-5])**:
  - Never render a clickable「交还 AI」button or dispatch `cu.resume` when `ownership === "stoppedByPerson"`; render a static non-interactive stopped-by-person indicator instead and allow `cu.resume` strictly when `ownership === "user"`.
  - Respect landscape Android frame aspect ratio (`frameWidth > frameHeight`) in `AiBrowserFloatingPiP` instead of hard-locking portrait `224×400` (`isPortraitComputerUseFrame`).
  - Gate interactive `portal.input` sends on `ownership === "user"` for `computerUse` portals across `PortalTabPane` and `PortalViewerModal` (`canSendPortalInputForItem`), keeping stream control (`ack`/`config`/`promptPermission`) operational.
  - Stop filtering out unowned CLI Computer Use sessions (`computerUse && !agentKey`) in `PortalViewerModal` (`filterHostPortalModalItems`) while preserving strict `agentKey` isolation for regular portals.
- **B-330-UI-06 (`AiBrowserCursorOverlay.tsx` & `MobilePortalModal.tsx` [P2-5])**: `classifyCursorOp` and `classifyMobileCursorOp` properly classify OpenCU action ops (`type_text`, `input_text`, `paste`, `press_key`, `key`, `set_value` → `"type"`; `perform_secondary_action`, `right_click`, `secondary` → `"click"`; `swipe` → `"drag"`) instead of falling back to `"move"`.
- **B-330-UI-07 (`MobilePortalModal.tsx` [P1-8] & [P2-5])**:
  - Fix mobile cursor clock-skew infinite-lifetime bug using `lastRawCursorByKey` cache keyed by raw host cursor signature (`normalizeMobilePortalCursorClock` / `normalizeIncomingPortalItemCursor`) so unchanged cursors expire cleanly after `5,500ms`.
  - Gate mobile `portal.input` sends on `ownership === "user"` for `computerUse` portals (`canSendMobilePortalInput`).
  - Include unowned CLI Computer Use sessions without `agentKey` in `useAgentPortals` (`isPortalVisibleForMobileAgent`).
- **B-330-UI-08 (`apps/mobile/src/lib/extensions.ts` [P2-5])**: `MOBILE_BUILTIN_COMPUTER_USE_PACK.license` is `"AGPL-3.0-only"` (matching `plugins/pocket/computer-use/README.md`) while keeping `upstream.license: "MIT"` for `Daily-AC/opencu`, passing `validatePluginPack`.
