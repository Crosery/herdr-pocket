/**
 * Persisted Mobile preferences for multi-host OAuth subscription quota alerts.
 * Mirrors Desktop `quotaAlertPrefsStore` (`QUOTA_ALERT_THRESHOLD_OPTIONS` = 10 / 20 / 30%).
 */
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import {
  DEFAULT_QUOTA_WARN_REMAINING_PCT,
  QUOTA_ALERT_THRESHOLD_OPTIONS,
} from "@herdr-pocket/protocol";
import { safeAsyncStorage } from "./store";

export type MobileQuotaAlertWarnPct = (typeof QUOTA_ALERT_THRESHOLD_OPTIONS)[number];

export function normalizeMobileQuotaWarnPct(raw: unknown): MobileQuotaAlertWarnPct {
  if (
    typeof raw === "number" &&
    (QUOTA_ALERT_THRESHOLD_OPTIONS as readonly number[]).includes(raw)
  ) {
    return raw as MobileQuotaAlertWarnPct;
  }
  return DEFAULT_QUOTA_WARN_REMAINING_PCT as MobileQuotaAlertWarnPct;
}

interface MobileQuotaPrefsState {
  alertsEnabled: boolean;
  warnRemainingPct: MobileQuotaAlertWarnPct;
  setAlertsEnabled: (enabled: boolean) => void;
  setWarnRemainingPct: (pct: MobileQuotaAlertWarnPct) => void;
}

export const useMobileQuotaPrefs = create<MobileQuotaPrefsState>()(
  persist(
    (set) => ({
      alertsEnabled: true,
      warnRemainingPct: DEFAULT_QUOTA_WARN_REMAINING_PCT as MobileQuotaAlertWarnPct,
      setAlertsEnabled: (enabled) => set({ alertsEnabled: Boolean(enabled) }),
      setWarnRemainingPct: (pct) => set({ warnRemainingPct: normalizeMobileQuotaWarnPct(pct) }),
    }),
    {
      name: "herdr-pocket.quota-prefs",
      storage: createJSONStorage(() => safeAsyncStorage),
      partialize: ({ alertsEnabled, warnRemainingPct }) => ({
        alertsEnabled,
        warnRemainingPct,
      }),
    },
  ),
);
