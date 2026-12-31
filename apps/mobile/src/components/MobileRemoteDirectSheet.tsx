/**
 * Mobile External Open-Source Remote Desktop Direct-Connect Panel ("专业远程直连").
 *
 * Pure, Light/Dark themed, zero-Emoji, zero-`expo-system-ui` React Native component receiving
 * `palette` cleanly from parent so it renders identically on device and in headless unit tests.
 *
 * Surfaces host-detected open-source & OS-native remote desktop endpoints:
 * - Sunshine / Apollo (GPL-3.0) -> Moonlight 1-tap launch, host IP copy & `:47990` PIN pairing
 * - RustDesk (AGPL-3.0) -> `rustdesk://` 1-tap launch (peer ID or Direct IP `:21118`)
 * - System native Screen Sharing / VNC (`vnc://:5900`) & Windows RDP (`rdp://:3389`)
 * - Copyable host install / enable commands (`brew` / `winget` / `flatpak` / OS settings) when absent
 */
import React from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import {
  formatHostAddressKindLabel,
  type HostRemoteDesktopInfo,
  type RemoteAddressStrategy,
  type RemoteDesktopLaunchPlan,
} from "@herdr-pocket/protocol";
import type { MobilePortalControlsPalette } from "./MobilePortalControlsBar";

export interface MobileRemoteDirectSheetProps {
  palette: MobilePortalControlsPalette;
  hostName?: string;
  info: HostRemoteDesktopInfo;
  plans: readonly RemoteDesktopLaunchPlan[];
  isFallback?: boolean;
  strategy: RemoteAddressStrategy;
  probing?: boolean;
  onSelectStrategy: (strategy: RemoteAddressStrategy) => void;
  onRefreshProbe: () => void;
  onLaunchPlan: (plan: RemoteDesktopLaunchPlan) => void;
  onOpenPairingUrl: (url: string, plan: RemoteDesktopLaunchPlan) => void;
  onCopyText: (value: string, label: string) => void;
  onReturnToBuiltin?: () => void;
}

function statusMeta(
  plan: RemoteDesktopLaunchPlan,
  p: MobilePortalControlsPalette,
): { label: string; bg: string; fg: string; border: string } {
  if (plan.running) {
    return { label: "运行中", bg: p.primary, fg: p.onPrimary, border: p.primary };
  }
  if (plan.installed) {
    return { label: "已安装未启动", bg: p.accentContainer, fg: p.accentText, border: p.primary };
  }
  return { label: "未安装", bg: p.surface2, fg: p.muted, border: p.divider };
}

export function MobileRemoteDirectSheet(props: MobileRemoteDirectSheetProps) {
  const {
    palette: p,
    hostName,
    info,
    plans,
    isFallback = false,
    strategy,
    probing = false,
    onSelectStrategy,
    onRefreshProbe,
    onLaunchPlan,
    onOpenPairingUrl,
    onCopyText,
    onReturnToBuiltin,
  } = props;

  const hasLan = info.addresses.some((a) => a.kind === "lan");
  const hasVpn = info.addresses.some((a) => a.kind === "netbird" || a.kind === "vpn") || Boolean(info.vpnAddress);
  const topPlan = plans[0];
  const displayAddr = topPlan?.selectedAddress ?? info.preferredAddress ?? info.vpnAddress ?? null;
  const displayKind = topPlan?.selectedAddressKind ?? info.addresses[0]?.kind ?? null;
  const runningCount = plans.filter((pl) => pl.running).length;

  return (
    <View style={{ gap: 12 }}>
      {/* Preferred Address & Route Strategy Card */}
      <View
        style={{
          padding: 12,
          borderRadius: 12,
          backgroundColor: p.surface,
          borderWidth: 1,
          borderColor: p.divider,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ fontSize: 12, fontWeight: "700", color: p.muted }}>
              {hostName ? `${hostName} 优选直连地址` : "主机优选直连地址"}
            </Text>
            <Text
              numberOfLines={1}
              style={{ fontSize: 14, fontWeight: "700", color: p.ink, marginTop: 2 }}
            >
              {displayAddr ? `${displayAddr} · ${formatHostAddressKindLabel(displayKind)}` : "未检测到可用局域网或组网地址"}
            </Text>
          </View>
          {displayAddr ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="复制优选地址"
              onPress={() => onCopyText(displayAddr, "主机优选地址")}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 999,
                backgroundColor: p.accentContainer,
                borderWidth: 1,
                borderColor: p.primary,
              }}
            >
              <Text style={{ fontSize: 11.5, fontWeight: "700", color: p.accentText }}>复制地址</Text>
            </Pressable>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          {hasLan || hasVpn ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="优先局域网地址"
                accessibilityState={{ selected: strategy === "lan_first" }}
                onPress={() => onSelectStrategy("lan_first")}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: 999,
                  backgroundColor: strategy === "lan_first" ? p.primary : p.surface2,
                  borderWidth: 1,
                  borderColor: strategy === "lan_first" ? p.primary : p.divider,
                }}
              >
                <Text
                  style={{
                    fontSize: 11.5,
                    fontWeight: "600",
                    color: strategy === "lan_first" ? p.onPrimary : p.ink,
                  }}
                >
                  局域网优先
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="优先 NetBird 或虚拟组网地址"
                accessibilityState={{ selected: strategy === "vpn_first" }}
                onPress={() => onSelectStrategy("vpn_first")}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: 999,
                  backgroundColor: strategy === "vpn_first" ? p.primary : p.surface2,
                  borderWidth: 1,
                  borderColor: strategy === "vpn_first" ? p.primary : p.divider,
                }}
              >
                <Text
                  style={{
                    fontSize: 11.5,
                    fontWeight: "600",
                    color: strategy === "vpn_first" ? p.onPrimary : p.ink,
                  }}
                >
                  虚拟组网优先
                </Text>
              </Pressable>
            </>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重新检测本机远程桌面服务"
            disabled={probing}
            onPress={onRefreshProbe}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 999,
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: p.divider,
              opacity: probing ? 0.5 : 1,
            }}
          >
            <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.ink }}>
              {probing ? "正在检测…" : "重新检测"}
            </Text>
          </Pressable>

          {onReturnToBuiltin ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="返回内置远程操控"
              onPress={onReturnToBuiltin}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 999,
                backgroundColor: p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
              }}
            >
              <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.muted }}>返回内置远控</Text>
            </Pressable>
          ) : null}
        </View>

        <Text style={{ fontSize: 11.5, color: p.muted }}>
          {isFallback
            ? "当前电脑 hostd 版本暂未上报端口状态，已按系统类型提供一键安装与直连指引。"
            : runningCount > 0
              ? `已自动检测到 ${runningCount} 个运行中的专业远程服务，可直接唤起客户端享受原画高帧直连。`
              : "暂未检测到运行中的外部串流服务，可一键复制主机安装或开启命令，装好即开箱直连。"}
        </Text>
      </View>

      {/* Per-Service Direct-Connect Cards */}
      {plans.map((plan) => {
        const badge = statusMeta(plan, p);
        const portText =
          plan.activePorts.length > 0
            ? `端口 ${plan.activePorts.join(" / ")}`
            : `默认端口 ${plan.port}`;
        return (
          <View
            key={plan.id}
            style={{
              padding: 12,
              borderRadius: 12,
              backgroundColor: p.surface,
              borderWidth: 1,
              borderColor: plan.running ? p.primary : p.divider,
              gap: 8,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={1} style={{ fontSize: 14, fontWeight: "700", color: p.ink }}>
                  {`${plan.name} · ${plan.clientName}`}
                </Text>
                <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted, marginTop: 1 }}>
                  {`${plan.license} · ${portText}`}
                </Text>
              </View>
              <View
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: 999,
                  backgroundColor: badge.bg,
                  borderWidth: 1,
                  borderColor: badge.border,
                }}
              >
                <Text style={{ fontSize: 11, fontWeight: "700", color: badge.fg }}>{badge.label}</Text>
              </View>
            </View>

            <Text style={{ fontSize: 12, lineHeight: 17, color: p.muted }}>{plan.pairingGuide}</Text>

            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {plan.readyToLaunch && plan.launchUrl ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`一键唤起 ${plan.clientName}`}
                  onPress={() => onLaunchPlan(plan)}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 7,
                    borderRadius: 999,
                    backgroundColor: p.primary,
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: "700", color: p.onPrimary }}>
                    {`一键唤起 ${plan.clientName}`}
                  </Text>
                </Pressable>
              ) : null}

              {plan.copyTarget ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`复制 ${plan.name} 连接地址`}
                  onPress={() => onCopyText(plan.copyTarget!, `${plan.name} 连接地址`)}
                  style={{
                    paddingHorizontal: 11,
                    paddingVertical: 7,
                    borderRadius: 999,
                    backgroundColor: p.accentContainer,
                    borderWidth: 1,
                    borderColor: p.primary,
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: "700", color: p.accentText }}>复制连接地址</Text>
                </Pressable>
              ) : null}

              {plan.pairingUrl ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`打开 ${plan.name} 配对页`}
                  onPress={() => onOpenPairingUrl(plan.pairingUrl!, plan)}
                  style={{
                    paddingHorizontal: 11,
                    paddingVertical: 7,
                    borderRadius: 999,
                    backgroundColor: p.surface2,
                    borderWidth: 1,
                    borderColor: p.divider,
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: "600", color: p.ink }}>打开 PIN 配对页</Text>
                </Pressable>
              ) : null}

              {!plan.running && plan.installed && plan.enableCommand ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`复制 ${plan.name} 启动命令`}
                  onPress={() => onCopyText(plan.enableCommand!, `${plan.name} 开启命令`)}
                  style={{
                    paddingHorizontal: 11,
                    paddingVertical: 7,
                    borderRadius: 999,
                    backgroundColor: p.surface2,
                    borderWidth: 1,
                    borderColor: p.divider,
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: "600", color: p.ink }}>复制开启命令</Text>
                </Pressable>
              ) : null}

              {!plan.installed && plan.installCommand ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`复制 ${plan.name} 安装命令`}
                  onPress={() => onCopyText(plan.installCommand!, `${plan.name} 主机安装命令`)}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 7,
                    borderRadius: 999,
                    backgroundColor: p.accentContainer,
                    borderWidth: 1,
                    borderColor: p.primary,
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: "700", color: p.accentText }}>复制主机安装命令</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}
