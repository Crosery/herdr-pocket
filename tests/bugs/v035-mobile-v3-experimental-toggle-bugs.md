# Bug Ledger: v0.3.5 Opt-In Experimental Mobile UI v3 Toggle & Persistence

| ID | Severity | Files | Summary |
|---|---|---|---|
| `B-350-MOBV3-01` | P1 (`desktop`/`mobile`) | `apps/desktop/src/lib/store.ts`, `apps/mobile/src/lib/store.ts`, `apps/desktop/src/mobile/MobileAppShell.tsx`, `apps/desktop/src/mobile/MobileAgentsTabV3.tsx`, `apps/desktop/src/mobile/MobileSettingsTab.tsx`, `apps/mobile/src/components/AgentsHubV3.tsx`, `apps/mobile/src/app/(tabs)/{agents,settings,index,_layout}.tsx` | Ship experimental Mobile UI v3 (grounded host switcher with platform icons, zero redundant host pills, reused vendor/space icons, 4-tab floating capsule nav with direct Devices tab, Muse-style assistant pulse) behind an opt-in persisted `mobileUiV3` switch (default `false`) so users can switch cleanly and roll back to Classic UI in 1 tap with zero disruption. |

## Verification

- `tests/bugs/v035-mobile-v3-experimental-toggle-bugs.test.ts` exercises `settingsStore` / `updateSettings` / `parsePersistedPrefs` persistence, rollback, and malformed-storage resilience, plus live Playwright `390×844` Light & Dark visual verification.
