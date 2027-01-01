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
  ChevronDown,
  MessageSquarePlus,
  RefreshCw,
  Play,
  Terminal,
} from "lucide-react";
import { readOfficialRelayUrl, type PairResponse } from "@herdr-pocket/protocol";
import { modalStackStore, PocketBadge, PocketButton, useToast } from "../components/PocketUI";
import { WorkspaceImportModal } from "../components/WorkspaceImportModal";
import { openWorkspaceImportModal } from "../lib/workspaceImportClient";
import { ProductBrandAvatar } from "../components/ProductBrandAvatar";
import { XiaoyangOrb } from "../components/MascotAndVendor";
import { AddDeviceModal } from "./DevicesView";
import { SetupChecklist } from "./SetupChecklist";
import { QuickRelayGuide } from "./QuickRelayGuide";
import { ConnectRelayPanel } from "../components/ConnectRelayPanel";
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
import { beginGuidedDemo, DEMO_URL, isMockServer } from "../lib/mock";
import { ChatDisplayModeControl, TextScaleStepper } from "./settings/FramePanes";
import "../styles/welcome.css";
import { native } from "../lib/native";
import { voiceReady } from "../lib/onboarding";
import { markOnboardingStepCompleted } from "../lib/onboardingState";
import { settingsStore, updateSettings } from "../lib/store";
import { logger } from "../lib/log";

export type OnboardStep = "start" | "welcome" | "local" | "relay" | "workspace" | "phone" | "voice" | "done";

/** Post-login 3-step lightweight onboarding sequence. */
const QUICK_START_STEPS: readonly { id: OnboardStep; num: number; label: string }[] = [
  { id: "local", num: 1, label: "连接电脑" },
  { id: "workspace", num: 2, label: "开启空间" },
  { id: "phone", num: 3, label: "扫码连手机" },
];

const ORDER: OnboardStep[] = ["welcome", "local", "workspace", "phone", "done"];

const TITLES: Record<OnboardStep, string> = {
  welcome: "欢迎使用 Atmamis",
  start: "开始使用 Atmamis",
  local: "连接你的电脑",
  relay: "连接工作台",
  workspace: "从哪里开始？",
  phone: "扫码连接手机",
  voice: "语音唤醒与声纹（可选）",
  done: "准备就绪",
};

const STEP_SUBTITLES: Partial<Record<OnboardStep, string>> = {
  phone: "在手机上查看进度、回复消息。也可以稍后再连。",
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
  onPaired,
}: {
  onPaired?: (pair?: PairResponse) => void;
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
  const [preferences, setPreferences] = useState(false);
  const [addingComputer, setAddingComputer] = useState(false);
  const [busyDemo, setBusyDemo] = useState(false);
  const [directRelay, setDirectRelay] = useState(false);
  const [phoneName, setPhoneName] = useState<string | null>(null);

  const connected = Boolean(server && !isMockServer(server));
  const sameHost = Boolean(local?.configured && server && local.server?.replace(/\/+$/, "") === server.replace(/\/+$/, ""));
  const officialRelayUrl = readOfficialRelayUrl();
  const hasOfficialRelay = Boolean(officialRelayUrl);
  const idx = ORDER.indexOf(step);
  const checklist = initialStep === "start";
  const inQuickStart = !checklist && (step === "local" || step === "workspace" || step === "phone");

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
    if (sameHost && local?.running) {
      markOnboardingStepCompleted("connect");
    }
  }, [sameHost, local?.running]);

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
    if (checklist) return go("start");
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
  }, [checklist, directRelay, go, idx, step]);

  const finish = useCallback(() => {
    if (!settingsStore.get().server) return go("welcome");
    if (step === "workspace") markOnboardingStepCompleted("workspace");
    if (phoneName) markOnboardingStepCompleted("phone");
    updateSettings({ onboarding: "done" });
    logger.info("onboarding", "entered workbench from " + step);
    onClose(true);
  }, [go, onClose, phoneName, step]);

  const paired = (pair?: PairResponse) => {
    if (onPaired) onPaired(pair);
    else go("local");
  };

  const close = useCallback(() => {
    if (step === "start") return finish();
    if (settingsStore.get().onboarding !== "done") updateSettings({ onboarding: "later" });
    onClose(false);
  }, [finish, onClose, step]);

  const canClose = Boolean(server);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.key !== "Escape" || busyDemo || modalStackStore.get().stack.length) return;
      if (preferences) {
        e.preventDefault();
        setPreferences(false);
        return;
      }
      if (canClose || step !== "welcome") {
        e.preventDefault();
        if (step === "welcome" || step === "start") close();
        else back();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [back, busyDemo, canClose, close, preferences, step]);

  const copyAtmaUp = async () => {
    const ok = await copyToClipboard(ATMA_UP_CMD);
    setCopiedUp(ok);
    toast(ok ? "已复制 atma up" : "复制失败，请手动复制", !ok);
  };

  const enterDemo = async (guided: boolean) => {
    if (busyDemo || connected) return;
    const cancel = guided ? beginGuidedDemo() : null;
    setBusyDemo(true);
    try {
      await completePairing(DEMO_URL, "DEMO-0000", defaultDeviceName());
      updateSettings({ onboarding: guided ? "new" : "later" });
      onDemo?.();
      if (!guided) toast("本地演示，不会影响你的真实工作区");
      onClose(false);
    } catch (err) {
      toast((err as Error).message, true);
    } finally {
      cancel?.();
      setBusyDemo(false);
    }
  };

  const quickStartStepper = inQuickStart ? (
    <div className="wf-stepper-bar" data-testid="onboarding-3step-bar" aria-label="开始使用引导步骤">
      {QUICK_START_STEPS.map((item) => {
        const active = item.id === step;
        return (
          <button
            key={item.id}
            type="button"
            className={`wf-step-pill${active ? " is-active" : ""}`}
            data-testid={`onboarding-step-pill-${item.num}`}
            aria-current={active ? "step" : undefined}
            onClick={() => go(item.id)}
          >
            <span className="wf-step-num">{item.num}</span>
            <span>{item.label}</span>
          </button>
        );
      })}
    </div>
  ) : null;

  let body: React.ReactNode = null;
  let primary: React.ReactNode = null;

  switch (step) {
    case "start":
      body = (
        <SetupChecklist
          localOnline={Boolean(sameHost && local?.running)}
          onComputer={() => sameHost ? go("local") : setAddingComputer(true)}
          onPhone={() => go("phone")}
        />
      );
      primary = (
        <PocketButton variant="primary" size="lg" data-testid="setup-enter" onClick={finish}>
          进入工作台 <ArrowRight size={15} />
        </PocketButton>
      );
      break;

    case "welcome":
      body = (
        <div className="wf-welcome">
          <div className="wf-routes" hidden={preferences}>
            <div className="wf-brand-hero" data-testid="onboarding-hero">
              <div className="wf-brand-mark">
                <ProductBrandAvatar
                  size={64}
                  testId={frame ? "onboarding-hero-brand-avatar" : "onboarding-product-brand-avatar"}
                />
              </div>
              <div className="wf-brand-copy">
                <h2 className="wf-hero-heading">欢迎使用 Atmamis</h2>
                <p className="wf-hero-sub" data-testid={hasOfficialRelay ? undefined : "onboarding-value-prop"}>
                  在电脑上安排任务，用手机跟进进度。
                </p>
              </div>
            </div>

            {hasOfficialRelay ? (
              <div className="stack" data-testid="onboarding-official-hk-first">
                <div data-testid="onboarding-value-prop">
                  <OfficialServerLoginCard
                    fixedServer={officialRelayUrl}
                    introductory
                    defaultExpanded
                    autoConnectOnSignIn
                    onConnected={paired}
                  />
                </div>
              </div>
            ) : null}

            <div className="wf-secondary-section" data-testid="onboarding-secondary-options">
              <PocketButton
                variant={hasOfficialRelay ? "soft" : "primary"}
                size="lg"
                disabled={busyDemo}
                data-testid="onboarding-connect-relay-btn"
                onClick={() => {
                  setDirectRelay(true);
                  go("relay");
                }}
              >
                {connected ? "更换连接" : "快速初始化"}
                <ArrowRight size={16} />
              </PocketButton>
              {!connected && <p className="wf-route-note">自建推荐 Cloudflare Tunnel · 也可使用邀请链接</p>}
              {!connected && !hasOfficialRelay && (
                <PocketButton
                  variant="ghost"
                  className="wf-text-btn"
                  disabled={busyDemo}
                  data-testid="onboarding-demo-btn"
                  onClick={() => void enterDemo(true)}
                >
                  <Play size={15} />
                  {busyDemo ? "正在打开…" : "试用本地演示"}
                </PocketButton>
              )}
            </div>

          </div>
          <PocketButton
            className="wf-text-btn wf-more"
            variant="ghost"
            data-testid="onboarding-more"
            aria-expanded={preferences}
            onClick={() => setPreferences(!preferences)}
          >
            {preferences ? <><ArrowLeft size={14} /> 返回</> : <>更多选项 <ChevronDown size={14} /></>}
          </PocketButton>
          <section className="wf-preferences" hidden={!preferences}>
            <h2 className="wf-title">更多选项</h2>
            <div className="wf-utility-row">
              {!connected && hasOfficialRelay && (
                <PocketButton variant="ghost" disabled={busyDemo} data-testid="onboarding-demo-btn" onClick={() => void enterDemo(true)}>
                  <Play size={15} />
                  试用本地演示
                </PocketButton>
              )}
              <PocketButton variant="ghost" data-testid="onboarding-workspace-import-btn" onClick={() => openWorkspaceImportModal()}>
                <FolderInput size={15} />
                导入本机工作区
              </PocketButton>
              {connected && isTauri() && (
                <PocketButton variant="ghost" onClick={() => { setPreferences(false); setDirectRelay(false); go("local"); }}>
                  <Laptop size={15} />
                  检查本机
                </PocketButton>
              )}
              {!connected && (
                <PocketButton variant="ghost" disabled={busyDemo} onClick={() => void enterDemo(false)}>
                  <Play size={15} />
                  多会话演示
                </PocketButton>
              )}
            </div>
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
          </section>
        </div>
      );
      break;

    case "local": {
      const hostOnline = Boolean(local?.configured && local.running && (!checklist || sameHost));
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
                        : "在电脑终端运行以下命令"}
                  </div>
                  <div className="faint" style={{ fontSize: "calc(12px * var(--ts, 1))" }}>
                    {hostOnline
                      ? "这台电脑上的会话与 Agent 会自动出现在工作台。"
                      : "启动后点「重新检测」，查看这台电脑是否在线。"}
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
      primary = !checklist && (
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
              <div className="wf-card-title">打开工作台</div>
              <div className="faint" style={{ fontSize: "calc(12px * var(--ts, 1))" }}>
                开始对话，或继续上次的工作。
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
                选择本机的项目和历史会话。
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
          {connected ? (
            <div className="choice-card primary">
              <div className="grow">
                <div className="choice-title">已连接：{serverLabel(server)}</div>
                <div className="faint">如需切换其他服务器，可在下方重新连接。</div>
              </div>
              <Check size={18} />
            </div>
          ) : null}
          {!connected && !initialError && <QuickRelayGuide />}
          <ConnectRelayPanel onboarding initialError={initialError} autoFocus={connected || Boolean(initialError)} onConnected={paired} />
        </div>
      );
      primary = connected && (
        <PocketButton variant="ghost" onClick={() => go("local")}>继续使用当前连接</PocketButton>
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
          data-testid={phoneName ? "onboarding-finish-btn" : "onboarding-skip-to-workbench"}
          onClick={finish}
        >
          <span>{phoneName ? "完成并进入工作台" : "暂不连接，进入工作台"}</span>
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
          note: phoneName ?? "稍后可在侧栏扫码连接",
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

  return (
    <div
      className="wf-root"
      role="dialog"
      aria-modal={overlay || frame}
      aria-label="新手引导"
      data-testid="onboarding-dialog"
      data-step={step}
    >
      <header className="wf-head" data-tauri-drag-region="deep">
        {canClose && step !== "start" && (
          <PocketButton variant="ghost" size="sm" disabled={busyDemo} onClick={close} title="可在设置中重新打开引导">
            返回工作台
          </PocketButton>
        )}
      </header>
      <div className="wf-body" key={step}>
        <main className="wf-card">
          {step !== "welcome" && (
            <>
              {step !== "start" && (
                <PocketButton variant="ghost" className="wf-text-btn" data-testid="onboarding-back" onClick={back}>
                  <ArrowLeft size={15} />
                  {checklist ? "入门清单" : "返回"}
                </PocketButton>
              )}
              {quickStartStepper}
              <div className="wf-step-header">
                <h2 className="wf-title">{step === "relay" && !connected && !initialError ? "快速初始化" : TITLES[step]}</h2>
                {step === "start" && <p className="wf-step-sub">任选一项开始，也可以从设置中重新打开。</p>}
                {STEP_SUBTITLES[step] && <p className="wf-step-sub">{STEP_SUBTITLES[step]}</p>}
              </div>
            </>
          )}
          {body}
          {primary && <footer className="wf-foot">{primary}</footer>}
        </main>
      </div>
      {addingComputer && (
        <AddDeviceModal open onOpenChange={open => {
          setAddingComputer(open);
          if (!open) void recheck();
        }} />
      )}
      <WorkspaceImportModal />
    </div>
  );
}
