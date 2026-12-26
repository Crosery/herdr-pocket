/**
 * Experimental Session Detail Header & Workspace Drawer (mounted by `agent/[key].tsx` when `mobileUiV3` is ON).
 * - 1-row compact header: Back + `新回复` quick-jump pill | Tappable Title + Host/Status (opens quick switcher) |
 *   1-tap `对话 / 终端` header toggle + `⋯` Workspace Drawer (`文件 / Git / 信息 / 远程桌面 / 结束`).
 */
import { memo, useCallback, useMemo, useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { router } from "expo-router";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { PocketDialog, PocketSheet } from "../pocket";
import { Row, RowDivider } from "../rows";
import { HarnessAvatar } from "../ui";
import { agentTitle, basename } from "../../lib/format";
import { parseNextReplySummary, selectNextReplySummary } from "../../lib/mobileRenderStability";
import { call } from "../../lib/relay";
import { allAgents, useLive } from "../../lib/store";
import { usePalette } from "../../theme/theme";
import { agentStatusLabel, effectiveAgentStatus, fonts, radius, space } from "../../theme/tokens";

export type SessionDetailTab = "chat" | "terminal" | "files" | "subs" | "info";

/** Picks the highest-priority sibling session needing attention (`blocked` > `done`, online only). */
export function pickNextReplyAgent(
  agentsByHost: Record<string, Agent[]>,
  devices: Record<string, Device>,
  currentKey: string,
): Agent | null {
  let bestBlocked: Agent | null = null;
  let bestDone: Agent | null = null;
  for (const agent of allAgents(agentsByHost)) {
    if (agent.isShell || agent.key === currentKey) continue;
    if (!devices[agent.deviceId]?.online) continue;
    const eff = effectiveAgentStatus(agent);
    const ts = agent.statusSince ?? agent.updatedAt ?? 0;
    if (eff === "blocked") {
      if (!bestBlocked || ts > (bestBlocked.statusSince ?? bestBlocked.updatedAt ?? 0)) {
        bestBlocked = agent;
      }
    } else if (eff === "done") {
      if (!bestDone || ts > (bestDone.statusSince ?? bestDone.updatedAt ?? 0)) {
        bestDone = agent;
      }
    }
  }
  return bestBlocked ?? bestDone;
}

/** Sheet-isolated Quick Session Switcher: subscribes to full `agents`/`devices` & sorts ONLY while open. */
function ExperimentalSessionSwitcherSheet({
  currentAgentKey,
  onDismiss,
}: {
  currentAgentKey: string;
  onDismiss: () => void;
}) {
  const p = usePalette();
  const agentsByHost = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const switcherList = useMemo(() => {
    const list = allAgents(agentsByHost).filter((a) => !a.isShell || a.key === currentAgentKey);
    return list.sort(
      (a, b) => Number(b.key === currentAgentKey) - Number(a.key === currentAgentKey) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
    );
  }, [agentsByHost, currentAgentKey]);

  return (
    <PocketSheet
      visible
      onDismiss={onDismiss}
      title={`快速切换会话 (${switcherList.length})`}
      sub="点击切到其他会话"
      scroll={false}
    >
      <ScrollView style={{ maxHeight: 420 }} contentContainerStyle={{ padding: space.md, gap: space.xs }}>
        {switcherList.map((a) => {
          const active = a.key === currentAgentKey;
          const eff = effectiveAgentStatus(a);
          const dotColor = eff === "blocked" ? p.almaDotBlocked : eff === "working" ? p.almaDotWorking : p.faint;
          const dName = devices[a.deviceId]?.name ?? a.deviceId;
          return (
            <Pressable
              key={a.key}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => {
                onDismiss();
                if (!active) router.replace({ pathname: "/agent/[key]", params: { key: encodeURIComponent(a.key) } });
              }}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
                paddingHorizontal: 12,
                paddingVertical: 10,
                borderRadius: radius.md,
                backgroundColor: active ? p.accentContainer : pressed ? p.surface3 : p.surface,
                borderWidth: 1,
                borderColor: active ? p.primary : p.divider,
              })}
            >
              <HarnessAvatar harness={a.harness} isShell={a.isShell} size={26} />
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text numberOfLines={1} style={{ fontFamily: active ? fonts.bodyBold : fonts.bodySemi, fontSize: 14, color: active ? p.accentText : p.ink }}>
                  {agentTitle(a)}
                </Text>
                <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>
                  {[dName, a.where || basename(a.cwd)].filter(Boolean).join(" · ")}
                </Text>
              </View>
              <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: dotColor }} />
            </Pressable>
          );
        })}
      </ScrollView>
    </PocketSheet>
  );
}

export const ExperimentalSessionChrome = memo(function ExperimentalSessionChrome({
  agent,
  tab,
  chatAllowed,
  padLeft,
  padRight,
  topInset,
  hostName,
  runtimeTotal,
  portalCount,
  switcherCount,
  switcherA11y,
  switcherIcon,
  menuIcon,
  onSelectTab,
  onOpenPortals,
  onBack,
  onTriggerComposerCommand,
}: {
  agent: Agent;
  tab: SessionDetailTab;
  chatAllowed: boolean;
  padLeft: number;
  padRight: number;
  topInset: number;
  hostName: string;
  runtimeTotal: number;
  portalCount: number;
  switcherCount: number;
  switcherA11y: string;
  switcherIcon?: ReactNode;
  menuIcon?: ReactNode;
  onSelectTab: (next: SessionDetailTab) => void;
  onOpenPortals: () => void;
  onBack?: () => void;
  onTriggerComposerCommand: (kind: "model" | "thinking" | "usage") => void;
}) {
  const p = usePalette();
  const online = useLive(useCallback((s) => s.devices[agent.deviceId]?.online ?? false, [agent.deviceId]));
  const nextReplyEncoded = useLive(
    useCallback((s) => selectNextReplySummary(s.agents, s.devices, agent.key, agentTitle), [agent.key]),
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [confirmEndOpen, setConfirmEndOpen] = useState(false);
  const [ending, setEnding] = useState(false);
  const [endError, setEndError] = useState<string | null>(null);

  const nextReply = useMemo(() => parseNextReplySummary(nextReplyEncoded), [nextReplyEncoded]);
  const workspaceLabel = agent.where || basename(agent.cwd) || "";
  const subtitle = [hostName, online ? agentStatusLabel(agent) : "离线", workspaceLabel].filter(Boolean).join(" · ");
  const isTerminal = tab === "terminal";
  const closeSwitcher = useCallback(() => setSwitcherOpen(false), []);

  const navigateBack = () => {
    if (onBack) {
      onBack();
      return;
    }
    if (router.canGoBack()) router.back();
    else router.replace("/agents");
  };

  const handleEndSession = async () => {
    if (ending) return;
    setEnding(true);
    setEndError(null);
    try {
      await call(agent.deviceId, "terminal.kill", { agent: agent.key });
      setConfirmEndOpen(false);
      navigateBack();
    } catch (err) {
      setEndError((err as Error).message || "结束会话失败");
    } finally {
      setEnding(false);
    }
  };

  return (
    <>
      <View
        testID="experimental-session-header"
        style={{
          flexShrink: 0,
          paddingTop: topInset + 6,
          paddingBottom: 8,
          paddingLeft: padLeft,
          paddingRight: padRight,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: p.divider,
          backgroundColor: p.pageTop,
        }}
      >
        {/* Left: Back + 新回复 quick-jump pill */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="返回"
          onPress={navigateBack}
          style={({ pressed }) => ({
            width: 36,
            height: 36,
            borderRadius: 18,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? p.surface3 : p.surface,
            borderWidth: 1,
            borderColor: p.divider,
          })}
        >
          <MaterialCommunityIcons name="chevron-left" size={21} color={p.ink} />
        </Pressable>

        {nextReply ? (
          <Pressable
            testID="experimental-next-reply-pill"
            accessibilityRole="button"
            accessibilityLabel={`跳转到新回复：${nextReply.title}`}
            onPress={() =>
              router.replace({ pathname: "/agent/[key]", params: { key: encodeURIComponent(nextReply.key) } })
            }
            style={({ pressed }) => ({
              height: 32,
              paddingHorizontal: 9,
              borderRadius: radius.pill,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              backgroundColor: pressed ? p.accentPressed : p.accentContainer,
              borderWidth: 1,
              borderColor: p.accentBorder,
              flexShrink: 0,
            })}
          >
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.primary }} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: p.accentText }}>新回复</Text>
          </Pressable>
        ) : null}

        {/* Center: Tappable Title + Host/Status subtitle -> opens session switcher */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={switcherA11y}
          onPress={() => setSwitcherOpen(true)}
          style={{ flex: 1, minWidth: 0, alignItems: "center", justifyContent: "center", paddingHorizontal: 2 }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5, maxWidth: "100%" }}>
            <HarnessAvatar harness={agent.harness} isShell={agent.isShell} size={17} />
            <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>
              {agentTitle(agent)}
            </Text>
            {switcherCount > 1 ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
                {switcherIcon ?? <MaterialCommunityIcons name="layers-outline" size={13} color={p.faint} />}
                <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>{switcherCount}</Text>
              </View>
            ) : null}
          </View>
          {subtitle ? (
            <Text numberOfLines={1} style={{ fontSize: 11, color: p.muted, marginTop: 1 }}>
              {subtitle}
            </Text>
          ) : null}
        </Pressable>

        {/* Right: 1-tap 对话 / 终端 header toggle + ⋯ Workspace Drawer */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {chatAllowed ? (
            <Pressable
              testID="experimental-mode-toggle"
              accessibilityRole="button"
              accessibilityLabel={isTerminal ? "切回对话视图" : "切到终端视图"}
              onPress={() => onSelectTab(isTerminal ? "chat" : "terminal")}
              style={({ pressed }) => ({
                height: 34,
                paddingHorizontal: 10,
                borderRadius: radius.pill,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                backgroundColor: isTerminal ? p.accentContainer : pressed ? p.surface3 : p.surface,
                borderWidth: 1,
                borderColor: isTerminal ? p.primary : p.divider,
              })}
            >
              <MaterialCommunityIcons
                name={isTerminal ? "message-text-outline" : "console"}
                size={15}
                color={isTerminal ? p.accentText : p.ink}
              />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: isTerminal ? p.accentText : p.ink }}>
                {isTerminal ? "对话" : "终端"}
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            testID="experimental-workspace-drawer-btn"
            accessibilityRole="button"
            accessibilityLabel="工作区抽屉（文件、Git、信息、远程桌面、结束）"
            onPress={() => setDrawerOpen(true)}
            style={({ pressed }) => ({
              width: 36,
              height: 36,
              borderRadius: 18,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? p.surface3 : p.surface,
              borderWidth: 1,
              borderColor: p.divider,
            })}
          >
            {menuIcon ?? <MaterialCommunityIcons name="dots-horizontal" size={19} color={p.ink} />}
          </Pressable>
        </View>
      </View>

      {/* Workspace Drawer PocketSheet */}
      <PocketSheet
        visible={drawerOpen}
        onDismiss={() => setDrawerOpen(false)}
        title="工作区与会话"
        sub={subtitle || undefined}
      >
        <View style={{ gap: 2 }}>
          <Row
            icon="folder-outline"
            title="文件与代码"
            sub={tab === "files" ? "当前正在浏览工作区文件" : "浏览项目目录与查看源码"}
            onPress={() => {
              setDrawerOpen(false);
              onSelectTab("files");
            }}
          />
          <RowDivider />
          <Row
            icon="source-branch"
            title="Git 与变更"
            sub="在工作区视图中查看分支与文件改动"
            onPress={() => {
              setDrawerOpen(false);
              onSelectTab("files");
            }}
          />
          <RowDivider />
          <Row
            icon="information-outline"
            title="会话信息"
            sub={runtimeTotal > 0 ? `参数、目录、费用与 ${runtimeTotal} 项实例` : "参数、目录、模型与费用"}
            onPress={() => {
              setDrawerOpen(false);
              onSelectTab("info");
            }}
          />
          {runtimeTotal > 0 ? (
            <>
              <RowDivider />
              <Row
                icon="lan"
                title={`运行实例 (${runtimeTotal})`}
                sub="查看任务、进程、监听端口与子代理"
                onPress={() => {
                  setDrawerOpen(false);
                  onSelectTab("subs");
                }}
              />
            </>
          ) : null}
          <RowDivider />
          <Row
            icon="monitor-share"
            title={portalCount > 0 ? `远程桌面与回传 (${portalCount})` : "远程桌面与回传"}
            sub="预览或操控电脑端屏幕与回传窗口"
            onPress={() => {
              setDrawerOpen(false);
              onOpenPortals();
            }}
          />
          {!agent.isShell ? (
            <>
              <RowDivider />
              <Row
                icon="tune-variant"
                title="切换模型"
                sub={agent.model || "选择当前会话使用的模型"}
                onPress={() => {
                  setDrawerOpen(false);
                  onTriggerComposerCommand("model");
                }}
              />
              <RowDivider />
              <Row
                icon="brain"
                title="思考等级与用量"
                sub="调整推理深度或查看上下文占用"
                onPress={() => {
                  setDrawerOpen(false);
                  onTriggerComposerCommand("usage");
                }}
              />
            </>
          ) : null}
          <RowDivider />
          <Row
            icon="power"
            tone="error"
            title="结束会话"
            sub={online ? "关闭此终端进程并返回会话列表" : "电脑当前离线"}
            dim={!online}
            onPress={
              online
                ? () => {
                    setDrawerOpen(false);
                    setEndError(null);
                    setConfirmEndOpen(true);
                  }
                : undefined
            }
          />
        </View>
      </PocketSheet>

      {/* Quick Session Switcher PocketSheet — mounted ONLY while open */}
      {switcherOpen ? (
        <ExperimentalSessionSwitcherSheet currentAgentKey={agent.key} onDismiss={closeSwitcher} />
      ) : null}

      <PocketDialog
        visible={confirmEndOpen}
        onDismiss={() => {
          if (!ending) setConfirmEndOpen(false);
        }}
        title={`结束「${agentTitle(agent)}」？`}
        body="将停止当前运行中的终端进程，代码与磁盘文件不会被删除。"
        actions={[
          { label: "取消", tone: "ghost", disabled: ending, onPress: () => setConfirmEndOpen(false) },
          { label: "结束会话", tone: "danger", loading: ending, onPress: () => void handleEndSession() },
        ]}
      >
        {endError ? <Text style={{ color: p.error, fontSize: 13 }}>{endError}</Text> : null}
      </PocketDialog>
    </>
  );
});
