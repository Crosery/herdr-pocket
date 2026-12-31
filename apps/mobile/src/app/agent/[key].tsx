import { noticeDestination } from "../../lib/noticeDestination";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { Pressable, TextInput as RNTextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Stack, useLocalSearchParams, useNavigation, type ErrorBoundaryProps } from "expo-router";
import { mobileRouter as router } from "../../lib/routerReadiness";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useQuery } from "@tanstack/react-query";
import { getMobileSessionEvents } from "../../lib/sessionReset";
import { captureRewindTarget, extractRewindTurns, noticeIdentity, resolveSubagentRouteTarget, rewindOwner, type RewindTarget, type Agent, type AgentSearchTarget, type PortalItem } from "@herdr-pocket/protocol";
import { ChatView } from "../../components/chat";
import { Composer, InfoView, TerminalView, type ComposerExternalCommand } from "../../components/detail";
import { MemoExperimentalSessionChrome } from "../../components/experimental/ExperimentalSessionChrome";
import { MobileFileBrowser, MobileFileViewerModal } from "../../components/MobileFileViewer";
import { AgentDetailTopChrome } from "../../components/AgentDetailTopChrome";
import { MobilePortalBanner, MobilePortalModal, useAgentPortals } from "../../components/MobilePortalModal";
import { PocketKeyboardAvoidingView } from "../../components/PocketKeyboardAvoidingView";
import { Breadcrumb, SubagentList } from "../../components/subagents";
import { EmptyState, HarnessAvatar, PageBackground, PocketToast, SendPill, StatusPill } from "../../components/ui";
import { MobileQuietSessionEmpty } from "../../components/MobileSessionRow";
import { PocketButton, PocketSegmented, PocketSpinner } from "../../components/pocket";
import { useLive, useSettings } from "../../lib/store";
import { recordPhoneSessionView } from "../../lib/mobilePhoneSessionActivity";
import { call, pingNow } from "../../lib/relay";
import { safeDecodeAgentKey } from "../../lib/chatSessionState";
import { CuteIcon } from "../../components/icons";
import type { ParsedFileTarget } from "../../lib/fileLinks";
import { agentTitle, canUseMobileChatUi, money, relTime } from "../../lib/format";
import { recordMobileAgentViewMode, recordMobileFocusPosition, resolveMobileAgentSurfaceMode, useSyncedUiState } from "../../lib/uiStateSync";
import { horizontalPad } from "../../lib/layoutMetrics";
import { parseTrail, SUB_STATUS, type Crumb } from "../../lib/subnav";
import { bumpKeyboardShowSeq, useKeyboardState } from "../../lib/useKeyboardState";
import { resolveSearchTicket } from "../../lib/mobileAgentSearch";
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
  const navigation = useNavigation();
  const params = useLocalSearchParams<{ key: string; tab?: Tab; jump?: string; sub?: string; trail?: string; fresh?: string; notice?: string; instance?: string }>();
  useEffect(() => {
    const nav = navigation as { addListener?: (ev: string, fn: () => void) => () => void }, off = [nav.addListener?.("beforeRemove", releaseAgentOpenGuard), nav.addListener?.("blur", releaseAgentOpenGuard)];
    return () => { off.forEach((f) => f?.()); releaseAgentOpenGuard(); };
  }, [navigation]);
  const key = safeDecodeAgentKey(params.key);
  const search = useMemo(() => resolveSearchTicket(params.jump, key), [params.jump, key]);
  const hydrated = useSettings(s => s.hydrated);
  const link = useLive(s => s.link);
  const paired = useSettings(s => !!s.server);
  const agent = useLive((s) => s.agents[key.split("/")[0] ?? ""]?.find((a) => a.key === key));
  useEffect(() => {
    if (agent?.key) { useSettings.getState().recordRecentAgentKey?.(agent.key); recordPhoneSessionView(agent.key); }
  }, [agent?.key]);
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
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.md, paddingHorizontal: space.xl }}>
          <PocketSpinner size={28} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 18, color: p.ink }}>{destination ? "正在连接任务…" : "正在启动…"}</Text>
          <Text style={{ color: p.muted, textAlign: "center" }}>{destination ? "连接恢复后自动打开" : "电脑上的新终端打开后就会显示"}</Text>
        </View>
      </PageBackground>
    );
  }
  const expired = params.jump && (!search || !agent || search.sessionKey !== agent.sessionKey ||
    search.deviceId !== agent.deviceId || !canUseMobileChatUi(agent));
  if (!agent || expired || destination === "missing") {
    return (
      <PageBackground>
        <Stack.Screen options={{ title: "" }} />
        <View style={{ flex: 1, justifyContent: "center" }}><MobileQuietSessionEmpty palette={p} icon="layers-outline" title={expired ? "原消息已失效，请重新搜索" : destination ? "这条提醒已失效" : "找不到这个 agent"} body="任务可能已切换，或电脑已离线。" /></View>
      </PageBackground>
    );
  }
  if (params.sub) return <SubDetail key={`${agent.key}:${String(params.sub)}`} agent={agent} sub={String(params.sub)} trail={trail} />;
  return <MainDetail key={agent.key} agent={agent} initialTab={params.tab} search={search} />;
}

function MainDetail({ agent, initialTab, search }: { agent: Agent; initialTab?: Tab; search?: AgentSearchTarget }) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const navigation = useNavigation();
  const mobileUiV3 = useSettings((s) => s.mobileUiV3);
  const defaultAgentMode = useSettings((s) => s.defaultAgentMode);
  // Narrow primitive selectors so unrelated agent heartbeats NEVER re-render MainDetail/ChatView/Composer.
  const v3HostName = useLive((s) => s.devices[agent.deviceId]?.name ?? agent.deviceId);
  const hostOnline = useLive((s) => Boolean(s.devices[agent.deviceId]?.online));
  const switcherCount = useLive((s) => (mobileUiV3 ? countSwitcherAgents(s.agents, agent.key) : 0));
  const switcherAgents = useMemo(() => ({ length: switcherCount }), [switcherCount]);
  const chatAllowed = canUseMobileChatUi(agent as Agent & { exitedToShell?: boolean });
  const syncedAgentMode = useSyncedUiState(
    (s) => s.state.agentViewModes?.[agent.key] ?? s.state.defaultAgentViewMode,
  );
  // An explicit message wins over synchronized mode preferences without rewriting them.
  const searchMode = useRef(Boolean(search));
  const [tab, setTabState] = useState<Tab>(() =>
    search && chatAllowed ? "chat" : resolveMobileAgentSurfaceMode(agent.key, chatAllowed, initialTab ?? defaultAgentMode),
  );
  const setTab = useCallback(
    (next: Tab) => {
      const effective: Tab = !chatAllowed && next === "chat" ? "terminal" : next;
      searchMode.current = false;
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
    if (searchMode.current || !syncedAgentMode) return;
    const desired: Tab = !chatAllowed && syncedAgentMode === "chat" ? "terminal" : syncedAgentMode;
    setTabState((prev) => (prev === "chat" || prev === "terminal" ? desired : prev));
  }, [chatAllowed, syncedAgentMode]);
  useEffect(() => {
    if (!search || !chatAllowed) return;
    searchMode.current = true;
    setTabState("chat");
    setChatVisited(true);
  }, [search, chatAllowed]);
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
  const rewindSeqRef = useRef(0);
  const [rewindRequest, setRewindRequest] = useState<{ target: RewindTarget; seq: number; consume: () => void } | null>(null);
  const [composerCommand, setComposerCommand] = useState<ComposerExternalCommand | null>(null);
  const triggerComposerCommand = useCallback((kind: ComposerExternalCommand["kind"]) => {
    setTab("chat");
    setComposerCommand((prev) => ({ kind, seq: (prev?.seq ?? 0) + 1 }));
  }, [setTab]);
  const openTerminalTab = useCallback(() => setTab("terminal"), [setTab]);
  const rewindIdentity = rewindOwner(agent);
  const handleRewindToMessage = useCallback((eventId: string) => {
    const seq = ++rewindSeqRef.current;
    const target = captureRewindTarget(rewindIdentity, extractRewindTurns(getMobileSessionEvents(agent.key) ?? []), eventId);
    const consume = () => setRewindRequest((prev) => prev?.seq === seq ? null : prev);
    setRewindRequest({ target, seq, consume });
  }, [agent.key, rewindIdentity]);
  const handleBack = useCallback(() => {
    goBackFromAgentDetail(router, "/agents", navigation);
  }, [navigation]);
  const { items: portalItems, refresh: refreshPortals } = useAgentPortals(agent.deviceId, agent.key);
  const [portalOpen, setPortalOpen] = useState(false);
  const [portalFocus, setPortalFocus] = useState<PortalItem | null>(null);
  const handleOpenPortals = useCallback(() => { setPortalFocus(null); setPortalOpen(true); }, []);
  const switcherIcon = useMemo(() => <MaterialCommunityIcons name="layers-outline" size={14} color={p.muted} />, [p.muted]);
  const menuIcon = useMemo(() => <MaterialCommunityIcons name="dots-horizontal" size={19} color={p.ink} />, [p.ink]);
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

  // Opening a finished agent marks ONLY this agent as seen — never clears unviewed "done" siblings in the same space.
  useEffect(() => {
    if (agent.status !== "done") return;
    const mark = `${agent.key}:${agent.turn ?? ""}`;
    if (seenSent.has(mark)) return;
    seenSent.add(mark);
    call(agent.deviceId, "agent.seen", {
      agent: agent.key,
      ...(typeof agent.turn === "number" ? { turn: agent.turn } : {}),
    }).catch(() => {
      /* failed (offline/timeout) or unsupported: reset dedupe so re-viewing retries cleanly */
      seenSent.delete(mark);
    });
  }, [agent.key, agent.deviceId, agent.status, agent.turn]);

  const meta = [agent.where, money(agent.costUsd)].filter(Boolean).join(" · ");
  // Four or five tabs stay compact without icons so every label fits cleanly on a phone.
  const buttons: { value: Tab; label: string }[] = [
    ...(chatAllowed ? [{ value: "chat" as const, label: "对话" }] : []),
    { value: "terminal", label: "终端" },
    { value: "files", label: "文件" },
    ...(showRuntimeTab ? [{ value: "subs" as const, label: `实例(${runtimeTotal})` }] : []),
    { value: "info", label: "信息" },
  ];

  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  // PocketStackHeader & ExperimentalSessionChrome both enforce minHeight: insets.top + 52.
  const effectiveHeaderOffset = mobileUiV3 ? insets.top + 52 : Math.max(headerHeight, insets.top + 52);

  return (
    <PageBackground>
      {/* Classic uses stack bar + slim context row; Experimental renders compact 1-row chrome with 1-tap mode toggle. */}
      <Stack.Screen options={{ headerShown: !mobileUiV3, title: agentTitle(agent) }} />
      {mobileUiV3 ? (
        <MemoExperimentalSessionChrome
          agent={agent}
          tab={tab}
          chatAllowed={chatAllowed}
          padLeft={padLeft}
          padRight={padRight}
          topInset={insets.top}
          hostName={v3HostName}
          runtimeTotal={runtimeTotal}
          portalCount={portalItems.length}
          switcherCount={switcherAgents.length}
          switcherA11y={`切换 Agent（共 ${switcherAgents.length} 个）`}
          switcherIcon={switcherIcon}
          menuIcon={menuIcon}
          onSelectTab={setTab}
          onOpenPortals={handleOpenPortals}
          onBack={handleBack}
          onTriggerComposerCommand={triggerComposerCommand}
        />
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
          <AgentDetailTopChrome
            agent={agent}
            hostOnline={hostOnline}
            padLeft={padLeft}
            padRight={padRight}
            meta={meta}
            ports={ports}
            tab={tab}
            segments={buttons}
            deviceLine={<DeviceLine agent={agent} />}
            portalItems={portalItems}
            expandedPortalBanner={
              <MobilePortalBanner
                agent={agent}
                items={portalItems}
                onOpenModal={(item) => {
                  setPortalFocus(item ?? null);
                  setPortalOpen(true);
                }}
              />
            }
            onChangeTab={setTab}
            onOpenPorts={() => setTab("subs")}
            onOpenPortal={(item) => {
              setPortalFocus(item ?? null);
              setPortalOpen(true);
            }}
          />
        )}
        <View style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
          {chatVisited ? (
            <View style={{ flex: 1, display: tab === "chat" ? "flex" : "none" }}>
              <ChatView
                key={agent.key}
                search={search}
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

/** Interactive subagent / Swarm worker view: breadcrumb, conversation, children, and routed composer bar. */
function SubDetail({ agent, sub, trail }: { agent: Agent; sub: string; trail: Crumb[] }) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const { keyboardOpen } = useKeyboardState();
  const hostOnline = useLive((s) => Boolean(s.devices[agent.deviceId]?.online));
  const effectiveHeaderOffset = Math.max(headerHeight, insets.top + 52);
  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const [tab, setTab] = useState<"chat" | "subs">("chat");
  const [fileTarget, setFileTarget] = useState<ParsedFileTarget | null>(null);
  const scopeKey = `${agent.key}\0${sub}`;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const mountedRef = useRef(true);
  const [draftState, setDraftState] = useState(() => ({ scope: scopeKey, value: "" }));
  const draft = draftState.scope === scopeKey ? draftState.value : "";
  const setDraft = useCallback((next: string) => { setDraftState({ scope: scopeKeyRef.current, value: next }); }, []);
  const [sending, setSending] = useState(false);
  const [openingStandalone, setOpeningStandalone] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [optimisticMsg, setOptimisticMsg] = useState<{ scope: string; text: string; targetLabel: string; delivery: "direct" | "coordinator_relay"; queued?: boolean } | null>(null);
  const activeOptimisticMsg = optimisticMsg && optimisticMsg.scope === scopeKey ? optimisticMsg : null;
  useEffect(() => () => { mountedRef.current = false; }, []);
  useEffect(() => {
    setDraftState({ scope: scopeKey, value: "" }); setSending(false); setToast(null); setOptimisticMsg(null);
  }, [agent.key, sub, scopeKey]);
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
        key: sub, harness: me?.harness ?? agent.harness, title: me?.title ?? title,
        role: me?.role, preview: me?.preview, kind: me?.kind, swarmRosterName: me?.swarmRosterName,
      }),
    [agent, me?.harness, me?.kind, me?.preview, me?.role, me?.swarmRosterName, me?.title, sub, title],
  );

  const subInputRef = useRef<ComponentRef<typeof RNTextInput>>(null);
  const subInputFocusedRef = useRef(false);

  const handleSubSend = useCallback(async () => {
    const clean = draft.trim();
    if (!clean || sending) return;
    const reqScope = scopeKeyRef.current;
    const keepFocus = subInputRef.current?.isFocused?.() || subInputFocusedRef.current;
    setSending(true);
    try {
      const res = await call(agent.deviceId, "subagent.send", {
        agent: agent.key, sub, text: clean,
        ...(target.rosterName ? { rosterName: target.rosterName } : {}),
        ...(me?.kind ? { subKind: me.kind } : {}),
        subLabel: target.subLabel,
      });
      if (!mountedRef.current || scopeKeyRef.current !== reqScope) return;
      setDraftState({ scope: reqScope, value: "" });
      setOptimisticMsg({ scope: reqScope, text: clean, targetLabel: res.targetLabel, delivery: res.delivery, queued: res.queued });
      setToast(
        res.delivery === "direct"
          ? `已直达 ${res.targetLabel}`
          : res.queued
            ? `已加入主协调者队列 → ${res.targetLabel}`
            : `已转交主协调者 → ${res.targetLabel}`,
      );
      if (keepFocus) {
        requestAnimationFrame(() => { if (mountedRef.current && scopeKeyRef.current === reqScope) subInputRef.current?.focus?.(); });
      }
    } catch (err) {
      if (mountedRef.current && scopeKeyRef.current === reqScope) setToast((err as Error)?.message || "发送给子 Agent 失败");
    } finally {
      if (mountedRef.current && scopeKeyRef.current === reqScope) setSending(false);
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
          <View style={{ flexDirection: "row", gap: space.sm, alignItems: "center" }}>
            <HarnessAvatar harness={me?.harness ?? agent.harness} isShell={false} dim={!hostOnline} size={42} />
            <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
              <Text numberOfLines={2} style={{ fontFamily: fonts.bodyBold, fontSize: 18, lineHeight: 24, color: p.ink }}>{title}</Text>
              {meta ? <Text numberOfLines={1} style={{ color: p.muted, fontSize: 12.5 }}>{meta}</Text> : null}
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
        {activeOptimisticMsg ? (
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
                {activeOptimisticMsg.delivery === "direct"
                  ? `已直达 ${activeOptimisticMsg.targetLabel}`
                  : activeOptimisticMsg.queued
                    ? `已排队等待主协调者转达 → ${activeOptimisticMsg.targetLabel}`
                    : `已转交主协调者 → ${activeOptimisticMsg.targetLabel}`}
              </Text>
              <Text numberOfLines={2} style={{ fontSize: 12.5, color: p.ink }}>
                {activeOptimisticMsg.text}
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


