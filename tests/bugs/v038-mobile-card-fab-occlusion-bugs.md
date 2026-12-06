# v0.3.8 Bug Ledger — Mobile & H5 Card Overlap, Floating FAB Occlusion & Safe-Area Avoidance

## Summary

Tracked regressions reproducing systemic UI occlusion / text collision defects reported on real iPhone screenshots (`IMG_0198.jpg`) and audited across React Native (`apps/mobile`), H5 / HarmonyOS (`apps/desktop/src/mobile`), and Desktop (`apps/desktop/src/views/AgentsView.tsx`):

| Bug ID | Severity | Location | Root Cause | Status |
| --- | --- | --- | --- | --- |
| `B-380-OCC-01` | High | `apps/mobile/src/components/agents.tsx` (`AgentRow`, `QueuedChip`) | Middle column packed `sub` + `:port` chip + `子任务 X/Y 运行中` chip + `QueuedChip` into a single non-wrapping flex row next to `StatusPill` + `relTime` (`563c47e3`, `b52cd319`, `11cd0a67` by `Crosery`). On 375–390pt phones, chips overflowed directly on top of `5 分钟前` and crushed `sub` into a single half-clipped letter. | Fixed in `v0.3.8` |
| `B-380-OCC-02` | High | `apps/desktop/src/views/AgentsView.tsx` (`AgentRow`) | Identical sibling bug (`b52cd319`, `11cd0a67` by `Crosery`): explicit `flexWrap: "nowrap"` packed `sub`, port chip, and subagent chip in the narrow middle column next to status/time. | Fixed in `v0.3.8` |
| `B-380-OCC-03` | High | `apps/mobile/src/app/(tabs)/agents.tsx`, `apps/desktop/src/mobile/MobileAgentsTab.tsx` | Floating `position: absolute` `+ 新建` FAB (`6ae293e4`, `563c47e3` by `Crosery`) hovered directly over bottom-right agent cards and their status pills (`空闲` / `工作中`) when idle or scrolled up. | Fixed in `v0.3.8` |
| `B-380-OCC-04` | Medium | `apps/mobile/src/components/AgentsHubV3.tsx`, `apps/desktop/src/mobile/MobileAgentsTabV3.tsx`, `apps/desktop/src/styles/mobile-v3.css`, `apps/mobile/src/app/(tabs)/agents.tsx` | V3 status filter bar, V3 space headers, V3 task sub-rows, and Classic host/space headers lacked scroll/wrap/overflow containment against narrow widths (320–375pt). | Fixed in `v0.3.8` |
| `B-380-OCC-05` | Medium | `apps/mobile/src/app/(tabs)/_layout.tsx`, `apps/mobile/src/app/(tabs)/index.tsx`, `apps/mobile/src/components/AgentsHubV3.tsx`, `apps/mobile/src/app/(tabs)/devices.tsx`, `apps/mobile/src/app/(tabs)/settings.tsx`, `apps/mobile/src/components/chat.tsx` | V3 floating tab bar hardcoded `bottom: 12` ignoring `insets.bottom` (Home Indicator overlap) and hardcoded screen clearance; `chat.tsx` `showEndedRecovery` banner used `position: absolute` over chat messages. | Fixed in `v0.3.8` |
