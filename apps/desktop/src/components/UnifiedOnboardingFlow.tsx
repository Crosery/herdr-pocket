import { useState, type ReactNode } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  FolderOpen,
  Laptop,
  Link2,
  MessageSquarePlus,
  QrCode,
  Smartphone,
} from "lucide-react";
import { PocketButton } from "./PocketUI";
import {
  markOnboardingStepCompleted,
  ONBOARDING_STEPS,
  onboardingStateStore,
  type OnboardingStepId,
} from "../lib/onboardingState";
import "../styles/onboarding-unified.css";

export interface RecentWorkspaceItem {
  id: string;
  label: string;
  path: string;
}

export interface UnifiedOnboardingFlowProps {
  initialStep?: OnboardingStepId;
  /** Controlled step when hosted inside OnboardingView. */
  step?: OnboardingStepId;
  onStepChange?: (step: OnboardingStepId) => void;
  /** Detected local computer display name (e.g. "MacBook Pro"). */
  localComputerName?: string | null;
  localOnline?: boolean;
  /** Optional custom QR renderer (reuses PairPhonePanel when provided). */
  qrSlot?: ReactNode;
  recentWorkspaces?: readonly RecentWorkspaceItem[];
  onConnectLocal?: () => void;
  onConnectRemote?: () => void;
  onOpenWorkspace?: (path: string) => void;
  onStartBlankChat?: () => void;
  onFinish?: () => void;
  onLater?: () => void;
}

const STEP_META: Record<
  OnboardingStepId,
  { num: number; chip: string; title: string; subtitle: string }
> = {
  connect: {
    num: 1,
    chip: "连接电脑",
    title: "先连上一台电脑",
    subtitle: "自动发现本机一键开始，也可以接入你的另一台电脑。",
  },
  workspace: {
    num: 2,
    chip: "打开工作区",
    title: "打开第一个工作区",
    subtitle: "选一个最近项目，或者直接开一段空白对话。",
  },
  phone: {
    num: 3,
    chip: "手机互联",
    title: "可选：扫码连接手机",
    subtitle: "出门也能看进度、回消息；不着急可以先进入工作台。",
  },
};

/**
 * Unified 3-step zero-jargon onboarding flow (<30s).
 * Every step is independently skippable and bidirectionally reversible.
 */
export function UnifiedOnboardingFlow({
  initialStep = "connect",
  step: controlledStep,
  onStepChange,
  localComputerName,
  localOnline = false,
  qrSlot,
  recentWorkspaces = [],
  onConnectLocal,
  onConnectRemote,
  onOpenWorkspace,
  onStartBlankChat,
  onFinish,
  onLater,
}: UnifiedOnboardingFlowProps) {
  const [internalStep, setInternalStep] = useState<OnboardingStepId>(initialStep);
  const completedSteps = onboardingStateStore.use((s) => s.completedSteps);
  const activeStep = controlledStep ?? internalStep;
  const activeIdx = ONBOARDING_STEPS.indexOf(activeStep);

  const go = (target: OnboardingStepId) => {
    if (controlledStep === undefined) setInternalStep(target);
    onStepChange?.(target);
  };

  const goNext = () => {
    if (activeIdx < ONBOARDING_STEPS.length - 1) {
      go(ONBOARDING_STEPS[activeIdx + 1]!);
    } else {
      onFinish?.();
    }
  };

  const goBack = () => {
    if (activeIdx > 0) go(ONBOARDING_STEPS[activeIdx - 1]!);
  };

  const completeAndNext = (stepId: OnboardingStepId, sideEffect?: () => void) => {
    markOnboardingStepCompleted(stepId);
    sideEffect?.();
    if (stepId !== "phone") {
      go(ONBOARDING_STEPS[Math.min(ONBOARDING_STEPS.length - 1, ONBOARDING_STEPS.indexOf(stepId) + 1)]!);
    }
  };

  const meta = STEP_META[activeStep];

  return (
    <div className="uof-root" data-testid="unified-onboarding-flow" data-step={activeStep}>
      <div className="uof-stepper" role="tablist" aria-label="新手三步引导">
        {ONBOARDING_STEPS.map((id) => {
          const item = STEP_META[id];
          const isDone = completedSteps.includes(id);
          const isActive = id === activeStep;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={isActive}
              data-testid={`uof-step-tab-${id}`}
              className={`uof-step-btn${isActive ? " is-active" : isDone ? " is-done" : ""}`}
              onClick={() => go(id)}
            >
              <span className="uof-step-num" aria-hidden="true">
                {isDone && !isActive ? <Check size={11} /> : item.num}
              </span>
              <span className="truncate">{item.chip}</span>
            </button>
          );
        })}
      </div>

      <section className="uof-panel" aria-labelledby={`uof-title-${activeStep}`}>
        <div className="uof-head">
          <h3 id={`uof-title-${activeStep}`} className="uof-title">
            {meta.title}
          </h3>
          <p className="uof-desc">{meta.subtitle}</p>
        </div>

        {activeStep === "connect" ? (
          <div className="uof-options" data-testid="uof-panel-connect">
            <button
              type="button"
              className="uof-option-card is-featured"
              data-testid="uof-connect-local-btn"
              onClick={() => completeAndNext("connect", onConnectLocal)}
            >
              <span className="uof-option-icon" aria-hidden="true">
                <Laptop size={17} />
              </span>
              <span className="uof-option-body">
                <span className="uof-option-title">
                  {localOnline
                    ? `直接使用本机${localComputerName ? `（${localComputerName}）` : ""}`
                    : "一键从这台电脑开始"}
                </span>
                <span className="uof-option-sub">
                  {localOnline ? "已自动发现并准备就绪，直接即可使用。" : "自动检测本机环境，一步进入工作台。"}
                </span>
              </span>
              <ArrowRight size={15} />
            </button>
            <button
              type="button"
              className="uof-option-card"
              data-testid="uof-connect-remote-btn"
              onClick={() => completeAndNext("connect", onConnectRemote)}
            >
              <span className="uof-option-icon" aria-hidden="true">
                <Link2 size={17} />
              </span>
              <span className="uof-option-body">
                <span className="uof-option-title">接入其他电脑</span>
                <span className="uof-option-sub">用配对码或服务器地址连接办公室 / 家里的电脑。</span>
              </span>
              <ArrowRight size={15} />
            </button>
          </div>
        ) : null}

        {activeStep === "workspace" ? (
          <div className="uof-options" data-testid="uof-panel-workspace">
            <button
              type="button"
              className="uof-option-card is-featured"
              data-testid="uof-start-blank-chat-btn"
              onClick={() => completeAndNext("workspace", onStartBlankChat)}
            >
              <span className="uof-option-icon" aria-hidden="true">
                <MessageSquarePlus size={17} />
              </span>
              <span className="uof-option-body">
                <span className="uof-option-title">一键开启空白对话</span>
                <span className="uof-option-sub">不需要先选文件夹，马上就能提问或派活。</span>
              </span>
              <ArrowRight size={15} />
            </button>
            {recentWorkspaces.slice(0, 3).map((ws) => (
              <button
                key={ws.id}
                type="button"
                className="uof-option-card"
                data-testid={`uof-recent-ws-${ws.id}`}
                onClick={() => completeAndNext("workspace", () => onOpenWorkspace?.(ws.path))}
              >
                <span className="uof-option-icon" aria-hidden="true">
                  <FolderOpen size={17} />
                </span>
                <span className="uof-option-body">
                  <span className="uof-option-title truncate">{ws.label}</span>
                  <span className="uof-option-sub mono truncate">{ws.path}</span>
                </span>
                <ArrowRight size={15} />
              </button>
            ))}
          </div>
        ) : null}

        {activeStep === "phone" ? (
          <div className="uof-qr-wrap" data-testid="uof-panel-phone">
            {qrSlot ?? (
              <>
                <div className="uof-qr-box" aria-label="手机配对二维码占位">
                  <QrCode size={58} />
                </div>
                <div className="uof-option-body">
                  <div className="uof-option-title" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Smartphone size={15} />
                    <span>打开手机端扫码即连</span>
                  </div>
                  <div className="uof-option-sub">
                    仅用于同步进度和回复消息，随时可在侧栏或设置里完成配对。
                  </div>
                </div>
              </>
            )}
          </div>
        ) : null}
      </section>

      <footer className="uof-footer">
        <div className="uof-footer-left">
          {activeIdx > 0 ? (
            <PocketButton
              variant="ghost"
              size="sm"
              data-testid="uof-back-btn"
              onClick={goBack}
            >
              <ArrowLeft size={14} />
              <span>上一步</span>
            </PocketButton>
          ) : null}
        </div>
        <div className="uof-footer-right">
          {activeStep === "phone" ? (
            <button
              type="button"
              className="uof-later-link"
              data-testid="uof-later-btn"
              onClick={() => (onLater ?? onFinish)?.()}
            >
              稍后再说
            </button>
          ) : (
            <button
              type="button"
              className="uof-later-link"
              data-testid="uof-skip-step-btn"
              onClick={goNext}
            >
              跳过此步
            </button>
          )}
          <PocketButton
            variant="primary"
            size="sm"
            data-testid={activeStep === "phone" ? "uof-finish-btn" : "uof-next-btn"}
            onClick={() => {
              if (activeStep === "phone") {
                onFinish?.();
              } else {
                goNext();
              }
            }}
          >
            <span>{activeStep === "phone" ? "进入工作台" : "下一步"}</span>
            <ArrowRight size={14} />
          </PocketButton>
        </div>
      </footer>
    </div>
  );
}
