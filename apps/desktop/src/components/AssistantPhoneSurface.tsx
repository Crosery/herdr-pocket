/** One receiver for the current assistant, with isolated drafts and a shared partner directory. */
import { lazy, Suspense, memo, useCallback, useEffect, useMemo, useRef, useLayoutEffect } from "react";
import { assistantConfigStore, assistantStore, sendToAssistant, useTeaHouseEnabled } from "../lib/assistant";
import {
  assistantAvatarStore,
  DEFAULT_ASSISTANT_AVATAR_ID,
  resolveSidebarAssistantAvatarSrc,
} from "../lib/assistantAvatarStore";
import { defaultBotAvatarIdForRole, getBotAvatarOption } from "../lib/botAvatars";
import { assetUrl } from "../lib/bridge";
import { isMockServer } from "../lib/mock";
import { projectBotStore } from "../lib/projectBotClient";
import {
  ASSISTANT_PHONE_RECEIPT_HOLD_MS,
  applyAssistantPhonePreviewSeed,
  assistantPhoneStore,
  clearAssistantPhonePreviewSeed,
  clearPromoteToMainChat,
  completeAssistantPhoneReceiptHold,
  countOnlinePhoneAccounts,
  deriveLivePhoneThreadsFromItems,
  extractConnectedSocialChannels,
  extractSocialPhoneAccounts,
  isPhoneReceipt,
  liveStageStatusText,
  makePhoneIsolationKey,
  openAssistantPhoneThread,
  pinAssistantPhone,
  saveAssistantPhoneScroll,
  sendOwnerTakeoverMessage,
  setAssistantPhoneAccountSearch,
  setAssistantPhoneHoverPaused,
  setAssistantPhoneLightboxImage,
  setAssistantPhoneOpen,
  updateAssistantPhoneDraft,
  type AssistantPhoneAccount,
  type AssistantPhoneIdentityOption,
  type AssistantPhoneLayout,
  type AssistantPhonePreviewSeed,
  type AssistantPhoneThread,
} from "../lib/assistantPhoneState";
import {
  loadSocialPhoneState,
  markSocialPhoneThreadReadRemote,
  promoteSocialPhoneExcerptRemote,
  sendSocialPhoneReplyRemote,
  trackPhoneComposition,
} from "../lib/assistantPhoneClient";
import {
  buildPhoneSkinCssVars,
  cancelPhoneSkinTryOn,
  phoneSkinStore,
  resolveEffectivePhoneCustomization,
  resolveEffectivePhoneSkin,
} from "../lib/phoneSkinStore";
import { settingsStore } from "../lib/store";
import {
  backInPhone,
  filterInbox,
  openPhoneBrief,
  openPhone,
  openPartnerPage,
  phoneNavigationStore,
} from "../lib/phoneNavigation";
import { consumePendingTeaOpenRoom, ensureTeaHouseStarted, getTotalTeaUnread, teaHouseStore } from "../lib/teaHouse";
import { AssistantPartyRail } from "./AssistantPartyRail";
import { briefKey as keyForBrief, mergePhoneInbox, threadAccount } from "../lib/phoneInbox";
import { PhoneBriefDetail, usePhoneBriefs } from "./AssistantPhoneJournalTab";
import { AssistantPhonePartnerTab } from "./AssistantPhonePartnerTab";
import { PhoneNavigationBar } from "./PhoneNavigationBar";
import { useAssistantDisplayName } from "./AssistantInlineWorkspace";
import {
  AssistantPhoneAccountRoster,
  AssistantPhoneImageLightbox,
} from "./AssistantPhoneAccountRoster";
import { AssistantPhoneThreadPane } from "./AssistantPhoneThreadPane";
import { PocketModal, useToast } from "./PocketUI";
import { RadioPhoneHeader } from "./RadioPhoneHeader";
import { PhoneInboxFilters, RadioPhoneInbox } from "./RadioPhoneInbox";

const PhoneDressUpStudio = lazy(() => import("./PhoneDressUpStudio").then((m) => ({ default: m.PhoneDressUpStudio })));
const Wallpaper = lazy(() => import("./PhoneSkinScene").then((m) => ({ default: m.PhoneWallpaperLayer })));
const Charm = lazy(() => import("./PhoneSkinScene").then((m) => ({ default: m.PhoneCharmHardware })));

declare global {
  interface Window {
    __ATMAMIS_PHONE_PREVIEW__?: AssistantPhonePreviewSeed;
    __atmamisApplyPhonePreview?: (seed: AssistantPhonePreviewSeed | null) => void;
  }
}

export interface AssistantPhoneSurfaceProps {
  layout: AssistantPhoneLayout;
  onOpenConnectionsDrawer: () => void;
  onDismiss?: () => void;
  onOpenManagement?: (route: "social" | "subscriptions") => void;
}

export const AssistantPhoneSurface = memo(function AssistantPhoneSurface({
  layout,
  onOpenConnectionsDrawer,
  onOpenManagement,
  onDismiss,
}: AssistantPhoneSurfaceProps) {
  const toast = useToast();
  const displayName = useAssistantDisplayName();
  const phone = assistantPhoneStore.use((s) => s);
  const skinState = phoneSkinStore.use((s) => s);
  const server = settingsStore.use((s) => s.server);
  const deviceId = settingsStore.use((s) => s.deviceId);
  const themeChoice = settingsStore.use((s) => s.theme);
  const isDarkTheme =
    themeChoice === "dark" ||
    (themeChoice === "system" && typeof document !== "undefined" && document.documentElement.dataset.theme === "dark");
  const avatarSnap = assistantAvatarStore.use((s) => s);
  const items = assistantStore.use((s) => s.items);
  const connectors = assistantConfigStore.use((s) => s.config?.connectors);
  const projectOverview = projectBotStore.use((s) => s.overview);
  const projectBots = useMemo(() => projectOverview?.projects ?? [], [projectOverview]);

  const teaEnabled = useTeaHouseEnabled();
  const tea = teaHouseStore.use((s) => s);
  const { route, page, command, sourceFocus, filter, briefKey } = phoneNavigationStore.use((s) => s);
  const partnerOpen = teaEnabled && (route === "partners" || page !== null);
  const partnerUnread = teaEnabled && tea.ready && !tea.vaultLocked ? getTotalTeaUnread(tea) : 0;
  const alert = teaEnabled && !tea.vaultLocked ? tea.latestIncomingAlert : null;
  useEffect(trackPhoneComposition, []);
  useEffect(() => {
    if (teaEnabled)
      void ensureTeaHouseStarted().catch(() => {
        /* reported by the partner view */
      });
  }, [teaEnabled, server]);
  useEffect(() => {
    if (!teaEnabled && (page || route === "partners" || filter === "partners")) filterInbox("all");
  }, [teaEnabled, route, page, filter]);
  useEffect(() => {
    if (!teaEnabled || !tea.ready || tea.vaultLocked || !tea.pendingOpenRoomId) return;
    const id = consumePendingTeaOpenRoom();
    if (id) openPartnerPage({ kind: "room", id, from: "partners" });
  }, [teaEnabled, tea.ready, tea.vaultLocked, tea.pendingOpenRoomId]);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const threadScrollRef = useRef<HTMLDivElement | null>(null);
  const wasOpenRef = useRef(phone.open);
  const focusWasInsideRef = useRef(false);

  // Opt-in visual QA preview injection (no fake data in production).
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.__ATMAMIS_PHONE_PREVIEW__) {
      applyAssistantPhonePreviewSeed(window.__ATMAMIS_PHONE_PREVIEW__);
    }
    window.__atmamisApplyPhonePreview = (seed) => {
      if (seed) applyAssistantPhonePreviewSeed(seed);
      else clearAssistantPhonePreviewSeed();
    };
    return () => {
      delete window.__atmamisApplyPhonePreview;
    };
  }, []);

  // Hydrate real isolated social-phone state from Relay whenever connected.
  useEffect(() => {
    if (!server || isMockServer(server) || phone.previewActive) return;
    void loadSocialPhoneState();
  }, [server, deviceId, phone.previewActive, phone.open]);

  // Restore focus to pull-tab only when user manually closes from inside the phone.
  useEffect(() => {
    if (!phone.open) return;
    const trackFocus = () => {
      const active = document.activeElement;
      focusWasInsideRef.current = Boolean(active && shellRef.current?.contains(active));
    };
    document.addEventListener("focusin", trackFocus, true);
    trackFocus();
    return () => document.removeEventListener("focusin", trackFocus, true);
  }, [phone.open]);

  useEffect(() => {
    if (wasOpenRef.current && !phone.open) {
      const st = assistantPhoneStore.get();
      if (st.lastCloseWasManual && focusWasInsideRef.current) {
        queueMicrotask(() =>
          document.querySelector<HTMLElement>('[data-testid="assistant-phone-ear"]')?.focus({ preventScroll: true }),
        );
      }
      focusWasInsideRef.current = false;
    }
    wasOpenRef.current = phone.open;
  }, [phone.open]);

  // Pinned phones only lose the transient receipt, never the owner’s current route.
  useEffect(() => {
    if (phone.hoverPaused || (phone.presenceMode !== "receipt_hold" && !isPhoneReceipt(phone.liveActivity))) return;
    const timer = window.setTimeout(() => completeAssistantPhoneReceiptHold(), ASSISTANT_PHONE_RECEIPT_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [phone.presenceMode, phone.hoverPaused, phone.liveActivity]);

  const closePhone = useCallback(() => {
    if (onDismiss) onDismiss();
    else setAssistantPhoneOpen(false, "manual");
  }, [onDismiss]);

  // Escape closes topmost layer first (lightbox -> promote -> subpage -> thread -> phone).
  useEffect(() => {
    if (!phone.open || layout.mode === "modal") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || document.querySelector('[role="dialog"]'))
        return;
      const st = assistantPhoneStore.get();
      if (st.lightboxImage) {
        e.preventDefault();
        setAssistantPhoneLightboxImage(null);
      } else if (st.promotePreview) {
        e.preventDefault();
        clearPromoteToMainChat();
      } else if (backInPhone()) {
        e.preventDefault();
      } else if (st.activeThreadId) {
        e.preventDefault();
        openAssistantPhoneThread(null);
      } else {
        e.preventDefault();
        closePhone();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [phone.open, layout.mode, closePhone]);

  const connectedChannels = useMemo(() => extractConnectedSocialChannels(connectors), [connectors]);
  const mainAvatarSrc = useMemo(() => {
    const resolved = resolveSidebarAssistantAvatarSrc(avatarSnap.avatarId, assetUrl);
    return resolved || assetUrl("companions/color-xiaoyang/default.webp");
  }, [avatarSnap]);

  const assistantOptions = useMemo<AssistantPhoneIdentityOption[]>(() => {
    if ((phone.previewActive || phone.serverBacked) && phone.assistants.length > 0) {
      return phone.assistants.map((a) => (a.id === "main" && !a.avatarSrc ? { ...a, avatarSrc: mainAvatarSrc } : a));
    }
    const list: AssistantPhoneIdentityOption[] = [
      {
        id: "main",
        name: displayName || "小羊",
        roleLabel: "主助理",
        avatarSrc: mainAvatarSrc,
        roleColor: "#087d84",
        generation: 1,
        connectedChannels,
      },
    ];
    for (const entry of projectBots) {
      const bot = entry.bot;
      if (!bot?.projectId) continue;
      const opt = getBotAvatarOption(bot.avatarId || defaultBotAvatarIdForRole(bot.roleKind, bot.templateId));
      list.push({
        id: bot.projectId,
        name: bot.name || bot.projectId,
        roleLabel: "协作伙伴",
        avatarSrc: assetUrl(opt.asset),
        avatarPlate: opt.plate,
        roleColor: bot.color || "#0284c7",
        generation: 1,
        connectedChannels: [],
      });
    }
    return list;
  }, [
    phone.previewActive,
    phone.serverBacked,
    phone.assistants,
    displayName,
    mainAvatarSrc,
    connectedChannels,
    projectBots,
  ]);

  const currentAssistant = useMemo(
    () => assistantOptions.find((a) => a.id === phone.activeAssistantId) ?? assistantOptions[0]!,
    [assistantOptions, phone.activeAssistantId],
  );

  const effectiveSkin = useMemo(
    () => resolveEffectivePhoneSkin(currentAssistant.id, skinState),
    [currentAssistant.id, skinState],
  );
  const finish = useMemo(
    () => resolveEffectivePhoneCustomization(currentAssistant.id, skinState),
    [currentAssistant.id, skinState],
  );
  const skinCssVars = useMemo(
    () => buildPhoneSkinCssVars(effectiveSkin, isDarkTheme, finish),
    [effectiveSkin, isDarkTheme, finish],
  );

  // Back, Escape and switching assistants abandon a fitting just like Cancel.
  // Do not touch a saved skin or a preview owned by a different surface.
  useLayoutEffect(() => {
    if (route !== "dress" || !phone.open) return;
    const prior = phoneSkinStore.get().tryOnDraft;
    return () => {
      const fit = phoneSkinStore.get();
      if (fit.tryOnTargetAssistantId === currentAssistant.id && fit.tryOnDraft && fit.tryOnDraft !== prior)
        cancelPhoneSkinTryOn();
    };
  }, [currentAssistant.id, phone.open, route]);

  const allThreads = useMemo<AssistantPhoneThread[]>(() => {
    if (phone.previewActive || phone.serverBacked) {
      return phone.threads.filter((t) => t.assistantId === currentAssistant.id);
    }
    return deriveLivePhoneThreadsFromItems(items, currentAssistant.id, currentAssistant.name);
  }, [phone.previewActive, phone.serverBacked, phone.threads, items, currentAssistant]);

  const accounts = useMemo<AssistantPhoneAccount[]>(() => {
    if (phone.previewActive || phone.serverBacked) {
      return phone.accounts.filter((a) => a.assistantId === currentAssistant.id);
    }
    if (currentAssistant.id !== "main") return [];
    return extractSocialPhoneAccounts(connectors, currentAssistant.id, allThreads);
  }, [phone.previewActive, phone.serverBacked, phone.accounts, currentAssistant.id, connectors, allThreads]);

  const visibleThreads = useMemo(() => {
    return allThreads.filter((t) => {
      if (phone.activeAccountId) return threadAccount(t, accounts)?.id === phone.activeAccountId;
      if (phone.activeChannel !== "all" && t.channel !== phone.activeChannel) return false;
      return true;
    });
  }, [allThreads, phone.activeAccountId, phone.activeChannel, accounts]);

  const briefs = usePhoneBriefs(currentAssistant.id);
  const activeBrief = briefKey && briefs.find(b => keyForBrief(b) === briefKey);
  useEffect(() => {
    if (briefKey && !activeBrief && phoneNavigationStore.get().briefKey === briefKey)
      phoneNavigationStore.set({ briefKey: null });
  }, [briefKey, activeBrief]);

  const showMessages = route === "messages" && !partnerOpen && !activeBrief;
  const activeThread = useMemo(
    () => showMessages && phone.activeThreadId ? allThreads.find(t => t.id === phone.activeThreadId) ?? null : null,
    [showMessages, allThreads, phone.activeThreadId],
  );
  const showList = showMessages && !activeThread;
  const rows = useMemo(
    () => phone.open && showList ? mergePhoneInbox(filter, visibleThreads, teaEnabled ? tea : null, briefs) : [],
    [phone.open, showList, filter, visibleThreads, teaEnabled, tea, briefs],
  );
  const generation = currentAssistant.generationUid ?? currentAssistant.generation;
  const workspace = JSON.stringify([server, deviceId, phone.previewActive]);
  const listScrollKey = JSON.stringify([workspace, currentAssistant.id, generation, filter, phone.activeChannel, phone.activeAccountId, "list"]);
  const activeThreadIsoKey = activeThread
    ? makePhoneIsolationKey({
        workspaceId: workspace,
        assistantId: currentAssistant.id,
        assistantGeneration: generation,
        bindingId: activeThread.bindingId,
        bindingVersion: activeThread.bindingVersion,
        threadId: activeThread.id,
      })
    : null;

  useLayoutEffect(() => {
    const el = listScrollRef.current;
    if (!showList || !phone.open || !el) return;
    el.scrollTop = assistantPhoneStore.get().scrollByKey[listScrollKey] ?? 0;
    return () => {
      const settings = settingsStore.get();
      if (settings.server !== server || settings.deviceId !== deviceId) return;
      if (el.isConnected && el.scrollTop !== (assistantPhoneStore.get().scrollByKey[listScrollKey] ?? 0)) {
        saveAssistantPhoneScroll(listScrollKey, el.scrollTop);
      }
    };
  }, [phone.open, listScrollKey, showList, server, deviceId]);
  const unreadById = useMemo(() => {
    const counts: Record<string, number> = Object.create(null);
    for (const t of phone.previewActive || phone.serverBacked ? phone.threads : allThreads)
      counts[t.assistantId] = (counts[t.assistantId] ?? 0) + Math.max(0, t.unreadCount);
    counts[currentAssistant.id] = (counts[currentAssistant.id] ?? 0) + partnerUnread;
    return counts;
  }, [phone.threads, phone.previewActive, phone.serverBacked, allThreads, currentAssistant.id, partnerUnread]);

  const totalUnread = useMemo(() => allThreads.reduce((sum, t) => sum + Math.max(0, t.unreadCount), 0), [allThreads]);
  const onlineCount =
    phone.previewActive && phone.previewOnlineCount !== null
      ? phone.previewOnlineCount
      : countOnlinePhoneAccounts(accounts);

  const liveActivity =
    phone.liveActivity && phone.liveActivity.assistantId === currentAssistant.id && phone.liveActivity.stage !== "idle"
      ? phone.liveActivity
      : null;
  const liveStatusLine = liveActivity
    ? liveStageStatusText(liveActivity) +
      (liveActivity.extraActiveCount ? " (+" + liveActivity.extraActiveCount + ")" : "")
    : alert && partnerUnread
    ? "伙伴新消息 · " + partnerUnread
    : "";
  const isDraftingActiveThread = Boolean(
    liveActivity &&
      liveActivity.stage === "drafting" &&
      activeThread &&
      (!liveActivity.threadId || liveActivity.threadId === activeThread.id),
  );

  // Expressive companion portrait responds to live phone actions (working / yay / default).
  const activeCompanionAvatarSrc = useMemo(() => {
    if (
      currentAssistant.id === "main" &&
      avatarSnap.avatarId === DEFAULT_ASSISTANT_AVATAR_ID &&
      currentAssistant.avatarSrc === mainAvatarSrc &&
      liveActivity
    ) {
      if (liveActivity.stage === "drafting" || liveActivity.stage === "reading" || liveActivity.stage === "sending") {
        return assetUrl("companions/color-xiaoyang/working.webp");
      }
      if (liveActivity.stage === "sent") {
        return assetUrl("companions/color-xiaoyang/yay.webp");
      }
    }
    return currentAssistant.avatarSrc;
  }, [currentAssistant.id, currentAssistant.avatarSrc, liveActivity, avatarSnap.avatarId, mainAvatarSrc]);

  const saveList = useCallback(() => {
    if (listScrollRef.current) saveAssistantPhoneScroll(listScrollKey, listScrollRef.current.scrollTop);
  }, [listScrollKey]);
  const handleOpenThread = useCallback(
    (threadId: string) => {
      saveList();
      openAssistantPhoneThread(threadId);
      if (phone.serverBacked && !phone.previewActive) {
        void markSocialPhoneThreadReadRemote(threadId);
      }
    },
    [saveList, phone.serverBacked, phone.previewActive],
  );

  const sending = useRef(new Set<string>());
  const handleSendQuickReply = useCallback(() => {
    if (!activeThread || !activeThreadIsoKey) return;
    const original = phone.draftsByKey[activeThreadIsoKey] ?? "";
    const draft = original.trim();
    if (!draft || sending.current.has(activeThreadIsoKey)) return;
    if (phone.serverBacked && !phone.previewActive) {
      sending.current.add(activeThreadIsoKey);
      void sendSocialPhoneReplyRemote(activeThread.id, draft)
        .then((res) => {
          const session = settingsStore.get();
          if (session.server !== server || session.deviceId !== deviceId || assistantPhoneStore.get().previewActive)
            return;
          if (res.ok && res.deliveryState === "sent") {
            if (assistantPhoneStore.get().draftsByKey[activeThreadIsoKey] === original)
              updateAssistantPhoneDraft(activeThreadIsoKey, "");
            toast("已发出消息");
          } else if (res.deliveryState === "unverified") {
            if (assistantPhoneStore.get().draftsByKey[activeThreadIsoKey] === original)
              updateAssistantPhoneDraft(activeThreadIsoKey, "");
            toast("发送超时，请稍后核对原渠道", true);
          } else {
            toast(`发送失败：${res.error || "渠道暂不可达"}`, true);
          }
        })
        .finally(() => sending.current.delete(activeThreadIsoKey));
      return;
    }
    if (!phone.previewActive && !isMockServer(server)) {
      toast("连接尚未就绪，消息未发出", true);
      return;
    }
    if (!sendOwnerTakeoverMessage(activeThread.id, draft, { isolationKey: activeThreadIsoKey })) return;
    toast("已发出消息");
  }, [
    activeThread,
    activeThreadIsoKey,
    phone.draftsByKey,
    phone.serverBacked,
    phone.previewActive,
    toast,
    server,
    deviceId,
  ]);

  const handleConfirmPromote = useCallback(() => {
    const preview = phone.promotePreview;
    if (!preview || assistantPhoneStore.get().promotePreview !== preview) return;
    clearPromoteToMainChat();
    if (phone.serverBacked && !phone.previewActive) {
      // The relay appends the excerpt. Sending it as a new user turn would duplicate it.
      void promoteSocialPhoneExcerptRemote(preview.threadId, preview.snippet).then((ok) => {
        if (settingsStore.get().server !== server || settingsStore.get().deviceId !== deviceId) return;
        toast(ok ? "已带入主对话" : "摘录未带入，请稍后重试", !ok);
      });
      return;
    }
    if (phone.previewActive || !isMockServer(server)) {
      toast("当前未连接，摘录未带入主对话", true);
      return;
    }
    const text = `【来自${currentAssistant.name}的手机摘录】\n${preview.snippet}`;
    void sendToAssistant(text).then(
      () => toast("已带入主对话"),
      () => toast("摘录未带入，请稍后重试", true),
    );
  }, [phone.promotePreview, phone.serverBacked, phone.previewActive, currentAssistant.name, server, deviceId, toast]);

  const activeThreadAccount = activeThread ? threadAccount(activeThread, accounts) ?? null : null;

  const phoneContent = (
    <div
      ref={shellRef}
      className={`ap-shell${phone.presenceMode === "auto_preview" ? " is-auto-preview" : ""}${
        liveActivity ? " is-live" : ""
      }`}
      data-testid="assistant-phone-shell"
      data-route={route}
      data-skin={effectiveSkin.id}
      data-texture={effectiveSkin.texture}
      data-finish={finish.frameFinish}
      data-wallpaper={finish.wallpaper}
      data-charm={finish.charm}
      style={skinCssVars}
      onMouseEnter={() => setAssistantPhoneHoverPaused(true)}
      onMouseLeave={() => setAssistantPhoneHoverPaused(false)}
      onPointerDown={() => {
        if (phone.presenceMode === "auto_preview" || phone.presenceMode === "receipt_hold") {
          pinAssistantPhone();
        }
      }}
    >
      <span className="psg-chamfer-glint" aria-hidden />
      <Suspense fallback={null}>
        <Charm charm={finish.charm} size="stage" />
      </Suspense>
      <div className="ap-screen">
        <Suspense fallback={null}>
          <Wallpaper wallpaper={finish.wallpaper} className="ap-wallpaper" />
        </Suspense>
        <RadioPhoneHeader
          assistant={currentAssistant}
          options={assistantOptions}
          live={liveStatusLine}
          online={onlineCount}
          accounts={accounts.length}
          skinName={effectiveSkin.name}
          onClose={closePhone}
          avatar={activeCompanionAvatarSrc}
          onDress={route === "dress" ? undefined : () => openPhone("dress")}
          onBack={backInPhone}
          canReturn={route === "dress" || Boolean(command && !page && !activeThread && !activeBrief)}
        />
        {partnerOpen ? (
          <AssistantPhonePartnerTab />
        ) : route === "sources" ? (
          <AssistantPhoneAccountRoster
            assistantId={currentAssistant.id}
            accounts={accounts}
            focus={sourceFocus ?? undefined}
            activeAccountId={phone.activeAccountId}
            searchQuery={phone.accountSearchQuery}
            onSearchChange={setAssistantPhoneAccountSearch}
            onManage={currentAssistant.id === "main" ? onOpenConnectionsDrawer : undefined}
            onManageSubscriptions={currentAssistant.id === "main" && onOpenManagement
              ? () => onOpenManagement("subscriptions") : undefined}
            onSelectAccount={id => filterInbox(id ? "social" : "all", id)}
          />
        ) : activeBrief ? (
          <PhoneBriefDetail brief={activeBrief} onBack={backInPhone} />
        ) : route === "dress" ? (
          <div className="ap-studio">
            <Suspense fallback={<div className="ap-note">正在展开装扮台…</div>}>
              <PhoneDressUpStudio
                key={currentAssistant.id}
                assistantId={currentAssistant.id}
                assistantName={currentAssistant.name}
                avatarSrc={currentAssistant.avatarSrc}
                isDark={isDarkTheme}
                compact
                onDone={() => { if (!backInPhone()) openPhone("messages"); }}
              />
            </Suspense>
          </div>
        ) : null}
        {showMessages && (
          <div className="ap-body">
            {showList && (
              <>
                <PhoneInboxFilters
                  filter={filter}
                  partners={teaEnabled}
                  accountName={phone.activeAccountId
                    ? accounts.find(a => a.id === phone.activeAccountId)?.displayName || "账号不可用" : undefined}
                  onFilter={filterInbox}
                />
                <div className="ap-list-pane" ref={listScrollRef}>
                  <RadioPhoneInbox
                    rows={rows}
                    filter={filter}
                    name={currentAssistant.name}
                    onRead={handleOpenThread}
                    onBrief={key => { saveList(); openPhoneBrief(key); }}
                    onPartner={id => { saveList(); openPartnerPage({ kind: "room", id, from: "messages" }); }}
                    liveThread={liveActivity?.threadId}
                    liveStatus={liveStatusLine}
                  />
                </div>
              </>
            )}
            {activeThread ? (
              <AssistantPhoneThreadPane
                thread={activeThread}
                currentAssistant={currentAssistant}
                assistantActiveAvatarSrc={activeCompanionAvatarSrc}
                activeThreadAccount={activeThreadAccount}
                activeThreadIsoKey={activeThreadIsoKey}
                phone={phone}
                isDrafting={isDraftingActiveThread}
                threadScrollRef={threadScrollRef}
                onSendTakeover={handleSendQuickReply}
                onConfirmPromote={handleConfirmPromote}
              />
            ) : null}
          </div>
        )}
        {!page && !activeThread && !activeBrief && route !== "dress" && (
          <PhoneNavigationBar route={route} partners={teaEnabled} unread={totalUnread + partnerUnread} />
        )}

        <div className="ap-home-bar" aria-hidden="true">
          <span className="ap-home-pill" />
        </div>
      </div>
    </div>
  );

  return (
    <>
      {!phone.open && (
        <AssistantPartyRail
          assistants={assistantOptions}
          activeAssistantId={currentAssistant.id}
          onSelect={id => openPhone("messages", id)}
          unreadById={unreadById}
          liveAssistantId={phone.liveActivity?.assistantId}
          activeAvatarSrc={activeCompanionAvatarSrc}
        />
      )}
      {!phone.open && alert && (
        <span key={alert.id} className="ap-arrival" role="status">
          伙伴 · {partnerUnread} 条未读
        </span>
      )}

      {layout.mode === "docked" ? (
        <aside
          className="ap-dock"
          style={{ width: `${layout.phoneWidth}px` }}
          aria-label={`${currentAssistant.name}的手机`}
          data-testid="assistant-phone-dock"
        >
          {phoneContent}
        </aside>
      ) : null}

      {layout.mode === "modal" ? (
        <PocketModal
          open={phone.open}
          onOpenChange={(next) => {
            if (!next && !backInPhone()) {
              if (activeThread) openAssistantPhoneThread(null);
              else closePhone();
            }
          }}
          title={`${currentAssistant.name}的手机`}
          hideHeader
          width={layout.phoneWidth}
          overlayClassName="ap-modal-overlay"
          className="ap-modal-sheet"
        >
          {phoneContent}
        </PocketModal>
      ) : null}

      <AssistantPhoneImageLightbox image={phone.lightboxImage} onClose={() => setAssistantPhoneLightboxImage(null)} />
    </>
  );
});
