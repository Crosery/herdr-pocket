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
  type HostQuotaGroupBar,
  type HostQuotaProviderGroup,
  type HostQuotasResult,
  type HostSubscriptionAccountStatus,
  type MultiHostQuotaInput,
  type QuotaAlertSeverity,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { call } from "../lib/relay";
import { useLive } from "../lib/store";
import { useMobileQuotaPrefs, type MobileQuotaAlertWarnPct } from "../lib/mobileQuotaPrefs";
import { acknowledgeMobileQuotaAlerts } from "../lib/uiStateSync";
import {
  formatMobileAccountQuotaMeta,
  groupRegisteredAccountsForMobile,
  resolveMobileManagedProvider,
  useMobileAccountRegistry,
} from "../lib/mobileAccountRegistry";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, type Palette } from "../theme/tokens";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { PocketButton, PocketSheet, PocketSpinner } from "./pocket";
import { Toggle } from "./rows";

const BAR_TONE_BAD_BELOW_PCT = 20;
const BAR_TONE_WARN_BELOW_PCT = 50;
const MIN_VISIBLE_FILL_PCT = 2;
const MAX_PCT = 100;
const HOST_QUOTAS_RPC_TIMEOUT_MS = 12_000;

export interface MobileHostQuotaTarget {
  id: string;
  name: string;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_PCT, value));
}

function formatPctLabel(pct: number): string {
  const clamped = clampPct(pct);
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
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

function resolveBarTone(bar: HostQuotaGroupBar): "ok" | "warn" | "bad" {
  if (
    bar.alertSeverity === "exhausted" ||
    bar.alertSeverity === "critical" ||
    bar.remainPct < BAR_TONE_BAD_BELOW_PCT
  ) {
    return "bad";
  }
  if (bar.alertSeverity === "warn" || bar.remainPct < BAR_TONE_WARN_BELOW_PCT) {
    return "warn";
  }
  return "ok";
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

function alertSeverityLabel(severity: QuotaAlertSeverity): string {
  if (severity === "exhausted") return "已用完";
  if (severity === "critical") return "额度告急";
  return "低额度";
}

export interface MobileMultiHostQuotasState {
  onlineHosts: MobileHostQuotaTarget[];
  aggregated: AggregatedMultiHostQuotas;
  loading: boolean;
  loaded: boolean;
  refreshing: boolean;
  refresh: (forceRefresh?: boolean) => Promise<void>;
}

/**
 * Queries `host.quotas` in parallel across all online `kind === "host"` devices
 * and aggregates results with `@herdr-pocket/protocol`'s `aggregateMultiHostQuotas`.
 */
export function useMobileMultiHostQuotas(active = true): MobileMultiHostQuotasState {
  const devices = useLive((s) => s.devices);
  const link = useLive((s) => s.link);
  const warnRemainingPct = useMobileQuotaPrefs((s) => s.warnRemainingPct);

  const onlineHostsSig = useMemo(
    () =>
      Object.values(devices)
        .filter((d) => d.kind === "host" && d.online)
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((d) => `${d.id}\u0001${d.name || d.id}`)
        .join("\u0002"),
    [devices],
  );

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

  const fetchAll = useCallback(
    async (forceRefresh = false) => {
      if (onlineHosts.length === 0) {
        setResultsByHost({});
        setLoaded(true);
        return;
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
        for (const item of settled) {
          if (item.status === "fulfilled" && item.value.res) {
            next[item.value.hostId] = item.value.res;
          }
        }
        setResultsByHost((prev) => ({ ...prev, ...next }));
        setLoaded(true);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [onlineHosts],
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
  };
}

function ProviderQuotaCard({
  group,
  registeredAccounts,
  busyKey,
  onSwitch,
  onCapture,
  onRequestRemove,
}: {
  group: HostQuotaProviderGroup;
  registeredAccounts: readonly RegisteredAccountView[];
  busyKey: string | null;
  onSwitch: (acct: RegisteredAccountView) => void;
  onCapture?: () => void;
  onRequestRemove: (acct: RegisteredAccountView) => void;
}) {
  const p = usePalette();
  const [secondaryOpen, setSecondaryOpen] = useState(false);
  const groupTone = toneColors(group.tone, p);
  const hostNames = group.hostNames?.length ? group.hostNames : group.hostName ? [group.hostName] : [];
  const secondaryBars = group.secondaryBars ?? [];

  const renderBar = (bar: HostQuotaGroupBar, idx: number, prefix: string) => {
    const bTone = toneColors(resolveBarTone(bar), p);
    const remainPct = clampPct(bar.remainPct);
    const fillPct = remainPct > 0 ? Math.max(MIN_VISIBLE_FILL_PCT, remainPct) : 0;
    return (
      <View key={`${prefix}-${bar.label}-${idx}`} style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 12, color: p.muted, fontFamily: fonts.bodySemi }}>
            {bar.label || "窗口额度"}
          </Text>
          <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.ink }}>
            {remainPct <= 0 ? "已用完" : `剩 ${formatPctLabel(remainPct)}`}
            {bar.resetText ? ` · ${bar.resetText}` : ""}
          </Text>
        </View>
        <View style={{ height: 5, borderRadius: 3, backgroundColor: p.surface3, overflow: "hidden" }}>
          <View style={{ height: 5, width: `${fillPct}%`, borderRadius: 3, backgroundColor: bTone.fg }} />
        </View>
      </View>
    );
  };

  return (
    <View
      style={{
        backgroundColor: p.surface2,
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
            borderRadius: 9,
            backgroundColor: p.surface,
            borderWidth: 1,
            borderColor: p.divider,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <ModelBrandIcon model={group.brandProvider || group.providerKey} size={15} color={p.ink} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
            {group.title}
          </Text>
          {group.account || hostNames.length > 0 ? (
            <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>
              {[group.account, hostNames.join("、")].filter(Boolean).join(" · ")}
            </Text>
          ) : null}
        </View>
        {onCapture ? (
          <Pressable
            disabled={busyKey !== null}
            accessibilityRole="button"
            accessibilityLabel={`登记当前 ${group.title} 账号`}
            onPress={onCapture}
            style={({ pressed }) => ({
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: radius.pill,
              backgroundColor: pressed ? p.surface3 : p.surface,
              borderWidth: 1,
              borderColor: p.divider,
            })}
          >
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.muted }}>登记</Text>
          </Pressable>
        ) : null}
        <View
          style={{
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: radius.pill,
            backgroundColor: groupTone.bg,
            borderWidth: 1,
            borderColor: groupTone.border,
          }}
        >
          <Text style={{ fontFamily: fonts.monoBold, fontSize: 11.5, color: groupTone.fg }}>
            {group.minRemainPct <= 0 ? "已用完" : `剩 ${formatPctLabel(group.minRemainPct)}`}
          </Text>
        </View>
      </View>

      <View style={{ gap: 8 }}>
        {group.bars.map((bar, idx) => renderBar(bar, idx, `${group.id}-p`))}
      </View>

      {/* Reversible secondary model buckets (e.g. Antigravity Claude/GPT) */}
      {secondaryBars.length > 0 ? (
        <View style={{ gap: 8, paddingTop: 6, borderTopWidth: 1, borderTopColor: p.divider }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: secondaryOpen }}
            onPress={() => setSecondaryOpen((v) => !v)}
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 2 }}
          >
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>
              次要模型额度（{secondaryBars.length} 项）
            </Text>
            <MaterialCommunityIcons
              name={secondaryOpen ? "chevron-up" : "chevron-down"}
              size={16}
              color={p.muted}
            />
          </Pressable>
          {secondaryOpen ? (
            <View
              style={{
                gap: 8,
                padding: space.sm,
                borderRadius: radius.sm,
                backgroundColor: p.surface,
                borderWidth: 1,
                borderColor: p.divider,
              }}
            >
              {secondaryBars.map((bar, idx) => renderBar(bar, idx, `${group.id}-s`))}
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Multi-account fast switch rows */}
      {registeredAccounts.length > 0 ? (
        <View style={{ gap: 6, paddingTop: 6, borderTopWidth: 1, borderTopColor: p.divider }}>
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.muted }}>
            本机账号切换（{registeredAccounts.length}）
          </Text>
          {registeredAccounts.map((acct) => {
            const { remainLabel, resetLabel } = formatMobileAccountQuotaMeta(acct);
            const switching = busyKey === `switch:${acct.hostId ?? ""}:${acct.provider}:${acct.id}`;
            const statusTone = toneColors(
              acct.status === "expired" || (typeof acct.primaryRemainPct === "number" && acct.primaryRemainPct < BAR_TONE_BAD_BELOW_PCT)
                ? "bad"
                : typeof acct.primaryRemainPct === "number" && acct.primaryRemainPct < BAR_TONE_WARN_BELOW_PCT
                  ? "warn"
                  : acct.isActive
                    ? "ok"
                    : "neutral",
              p,
            );
            return (
              <View
                key={`${acct.hostId ?? ""}:${acct.id}`}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  borderRadius: radius.sm,
                  backgroundColor: p.surface,
                  borderWidth: 1,
                  borderColor: acct.isActive ? p.mint : p.divider,
                }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Text
                      numberOfLines={1}
                      style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}
                    >
                      {acct.label}
                    </Text>
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10.5, color: acct.isActive ? p.mint : p.muted }}>
                      {acct.isActive ? "当前" : "待命"}
                    </Text>
                  </View>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 11, color: p.muted }}>
                    {[acct.maskedEmail, remainLabel, resetLabel].filter(Boolean).join(" · ")}
                  </Text>
                </View>

                {!acct.isActive ? (
                  <Pressable
                    disabled={!acct.switchable || busyKey !== null}
                    accessibilityRole="button"
                    accessibilityLabel={`切换到 ${acct.label}`}
                    onPress={() => onSwitch(acct)}
                    style={({ pressed }) => ({
                      paddingHorizontal: 10,
                      paddingVertical: 5,
                      borderRadius: radius.pill,
                      backgroundColor: pressed ? p.surface3 : statusTone.bg,
                      borderWidth: 1,
                      borderColor: statusTone.border,
                    })}
                  >
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: statusTone.fg }}>
                      {switching ? "切换中…" : "切换"}
                    </Text>
                  </Pressable>
                ) : null}

                <Pressable
                  disabled={busyKey !== null}
                  accessibilityRole="button"
                  accessibilityLabel={`移除 ${acct.label}`}
                  onPress={() => onRequestRemove(acct)}
                  style={{ padding: 4 }}
                >
                  <MaterialCommunityIcons name="trash-can-outline" size={15} color={p.faint} />
                </Pressable>
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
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
        backgroundColor: p.surface2,
        borderWidth: 1,
        borderColor: p.divider,
      }}
    >
      <View
        style={{
          width: 28,
          height: 28,
          borderRadius: 9,
          backgroundColor: p.surface,
          borderWidth: 1,
          borderColor: p.divider,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <ModelBrandIcon model={account.provider} size={15} color={p.ink} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
          {account.provider}
        </Text>
        {subParts.length > 0 ? (
          <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>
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
          paddingVertical: 3,
          borderRadius: radius.pill,
          backgroundColor: st.bg,
          borderWidth: 1,
          borderColor: st.border,
          flexShrink: 0,
        }}
      >
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11, color: st.fg }}>{meta.label}</Text>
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

  const { onlineHosts, aggregated, loading, refreshing, refresh } = state;
  const [foldedOpen, setFoldedOpen] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<RegisteredAccountView | null>(null);

  const accountRegistry = useMobileAccountRegistry(onlineHosts, visible, () => refresh(true));
  const accountsByProvider = useMemo(
    () => groupRegisteredAccountsForMobile(accountRegistry.accounts),
    [accountRegistry.accounts],
  );
  const partitionedAccounts = useMemo(
    () => partitionQuotaAccounts(aggregated.accounts),
    [aggregated.accounts],
  );

  useEffect(() => {
    if (visible) void refresh(false);
  }, [refresh, visible]);

  // Viewing the quotas modal marks all visible alert windows as acknowledged across devices.
  useEffect(() => {
    if (!visible || aggregated.alerts.length === 0) return;
    acknowledgeMobileQuotaAlerts(aggregated.alerts);
  }, [aggregated.alerts, visible]);

  const handleRefreshAll = useCallback(() => {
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

  return (
    <PocketSheet
      visible={visible}
      onDismiss={onDismiss}
      title="订阅与额度"
      sub={`已聚合 ${onlineHosts.length} 台在线电脑的 OAuth 订阅与实时额度`}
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
        {/* Alert toggle & threshold selector (Pressable pills — zero native <select>) */}
        <View
          style={{
            backgroundColor: p.surface2,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: p.divider,
            padding: space.md,
            gap: space.sm,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md }}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>低额度预警</Text>
              <Text style={{ fontSize: 12, color: p.muted }}>
                剩余额度低于阈值时高亮提醒，避免任务中断
              </Text>
            </View>
            <Toggle label="低额度预警" value={alertsEnabled} onChange={setAlertsEnabled} />
          </View>

          <View style={{ height: 1, backgroundColor: p.divider }} />

          <View style={{ gap: 6, opacity: alertsEnabled ? 1 : 0.5 }}>
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>预警阈值</Text>
            <View accessibilityRole="radiogroup" style={{ flexDirection: "row", gap: 8 }}>
              {QUOTA_ALERT_THRESHOLD_OPTIONS.map((pct: MobileQuotaAlertWarnPct) => {
                const selected = warnRemainingPct === pct;
                return (
                  <Pressable
                    key={pct}
                    disabled={!alertsEnabled}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: selected, disabled: !alertsEnabled }}
                    accessibilityLabel={`预警阈值 剩 ${pct}%`}
                    onPress={() => setWarnRemainingPct(pct)}
                    style={({ pressed }) => ({
                      flex: 1,
                      minHeight: 34,
                      borderRadius: radius.pill,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: selected ? p.primary : pressed ? p.surface3 : p.surface,
                      borderWidth: 1,
                      borderColor: selected ? p.primary : p.divider,
                    })}
                  >
                    <Text
                      style={{
                        fontFamily: selected ? fonts.bodyBold : fonts.bodySemi,
                        fontSize: 12.5,
                        color: selected ? p.onPrimary : p.ink,
                      }}
                    >
                      剩 {pct}%
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </View>

        {/* Inline feedback / remove confirmation banner */}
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
              backgroundColor:
                accountRegistry.feedback.tone === "ok" ? p.mintContainer : p.errorContainer,
              borderWidth: 1,
              borderColor:
                accountRegistry.feedback.tone === "ok" ? p.divider : p.errorBorder,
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
              backgroundColor: p.errorContainer,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: p.errorBorder,
              padding: space.md,
              gap: 8,
            }}
          >
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.error }}>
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
                  borderRadius: radius.pill,
                  backgroundColor: p.surface,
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
                  borderRadius: radius.pill,
                  backgroundColor: p.error,
                }}
              >
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.onPrimary }}>
                  确认移除
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {/* Active low-quota alerts */}
        {alertsEnabled && aggregated.alerts.length > 0 ? (
          <View style={{ gap: 6 }}>
            {aggregated.alerts.slice(0, 3).map((alert) => {
              const st = toneColors(alert.severity === "warn" ? "warn" : "bad", p);
              return (
                <View
                  key={alert.alertKey}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingHorizontal: space.md,
                    paddingVertical: 9,
                    borderRadius: radius.md,
                    backgroundColor: st.bg,
                    borderWidth: 1,
                    borderColor: st.border,
                  }}
                >
                  <MaterialCommunityIcons name="alert-circle-outline" size={16} color={st.fg} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: st.fg }}>
                      {alertSeverityLabel(alert.severity)} · {alert.providerTitle}
                    </Text>
                    <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>
                      {alert.windowLabel} · 剩余 {formatPctLabel(alert.remainPct)}
                      {alert.resetText ? ` · ${alert.resetText}后重置` : ""}
                    </Text>
                  </View>
                </View>
              );
            })}
          </View>
        ) : null}

        {/* Live quota bars by provider */}
        {loading && aggregated.groups.length === 0 && aggregated.accounts.length === 0 ? (
          <View style={{ alignItems: "center", paddingVertical: space.xl, gap: space.sm }}>
            <PocketSpinner size={24} />
            <Text style={{ fontSize: 12.5, color: p.muted }}>正在读取各电脑的订阅额度…</Text>
          </View>
        ) : onlineHosts.length === 0 ? (
          <View
            style={{
              backgroundColor: p.surface2,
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
            <Text style={{ fontSize: 12.5, color: p.muted, textAlign: "center" }}>
              电脑连线后会自动汇总已登录 CLI 的实时 OAuth 订阅额度。
            </Text>
          </View>
        ) : aggregated.groups.length === 0 && aggregated.accounts.length === 0 ? (
          <View
            style={{
              backgroundColor: p.surface2,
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
            <Text style={{ fontSize: 12.5, color: p.muted, textAlign: "center" }}>
              仅显示电脑端通过 OAuth 登录的订阅额度（Claude、Codex、Antigravity、Copilot 等），不包含 API Key。
            </Text>
          </View>
        ) : (
          <>
            {aggregated.groups.length > 0 ? (
              <View style={{ gap: space.sm }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.muted }}>
                  实时额度（{aggregated.groups.length}）
                </Text>
                {aggregated.groups.map((g) => {
                  const managedProvider = resolveMobileManagedProvider(g.providerKey, g.source);
                  const providerAccounts = managedProvider
                    ? (accountsByProvider.get(managedProvider) ?? []).filter(
                        (a) => !g.hostId || !a.hostId || a.hostId === g.hostId,
                      )
                    : [];
                  const targetHostId = g.hostId || onlineHosts[0]?.id;
                  return (
                    <ProviderQuotaCard
                      key={g.id}
                      group={g}
                      registeredAccounts={providerAccounts}
                      busyKey={accountRegistry.busyKey}
                      onCapture={
                        managedProvider && targetHostId
                          ? () => void accountRegistry.capture(targetHostId, managedProvider)
                          : undefined
                      }
                      onSwitch={(acct) => {
                        const hid = acct.hostId || targetHostId;
                        if (hid) void accountRegistry.switchAccount(hid, acct.provider, acct.id);
                      }}
                      onRequestRemove={(acct) => setPendingRemove(acct)}
                    />
                  );
                })}
              </View>
            ) : null}

            {aggregated.accounts.length > 0 ? (
              <View style={{ gap: space.sm }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.muted }}>
                  已检测账号（{partitionedAccounts.primary.length}）
                </Text>
                {partitionedAccounts.primary.map((acc) => (
                  <AccountRow key={`${acc.id}-${acc.hostId ?? ""}`} account={acc} />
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
                      <Text
                        numberOfLines={1}
                        style={{ flex: 1, fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}
                      >
                        {partitionedAccounts.foldedSummaryLabel}
                      </Text>
                      <MaterialCommunityIcons
                        name={foldedOpen ? "chevron-up" : "chevron-down"}
                        size={16}
                        color={p.muted}
                      />
                    </Pressable>
                    {foldedOpen
                      ? partitionedAccounts.folded.map((acc) => (
                          <AccountRow key={`folded-${acc.id}-${acc.hostId ?? ""}`} account={acc} />
                        ))
                      : null}
                  </View>
                ) : null}
              </View>
            ) : null}
          </>
        )}
      </View>
    </PocketSheet>
  );
}
