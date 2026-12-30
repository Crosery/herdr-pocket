import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Activity, Contact, Paintbrush, RadioTower, Smartphone, Users } from "lucide-react";
import { useTeaHouseEnabled } from "../lib/assistant";
import { assistantPhoneStore, setAssistantPhoneOpen } from "../lib/assistantPhoneState";
import { companionTourSteps, type CompanionTourStep } from "../lib/assistantOnboardingFlow";
import { guardPhoneTourPress, snapshotPhoneTour } from "../lib/companionTourState";
import { openPhone, phoneNavigationStore } from "../lib/phoneNavigation";
import { cancelPhoneSkinTryOn, phoneSkinStore } from "../lib/phoneSkinStore";
import { settingsStore } from "../lib/store";
import { teaHouseStore } from "../lib/teaHouse";
import { shellStore } from "../shell/shellStore";
import { overlayStore } from "./PocketUI";
import { queryVisibleTarget, TutorialCoach, type ResolvedStepView } from "./TutorialCoach";

const ear = '[data-tour="companion-ear"]';
const switchTrigger = '[data-testid="phone-switch-trigger"]';
const switchBack = '[data-testid="phone-switch-back"]';
const island = '[data-testid="assistant-phone-island"]';
const contactsTab = '[data-testid="assistant-phone-tab-contacts"]';
const partnerTab = '[data-testid="assistant-phone-tab-partners"]';
const contact = '[data-testid="phone-contact-row"]';
const profile = '[data-testid="phone-peer-profile"] .ap-ticket';
const sourcesTab = '[data-testid="assistant-phone-tab-sources"]';
const sourceHub = '[data-testid="phone-source-hub"]';
const skinButton = '[data-testid="assistant-phone-skin-btn"]';
const preset = '[data-testid^="dressup-skin-"]:not(.is-selected)';
const cancel = '[data-testid="dressup-cancel-btn"]';
const collapse = '[data-testid="assistant-phone-collapse-btn"]';
const shell = '[data-testid="assistant-phone-shell"]';

function setMobileTab(tab: string) {
  window.dispatchEvent(new CustomEvent("pocket:tour-command", { detail: { action: "setMobileTab", tab } }));
}

/** Hiding the rail's phone temporarily must go straight to collapsed without flashing open first. */
function presentRail() {
  phoneNavigationStore.set({ route: "messages", page: null, sourceFocus: null, briefKey: null, teamRoom: null, dressing: null, command: null });
  setAssistantPhoneOpen(false, "auto");
}

interface PhoneTourProps {
  mode: "auto" | "replay";
  mobileLayout?: boolean;
  mobileTab?: string;
  onComplete: () => void;
  onSkip: () => void;
}

export function CompanionPhoneTour({ mode, mobileLayout = false, mobileTab = "assistant", onComplete, onSkip }: PhoneTourProps) {
  const [step, setStep] = useState<CompanionTourStep>("open");
  const [rail, setRail] = useState({ available: false, teammate: false, choosing: false });
  const [fitting, setFitting] = useState<"ready" | "preview" | "cancelled">("ready");
  const phone = assistantPhoneStore.use(s => s);
  const nav = phoneNavigationStore.use(s => s);
  const partnersEnabled = useTeaHouseEnabled();
  const ready = teaHouseStore.use(s => s.ready && !s.vaultLocked && !s.isDemoMode && !!s.identity &&
    s.peers.some(p => p.peerIdentityId !== s.identity?.identityId));
  const entry = useRef({ mobileLayout, mobileTab });
  const server = settingsStore.use(s => s.server);
  const initialServer = useRef(server);

  useLayoutEffect(() => {
    const wasOpen = assistantPhoneStore.get().open;
    const start = snapshotPhoneTour(assistantPhoneStore.get(), phoneSkinStore.get(), settingsStore.get().server);
    const navigation = phoneNavigationStore.get();
    const { workbenchMode, returnToAssistantFromAgent } = shellStore.get();
    const { mobileLayout: narrow, mobileTab: tab } = entry.current;
    const focus = document.activeElement;
    overlayStore.set(s => ({ open: s.open + 1 }));
    if (narrow && tab !== "assistant") setMobileTab("assistant");
    else if (!narrow && workbenchMode !== "assistant") shellStore.set({ workbenchMode: "assistant" });
    cancelPhoneSkinTryOn();
    presentRail();
    return () => {
      overlayStore.set(s => ({ open: Math.max(0, s.open - 1) }));
      const restore = start.restore(assistantPhoneStore.get(), settingsStore.get().server);
      if (!restore) return;
      phoneSkinStore.set(start.tryOn);
      phoneNavigationStore.set(navigation);
      assistantPhoneStore.set(wasOpen ? restore : { ...restore, open: false, presenceMode: "collapsed" });
      if (narrow && tab !== "assistant") setMobileTab(tab);
      else if (!narrow) shellStore.set({ workbenchMode, returnToAssistantFromAgent });
      if (focus instanceof HTMLElement && focus.isConnected) focus.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    if (server !== initialServer.current || mobileLayout !== entry.current.mobileLayout) onSkip();
  }, [server, mobileLayout, onSkip]);

  // There is exactly one entry outside the phone. Only offer the identity
  // walkthrough after a real chooser becomes available inside the phone.
  useLayoutEffect(() => {
    const scan = () => {
      const entryVisible = !!queryVisibleTarget([ear]);
      const hasChooser = !!queryVisibleTarget([switchTrigger]);
      const choosing = !!queryVisibleTarget([switchBack]);
      setRail(prev => {
        const available = phone.open ? prev.available : entryVisible;
        const teammate = phone.open ? hasChooser : prev.teammate;
        return prev.available === available && prev.teammate === teammate && prev.choosing === choosing
          ? prev : { available, teammate, choosing };
      });
    };
    scan();
    const observer = new MutationObserver(scan);
    observer.observe(document.body, { subtree: true, childList: true });
    window.addEventListener("resize", scan);
    return () => { observer.disconnect(); window.removeEventListener("resize", scan); };
  }, [phone.open]);

  const activity = phone.liveActivity;
  const live = !phone.previewActive && activity && !activity.isReplay && activity.assistantId === phone.activeAssistantId && activity.stage !== "idle";
  const receipt = phone.serverBacked && !phone.previewActive && phone.threads.find(t =>
    t.assistantId === phone.activeAssistantId && t.status === "replied" && t.messages.some(m => m.deliveryState === "sent"));
  const partner = ready && partnersEnabled;
  const steps = rail.available ? companionTourSteps({ teammate: rail.teammate, activity: !!(live || receipt), partner }) : ["open" as const];
  const index = steps.indexOf(step);
  const current = index < 0 ? "open" : step;

  const move = (i: number) => {
    const next = steps[i];
    if (!next) return;
    setFitting("ready");
    cancelPhoneSkinTryOn();
    if (next === "open") presentRail();
    else if (assistantPhoneStore.get().open) openPhone("messages");
    setStep(next);
  };
  const describe = (): ResolvedStepView => {
    const base = { id: "phone-" + current, badge: "助理的手机", icon: Smartphone, triggered: false, pad: 3 };
    if (!rail.available) return { ...base, title: "当前布局未显示手机入口", selectors: [],
      body: "可以在电脑的助理页重温这段操作。", actionHint: "先回到原来的页面" };
    if (current !== "open" && !phone.open) return {
      ...base, title: "手机已收起", selectors: [ear],
      body: "可以重新点挂耳继续，也可以直接退出。", actionHint: "退出后回到原来的页面",
    };
    if (current === "open") return { ...base, title: "打开助理的手机",
      body: "点侧边的手机入口，看看助理的消息和状态。不会替你发送消息。",
      triggered: phone.open, selectors: phone.open ? [island, shell] : [ear],
      actionHint: phone.open ? "手机已打开，点下一步继续" : "点一下亮起的手机入口" };
    if (current === "switch") return { ...base, icon: Users, title: "切换手机里的助理",
      body: "点顶部的名字可以查看其他助理和未读消息。换一部手机不会切换主对话或清空草稿。",
      triggered: rail.choosing, selectors: [rail.choosing ? switchBack : switchTrigger],
      actionHint: rail.choosing ? "点返回，或继续下一步" : "点顶部的助理名字" };
    if (current === "receipt") return { ...base, icon: Activity, title: live ? "看看助理正在做什么" : "查看一条回执",
      body: live ? "顶部显示这位助理当前的处理状态。" : "这条会话已有发送回执，无需打开对话。",
      selectors: live ? [island] : receipt ? ['[data-testid="assistant-phone-row-' + CSS.escape(receipt.id) + '"]'] : [],
      actionHint: "看完点下一步即可" };
    if (current === "partner") {
      const card = nav.page?.kind === "profile";
      const inPartners = nav.route === "partners";
      return { ...base, icon: Contact, title: "看看伙伴名片", triggered: card,
        body: "点底部的「伙伴」，点一位好友查看对方的签名和专长。这里只看名片。",
        selectors: [card ? profile : inPartners ? contact : partnerTab],
        actionHint: card ? "已打开名片，点下一步继续" : inPartners ? "点亮起的好友" : "点底部的「伙伴」" };
    }
    if (current === "sources") {
      const viewing = nav.route === "sources";
      return { ...base, icon: RadioTower, title: "查看消息来源", triggered: viewing,
        body: "「来源」里可以查看这位助理的连接和消息订阅。这里只浏览，不会替你添加或启用。",
        selectors: [viewing ? sourceHub : sourcesTab],
        actionHint: viewing ? "看完点下一步继续" : "点底部的「来源」" };
    }
    const done = fitting === "cancelled";
    const choosing = nav.route === "dress";
    const undo = fitting === "preview";
    return { ...base, icon: Paintbrush, title: done ? "已撤销试穿" : "试穿一套装扮", triggered: done,
      body: "先看效果，再点取消。体验结束后会恢复你原来的页面和草稿。",
      selectors: [done ? collapse : !choosing ? skinButton : undo ? cancel : preset],
      actionHint: done ? "装扮没有保存，可以结束引导了" : !choosing ? "点右上角的调色板" : undo ? "点取消撤销这次试穿" : "点亮起的款式试穿" };
  };
  const view = describe();

  // The spotlight only permits the named read-only action. Keyboard focus or a layout
  // shift must never turn a preview into a send, invitation, or permanent skin change.
  useLayoutEffect(() => {
    const press = (event: PointerEvent) =>
      guardPhoneTourPress(event, event.target instanceof Element && !!event.target.closest(".tour-layer"));
    const click = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || target.closest("[data-tour-ui]")) return;
      const allowed = queryVisibleTarget(view.selectors);
      if (!allowed?.contains(target) || current === "receipt" || allowed.matches([shell, island, profile, sourceHub].join(", "))) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (allowed.matches(preset)) setFitting("preview");
      if (allowed.matches(cancel)) setFitting("cancelled");
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key !== "Escape") {
        // A composer may still own focus when the phone is docked.
        if (event.key === "Enter" && event.target instanceof Element &&
            !event.target.closest(".tour-layer") && !queryVisibleTarget(view.selectors)?.contains(event.target)) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      onSkip();
    };
    window.addEventListener("pointerdown", press, true);
    window.addEventListener("click", click, true);
    window.addEventListener("keydown", keydown, true);
    return () => {
      window.removeEventListener("pointerdown", press, true);
      window.removeEventListener("click", click, true);
      window.removeEventListener("keydown", keydown, true);
    };
  });
  return <TutorialCoach currentView={view} mode={mode} mobileLayout={mobileLayout} exiting={false}
    clampedStep={Math.max(0, index)} totalSteps={steps.length} goToStep={move}
    finishAndClose={kind => kind === "complete" ? onComplete() : onSkip()} />;
}
