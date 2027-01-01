import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Link2, Server } from "lucide-react";
import { readOfficialRelayUrl, type PairResponse } from "@herdr-pocket/protocol";
import { modalStackStore, PocketButton } from "../components/PocketUI";
import { ProductBrandAvatar } from "../components/ProductBrandAvatar";
import { ConnectRelayPanel } from "../components/ConnectRelayPanel";
import { OfficialServerLoginCard } from "../components/OfficialServerLoginCard";
import { PairPhonePanel } from "../components/PairPhoneModal";
import { settingsStore, updateSettings } from "../lib/store";
import { firstLesson, previousLesson, type LessonId } from "../lib/setupJourney";
import { markOnboardingStepCompleted } from "../lib/onboardingState";
import { QuickRelayGuide } from "./QuickRelayGuide";
import { WorkspaceLesson } from "./WorkspaceLesson";
import "../styles/welcome.css";

type Entry = "welcome" | "official" | "self" | "quick" | "relay";
type Destination = "welcome" | LessonId;

export function OnboardingView({
  initialStep, initialError, overlay = false, frame = false, onClose, onPaired, onLessonChange,
}: {
  initialStep?: Destination;
  initialError?: string | null;
  overlay?: boolean;
  frame?: boolean;
  onClose: (finished: boolean) => void;
  onPaired?: (pair?: PairResponse) => void;
  onLessonChange?: (id: LessonId) => void;
}) {
  const official = readOfficialRelayUrl();
  const [path, setPath] = useState<Entry[]>(["welcome"]);
  const [lesson, setLesson] = useState<LessonId | null>(() => {
    if (!settingsStore.get().server || initialStep === "welcome") return null;
    return initialStep ?? firstLesson;
  });
  const [scan, setScan] = useState(false);
  const [pairedPhone, setPairedPhone] = useState(false);
  const page = useRef<HTMLElement>(null);
  const entry = path.at(-1)!;
  const step = lesson ?? entry;
  const previous = lesson && previousLesson(lesson);
  const canBack = lesson ? !!previous || scan : path.length > 1;
  const go = (to: Entry) => setPath(current => [...current, to]);
  function learn(id: LessonId) {
    setLesson(id);
    onLessonChange?.(id);
  }
  function back() {
    if (scan) setScan(false);
    else if (previous) learn(previous);
    else if (!lesson && path.length > 1) setPath(current => current.slice(0, -1));
  }
  function paired(pair?: PairResponse) {
    if (onPaired) onPaired(pair);
    else learn(firstLesson);
  }
  function finish() {
    if (!settingsStore.get().server) return;
    updateSettings({ onboarding: "done" });
    onClose(true);
  }

  useEffect(() => {
    const root = page.current;
    if (root && !root.contains(document.activeElement)) root.focus({ preventScroll: true });
  }, [step, scan]);
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.key !== "Escape" || modalStackStore.get().stack.length) return;
      if (!canBack && !lesson) return;
      e.preventDefault();
      if (canBack) back();
      else finish();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  function body() {
    if (lesson) {
      if (scan) return (
        <section className="wf-scan" data-testid="onboarding-step-phone">
          <h2 className="wf-title">用手机扫码连接</h2>
          <PairPhonePanel onPaired={() => {
            markOnboardingStepCompleted("phone");
            setPairedPhone(true);
            setScan(false);
          }} />
        </section>
      );
      return <WorkspaceLesson id={lesson} move={learn} pairedPhone={pairedPhone} onScan={() => setScan(true)} />;
    }
    switch (entry) {
      case "official":
        return (
          <section className="wf-official" data-testid="onboarding-official-hk-first">
            <div data-testid="onboarding-value-prop">
              <OfficialServerLoginCard fixedServer={official} introductory defaultExpanded autoConnectOnSignIn onConnected={paired} />
            </div>
          </section>
        );
      case "quick":
        return <QuickRelayGuide onContinue={() => go("relay")} />;
      case "relay":
        return (
          <>
            <h2 className="wf-title">连接工作台</h2>
            <ConnectRelayPanel onboarding autoFocus onConnected={paired} fromQuickSetup={path.at(-2) === "quick"} />
          </>
        );
      case "welcome":
      case "self":
        return (
          <>
            <div className="wf-brand-hero" data-testid="onboarding-hero">
              {entry === "welcome" ? (
                <ProductBrandAvatar size={76} testId={frame ? "onboarding-hero-brand-avatar" : "onboarding-product-brand-avatar"} />
              ) : <Server className="wf-icon" aria-hidden />}
              <div>
                <h2 className="wf-title">{entry === "welcome" ? "欢迎使用 Atmamis" : "连接自己的服务器"}</h2>
                <p className="wf-sub">{entry === "welcome" ? "在电脑上安排任务，用手机跟进进度。" : "第一次搭建，还是已经有了邀请？"}</p>
                {entry === "welcome" && initialError && <p className="wf-sub" role="alert">上次连接未能恢复，请重新连接。</p>}
              </div>
            </div>
            <div className="wf-actions">
              {official && entry === "welcome" ? (
                <>
                  <PocketButton variant="primary" size="lg" data-testid="onboarding-official-btn" onClick={() => go("official")}>
                    登录官方服务 <ArrowRight size={16} aria-hidden />
                  </PocketButton>
                  <PocketButton variant="soft" size="lg" data-testid="onboarding-connect-relay-btn" onClick={() => go("self")}>
                    自建或连接已有服务器
                  </PocketButton>
                </>
              ) : (
                <>
                  <PocketButton variant="primary" size="lg" data-testid="onboarding-quick-start" onClick={() => go("quick")}>
                    快速初始化 <ArrowRight size={16} aria-hidden />
                  </PocketButton>
                  <PocketButton variant="soft" size="lg" data-testid="onboarding-existing" onClick={() => go("relay")}>
                    <Link2 size={16} aria-hidden /> 使用邀请链接或配对码
                  </PocketButton>
                </>
              )}
            </div>
          </>
        );
    }
  }

  return (
    <div className="wf-root" role="dialog" aria-modal={overlay || frame} aria-label="新手引导"
      data-testid="onboarding-dialog" data-step={step}>
      <header className="wf-head" data-tauri-drag-region="deep" />
      <div className="wf-body" key={scan ? "scan" : step}>
        <main className="wf-card" tabIndex={-1} ref={page} aria-label="上手指南">
          {(canBack || lesson) && (
            <nav className="wf-nav" aria-label="引导导航">
              {canBack && <PocketButton variant="ghost" className="wf-text-btn" data-testid="onboarding-back" onClick={back}>
                <ArrowLeft size={15} aria-hidden /> 返回
              </PocketButton>}
              {lesson && <PocketButton variant="ghost" className="wf-text-btn wf-enter" data-testid="setup-enter" onClick={finish}>
                进入工作台 <ArrowRight size={15} aria-hidden />
              </PocketButton>}
            </nav>
          )}
          {body()}
        </main>
      </div>
    </div>
  );
}
