# v0.3.13 Bug Ledger — WebRTC P2P Stall Eviction Storm (Desktop Client)

## Summary

| Bug ID | Severity | Location | Origin Commit / Author | Root Cause | Status |
| --- | --- | --- | --- | --- | --- |
| `B-313-RTC-01` | P1 (`desktop`) | `apps/desktop/src/lib/direct.ts`, `apps/desktop/src/lib/relay.ts` | `7d6f621` / `19b5833` (`Crosery`) | `dialWebRtcOnce` blindly confirmed `hp-fast`/`hp-bulk` from `welcome.channels` without awaiting real `ping -> pong` traffic; `runBurstHealthProbe` used an overly tight `max(15, 0.9 * relayRtt)` budget that conflated healthy-but-slower P2P with transport failures while failing to set `burstProbeTimedOut` or evict dead links in `verifyWebRtcBeforeRehome`; routine online `device` frames called `tryDirect(id, true)` bypassing `webrtcStallBackoffMs`; and `SocketClient.call` only bypassed degraded WebRTC for interactive terminal methods or `udpLossRate > 0.02`. | Fixed in `v0.3.13` |
