import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  QUOTA_ALERT_THRESHOLD_OPTIONS,
  aggregateMultiHostQuotas,
  partitionQuotaAccounts,
  type AggregatedMultiHostQuotas,
  type AggregatedSubscriptionAccount,
  type HostQuotasResult,
  type HostSubscriptionAccountStatus,
  type ManagedAccountProvider,
  type MultiHostQuotaInput,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { call } from "../lib/relay";
import { useLive } from "../lib/store";
import { selectOnlineHostsSignature } from "../lib/mobileOnboardingSelectors";
import { useMobileQuotaPrefs, type MobileQuotaAlertWarnPct } from "../lib/mobileQuotaPrefs";
import { acknowledgeMobileQuotaAlerts } from "../lib/uiStateSync";
import {
  collectUncoveredMobileAccountGroups,
  filterMobileAccountsForGroup,
  formatUncoveredMobileGroupSubtitle,
  groupRegisteredAccountsForMobile,
  resolveMobileGroupCaptureTargets,
  resolveMobileGroupHostLabels,
  resolveMobileManagedProvider,
  stripHostProviderQuotaSnapshot,
  useMobileAccountRegistry,
  type MobileQuotaRefreshResult,
} from "../lib/mobileAccountRegistry";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, type Palette } from "../theme/tokens";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { MobileQuotaCacheCard } from "./MobileQuotaCacheCard";
import { MobileQuotaQuickSwitchBar } from "./MobileQuotaQuickSwitchBar";
import { MobileProviderQuotaCard, renderMobileAccountRows } from "./quotas/MobileProviderQuotaCard";
import { PocketButton, PocketSheet, PocketSpinner } from "./pocket";
import { Toggle } from "./rows";

const HOST_QUOTAS_RPC_TIMEOUT_MS = 12_000;

export interface MobileHostQuotaTarget {
  id: string;
  name: string;
}

function toneColors(
  tone: "ok" | "warn" | "bad" | "neutral",
  p: Palette,
): { fg: string; bg: string; border: string } {
  switch (tone) {
    case "bad":
      return { fg: p.error, bg: p.errorContainer, border: p.errorBorder };
    case "warn":
      return { fg: p.warn, bg: p.warnContainer, border: p.divider };
    case "ok":
      return { fg: p.mint, bg: p.mintContainer, border: p.divider };
    case "neutral":
    default:
      return { fg: p.muted, bg: p.idleContainer, border: p.divider };
  }
}

function accountStatusMeta(
  status: HostSubscriptionAccountStatus,
): { label: string; tone: "ok" | "bad" | "warn" | "neutral" } {
  switch (status) {
    case "ok":
      return { label: "正常", tone: "ok" };
    case "expired":
      return { label: "已过期", tone: "bad" };
    case "needs_cli_upgrade":
      return { label: "需升级 CLI", tone: "warn" };
    case "no_quota_api":
      return { label: "暂无实时额度", tone: "neutral" };
    case "error":
    default:
      return { label: "检测异常", tone: "warn" };
  }
}

export interface MobileMultiHostQuotasState {
  onlineHosts: MobileHostQuotaTarget[];
  aggregated: AggregatedMultiHostQuotas;
  loading: boolean;
  loaded: boolean;
  refreshing: boolean;
  refresh: (forceRefresh?: boolean) => Promise<MobileQuotaRefreshResult>;
  refreshAfterAccountSwitch?: (
    hostId: string,
    provider: ManagedAccountProvider,
  ) => Promise<MobileQuotaRefreshResult>;
}

/**
 * Queries `host.quotas` in parallel across all online `kind === "host"` devices
 * and aggregates results with `@herdr-pocket/protocol`'s `aggregateMultiHostQuotas`.
 */
export function useMobileMultiHostQuotas(active = true): MobileMultiHostQuotasState {
  const onlineHostsSig = useLive((s) => selectOnlineHostsSignature(s.devices, active));
  const link = useLive((s) => s.link);
  const warnRemainingPct = useMobileQuotaPrefs((s) => s.warnRemainingPct);

  const onlineHosts = useMemo<MobileHostQuotaTarget[]>(() => {
    if (!onlineHostsSig) return [];
    return onlineHostsSig.split("\u0002").map((chunk) => {
      const sep = chunk.indexOf("\u0001");
      const id = sep >= 0 ? chunk.slice(0, sep) : chunk;
      const name = sep >= 0 ? chunk.slice(sep + 1) : id;
      return { id, name };
    });
  }, [onlineHostsSig]);

  const [resultsByHost, setResultsByHost] = useState<Record<string, HostQuotasResult>>({});
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [fence] = useState(() => ({ genByHost: {} as Record<string, number> }));

  const fetchAll = useCallback(
    async (forceRefresh = false): Promise<MobileQuotaRefreshResult> => {
      if (onlineHosts.length === 0) {
        setResultsByHost({});
        setLoaded(true);
        return { ok: true, failedHosts: [] };
      }
      const reqGenByHost: Record<string, number> = {};
      for (const host of onlineHosts) {
        const nextGen = (fence.genByHost[host.id] ?? 0) + 1;
        fence.genByHost[host.id] = nextGen;
        reqGenByHost[host.id] = nextGen;
      }
      if (forceRefresh) setRefreshing(true);
      else setLoading(true);
      try {
        const settled = await Promise.allSettled(
          onlineHosts.map(async (host) => {
            const res = await call(
              host.id,
              "host.quotas",
              forceRefresh ? { forceRefresh: true } : {},
              HOST_QUOTAS_RPC_TIMEOUT_MS,
            );
            return { hostId: host.id, res };
          }),
        );
        const next: Record<string, HostQuotasResult> = {};
        const failedHosts: string[] = [];
        let firstError: string | undefined;
        for (let idx = 0; idx < settled.length; idx += 1) {
          const item = settled[idx]!;
          const hostId = onlineHosts[idx]!.id;
          if (item.status === "fulfilled" && item.value.res) {
            if (fence.genByHost[hostId] === reqGenByHost[hostId]) {
              next[hostId] = item.value.res;
            }
          } else {
            failedHosts.push(hostId);
            if (!firstError && item.status === "rejected") {
              firstError = item.reason instanceof Error ? item.reason.message : String(item.reason);
            }
          }
        }
        if (Object.keys(next).length > 0) {
          setResultsByHost((prev) => ({ ...prev, ...next }));
        }
        setLoaded(true);
        return { ok: failedHosts.length === 0, failedHosts, ...(firstError ? { error: firstError } : {}) };
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [fence, onlineHosts],
  );

  const refreshAfterAccountSwitch = useCallback(
    async (hostId: string, provider: ManagedAccountProvider): Promise<MobileQuotaRefreshResult> => {
      const reqGen = (fence.genByHost[hostId] ?? 0) + 1;
      fence.genByHost[hostId] = reqGen;
      setResultsByHost((prev) => {
        const stripped = stripHostProviderQuotaSnapshot(prev[hostId], provider);
        if (!stripped) return prev;
        return { ...prev, [hostId]: stripped };
      });
      setRefreshing(true);
      try {
        const res = await call(hostId, "host.quotas", { forceRefresh: true }, HOST_QUOTAS_RPC_TIMEOUT_MS);
        if (fence.genByHost[hostId] === reqGen && res) {
          setResultsByHost((prev) => ({ ...prev, [hostId]: res }));
        }
        setLoaded(true);
        return res ? { ok: true, failedHosts: [] } : { ok: false, failedHosts: [hostId], error: "empty_quotas" };
      } catch (err) {
        return {
          ok: false,
          failedHosts: [hostId],
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        setRefreshing(false);
      }
    },
    [fence],
  );

  useEffect(() => {
    if (!active || link !== "online") return;
    void fetchAll(false);
  }, [active, fetchAll, link, onlineHostsSig]);

  const aggregated = useMemo(() => {
    const inputs: MultiHostQuotaInput[] = [];
    for (const host of onlineHosts) {
      const snap = resultsByHost[host.id];
      if (!snap) continue;
      inputs.push({
        hostId: host.id,
        hostName: host.name,
        quotas: snap.quotas ?? [],
        accounts: snap.accounts ?? [],
        updatedAt: snap.updatedAt ?? 0,
        sources: snap.sources ?? [],
      });
    }
    return aggregateMultiHostQuotas(inputs, { warnRemainingPct });
  }, [onlineHosts, resultsByHost, warnRemainingPct]);

  return {
    onlineHosts,
    aggregated,
    loading,
    loaded,
    refreshing,
    refresh: fetchAll,
    refreshAfterAccountSwitch,
  };
}

function AccountRow({ account }: { account: AggregatedSubscriptionAccount }) {
  const p = usePalette();
  const meta = accountStatusMeta(account.status);
  const st = toneColors(meta.tone, p);
  const hosts = account.hostNames?.length ? account.hostNames : account.hostName ? [account.hostName] : [];
  const subParts = [account.account, account.plan, account.balanceText, hosts.join("、")].filter(Boolean);

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: space.md,
        paddingVertical: 10,
        borderRadius: radius.md,
        backgroundColor: p.surface,
        borderWidth: 1,
        borderColor: p.divider,
      }}
    >
      <View
        style={{
          width: 28,
          height: 28,
          borderRadius: 7,
          backgroundColor: p.surface2,
          borderWidth: 1,
          borderColor: p.divider,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <ModelBrandIcon model={account.provider} size={15} color={p.ink} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.ink }}>
          {account.provider}
        </Text>
        {subParts.length > 0 ? (
          <Text numberOfLines={1} style={{ fontSize: 11, color: p.faint }}>
            {subParts.join(" · ")}
          </Text>
        ) : null}
        {account.statusNote ? (
          <Text numberOfLines={2} style={{ fontSize: 11, color: st.fg }}>
            {account.statusNote}
          </Text>
        ) : null}
      </View>
      <View
        style={{
          paddingHorizontal: 8,
          paddingVertical: 2,
          borderRadius: radius.sm,
          backgroundColor: st.bg,
          borderWidth: 1,
          borderColor: st.border,
          flexShrink: 0,
        }}
      >
        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: st.fg }}>{meta.label}</Text>
      </View>
    </View>
  );
}

/**
 * Multi-host OAuth subscriptions, live quotas & low-quota alert preferences sheet.
 */
export function MobileQuotasModal({
  visible,
  onDismiss,
  state,
}: {
  visible: boolean;
  onDismiss: () => void;
  state: MobileMultiHostQuotasState;
}) {
  const p = usePalette();
  const alertsEnabled = useMobileQuotaPrefs((s) => s.alertsEnabled);
  const warnRemainingPct = useMobileQuotaPrefs((s) => s.warnRemainingPct);
  const setAlertsEnabled = useMobileQuotaPrefs((s) => s.setAlertsEnabled);
  const setWarnRemainingPct = useMobileQuotaPrefs((s) => s.setWarnRemainingPct);

  const { onlineHosts, aggregated, loading, refreshing, refresh, refreshAfterAccountSwitch } = state;
  const [foldedOpen, setFoldedOpen] = useState(false);
  const [usageRefreshNonce, setUsageRefreshNonce] = useState(0);
  const [pendingRemove, setPendingRemove] = useState<RegisteredAccountView | null>(null);
  const [recentSwitch, setRecentSwitch] = useState<{ hostId: string; provider: ManagedAccountProvider; accountLabel: string } | null>(null);

  const handleAfterSwitch = useCallback(
    (hostId: string, provider: ManagedAccountProvider) =>
      refreshAfterAccountSwitch ? refreshAfterAccountSwitch(hostId, provider) : refresh(true),
    [refresh, refreshAfterAccountSwitch],
  );
  const accountRegistry = useMobileAccountRegistry(onlineHosts, visible, handleAfterSwitch);
  const accountsByProvider = useMemo(
    () => groupRegisteredAccountsForMobile(accountRegistry.accounts),
    [accountRegistry.accounts],
  );
  const uncoveredAccountGroups = useMemo(
    () => collectUncoveredMobileAccountGroups(aggregated.groups, accountRegistry.accounts, onlineHosts),
    [accountRegistry.accounts, aggregated.groups, onlineHosts],
  );
  const partitionedAccounts = useMemo(
    () => partitionQuotaAccounts(aggregated.accounts),
    [aggregated.accounts],
  );

  const { attentionGroups, healthyGroups } = useMemo(() => {
    const attention: typeof aggregated.groups = [];
    const healthy: typeof aggregated.groups = [];
    for (const g of aggregated.groups) {
      const isAttn =
        g.alertSeverity === "exhausted" ||
        g.alertSeverity === "critical" ||
        g.alertSeverity === "warn" ||
        g.minRemainPct <= warnRemainingPct;
      if (isAttn) attention.push(g);
      else healthy.push(g);
    }
    return { attentionGroups: attention, healthyGroups: healthy };
  }, [aggregated.groups, warnRemainingPct]);

  useEffect(() => {
    if (visible) void refresh(false);
  }, [refresh, visible]);

  useEffect(() => {
    if (!visible || aggregated.alerts.length === 0) return;
    acknowledgeMobileQuotaAlerts(aggregated.alerts);
  }, [aggregated.alerts, visible]);

  const handleRefreshAll = useCallback(() => {
    setUsageRefreshNonce((n) => n + 1);
    void Promise.all([refresh(true), accountRegistry.refresh(true)]);
  }, [accountRegistry, refresh]);

  const handleConfirmRemove = useCallback(() => {
    if (!pendingRemove) return;
    const hostId = pendingRemove.hostId || onlineHosts[0]?.id;
    const target = pendingRemove;
    setPendingRemove(null);
    if (!hostId) return;
    void accountRegistry.removeAccount(hostId, target.provider, target.id, target.isActive);
  }, [accountRegistry, onlineHosts, pendingRemove]);

  const renderGroup = (g: (typeof aggregated.groups)[number], needsAttention: boolean) => {
    const managedProvider = resolveMobileManagedProvider(g.providerKey, g.source);
    const providerAccounts = managedProvider
      ? filterMobileAccountsForGroup(accountsByProvider.get(managedProvider) ?? [], g, onlineHosts)
      : [];
    const captureTargets = managedProvider ? resolveMobileGroupCaptureTargets(g, onlineHosts) : [];
    const hostLabels = resolveMobileGroupHostLabels(g, onlineHosts);
    const singleFallbackHostId = captureTargets.length === 1 ? captureTargets[0]!.hostId : undefined;
    return (
      <MobileProviderQuotaCard
        key={g.id}
        group={g}
        secondaryBars={g.secondaryBars}
        registeredAccounts={providerAccounts}
        busyKey={accountRegistry.busyKey}
        needsAttention={needsAttention}
        captureTargets={captureTargets}
        hostLabels={hostLabels}
        onCapture={
          managedProvider && captureTargets.length > 0
            ? (hid) => {
                const target = hid || singleFallbackHostId;
                if (target) void accountRegistry.capture(target, managedProvider);
              }
            : undefined
        }
        onSwitch={(acct) => {
          const hid = acct.hostId || singleFallbackHostId;
          if (hid) {
            void accountRegistry.switchAccount(hid, acct.provider, acct.id).then((r) => {
              if (r?.ok) setRecentSwitch({ hostId: hid, provider: acct.provider, accountLabel: acct.label });
            });
          }
        }}
        onRequestRemove={(acct) => setPendingRemove(acct)}
      />
    );
  };

  return (
    <PocketSheet
      visible={visible}
      onDismiss={onDismiss}
      title="订阅与额度"
      sub={`${onlineHosts.length} 台在线 · ${aggregated.accounts.length || aggregated.groups.length} 账号 · ${aggregated.bars.length} 窗口`}
      footer={
        <PocketButton
          variant="soft"
          icon="refresh"
          block
          loading={refreshing}
          disabled={onlineHosts.length === 0 || refreshing}
          onPress={handleRefreshAll}
        >
          立即刷新所有电脑额度
        </PocketButton>
      }
    >
      <View style={{ gap: space.md, paddingBottom: space.md }}>
        <MobileQuotaCacheCard onlineHosts={onlineHosts} visible={visible} refreshNonce={usageRefreshNonce} />
        <MobileQuotaQuickSwitchBar
          groups={aggregated.groups}
          alerts={aggregated.alerts}
          accounts={accountRegistry.accounts}
          onlineHosts={onlineHosts}
          recentSwitch={recentSwitch}
          onClearRecentSwitch={() => setRecentSwitch(null)}
          onAfterRecover={async (hid, prov) => {
            await Promise.all([handleAfterSwitch(hid, prov), accountRegistry.refresh(true)]);
          }}
        />

        {accountRegistry.feedback ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingHorizontal: space.md,
              paddingVertical: 8,
              borderRadius: radius.md,
              backgroundColor: p.surface,
              borderWidth: 1,
              borderColor: p.divider,
              borderLeftWidth: 3,
              borderLeftColor: accountRegistry.feedback.tone === "ok" ? p.mint : p.error,
            }}
          >
            <Text
              style={{
                flex: 1,
                fontSize: 12,
                fontFamily: fonts.bodySemi,
                color: accountRegistry.feedback.tone === "ok" ? p.mint : p.error,
              }}
            >
              {accountRegistry.feedback.text}
            </Text>
            <Pressable onPress={accountRegistry.clearFeedback} style={{ padding: 2 }}>
              <MaterialCommunityIcons name="close" size={15} color={p.muted} />
            </Pressable>
          </View>
        ) : null}

        {pendingRemove ? (
          <View
            style={{
              backgroundColor: p.surface,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: p.divider,
              borderLeftWidth: 3,
              borderLeftColor: p.error,
              padding: space.md,
              gap: 8,
            }}
          >
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.ink }}>
              确认移除本地登记：{pendingRemove.label}？
            </Text>
            <Text style={{ fontSize: 12, color: p.muted }}>
              仅删除电脑本地切换快照，不会退出当前 CLI 登录态。
            </Text>
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <Pressable
                onPress={() => setPendingRemove(null)}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: radius.sm,
                  backgroundColor: p.surface2,
                  borderWidth: 1,
                  borderColor: p.divider,
                }}
              >
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.ink }}>取消</Text>
              </Pressable>
              <Pressable
                onPress={handleConfirmRemove}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: radius.sm,
                  backgroundColor: p.error,
                }}
              >
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.onPrimary }}>确认移除</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {loading && aggregated.groups.length === 0 && aggregated.accounts.length === 0 ? (
          <View style={{ alignItems: "center", paddingVertical: space.xl, gap: space.sm }}>
            <PocketSpinner size={24} />
            <Text style={{ fontSize: 12.5, color: p.muted }}>正在读取各电脑的订阅额度…</Text>
          </View>
        ) : onlineHosts.length === 0 ? (
          <View
            style={{
              backgroundColor: p.surface,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: p.divider,
              padding: space.lg,
              alignItems: "center",
              gap: 6,
            }}
          >
            <MaterialCommunityIcons name="laptop-off" size={24} color={p.faint} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>暂无在线电脑</Text>
            <Text style={{ fontSize: 12, color: p.muted, textAlign: "center" }}>
              电脑连线后会自动汇总已登录 CLI 的实时 OAuth 订阅额度。
            </Text>
          </View>
        ) : aggregated.groups.length === 0 && aggregated.accounts.length === 0 && uncoveredAccountGroups.length === 0 ? (
          <View
            style={{
              backgroundColor: p.surface,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: p.divider,
              padding: space.lg,
              alignItems: "center",
              gap: 6,
            }}
          >
            <MaterialCommunityIcons name="gauge-empty" size={24} color={p.faint} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>暂未检测到 OAuth 订阅额度</Text>
            <Text style={{ fontSize: 12, color: p.muted, textAlign: "center" }}>
              仅显示电脑端通过 OAuth 登录的订阅额度，不包含 API Key。
            </Text>
          </View>
        ) : (
          <>
            {attentionGroups.length > 0 ? (
              <View style={{ gap: space.sm }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.error }} />
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>
                    需要关注 · {attentionGroups.length}
                  </Text>
                </View>
                {attentionGroups.map((g) => renderGroup(g, true))}
              </View>
            ) : null}

            {healthyGroups.length > 0 ? (
              <View style={{ gap: space.sm }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.mint }} />
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>
                    运行正常 · {healthyGroups.length}
                  </Text>
                </View>
                {healthyGroups.map((g) => renderGroup(g, false))}
              </View>
            ) : null}

            {uncoveredAccountGroups.length > 0 ? (
              <View style={{ gap: space.sm }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>
                  本机已登记账号 · {uncoveredAccountGroups.length}
                </Text>
                {uncoveredAccountGroups.map((ug) => (
                  <View
                    key={ug.key}
                    style={{
                      backgroundColor: p.surface,
                      borderRadius: radius.md,
                      borderWidth: 1,
                      borderColor: p.divider,
                      padding: space.md,
                      gap: space.sm,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <View
                        style={{
                          width: 28,
                          height: 28,
                          borderRadius: 7,
                          backgroundColor: p.surface2,
                          borderWidth: 1,
                          borderColor: p.divider,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <ModelBrandIcon model={ug.provider} size={15} color={p.ink} />
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
                          {ug.title}
                        </Text>
                        <Text numberOfLines={1} style={{ fontSize: 11, color: p.faint }}>
                          {[ug.hostName, formatUncoveredMobileGroupSubtitle(ug.accounts)].filter(Boolean).join(" · ")}
                        </Text>
                      </View>
                    </View>
                    {renderMobileAccountRows(
                      ug.accounts,
                      p,
                      accountRegistry.busyKey,
                      (acct) => {
                        const hid = acct.hostId || ug.hostId;
                        if (hid) {
                          void accountRegistry.switchAccount(hid, acct.provider, acct.id).then((r) => {
                            if (r?.ok) setRecentSwitch({ hostId: hid, provider: acct.provider, accountLabel: acct.label });
                          });
                        }
                      },
                      (acct) => setPendingRemove(acct),
                    )}
                  </View>
                ))}
              </View>
            ) : null}

            {aggregated.accounts.length > 0 ? (
              <View style={{ gap: space.sm }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>
                  已检测账号 · {partitionedAccounts.primary.length}
                </Text>
                {partitionedAccounts.primary.map((acc, idx) => (
                  <AccountRow
                    key={`${acc.id}|${acc.providerKey}|${acc.source}|${(acc.hostIds?.length ? acc.hostIds : acc.hostId ? [acc.hostId] : []).join(",")}|${acc.accountKey ?? ""}|${acc.workspaceKey ?? ""}|${acc.account ?? ""}|${idx}`}
                    account={acc}
                  />
                ))}
                {partitionedAccounts.folded.length > 0 ? (
                  <View style={{ gap: 8 }}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded: foldedOpen }}
                      onPress={() => setFoldedOpen((v) => !v)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        paddingHorizontal: space.md,
                        paddingVertical: 10,
                        borderRadius: radius.md,
                        backgroundColor: p.surface2,
                        borderWidth: 1,
                        borderColor: p.divider,
                      }}
                    >
                      <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.muted }}>
                        {partitionedAccounts.foldedSummaryLabel}
                      </Text>
                      <MaterialCommunityIcons name={foldedOpen ? "chevron-up" : "chevron-down"} size={16} color={p.muted} />
                    </Pressable>
                    {foldedOpen
                      ? partitionedAccounts.folded.map((acc, idx) => (
                          <AccountRow
                            key={`folded|${acc.id}|${acc.providerKey}|${acc.source}|${(acc.hostIds?.length ? acc.hostIds : acc.hostId ? [acc.hostId] : []).join(",")}|${acc.accountKey ?? ""}|${acc.workspaceKey ?? ""}|${acc.account ?? ""}|${idx}`}
                            account={acc}
                          />
                        ))
                      : null}
                  </View>
                ) : null}
              </View>
            ) : null}
          </>
        )}

        {/* Alert preferences cleanly positioned at bottom */}
        <View
          style={{
            backgroundColor: p.surface,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: p.divider,
            padding: space.md,
            gap: space.sm,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md }}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}>低额度预警</Text>
              <Text style={{ fontSize: 11.5, color: p.faint }}>剩余低于阈值时优先置顶提醒</Text>
            </View>
            <Toggle label="低额度预警" value={alertsEnabled} onChange={setAlertsEnabled} />
          </View>
          {alertsEnabled ? (
            <View style={{ gap: 6, paddingTop: 6, borderTopWidth: 1, borderTopColor: p.divider }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.muted }}>预警阈值</Text>
              <View accessibilityRole="radiogroup" style={{ flexDirection: "row", gap: 6 }}>
                {QUOTA_ALERT_THRESHOLD_OPTIONS.map((pct: MobileQuotaAlertWarnPct) => {
                  const selected = warnRemainingPct === pct;
                  return (
                    <Pressable
                      key={pct}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected }}
                      accessibilityLabel={`预警阈值 剩 ${pct}%`}
                      onPress={() => setWarnRemainingPct(pct)}
                      style={{
                        flex: 1,
                        minHeight: 32,
                        borderRadius: radius.sm,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: selected ? p.accentContainer : p.surface2,
                        borderWidth: 1,
                        borderColor: selected ? p.accentBorder : p.divider,
                      }}
                    >
                      <Text
                        style={{
                          fontFamily: selected ? fonts.bodySemi : fonts.body,
                          fontSize: 12,
                          color: selected ? p.accentText : p.muted,
                        }}
                      >
                        剩 {pct}%
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}
        </View>
      </View>
    </PocketSheet>
  );
}
