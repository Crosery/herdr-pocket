import { useCallback, useEffect, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Circle,
  Copy,
  FolderInput,
  Laptop,
  Link2,
  MessageSquarePlus,
  RefreshCw,
  Smartphone,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { readOfficialRelayUrl } from "@herdr-pocket/protocol";
import { PocketBadge, PocketButton, useToast } from "../components/PocketUI";
import { WorkspaceImportModal } from "../components/WorkspaceImportModal";
import { openWorkspaceImportModal } from "../lib/workspaceImportClient";
import { ProductBrandAvatar } from "../components/ProductBrandAvatar";
import { XiaoyangOrb } from "../components/MascotAndVendor";
import { ConnectRelayPanel, RELAY_EXPLAINER } from "../components/ConnectRelayPanel";
import { OfficialServerLoginCard } from "../components/OfficialServerLoginCard";
import { PairPhonePanel } from "../components/PairPhoneModal";
import { LocalHostDeps, missingRequiredDeps } from "../components/LocalHostDeps";
import { VoiceInputSetup } from "../components/VoiceInput";
import { serverLabel } from "../components/Sidebar";
import {
  copyToClipboard,
  defaultDeviceName,
  getHostdStatus,
  isTauri,
  type HostdLocalStatus,
} from "../lib/bridge";
import { completePairing } from "../lib/relay";
import { DEMO_URL, isMockServer } from "../lib/mock";
import { ChatDisplayModeControl, TextScaleStepper } from "./settings/FramePanes";
import "../styles/welcome.css";
import { native } from "../lib/native";
import { voiceReady } from "../lib/onboarding";
import { markOnboardingStepCompleted } from "../lib/onboardingState";
import { settingsStore, updateSettings } from "../lib/store";
import { logger } from "../lib/log";

export type OnboardStep = "welcome" | "local" | "relay" | "workspace" | "phone" | "voice" | "done";

/** Post-login 3-step lightweight onboarding sequence. */
const QUICK_START_STEPS: readonly { id: OnboardStep; num: number; label: string }[] = [
  { id: "local", num: 1, label: "连接电脑" },
  { id: "workspace", num: 2, label: "开启空间" },
  { id: "phone", num: 3, label: "扫码连手机" },
];

const ORDER: OnboardStep[] = ["welcome", "local", "workspace", "phone", "done"];

const TITLES: Record<OnboardStep, string> = {
  welcome: "欢迎使用 Atmamis",
  local: "连接你的电脑",
  relay: "使用自建服务器 / 配对码",
  workspace: "打开第一个空间或对话",
  phone: "扫码连接手机",
  voice: "语音唤醒与声纹（可选）",
  done: "准备就绪",
};

const STEP_SUBTITLES: Partial<Record<OnboardStep, string>> = {
  local: "在需要遥控的电脑终端运行一行命令，Agent 与会话会自动上线。",
  workspace: "直接进入主工作台发起对话，或导入本机已有项目工作区。",
  phone: "用手机扫码即可随时随地查看进度、审阅代码与遥控对话。",
};

const ATMA_UP_CMD = "atma up";

/**
 * First-run onboarding and OAuth sign-in view (Desktop + H5).
 * Default entry for all new users; Settings can reopen it at any time.
 * After login/connection, guides first-time users through 3 actionable steps:
 *   1. Connect your computer (`atma up` or live online check)
 *   2. Open your first space or chat
 *   3. Scan QR to pair phone (always skippable straight into workbench)
 */
export function OnboardingView({
  initialStep = "welcome",
  initialError = null,
  overlay = false,
  frame = false,
  onClose,
  onDemo,
}: {
  onDemo?: () => void;
  initialStep?: OnboardStep;
  initialError?: string | null;
  overlay?: boolean;
  frame?: boolean;
  onClose: (finished: boolean) => void;
}) {
  const theme = settingsStore.use((s) => s.theme);
  const toast = useToast();
  const server = settingsStore.use((s) => s.server);
  const [step, setStep] = useState<OnboardStep>(initialStep);
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const [local, setLocal] = useState<HostdLocalStatus | null | undefined>(undefined);
  const [checking, setChecking] = useState(false);
  const [copiedUp, setCopiedUp] = useState(false);
  const [skipped, setSkipped] = useState<Set<OnboardStep>>(new Set());
  const [busyDemo, setBusyDemo] = useState(false);
  const [directRelay, setDirectRelay] = useState(false);
  const [phoneName, setPhoneName] = useState<string | null>(null);

  const connected = Boolean(server && !isMockServer(server));
  const officialRelayUrl = readOfficialRelayUrl();
  const hasOfficialRelay = Boolean(officialRelayUrl);
  const idx = ORDER.indexOf(step);
  const inQuickStart = step === "local" || step === "workspace" || step === "phone";

  useEffect(() => {
    if (step !== "done" || !isTauri() || !native.voiceSupported()) return;
    let valid = true;
    void native
      .getVoiceRuntime()
      .then((runtime) => {
        if (valid) setVoiceEnabled(voiceReady(isTauri(), runtime));
      })
      .catch(() => {});
    return () => {
      valid = false;
      setVoiceEnabled(false);
    };
  }, [step]);

  const recheck = useCallback(async () => {
    setChecking(true);
    try {
      setLocal(await getHostdStatus());
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void recheck();
  }, [recheck]);

  useEffect(() => {
    logger.info("onboarding", `step ${step}`);
  }, [step]);

  useEffect(() => {
    if (local?.configured && local?.running !== false) {
      markOnboardingStepCompleted("connect");
    }
  }, [local?.configured, local?.running]);

  useEffect(() => {
    if (phoneName) {
      markOnboardingStepCompleted("phone");
    }
  }, [phoneName]);

  useEffect(() => {
    setPhoneName(null);
  }, [server]);

  const go = useCallback((to: OnboardStep) => setStep(to), []);

  const next = useCallback(() => {
    if (step === "relay") {
      go("local");
      return;
    }
    if (step === "voice") {
      go("done");
      return;
    }
    const nextIdx = idx < 0 ? 1 : Math.min(ORDER.length - 1, idx + 1);
    go(ORDER[nextIdx]!);
  }, [go, idx, step]);

  const back = useCallback(() => {
    if (step === "relay") {
      go("welcome");
      return;
    }
    if (step === "local" && directRelay) {
      go("relay");
      return;
    }
    if (step === "voice") {
      go("phone");
      return;
    }
    const prevIdx = idx <= 0 ? 0 : idx - 1;
    go(ORDER[prevIdx]!);
  }, [directRelay, go, idx, step]);

  const finish = useCallback(() => {
    markOnboardingStepCompleted("workspace");
    if (phoneName) markOnboardingStepCompleted("phone");
    updateSettings({ onboarding: "done" });
    logger.info("onboarding", `finished; skipped: ${[...skipped].join(", ") || "none"}`);
    onClose(true);
  }, [onClose, phoneName, skipped]);

  const skipToWorkbench = useCallback(() => {
    updateSettings({ onboarding: "done" });
    logger.info("onboarding", `skipped to workbench from ${step}`);
    onClose(true);
  }, [onClose, step]);

  const close = useCallback(() => {
    if (settingsStore.get().onboarding !== "done") updateSettings({ onboarding: "later" });
    onClose(false);
  }, [onClose]);

  const canClose = overlay || Boolean(server);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && canClose) {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canClose, close]);

  const copyAtmaUp = async () => {
    const ok = await copyToClipboard(ATMA_UP_CMD);
    setCopiedUp(ok);
    toast(ok ? "已复制 atma up" : "复制失败，请手动复制", !ok);
  };

  const enterDemo = async () => {
    setBusyDemo(true);
    try {
      await completePairing(DEMO_URL, "DEMO-0000", defaultDeviceName());
      updateSettings({ onboarding: "later" });
      onDemo?.();
      toast("演示模式 · 所有操作仅在本机模拟");
      onClose(false);
    } catch (err) {
      toast((err as Error).message, true);
    } finally {
      setBusyDemo(false);
    }
  };

  const skipStep = () => {
    setSkipped((prev) => new Set(prev).add(step));
    next();
  };

  const quickStartStepper = inQuickStart ? (
    <div className="wf-stepper-bar" data-testid="onboarding-3step-bar" aria-label="开始使用引导步骤">
      {QUICK_START_STEPS.map((item) => {
        const currentPos = QUICK_START_STEPS.findIndex((s) => s.id === step);
        const itemPos = item.num - 1;
        const done = itemPos < currentPos;
        const active = item.id === step;
        return (
          <button
            key={item.id}
            type="button"
            className={`wf-step-pill${active ? " is-active" : done ? " is-done" : ""}`}
            data-testid={`onboarding-step-pill-${item.num}`}
            onClick={() => go(item.id)}
          >
            <span className="wf-step-num">{done ? <Check size={11} /> : item.num}</span>
            <span>{item.label}</span>
          </button>
        );
      })}
    </div>
  ) : null;

  let body: React.ReactNode = null;
  let primary: React.ReactNode = null;

  switch (step) {
    case "welcome":
      body = (
        <div className="wf-welcome">
          <div className="wf-brand-hero" data-testid="onboarding-hero">
            <div className="wf-brand-mark">
              <ProductBrandAvatar
                size={36}
                radius={10}
                testId={frame ? "onboarding-hero-brand-avatar" : "onboarding-product-brand-avatar"}
              />
            </div>
            <div className="wf-brand-copy">
              <h2 className="wf-hero-heading">欢迎使用 Atmamis</h2>
              <p className="wf-hero-sub" data-testid="onboarding-value-prop">
                随时在电脑与手机间安全连接你的 AI 工作台，代码与对话端到端加密。
              </p>
            </div>
          </div>

          {hasOfficialRelay ? (
            <div className="stack" style={{ gap: 10 }} data-testid="onboarding-official-hk-first">
              <OfficialServerLoginCard
                fixedServer={officialRelayUrl}
                defaultExpanded
                autoConnectOnSignIn
                onConnected={() => go("local")}
              />
            </div>
          ) : null}

          <div className="wf-secondary-section" data-testid="onboarding-secondary-options">
            <div className="wf-divider-row">
              <span>{hasOfficialRelay ? "其他接入方式" : "开始接入"}</span>
            </div>
            <div className="wf-tasks">
              <PocketButton
                variant={hasOfficialRelay ? "soft" : "primary"}
                size="lg"
                data-testid="onboarding-connect-relay-btn"
                onClick={() => {
                  setDirectRelay(true);
                  go("relay");
                }}
              >
                <Link2 size={16} />
                {hasOfficialRelay ? "使用自建服务器 / 配对码" : "连接已有服务器"}
              </PocketButton>
              <div className="wf-utility-row">
                <PocketButton
                  variant="ghost"
                  size="sm"
                  disabled={busyDemo}
                  data-testid="onboarding-demo-btn"
                  onClick={() => void enterDemo()}
                >
                  <Sparkles size={14} />
                  {busyDemo ? "正在进入…" : "体验演示"}
                </PocketButton>
                <PocketButton
                  variant="ghost"
                  size="sm"
                  data-testid="onboarding-workspace-import-btn"
                  onClick={() => openWorkspaceImportModal()}
                >
                  <FolderInput size={14} />
                  导入本机工作区
                </PocketButton>
                {isTauri() ? (
                  <PocketButton
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setDirectRelay(false);
                      go("local");
                    }}
                  >
                    <Laptop size={14} />
                    检查本机
                  </PocketButton>
                ) : null}
              </div>
            </div>
          </div>

          <details className="wf-preferences">
            <summary>外观与字号</summary>
            <div className="wf-look">
              <div className="wf-look-row">
                <span className="wf-look-label">外观</span>
                <div className="wf-seg" role="radiogroup" aria-label="外观">
                  {(
                    [
                      ["system", "跟随系统"],
                      ["light", "浅色"],
                      ["dark", "暗色"],
                    ] as const
                  ).map(([v, label]) => (
                    <button
                      key={v}
                      type="button"
                      role="radio"
                      aria-checked={theme === v}
                      className={theme === v ? "on" : ""}
                      onClick={() => updateSettings({ theme: v })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="wf-look-row">
                <span className="wf-look-label">大小</span>
                <TextScaleStepper className="wf-stepper" />
              </div>
              <div className="wf-look-row">
                <span className="wf-look-label">对话展示</span>
                <div className="stack" style={{ gap: 4 }}>
                  <ChatDisplayModeControl className="wf-seg" />
                </div>
              </div>
            </div>
          </details>
        </div>
      );
      break;

    case "local": {
      const hostOnline = Boolean(local?.configured && local?.running !== false);
      body = (
        <div className="stack" style={{ gap: 12 }} data-testid="onboarding-step-computer">
          <div className={`wf-status-card${hostOnline ? " is-online" : ""}`}>
            <div className="row wrap" style={{ justifyContent: "space-between", gap: 8, alignItems: "center" }}>
              <div className="row" style={{ gap: 8, alignItems: "center", minWidth: 0 }}>
                {hostOnline ? (
                  <CheckCircle2 size={17} className="wf-ok-icon" />
                ) : (
                  <Terminal size={17} className="wf-muted-icon" />
                )}
                <div className="min-w-0">
                  <div className="wf-card-title">
                    {local === undefined
                      ? "正在检测这台电脑…"
                      : hostOnline
                        ? `本机已在线 · ${local?.deviceName || "当前电脑"}`
                        : "在你的电脑终端启动节点"}
                  </div>
                  <div className="faint" style={{ fontSize: "calc(12px * var(--ts, 1))" }}>
                    {hostOnline
                      ? "这台电脑上的会话与 Agent 会自动出现在工作台。"
                      : "复制下方命令并在目标电脑终端运行，支持多台电脑同时在线。"}
                  </div>
                </div>
              </div>
              <PocketBadge tone={hostOnline ? "mint" : "neutral"}>
                {local === undefined ? "检测中" : hostOnline ? "已在线" : "待接入"}
              </PocketBadge>
            </div>

            {!hostOnline ? (
              <div className="wf-cmd-box">
                <code className="mono wf-cmd-code" data-testid="onboarding-atma-up-code">
                  {ATMA_UP_CMD}
                </code>
                <div className="row" style={{ gap: 6 }}>
                  <PocketButton
                    size="sm"
                    variant="primary"
                    data-testid="onboarding-copy-atma-up"
                    onClick={() => void copyAtmaUp()}
                  >
                    {copiedUp ? <Check size={13} /> : <Copy size={13} />}
                    {copiedUp ? "已复制" : "一键复制"}
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="soft"
                    disabled={checking}
                    data-testid="onboarding-recheck-host"
                    onClick={() => void recheck()}
                  >
                    <RefreshCw size={13} />
                    {checking ? "检测中…" : "重新检测"}
                  </PocketButton>
                </div>
              </div>
            ) : null}
          </div>

          {local && missingRequiredDeps(local) ? (
            <LocalHostDeps
              status={local}
              server={connected ? server ?? undefined : local.server}
              checking={checking}
              onRecheck={() => void recheck()}
            />
          ) : null}
        </div>
      );
      primary = (
        <PocketButton variant="primary" size="lg" data-testid="onboarding-next-step" onClick={next}>
          <span>下一步：开启空间</span>
          <ArrowRight size={15} />
        </PocketButton>
      );
      break;
    }

    case "workspace":
      body = (
        <div className="stack" style={{ gap: 10 }} data-testid="onboarding-step-workspace">
          <button
            type="button"
            className="wf-action-card is-featured"
            data-testid="onboarding-open-first-chat"
            onClick={finish}
          >
            <div className="wf-action-icon">
              <MessageSquarePlus size={18} />
            </div>
            <div className="grow min-w-0">
              <div className="wf-card-title">进入主工作台，发起第一条对话</div>
              <div className="faint" style={{ fontSize: "calc(12px * var(--ts, 1))" }}>
                立刻开始与主助理或已上线电脑上的开发 Agent 协作。
              </div>
            </div>
            <ArrowRight size={16} className="wf-muted-icon" />
          </button>

          <button
            type="button"
            className="wf-action-card"
            data-testid="onboarding-step2-import"
            onClick={() => openWorkspaceImportModal()}
          >
            <div className="wf-action-icon">
              <FolderInput size={18} />
            </div>
            <div className="grow min-w-0">
              <div className="wf-card-title">导入本机已有工作区</div>
              <div className="faint" style={{ fontSize: "calc(12px * var(--ts, 1))" }}>
                把现有项目目录与历史会话一键带入 Atmamis。
              </div>
            </div>
            <ArrowRight size={16} className="wf-muted-icon" />
          </button>
        </div>
      );
      primary = (
        <PocketButton variant="primary" size="lg" data-testid="onboarding-next-step" onClick={next}>
          <span>下一步：扫码连手机</span>
          <ArrowRight size={15} />
        </PocketButton>
      );
      break;

    case "relay":
      body = (
        <div className="stack" style={{ gap: 12 }}>
          <div className="explainer">{RELAY_EXPLAINER}</div>
          {connected ? (
            <div className="choice-card primary">
              <div className="grow">
                <div className="choice-title">已连接：{serverLabel(server)}</div>
                <div className="faint">如需切换其他服务器，可在下方重新连接。</div>
              </div>
              <Check size={18} />
            </div>
          ) : null}
          <ConnectRelayPanel initialError={initialError} autoFocus onConnected={() => go("local")} />
        </div>
      );
      primary = connected ? (
        <PocketButton variant="primary" size="lg" onClick={() => go("local")}>
          <span>继续 3 步引导</span>
          <ArrowRight size={15} />
        </PocketButton>
      ) : (
        <PocketButton variant="ghost" disabled={busyDemo} onClick={() => void enterDemo()}>
          <Sparkles size={15} />
          <span>先看演示</span>
        </PocketButton>
      );
      break;

    case "phone":
      body = (
        <div className="stack" style={{ gap: 12 }} data-testid="onboarding-step-phone">
          {phoneName ? (
            <div className="choice-card primary">
              <Check size={18} />
              <span>已配对手机 · {phoneName}</span>
            </div>
          ) : (
            <PairPhonePanel onNeedRelay={() => go("relay")} onPaired={setPhoneName} />
          )}
        </div>
      );
      primary = (
        <PocketButton
          variant="primary"
          size="lg"
          data-testid="onboarding-finish-btn"
          onClick={finish}
        >
          <span>{phoneName ? "完成并进入工作台" : "进入工作台"}</span>
          <ArrowRight size={15} />
        </PocketButton>
      );
      break;

    case "voice":
      body = <VoiceInputSetup compact />;
      primary = (
        <PocketButton variant="primary" size="lg" onClick={next}>
          <span>下一步</span>
          <ArrowRight size={15} />
        </PocketButton>
      );
      break;

    case "done": {
      const rows: Array<{ label: string; ok: boolean; note: string }> = [
        { label: "这台电脑", ok: Boolean(local?.configured), note: local?.configured ? "已上线" : "待运行 atma up" },
        { label: "中转服务器", ok: connected, note: connected ? serverLabel(server) : "未连接" },
        {
          label: "手机",
          ok: Boolean(phoneName),
          note: phoneName ?? (skipped.has("phone") ? "稍后可在侧栏扫码连接" : "随时可在侧栏扫码连接"),
        },
        ...(isTauri()
          ? [{ label: "语音唤醒", ok: voiceEnabled, note: voiceEnabled ? "已开启" : "未开启" }]
          : []),
      ];
      body = (
        <div className="stack" style={{ gap: 14 }}>
          <div className={frame ? "wf-mascot" : "onboard-hero compact"}>
            <XiaoyangOrb mood="yay" size={frame ? 76 : 86} />
          </div>
          <div className="summary-list">
            {rows.map((r) => (
              <div key={r.label} className="summary-row">
                {r.ok ? <Check size={16} className="ok" /> : <Circle size={14} className="dim" />}
                <span className="summary-label">{r.label}</span>
                <span className="faint grow truncate">{r.note}</span>
              </div>
            ))}
          </div>
        </div>
      );
      primary = (
        <PocketButton variant="primary" size="lg" data-testid="onboarding-finish-btn" onClick={finish}>
          <span>进入 Atmamis</span>
          <ArrowRight size={15} />
        </PocketButton>
      );
      break;
    }
  }

  const showSkipWorkbench = inQuickStart && (connected || overlay);

  if (frame) {
    return (
      // Only the modal header acts as a drag region so top/corner OS resize cursors remain free.
      <div className="wf-root" role="dialog" aria-modal="true" aria-label="新手引导" data-testid="onboarding-dialog">
        <div className="wf-card">
          <header className="wf-head" data-tauri-drag-region="deep">
            <ProductBrandAvatar size={18} radius={4} testId="onboarding-product-brand-avatar" />
            <span className="wf-head-title">Atmamis</span>
            <span className="wf-beta">BETA</span>
            <span className="grow" />
            {showSkipWorkbench ? (
              <button
                type="button"
                className="wf-text-btn"
                data-testid="onboarding-skip-to-workbench"
                onClick={skipToWorkbench}
              >
                跳过进入工作台
              </button>
            ) : null}
            {canClose ? (
              <button
                type="button"
                className="wf-x"
                onClick={close}
                aria-label="关闭引导，稍后再说"
                title="稍后再说（可在设置中重新查看新手引导）"
              >
                <X size={15} />
              </button>
            ) : null}
          </header>
          <div className="wf-body">
            {quickStartStepper}
            {step !== "welcome" ? (
              <div className="wf-step-header">
                <h2 className="wf-title">{TITLES[step]}</h2>
                {STEP_SUBTITLES[step] ? <p className="wf-step-sub">{STEP_SUBTITLES[step]}</p> : null}
              </div>
            ) : null}
            {body}
          </div>
          {step !== "welcome" ? (
            <footer className="wf-foot">
              <div className="wf-dots" aria-label={`第 ${Math.max(1, idx + 1)} 步，共 ${ORDER.length} 步`}>
                {ORDER.map((s, i) => (
                  <span key={s} className={`wf-dot${i === idx ? " on" : i < idx ? " past" : ""}`} />
                ))}
              </div>
              <span className="grow" />
              <button type="button" className="wf-text-btn" onClick={back}>
                <ArrowLeft size={14} />
                <span>上一步</span>
              </button>
              {inQuickStart && step !== "phone" ? (
                <button type="button" className="wf-text-btn" onClick={skipStep}>
                  跳过此步
                </button>
              ) : null}
              {primary}
            </footer>
          ) : null}
        </div>
        <WorkspaceImportModal />
      </div>
    );
  }

  return (
    <div
      className={`onboard-root${overlay ? " overlay" : ""}`}
      role="dialog"
      aria-modal={overlay}
      aria-label="新手引导"
      data-testid="onboarding-dialog"
    >
      <div className="onboard-card">
        <header className="onboard-head">
          <div className="onboard-dots" aria-label={`第 ${Math.max(1, idx + 1)} 步，共 ${ORDER.length} 步`}>
            {ORDER.map((s, i) => (
              <span key={s} className={`onboard-dot${i === idx ? " on" : i < idx ? " past" : ""}`} />
            ))}
          </div>
          <div className="row" style={{ gap: 6, alignItems: "center" }}>
            {showSkipWorkbench ? (
              <button
                type="button"
                className="link-btn"
                data-testid="onboarding-skip-to-workbench"
                onClick={skipToWorkbench}
              >
                跳过进入工作台
              </button>
            ) : null}
            {canClose ? (
              <button type="button" className="side-icon-btn" onClick={close} aria-label="关闭引导，稍后再说">
                <X size={16} />
              </button>
            ) : null}
          </div>
        </header>
        {quickStartStepper}
        {step !== "welcome" ? (
          <div className="wf-step-header">
            <h1 className="onboard-title cute-font">{TITLES[step]}</h1>
            {STEP_SUBTITLES[step] ? <p className="wf-step-sub">{STEP_SUBTITLES[step]}</p> : null}
          </div>
        ) : null}
        <div className="onboard-body">{body}</div>
        {step !== "welcome" ? (
          <footer className="onboard-foot">
            <PocketButton variant="ghost" onClick={back}>
              <ArrowLeft size={15} />
              <span>上一步</span>
            </PocketButton>
            <div className="row wrap" style={{ gap: 8, justifyContent: "flex-end" }}>
              {inQuickStart && step !== "phone" ? (
                <button type="button" className="link-btn" onClick={skipStep}>
                  跳过此步
                </button>
              ) : null}
              {primary}
            </div>
          </footer>
        ) : null}
      </div>
      <WorkspaceImportModal />
    </div>
  );
}
