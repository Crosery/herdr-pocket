# v0.3.13 Bug Ledger — Immediate Mid-Turn Peer Steering (`steer_active`)

## Summary

| Bug ID | Severity | Location | Origin Commit / Author | Root Cause | Status |
| --- | --- | --- | --- | --- | --- |
| `B-313-PEER-STEER-01` | P1 (`hostd`/`protocol`) | `apps/hostd/src/peers.ts`, `apps/hostd/src/host.ts`, `packages/protocol/src/index.ts`, `apps/hostd/src/cli.ts`, `apps/hostd/src/hrpSkill.ts` | Pre-existing (`v0.3.12`) | `agent.peerMessage` (`hrp agents tell`) only pasted the envelope + `Enter` into busy peer terminals unless `--interrupt` killed the turn. On TUIs that queue `Enter` while working (such as Antigravity `agy`, which displays `▸ ... (alt+m to send immediately)`), AI-to-AI peer messages sat stranded in the terminal queue until a 10–20 minute turn ended instead of immediately steering the active turn without aborting running tools. | Fixed in `v0.3.13` |
| `B-313-PEER-STEER-02` | P1 (`hostd`) | `apps/hostd/src/peers.ts`, `apps/hostd/src/host.ts` | Pre-existing (`v0.3.12`) | Sending unsolicited terminal chords to unverified TUIs, firing `alt+m` after the target switched to an approval prompt (`blocked`) or idle state during settle, interleaving concurrent `hc.send` + `hc.keys` calls, or failing the entire peer delivery if the optional steer chord errored would corrupt peer sessions or drop already-submitted messages. | Fixed in `v0.3.13` |
