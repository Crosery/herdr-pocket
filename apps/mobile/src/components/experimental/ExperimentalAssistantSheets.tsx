/**
 * Extracted bottom sheets for `ExperimentalAssistantHub`:
 * - `ExperimentalNeedsYouSheet`: unified 5-source attention triage with 1-tap `在对话里修改`
 * - `ExperimentalWorkspaceSheet`: live workspace sessions / browser / desktop / files drawer
 * - `ExpSheet` + `warmPocketSheetModule`: lazy `PocketSheet` wrapper preserving first-paint latency
 */
import { memo, useEffect, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import type { Href } from "expo-router";
import { mobileRouter as router } from "../../lib/routerReadiness";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { decideAction, useAssistant } from "../../lib/assistant";
import { agentSpace, agentTitle, relTime } from "../../lib/format";
import {
  NEEDS_YOU_DEFAULT_ACTIONS,
  NEEDS_YOU_SOURCE_LABELS,
  buildLocalNeedsYouFallback,
  useMobileBotCollaboration,
  type NeedsYouItem,
} from "../../lib/mobileBotCollaborationClient";
import { openAgentGuarded } from "../../lib/mobileNavGuard";
import { useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { QUICK_EDIT_BUTTON_LABEL, buildQuickEditPrompt } from "../../lib/quickEditPrompt";
import { pendingSchedule, sessionPreview } from "../../lib/sessionAttention";
import { allAgents, useLive } from "../../lib/store";
import { effectiveAgentStatus, fonts, radius, space, type Palette } from "../../theme/tokens";
import { reviewSchedule } from "./useSessionInbox";

export type ExpPocketSheetProps = {
  visible: boolean;
  onDismiss: () => void;
  title?: string;
  sub?: string;
  children: ReactNode;
};

let cachedPocketSheet: ComponentType<ExpPocketSheetProps> | null = null;
let pocketSheetLoadPromise: Promise<ComponentType<ExpPocketSheetProps> | null> | null = null;

export function warmPocketSheetModule(): Promise<ComponentType<ExpPocketSheetProps> | null> {
  if (cachedPocketSheet) return Promise.resolve(cachedPocketSheet);
  if (!pocketSheetLoadPromise) {
    pocketSheetLoadPromise = import("../pocket")
      .then((m) => {
        if (m?.PocketSheet) cachedPocketSheet = m.PocketSheet as ComponentType<ExpPocketSheetProps>;
        return cachedPocketSheet;
      })
      .catch(() => null);
  }
  return pocketSheetLoadPromise;
}

export function ExpSheet({ palette: fallbackPalette, ...props }: ExpPocketSheetProps & { palette?: Palette }) {
  const [SheetImpl, setSheetImpl] = useState<ComponentType<ExpPocketSheetProps> | null>(() => cachedPocketSheet);
  useEffect(() => {
    if (!props.visible || SheetImpl) return;
    let alive = true;
    void warmPocketSheetModule().then((impl) => {
      if (alive && impl) setSheetImpl(() => impl);
    });
    return () => { alive = false; };
  }, [props.visible, SheetImpl]);
  if (!props.visible) return null;
  if (SheetImpl) return <SheetImpl {...props} />;
  return (
    <View style={[styles.fallbackSheet, { backgroundColor: fallbackPalette?.scrim ?? "rgba(0, 0, 0, 0.45)" }]}>
      <Pressable onPress={props.onDismiss} style={{ flex: 1 }} />
      <View style={[styles.fallbackSheetCard, { backgroundColor: fallbackPalette?.surface ?? "#16171C", borderTopWidth: StyleSheet.hairlineWidth, borderColor: fallbackPalette?.divider ?? "#2A2D37" }]}>
        {props.title ? <Text style={{ fontFamily: fonts.bodyBold, fontSize: 16, marginBottom: space.sm, color: fallbackPalette?.ink ?? "#F4F5F8" }}>{props.title}</Text> : null}
        <ScrollView keyboardShouldPersistTaps="handled">{props.children}</ScrollView>
      </View>
    </View>
  );
}

export const WS_TABS = [
  { id: "sessions", label: "活跃会话" },
  { id: "browser", label: "浏览器" },
  { id: "desktop", label: "桌面" },
  { id: "files", label: "文件" },
] as const;
export type WorkspaceTab = (typeof WS_TABS)[number]["id"];

export const ExperimentalNeedsYouSheet = memo(function ExperimentalNeedsYouSheet({
  palette: p,
  onDismiss,
  onError,
  onPrefillReply,
}: {
  palette: Palette;
  onDismiss: () => void;
  onError: (msg: string) => void;
  onPrefillReply?: (prompt: string) => void;
}) {
  const agentsByHost = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const items = useAssistant((s) => s.items);
  const projectOverview = useMobileProjectBots((s) => s.overview);
  const remoteNeedsYou = useMobileBotCollaboration((s) => s.needsYou);

  const needsYouItems = useMemo<NeedsYouItem[]>(() => {
    const local = buildLocalNeedsYouFallback({ agentsByHost, devices, assistantItems: items, projectOverview });
    return remoteNeedsYou && !remoteNeedsYou.fromFallback
      ? remoteNeedsYou.items.filter((row) => row.source !== "schedule" || pendingSchedule(row, items))
      : local.items;
  }, [agentsByHost, devices, items, projectOverview, remoteNeedsYou]);

  return (
    <ExpSheet palette={p} visible onDismiss={onDismiss} title={`需要你 (${needsYouItems.length})`} sub="等待输入、待审批、助理请示、协作交接与定时提醒">
      <View style={{ gap: space.sm }}>
        {needsYouItems.length === 0 ? (
          <Text style={{ textAlign: "center", color: p.muted, fontSize: 13.5, paddingVertical: space.lg }}>当前没有阻塞项，助理运行平稳。</Text>
        ) : needsYouItems.map((item) => {
          const sourceLabel = NEEDS_YOU_SOURCE_LABELS[item.source];
          const actionLabel = item.actionLabel || NEEDS_YOU_DEFAULT_ACTIONS[item.source];
          const canQuickEdit = Boolean(onPrefillReply && (item.source === "schedule" || item.source === "approval"));
          const triggerQuickEdit = () => {
            if (!onPrefillReply) return;
            const prompt = buildQuickEditPrompt({
              kind: item.source === "schedule" ? "schedule" : "approval",
              title: item.title,
              summary: item.summary || item.subtitle,
            });
            onPrefillReply(prompt);
            onDismiss();
          };
          return (
            <View key={item.id} style={[styles.createBox, { backgroundColor: p.surface2, borderColor: p.divider }]}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: item.urgency === "now" ? p.accentContainer : p.surface }}>
                  <Text style={{ fontSize: 10.5, fontFamily: fonts.bodyBold, color: item.urgency === "now" ? p.accentText : p.muted }}>{sourceLabel}</Text>
                </View>
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>{sessionPreview(item.title)}</Text>
              </View>
              <Text numberOfLines={2} style={{ fontSize: 12, color: p.muted }}>{sessionPreview(item.summary || item.subtitle)}</Text>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>{relTime(item.createdAt || item.ts)}</Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  {canQuickEdit ? (
                    <Pressable
                      testID={`experimental-needs-quick-edit-${item.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={QUICK_EDIT_BUTTON_LABEL}
                      onPress={triggerQuickEdit}
                      style={[styles.miniBtn, { backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider }]}
                    >
                      <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.accentText }}>{QUICK_EDIT_BUTTON_LABEL}</Text>
                    </Pressable>
                  ) : null}
                  {item.source === "approval" && item.actionId ? (
                    <>
                      <Pressable onPress={() => void decideAction(item.actionId!, "cancel").catch((e) => onError((e as Error).message))} style={[styles.miniBtn, { backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider }]}><Text style={{ fontSize: 12, color: p.muted }}>取消</Text></Pressable>
                      <Pressable onPress={() => void decideAction(item.actionId!, "confirm").catch((e) => onError((e as Error).message))} style={[styles.miniBtn, { backgroundColor: p.primary }]}><Text style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: p.onPrimary }}>允许</Text></Pressable>
                    </>
                  ) : item.source === "schedule" ? (
                    <Pressable accessibilityRole="button" onPress={() => void reviewSchedule(item, onError)} style={[styles.miniBtn, { backgroundColor: p.accentContainer }]}><Text style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: p.accentText }}>已查看</Text></Pressable>
                  ) : item.agentKey ? (
                    <Pressable onPress={() => { onDismiss(); openAgentGuarded(router, { key: item.agentKey!, tab: "chat" }); }} style={[styles.miniBtn, { backgroundColor: p.primary }]}><Text style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: p.onPrimary }}>{actionLabel}</Text></Pressable>
                  ) : (
                    <Pressable onPress={() => { onDismiss(); if (item.source === "bot_decision" || item.source === "handoff") router.navigate("/(tabs)/agents"); }} style={[styles.miniBtn, { backgroundColor: p.accentContainer }]}><Text style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: p.accentText }}>{actionLabel}</Text></Pressable>
                  )}
                </View>
              </View>
            </View>
          );
        })}
      </View>
    </ExpSheet>
  );
});

export const ExperimentalWorkspaceSheet = memo(function ExperimentalWorkspaceSheet({
  palette: p, workspaceTab, onSelectTab, onOpenAgent, onDismiss,
}: { palette: Palette; workspaceTab: WorkspaceTab; onSelectTab: (tab: WorkspaceTab) => void; onOpenAgent: (agent: Agent, tab?: "chat" | "files") => void; onDismiss: () => void }) {
  const agentsByHost = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const allLiveAgents = useMemo(() => allAgents(agentsByHost).filter((a) => !a.isShell), [agentsByHost]);
  const onlineHosts = useMemo<Device[]>(() => Object.values(devices).filter((d) => d.kind === "host" && d.online), [devices]);
  const workingAgents = useMemo(() => allLiveAgents.filter((a) => devices[a.deviceId]?.online && effectiveAgentStatus(a) === "working"), [allLiveAgents, devices]);
  const blockedAgents = useMemo(() => allLiveAgents.filter((a) => devices[a.deviceId]?.online && effectiveAgentStatus(a) === "blocked"), [allLiveAgents, devices]);

  return (
    <ExpSheet palette={p} visible onDismiss={onDismiss} title="实时工作空间" sub={`${onlineHosts.length} 台电脑在线 · ${workingAgents.length} 个会话运行中`}>
      <View style={{ gap: space.md }}>
        <View style={{ flexDirection: "row", gap: 6 }}>
          {WS_TABS.map((t) => (
            <Pressable
              key={t.id} accessibilityRole="tab" accessibilityState={{ selected: workspaceTab === t.id }} onPress={() => onSelectTab(t.id)}
              style={({ pressed }) => ({ flex: 1, minWidth: 0, minHeight: 36, paddingHorizontal: 4, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: workspaceTab === t.id ? p.primary : pressed ? p.surface3 : p.surface2 })}
            >
              <Text numberOfLines={1} style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: workspaceTab === t.id ? p.onPrimary : p.muted }}>{t.label}</Text>
            </Pressable>
          ))}
        </View>
        {workspaceTab === "sessions" ? (
          [...blockedAgents, ...workingAgents].length > 0 ? [...blockedAgents, ...workingAgents].map((a) => (
            <Pressable key={a.key} onPress={() => onOpenAgent(a, "chat")} style={[styles.sheetCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{agentTitle(a)}</Text>
                <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>{[devices[a.deviceId]?.name, agentSpace(a)].filter(Boolean).join(" · ")}</Text>
              </View>
              <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
            </Pressable>
          )) : <Text style={{ color: p.muted, fontSize: 13, textAlign: "center", paddingVertical: space.md }}>当前没有正在执行的会话</Text>
        ) : workspaceTab === "files" ? allLiveAgents.slice(0, 6).map((a) => (
          <Pressable key={a.key} onPress={() => onOpenAgent(a, "files")} style={[styles.sheetCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{agentTitle(a)}</Text>
              <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>{a.cwd || "工作区文件"}</Text>
            </View>
            <MaterialCommunityIcons name="folder-outline" size={17} color={p.accentText} />
          </Pressable>
        )) : (
          <View style={{ gap: 8 }}>
            {onlineHosts.map((h) => (
              <Pressable key={h.id} onPress={() => { onDismiss(); router.navigate({ pathname: "/(tabs)/agents", params: { host: h.id } }); }} style={[styles.sheetCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{h.name}</Text>
                  <Text style={{ fontSize: 11.5, color: p.muted }}>{workspaceTab === "browser" ? "查看该主机内置浏览器与会话" : "打开该主机远程桌面"}</Text>
                </View>
                <MaterialCommunityIcons name={workspaceTab === "browser" ? "web" : "monitor"} size={18} color={p.accentText} />
              </Pressable>
            ))}
            <Pressable onPress={() => { onDismiss(); router.push("/assistant-config/models" as Href); }} style={{ paddingVertical: 8, alignItems: "center" }}>
              <Text style={{ fontSize: 12.5, fontFamily: fonts.bodySemi, color: p.accentText }}>管理助理模型与服务商</Text>
            </Pressable>
          </View>
        )}
      </View>
    </ExpSheet>
  );
});

const styles = StyleSheet.create({
  fallbackSheet: { position: "absolute", left: 0, right: 0, bottom: 0, top: 0, justifyContent: "flex-end", zIndex: 40 },
  fallbackSheetCard: { maxHeight: "76%", borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl, padding: space.lg },
  sheetCard: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: 12, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth },
  createBox: { padding: 14, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, gap: 10 },
  miniBtn: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill },
});
