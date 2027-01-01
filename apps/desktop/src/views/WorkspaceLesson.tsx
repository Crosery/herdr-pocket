import { useEffect, useState } from "react";
import { Check, Laptop, PanelsTopLeft, Smartphone, Sparkles } from "lucide-react";
import { PocketButton } from "../components/PocketUI";
import { openAssistantOnboardingModal, assistantConfigStore } from "../lib/assistant";
import { openInteractiveTutorialReplay } from "../lib/tutorialReplay";
import { markOnboardingStepCompleted } from "../lib/onboardingState";
import { lessons, nextLesson, type LessonId } from "../lib/setupJourney";
import { liveStore, settingsStore } from "../lib/store";
import { AddDeviceModal } from "./DevicesView";

export function WorkspaceLesson({ id, move, pairedPhone, onScan }: {
  id: LessonId;
  move: (id: LessonId) => void;
  pairedPhone: boolean;
  onScan: () => void;
}) {
  const [addingComputer, setAddingComputer] = useState(false);
  const online = liveStore.use(s => s.link === "online" && Object.values(s.devices).some(d => d.kind === "host" && d.online));
  const toured = settingsStore.use(s => s.tutorialStatus === 2);
  const initialized = liveStore.use(s => s.lifecycle?.onboarding.status === "completed");
  const configured = assistantConfigStore.use(s => s.config?.onboardingCompleted);

  useEffect(() => {
    if (online && id === "computer") markOnboardingStepCompleted("connect");
  }, [online, id]);

  const current = {
    computer: {
      icon: Laptop, done: online, title: online ? "电脑已在线" : "接入第一台电脑",
      description: "接入后，在工作台查看这台电脑的会话、文件和终端。",
      test: "setup-computer", action: online ? "接入另一台电脑" : "接入电脑", run: () => setAddingComputer(true),
    },
    workbench: {
      icon: PanelsTopLeft, done: toured, title: "认识工作台",
      description: "跟着演练创建一个空间，在对话和终端之间切换。不会改动真实项目。",
      test: "setup-tour", action: toured ? "再次演练" : "开始演练", run: openInteractiveTutorialReplay,
    },
    assistant: {
      icon: Sparkles, done: initialized || configured, title: "认识你的助理",
      description: "选好模型和称呼，就可以把第一件事交给助理。",
      test: "setup-assistant", action: initialized || configured ? "调整助理设置" : "初始化助理", run: openAssistantOnboardingModal,
    },
    phone: {
      icon: Smartphone, done: pairedPhone, title: pairedPhone ? "手机已连接" : "把工作台带在身边",
      description: "用手机查看进度、回复消息。也可以随时从侧栏扫码连接。",
      test: "setup-phone", action: pairedPhone ? "再连接一部手机" : "扫码连接手机", run: onScan,
    },
  }[id];
  const next = nextLesson(id);
  return (
    <section className="wf-lesson" data-lesson={id}>
      <div className="wf-brand-hero">
        <current.icon className="wf-icon" aria-hidden />
        <div>
          <div className="wf-count">
            {current.done && <Check size={14} aria-label="已完成" />}
            {lessons.indexOf(id) + 1} / {lessons.length}
          </div>
          <h2 className="wf-title">{current.title}</h2>
          <p className="wf-sub">{current.description}</p>
        </div>
      </div>
      <div className="wf-actions">
        <PocketButton variant="primary" size="lg" data-testid={current.test} onClick={current.run}>
          {current.action}
        </PocketButton>
        {next && <PocketButton variant="ghost" size="lg" data-testid="setup-next" onClick={() => move(next)}>
          {current.done ? "下一步" : "跳过这一步"}
        </PocketButton>}
      </div>
      {addingComputer && <AddDeviceModal hostOnly open onOpenChange={setAddingComputer} />}
    </section>
  );
}
