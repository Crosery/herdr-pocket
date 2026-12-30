import { ChevronRight, Smartphone } from "lucide-react";
import { MINIMAL_ONBOARDING_STEPS, type AssistantOnboardingStepId } from "@herdr-pocket/protocol";
import { PocketButton } from "./PocketUI";

type RailProps = {
  step: AssistantOnboardingStepId;
  lastVisited: number;
  demo: boolean;
  manual: boolean;
  introPortrait?: string;
  skipping: boolean;
  onStep: (id: AssistantOnboardingStepId) => void;
  onSkip: () => void;
};

/** The avatar and the normal step button share the same identity transition. */
export function GuideRail({ step, lastVisited, demo, manual, introPortrait, skipping, onStep, onSkip }: RailProps) {
  return (
    <div className="v3-asst-onb-topbar">
      {introPortrait ? (
        <PocketButton
          variant="ghost"
          className="guide-portrait"
          data-testid="onb-next-btn"
          aria-label="选个形象"
          title="选个形象"
          onClick={() => onStep("identity")}
        >
          <img src={introPortrait} alt="" width={40} height={40} />
        </PocketButton>
      ) : (
        <nav className="guide-index" aria-label="引导步骤">
          {MINIMAL_ONBOARDING_STEPS.map((id, index) => (
            <PocketButton
              key={id}
              variant="ghost"
              size="sm"
              data-testid={`onb-progress-${id}`}
              aria-current={id === step ? "step" : undefined}
              disabled={index > lastVisited}
              onClick={() => onStep(id)}
            >
              {id === "engine" ? demo ? "本地体验" : "回复方式" : "形象"}
            </PocketButton>
          ))}
          <ChevronRight aria-hidden="true" size={13} />
        </nav>
      )}
      <PocketButton
        variant="ghost"
        size="sm"
        className="guide-skip"
        data-testid="onb-skip-btn"
        disabled={skipping}
        onClick={onSkip}
      >
        {manual ? "关闭" : skipping ? "处理中…" : "稍后再说"}
      </PocketButton>
    </div>
  );
}

type IntroProps = {
  demo: boolean;
  ready: boolean;
  scanning: boolean;
  online: boolean;
  choosing: boolean;
};

/** Only describe the action that can actually be taken on this screen. */
export function GuideIntro({ demo, ready, scanning, online, choosing }: IntroProps) {
  let title = "开始对话";
  let detail = "连接模型后，助理就能回复你的消息。";
  if (demo) {
    title = "体验助理对话";
    detail = "发送「看看待办」，查看本地示例。";
  } else if (ready) {
    title = "助理已就绪";
    detail = "下一步，给助理选个形象和名字。";
  } else if (scanning) {
    title = "正在查找模型";
    detail = "正在检查已连接的电脑。";
  } else if (choosing) {
    detail = "当前模型暂不可用，换一个模型再开始对话。";
  } else if (online) {
    detail = "在电脑上登录后重新检测，或添加云端模型。";
  }
  return (
    <div className="v3-asst-onb-heading" aria-live="polite" aria-atomic="true">
      <h2>{title}</h2>
      <p>{detail}</p>
    </div>
  );
}

/** The compact shell marks the document because this dialog is a portal. */
export function PhoneCue() {
  return (
    <p className="guide-phone-cue">
      <Smartphone size={15} strokeWidth={1.75} aria-hidden="true" />
      <span>
        消息和动态在对话页<span className="guide-phone-side">左侧</span>
        <span className="guide-phone-top">右上角</span>的助理手机里。
      </span>
    </p>
  );
}
