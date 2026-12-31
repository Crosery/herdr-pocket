import { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, Check, Circle, FolderInput, Laptop, Link2, Sparkles, X } from "lucide-react";
import { readOfficialRelayUrl } from "@herdr-pocket/protocol";
import { PocketButton, useToast } from "../components/PocketUI";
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
import { defaultDeviceName, getHostdStatus, isTauri, type HostdLocalStatus } from "../lib/bridge";
import { completePairing } from "../lib/relay";
import { DEMO_URL, isMockServer } from "../lib/mock";
import { assetUrl } from "../lib/bridge";
import { ChatDisplayModeControl, TextScaleStepper } from "./settings/FramePanes";
import "../styles/welcome.css";
import { native } from "../lib/native";
import { voiceReady } from "../lib/onboarding";
import { settingsStore, updateSettings } from "../lib/store";
import { logger } from "../lib/log";


export type OnboardStep = "welcome" | "local" | "relay" | "phone" | "voice" | "done";
const ORDER: OnboardStep[] = ["welcome", "local", "relay", "phone", "voice", "done"];
const TITLES: Record<OnboardStep, string> = {
  welcome: "欢迎使用 Atmamis",
  local: "检查这台电脑",
  relay: "连接中转服务器",
  phone: "扫码连接手机",
  voice: "语音唤醒与声纹（可选）",
  done: "都准备好了",
};

/** Step headings inside the desktop welcome frame (its header already says 欢迎使用). */
const FRAME_TITLES: Record<OnboardStep, string> = {
  ...TITLES,
  welcome: "从哪里开始？",
};

/**
 * First-run guide (docs/design/desktop-v2.md section 5). Full screen when there is no
 * session yet; an overlay over the app when reopened from Settings or resumed after the
 * automatic local login. Every step can go back or be skipped.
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
  /** Desktop shell v3: a Herdr-style welcome frame over the window (docs/design/desktop-v2.md). */
  frame?: boolean;
  onClose: (finished: boolean) => void;
}) {
  const theme = settingsStore.use((s) => s.theme);
  const toast = useToast();
  const server = settingsStore.use((s) => s.server);
  const [step, setStep] = useState<OnboardStep>(initialStep);
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  useEffect(() => {
    if (step !== "done" || !isTauri() || !native.voiceSupported()) return;
    let valid = true;
    void native.getVoiceRuntime().then(runtime => {
      if (valid) setVoiceEnabled(voiceReady(isTauri(), runtime));
    }).catch(() => {});
    return () => { valid = false; setVoiceEnabled(false); };
  }, [step]);
  const [local, setLocal] = useState<HostdLocalStatus | null | undefined>(undefined);
  const [checking, setChecking] = useState(false);
  const [skipped, setSkipped] = useState<Set<OnboardStep>>(new Set());
  const [busyDemo, setBusyDemo] = useState(false);
  const [directRelay, setDirectRelay] = useState(false);
  const [phoneName, setPhoneName] = useState<string | null>(null);

  const connected = Boolean(server && !isMockServer(server));
  const officialRelayUrl = readOfficialRelayUrl();
  const hasOfficialRelay = Boolean(officialRelayUrl);
  const idx = ORDER.indexOf(step);

  const recheck = async () => {
    setChecking(true);
    setLocal(await getHostdStatus());
    setChecking(false);
  };

  useEffect(() => {
    void recheck();
  }, []);

  useEffect(() => {
    logger.info("onboarding", `step ${step}`);
  }, [step]);
  useEffect(() => { setPhoneName(null); }, [server]);

  const go = (to: OnboardStep) => setStep(to);
  const next = () => go(ORDER[Math.min(ORDER.length - 1, idx + 1)]!);
  const back = () => go(step === "relay" && directRelay ? "welcome" : ORDER[Math.max(0, idx - 1)]!);
  const skip = () => {
    setSkipped((prev) => new Set(prev).add(step));
    next();
  };

  const finish = () => {
    updateSettings({ onboarding: "done" });
    logger.info("onboarding", `finished; skipped: ${[...skipped].join(", ") || "none"}`);
    onClose(true);
  };

  const close = () => {
    // Closing before the end leaves the guide for later; Settings can reopen it.
    if (settingsStore.get().onboarding !== "done") updateSettings({ onboarding: "later" });
    onClose(false);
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

  // Without a server, the app can't open behind the guide: the relay step has no "skip",
  // only the demo as the other way out.
  const canSkip = step !== "welcome" && step !== "phone" && step !== "done" && !(step === "relay" && !server);
  const canClose = overlay || Boolean(server);

  let body: React.ReactNode = null;
  let primary: React.ReactNode = null;

  switch (step) {
    case "welcome":
      body = (
        <div className="wf-welcome">
          {hasOfficialRelay ? (
            <div className="stack" style={{ gap: 10, marginBottom: 14 }} data-testid="onboarding-official-hk-first">
              <OfficialServerLoginCard
                fixedServer={officialRelayUrl}
                defaultExpanded
                autoConnectOnSignIn
                onConnected={() => go("phone")}
              />
            </div>
          ) : null}
          <div className="wf-tasks">
            <PocketButton
              variant={hasOfficialRelay ? "soft" : "primary"}
              size="lg"
              data-testid="onboarding-connect-relay-btn"
              onClick={() => { setDirectRelay(true); go("relay"); }}
            >
              <Link2 size={17} />{hasOfficialRelay ? "使用自建服务器 / 配对码" : "连接已有服务器"}
            </PocketButton>
            {isTauri() && <PocketButton variant="soft" size="lg" onClick={() => { setDirectRelay(false); go("local"); }}>
              <Laptop size={17} />接入这台电脑
            </PocketButton>}
            <PocketButton variant="ghost" disabled={busyDemo} onClick={() => void enterDemo()}>
              <Sparkles size={15} />{busyDemo ? "正在进入…" : "体验演示"}
            </PocketButton>
            <PocketButton
              variant="ghost"
              data-testid="onboarding-workspace-import-btn"
              onClick={() => openWorkspaceImportModal()}
            >
              <FolderInput size={15} />从本机已有工作区导入
            </PocketButton>
          </div>
          <details className="wf-preferences">
            <summary>外观与对话</summary>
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
                  <button key={v} role="radio" aria-checked={theme === v} className={theme === v ? "on" : ""} onClick={() => updateSettings({ theme: v })}>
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

    case "local":
      body =
        local === undefined ? (
          <div className="muted">正在检查这台电脑…</div>
        ) : local === null ? (
          <div className="stack">
            <div className="muted">
              {isTauri() ? "没读到这台电脑的 atma 状态。" : "当前不是桌面版，不需要检查本机。"}
              只想查看别的电脑上的 Agent，直接下一步就行。
            </div>
          </div>
        ) : (
          <div className="stack" style={{ gap: 14 }}>
            <div className="muted">
              {local.configured
                ? `这台电脑已登录 atma（${local.deviceName || "本机"}），它的 Agent 会自动出现在 Atmamis 里。`
                : missingRequiredDeps(local)
                  ? "要让这台电脑上的 Agent 出现在 Atmamis 里，标红的程序都要装好。只想看别的电脑，可以跳过。"
                  : "程序都装好了，还差登录：连上中转服务器后，在终端运行 atma up 即可（兼容 hrp up）。"}
            </div>
            <LocalHostDeps status={local} server={connected ? server ?? undefined : local.server} checking={checking} onRecheck={() => void recheck()} />
          </div>
        );
      primary = (
        <PocketButton variant="primary" size="lg" onClick={next}>
          <span>下一步</span>
          <ArrowRight size={16} />
        </PocketButton>
      );
      break;

    case "relay":
      body = (
        <div className="stack" style={{ gap: 14 }}>
          <div className="explainer">{RELAY_EXPLAINER}</div>
          {connected ? (
            <div className="choice-card primary">
              <div className="grow">
                <div className="choice-title">已连接：{serverLabel(server)}</div>
                <div className="faint">要换一个服务器，可以在下面重新连接。</div>
              </div>
              <Check size={18} />
            </div>
          ) : null}
          <ConnectRelayPanel initialError={initialError} autoFocus onConnected={() => go("phone")} />
        </div>
      );
      primary = connected ? (
        <PocketButton variant="primary" size="lg" onClick={next}>
          <span>下一步</span>
          <ArrowRight size={16} />
        </PocketButton>
      ) : (
        <PocketButton variant="ghost" disabled={busyDemo} onClick={() => void enterDemo()}>
          <Sparkles size={15} />
          <span>暂时没有服务器，先看演示</span>
        </PocketButton>
      );
      break;

    case "phone":
      body = phoneName ? <div className="choice-card primary"><Check size={18} />已配对 · {phoneName}</div> :
        <PairPhonePanel onNeedRelay={() => go("relay")} onPaired={setPhoneName} />;
      primary = (
        <PocketButton variant={phoneName ? "primary" : "soft"} size="lg" onClick={phoneName ? next : skip}>
          <span>{phoneName ? "下一步" : "稍后连接"}</span>
          <ArrowRight size={16} />
        </PocketButton>
      );
      break;

    case "voice":
      body = <VoiceInputSetup compact />;
      primary = (
        <PocketButton variant="primary" size="lg" onClick={next}>
          <span>下一步</span>
          <ArrowRight size={16} />
        </PocketButton>
      );
      break;

    case "done": {
      const rows: Array<{ label: string; ok: boolean; note: string }> = [
        { label: "这台电脑", ok: Boolean(local?.configured), note: local?.configured ? "已登录" : "未登录，只查看别的电脑" },
        { label: "中转服务器", ok: connected, note: connected ? serverLabel(server) : "未连接" },
        { label: "手机", ok: Boolean(phoneName), note: phoneName ?? (skipped.has("phone") ? "已跳过，随时可在侧栏扫码连接" : "随时可在侧栏扫码连接") },
        { label: "快捷键唤醒", ok: voiceEnabled, note: voiceEnabled ? "已开启" : "未开启" },
      ];
      body = (
        <div className="stack" style={{ gap: 14 }}>
          <div className={frame ? "wf-mascot" : "onboard-hero compact"}>
            <XiaoyangOrb mood="yay" size={frame ? 80 : 92} />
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
        <PocketButton variant="primary" size="lg" onClick={finish}>
          <span>进入 Pocket</span>
          <ArrowRight size={16} />
        </PocketButton>
      );
      break;
    }
  }

  if (frame) {
    return (
      // Only the modal header acts as a drag region so top/corner OS resize cursors remain free.
      <div className="wf-root" role="dialog" aria-modal="true" aria-label="新手引导">
        <div className="wf-card">
          <header className="wf-head" data-tauri-drag-region="deep">
            <ProductBrandAvatar size={18} radius={4} testId="onboarding-product-brand-avatar" />
            <span className="wf-head-title">欢迎使用 Atmamis</span>
            <span className="wf-beta">BETA</span>
            <span className="grow" />
            {canClose ? (
              <button className="wf-x" onClick={close} aria-label="关闭引导，稍后再说" title="稍后再说（设置 › 关于 里能重新打开）">
                <X size={15} />
              </button>
            ) : null}
          </header>
          <div className="wf-body">
            <h2 className="wf-title">{FRAME_TITLES[step]}</h2>
            {body}
          </div>
          {step !== "welcome" && <footer className="wf-foot">
            <div className="wf-dots" aria-label={`第 ${idx + 1} 步，共 ${ORDER.length} 步`}>
              {ORDER.map((s, i) => (
                <span key={s} className={`wf-dot${i === idx ? " on" : i < idx ? " past" : ""}`} />
              ))}
            </div>
            <span className="grow" />
            {idx > 0 ? (
              <button className="wf-text-btn" onClick={back}>
                <ArrowLeft size={14} />
                <span>上一步</span>
              </button>
            ) : null}
            {canSkip ? (
              <button className="wf-text-btn" onClick={skip}>
                跳过
              </button>
            ) : null}
            {primary}
          </footer>}
        </div>
        <WorkspaceImportModal />
      </div>
    );
  }

  return (
    <div className={`onboard-root${overlay ? " overlay" : ""}`} role="dialog" aria-modal={overlay} aria-label="新手引导">
      <div className="onboard-card">
        <header className="onboard-head">
          <div className="onboard-dots" aria-label={`第 ${idx + 1} 步，共 ${ORDER.length} 步`}>
            {ORDER.map((s, i) => (
              <span key={s} className={`onboard-dot${i === idx ? " on" : i < idx ? " past" : ""}`} />
            ))}
          </div>
          {canClose ? (
            <button className="side-icon-btn" onClick={close} aria-label="关闭引导，稍后再说">
              <X size={16} />
            </button>
          ) : null}
        </header>
        <h1 className="onboard-title cute-font">{TITLES[step]}</h1>
        <div className="onboard-body">{body}</div>
        {step !== "welcome" && <footer className="onboard-foot">
          {idx > 0 ? (
            <PocketButton variant="ghost" onClick={back}>
              <ArrowLeft size={15} />
              <span>上一步</span>
            </PocketButton>
          ) : (
            <span />
          )}
          <div className="row wrap" style={{ gap: 8, justifyContent: "flex-end" }}>
            {canSkip ? (
              <button className="link-btn" onClick={skip}>
                跳过这一步
              </button>
            ) : null}
            {primary}
          </div>
        </footer>}
      </div>
      <WorkspaceImportModal />
    </div>
  );
}
