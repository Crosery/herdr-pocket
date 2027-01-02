/** One receiver for the current assistant, with isolated drafts and a shared partner directory. */
import { lazy, Suspense, memo, useCallback, useEffect, useMemo, useRef, useLayoutEffect, useState } from "react";
import { assistantStore, useTeaHouseEnabled } from "../lib/assistant";
import { DEFAULT_ASSISTANT_AVATAR_ID } from "../lib/assistantAvatarStore";
import { usePhoneIdentities } from "./usePhoneIdentities";
import { PhoneTeamHubPane } from "./PhoneTeamHubPane";
import { usePhoneTeam } from "../lib/phoneTeamClient";
import { assetUrl } from "../lib/bridge";
import { isMockServer } from "../lib/mock";
import {
  ASSISTANT_PHONE_RECEIPT_HOLD_MS,
  applyAssistantPhonePreviewSeed,
  assistantPhoneStore,
  clearAssistantPhonePreviewSeed,
  completeAssistantPhoneReceiptHold,
  countOnlinePhoneAccounts,
  deriveLivePhoneThreadsFromItems,
  extractSocialPhoneAccounts,
  getAssistantPhoneTraces,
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
  toggleAssistantPhoneTakeover,
  updateAssistantPhoneDraft,
  type AssistantPhoneAccount,
  type AssistantPhoneLayout,
  type AssistantPhonePreviewSeed,
} from "../lib/assistantPhoneState";
import {
  isPhoneInputActivelyComposing,
  loadSocialPhoneState,
  sendSocialPhoneReplyRemote,
  toggleSocialPhoneTakeoverRemote,
  trackPhoneComposition,
} from "../lib/assistantPhoneClient";
import {
  buildPhoneSkinCssVars,
  usesStandardPhoneFinish,
  cancelPhoneSkinTryOn,
  phoneSkinStore,
  resolveEffectivePhoneCustomization,
  resolveEffectivePhoneSkin,
} from "../lib/phoneSkinStore";
import { settingsStore } from "../lib/store";
import { assistantPhoneRooms, phoneReplyAccess, uniquePhoneThread } from "../lib/phoneReplyAccess";
import { phoneSyncEpoch, phoneSyncStore } from "../lib/phoneSyncState";
import {
  backInPhone,
  filterInbox,
  openPhoneBrief,
  openInternalRoom,
  openPhone,
  openPhoneSettingsPage,
  openPartnerPage,
  showAssistantPhone,
  resumePhoneInbox,
  startPhoneSourceSetup,
  phoneNavigationStore,
} from "../lib/phoneNavigation";
import { consumePendingTeaOpenRoom, ensureTeaHouseStarted, getTotalTeaUnread, teaHouseStore } from "../lib/teaHouse";
import { AssistantPartyRail } from "./AssistantPartyRail";
import { briefKey as keyForBrief, mergePhoneInbox, threadAccount } from "../lib/phoneInbox";
import { AssistantPhoneConfigSubPage } from "./AssistantPhoneConfigSubPages";
import { AssistantPhoneJournalTab, PhoneBriefDetail, usePhoneBriefs } from "./AssistantPhoneJournalTab";
import { AssistantPhoneMemoryTab } from "./AssistantPhoneMemoryTab";
import { AssistantPhonePartnerTab } from "./AssistantPhonePartnerTab";
import { AssistantPhoneSettingsTab } from "./AssistantPhoneSettingsTab";
import { PhoneDirectorySwitch, PhoneNavigationBar, PhonePartnerStart } from "./PhoneNavigationBar";
import "../styles/phone-os-hardware.css";
import {
  AssistantPhoneAccountRoster,
  AssistantPhoneImageLightbox,
  type PhoneSourceSetup,
} from "./AssistantPhoneAccountRoster";
import { AssistantPhoneThreadPane } from "./AssistantPhoneThreadPane";
import { PocketModal, useToast } from "./PocketUI";
import { attachPhoneSheetHost } from "./phonePartnerSheets";
import { usePhoneMotion } from "./usePhoneMotion";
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
  onDismiss?: () => void;
  onOpenAdvancedMemories?: (ctx?: { assistantId?: string; assistantName?: string; memoId?: string }) => void;
}

export const AssistantPhoneSurface = memo(function AssistantPhoneSurface({
  layout,
  onDismiss,
  onOpenAdvancedMemories,
}: AssistantPhoneSurfaceProps) {
  const toast = useToast();
  const phone = assistantPhoneStore.use((s) => s);
  const skinState = phoneSkinStore.use((s) => s);
  const server = settingsStore.use((s) => s.server);
  const deviceId = settingsStore.use((s) => s.deviceId);
  const themeChoice = settingsStore.use((s) => s.theme);
  const isDarkTheme =
    themeChoice === "dark" ||
    (themeChoice === "system" && typeof document !== "undefined" && document.documentElement.dataset.theme === "dark");
  const items = assistantStore.use((s) => s.items);
  const { currentAssistant, assistantOptions, avatarSnap, mainAvatarSrc, connectors } = usePhoneIdentities(phone);
  const team = usePhoneTeam(currentAssistant, assistantOptions, phone.open);
  const teaAvailable = useTeaHouseEnabled();
  const teaEnabled = teaAvailable && currentAssistant.id === "main";
  const tea = teaHouseStore.use((s) => s);
  const navigation = phoneNavigationStore.use((s) => s);
  const { route, settingsPage, page, command, sourceFocus, filter, briefKey, teamRoom } = navigation;
  const activeSettingsSubPage = route === "settings" && currentAssistant.id === "main" ? settingsPage : null;
  const partnerOpen = teaEnabled && (route === "partners" || page !== null);
  const mainPartnerUnread = teaAvailable && tea.ready && !tea.vaultLocked ? getTotalTeaUnread(tea) : 0;
  const partnerUnread = teaEnabled ? mainPartnerUnread : 0;
  const alert = teaEnabled && !tea.vaultLocked ? tea.latestIncomingAlert : null;
  useEffect(trackPhoneComposition, []);
  useEffect(() => {
    if (teaEnabled || (teaAvailable && tea.pendingOpenRoomId))
      void ensureTeaHouseStarted().catch(() => {
        /* reported by the partner view */
      });
  }, [teaEnabled, teaAvailable, tea.pendingOpenRoomId, server]);
  useEffect(() => {
    if (!teaEnabled && (page || filter === "partners")) filterInbox("all");
  }, [teaEnabled, route, page, filter]);
  useEffect(() => {
    if (!phone.open || !teaEnabled || !teaAvailable || !tea.ready || tea.vaultLocked || !tea.pendingOpenRoomId) return;
    // Only navigate inside the phone when the user already explicitly opened the main phone;
    // external invite acceptance / alert clicks stay in the standalone Partners drawer.
    const id = consumePendingTeaOpenRoom();
    if (id) openPartnerPage({ kind: "room", id, from: "partners" });
  }, [phone.open, teaEnabled, teaAvailable, tea.ready, tea.vaultLocked, tea.pendingOpenRoomId]);
  const [switching, setSwitching] = useState(false);
  const [localSetup, setSourceSetup] = useState<PhoneSourceSetup | null>(null);
  const sourceSetup = command?.setup
    ? (command.setup === "accounts" ? "connection" : "subscription")
    : localSetup;
  const detail = Boolean(page || briefKey || teamRoom || phone.activeThreadId || sourceSetup || activeSettingsSubPage);
  const { shell: shellRef, attach, remember, depart } = usePhoneMotion({
    key: JSON.stringify([route, activeSettingsSubPage, page?.kind, detail, switching, phone.lightboxImage != null]),
    depth: switching || phone.lightboxImage ? 3 : route === "dress" || route === "sources" || Boolean(activeSettingsSubPage) ? 2 : Number(detail),
    index: ["messages", "contacts", "journal", "memo", "settings"].indexOf(route === "partners" ? "contacts" : route),
  }, phone.open);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const memoBackHandlerRef = useRef<(() => boolean) | null>(null);
  const handleRegisterMemoBack = useCallback((fn: (() => boolean) | null) => {
    memoBackHandlerRef.current = fn;
  }, []);
  const handlePhoneBack = useCallback(() => {
    if (route === "memo" && memoBackHandlerRef.current?.()) return;
    if (route === "sources" && !navigation.command) {
      openPhone("settings");
      return;
    }
    backInPhone();
  }, [route, navigation.command]);
  const threadScrollRef = useRef<HTMLDivElement | null>(null);
  const wasOpenRef = useRef(phone.open);
  const focusWasInsideRef = useRef(false);
  const openedFromEar = useRef(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [memoEditing, setMemoEditing] = useState(false);
  useEffect(() => { if (route !== "memo") setMemoEditing(false); }, [route]);

  // Opt-in visual QA preview injection (no fake data in production).
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.__ATMAMIS_PHONE_PREVIEW__) applyAssistantPhonePreviewSeed(window.__ATMAMIS_PHONE_PREVIEW__);
    window.__atmamisApplyPhonePreview = (seed) => (seed ? applyAssistantPhonePreviewSeed(seed) : clearAssistantPhonePreviewSeed());
    return () => { delete window.__atmamisApplyPhonePreview; };
  }, []);
  useEffect(() => {
    if (!server || isMockServer(server) || phone.previewActive) return;
    void loadSocialPhoneState();
  }, [server, deviceId, phone.previewActive, phone.open, phone.activeAssistantId]);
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

  useLayoutEffect(() => {
    if (!wasOpenRef.current && phone.open) {
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      returnFocusRef.current = !openedFromEar.current && active && !shellRef.current?.contains(active) ? active : null;
    }
    if (wasOpenRef.current && !phone.open) {
      const st = assistantPhoneStore.get();
      const targetTrigger = !openedFromEar.current ? returnFocusRef.current : null;
      const returningToEar = openedFromEar.current && document.activeElement === document.body;
      if (st.lastCloseWasManual && (focusWasInsideRef.current || returningToEar || Boolean(targetTrigger))) {
        queueMicrotask(() => {
          if (assistantPhoneStore.get().open || document.activeElement !== document.body) return;
          if (targetTrigger && targetTrigger.isConnected && targetTrigger.getClientRects().length && !targetTrigger.closest("[inert]")) {
            targetTrigger.focus({ preventScroll: true });
            return;
          }
          const ears = document.querySelectorAll<HTMLElement>('[data-testid="assistant-phone-ear"]');
          Array.from(ears).find(ear => ear.getClientRects().length && !ear.closest("[inert]"))?.focus({ preventScroll: true });
        });
      }
      openedFromEar.current = false;
      focusWasInsideRef.current = false;
      returnFocusRef.current = null;
    }
    wasOpenRef.current = phone.open;
  }, [phone.open]);

  // Pinned phones only lose the transient receipt, never the owner’s current route or active typing.
  useEffect(() => {
    if (phone.hoverPaused || (phone.presenceMode !== "receipt_hold" && !isPhoneReceipt(phone.liveActivity))) return;
    const timer = window.setTimeout(
      () => completeAssistantPhoneReceiptHold({ phoneInputActive: isPhoneInputActivelyComposing() }),
      ASSISTANT_PHONE_RECEIPT_HOLD_MS,
    );
    return () => window.clearTimeout(timer);
  }, [phone.presenceMode, phone.hoverPaused, phone.liveActivity]);

  const closePhone = useCallback(() => {
    depart();
    if (onDismiss) onDismiss();
    else setAssistantPhoneOpen(false, "manual");
  }, [depart, onDismiss]);

  useLayoutEffect(() => setSourceSetup(null), [phone.open, phone.activeAssistantId, route, sourceFocus, command, server, deviceId]);
  useLayoutEffect(() => setSwitching(false), [phone.open, phone.activeAssistantId, navigation, server, deviceId]);
  const dismissLocalPage = useCallback(() => {
    if (switching) setSwitching(false);
    else if (assistantPhoneStore.get().lightboxImage) setAssistantPhoneLightboxImage(null);
    else if (localSetup) setSourceSetup(null);
    else return false;
    return true;
  }, [switching, localSetup]);

  // Escape closes the topmost page before leaving the phone.
  useEffect(() => {
    if (!phone.open || layout.mode === "modal") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || document.querySelector('[role="dialog"]'))
        return;
      const st = assistantPhoneStore.get();
      if (dismissLocalPage() || backInPhone()) {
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
  }, [phone.open, layout.mode, closePhone, dismissLocalPage]);

  const standard = usesStandardPhoneFinish(currentAssistant.id, skinState);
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

  const { allThreads, ambiguous } = useMemo(() => {
    if (phone.previewActive || phone.serverBacked || (isMockServer(server) && phone.threads.length))
      return assistantPhoneRooms(phone.threads, currentAssistant.id);
    return { allThreads: deriveLivePhoneThreadsFromItems(items, currentAssistant.id, currentAssistant.name), ambiguous: null };
  }, [phone.previewActive, phone.serverBacked, phone.threads, items, currentAssistant, server]);

  // Once a selection is ambiguous, require a fresh tap even if a later sync
  // leaves just one of those bindings behind.
  useLayoutEffect(() => {
    if (!phone.activeThreadId || !ambiguous?.has(phone.activeThreadId)) return;
    const live = assistantPhoneStore.get();
    if (live.threads === phone.threads && live.activeAssistantId === currentAssistant.id &&
        live.activeThreadId === phone.activeThreadId) openAssistantPhoneThread(null);
  }, [ambiguous, phone.threads, phone.activeThreadId, currentAssistant.id]);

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

  const showMessages = route === "messages" && !partnerOpen && !activeBrief && !teamRoom;
  const activeThread = useMemo(
    () => showMessages && phone.activeThreadId ? uniquePhoneThread(allThreads, phone.activeThreadId) ?? null : null,
    [showMessages, allThreads, phone.activeThreadId],
  );
  const showList = showMessages && !activeThread;
  const rows = useMemo(
    () => phone.open && showList ? mergePhoneInbox(filter, visibleThreads, teaEnabled ? tea : null, filter === "updates" ? briefs : [], team.rooms, team.self) : [],
    [phone.open, showList, filter, visibleThreads, teaEnabled, tea, briefs, team.rooms, team.self],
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
        connectorId: activeThread.connectorId,
        bindingVersion: activeThread.bindingVersion,
        threadId: activeThread.id,
      })
    : null;

  useLayoutEffect(() => {
    const el = listScrollRef.current;
    if (!showList || !phone.open || !el) return;
    let position = assistantPhoneStore.get().scrollByKey[listScrollKey] ?? 0;
    el.scrollTop = position;
    const remember = () => { if (el.clientHeight) position = el.scrollTop; };
    el.addEventListener("scroll", remember, { passive: true });
    return () => {
      const settings = settingsStore.get();
      el.removeEventListener("scroll", remember);
      if (settings.server !== server || settings.deviceId !== deviceId) return;
      remember();
      if (position !== (assistantPhoneStore.get().scrollByKey[listScrollKey] ?? 0)) {
        saveAssistantPhoneScroll(listScrollKey, position);
      }
    };
  }, [phone.open, listScrollKey, showList, server, deviceId]);
  const unreadById = useMemo(() => {
    const counts: Record<string, number> = Object.create(null);
    for (const t of phone.previewActive || phone.serverBacked ? phone.threads : allThreads)
      counts[t.assistantId] = (counts[t.assistantId] ?? 0) + Math.max(0, t.unreadCount);
    for (const [id, count] of Object.entries(team.unreadById))
      counts[id] = (counts[id] ?? 0) + Math.max(0, count);
    if (mainPartnerUnread) counts.main = (counts.main ?? 0) + mainPartnerUnread;
    return counts;
  }, [phone.threads, phone.previewActive, phone.serverBacked, allThreads, mainPartnerUnread, team.unreadById]);

  const totalUnread = useMemo(() => allThreads.reduce((sum, t) => sum + Math.max(0, t.unreadCount), 0), [allThreads]);
  const onlineCount =
    phone.previewActive && phone.previewOnlineCount !== null
      ? phone.previewOnlineCount
      : countOnlinePhoneAccounts(accounts);

  const assistantTraces = useMemo(
    () => getAssistantPhoneTraces(phone, currentAssistant.id),
    [phone.runningOps, phone.recentTracesByAssistant, currentAssistant.id],
  );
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
    },
    [saveList],
  );

  const sending = useRef(new Set<string>());
  const [busyRooms, setBusyRooms] = useState<ReadonlySet<string>>(sending.current);
  const markBusy = useCallback((key: string, busy: boolean) => {
    const next = new Set(sending.current);
    if (busy) next.add(key);
    else next.delete(key);
    sending.current = next;
    setBusyRooms(next);
  }, []);
  const sync = phoneSyncStore.use(s => s);
  const epoch = phoneSyncEpoch();
  const mode = isMockServer(server) ? "demo" : server && deviceId ? "live" : "offline";
  const reply = phoneReplyAccess(phone, activeThread, currentAssistant, mode, sync.phase);
  const handoff = activeThread?.takenOver
    ? phoneReplyAccess(phone, activeThread, currentAssistant, mode, sync.phase, "handoff")
    : "readonly";
  const canAct = useCallback((action: "reply" | "handoff") => {
    // A sync or account switch may have landed before the old button unmounts.
    const session = settingsStore.get();
    const live = assistantPhoneStore.get();
    const required = action === "handoff" ? handoff : reply;
    return required !== "readonly" && activeThreadIsoKey && !sending.current.has(activeThreadIsoKey) &&
      session.server === server && session.deviceId === deviceId && epoch === phoneSyncEpoch() &&
      sync === phoneSyncStore.get() && navigation === phoneNavigationStore.get() &&
      phoneReplyAccess(live, activeThread, currentAssistant, mode, sync.phase, action) === required;
  }, [reply, handoff, activeThread, activeThreadIsoKey, currentAssistant, mode, sync, navigation, server, deviceId, epoch]);
  const handBack = useCallback(() => {
    if (!activeThread?.takenOver || !activeThreadIsoKey || !canAct("handoff")) return;
    if (handoff === "local") {
      toggleAssistantPhoneTakeover(activeThread.id, false);
      return;
    }
    markBusy(activeThreadIsoKey, true);
    void toggleSocialPhoneTakeoverRemote(activeThread.id, false)
      .then(ok => {
        if (!ok && phoneSyncEpoch() === epoch && assistantPhoneStore.get().activeThreadId === activeThread.id)
          toast("未能交回助理，请稍后重试", true);
      })
      .finally(() => markBusy(activeThreadIsoKey, false));
  }, [activeThread, activeThreadIsoKey, handoff, canAct, markBusy, epoch, toast]);
  const [takeOverOnSend, setTakeOverOnSend] = useState(false);
  const handleSendQuickReply = useCallback(() => {
    if (!activeThread || !activeThreadIsoKey || !canAct("reply")) return;
    const original = phone.draftsByKey[activeThreadIsoKey] ?? "";
    const draft = original.trim();
    if (!draft || assistantPhoneStore.get().draftsByKey[activeThreadIsoKey] !== original) return;
    if (reply === "remote") {
      markBusy(activeThreadIsoKey, true);
      void sendSocialPhoneReplyRemote(activeThread.id, draft, { takeOver: takeOverOnSend })
        .then((res) => {
          const session = settingsStore.get();
          if (session.server !== server || session.deviceId !== deviceId || assistantPhoneStore.get().previewActive) return;
          if (res.ok && res.deliveryState === "sent") {
            if (assistantPhoneStore.get().draftsByKey[activeThreadIsoKey] === original) updateAssistantPhoneDraft(activeThreadIsoKey, "");
            toast(takeOverOnSend ? "已发出消息并接管该会话" : "已发出消息");
          } else if (res.deliveryState === "unverified") {
            if (assistantPhoneStore.get().draftsByKey[activeThreadIsoKey] === original) updateAssistantPhoneDraft(activeThreadIsoKey, "");
            toast("发送超时，请稍后核对原渠道", true);
          } else {
            toast(`发送失败：${res.error || "渠道暂不可达"}`, true);
          }
        })
        .finally(() => markBusy(activeThreadIsoKey, false));
      return;
    }
    if (!sendOwnerTakeoverMessage(activeThread.id, draft, { isolationKey: activeThreadIsoKey })) return;
    toast("已发出消息");
  }, [activeThread, activeThreadIsoKey, phone.draftsByKey, canAct, markBusy, reply, takeOverOnSend, toast, server, deviceId]);

  const activeThreadAccount = activeThread ? threadAccount(activeThread, accounts) ?? null : null;

  const showSwitcher = switching && assistantOptions.length > 1;
  const phoneContent = (
    <div
      ref={attach}
      className={`ap-shell${phone.presenceMode === "auto_preview" ? " is-auto-preview" : ""}${
        liveActivity ? " is-live" : ""
      }`}
      data-testid="assistant-phone-shell"
      data-route={route}
      data-standard={standard || undefined}
      data-skin={standard ? "standard" : effectiveSkin.id}
      data-texture={effectiveSkin.texture}
      data-finish={finish.frameFinish}
      data-wallpaper={finish.wallpaper}
      data-charm={finish.charm}
      style={standard ? undefined : skinCssVars}
      onMouseEnter={() => setAssistantPhoneHoverPaused(true)}
      onMouseLeave={() => setAssistantPhoneHoverPaused(false)}
      onPointerDown={() => {
        if (phone.presenceMode === "auto_preview" || phone.presenceMode === "receipt_hold") {
          pinAssistantPhone();
        }
      }}
      onFocusCapture={() => {
        if (phone.presenceMode === "auto_preview" || phone.presenceMode === "receipt_hold") {
          pinAssistantPhone();
        }
      }}
    >
      <span className="psg-chamfer-glint" aria-hidden />
      <Suspense fallback={null}>
        <Charm charm={finish.charm} size="stage" />
      </Suspense>
      <div className="ap-screen" ref={attachPhoneSheetHost}>
        <Suspense fallback={null}>
          {standard
            ? <div className="ap-wallpaper ap-glass-reflection" aria-hidden />
            : <Wallpaper wallpaper={finish.wallpaper} className="ap-wallpaper" />}
        </Suspense>
        {!(route === "memo" && memoEditing && !showSwitcher && !phone.lightboxImage) && (
          <RadioPhoneHeader
            assistant={currentAssistant}
            options={assistantOptions}
            unreadById={unreadById}
            switching={showSwitcher}
            onSwitch={setSwitching}
            live={liveStatusLine}
            online={onlineCount}
            accounts={accounts.length}
            skinName={standard ? "原生默认" : effectiveSkin.name}
            e2eeReady={teaEnabled && tea.ready && !tea.vaultLocked}
            onClose={closePhone}
            avatar={activeCompanionAvatarSrc}
            onIslandClick={
              liveActivity?.threadId
                ? () => { openPhone("messages"); openAssistantPhoneThread(liveActivity.threadId!); }
                : alert && partnerUnread ? () => openPhone("partners") : undefined
            }
            onBack={handlePhoneBack}
            canReturn={!sourceSetup && !phone.lightboxImage && !(route === "memo" && memoEditing) && (Boolean(teamRoom) || route === "dress" || route === "sources" || Boolean(command && !page && !activeThread && !activeBrief))}
          />
        )}
        {!showSwitcher && phone.lightboxImage && (
          <AssistantPhoneImageLightbox image={phone.lightboxImage} onClose={() => setAssistantPhoneLightboxImage(null)} />
        )}
        <div className="ap-route-content" hidden={showSwitcher || Boolean(phone.lightboxImage)}>
          {!page && !teamRoom && (route === "contacts" || route === "partners") &&
            <PhoneDirectorySwitch partners={route === "partners"} />}
          {teamRoom || route === "contacts" ? (
            <PhoneTeamHubPane team={team} roomId={teamRoom} onOpenRoom={openInternalRoom} onBack={backInPhone} />
          ) : partnerOpen ? (
            <AssistantPhonePartnerTab />
          ) : route === "partners" ? (
            <PhonePartnerStart main={currentAssistant.id === "main"} />
          ) : route === "memo" ? (
            <AssistantPhoneMemoryTab
              key={`${currentAssistant.id}:${currentAssistant.generationUid ?? ""}`}
              assistantId={currentAssistant.id}
              assistantName={currentAssistant.name}
              generationUid={currentAssistant.generationUid}
              onRegisterBackHandler={handleRegisterMemoBack}
              onOpenAdvancedMemories={onOpenAdvancedMemories}
              onEditingModeChange={setMemoEditing}
            />
          ) : route === "journal" ? (
            <AssistantPhoneJournalTab
              assistantId={currentAssistant.id}
              assistantName={currentAssistant.name}
              assistantGeneration={generation}
              assistantAvatarSrc={activeCompanionAvatarSrc}
            />
          ) : route === "settings" ? (
            activeSettingsSubPage ? (
              <AssistantPhoneConfigSubPage
                subPage={activeSettingsSubPage}
                onNavigate={(next) => openPhoneSettingsPage(next, "main")}
                onBack={() => openPhoneSettingsPage(null, "main")}
              />
            ) : (
              <AssistantPhoneSettingsTab
                assistant={currentAssistant}
                avatarSrc={activeCompanionAvatarSrc}
                skinName={standard ? "原生默认" : effectiveSkin.name}
                onlineAccounts={onlineCount}
                totalAccounts={accounts.length}
              />
            )
          ) : route === "sources" ? (
            <AssistantPhoneAccountRoster
              key={JSON.stringify([workspace, currentAssistant.id, generation])}
              assistantName={currentAssistant.name}
              assistantId={currentAssistant.id}
              accounts={accounts}
              focus={sourceFocus ?? undefined}
              setup={sourceSetup}
              onSetup={command?.setup ? () => backInPhone() : setSourceSetup}
              onOpenMainSetup={() => startPhoneSourceSetup("accounts")}
              activeAccountId={phone.activeAccountId}
              searchQuery={phone.accountSearchQuery}
              onSearchChange={setAssistantPhoneAccountSearch}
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
                  {filter === "updates" ? (
                    <AssistantPhoneJournalTab assistantId={currentAssistant.id} assistantName={currentAssistant.name} assistantGeneration={generation} />
                  ) : (
                    <div className="ap-list-pane" ref={listScrollRef}>
                      <RadioPhoneInbox
                        rows={rows}
                        assistantId={currentAssistant.id}
                        accounts={phone.activeAccountId
                          ? accounts.filter(account => account.id === phone.activeAccountId)
                          : accounts}
                        filter={filter}
                        name={currentAssistant.name}
                        onRead={handleOpenThread}
                        teamAvatar={team.avatar}
                        onTeam={id => { saveList(); openInternalRoom(id); }}
                        onBrief={key => { saveList(); openPhoneBrief(key); }}
                        onPartner={id => { saveList(); openPartnerPage({ kind: "room", id, from: "messages" }); }}
                        liveThread={liveActivity?.threadId}
                        liveStatus={liveStatusLine}
                        traces={assistantTraces}
                      />
                    </div>
                  )}
                </>
              )}
              {activeThread ? (
                <AssistantPhoneThreadPane key={activeThreadIsoKey ?? activeThread.id}
                  thread={activeThread}
                  currentAssistant={currentAssistant}
                  assistantActiveAvatarSrc={activeCompanionAvatarSrc}
                  activeThreadAccount={activeThreadAccount}
                  activeThreadIsoKey={activeThreadIsoKey}
                  phone={phone}
                  isDrafting={isDraftingActiveThread}
                  threadScrollRef={threadScrollRef}
                  onSendTakeover={reply === "readonly" ? undefined : handleSendQuickReply}
                  onHandoff={handoff === "readonly" ? undefined : handBack}
                  takeOverOnSend={takeOverOnSend}
                  onTakeOverOnSendChange={reply === "remote" ? setTakeOverOnSend : undefined}
                  busy={Boolean(activeThreadIsoKey && busyRooms.has(activeThreadIsoKey))}
                />
              ) : null}
            </div>
          )}
        </div>
        {!showSwitcher && !phone.lightboxImage && !sourceSetup && !page && !teamRoom && !activeThread && !activeBrief && !activeSettingsSubPage && route !== "dress" && route !== "sources" && !memoEditing && (
          <PhoneNavigationBar route={route} unread={totalUnread + partnerUnread + team.unread} partners />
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
          onSelect={(id, button) => {
            openedFromEar.current = true;
            remember(button);
            resumePhoneInbox(id);
          }}
          unreadById={unreadById}
          liveAssistantId={phone.liveActivity?.assistantId}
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
            if (!next && !dismissLocalPage() && !backInPhone()) {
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

    </>
  );
});
