/**
 * Native mobile bottom-sheet displaying host route status (Active vs Standby),
 * 3-hop health checks (Relay -> Host Online -> Direct Link), and 1-tap actions
 * to reconnect, retry direct link, or copy a redacted diagnosis summary.
 */
import { memo, useCallback, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import type { Device } from "@herdr-pocket/protocol";
import {
  buildHostConnectionDiagnosis,
  formatHostConnectionDiagnosticSummary,
  type DiagnosticHopState,
  type DiagnosticRouteState,
} from "../lib/hostConnectionDiagnostics";
import { getDirectTransportInfo, pingNow, retryDirectLinkNow } from "../lib/relay";
import { useLive } from "../lib/store";
import { PocketButton, PocketSheet } from "./pocket";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

export const MobileHostConnectionSheet = memo(function MobileHostConnectionSheet({
  visible,
  host,
  onDismiss,
}: {
  visible: boolean;
  host: Device | null;
  onDismiss: () => void;
}) {
  const p = usePalette();
  const link = useLive((s) => s.link);
  const rttMs = useLive((s) => s.rttMs);
  const directAddr = useLive((s) => (host ? s.direct[host.id] : undefined));
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [transportOverride, setTransportOverride] = useState<ReturnType<typeof getDirectTransportInfo> | null>(null);

  const diag = useMemo(() => {
    if (!host) return null;
    const info = transportOverride ?? getDirectTransportInfo(host.id);
    return buildHostConnectionDiagnosis({
      device: host,
      relayLink: link,
      relayRttMs: rttMs,
      directKind: directAddr || info.isDirect ? info.kind : "relay",
      directLabel: info.isDirect ? info.label : null,
      directRttMs: info.isDirect ? info.rttMs : null,
    });
  }, [directAddr, host, link, rttMs, transportOverride]);

  const handleReconnect = useCallback(() => {
    pingNow();
    if (host) setTransportOverride(getDirectTransportInfo(host.id));
    setStatusNote("已发送链路重连与延迟测速请求");
  }, [host]);

  const handleRetryDirect = useCallback(() => {
    if (!host) return;
    const triggered = retryDirectLinkNow(host.id);
    setTransportOverride(getDirectTransportInfo(host.id));
    setStatusNote(triggered ? "已发起局域网 / P2P 直连探测" : "当前状态暂无法发起直连，请先确保中继与电脑在线");
  }, [host]);

  const handleCopyDiag = useCallback(() => {
    if (!diag) return;
    const summary = formatHostConnectionDiagnosticSummary(diag);
    void Clipboard.setStringAsync(summary)
      .then(() => setStatusNote("已复制脱敏连接诊断摘要"))
      .catch(() => setStatusNote("复制失败，请稍后重试"));
  }, [diag]);

  if (!visible || !host || !diag) return null;

  const hopVisual = (status: DiagnosticHopState) => {
    if (status === "ok") return { icon: "check-circle-outline" as const, color: p.mint };
    if (status === "fail") return { icon: "close-circle-outline" as const, color: p.error };
    return { icon: "minus-circle-outline" as const, color: p.faint };
  };

  const routeColors = (state: DiagnosticRouteState) => {
    if (state === "active") return { fg: p.mint, bg: p.mintContainer };
    if (state === "standby") return { fg: p.muted, bg: p.surface };
    return { fg: p.faint, bg: p.surface };
  };

  return (
    <PocketSheet
      visible={visible}
      onDismiss={onDismiss}
      title={`${host.name} · 连接诊断`}
      sub={`当前路径：${diag.activeRouteLabel}${diag.rttLabel ? ` · ${diag.rttLabel}` : ""}`}
    >
      <View testID="mobile-host-connection-sheet" style={{ gap: space.md, paddingBottom: space.md }}>
        {/* 1. Routes */}
        <View style={{ gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.muted }}>可用链路</Text>
          <View style={{ backgroundColor: p.surface2, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, overflow: "hidden" }}>
            {diag.routes.map((route, idx) => {
              const rc = routeColors(route.state);
              return (
                <View
                  key={route.id}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 10,
                    paddingHorizontal: space.md,
                    paddingVertical: 10,
                    borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                    borderTopColor: p.divider,
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}>{route.label}</Text>
                    <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>{route.detail}</Text>
                  </View>
                  <View style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.pill, backgroundColor: rc.bg }}>
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11, color: rc.fg }}>{route.badgeLabel}</Text>
                  </View>
                </View>
              );
            })}
          </View>
        </View>

        {/* 2. 3-Hop Checks */}
        <View style={{ gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.muted }}>三跳健康检查</Text>
          <View style={{ backgroundColor: p.surface2, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, padding: space.md, gap: 10 }}>
            {diag.hops.map((hop) => {
              const vis = hopVisual(hop.status);
              return (
                <View key={hop.id} testID={`mobile-diag-hop-${hop.id}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                  <MaterialCommunityIcons name={vis.icon} size={18} color={vis.color} style={{ marginTop: 1 }} />
                  <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                    <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}>{hop.title}</Text>
                    <Text style={{ fontSize: 12, color: p.muted }}>{hop.detail}</Text>
                  </View>
                </View>
              );
            })}
            <View style={{ paddingTop: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: p.divider, gap: 3 }}>
              <Text style={{ fontSize: 12, color: p.ink }}>{diag.directHint}</Text>
              <Text style={{ fontSize: 11.5, color: p.muted }}>{diag.suggestion}</Text>
            </View>
          </View>
        </View>

        {statusNote ? (
          <Text testID="mobile-diag-status-note" style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText, textAlign: "center" }}>
            {statusNote}
          </Text>
        ) : null}

        {/* 3. Action loop */}
        <View style={{ flexDirection: "row", gap: 8 }}>
          <PocketButton size="sm" grow variant="soft" icon="refresh" onPress={handleReconnect}>立即重连</PocketButton>
          <PocketButton size="sm" grow variant="primary" icon="lan-connect" onPress={handleRetryDirect}>尝试直连</PocketButton>
        </View>
        <PocketButton size="sm" variant="ghost" icon="content-copy" onPress={handleCopyDiag}>复制诊断信息</PocketButton>
      </View>
    </PocketSheet>
  );
});
