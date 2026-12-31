/**
 * Calm, restrained, non-blocking 3-step first-entry Assistant Stage Guide.
 *
 * Defaults to visible for every first-time user:
 *   Step 1: Center main conversation — how to delegate in one sentence (+ 2 clickable real starter prompts).
 *   Step 2: Top-left "对话" capsule — single-assistant multi-session + deterministic hot/cold ranking.
 *   Step 3: Left Companion Phone OS & Top-right Browser/Devices — 5-tab unified phone experience.
 *
 * Zero blocking modal scrim, zero marketing fluff, zero emoji, 1-click skip, persisted read state,
 * and replayable anytime from Settings or top-right quick menu.
 */
import { memo } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  MessageSquare,
  Smartphone,
  Sparkles,
  X,
} from "lucide-react";
import {
  ASSISTANT_STAGE_GUIDE_TOTAL_STEPS,
  assistantStageGuideStore,
  completeAssistantStageGuide,
  goToAssistantGuideStep,
  nextAssistantGuideStep,
  prevAssistantGuideStep,
  skipAssistantStageGuide,
  type AssistantStageGuideStep,
} from "../lib/assistantStageGuide";
import { assistantStore } from "../lib/assistant";
import { prefillMainAssistantDraft } from "../lib/assistantDraftSession";
import { PocketButton, PocketIconButton, useToast } from "./PocketUI";
import "../styles/assistant-first-run-guide.css";

const STARTER_PROMPTS = [
  {
    id: "summary",
    label: "汇总今天项目进展与待办",
    prompt: "帮我汇总今天所有项目的进展和待办，按优先级列成 3 条要点。",
  },
  {
    id: "devices",
    label: "检查在线电脑与运行状态",
    prompt: "帮我检查当前在线电脑和正在跑的任务，有异常立刻告诉我。",
  },
] as const;

export interface AssistantFirstRunGuideProps {
  narrow?: boolean;
  onPreviewThreads?: () => void;
  onPreviewPhone?: () => void;
}

export const AssistantFirstRunGuide = memo(function AssistantFirstRunGuide({
  narrow = false,
  onPreviewThreads,
  onPreviewPhone,
}: AssistantFirstRunGuideProps) {
  const toast = useToast();
  const guide = assistantStageGuideStore.use((s) => s);
  const hasConversationTurns = assistantStore.use((s) =>
    s.items.some((it) => it.role === "user" || it.role === "assistant"),
  );

  if (!guide.open) return null;
  if (!guide.replayed && (hasConversationTurns || narrow)) return null;

  const step = guide.step;

  const handleUsePrompt = (prompt: string) => {
    prefillMainAssistantDraft(prompt);
    const input = document.querySelector<HTMLTextAreaElement>(
      '.asst-composer textarea, textarea[data-testid="assistant-composer-input"]',
    );
    if (input) {
      input.focus({ preventScroll: true });
      input.setSelectionRange(prompt.length, prompt.length);
    }
    toast("已填入输入框，按回车即可交给助理");
  };

  const StepIcon = step === 0 ? Sparkles : step === 1 ? MessageSquare : Smartphone;
  const heading =
    step === 0
      ? "一句话交代给主助理"
      : step === 1
        ? "多会话按冷热自动排布"
        : "伴生手机与右上角微控";
  const description =
    step === 0
      ? "直接描述目标，或拖进文件与截图；下方有 2 个真实例句可直接点进输入框试用。"
      : step === 1
        ? "点左上角「对话」新建或切换话题，置顶与运行中永不沉底，较早对话自动折叠。"
        : "左侧展开伴生手机一站看消息、伙伴、动态、记忆与设置；右上角随时盯浏览器和在线设备。";

  return (
    <aside
      className={`afrg-card is-step-${step}`}
      role="region"
      aria-label="助理首次使用引导"
      data-testid="assistant-first-run-guide"
      data-guide-step={step + 1}
    >
      <div className="afrg-top">
        <span className="afrg-step-badge">
          <StepIcon size={13} aria-hidden="true" />
          <span className="mono">
            {step + 1} / {ASSISTANT_STAGE_GUIDE_TOTAL_STEPS}
          </span>
        </span>
        <div className="afrg-dots" role="tablist" aria-label="引导步骤">
          {([0, 1, 2] as const).map((idx: AssistantStageGuideStep) => (
            <button
              key={idx}
              type="button"
              role="tab"
              aria-selected={step === idx}
              aria-label={`第 ${idx + 1} 步`}
              className={`afrg-dot${step === idx ? " is-active" : ""}`}
              data-testid={`assistant-guide-dot-${idx + 1}`}
              onClick={() => goToAssistantGuideStep(idx)}
            />
          ))}
        </div>
        <PocketIconButton
          size="sm"
          aria-label="跳过引导"
          tooltip="跳过引导"
          data-testid="assistant-guide-skip"
          onClick={skipAssistantStageGuide}
        >
          <X size={14} />
        </PocketIconButton>
      </div>

      <div className="afrg-body">
        <strong className="afrg-title">{heading}</strong>
        <p className="afrg-desc">{description}</p>

        {step === 0 ? (
          <div className="afrg-prompts" data-testid="assistant-guide-starter-prompts">
            {STARTER_PROMPTS.map((item) => (
              <PocketButton
                key={item.id}
                size="sm"
                variant="soft"
                className="afrg-prompt-chip"
                data-testid={`assistant-guide-prompt-${item.id}`}
                onClick={() => handleUsePrompt(item.prompt)}
              >
                <span className="truncate">{item.label}</span>
              </PocketButton>
            ))}
          </div>
        ) : step === 1 && onPreviewThreads ? (
          <div className="afrg-preview-row">
            <PocketButton
              size="sm"
              variant="soft"
              data-testid="assistant-guide-try-threads"
              onClick={onPreviewThreads}
            >
              <MessageSquare size={13} aria-hidden="true" />
              <span>展开「对话」看看</span>
            </PocketButton>
          </div>
        ) : step === 2 && onPreviewPhone ? (
          <div className="afrg-preview-row">
            <PocketButton
              size="sm"
              variant="soft"
              data-testid="assistant-guide-try-phone"
              onClick={onPreviewPhone}
            >
              <Smartphone size={13} aria-hidden="true" />
              <span>展开伴生手机看看</span>
            </PocketButton>
          </div>
        ) : null}
      </div>

      <footer className="afrg-foot">
        <PocketButton
          size="sm"
          variant="ghost"
          data-testid="assistant-guide-skip-text"
          onClick={skipAssistantStageGuide}
        >
          跳过
        </PocketButton>
        <div className="afrg-nav-btns">
          {step > 0 ? (
            <PocketButton
              size="sm"
              variant="ghost"
              data-testid="assistant-guide-prev"
              onClick={prevAssistantGuideStep}
            >
              <ArrowLeft size={13} aria-hidden="true" />
              <span>上一步</span>
            </PocketButton>
          ) : null}
          {step < 2 ? (
            <PocketButton
              size="sm"
              variant="primary"
              data-testid="assistant-guide-next"
              onClick={nextAssistantGuideStep}
            >
              <span>下一步</span>
              <ArrowRight size={13} aria-hidden="true" />
            </PocketButton>
          ) : (
            <PocketButton
              size="sm"
              variant="primary"
              data-testid="assistant-guide-done"
              onClick={completeAssistantStageGuide}
            >
              <Check size={13} aria-hidden="true" />
              <span>开始使用</span>
            </PocketButton>
          )}
        </div>
      </footer>
    </aside>
  );
});
