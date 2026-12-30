/**
 * Experimental Session Detail Header & Workspace Drawer (mounted by `agent/[key].tsx` when `mobileUiV3` is ON).
 * - 1-row compact header: Back + `新回复` quick-jump pill | Tappable Title + Host/Status (opens quick switcher) |
 *   1-tap `对话 / 终端` header toggle + `⋯` Workspace Drawer (`文件 / Git / 信息 / 远程桌面 / 结束`).
 */
import { memo, useMemo, useState, type ReactNode } from "react";
import * as ReactNative from "react-native";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { mobileRouter as router } from "../../lib/routerReadiness";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { PocketDialog, PocketSheet } from "../pocket";
import { MobileStatusCornerBadge, PocketStatusMark } from "../MobileSessionRow";
import { Row, RowDivider } from "../rows";
import { HarnessAvatar } from "../ui";
import { agentTitle, basename } from "../../lib/format";
import { parseNextReplyAgentSig, selectNextReplyAgentSig } from "../../lib/experimentalRenderSelectors";
import { sameSessionChromeAgentFields } from "../../lib/mobileTapPerf";
import { resolveMobileAgentStatusKey } from "../../lib/mobileUiHelpers";
import { call } from "../../lib/relay";
import { allAgents, useLive, useSettings } from "../../lib/store";
import { usePalette } from "../../theme/theme";
import { agentStatusLabel, effectiveAgentStatus, fonts, radius, space } from "../../theme/tokens";

export type SessionDetailTab = "chat" | "terminal" | "files" | "subs" | "info";

/** Solid touch target size (dp) used for compact header icon buttons so zero hitSlop overlap is needed. */
const HEADER_TOUCH_BOX_DP = 44;
/** Minimum readable title lane (dp) preserved before yielding secondary header labels. */
const HEADER_MIN_READABLE_TITLE_DP = 132;

export interface ExperimentalHeaderChromeBudget {
  showModeLabel: boolean;
  showNextReplyLabel: boolean;
  estimatedTitleWidthDp: number;
}

/**
 * Computes progressive header label yielding from actual viewport width, real edge insets, and font scale.
 * Matches the solid 44×44dp transparent hit-box layout (zero horizontal hitSlop / zero inter-button gaps):
 * 1. Yield `终端 / 对话` text label first (keeps crisp hairline icon + full a11y label).
 * 2. Yield `新回复` text label second (keeps recognizable message icon + status accent dot + full a11y label).
 * 3. NEVER drop the 20dp `HarnessAvatar` or any 1-tap primary action (Back / Switcher / Files / More).
 */
export function resolveExperimentalHeaderChromeBudget({
  viewportWidth,
  effectiveFontScale,
  hasNextReply,
  chatAllowed,
  padLeft,
  padRight,
  hasSwitcherChevron,
}: {
  viewportWidth: number;
  effectiveFontScale: number;
  hasNextReply: boolean;
  chatAllowed: boolean;
  padLeft: number;
  padRight: number;
  hasSwitcherChevron: boolean;
}): ExperimentalHeaderChromeBudget {
  const safeWidth = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 375;
  const safeScale = Number.isFinite(effectiveFontScale) && effectiveFontScale > 0 ? effectiveFontScale : 1;
  const edgeLeft = Math.max(4, padLeft - space.lg + 4);
  const edgeRight = Math.max(4, padRight - space.lg + 4);
  // Fixed outer slots (zero outer/inner gaps, zero hitSlop):
  // Back (44) + Files (44) + More (44) + title hPad (2) + leading HarnessAvatar (20 + 7 gap) + switcher (14 + 4).
  const fixedChrome =
    edgeLeft + edgeRight + HEADER_TOUCH_BOX_DP * 3 + 2 + 27 + (hasSwitcherChevron ? 18 : 0);
  const modeIconW = chatAllowed ? HEADER_TOUCH_BOX_DP : 0;
  // Labeled `终端/对话` outer slot: outer hPad 8 + inner hPad 18 + icon 17 + gap 4 + 2 CJK chars (~24 * scale).
  const modeFullW = chatAllowed ? Math.max(HEADER_TOUCH_BOX_DP, Math.ceil(47 + 24 * safeScale)) : 0;
  const nextCompactW = hasNextReply ? HEADER_TOUCH_BOX_DP : 0;
  // Labeled `新回复` outer slot: outer hPad 8 + inner hPad 16 + dot 6 + gap 4 + 3 CJK chars (~34.5 * scale).
  const nextFullW = hasNextReply ? Math.max(HEADER_TOUCH_BOX_DP, Math.ceil(34 + 34.5 * safeScale)) : 0;

  let showModeLabel = chatAllowed;
  let showNextReplyLabel = hasNextReply;

  const calcTitleW = (modeLbl: boolean, nextLbl: boolean) =>
    Math.max(0, Math.round(safeWidth - fixedChrome - (modeLbl ? modeFullW : modeIconW) - (nextLbl ? nextFullW : nextCompactW)));

  let titleW = calcTitleW(showModeLabel, showNextReplyLabel);
  if (titleW < HEADER_MIN_READABLE_TITLE_DP && showModeLabel) {
    showModeLabel = false;
    titleW = calcTitleW(showModeLabel, showNextReplyLabel);
  }
  if (titleW < HEADER_MIN_READABLE_TITLE_DP && showNextReplyLabel) {
    showNextReplyLabel = false;
    titleW = calcTitleW(showModeLabel, showNextReplyLabel);
  }
  return { showModeLabel, showNextReplyLabel, estimatedTitleWidthDp: titleW };
}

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

const ExperimentalSessionSwitcherSheet = memo(function ExperimentalSessionSwitcherSheet({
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
      <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: 420 }} contentContainerStyle={{ padding: space.md, gap: space.xs }}>
        {switcherList.map((a) => {
          const active = a.key === currentAgentKey;
          const statusKey = resolveMobileAgentStatusKey(a, devices[a.deviceId]?.online ?? false);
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
                paddingHorizontal: 14,
                paddingVertical: 11,
                minHeight: 56,
                borderRadius: radius.md,
                backgroundColor: active ? p.accentContainer : pressed ? p.surface3 : p.surface,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: active ? p.primary : p.divider,
              })}
            >
              <View style={{ width: 32, height: 32, flexShrink: 0, position: "relative", alignItems: "center", justifyContent: "center" }}>
                <HarnessAvatar harness={a.harness} isShell={a.isShell} dim={!devices[a.deviceId]?.online} size={32} />
                <MobileStatusCornerBadge status={statusKey} palette={p} />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text numberOfLines={1} style={{ fontFamily: active ? fonts.bodyBold : fonts.bodySemi, fontSize: 14.5, color: active ? p.accentText : p.ink }}>
                  {agentTitle(a)}
                </Text>
                <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontSize: 12, color: p.muted }}>
                  {[dName, a.where || basename(a.cwd)].filter(Boolean).join(" · ")}
                </Text>
              </View>
              <PocketStatusMark status={statusKey} palette={p} size={18} />
              {active ? <MaterialCommunityIcons name="check" size={17} color={p.accentText} /> : null}
            </Pressable>
          );
        })}
      </ScrollView>
    </PocketSheet>
  );
});

export function ExperimentalSessionChrome({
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
  const textScale = useSettings((s) => s.textScale);
  const scale = Number.isFinite(textScale) && textScale > 0 ? Math.min(1.4, Math.max(0.85, textScale)) : 1;
  const pixelRatioApi = (ReactNative as { PixelRatio?: { getFontScale?: () => number } }).PixelRatio;
  const osFontScale = typeof pixelRatioApi?.getFontScale === "function" ? pixelRatioApi.getFontScale() : 1;
  const dimsHook = (ReactNative as { useWindowDimensions?: () => { width: number } }).useWindowDimensions;
  const viewportWidth = typeof dimsHook === "function" ? dimsHook().width : 375;
  const effectiveFontScale = Math.max(scale, Number.isFinite(osFontScale) && osFontScale > 0 ? osFontScale : 1);
  const online = useLive((s) => Boolean(s.devices[agent.deviceId]?.online));
  const nextReplySig = useLive((s) => selectNextReplyAgentSig(s.agents, s.devices, agent.key));
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [confirmEndOpen, setConfirmEndOpen] = useState(false);
  const [ending, setEnding] = useState(false);
  const [endError, setEndError] = useState<string | null>(null);

  const nextReply = useMemo(() => parseNextReplyAgentSig(nextReplySig), [nextReplySig]);
  const headerBudget = resolveExperimentalHeaderChromeBudget({
    viewportWidth,
    effectiveFontScale,
    hasNextReply: Boolean(nextReply),
    chatAllowed,
    padLeft,
    padRight,
    hasSwitcherChevron: switcherCount > 1,
  });
  const workspaceLabel = agent.where || basename(agent.cwd) || "";
  const subtitle = [hostName, online ? agentStatusLabel(agent) : "离线", workspaceLabel].filter(Boolean).join(" · ");
  const isTerminal = tab === "terminal";
  const isFiles = tab === "files";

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

  const edgeLeft = Math.max(4, padLeft - space.lg + 4);
  const edgeRight = Math.max(4, padRight - space.lg + 4);

  return (
    <>
      <View
        testID="experimental-session-header"
        style={{
          flexShrink: 0,
          paddingTop: topInset + 4,
          paddingBottom: 6,
          paddingLeft: edgeLeft,
          paddingRight: edgeRight,
          minHeight: topInset + 52,
          flexDirection: "row",
          alignItems: "center",
          gap: 0,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: p.divider,
          backgroundColor: p.pageTop,
        }}
      >
        {/* Left: Solid 44×44 transparent hit-box Back (zero hitSlop overlap) + progressive 新回复 button */}
        <Pressable
          testID="experimental-session-back-btn"
          accessibilityRole="button"
          accessibilityLabel="返回"
          onPress={navigateBack}
          style={{
            width: HEADER_TOUCH_BOX_DP,
            height: HEADER_TOUCH_BOX_DP,
            flexShrink: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {({ pressed }) => (
            <View
              style={{
                width: 34,
                height: 34,
                borderRadius: 17,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? p.surface2 : "transparent",
              }}
            >
              <MaterialCommunityIcons name="chevron-left" size={24} color={p.ink} />
            </View>
          )}
        </Pressable>

        {nextReply ? (
          <Pressable
            testID="experimental-next-reply-pill"
            accessibilityRole="button"
            accessibilityLabel={`跳转到新回复：${nextReply.title}`}
            onPress={() =>
              router.replace({ pathname: "/agent/[key]", params: { key: encodeURIComponent(nextReply.key) } })
            }
            style={{
              height: HEADER_TOUCH_BOX_DP,
              ...(headerBudget.showNextReplyLabel
                ? { minWidth: HEADER_TOUCH_BOX_DP, paddingHorizontal: 4 }
                : { width: HEADER_TOUCH_BOX_DP }),
              flexShrink: 0,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {({ pressed }) => (
              <View
                style={{
                  height: headerBudget.showNextReplyLabel ? 30 : 34,
                  ...(headerBudget.showNextReplyLabel
                    ? { paddingHorizontal: 8 }
                    : { width: 34, justifyContent: "center" as const }),
                  borderRadius: radius.pill,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  backgroundColor: pressed ? p.accentPressed : p.accentContainer,
                }}
              >
                {headerBudget.showNextReplyLabel ? (
                  <>
                    <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.primary }} />
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: p.accentText }}>新回复</Text>
                  </>
                ) : (
                  <View style={{ position: "relative", alignItems: "center", justifyContent: "center" }}>
                    <MaterialCommunityIcons name="message-reply-text-outline" size={17} color={p.accentText} />
                    <View
                      testID="experimental-next-reply-dot"
                      style={{
                        position: "absolute",
                        top: -2,
                        right: -3,
                        width: 7,
                        height: 7,
                        borderRadius: 3.5,
                        backgroundColor: p.primary,
                        borderWidth: 1.5,
                        borderColor: p.accentContainer,
                      }}
                    />
                  </View>
                )}
              </View>
            )}
          </Pressable>
        ) : null}

        {/* Center: Tappable tool avatar + Title + Host/Status -> opens in-place session switcher */}
        <Pressable
          testID="experimental-session-title-btn"
          accessibilityRole="button"
          accessibilityLabel={switcherA11y}
          onPress={() => setSwitcherOpen(true)}
          style={({ pressed }) => ({
            flex: 1,
            minWidth: 0,
            minHeight: HEADER_TOUCH_BOX_DP,
            flexDirection: "row",
            alignItems: "center",
            gap: 7,
            paddingHorizontal: 1,
            paddingVertical: 2,
            borderRadius: radius.sm,
            backgroundColor: pressed ? p.surface2 : "transparent",
          })}
        >
          <View style={{ flexShrink: 0 }} pointerEvents="none">
            <HarnessAvatar harness={agent.harness} isShell={agent.isShell} dim={!online} size={20} />
          </View>
          <View style={{ flex: 1, minWidth: 0, alignItems: "flex-start", justifyContent: "center" }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, maxWidth: "100%" }}>
              <Text
                numberOfLines={1}
                style={{
                  flexShrink: 1,
                  minWidth: 0,
                  fontFamily: fonts.bodyBold,
                  fontSize: Math.round(15.5 * scale * 10) / 10,
                  color: p.ink,
                }}
              >
                {agentTitle(agent)}
              </Text>
              {switcherCount > 1 ? (
                switcherIcon ?? <MaterialCommunityIcons name="chevron-down" size={14} color={p.faint} />
              ) : null}
            </View>
            {subtitle ? (
              <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted, marginTop: 1 }}>
                {subtitle}
              </Text>
            ) : null}
          </View>
        </Pressable>

        {/* Right: Solid 44×44 transparent hit-boxes (zero hitSlop overlap) for 对话/终端 + 文件 + ⋯ */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 0, flexShrink: 0 }}>
          {chatAllowed ? (
            <Pressable
              testID="experimental-mode-toggle"
              accessibilityRole="button"
              accessibilityLabel={isTerminal ? "切回对话视图" : "切到终端视图"}
              onPress={() => onSelectTab(isTerminal ? "chat" : "terminal")}
              style={{
                height: HEADER_TOUCH_BOX_DP,
                ...(headerBudget.showModeLabel
                  ? { minWidth: HEADER_TOUCH_BOX_DP, paddingHorizontal: 4 }
                  : { width: HEADER_TOUCH_BOX_DP }),
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {({ pressed }) => (
                <View
                  style={{
                    height: 34,
                    ...(headerBudget.showModeLabel
                      ? { paddingHorizontal: 9 }
                      : { width: 34, justifyContent: "center" as const }),
                    borderRadius: radius.pill,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    backgroundColor: isTerminal ? p.accentContainer : pressed ? p.surface2 : "transparent",
                  }}
                >
                  <MaterialCommunityIcons
                    name={isTerminal ? "message-text-outline" : "console"}
                    size={headerBudget.showModeLabel ? 17 : 19}
                    color={isTerminal ? p.accentText : p.ink}
                  />
                  {headerBudget.showModeLabel ? (
                    <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: isTerminal ? p.accentText : p.ink }}>
                      {isTerminal ? "对话" : "终端"}
                    </Text>
                  ) : null}
                </View>
              )}
            </Pressable>
          ) : null}

          <Pressable
            testID="experimental-files-toggle"
            accessibilityRole="button"
            accessibilityLabel={isFiles ? "返回对话" : "打开工作区文件"}
            onPress={() => onSelectTab(isFiles ? (chatAllowed ? "chat" : "terminal") : "files")}
            style={{
              width: HEADER_TOUCH_BOX_DP,
              height: HEADER_TOUCH_BOX_DP,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {({ pressed }) => (
              <View
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 17,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: isFiles ? p.accentContainer : pressed ? p.surface2 : "transparent",
                }}
              >
                <MaterialCommunityIcons
                  name={isFiles ? "folder-open-outline" : "folder-outline"}
                  size={19}
                  color={isFiles ? p.accentText : p.ink}
                />
              </View>
            )}
          </Pressable>

          <Pressable
            testID="experimental-workspace-drawer-btn"
            accessibilityRole="button"
            accessibilityLabel="工作区抽屉（文件、Git、信息、远程桌面、结束）"
            onPress={() => setDrawerOpen(true)}
            style={{
              width: HEADER_TOUCH_BOX_DP,
              height: HEADER_TOUCH_BOX_DP,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {({ pressed }) => (
              <View
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 17,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed ? p.surface2 : "transparent",
                }}
              >
                {menuIcon ?? <MaterialCommunityIcons name="dots-horizontal" size={20} color={p.ink} />}
              </View>
            )}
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
            right={tab === "files" ? <MaterialCommunityIcons name="check" size={17} color={p.accentText} /> : undefined}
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
            right={tab === "info" ? <MaterialCommunityIcons name="check" size={17} color={p.accentText} /> : undefined}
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
                right={tab === "subs" ? <MaterialCommunityIcons name="check" size={17} color={p.accentText} /> : undefined}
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

      {/* Quick Session Switcher PocketSheet — mounted only while open so closed state skips allAgents subscription */}
      {switcherOpen ? (
        <ExperimentalSessionSwitcherSheet
          currentAgentKey={agent.key}
          onDismiss={() => setSwitcherOpen(false)}
        />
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
}

/** Memoized wrapper preventing volatile agent heartbeats from re-rendering the session header. */
export const MemoExperimentalSessionChrome = memo(
  ExperimentalSessionChrome,
  (prev, next) =>
    prev.tab === next.tab &&
    prev.chatAllowed === next.chatAllowed &&
    prev.padLeft === next.padLeft &&
    prev.padRight === next.padRight &&
    prev.topInset === next.topInset &&
    prev.hostName === next.hostName &&
    prev.runtimeTotal === next.runtimeTotal &&
    prev.portalCount === next.portalCount &&
    prev.switcherCount === next.switcherCount &&
    prev.switcherA11y === next.switcherA11y &&
    prev.onSelectTab === next.onSelectTab &&
    prev.onOpenPortals === next.onOpenPortals &&
    prev.onBack === next.onBack &&
    prev.onTriggerComposerCommand === next.onTriggerComposerCommand &&
    sameSessionChromeAgentFields(prev.agent, next.agent),
);
