/**
 * Mobile 1-2 tap quota quick-switch bar, topbar quota status dot, inline post-switch
 * recovery banner, and single-session error-card "Switch & Resume" action.
 */
import { memo, useCallback, useMemo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type {
  Agent,
  HostQuotaProviderGroup,
  ManagedAccountProvider,
  QuotaAlertItem,
  RegisteredAccountView,
} from "@herdr-pocket/protocol";
import {
  buildMobileQuickSwitchPlans,
  countStuckAgentsForHostProvider,
  formatMobileRecoveryReceipt,
  invokeMobileRecoverStuck,
  invokeMobileSwitchAndRecover,
  pickBestMobileFallbackAccount,
  resolveMobileHarnessManagedProvider,
  summarizeMobileTopbarQuotaDot,
  type MobileHostRpcInvoker,
  type MobileQuickSwitchPlan,
  type MobileTopbarQuotaDotState,
} from "../lib/mobileQuotaRecoveryClient";
import { call } from "../lib/relay";
import { useLive } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, type Palette } from "../theme/tokens";
import { MobileAccountManageStrip } from "./MobileAccountManageStrip";

export {
  buildMobileQuickSwitchPlans,
  countStuckAgentsForHostProvider,
  formatMobileRecoveryReceipt,
  pickBestMobileFallbackAccount,
  resolveMobileHarnessManagedProvider,
  summarizeMobileTopbarQuotaDot,
  type MobileQuickSwitchPlan,
  type MobileTopbarQuotaDotState,
};

const hostRpc = call as unknown as MobileHostRpcInvoker;

/** Lightweight topbar quota status dot button that opens MobileQuotasModal in 1 tap. */
export const MobileQuotaStatusDotButton = memo(function MobileQuotaStatusDotButton({
  state,
  palette: p,
  onPress,
  testID = "mobile-topbar-quota-dot",
}: {
  state: MobileTopbarQuotaDotState;
  palette: Palette;
  onPress: () => void;
  testID?: string;
}) {
  if (!state.visible) return null;
  const dotColor =
    state.severity === "exhausted" || state.severity === "critical"
      ? p.error
      : state.severity === "warn"
        ? p.warn
        : p.mint;
  const highlight = state.severity !== "ok";

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={state.label}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => ({
        height: 36,
        minWidth: 36,
        paddingHorizontal: highlight ? 9 : 8,
        borderRadius: 18,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 5,
        backgroundColor: pressed
          ? p.surface3
          : state.severity === "exhausted" || state.severity === "critical"
            ? p.errorContainer
            : state.severity === "warn"
              ? p.warnContainer
              : p.surface2,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: state.severity === "exhausted" || state.severity === "critical" ? p.errorBorder : p.divider,
      })}
    >
      <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: dotColor }} />
      <MaterialCommunityIcons
        name="gauge"
        size={16}
        color={state.severity === "exhausted" || state.severity === "critical" ? p.error : state.severity === "warn" ? p.warn : p.ink}
      />
      {state.stuckCount > 0 ? (
        <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: p.error }}>{state.stuckCount}</Text>
      ) : null}
    </Pressable>
  );
});

/** Top quick-switch & post-switch recover banner mounted inside MobileQuotasModal (`<= 10` lines). */
export const MobileQuotaQuickSwitchBar = memo(function MobileQuotaQuickSwitchBar({
  groups,
  alerts,
  accounts,
  onlineHosts,
  recentSwitch,
  onAfterRecover,
  onClearRecentSwitch,
}: {
  groups: readonly HostQuotaProviderGroup[];
  alerts: readonly QuotaAlertItem[];
  accounts: readonly RegisteredAccountView[];
  onlineHosts: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  recentSwitch?: { readonly hostId: string; readonly provider: ManagedAccountProvider; readonly accountLabel: string } | null;
  onAfterRecover: (hostId: string, provider: ManagedAccountProvider) => Promise<void>;
  onClearRecentSwitch?: () => void;
}) {
  const p = usePalette();
  const agentsByHost = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const [runningKey, setRunningKey] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const plans = useMemo(
    () => buildMobileQuickSwitchPlans({ groups, alerts, accounts, agentsByHost, devices, onlineHosts }),
    [accounts, agentsByHost, alerts, devices, groups, onlineHosts],
  );
  const topPlan = plans[0] ?? null;

  const recentStuckCount = useMemo(
    () =>
      recentSwitch
        ? countStuckAgentsForHostProvider(agentsByHost, devices, recentSwitch.hostId, recentSwitch.provider)
        : 0,
    [agentsByHost, devices, recentSwitch],
  );

  const handleOneTapSwitch = useCallback(
    async (plan: MobileQuickSwitchPlan) => {
      const key = `${plan.hostId}:${plan.provider}`;
      setRunningKey(key);
      setReceipt(null);
      try {
        const res = await invokeMobileSwitchAndRecover(hostRpc, plan.hostId, {
          provider: plan.provider,
          accountId: plan.targetAccount.id,
          recoverStuck: true,
          scope: "quota_stuck_only",
          autoContinue: true,
          trigger: "manual",
        });
        setReceipt(formatMobileRecoveryReceipt(res));
        if (res.ok) await onAfterRecover(plan.hostId, plan.provider);
      } catch (err) {
        setReceipt({ tone: "error", text: `换号续跑失败：${err instanceof Error ? err.message : String(err)}` });
      } finally {
        setRunningKey(null);
      }
    },
    [onAfterRecover],
  );

  const handleRecoverRecent = useCallback(async () => {
    if (!recentSwitch) return;
    setRunningKey(`recover:${recentSwitch.hostId}:${recentSwitch.provider}`);
    setReceipt(null);
    try {
      const res = await invokeMobileRecoverStuck(hostRpc, recentSwitch.hostId, {
        provider: recentSwitch.provider,
        scope: "quota_stuck_only",
        autoContinue: true,
      });
      setReceipt({
        tone: res.ok ? "ok" : "error",
        text: res.summaryText || (res.ok ? `已重拉并续跑 ${res.resumed.length} 个受阻会话` : res.error || "重拉失败"),
      });
      onClearRecentSwitch?.();
      if (res.ok) await onAfterRecover(recentSwitch.hostId, recentSwitch.provider);
    } catch (err) {
      setReceipt({ tone: "error", text: `重拉失败：${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setRunningKey(null);
    }
  }, [onAfterRecover, onClearRecentSwitch, recentSwitch]);

  if (!topPlan && !(recentSwitch && recentStuckCount > 0) && !receipt && onlineHosts.length === 0) return null;

  const pctText = typeof topPlan?.targetRemainPct === "number" ? `（剩 ${Math.round(topPlan.targetRemainPct)}%）` : "";
  const primaryLabel = topPlan
    ? topPlan.stuckCount > 0
      ? `一键换高额号并续跑 ${topPlan.stuckCount} 个会话`
      : `一键换高额号：${topPlan.targetAccount.label}${pctText}`
    : "";

  return (
    <View testID="mobile-quota-quick-switch-bar" style={{ gap: space.sm }}>
      {topPlan ? (
        <View style={{ backgroundColor: p.accentContainer, borderRadius: radius.md, borderWidth: 1, borderColor: p.accentBorder, padding: space.md, gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <MaterialCommunityIcons name="lightning-bolt" size={18} color={p.accentText} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.accentText }}>
                {topPlan.providerTitle} 额度已耗尽 · 推荐切至 {topPlan.targetAccount.label}{pctText}
              </Text>
              <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>
                仅重拉受阻会话，自动跳过健康运行中的会话
              </Text>
            </View>
          </View>
          <Pressable
            testID="mobile-quota-one-tap-switch-btn"
            disabled={runningKey !== null}
            accessibilityRole="button"
            accessibilityLabel={primaryLabel}
            onPress={() => void handleOneTapSwitch(topPlan)}
            style={({ pressed }) => ({
              minHeight: 40,
              borderRadius: radius.pill,
              paddingHorizontal: 14,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? p.primaryPressed : p.primary,
              opacity: runningKey !== null ? 0.6 : 1,
            })}
          >
            <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.onPrimary }}>
              {runningKey === `${topPlan.hostId}:${topPlan.provider}` ? "正在换号并续跑…" : primaryLabel}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {recentSwitch && recentStuckCount > 0 ? (
        <View testID="mobile-quota-inline-recover-banner" style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: space.md, paddingVertical: 10, borderRadius: radius.md, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.accentBorder }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>
              已切换至 {recentSwitch.accountLabel}
            </Text>
            <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>
              检测到 {recentStuckCount} 个因额度暂停的会话，可同步重拉并继续
            </Text>
          </View>
          <Pressable
            testID="mobile-quota-inline-recover-btn"
            disabled={runningKey !== null}
            accessibilityRole="button"
            onPress={() => void handleRecoverRecent()}
            style={({ pressed }) => ({ paddingHorizontal: 11, paddingVertical: 7, borderRadius: radius.pill, backgroundColor: pressed ? p.primaryPressed : p.primary, opacity: runningKey !== null ? 0.6 : 1 })}
          >
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.onPrimary }}>
              {runningKey?.startsWith("recover:") ? "重拉中…" : "同步重拉并继续"}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {receipt ? (
        <View testID="mobile-quota-recovery-receipt" style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: space.md, paddingVertical: 8, borderRadius: radius.md, backgroundColor: receipt.tone === "ok" ? p.mintContainer : p.errorContainer, borderWidth: 1, borderColor: receipt.tone === "ok" ? p.divider : p.errorBorder }}>
          <Text style={{ flex: 1, fontFamily: fonts.bodySemi, fontSize: 12, color: receipt.tone === "ok" ? p.mint : p.error }}>
            {receipt.text}
          </Text>
          <Pressable onPress={() => setReceipt(null)} hitSlop={6}>
            <MaterialCommunityIcons name="close" size={14} color={p.muted} />
          </Pressable>
        </View>
      ) : null}

      <MobileAccountManageStrip
        accounts={accounts}
        onlineHosts={onlineHosts}
        onChanged={async (hid, prov, note) => {
          if (note) setReceipt({ tone: /失败/.test(note) ? "error" : "ok", text: note });
          await onAfterRecover(hid, prov);
        }}
      />
    </View>
  );
});

/** Single-session detail error card action strip: upgrades quota/rate-limit primary CTA to "换号并续跑". */
export const MobileDetailQuotaErrorActions = memo(function MobileDetailQuotaErrorActions({
  agent,
  errCategory,
  busy,
  compact,
  retryLabel = "重试",
  terminalLabel = "切终端",
  quotasLabel = "看额度",
  onRetry,
  onOpenTerminal,
  onOpenQuotas,
  autoSwitching = false,
}: {
  agent: Agent;
  errCategory: "quota" | "rate_limit" | "other" | string;
  busy: boolean;
  compact: boolean;
  retryLabel?: string;
  terminalLabel?: string;
  quotasLabel?: string;
  onRetry: () => void;
  onOpenTerminal?: () => void;
  onOpenQuotas?: () => void;
  autoSwitching?: boolean;
}) {
  const p = usePalette();
  const [switching, setSwitching] = useState(false);
  const [showSpinnerText, setShowSpinnerText] = useState(false);
  const [note, setNote] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const managedProvider = resolveMobileHarnessManagedProvider(agent.harness);
  const isQuotaError = (errCategory === "quota" || errCategory === "rate_limit") && managedProvider !== null;

  const handleSwitchAndResume = useCallback(async () => {
    if (!managedProvider || switching) return;
    setSwitching(true);
    setShowSpinnerText(false);
    const delay = setTimeout(() => setShowSpinnerText(true), 200);
    setNote(null);
    try {
      const res = await invokeMobileSwitchAndRecover(hostRpc, agent.deviceId, {
        provider: managedProvider,
        agentKeys: [agent.key],
        recoverStuck: true,
        scope: "quota_stuck_only",
        autoContinue: true,
        trigger: "manual",
      });
      setNote(formatMobileRecoveryReceipt(res));
    } catch (err) {
      setNote({ tone: "error", text: `换号续跑失败：${err instanceof Error ? err.message : String(err)}` });
    } finally {
      clearTimeout(delay);
      setSwitching(false);
      setShowSpinnerText(false);
    }
  }, [agent.deviceId, agent.key, managedProvider, switching]);

  if (isQuotaError && autoSwitching) {
    return (
      <View testID="mobile-detail-quota-auto-switching-bar" style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 7, borderRadius: radius.pill, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
        <MaterialCommunityIcons name="lightning-bolt" size={14} color={p.accentText} />
        <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>
          额度已用尽 · 正在切换高额账号…
        </Text>
      </View>
    );
  }

  return (
    <View style={{ gap: 6, flexShrink: 0 }}>
      {note ? (
        <Text testID="mobile-detail-quota-recovery-note" style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: note.tone === "ok" ? p.mint : p.error }}>
          {note.text}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", gap: 6, flexShrink: 0 }}>
        <Pressable
          testID={isQuotaError ? "mobile-detail-switch-resume-btn" : "mobile-detail-retry-btn"}
          disabled={busy || switching}
          onPress={isQuotaError ? () => void handleSwitchAndResume() : onRetry}
          accessibilityRole="button"
          accessibilityLabel={isQuotaError ? "换号并续跑当前会话" : "重试：发送“继续”"}
          style={({ pressed }) => ({ flex: 1, minWidth: 0, minHeight: 40, paddingHorizontal: 6, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.accentText : p.primary, opacity: busy || switching ? 0.55 : 1 })}
        >
          <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.onPrimary }}>
            {showSpinnerText ? "换号续跑中…" : isQuotaError ? "换号并续跑" : retryLabel}
          </Text>
        </Pressable>
        {!compact && onOpenTerminal ? (
          <Pressable onPress={onOpenTerminal} accessibilityRole="button" style={({ pressed }) => ({ flex: 1, minWidth: 0, minHeight: 40, paddingHorizontal: 6, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : p.surface })}>
            <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{terminalLabel}</Text>
          </Pressable>
        ) : null}
        {onOpenQuotas ? (
          <Pressable onPress={onOpenQuotas} accessibilityRole="button" style={({ pressed }) => ({ flex: 1, minWidth: 0, minHeight: 40, paddingHorizontal: 6, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : p.surface })}>
            <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{quotasLabel}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
});
