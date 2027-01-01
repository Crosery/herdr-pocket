import { ArrowRight, Check, Laptop, Play, Smartphone, Sparkles } from "lucide-react";
import { PocketButton } from "../components/PocketUI";
import { openAssistantOnboardingModal, assistantConfigStore } from "../lib/assistant";
import { openInteractiveTutorialReplay } from "../lib/tutorialReplay";
import { liveStore, settingsStore } from "../lib/store";

export function SetupChecklist({ localOnline, onComputer, onPhone }: {
  localOnline: boolean;
  onComputer: () => void;
  onPhone: () => void;
}) {
  const toured = settingsStore.use(s => s.tutorialStatus === 2);
  const initialized = liveStore.use(s => s.lifecycle?.onboarding.status === "completed");
  const configured = assistantConfigStore.use(s => s.config?.onboardingCompleted);
  const actions = [
    { id: "computer", title: localOnline ? "这台电脑已接入" : "接入电脑", hint: "连接运行项目的电脑，在工作台查看会话。", icon: Laptop, done: localOnline, run: onComputer },
    { id: "tour", title: "认识工作台", hint: "在演练中创建空间、切换终端、查看文件和任务。", icon: Play, done: toured, run: openInteractiveTutorialReplay },
    { id: "assistant", title: "初始化助理", hint: "选择模型和称呼，开始第一次对话。", icon: Sparkles, done: initialized || configured, run: openAssistantOnboardingModal },
    { id: "phone", title: "连接手机（可选）", hint: "扫码后，用手机查看进度、回复消息。", icon: Smartphone, done: false, run: onPhone },
  ];
  return (
    <div className="wf-tasks" data-testid="onboarding-checklist">
      {actions.map(({ id, title, hint, icon: Icon, done, run }) => (
        <PocketButton key={id} variant="ghost" className="wf-task" data-testid={`setup-${id}`} onClick={run}>
          <Icon size={18} aria-hidden />
          <span className="grow">
            <strong>{title}</strong>
            <span>{hint}</span>
          </span>
          {done ? <Check size={17} aria-label="已完成" /> : <ArrowRight size={17} aria-hidden />}
        </PocketButton>
      ))}
    </div>
  );
}
