import { lazy, Suspense, useEffect, useState } from "react";
import { Check, Laptop, PanelsTopLeft, Smartphone, Sparkles } from "lucide-react";
import { PocketButton } from "../components/PocketUI";
import { openAssistantOnboardingModal, assistantConfigStore } from "../lib/assistant";
import { openInteractiveTutorialReplay } from "../lib/tutorialReplay";
import { markOnboardingStepCompleted } from "../lib/onboardingState";
import { hasConnectedComputer, nextLesson, type LessonId } from "../lib/setupJourney";
import { liveStore, settingsStore } from "../lib/store";

const AddDeviceModal = lazy(() => import("./DevicesView").then(m => ({ default: m.AddDeviceModal })));

export function WorkspaceLesson({ id, move, pairedPhone, onScan }: {
  id: LessonId;
  move: (id: LessonId) => void;
  pairedPhone: boolean;
  onScan: () => void;
}) {
  const [addingComputer, setAddingComputer] = useState(false);
  const online = liveStore.use(hasConnectedComputer);
  const toured = settingsStore.use(s => s.tutorialStatus === 2);
  const initialized = liveStore.use(s => s.lifecycle?.onboarding.status === "completed");
  const configured = assistantConfigStore.use(s => s.config?.onboardingCompleted);

  const hasPhone = liveStore.use(s => Object.values(s.devices).some(d =>
    d.kind === "viewer" && d.online && d.id !== settingsStore.get().deviceId && /^(?:h5-)?(?:android|ios|harmony)$/i.test(d.platform ?? "")));
  const phoneLinked = pairedPhone || hasPhone;

  useEffect(() => {
    if (online) markOnboardingStepCompleted("connect");
  }, [online]);

  const current = {
    computer: {
      icon: Laptop, done: online, title: online ? "电脑已在线" : "接入第一台电脑",
      description: "接入后，就能在这里看到这台电脑上的任务。",
      test: "setup-computer", action: online ? "接入另一台电脑" : "接入电脑", run: () => setAddingComputer(true),
    },
    workbench: {
      icon: PanelsTopLeft, done: toured, title: "认识工作台",
      description: "试着创建一个空间。演练不会改动你的项目。",
      test: "setup-tour", action: toured ? "再次演练" : "开始演练", run: openInteractiveTutorialReplay,
    },
    assistant: {
      icon: Sparkles, done: initialized || configured, title: "认识你的助理",
      description: "打个招呼，给助理取个名字。",
      test: "setup-assistant", action: initialized || configured ? "调整助理设置" : "和助理打招呼", run: openAssistantOnboardingModal,
    },
    phone: {
      icon: Smartphone, done: phoneLinked, title: phoneLinked ? "手机已连接" : "把工作台带在身边",
      description: "用手机扫码，或在手机上打开邀请地址。",
      test: "setup-phone", action: phoneLinked ? "再连接一部手机" : "连接手机", run: onScan,
    },
  }[id];
  const next = nextLesson(id);
  return (
    <section className="wf-lesson" data-lesson={id}>
      <div className="wf-brand-hero">
        <current.icon className="wf-icon" aria-hidden />
        <div>
          {current.done && <span className="wf-complete"><Check size={14} aria-hidden />已完成</span>}
          <h2 className="wf-title">{current.title}</h2>
          <p className="wf-sub">{current.description}</p>
        </div>
      </div>
      <div className="wf-actions">
        <PocketButton variant={current.done && next ? "ghost" : "primary"} size="lg" data-testid={current.test} onClick={current.run}>
          {current.action}
        </PocketButton>
        {next && <PocketButton variant={current.done ? "primary" : "ghost"} size="lg" data-testid="setup-next" onClick={() => move(next)}>
          {current.done ? "继续" : "跳过这一步"}
        </PocketButton>}
      </div>
      {addingComputer && <Suspense fallback={<p role="status">正在准备连接…</p>}>
        <AddDeviceModal hostOnly open onOpenChange={setAddingComputer} />
      </Suspense>}
    </section>
  );
}
