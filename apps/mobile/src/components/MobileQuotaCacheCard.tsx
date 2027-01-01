/**
 * Mobile 4-Segment Token & Cache Breakdown Card for `MobileQuotasModal`.
 *
 * Fetches `host.usage` (`24h` / `7d` / `30d`) across online hosts and renders:
 * - Cache hit rate (`缓存命中 XX.X%`) + net cache savings (`缓存净省 $X.XX`)
 * - 4-segment proportional bar (`输入` / `缓存读` / `缓存写` / `输出`)
 * - Compact 2x2 breakdown grid with monospace counts and percentages.
 *
 * Strictly themed via `usePalette()`, zero emojis, Pocket primitives only.
 */
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { HostUsageResult } from "@herdr-pocket/protocol";
type UsageWindow = "24h" | "7d" | "30d";
import { call } from "../lib/relay";
import { useLive } from "../lib/store";
import {
  aggregateMobileMultiHostUsageCache,
  formatMobileCacheUsd,
  formatMobileCompactTokens,
} from "../lib/mobileQuotaCacheBreakdown";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

const USAGE_RPC_TIMEOUT_MS = 12_000;
const WINDOW_OPTIONS: ReadonlyArray<{ id: UsageWindow; label: string }> = [
  { id: "24h", label: "24h" },
  { id: "7d", label: "7天" },
  { id: "30d", label: "30天" },
];

export interface MobileQuotaCacheCardProps {
  onlineHosts: readonly { id: string; name: string }[];
  visible: boolean;
  refreshNonce?: number;
}

export const MobileQuotaCacheCard = memo(function MobileQuotaCacheCard({
  onlineHosts,
  visible,
  refreshNonce = 0,
}: MobileQuotaCacheCardProps) {
  const p = usePalette();
  const link = useLive((s) => s.link);
  const [windowId, setWindowId] = useState<UsageWindow>("24h");
  const [usageByHost, setUsageByHost] = useState<Record<string, HostUsageResult>>({});
  const [loading, setLoading] = useState(false);

  const hostsSig = useMemo(() => onlineHosts.map((h) => h.id).join("|"), [onlineHosts]);

  const fetchUsage = useCallback(async () => {
    if (!visible || link !== "online" || onlineHosts.length === 0) return;
    setLoading(true);
    try {
      const settled = await Promise.allSettled(
        onlineHosts.map(async (host) => {
          const res = await call(host.id, "host.usage", { window: windowId }, USAGE_RPC_TIMEOUT_MS);
          return { hostId: host.id, res };
        }),
      );
      const next: Record<string, HostUsageResult> = {};
      for (const item of settled) {
        if (item.status === "fulfilled" && item.value.res) {
          next[item.value.hostId] = item.value.res;
        }
      }
      setUsageByHost(next);
    } finally {
      setLoading(false);
    }
  }, [link, onlineHosts, visible, windowId]);

  useEffect(() => {
    void fetchUsage();
  }, [fetchUsage, hostsSig, refreshNonce]);

  const summary = useMemo(
    () => aggregateMobileMultiHostUsageCache(onlineHosts.map((h) => usageByHost[h.id])),
    [onlineHosts, usageByHost],
  );

  if (onlineHosts.length === 0) return null;
  if (!loading && !summary.hasAnyTokens) return null;

  const bd = summary.breakdown;
  const segments = [
    { key: "input", label: "输入", tokens: bd.input, pct: bd.inputPct, color: p.sky },
    { key: "cacheRead", label: "缓存读", tokens: bd.cacheRead, pct: bd.cacheReadPct, color: p.mint },
    { key: "cacheWrite", label: "缓存写", tokens: bd.cacheWrite, pct: bd.cacheWritePct, color: p.warn },
    { key: "output", label: "输出", tokens: bd.output, pct: bd.outputPct, color: p.primary },
  ];

  return (
    <View
      testID="mobile-quota-cache-card"
      style={{
        backgroundColor: p.surface2,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: p.divider,
        padding: space.md,
        gap: space.sm,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>用量与缓存明细</Text>
          <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 11, color: p.muted }}>
            {summary.hasAnyTokens
              ? `${formatMobileCompactTokens(bd.totalTokens)} tok · 折算 ${formatMobileCacheUsd(bd.estimatedCostUsd)} · ${summary.sessions} 会话`
              : "正在统计 Token 与缓存…"}
          </Text>
        </View>
        <View style={{ flexDirection: "row", gap: 4 }}>
          {WINDOW_OPTIONS.map((opt) => {
            const active = windowId === opt.id;
            return (
              <Pressable
                key={opt.id}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => setWindowId(opt.id)}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: radius.pill,
                  backgroundColor: active ? p.primary : p.surface,
                  borderWidth: 1,
                  borderColor: active ? p.primary : p.divider,
                }}
              >
                <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: active ? p.onPrimary : p.muted }}>
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {summary.hasAnyTokens ? (
        <>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <View
              testID="mobile-quota-cache-hit-rate"
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: radius.pill,
                backgroundColor: p.mintContainer,
                borderWidth: 1,
                borderColor: p.divider,
              }}
            >
              <MaterialCommunityIcons name="lightning-bolt-outline" size={12} color={p.mint} />
              <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: p.mint }}>
                命中率 {bd.cacheHitRatePct !== null ? `${bd.cacheHitRatePct.toFixed(1)}%` : "0.0%"}
              </Text>
            </View>
            {bd.netCacheSavingsUsd !== null && bd.netCacheSavingsUsd > 0 ? (
              <View
                testID="mobile-quota-cache-savings"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: radius.pill,
                  backgroundColor: p.accentContainer,
                  borderWidth: 1,
                  borderColor: p.accentBorder,
                }}
              >
                <MaterialCommunityIcons name="piggy-bank-outline" size={12} color={p.accentText} />
                <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: p.accentText }}>
                  缓存净省 {formatMobileCacheUsd(bd.netCacheSavingsUsd)}
                </Text>
              </View>
            ) : null}
          </View>

          {/* 4-segment stacked proportional bar */}
          <View
            testID="mobile-quota-four-seg-bar"
            style={{
              height: 6,
              borderRadius: 3,
              backgroundColor: p.surface3,
              overflow: "hidden",
              flexDirection: "row",
            }}
          >
            {segments.map((seg) =>
              seg.pct > 0 ? (
                <View key={seg.key} style={{ width: `${Math.max(1, seg.pct)}%`, height: 6, backgroundColor: seg.color }} />
              ) : null,
            )}
          </View>

          {/* 2x2 metric grid */}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {segments.map((seg) => (
              <View
                key={seg.key}
                style={{
                  flexGrow: 1,
                  flexBasis: "46%",
                  minWidth: 120,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  paddingHorizontal: 9,
                  paddingVertical: 6,
                  borderRadius: radius.sm,
                  backgroundColor: p.surface,
                  borderWidth: 1,
                  borderColor: p.divider,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: seg.color }} />
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.muted }}>{seg.label}</Text>
                </View>
                <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.ink }}>
                  {formatMobileCompactTokens(seg.tokens)} ({seg.pct.toFixed(0)}%)
                </Text>
              </View>
            ))}
          </View>
        </>
      ) : null}
    </View>
  );
});
