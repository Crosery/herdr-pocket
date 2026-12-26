import { noticeIdentity } from "@herdr-pocket/protocol";
import { noticeDestination } from "../../lib/noticeDestination";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { Pressable, ScrollView, TextInput as RNTextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { router, Stack, useLocalSearchParams, useNavigation, type ErrorBoundaryProps } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useQuery } from "@tanstack/react-query";
import { resolveSubagentRouteTarget, type Agent, type PortalItem } from "@herdr-pocket/protocol";
import { ChatView } from "../../components/chat";
import { Composer, InfoView, TerminalView, type ComposerExternalCommand } from "../../components/detail";
import { MobileFileBrowser, MobileFileViewerModal } from "../../components/MobileFileViewer";
import { MobilePortalBanner, MobilePortalModal, useAgentPortals } from "../../components/MobilePortalModal";
import { PocketKeyboardAvoidingView } from "../../components/PocketKeyboardAvoidingView";
import { Breadcrumb, SubagentList } from "../../components/subagents";
import { EmptyState, HarnessAvatar, PageBackground, PocketToast, SendPill, StatusPill } from "../../components/ui";
import { PocketActionSheet, PocketButton, PocketSegmented, PocketSheet, PocketSpinner, type SheetAction } from "../../components/pocket";
import { allAgents, useLive, useSettings } from "../../lib/store";
import { call, pingNow } from "../../lib/relay";
import { safeDecodeAgentKey } from "../../lib/chatSessionState";
import { Mascot } from "../../components/Mascot";
import { CuteIcon } from "../../components/icons";
import type { ParsedFileTarget } from "../../lib/fileLinks";
import { agentSpace, agentTitle, basename, canUseMobileChatUi, money, relTime } from "../../lib/format";
import {
  recordMobileAgentViewMode,
  recordMobileFocusPosition,
  resolveMobileAgentSurfaceMode,
  useSyncedUiState,
} from "../../lib/uiStateSync";
import { horizontalPad } from "../../lib/layoutMetrics";
import { parseTrail, SUB_STATUS, type Crumb } from "../../lib/subnav";
import { bumpKeyboardShowSeq, useKeyboardState } from "../../lib/useKeyboardState";
import { goBackFromAgentDetail, releaseAgentOpenGuard } from "../../lib/mobileNavGuard";
import { usePalette } from "../../theme/theme";
import { agentStatusLabel, effectiveAgentStatus, fonts, radius, space, statusColors } from "../../theme/tokens";

type Tab = "chat" | "terminal" | "files" | "subs" | "info";

/** Finished turns already reported as looked at (agent key + turn), so each is sent once. */
const seenSent = new Set<string>();

function countSwitcherAgents(agentsByHost: Record<string, Agent[]>, currentKey: string): number {
  let n = 0;
  for (const hostId in agentsByHost) {
    const list = agentsByHost[hostId];
    if (!list) continue;
    for (let i = 0; i < list.length; i++) {
      const a = list[i]!;
      if (!a.isShell || a.key === currentKey) n += 1;
    }
  }
  return n;
}

function DeviceLine({ agent }: { agent: Agent }) {
  const p = usePalette();
  const device = useLive((s) => s.devices[agent.deviceId]);
  const online = device?.online ?? false;
  return (
    <View accessibilityLabel={`所在电脑 ${device?.name ?? agent.deviceId}，${online ? "在线" : "离线"}`} style={{ flexDirection: "row", alignItems: "center", gap: 5, minWidth: 0 }}>
      <CuteIcon name="laptop" size={14} color={p.muted} strokeWidth={2.2} />
      <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: p.ink, fontFamily: fonts.bodySemi, fontSize: 13 }}>
        {device?.name ?? agent.deviceId}
      </Text>
      {!online ? (
        <Text style={{ flexShrink: 0, color: p.faint, fontFamily: fonts.bodySemi, fontSize: 11 }}>离线</Text>
      ) : null}
    </View>
  );
}

export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  return (
    <PageBackground>
      <Stack.Screen options={{ title: "会话详情" }} />
      <View style={{ flex: 1, justifyContent: "center" }}>
        <EmptyState
          mood="waiting"
          title="页面加载出错"
          body={error?.message?.trim() || "打开这个会话时遇到异常，可以重试或返回列表。"}
          action={
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <PocketButton variant="primary" onPress={() => void retry()}>
                重试
              </PocketButton>
              <PocketButton
                variant="soft"
                onPress={() => goBackFromAgentDetail(router, "/")}
              >
                返回
              </PocketButton>
            </View>
          }
        />
      </View>
    </PageBackground>
  );
}

export default function AgentDetail() {
  const p = usePalette();
  const params = useLocalSearchParams<{ key: string; tab?: Tab; sub?: string; trail?: string; fresh?: string; notice?: string; instance?: string }>();
  const key = safeDecodeAgentKey(params.key);
  const hydrated = useSettings(s => s.hydrated);
  const link = useLive(s => s.link);
  const paired = useSettings(s => !!s.server);
  const agent = useLive((s) => s.agents[key.split("/")[0] ?? ""]?.find((a) => a.key === key));
  const trail = useMemo(() => parseTrail(params.trail), [params.trail]);

  // Just created from the phone: it shows up in agents.list a moment later.
  const fresh = params.fresh ? Number(params.fresh) : 0;
  const [, tick] = useState(0);
  useEffect(() => {
    if (agent || !fresh) return;
    const t = setInterval(() => {
      pingNow();
      tick((n) => n + 1);
    }, 1000);
    return () => clearInterval(t);
  }, [agent, fresh]);

  const hasSnapshot = useLive(s => s.hasSnapshot);
  const destination = params.notice === "1" ? noticeDestination(
    hydrated, hydrated && !paired ? "unauthorized" : link,
    !!agent && !!params.instance && noticeIdentity(agent) === params.instance, hasSnapshot,
  ) : null;
  // Consume the link once. Answering the prompt must not invalidate the open screen.
  useEffect(() => {
    if (destination === "ready") router.setParams({ notice: undefined, instance: undefined });
  }, [destination]);
  if (destination === "waiting" || (!agent && fresh && Date.now() - fresh < 12_000)) {
    return (
      <PageBackground>
        <Stack.Screen options={{ title: "" }} />
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.md }}>
          <Mascot mood="hello" size={120} />
          <PocketSpinner size={28} />
          <Text style={{ fontFamily: fonts.cute, fontSize: 20, color: p.ink }}>{destination ? "正在连接任务…" : "正在启动…"}</Text>
          <Text style={{ color: p.muted }}>{destination ? "连接恢复后自动打开" : "电脑上的新终端打开后就会显示"}</Text>
        </View>
      </PageBackground>
    );
  }
  if (!agent || destination === "missing") {
    return (
      <PageBackground>
        <Stack.Screen options={{ title: "" }} />
        <EmptyState mood="waiting" title={destination ? "这条提醒已失效" : "找不到这个 agent"} body="任务可能已切换，或电脑已离线。" />
      </PageBackground>
    );
  }
  if (params.sub) return <SubDetail agent={agent} sub={String(params.sub)} trail={trail} />;
  return <MainDetail key={agent.key} agent={agent} initialTab={params.tab} />;
}

function MainDetail({ agent, initialTab }: { agent: Agent; initialTab?: Tab }) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const navigation = useNavigation();
  const mobileUiV3 = useSettings((s) => s.mobileUiV3);
  // Narrow primitive selectors so unrelated agent heartbeats NEVER re-render MainDetail/ChatView/Composer.
  const v3HostName = useLive((s) => s.devices[agent.deviceId]?.name ?? agent.deviceId);
  const switcherCount = useLive((s) => (mobileUiV3 ? countSwitcherAgents(s.agents, agent.key) : 0));
  const switcherAgents = useMemo(() => ({ length: switcherCount }), [switcherCount]);
  const chatAllowed = canUseMobileChatUi(agent as Agent & { exitedToShell?: boolean });
  const syncedAgentMode = useSyncedUiState(
    (s) => s.state.agentViewModes?.[agent.key] ?? s.state.defaultAgentViewMode,
  );
  const [tab, setTabState] = useState<Tab>(() =>
    resolveMobileAgentSurfaceMode(agent.key, chatAllowed, initialTab),
  );
  const setTab = useCallback(
    (next: Tab) => {
      const effective: Tab = !chatAllowed && next === "chat" ? "terminal" : next;
      setTabState(effective);
      if (effective === "chat" || effective === "terminal") {
        recordMobileAgentViewMode(agent.key, effective, { isShell: agent.isShell });
      }
    },
    [agent.isShell, agent.key, chatAllowed],
  );
  useEffect(() => {
    recordMobileFocusPosition({ workbenchMode: "work", selectedAgentKey: agent.key });
    return () => releaseAgentOpenGuard();
  }, [agent.key]);
  useEffect(() => {
    if (!syncedAgentMode) return;
    const desired: Tab = !chatAllowed && syncedAgentMode === "chat" ? "terminal" : syncedAgentMode;
    setTabState((prev) => (prev === "chat" || prev === "terminal" ? desired : prev));
  }, [chatAllowed, syncedAgentMode]);
  useEffect(() => {
    if (!chatAllowed && tab === "chat") setTabState("terminal");
  }, [chatAllowed, tab]);
  const [chatVisited, setChatVisited] = useState(tab === "chat");
  const [termVisited, setTermVisited] = useState(tab === "terminal");
  const [filesVisited, setFilesVisited] = useState(tab === "files");
  const [fileTarget, setFileTarget] = useState<ParsedFileTarget | null>(null);
  const [fileGallery, setFileGallery] = useState<ParsedFileTarget[]>([]);
  const handleOpenFile = useCallback(
    (nextTarget: ParsedFileTarget, meta?: { siblingImages?: ParsedFileTarget[] }) => {
      setFileTarget(nextTarget);
      setFileGallery(meta?.siblingImages ?? []);
    },
    [],
  );
  const [jumpDir, setJumpDir] = useState<{ path: string; seq: number } | null>(null);
  const [rewindRequest, setRewindRequest] = useState<{ eventId: string; seq: number } | null>(null);
  const [v3MenuOpen, setV3MenuOpen] = useState(false);
  const [v3SwitcherOpen, setV3SwitcherOpen] = useState(false);
  const [composerCommand, setComposerCommand] = useState<ComposerExternalCommand | null>(null);
  const triggerComposerCommand = useCallback((kind: ComposerExternalCommand["kind"]) => {
    setTab("chat");
    setComposerCommand((prev) => ({ kind, seq: (prev?.seq ?? 0) + 1 }));
  }, [setTab]);
  const openTerminalTab = useCallback(() => setTab("terminal"), [setTab]);
  const handleRewindToMessage = useCallback((eventId: string) => { setRewindRequest((prev) => ({ eventId, seq: (prev?.seq ?? 0) + 1 })); }, []);
  const { items: portalItems, refresh: refreshPortals } = useAgentPortals(agent.deviceId, agent.key);
  const [portalOpen, setPortalOpen] = useState(false);
  const [portalFocus, setPortalFocus] = useState<PortalItem | null>(null);
  useEffect(() => {
    if (tab === "chat") setChatVisited(true);
    else if (tab === "terminal") setTermVisited(true);
    else if (tab === "files") setFilesVisited(true);
  }, [tab]);
  const subs = agent.subagents ?? 0;
  const ports = agent.listeningPorts ?? [];
  const runtimeSnap = (agent as Agent & { runtime?: { processes?: unknown[]; todoList?: { items?: unknown[] } } }).runtime;
  const procCount = runtimeSnap?.processes?.length ?? 0;
  const todoCount = runtimeSnap?.todoList?.items?.length ?? 0;
  const runtimeTotal = ports.length + subs + procCount + todoCount;
  const showRuntimeTab = runtimeTotal > 0;

  // Opening a finished agent is looking at it: synchronize same-space "done" siblings too so the
  // user doesn't have to tap every finished instance one by one to clear completed badges.
  useEffect(() => {
    if (agent.status !== "done") return;
    const spaceName = agentSpace(agent);
    const sameHost = useLive.getState().agents[agent.deviceId] ?? [];
    const targets = [
      agent,
      ...(spaceName
        ? sameHost.filter((a) => a.key !== agent.key && !a.isShell && a.status === "done" && agentSpace(a) === spaceName)
        : []),
    ];
    for (const target of targets) {
      const mark = `${target.key}:${target.turn ?? ""}`;
      if (seenSent.has(mark)) continue;
      seenSent.add(mark);
      call(target.deviceId, "agent.seen", {
        agent: target.key,
        ...(typeof target.turn === "number" ? { turn: target.turn } : {}),
      }).catch(() => {
        /* failed (offline/timeout) or unsupported: reset dedupe so re-viewing retries cleanly */
        seenSent.delete(mark);
      });
    }
  }, [agent.key, agent.deviceId, agent.status, agent.turn, agent.where]);

  const meta = [agent.where, money(agent.costUsd)].filter(Boolean).join(" · ");
  const v3WorkspaceLabel = agent.where || basename(agent.cwd) || "";
  const v3Subtitle = [v3HostName, v3WorkspaceLabel].filter(Boolean).join(" · ");
  // Four or five tabs stay compact without icons so every label fits cleanly on a phone.
  const buttons: { value: Tab; label: string }[] = [
    ...(chatAllowed ? [{ value: "chat" as const, label: "对话" }] : []),
    { value: "terminal", label: "终端" },
    { value: "files", label: "文件" },
    ...(showRuntimeTab ? [{ value: "subs" as const, label: `实例(${runtimeTotal})` }] : []),
    { value: "info", label: "信息" },
  ];

  const v3MenuActions: SheetAction[] = useMemo(() => {
    const list: SheetAction[] = [
      ...(chatAllowed
        ? [{ key: "tab-chat", label: "对话", sub: tab === "chat" ? "当前视图" : "返回消息对话流", icon: "message-text-outline" as const, onPress: () => setTab("chat") }]
        : []),
      { key: "tab-term", label: "终端", sub: tab === "terminal" ? "当前视图" : "查看实时终端画面", icon: "console", onPress: () => setTab("terminal") },
      { key: "tab-files", label: "文件", sub: tab === "files" ? "当前视图" : "浏览项目工作区文件", icon: "folder-outline", onPress: () => setTab("files") },
      ...(showRuntimeTab
        ? [{ key: "tab-subs", label: `实例 (${runtimeTotal})`, sub: "任务、进程、监听端口与子代理", icon: "source-branch" as const, onPress: () => setTab("subs") }]
        : []),
      { key: "tab-info", label: "信息", sub: "会话参数、目录与费用", icon: "information-outline", onPress: () => setTab("info") },
      {
        key: "portals",
        label: portalItems.length > 0 ? `回传窗口 (${portalItems.length})` : "回传窗口",
        sub: portalItems.length > 0 ? "查看电脑端实时回传应用" : "管理或预览回传窗口",
        icon: "monitor-share",
        onPress: () => {
          setPortalFocus(null);
          setPortalOpen(true);
        },
      },
      ...(!agent.isShell
        ? [
            { key: "model", label: "切换模型", sub: agent.model || "选择当前会话模型", icon: "tune-variant" as const, onPress: () => triggerComposerCommand("model") },
            { key: "thinking", label: "思考等级", sub: "调整推理深度", icon: "brain" as const, onPress: () => triggerComposerCommand("thinking") },
            { key: "usage", label: "用量与上下文", sub: "查看上下文占用与缓存命中", icon: "gauge" as const, onPress: () => triggerComposerCommand("usage") },
          ]
        : []),
    ];
    return list;
  }, [tab, showRuntimeTab, runtimeTotal, portalItems.length, agent.isShell, agent.model, triggerComposerCommand]);

  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  // PocketStackHeader enforces minHeight: insets.top + 52 (which can exceed NativeStackView's initial 44pt estimate).
  const effectiveHeaderOffset = mobileUiV3 ? insets.top + 56 : Math.max(headerHeight, insets.top + 52);

  return (
    <PageBackground>
      {/* Classic uses stack bar + slim context row; V3 renders a minimal single-row header. */}
      <Stack.Screen options={{ headerShown: !mobileUiV3, title: agentTitle(agent) }} />
      {mobileUiV3 ? (
        <View
          style={{
            flexShrink: 0,
            paddingTop: insets.top + 6,
            paddingBottom: 8,
            paddingLeft: padLeft,
            paddingRight: padRight,
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="返回"
            onPress={() => goBackFromAgentDetail(router, "/agents", navigation)}
            style={({ pressed }) => ({
              width: 38,
              height: 38,
              borderRadius: 19,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? p.surface3 : p.surface,
              borderWidth: 1,
              borderColor: p.divider,
            })}
          >
            <MaterialCommunityIcons name="chevron-left" size={22} color={p.ink} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${agentTitle(agent)}，点按打开视图与会话菜单`}
            onPress={() => setV3MenuOpen(true)}
            style={{ flex: 1, minWidth: 0, alignItems: "center", justifyContent: "center", gap: 1 }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, maxWidth: "100%" }}>
              <HarnessAvatar harness={agent.harness} isShell={agent.isShell} size={18} />
              <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>
                {agentTitle(agent)}
              </Text>
            </View>
            {v3Subtitle ? (
              <Text numberOfLines={1} style={{ fontFamily: fonts.body, fontSize: 11.5, color: p.muted }}>
                {v3Subtitle}
              </Text>
            ) : null}
          </Pressable>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="会话菜单（终端、文件、模型、用量）"
              onPress={() => setV3MenuOpen(true)}
              style={({ pressed }) => ({
                width: 38,
                height: 38,
                borderRadius: 19,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? p.surface3 : p.surface,
                borderWidth: 1,
                borderColor: p.divider,
              })}
            >
              <MaterialCommunityIcons name="dots-horizontal" size={20} color={p.ink} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`切换 Agent（共 ${switcherAgents.length} 个）`}
              onPress={() => setV3SwitcherOpen(true)}
              style={({ pressed }) => ({
                height: 36,
                paddingHorizontal: 10,
                borderRadius: radius.pill,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
                backgroundColor: pressed ? p.surface3 : p.surface,
                borderWidth: 1,
                borderColor: p.divider,
              })}
            >
              <MaterialCommunityIcons name="layers-outline" size={15} color={p.muted} />
              <Text style={{ fontFamily: fonts.monoBold, fontSize: 12.5, color: p.ink, lineHeight: 16 }}>
                {switcherCount}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}
      <PocketKeyboardAvoidingView style={{ flex: 1 }} keyboardVerticalOffset={effectiveHeaderOffset}>
        {mobileUiV3 ? (
          tab !== "chat" ? (
            <View
              style={{
                flexShrink: 0,
                paddingLeft: padLeft,
                paddingRight: padRight,
                paddingBottom: space.xs,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="返回对话"
                onPress={() => setTab("chat")}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: radius.pill,
                  backgroundColor: pressed ? p.surface3 : p.accentContainer,
                  borderWidth: 1,
                  borderColor: p.accentBorder,
                })}
              >
                <MaterialCommunityIcons name="message-text-outline" size={14} color={p.accentText} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.accentText }}>返回对话</Text>
              </Pressable>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>
                {buttons.find((b) => b.value === tab)?.label ?? ""}
              </Text>
            </View>
          ) : null
        ) : (
          <>
            <View style={{ flexShrink: 0, paddingLeft: padLeft, paddingRight: padRight, paddingTop: space.xs, gap: space.sm }}>
              <View style={{ flexDirection: "row", gap: space.sm, alignItems: "center", minHeight: 30 }}>
                <HarnessAvatar harness={agent.harness} isShell={agent.isShell} size={28} />
                <View style={{ flexShrink: 1, minWidth: 0, maxWidth: "42%" }}>
                  <DeviceLine agent={agent} />
                </View>
                {ports.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`监听端口 :${ports[0]?.port}，点按查看实例端口`}
                    onPress={() => setTab("subs")}
                    style={({ pressed }) => ({
                      flexShrink: 0,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 3,
                      backgroundColor: p.surface2,
                      borderWidth: 1,
                      borderColor: p.divider,
                      borderRadius: radius.pill,
                      paddingHorizontal: 7,
                      paddingVertical: 3,
                      opacity: pressed ? 0.7 : 1,
                    })}
                  >
                    <MaterialCommunityIcons name="access-point" size={12} color={p.muted} />
                    <Text style={{ color: p.ink, fontFamily: fonts.monoBold, fontSize: 11.5 }}>
                      :{ports[0]?.port}
                      {ports.length > 1 ? ` +${ports.length - 1}` : ""}
                    </Text>
                  </Pressable>
                ) : null}
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 32, color: p.muted, fontSize: 12.5 }}>
                  {meta}
                </Text>
                <StatusPill status={effectiveAgentStatus(agent)} label={agentStatusLabel(agent)} compact />
              </View>
              <PocketSegmented value={tab} onChange={setTab} segments={buttons} compact />
            </View>
            <MobilePortalBanner
              agent={agent}
              items={portalItems}
              onOpenModal={(item) => {
                setPortalFocus(item ?? null);
                setPortalOpen(true);
              }}
            />
          </>
        )}
        <View style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
          {chatVisited ? (
            <View style={{ flex: 1, display: tab === "chat" ? "flex" : "none" }}>
              <ChatView
                key={agent.key}
                agent={agent}
                active={tab === "chat"}
                bottomInset={0}
                childCount={subs}
                onSwitchToTerminal={openTerminalTab}
                onOpenFile={handleOpenFile}
                onRewindToMessage={handleRewindToMessage}
              />
            </View>
          ) : null}
          {termVisited ? (
            <View style={{ flex: 1, display: tab === "terminal" ? "flex" : "none" }}>
              <TerminalView key={agent.key} agent={agent} active={tab === "terminal"} />
            </View>
          ) : null}
          {filesVisited ? (
            <View style={{ flex: 1, display: tab === "files" ? "flex" : "none" }}>
              <MobileFileBrowser
                key={agent.key}
                agent={agent}
                active={tab === "files"}
                jumpDir={jumpDir}
                bottomInset={insets.bottom}
                onOpenFile={handleOpenFile}
              />
            </View>
          ) : null}
          {tab === "subs" ? (
            <SubagentList
              agent={agent}
              trail={[]}
              active
              bottomInset={insets.bottom}
              onPortalsChanged={refreshPortals}
              onOpenPortal={(item) => {
                setPortalFocus(item);
                setPortalOpen(true);
              }}
            />
          ) : null}
          {tab === "info" ? <InfoView agent={agent} bottomInset={insets.bottom} /> : null}
        </View>
        {tab === "chat" || tab === "terminal" ? (
          <Composer
            agent={agent}
            bottomInset={insets.bottom}
            mode={tab}
            onOpenTerminal={openTerminalTab}
            rewindRequest={rewindRequest}
            composerCommand={composerCommand}
          />
        ) : null}
      </PocketKeyboardAvoidingView>
      {v3MenuOpen ? (
        <PocketActionSheet
          visible
          onDismiss={() => setV3MenuOpen(false)}
          title={agentTitle(agent)}
          sub={v3Subtitle || undefined}
          actions={v3MenuActions}
        />
      ) : null}
      {v3SwitcherOpen ? (
        <V3SessionSwitcherSheet
          currentAgentKey={agent.key}
          onDismiss={() => setV3SwitcherOpen(false)}
        />
      ) : null}
      {portalOpen ? (
        <MobilePortalModal
          visible
          agent={agent}
          items={portalItems}
          initialItem={portalFocus}
          onDismiss={() => setPortalOpen(false)}
          onChanged={refreshPortals}
        />
      ) : null}
      {fileTarget !== null ? (
        <MobileFileViewerModal
          visible
          agent={agent}
          target={fileTarget}
          siblingImages={fileGallery}
          onSelectTarget={setFileTarget}
          onDismiss={() => {
            setFileTarget(null);
            setFileGallery([]);
          }}
          onOpenFolder={(dirPath) => {
            setFileTarget(null);
            setFileGallery([]);
            setJumpDir((prev) => ({ path: dirPath, seq: (prev?.seq ?? 0) + 1 }));
            setFilesVisited(true);
            setTab("files");
          }}
        />
      ) : null}
    </PageBackground>
  );
}

/** Mounted ONLY while the V3 session switcher sheet is open, isolating `useLive.agents` from MainDetail. */
function V3SessionSwitcherSheet({
  currentAgentKey,
  onDismiss,
}: {
  currentAgentKey: string;
  onDismiss: () => void;
}) {
  const p = usePalette();
  const agentsByHost = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const switcherAgents = useMemo(() => {
    const list = allAgents(agentsByHost).filter((a) => !a.isShell || a.key === currentAgentKey);
    return list.sort((a, b) => Number(b.key === currentAgentKey) - Number(a.key === currentAgentKey) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }, [agentsByHost, currentAgentKey]);

  return (
    <PocketSheet
      visible
      onDismiss={onDismiss}
      title={`切换会话 (${switcherAgents.length})`}
      sub="点按快速切到其他运行中的 Agent"
      scroll={false}
    >
      <ScrollView style={{ maxHeight: 420 }} contentContainerStyle={{ padding: space.md, gap: space.xs }}>
        {switcherAgents.map((a) => {
          const active = a.key === currentAgentKey;
          const eff = effectiveAgentStatus(a);
          const dotColor = eff === "blocked" ? p.almaDotBlocked : eff === "working" ? p.almaDotWorking : p.faint;
          const hostName = devices[a.deviceId]?.name ?? a.deviceId;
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
                  {[hostName, a.where || basename(a.cwd)].filter(Boolean).join(" · ")}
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

/** Interactive subagent / Swarm worker view: breadcrumb, conversation, children, and routed composer bar. */
function SubDetail({ agent, sub, trail }: { agent: Agent; sub: string; trail: Crumb[] }) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const { keyboardOpen } = useKeyboardState();
  const effectiveHeaderOffset = Math.max(headerHeight, insets.top + 52);
  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const [tab, setTab] = useState<"chat" | "subs">("chat");
  const [fileTarget, setFileTarget] = useState<ParsedFileTarget | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [openingStandalone, setOpeningStandalone] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [optimisticMsg, setOptimisticMsg] = useState<{ text: string; targetLabel: string; delivery: "direct" | "coordinator_relay"; queued?: boolean } | null>(null);
  useEffect(() => {
    setOptimisticMsg(null);
  }, [agent.key, sub]);
  useEffect(() => {
    if (!optimisticMsg) return;
    const t = setTimeout(() => setOptimisticMsg(null), 6000);
    return () => clearTimeout(t);
  }, [optimisticMsg]);
  const parentSub = trail.length > 1 ? trail[trail.length - 2]?.k : undefined;
  // Fresh status/details of this subagent come from its parent's children list.
  const siblings = useQuery({
    queryKey: ["session.children", agent.key, parentSub ?? null],
    queryFn: () => call(agent.deviceId, "session.children", { agent: agent.key, sub: parentSub }),
    refetchInterval: 5000,
    retry: false,
  });
  const me = siblings.data?.sessions.find((s) => s.key === sub);
  const title = trail[trail.length - 1]?.t ?? me?.title ?? "子 agent";
  const kids = me?.children ?? 0;
  const subWorking = me?.status === "working";
  const subIdleColors = statusColors("idle", p);
  const subStatusBg = subWorking ? p.surface3 : subIdleColors.bg;
  const subStatusFg = subWorking ? p.ink : subIdleColors.fg;
  const meta = [me?.model, money(me?.costUsd), me ? relTime(me.statusSince ?? me.updatedAt) : null].filter(Boolean).join(" · ");
  const target = useMemo(
    () =>
      resolveSubagentRouteTarget(agent, {
        key: sub,
        harness: me?.harness ?? agent.harness,
        title: me?.title ?? title,
        role: me?.role,
        preview: me?.preview,
      }),
    [agent, me?.harness, me?.preview, me?.role, me?.title, sub, title],
  );

  const subInputRef = useRef<ComponentRef<typeof RNTextInput>>(null);
  const subInputFocusedRef = useRef(false);

  const handleSubSend = useCallback(async () => {
    const clean = draft.trim();
    if (!clean || sending) return;
    const keepFocus = subInputRef.current?.isFocused?.() || subInputFocusedRef.current;
    setSending(true);
    try {
      const res = await call(agent.deviceId, "subagent.send", {
        agent: agent.key,
        sub,
        text: clean,
        ...(target.rosterName ? { rosterName: target.rosterName } : {}),
        subLabel: target.subLabel,
      });
      setDraft("");
      setOptimisticMsg({ text: clean, targetLabel: res.targetLabel, delivery: res.delivery, queued: res.queued });
      setToast(
        res.delivery === "direct"
          ? `已直达 ${res.targetLabel}`
          : res.queued
            ? `已加入主协调者队列 → ${res.targetLabel}`
            : `已转交主协调者 → ${res.targetLabel}`,
      );
      if (keepFocus) {
        requestAnimationFrame(() => {
          subInputRef.current?.focus?.();
        });
      }
    } catch (err) {
      setToast((err as Error)?.message || "发送给子 Agent 失败");
    } finally {
      setSending(false);
    }
  }, [agent.deviceId, agent.key, draft, sending, sub, target.rosterName, target.subLabel]);

  const handleOpenStandalone = useCallback(async () => {
    if (openingStandalone) return;
    setOpeningStandalone(true);
    try {
      const res = await call(agent.deviceId, "restore.resume", { sessionKey: sub });
      if (res.resumed[0]?.agent) {
        router.push({
          pathname: "/agent/[key]",
          params: { key: encodeURIComponent(res.resumed[0].agent), fresh: String(Date.now()) },
        });
      } else if (res.existingAgent) {
        router.push({ pathname: "/agent/[key]", params: { key: encodeURIComponent(res.existingAgent) } });
      } else {
        setToast(res.errors[0] || "当前程序暂不支持独立接管该子会话");
      }
    } catch (err) {
      setToast((err as Error)?.message || "独立打开子会话失败");
    } finally {
      setOpeningStandalone(false);
    }
  }, [agent.deviceId, openingStandalone, sub]);

  return (
    <PageBackground>
      <Stack.Screen options={{ title: "子 agent" }} />
      <PocketKeyboardAvoidingView style={{ flex: 1 }} keyboardVerticalOffset={effectiveHeaderOffset}>
        <View style={{ paddingLeft: padLeft, paddingRight: padRight, paddingTop: space.sm, gap: space.md }}>
          <Breadcrumb agent={agent} trail={trail} />
          <View style={{ flexDirection: "row", gap: space.md, alignItems: "center" }}>
            <HarnessAvatar harness={me?.harness ?? agent.harness} isShell={false} size={42} />
            <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
              <Text numberOfLines={2} style={{ fontFamily: fonts.cute, fontSize: 19, lineHeight: 26, color: p.ink }}>
                {title}
              </Text>
              {meta ? (
                <Text numberOfLines={1} style={{ color: p.muted, fontSize: 12.5 }}>
                  {meta}
                </Text>
              ) : null}
            </View>
            {me ? (
              <View
                style={{
                  flexShrink: 0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  backgroundColor: subStatusBg,
                  borderWidth: 1,
                  borderColor: p.divider,
                  borderRadius: radius.pill,
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                }}
              >
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: subStatusFg }} />
                <Text style={{ color: subStatusFg, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>{SUB_STATUS[me.status]}</Text>
              </View>
            ) : null}
          </View>
          {kids > 0 ? (
            <PocketSegmented
              value={tab}
              onChange={setTab}
              segments={[
                { value: "chat", label: "对话", icon: "chat-processing-outline" },
                { value: "subs", label: `子 agent ${kids}`, icon: "robot-outline" },
              ]}
            />
          ) : null}
        </View>
        <View style={{ flex: 1, minHeight: 0 }}>
          {tab === "chat" ? <ChatView agent={agent} sub={sub} childCount={kids} trail={trail} active bottomInset={0} onOpenFile={setFileTarget} /> : null}
          {tab === "subs" ? <SubagentList agent={agent} sub={sub} trail={trail} active bottomInset={0} /> : null}
        </View>
        {optimisticMsg ? (
          <View
            style={{
              marginLeft: padLeft,
              marginRight: padRight,
              marginBottom: space.xs,
              paddingHorizontal: space.md,
              paddingVertical: space.xs,
              borderRadius: radius.card,
              backgroundColor: p.accentContainer,
              borderWidth: 1,
              borderColor: p.primary,
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm,
            }}
          >
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: p.accentText }}>
                {optimisticMsg.delivery === "direct"
                  ? `已直达 ${optimisticMsg.targetLabel}`
                  : optimisticMsg.queued
                    ? `已排队等待主协调者转达 → ${optimisticMsg.targetLabel}`
                    : `已转交主协调者 → ${optimisticMsg.targetLabel}`}
              </Text>
              <Text numberOfLines={2} style={{ fontSize: 12.5, color: p.ink }}>
                {optimisticMsg.text}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭发送提示"
              hitSlop={8}
              onPress={() => setOptimisticMsg(null)}
              style={{ padding: 2 }}
            >
              <MaterialCommunityIcons name="close" size={16} color={p.accentText} />
            </Pressable>
          </View>
        ) : null}
        <View
          style={{
            paddingLeft: padLeft,
            paddingRight: padRight,
            paddingTop: space.xs,
            paddingBottom: (keyboardOpen ? 0 : insets.bottom) + space.sm,
            borderTopWidth: 1,
            borderTopColor: p.divider,
            backgroundColor: p.surface,
            gap: space.xs,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View
              style={{
                flex: 1,
                minWidth: 0,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 9,
                paddingVertical: 4,
                borderRadius: radius.pill,
                backgroundColor: target.kind === "swarm_worker" ? p.accentContainer : p.surface2,
                borderWidth: 1,
                borderColor: target.kind === "swarm_worker" ? p.primary : p.divider,
              }}
            >
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: subStatusFg }} />
              <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 11.5, fontFamily: fonts.bodySemi, color: target.kind === "swarm_worker" ? p.accentText : p.ink }}>
                {target.pillLabel}
              </Text>
            </View>
            {target.canOpenStandalone ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="独立会话打开"
                disabled={openingStandalone}
                onPress={() => void handleOpenStandalone()}
                style={({ pressed }) => ({
                  flexShrink: 0,
                  paddingHorizontal: 9,
                  paddingVertical: 5,
                  borderRadius: radius.pill,
                  backgroundColor: pressed ? p.surface3 : p.surface2,
                  borderWidth: 1,
                  borderColor: p.divider,
                })}
              >
                <Text style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: p.muted }}>
                  {openingStandalone ? "打开中…" : "独立打开"}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="切回主对话"
              onPress={() => router.replace({ pathname: "/agent/[key]", params: { key: encodeURIComponent(agent.key) } })}
              style={({ pressed }) => ({
                flexShrink: 0,
                paddingHorizontal: 9,
                paddingVertical: 5,
                borderRadius: radius.pill,
                backgroundColor: pressed ? p.surface3 : p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
              })}
            >
              <Text style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: p.muted }}>主对话</Text>
            </Pressable>
          </View>
          <View
            style={{
              flexDirection: "row",
              alignItems: "flex-end",
              gap: space.xs,
              paddingLeft: space.md,
              paddingRight: 6,
              paddingVertical: 5,
              borderRadius: radius.card,
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: p.divider,
            }}
          >
            <RNTextInput
              ref={subInputRef}
              value={draft}
              onChangeText={setDraft}
              onFocus={() => {
                subInputFocusedRef.current = true;
                bumpKeyboardShowSeq();
              }}
              onBlur={() => {
                subInputFocusedRef.current = false;
              }}
              blurOnSubmit={false}
              multiline
              placeholder={target.placeholder}
              placeholderTextColor={p.faint}
              style={{
                flex: 1,
                minWidth: 0,
                maxHeight: 96,
                color: p.ink,
                fontFamily: fonts.body,
                fontSize: 14,
                paddingVertical: 6,
              }}
            />
            <SendPill
              width={40}
              height={34}
              disabled={sending || !draft.trim()}
              onPress={() => void handleSubSend()}
              a11y="发送指令给子 Agent"
            />
          </View>
        </View>
      </PocketKeyboardAvoidingView>
      <MobileFileViewerModal
        visible={fileTarget !== null}
        agent={agent}
        target={fileTarget}
        onDismiss={() => setFileTarget(null)}
      />
      <PocketToast visible={!!toast} message={toast} tone="info" bottom={110} onDismiss={() => setToast(null)} />
    </PageBackground>
  );
}


