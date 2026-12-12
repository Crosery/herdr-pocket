# Mobile Walkthrough Tab Route Sync Bugs

Executable regression ledger for Expo mobile walkthrough tab synchronization (`MobileWalkthroughOverlay.tsx`).

| ID | Affected area | Root cause & commit attribution | Fix & invariant |
| --- | --- | --- | --- |
| `MW-01` | `apps/mobile/src/components/MobileWalkthroughOverlay.tsx` (`f701eb4cb` / Crosery) | Walkthrough step-navigation `useEffect` only ran on `[active, step]` and ignored Expo Router `pathname` updates. Entering Demo and tapping an online computer in `devices.tsx` navigated to `/agents?host=<id>`, switching the real tab to `Agents`, while step 1 stayed stuck on `Devices` (`先看「设备」页…` / `当前已切到真实「设备」页…`). | Extracted pure route-sync state machine (`apps/mobile/src/lib/mobileWalkthrough.ts`), reconciled user-initiated tab switches synchronously on render + effect without clobbering route query params (`?host=`), preserved existing card styling and single compass hint row, and guarded programmatic transitions + async `closeTour`. |
