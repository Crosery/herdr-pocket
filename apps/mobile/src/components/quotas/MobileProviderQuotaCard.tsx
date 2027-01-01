/**
 * De-nested, restrained Mobile Provider Quota Card & Account Rows.
 * - Calm neutral surface with subtle 3px left accent stripe ONLY when attention is required.
 * - Thin 4px progress bars with tabular numerals.
 * - Progressive disclosure footer for `本机账号池` (collapsed by default on healthy cards)
 *   and `次要模型额度`.
 */
import { useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type {
  HostQuotaGroupBar,
  HostQuotaProviderGroup,
  RegisteredAccountView,
} from "@herdr-pocket/protocol";
import {
  formatMobileAccountDisabledReason,
  formatMobileAccountQuotaMeta,
  resolveMobileBarResetLabel,
  resolveMobileBlockingLongerWindowCap,
  type MobileCaptureTarget,
} from "../../lib/mobileAccountRegistry";
import { resolveMobileProviderHeaderBadges } from "../../lib/mobileQuotaCacheBreakdown";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space, type Palette } from "../../theme/tokens";
import { ModelBrandIcon } from "../ModelBrandIcon";

const BAR_TONE_BAD_BELOW_PCT = 20;
const BAR_TONE_WARN_BELOW_PCT = 50;
const MIN_VISIBLE_FILL_PCT = 2;
const MAX_PCT = 100;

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

export function renderMobileAccountRows(
  registeredAccounts: readonly RegisteredAccountView[],
  p: Palette,
  busyKey: string | null,
  onSwitch: (acct: RegisteredAccountView) => void,
  onRequestRemove: (acct: RegisteredAccountView) => void,
  hostLabelById?: ReadonlyMap<string, string>,
) {
  const showHostLabel = Boolean(hostLabelById && hostLabelById.size > 1);
  return (
    <View style={{ borderTopWidth: 1, borderTopColor: p.divider }}>
      {registeredAccounts.map((acct, idx) => {
        const { remainLabel, resetLabel } = formatMobileAccountQuotaMeta(acct, Date.now());
        const disabledReason = formatMobileAccountDisabledReason(acct);
        const hostTag = showHostLabel && acct.hostId ? hostLabelById?.get(acct.hostId) || acct.hostName : "";
        const switching = busyKey === `switch:${acct.hostId ?? ""}:${acct.provider}:${acct.id}`;
        const isLimited = /429|限流/.test(acct.statusNote ?? "");
        const rowTone =
          acct.status === "expired" || acct.status === "error" || (!isLimited && acct.status !== "signed_out" && typeof acct.primaryRemainPct === "number" && acct.primaryRemainPct < BAR_TONE_BAD_BELOW_PCT)
            ? "bad"
            : isLimited || (acct.status !== "signed_out" && typeof acct.primaryRemainPct === "number" && acct.primaryRemainPct < BAR_TONE_WARN_BELOW_PCT)
              ? "warn"
              : acct.status === "signed_out"
                ? "neutral"
                : acct.isActive ? "ok" : "neutral";
        const statusTone = toneColors(rowTone, p);
        return (
          <View
            key={`${acct.hostId ?? ""}:${acct.id}`}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingVertical: 8,
              paddingLeft: acct.isActive ? 8 : 2,
              borderLeftWidth: acct.isActive ? 2 : 0,
              borderLeftColor: p.mint,
              borderTopWidth: idx > 0 ? 1 : 0,
              borderTopColor: p.divider,
            }}
          >
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                backgroundColor: acct.isActive ? p.mint : rowTone === "bad" ? p.error : rowTone === "warn" ? p.warn : p.divider,
              }}
            />
            <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.ink }}>
                  {acct.label}
                </Text>
                {hostTag ? (
                  <Text numberOfLines={1} style={{ fontFamily: fonts.body, fontSize: 10.5, color: p.faint }}>
                    {hostTag}
                  </Text>
                ) : null}
              </View>
              <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 10.5, color: p.muted }}>
                {[remainLabel, resetLabel, disabledReason && !remainLabel.includes(disabledReason) ? disabledReason : ""]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </View>
            {!acct.isActive ? (
              <Pressable
                disabled={!acct.switchable || busyKey !== null}
                accessibilityRole="button"
                accessibilityLabel={`切换到 ${acct.label}`}
                onPress={() => onSwitch(acct)}
                style={({ pressed }) => ({
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: radius.sm,
                  backgroundColor: pressed ? p.surface3 : p.surface2,
                  borderWidth: 1,
                  borderColor: p.divider,
                })}
              >
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: statusTone.fg }}>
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
              <MaterialCommunityIcons name="trash-can-outline" size={14} color={p.faint} />
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}

export function MobileProviderQuotaCard({
  group,
  secondaryBars: secondaryBarsProp,
  registeredAccounts,
  busyKey,
  needsAttention,
  onSwitch,
  onCapture,
  captureTargets,
  hostLabels,
  onRequestRemove,
}: {
  group: HostQuotaProviderGroup;
  secondaryBars?: readonly HostQuotaGroupBar[];
  registeredAccounts: readonly RegisteredAccountView[];
  busyKey: string | null;
  needsAttention: boolean;
  onSwitch: (acct: RegisteredAccountView) => void;
  onCapture?: (hostId?: string) => void;
  captureTargets?: readonly MobileCaptureTarget[];
  hostLabels?: readonly string[];
  onRequestRemove: (acct: RegisteredAccountView) => void;
}) {
  const p = usePalette();
  const [secondaryOpen, setSecondaryOpen] = useState(false);
  const [poolOpen, setPoolOpen] = useState(needsAttention);
  const hostNames =
    hostLabels && hostLabels.length > 0
      ? hostLabels
      : group.hostNames?.length
        ? group.hostNames
        : group.hostName
          ? [group.hostName]
          : [];
  const secondaryBars = secondaryBarsProp ?? group.secondaryBars ?? [];
  const nowMs = Date.now();
  const hostLabelById =
    captureTargets && captureTargets.length > 1
      ? new Map(captureTargets.map((t) => [t.hostId, t.label] as const))
      : undefined;

  const primaryBadge = resolveMobileProviderHeaderBadges({
    alertSeverity: group.alertSeverity,
    minRemainPct: group.minRemainPct,
    tone: group.tone,
    overallRemainLabel: group.minRemainPct <= 0 ? "已用完" : `剩 ${formatPctLabel(group.minRemainPct)}`,
  })[0];

  const stripeColor = needsAttention
    ? group.alertSeverity === "warn"
      ? p.warn
      : p.error
    : undefined;

  const renderBar = (bar: HostQuotaGroupBar, idx: number, prefix: string) => {
    const blockingCap = resolveMobileBlockingLongerWindowCap(bar, group.bars, nowMs);
    const bTone = toneColors(blockingCap ? "bad" : resolveBarTone(bar), p);
    const remainPct = clampPct(bar.remainPct);
    const fillPct = remainPct > 0 ? Math.max(MIN_VISIBLE_FILL_PCT, remainPct) : 0;
    const resetLabel = resolveMobileBarResetLabel(bar, nowMs);
    return (
      <View key={`${prefix}-${bar.label}-${idx}`} style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 11.5, color: p.muted, fontFamily: fonts.bodySemi }}>
            {bar.label || "窗口额度"}
          </Text>
          <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.ink }}>
            <Text style={{ color: bTone.fg, fontFamily: fonts.monoBold }}>
              {remainPct <= 0 ? "已用完" : `剩 ${formatPctLabel(remainPct)}`}
            </Text>
            {resetLabel ? <Text style={{ color: p.faint }}> · {resetLabel}</Text> : null}
          </Text>
        </View>
        <View style={{ height: 4, borderRadius: 2, backgroundColor: p.surface3, overflow: "hidden" }}>
          <View style={{ height: 4, width: `${fillPct}%`, borderRadius: 2, backgroundColor: bTone.fg }} />
        </View>
        {blockingCap ? (
          <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 10.5, color: bTone.fg }}>
            {blockingCap.notice}
          </Text>
        ) : null}
      </View>
    );
  };

  return (
    <View
      style={{
        backgroundColor: p.surface,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: p.divider,
        borderLeftWidth: stripeColor ? 3 : 1,
        borderLeftColor: stripeColor ?? p.divider,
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
          <ModelBrandIcon model={group.brandProvider || group.providerKey} size={15} color={p.ink} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
            {group.title}
          </Text>
          {group.account || hostNames.length > 0 ? (
            <Text numberOfLines={1} style={{ fontSize: 11, color: p.faint }}>
              {[group.account, hostNames.length > 1 ? `${hostNames.length} 台设备` : hostNames[0]]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          ) : null}
        </View>
        {primaryBadge ? (() => {
          const bt = toneColors(primaryBadge.tone, p);
          return (
            <View
              testID={`mobile-quota-header-badge-${primaryBadge.key}`}
              style={{
                paddingHorizontal: 8,
                paddingVertical: 2,
                borderRadius: radius.sm,
                backgroundColor: bt.bg,
                borderWidth: 1,
                borderColor: bt.border,
              }}
            >
              <Text style={{ fontFamily: primaryBadge.mono ? fonts.monoBold : fonts.bodySemi, fontSize: 11, color: bt.fg }}>
                {primaryBadge.label}
              </Text>
            </View>
          );
        })() : null}
      </View>

      <View style={{ gap: 8 }}>{group.bars.map((bar, idx) => renderBar(bar, idx, `${group.id}-p`))}</View>

      {/* Progressive disclosure footer */}
      {(registeredAccounts.length > 0 || secondaryBars.length > 0 || onCapture) ? (
        <View style={{ gap: 6, paddingTop: 6, borderTopWidth: 1, borderTopColor: p.divider }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            {registeredAccounts.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: poolOpen }}
                onPress={() => setPoolOpen((v) => !v)}
                style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 2 }}
              >
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.muted }}>
                  本机账号池（{hostNames.length > 1 ? `${hostNames.length} 台设备` : `${registeredAccounts.length} 账号`}）
                </Text>
                <MaterialCommunityIcons name={poolOpen ? "chevron-up" : "chevron-down"} size={14} color={p.muted} />
              </Pressable>
            ) : <View />}

            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              {secondaryBars.length > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: secondaryOpen }}
                  onPress={() => setSecondaryOpen((v) => !v)}
                  style={{ flexDirection: "row", alignItems: "center", gap: 2, paddingVertical: 2 }}
                >
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.muted }}>
                    次要额度（{secondaryBars.length}）
                  </Text>
                  <MaterialCommunityIcons name={secondaryOpen ? "chevron-up" : "chevron-down"} size={14} color={p.muted} />
                </Pressable>
              ) : null}
              {onCapture && (!captureTargets || captureTargets.length <= 1) ? (
                <Pressable
                  disabled={busyKey !== null}
                  accessibilityRole="button"
                  accessibilityLabel={`登记当前 ${group.title} 账号`}
                  onPress={() => onCapture(captureTargets?.[0]?.hostId)}
                  style={{ paddingVertical: 2 }}
                >
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.accentText }}>登记</Text>
                </Pressable>
              ) : null}
            </View>
          </View>

          {secondaryOpen ? (
            <View style={{ gap: 8, padding: space.sm, borderRadius: radius.sm, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}>
              {secondaryBars.map((bar, idx) => renderBar(bar, idx, `${group.id}-s`))}
            </View>
          ) : null}

          {poolOpen && registeredAccounts.length > 0
            ? renderMobileAccountRows(registeredAccounts, p, busyKey, onSwitch, onRequestRemove, hostLabelById)
            : null}
        </View>
      ) : null}
    </View>
  );
}
