import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ScanLine } from "lucide-react";
import { readOfficialRelayUrl, type PairResponse } from "@herdr-pocket/protocol";
import { modalStackStore, PocketButton } from "../components/PocketUI";
import { ProductBrandAvatar } from "../components/ProductBrandAvatar";
import { ConnectRelayPanel } from "../components/ConnectRelayPanel";
import { OfficialServerLoginCard } from "../components/OfficialServerLoginCard";
import { PairPhonePanel } from "../components/PairPhoneModal";
import { settingsStore, updateSettings } from "../lib/store";
import { firstLesson, lessons, previousLesson, type LessonId } from "../lib/setupJourney";
import { markOnboardingStepCompleted } from "../lib/onboardingState";
import { QuickRelayGuide } from "./QuickRelayGuide";
import { SetupChoices } from "./SetupChoices";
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
          <h2 className="wf-title">连接手机</h2>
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
        return <QuickRelayGuide onContinue={() => go("relay")} onPaired={paired}
          onOfficial={official ? () => go("official") : undefined} />;
      case "relay":
        return (
          <section className="wf-join">
            <h2 className="wf-title">加入工作台</h2>
            <ConnectRelayPanel onboarding onConnected={paired} />
          </section>
        );
      case "welcome":
      case "self":
        return <SetupChoices official={Boolean(official && entry === "welcome")} go={go}
          initialError={entry === "welcome" ? initialError : null} />;
    }
  }

  return (
    <div className="wf-root" role="dialog" aria-modal={overlay || frame} aria-label="新手引导"
      data-testid="onboarding-dialog" data-step={step}>
      <div className="wf-head" data-tauri-drag-region="deep" />
      <div className="wf-body">
        <div className="wf-panel">
          <nav className="wf-nav" aria-label="引导导航">
            {canBack ? <PocketButton variant="ghost" className="wf-text-btn" data-testid="onboarding-back" onClick={back}>
              <ArrowLeft size={15} aria-hidden /> 返回
            </PocketButton> : <span className="wf-wordmark">
              <ProductBrandAvatar size={30} testId={frame ? "onboarding-hero-brand-avatar" : "onboarding-product-brand-avatar"} />
              欢迎使用 Atmamis
            </span>}
            {!lesson && entry === "welcome" && official && (
              <PocketButton variant="ghost" className="wf-text-btn wf-enter" data-testid="onboarding-invited"
                onClick={() => go("relay")}>
                <ScanLine size={16} aria-hidden />用邀请加入
              </PocketButton>
            )}
            {lesson && <PocketButton variant="ghost" className="wf-text-btn wf-enter" data-testid="setup-enter" onClick={finish}>
              直接进入工作台 <ArrowRight size={15} aria-hidden />
            </PocketButton>}
          </nav>
          {lesson && <div className="wf-progress" role="progressbar" aria-label="上手进度"
            aria-valuemin={1} aria-valuenow={lessons.indexOf(lesson) + 1} aria-valuemax={lessons.length}>
            {lessons.map(id => <span key={id} className={id === lesson ? "current" : undefined} />)}
          </div>}
          <main className="wf-card" key={scan ? "scan" : step} tabIndex={-1} ref={page} aria-label="上手指南">
            {body()}
          </main>
        </div>
      </div>
    </div>
  );
}
