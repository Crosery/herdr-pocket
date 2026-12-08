# v0.3.13 Bug Ledger — False macOS Screen Recording Prompt & Relay-Independent LAN/Localhost Survival

## Summary

| Bug ID | Severity | Location | Origin Commit / Author | Root Cause | Status |
| --- | --- | --- | --- | --- | --- |
| `B-313-PERM-01` | P1 (`hostd`) | `apps/hostd/src/portal/osCapture.ts` | `675ff80` / `fd6505d` (`Crosery`) | When the live Desktop bridge socket (`desktop-portal.sock`, holding real GUI TCC Screen Recording grant) encountered a transient busy/timeout or a single minimized/hidden window (`code: 1`), `execMacHelper` / `captureWindowUncached` fell through to the unprivileged LaunchAgent helper `hp-mac-portal-v3` (`code: 2`) or `/usr/sbin/screencapture` (`"could not create image"`), poisoning `macScreenRecordingCache.denied = true` for the whole host. | Fixed in `v0.3.13` |
| `B-313-PERM-02` | P1 (`hostd`) | `apps/hostd/src/portal/index.ts` | `2b83f88` (`Crosery`) | Generic non-permission window capture fallback copy in `openPortal` and `captureFrame` included the substring `"抓屏权限"` even when `checkPermissionNote()` returned `null`, falsely triggering `SessionPortalPiP.tsx`'s `/屏幕录制\|抓屏权限\|screen_recording/i` permission prompt regex. | Fixed in `v0.3.13` |
| `B-313-PERM-03` | P1 (`desktop`) | `apps/desktop/src/lib/portalClient.ts`, `apps/desktop/src/components/SessionPortalPiP.tsx` | `1242a0c` / `e81ebcc` (`Crosery`) | Any single transient `local_portal_capture_frame` invoke rejection permanently set module-level `localBinaryCaptureSupported = false` for all portals; `status === 2` emitted Screen Recording permission copy without verifying `native.getPermissions()`; `status === 0` recovery did not clear stale `streamError` via `portal_event` `updated`; and `SessionPortalPiP.tsx` rendered `"去授权屏幕录制"` without gating on `localScreenPerm !== "granted"`. | Fixed in `v0.3.13` |
| `B-313-LAN-01` | P1 (`desktop`) | `apps/desktop/src/lib/direct.ts`, `apps/desktop/src/lib/relay.ts` | `763cd86` / `484bace` (`Crosery`) | Relay `device(online: false)` / `snapshot(online: false)` tore down healthy remote LAN/VPN/WebRTC direct links and wiped live agents to `[]`; `pollAgentsOverDirect()` returned early whenever global Relay WS was up even when a specific host was offline on Relay; and cold-starting Desktop while Relay was unreachable waited for a Relay snapshot instead of bootstrapping `127.0.0.1` loopback (`host.info` + `agents.list` + `spaces.list`) immediately. | Fixed in `v0.3.13` |

## Verification

- `node --test tests/bugs/v0313-portal-perm-and-lan-survival-bugs.test.ts`
- `cd apps/desktop && node --import ./test/_loader.mjs --test test/portal-perm-and-lan-survival.test.ts test/safety-transport-resilience.test.ts test/portal*.test.ts`
- `pnpm --filter @herdr-pocket/hostd test`
- `pnpm verify:guard`
