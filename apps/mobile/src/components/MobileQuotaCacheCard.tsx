/**
 * Mobile Calm Token & Cache Breakdown Card for `MobileQuotasModal`.
 * Uses a single sleek 4px bar + compact inline legend (replacing 4 boxy sub-cards).
 */
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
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
    { key: "input", label: "输入", tokens: bd.input, pct: bd.inputPct, color: p.muted },
    { key: "cacheRead", label: "缓存读", tokens: bd.cacheRead, pct: bd.cacheReadPct, color: p.mint },
    { key: "cacheWrite", label: "缓存写", tokens: bd.cacheWrite, pct: bd.cacheWritePct, color: p.warn },
    { key: "output", label: "输出", tokens: bd.output, pct: bd.outputPct, color: p.primary },
  ];

  return (
    <View
      testID="mobile-quota-cache-card"
      style={{
        backgroundColor: p.surface,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: p.divider,
        padding: space.md,
        gap: space.sm,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text style={{ fontFamily: fonts.monoBold, fontSize: 17, color: p.ink }}>
            {summary.hasAnyTokens ? formatMobileCacheUsd(bd.estimatedCostUsd) : "—"}
          </Text>
          <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 10.5, color: p.faint }}>
            {summary.hasAnyTokens
              ? `${formatMobileCompactTokens(bd.totalTokens)} tok · ${summary.sessions} 会话`
              : "正在统计用量…"}
          </Text>
        </View>
        <View
          style={{
            flexDirection: "row",
            padding: 2,
            borderRadius: radius.sm,
            backgroundColor: p.surface2,
            borderWidth: 1,
            borderColor: p.divider,
          }}
        >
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
                  paddingVertical: 3,
                  borderRadius: 5,
                  backgroundColor: active ? p.surface : "transparent",
                }}
              >
                <Text
                  style={{
                    fontFamily: active ? fonts.bodySemi : fonts.body,
                    fontSize: 11,
                    color: active ? p.ink : p.muted,
                  }}
                >
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {summary.hasAnyTokens ? (
        <>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
            <View testID="mobile-quota-cache-hit-rate" style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.mint }} />
              <Text style={{ fontFamily: fonts.monoBold, fontSize: 11.5, color: p.ink }}>
                缓存命中 {bd.cacheHitRatePct !== null ? `${bd.cacheHitRatePct.toFixed(1)}%` : "0.0%"}
              </Text>
            </View>
            {bd.netCacheSavingsUsd !== null && bd.netCacheSavingsUsd > 0 ? (
              <Text testID="mobile-quota-cache-savings" style={{ fontFamily: fonts.mono, fontSize: 11, color: p.muted }}>
                净省 {formatMobileCacheUsd(bd.netCacheSavingsUsd)}
              </Text>
            ) : null}
          </View>

          <View
            testID="mobile-quota-four-seg-bar"
            style={{
              height: 4,
              borderRadius: 2,
              backgroundColor: p.surface3,
              overflow: "hidden",
              flexDirection: "row",
            }}
          >
            {segments.map((seg) =>
              seg.pct > 0 ? (
                <View key={seg.key} style={{ width: `${Math.max(1, seg.pct)}%`, height: 4, backgroundColor: seg.color }} />
              ) : null,
            )}
          </View>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {segments.map((seg) => (
              <View key={seg.key} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: seg.color }} />
                <Text style={{ fontFamily: fonts.body, fontSize: 10.5, color: p.faint }}>{seg.label}</Text>
                <Text style={{ fontFamily: fonts.mono, fontSize: 10.5, color: p.ink }}>
                  {formatMobileCompactTokens(seg.tokens)}
                </Text>
              </View>
            ))}
          </View>
        </>
      ) : null}
    </View>
  );
});
