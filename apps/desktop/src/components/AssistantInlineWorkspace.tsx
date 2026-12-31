import { Suspense, lazy, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity, ArrowLeft, Calendar, Check, ChevronRight, Clock, Copy, ExternalLink, Globe,
  KeyRound, Laptop, Loader2, Phone, Plus, QrCode,
  RefreshCw, ShieldCheck, Sparkles, Trash2, X,
} from "lucide-react";
import { SocialBrandIcon } from "./SocialBrandIcons";
import {
  isPhoneQrKind, phoneChannelName, phoneChannels, phoneConnectorKind, phoneConnectorStatus, type PhoneConnectionPage,
} from "../lib/phoneConnectionCatalog";
import { PhoneExternalConnection } from "./PhoneExternalConnection";
import { PhoneManagedConnection } from "./PhoneManagedConnection";
import { refreshPhoneConnections, usePhoneConnections } from "./usePhoneConnections";
import { fitPhoneSourceRows } from "./fitPhoneSourceRows";
import { phoneSyncEpoch } from "../lib/phoneSyncState";
const LazyFeishuSocialAccountsEnhance = lazy(() =>
  import("./FeishuSocialAccountsEnhance").then((m) => ({ default: m.FeishuSocialAccountsEnhance })),
);
import {
  ACP_INLINE_INITIAL_VISIBLE_MODELS, ACP_INLINE_SEARCH_THRESHOLD, ACP_PICKER_PAGE_INCREMENT,
  COMMON_ACP_HARNESS_CATALOG, OFFICIAL_ASSISTANT_PLUGIN_CATALOG, QR_COMPLETE_AUTO_RETURN_MS,
  clampAcpModelEffort, filterAndWindowAcpModels, formatAcpHarnessLabel, formatEffortLabel,
  isSocialProvisionCompleteStatus, mergeAcpHarnessModelChoices, resolveAcpModelThinkingLevels,
  type AcpHarnessInfoView, type AcpModelOptionView,
  type AssistantConnectorConfig, type AssistantExecutionMode,
  type Device, type SideAssistantAuditEntry,
} from "@herdr-pocket/protocol";
import {
  AcpHarnessGridPicker,
  AssistantDrawerModelsQuickPanel,
  AssistantReplyEnginePanel,
} from "./AcpHarnessGridPicker";
import {
  PRESET_AUTOMATIONS, activePresetTask, applyAssistantOnboarding, assistantActionError,
  deleteAssistantReminder, assistantConfigStore, assistantStore, cancelSocialProvision, completeDemoSocialProvision,
  connectFeishuManual, connectSocialManual, fetchAcpHarnesses, fetchAcpModels, fetchSideAssistantAudit,
  loadAssistantConfig, pollSocialProvision, resolveAssistantPlugins, startSocialProvision,
  type SocialProvisionAttemptView, type SocialQrPlatform,
} from "../lib/assistant";
import { PROFILE_ICON } from "./RadioCommand";
import { openBotActivityPanel } from "../lib/botCollaborationClient";
import { autoResumeStore, setAutoWakeSleepingOnOpen, setDefaultAutoResumeEnabled } from "../lib/autoResume";
import { liveStore, settingsStore } from "../lib/store";
import { isMockServer } from "../lib/mock";
import { assistantAvatarStore, resolveAssistantDisplayName } from "../lib/assistantAvatarStore";
import { assistantDriverStore } from "../lib/assistantDriver";
import { voiceCallStore } from "../lib/voiceCall";
import { openSettingsFrame, openTasksPage } from "../shell/shellStore";
import { deleteTaskCard, taskBoardStore } from "../lib/taskBoardStore";
import { AssistantSettings, type AssistantTab } from "../views/settings/AssistantSettings";
import { AssistantMemoryPane } from "../views/settings/AssistantMemoryPane";
import {
  PocketBadge,
  PocketButton,
  PocketCard,
  PocketCheckbox,
  PocketIconButton,
  PocketInput,
  PocketSelect,
  PocketSwitch,
  useToast,
} from "./PocketUI";
import { BotSidePanel } from "./BotSidePanel";
import { BotTeamRosterSection } from "./BotTeamRosterSection";
import { CompanionUtilityRows, createDeviceChecks } from "./CompanionUtilityRows";
import {
  botSideSurfaceStore,
  clearBotRosterFreeze,
  computeAnchorRestoredScrollTop,
  computeBotRailFit,
  goBackBotSideSurface,
  setBotRosterScrollTop,
} from "../lib/botLifecycle";
import {
  assistantStageNavStore,
  formatCompanionActivityStatus,
  navigateAssistantStage,
  requestActiveBotConfigEdit,
  useAssistantQuickRailModel,
} from "../lib/assistantQuickRail";
import { isImeComposingKeyEvent } from "../lib/composerKeys";
import { prefersReducedMotion } from "../lib/pipMotion";

export { createDeviceChecks };

function LabeledCheckRow({ checked, onCheckedChange, label, description }: {
  checked: boolean; onCheckedChange: (next: boolean) => void; label: string; description?: string;
}) {
  return (
    <div className="v3-asst-check-row" role="button" tabIndex={0} onClick={() => onCheckedChange(!checked)}
      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onCheckedChange(!checked); } }}>
      <PocketCheckbox checked={checked} onCheckedChange={onCheckedChange} ariaLabel={label} />
      <div className="v3-asst-check-body"><strong>{label}</strong>{description ? <span className="faint">{description}</span> : null}</div>
    </div>
  );
}

export type AssistantSpaceId =
  | "chat" | "memo" | "memories" | "abilities" | "plugins"
  | "tools" | "automation" | "sources" | "partners" | "config" | "onboarding";

export function useMotionPresence(open: boolean, exitMs = 280): { mounted: boolean; phase: "entering" | "open" | "closing" } {
  const [mounted, setMounted] = useState(open);
  const [phase, setPhase] = useState<"entering" | "open" | "closing">(open ? "open" : "entering");
  const mountedRef = useRef(open);
  useEffect(() => {
    const reduced = prefersReducedMotion();
    if (open) {
      mountedRef.current = true; setMounted(true);
      if (reduced) { setPhase("open"); return; }
      setPhase("entering");
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => { raf2 = requestAnimationFrame(() => setPhase("open")); });
      return () => { cancelAnimationFrame(raf1); cancelAnimationFrame(raf2); };
    }
    if (!mountedRef.current) return;
    if (reduced || exitMs <= 0) { mountedRef.current = false; setPhase("closing"); setMounted(false); return; }
    setPhase("closing");
    const timer = window.setTimeout(() => { mountedRef.current = false; setMounted(false); }, exitMs);
    return () => window.clearTimeout(timer);
  }, [open, exitMs]);
  return { mounted, phase };
}
export type PresetAutomationItem = (typeof PRESET_AUTOMATIONS)[number];
export { PRESET_AUTOMATIONS };

export function toggleAssistantSpace(current: AssistantSpaceId, target: AssistantSpaceId): AssistantSpaceId {
  return target === current ? "chat" : target;
}

// Match the CSS panel widths (276/500), outer gutter (16) and minimum usable chat width.
export function assistantStageFit(width: number) {
  const minChat = 440;
  return { profileExclusive: width < minChat + 292, drawerExclusive: width < minChat + 516 };
}

export function assistantWorkspaceLayout(space: AssistantSpaceId, profileOpen: boolean, pipVisible: boolean) {
  return {
    drawer: space === "chat" ? null : space,
    showCard: space === "chat" && profileOpen && !pipVisible,
  };
}

export function useAssistantDisplayName() {
  const customName = assistantAvatarStore.use(s => s.customName);
  const name = assistantConfigStore.use(s => s.config?.name);
  return resolveAssistantDisplayName(customName, name);
}

export const AssistantDotCompanionCard = memo(function AssistantDotCompanionCard({
  visible = true, stageWidth = Infinity, onSelectSpace, onOpenBrowserHub, onClose, onCall,
}: {
  visible?: boolean;
  stageWidth?: number;
  onSelectSpace: (space: AssistantSpaceId) => void;
  onOpenBrowserHub: () => void;
  onClose: () => void;
  onCall: () => void;
}) {
  const name = useAssistantDisplayName();
  const { activeItem, switchSeq, switchDirection } = useAssistantQuickRailModel();
  const botSideTab = botSideSurfaceStore.use(s => s.tab);
  const botSideWide = botSideSurfaceStore.use(s => s.wide);
  const rosterReturnSeq = botSideSurfaceStore.use(s => s.returnPulseSeq);
  const cardRef = useRef<HTMLElement>(null);
  const [rosterQuery, setRosterQuery] = useState("");
  const selectedTopic = useRef<string | undefined>(undefined);
  const rawAssistantPlugins = assistantStore.use(s => s.settings.plugins);
  const enabledPluginCount = useMemo(() => {
    const resolved = resolveAssistantPlugins(rawAssistantPlugins);
    return OFFICIAL_ASSISTANT_PLUGIN_CATALOG.filter((entry) => resolved[entry.id] === true).length;
  }, [rawAssistantPlugins]);
  const agentMode = assistantDriverStore.use(s => s.mode === "agent");
  const driverBusy = assistantDriverStore.use(s => s.busy);
  const serverBusy = assistantStore.use(s => s.busy);
  const lastMessage = assistantStore.use(s => s.items.at(-1)?.ts);
  const lastDriver = assistantDriverStore.use(s => s.messages.at(-1)?.ts);
  const callActive = voiceCallStore.use(s => s.status !== "idle");
  const online = liveStore.use(s => s.link === "online");
  const server = settingsStore.use(s => s.server);
  const effectiveOnline = online || isMockServer(server);
  const viewerId = settingsStore.use(s => s.deviceId);
  const devices = liveStore.use(s => s.devices);
  const checks = useMemo(() => createDeviceChecks(), [server, viewerId, online]);
  const { mounted, phase } = useMotionPresence(visible, 260);
  useEffect(() => {
    checks.retain(new Set(Object.values(devices).filter(d => d.kind === "host" && d.online).map(d => d.id)));
  }, [checks, devices]);
  const prevVisibleRef = useRef(visible);
  useEffect(() => {
    if (prevVisibleRef.current && !visible) {
      clearBotRosterFreeze();
      setRosterQuery("");
      selectedTopic.current = undefined;
    }
    prevVisibleRef.current = visible;
  }, [visible]);
  useLayoutEffect(() => {
    if (!mounted || botSideTab !== "assistant" || rosterReturnSeq <= 0) return;
    const el = cardRef.current;
    if (!el) return;
    const { rosterScrollTop, rosterAnchorBotId, rosterAnchorOffsetY } = botSideSurfaceStore.get();
    el.scrollTop = rosterScrollTop;
    if (rosterAnchorBotId) {
      const memberRows = Array.from(el.querySelectorAll<HTMLButtonElement>("button[data-member]"))
        .filter(button => button.dataset.member === rosterAnchorBotId);
      const row = memberRows.find(button => button.dataset.room === selectedTopic.current) ?? memberRows[0];
      if (row) {
        const cardRect = el.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();
        el.scrollTop = computeAnchorRestoredScrollTop({
          currentScrollTop: el.scrollTop,
          maxScrollTop: Math.max(0, el.scrollHeight - el.clientHeight),
          cardTop: cardRect.top,
          cardBottom: cardRect.bottom,
          rowTop: rowRect.top,
          rowBottom: rowRect.bottom,
          targetOffsetY: rosterAnchorOffsetY,
        });
        if (assistantStageNavStore.get().lastNavWasKeyboard) {
          row.focus({ preventScroll: true });
        }
      }
    }
  }, [mounted, botSideTab, rosterReturnSeq]);
  if (!mounted) return null;
  const activeSideTab = botSideTab === "bot" || botSideTab === "room" ? botSideTab : "assistant";
  const botRailFit = computeBotRailFit(stageWidth);
  const inBotSide = activeSideTab === "bot" || activeSideTab === "room";
  const inBotWide = inBotSide && botSideWide && botRailFit.canWide;
  const isSpecialist = activeItem.kind === "bot";
  const busy = isSpecialist ? activeItem.status === "working" : (agentMode ? driverBusy : serverBusy);
  const last = isSpecialist ? activeItem.lastActiveTs : (agentMode ? lastDriver : lastMessage);
  const status = isSpecialist
    ? activeItem.statusText
    : formatCompanionActivityStatus({ busy, lastTs: last, online: effectiveOnline });
  const activeName = isSpecialist ? activeItem.name : name;
  const cardClass = [
    "v3-dot-card",
    inBotSide ? "is-bot-side" : "rc-command",
    inBotWide ? "is-bot-wide" : "",
  ].filter(Boolean).join(" ");
  return (
    <aside
      ref={cardRef}
      className={cardClass}
      id="assistant-profile"
      data-motion={phase}
      data-side-tab={activeSideTab}
      data-active-assistant={activeItem.id}
      data-testid="assistant-dot-companion-card"
      aria-label={inBotSide ? "协作助理侧栏" : "助理协作与资料"}
      onClickCapture={e => {
        if (e.target instanceof Element && !inBotSide) {
          selectedTopic.current = e.target.closest<HTMLButtonElement>("button[data-member]")?.dataset.room;
        }
      }}
      onScroll={(e) => {
        if (activeSideTab === "assistant") setBotRosterScrollTop(e.currentTarget.scrollTop);
      }}
      onKeyDown={(e) => {
        if (isImeComposingKeyEvent(e)) return;
        if (e.key === "Escape" && inBotSide) {
          e.stopPropagation();
          goBackBotSideSurface();
        }
      }}
    >
      {inBotSide ? (
        <BotSidePanel mode={activeSideTab} canWide={botRailFit.canWide} onCloseCard={onClose} />
      ) : (
        <>
          {callActive ? (
            <PocketButton variant="ghost" className="rc-key rc-call"
              data-testid="dot-quick-call"
              onClick={onCall}
            >
              <Phone {...PROFILE_ICON} />
              <span className="v3-dot-ability-label truncate">正在通话 · 点击挂断</span>
            </PocketButton>
          ) : null}
          <div
            key={`id:${activeItem.id}:${switchSeq}`}
            className="asst-stage-glide"
            data-glide-dir={switchSeq > 0 ? switchDirection : 0}
          >
            <CompanionUtilityRows
              assistantName={activeName}
              statusText={status}
              busy={busy}
              online={effectiveOnline}
              statusKind={activeItem.status}
              roleLabel={isSpecialist ? activeItem.roleLabel : undefined}
              modelLabel={activeItem.modelLabel}
              isSpecialist={isSpecialist}
              enabledPluginCount={enabledPluginCount}
              checks={checks}
              onOpenBrowserHub={onOpenBrowserHub}
              onOpenPlugins={() => onSelectSpace("plugins")}
              onClose={onClose}
              onEditBotProfile={isSpecialist ? () => requestActiveBotConfigEdit(activeItem.id) : undefined}
              onReturnMain={isSpecialist ? () => navigateAssistantStage("main") : undefined}
            />
          </div>
          <BotTeamRosterSection
            search={{ query: rosterQuery, change: setRosterQuery }}
            onManageTeam={() => openBotActivityPanel("overview")}
          />
        </>
      )}
    </aside>
  );
});

/**
 * On-demand inline Assistant Onboarding panel — NEVER shown automatically on app entry;
 * only expands inside the Assistant space when the user explicitly clicks the trigger.
 */
export function AssistantInlineOnboarding({
  onClose,
  onApplied,
}: {
  onClose: () => void;
  onApplied: () => void;
}) {
  const toast = useToast();
  const cfg = assistantConfigStore.use((s) => s.config);
  const devicesMap = liveStore.use((s) => s.devices);
  const onlineHosts = useMemo(
    () => Object.values(devicesMap).filter((d): d is Device => d.kind === "host" && d.online),
    [devicesMap],
  );
  const [step, setStep] = useState<1 | 2>(1);
  const [mode, setMode] = useState<AssistantExecutionMode>(cfg?.executionMode ?? "acp");
  const [acpDeviceId, setAcpDeviceId] = useState<string>(cfg?.acp?.deviceId ?? "");
  const [acpHarness, setAcpHarness] = useState(cfg?.acp?.harness || "claude");
  const [acpModel, setAcpModel] = useState(cfg?.acp?.model || "");
  const [acpEffort, setAcpEffort] = useState(cfg?.acp?.effort || "");
  const [autoApproveSafe, setAutoApproveSafe] = useState(cfg?.acp?.permissionMode !== "ask");
  const [harnesses, setHarnesses] = useState<AcpHarnessInfoView[]>([]);
  const [liveAcpModels, setLiveAcpModels] = useState<AcpModelOptionView[]>([]);
  const [modelSearch, setModelSearch] = useState("");
  const [modelVisibleLimit, setModelVisibleLimit] = useState<number>(ACP_INLINE_INITIAL_VISIBLE_MODELS);
  const [scanningHarnesses, setScanningHarnesses] = useState(false);
  const userTouchedHarnessRef = useRef(Boolean(cfg?.acp?.harness));

  const [subEnabled, setSubEnabled] = useState(cfg?.subAssistant?.enabled !== false);
  const [autoResumeOn, setAutoResumeOn] = useState(() => autoResumeStore.get().defaultEnabled);
  const [autoWakeSleeping, setAutoWakeSleeping] = useState(() => autoResumeStore.get().autoWakeSleepingOnOpen);
  const [selectedPresets, setSelectedPresets] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const p of PRESET_AUTOMATIONS) init[p.id] = p.id === "daily_memory_digest";
    return init;
  });
  const [saving, setSaving] = useState(false);

  const scanHarnesses = useCallback(
    async (refresh = false) => {
      setScanningHarnesses(true);
      try {
        const res = await fetchAcpHarnesses(acpDeviceId || undefined, refresh);
        setHarnesses(res.harnesses);
        if (!userTouchedHarnessRef.current) {
          const firstReady = res.harnesses.find((h) => h.available);
          if (firstReady) setAcpHarness(firstReady.id);
        }
        if (refresh) {
          const count = res.harnesses.filter((h) => h.available).length;
          toast(count > 0 ? `已检测到 ${count} 款就绪智能体` : "未检测到已安装的本地智能体");
        }
      } finally {
        setScanningHarnesses(false);
      }
    },
    [acpDeviceId, toast],
  );

  useEffect(() => {
    if (mode !== "acp") return;
    void scanHarnesses(false);
  }, [mode, scanHarnesses]);

  useEffect(() => {
    setModelSearch("");
    setModelVisibleLimit(ACP_INLINE_INITIAL_VISIBLE_MODELS);
  }, [acpHarness]);

  useEffect(() => {
    if (mode !== "acp" || !acpHarness) return;
    let cancelled = false;
    const fromScan = harnesses.find((h) => h.id === acpHarness)?.models;
    if (fromScan && fromScan.length > 0) {
      setLiveAcpModels(fromScan);
      return;
    }
    void fetchAcpModels(acpHarness, acpDeviceId || undefined, false)
      .then((res) => {
        if (!cancelled) setLiveAcpModels(res.models ?? []);
      })
      .catch(() => {
        if (!cancelled) setLiveAcpModels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, acpHarness, acpDeviceId, harnesses]);

  const modelChoices = useMemo(
    () => mergeAcpHarnessModelChoices(acpHarness, liveAcpModels, acpModel),
    [acpHarness, liveAcpModels, acpModel],
  );

  const windowedModelChoices = useMemo(
    () =>
      filterAndWindowAcpModels(modelChoices, {
        query: modelSearch,
        limit: modelVisibleLimit,
        selectedId: acpModel,
      }),
    [acpModel, modelChoices, modelSearch, modelVisibleLimit],
  );

  const activeHarnessInfo = useMemo(
    () => harnesses.find((h) => h.id === acpHarness),
    [acpHarness, harnesses],
  );
  const effortLevels = useMemo(
    () =>
      resolveAcpModelThinkingLevels({
        harnessId: acpHarness,
        modelId: acpModel,
        models: modelChoices,
        supportsEffort: activeHarnessInfo?.supportsEffort,
      }),
    [acpHarness, acpModel, activeHarnessInfo?.supportsEffort, modelChoices],
  );

  useEffect(() => {
    setAcpEffort((prev) => clampAcpModelEffort(effortLevels, prev, acpModel) ?? "");
  }, [acpModel, effortLevels]);

  const togglePreset = (id: string) => {
    setSelectedPresets((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleApply = async () => {
    setSaving(true);
    try {
      const chosenPresets = Object.entries(selectedPresets)
        .filter(([, checked]) => checked)
        .map(([id]) => id);
      const res = await applyAssistantOnboarding({
        executionMode: mode,
        ...(mode === "acp"
          ? {
              acp: {
                ...cfg?.acp,
                deviceId: acpDeviceId || undefined,
                harness: acpHarness,
                model: acpModel.trim() || undefined,
                effort: acpEffort || undefined,
                permissionMode: autoApproveSafe ? "auto" : "ask",
                fallbackToModel: cfg?.acp?.fallbackToModel !== false,
              },
            }
          : {}),
        subAssistant: { enabled: subEnabled },
        presets: chosenPresets,
      });
      setDefaultAutoResumeEnabled(autoResumeOn);
      setAutoWakeSleepingOnOpen(autoWakeSleeping);
      const result = res.seededTasks ? `已创建 ${res.seededTasks} 条日历任务` : "已更新本机恢复偏好";
      toast(res.settingsUnavailable ? `${result}。当前服务暂不支持保存助理设置` : `${result}，助理设置已保存`);
      onApplied();
    } catch (e) {
      toast(assistantActionError(e, "暂时没能保存，请重试"), true);
    } finally {
      setSaving(false);
    }
  };

  const readyCount = harnesses.filter((h) => h.available).length;

  return (
    <div className="v3-asst-inline-page v3-onboarding-shell" data-testid="assistant-inline-onboarding">
      <div className="v3-onboarding-progress-bar" aria-label="引导进度">
        <button
          type="button"
          className={`v3-onboarding-progress-pill${step >= 1 ? " is-filled" : ""}${step === 1 ? " is-current" : ""}`}
          aria-pressed={step === 1}
          data-testid="onboarding-step-1-btn"
          onClick={() => setStep(1)}
        >
          <span className="sr-only">步骤 1：选择回复引擎</span>
        </button>
        <button
          type="button"
          className={`v3-onboarding-progress-pill${step >= 2 ? " is-filled" : ""}${step === 2 ? " is-current" : ""}`}
          aria-pressed={step === 2}
          data-testid="onboarding-step-2-btn"
          onClick={() => setStep(2)}
        >
          <span className="sr-only">步骤 2：日常整理与习惯</span>
        </button>
      </div>

      <div className="v3-onboarding-hero">
        <span className="v3-onboarding-eyebrow">
          {step === 1 ? "步骤 1 / 2 · 回复引擎" : "步骤 2 / 2 · 日常习惯"}
        </span>
        <h2>{step === 1 ? "用本机已登录智能体直接开始对话" : "让小羊在后台安静替你整理"}</h2>
        <p>
          {step === 1
            ? "直接复用本机已登录的智能体，后续可在输入框左下角随时切换。"
            : "对话结束后自动沉淀长期记忆、同步日历提醒并在网络闪断后自行续跑，重要进展才打扰你。"}
        </p>
      </div>

      {step === 1 ? (
        <div className="stack" style={{ gap: 14 }}>
          <div className="v3-engine-mode-bar" role="radiogroup" aria-label="回复引擎类型">
            <button
              type="button"
              role="radio"
              aria-checked={mode === "acp"}
              data-testid="assistant-mode-acp-btn"
              className={`v3-engine-mode-card${mode === "acp" ? " is-active" : ""}`}
              onClick={() => setMode("acp")}
            >
              <div className="v3-engine-mode-head">
                <span className="v3-engine-mode-title">
                  <Laptop size={14} />
                  <span>本机智能体</span>
                </span>
                <span className="v3-engine-mode-pill">本机直连</span>
              </div>
              <span className="v3-engine-mode-desc">
                复用电脑里已登录的本地智能体，兼顾对话与查机器状态
              </span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === "model"}
              data-testid="assistant-mode-model-btn"
              className={`v3-engine-mode-card${mode === "model" ? " is-active" : ""}`}
              onClick={() => setMode("model")}
            >
              <div className="v3-engine-mode-head">
                <span className="v3-engine-mode-title">
                  <Globe size={14} />
                  <span>云端 API 模型</span>
                </span>
                {cfg?.models?.length ? (
                  <span className="v3-engine-mode-pill is-neutral">{cfg.models.length} 个可用</span>
                ) : null}
              </div>
              <span className="v3-engine-mode-desc">
                由云端中继直接请求接口，电脑合盖离线也能随时回复
              </span>
            </button>
          </div>

          {mode === "acp" ? (
            <div className="stack" style={{ gap: 12 }}>
              <div className="v3-inset-section">
                <div className="v3-inset-section-head">
                  <span className="v3-inset-section-label">
                    {readyCount > 0 ? `已就绪智能体（${readyCount}）` : "选择首选智能体"}
                  </span>
                  <button
                    type="button"
                    className="v3-asst-text-link"
                    onClick={() => void scanHarnesses(true)}
                  >
                    <RefreshCw size={11} />
                    <span>{scanningHarnesses ? "检测中…" : "重新检测"}</span>
                  </button>
                </div>

                {onlineHosts.length > 1 ? (
                  <div className="v3-inset-group" style={{ marginBottom: 8 }}>
                    <div className="v3-inset-row">
                      <span className="v3-inset-row-icon"><Laptop size={14} /></span>
                      <div className="v3-inset-row-body">
                        <span className="v3-inset-row-title">运行电脑</span>
                        <span className="v3-inset-row-sub">在这台在线电脑上启动本地智能体</span>
                      </div>
                      <div className="v3-inset-row-ctrl">
                        <PocketSelect
                          ariaLabel="运行电脑"
                          value={acpDeviceId}
                          onValueChange={setAcpDeviceId}
                          options={[
                            { value: "", label: "自动选择在线电脑" },
                            ...onlineHosts.map((h) => ({ value: h.id, label: h.name })),
                          ]}
                        />
                      </div>
                    </div>
                  </div>
                ) : null}

                <AcpHarnessGridPicker
                  value={acpHarness}
                  onChange={(id) => {
                    userTouchedHarnessRef.current = true;
                    setAcpHarness(id);
                    setAcpModel("");
                  }}
                  harnesses={harnesses}
                  loading={scanningHarnesses}
                  testId="onboarding-acp-harness-grid"
                />
              </div>

              <div className="v3-inset-section">
                <div className="v3-inset-section-head">
                  <span className="v3-inset-section-label">
                    首选模型 · {formatAcpHarnessLabel(acpHarness)}
                    {modelChoices.length > 0 ? `（${modelChoices.length}）` : ""}
                  </span>
                </div>
                {modelChoices.length > ACP_INLINE_SEARCH_THRESHOLD ? (
                  <div style={{ marginBottom: 6 }}>
                    <input
                      type="text"
                      value={modelSearch}
                      onChange={(e) => setModelSearch(e.target.value)}
                      placeholder={`筛选 ${modelChoices.length} 个可用模型…`}
                      aria-label="筛选可用模型"
                      className="v3-ump-search-input"
                      style={{ width: "100%" }}
                    />
                  </div>
                ) : null}
                <div className="v3-onboarding-model-pills" data-testid="onboarding-model-pills">
                  <button
                    type="button"
                    aria-pressed={!acpModel}
                    className={`v3-onboarding-model-pill${!acpModel ? " is-active" : ""}`}
                    onClick={() => setAcpModel("")}
                  >
                    <span>默认模型</span>
                    {!acpModel ? <Check size={12} /> : null}
                  </button>
                  {windowedModelChoices.items.map((m) => {
                    const active = acpModel === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        aria-pressed={active}
                        title={m.detail ? `${m.label || m.id} · ${m.detail}` : (m.label || m.id)}
                        className={`v3-onboarding-model-pill${active ? " is-active" : ""}`}
                        onClick={() => setAcpModel(m.id)}
                      >
                        <span>{m.label || m.id}</span>
                        {active ? <Check size={12} /> : null}
                      </button>
                    );
                  })}
                  {windowedModelChoices.truncated ? (
                    <button
                      type="button"
                      className="v3-onboarding-model-pill"
                      data-testid="onboarding-models-load-more-btn"
                      onClick={() => setModelVisibleLimit((prev) => prev + ACP_PICKER_PAGE_INCREMENT)}
                    >
                      <span>展开更多（剩余 {windowedModelChoices.remainingCount}）</span>
                    </button>
                  ) : null}
                </div>
              </div>

              {effortLevels.length >= 2 ? (
                <div className="v3-inset-section">
                  <div className="v3-inset-section-head">
                    <span className="v3-inset-section-label">思考深度</span>
                  </div>
                  <div className="v3-ump-effort-track" role="radiogroup" aria-label="引导思考深度">
                    {["", ...effortLevels].map((lvl) => {
                      const active = acpEffort === lvl;
                      const label = lvl ? formatEffortLabel(lvl, true) : "默认";
                      return (
                        <button
                          key={lvl || "default"}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          title={lvl ? `思考强度：${formatEffortLabel(lvl)}` : "跟随智能体默认深度"}
                          className={`v3-ump-effort-stop${active ? " is-active" : ""}`}
                          onClick={() => setAcpEffort(lvl)}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <div className="v3-inset-group">
                <div className="v3-inset-row">
                  <span className="v3-inset-row-icon"><ShieldCheck size={14} /></span>
                  <div className="v3-inset-row-body">
                    <span className="v3-inset-row-title">自动放行安全只读操作</span>
                    <span className="v3-inset-row-sub">查状态、读网页与汇总进展免打断，写入操作仍受保护</span>
                  </div>
                  <PocketSwitch
                    checked={autoApproveSafe}
                    onCheckedChange={setAutoApproveSafe}
                    label="自动放行安全只读操作"
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="v3-inset-group">
              <div className="v3-inset-row">
                <span className="v3-inset-row-icon"><KeyRound size={14} /></span>
                <div className="v3-inset-row-body">
                  <span className="v3-inset-row-title">
                    {cfg?.models?.[0]
                      ? `当前首选：${cfg.models[0].provider} / ${cfg.models[0].model}`
                      : "尚未添加接口服务商密钥"}
                  </span>
                  <span className="v3-inset-row-sub">
                    {cfg?.models?.length
                      ? `已启用 ${cfg.models.length} 个云端模型，点击保存即可投入对话。`
                      : "填入接口地址与密钥后，电脑离线时也能由云端直接回复。"}
                  </span>
                </div>
                <PocketButton
                  size="sm"
                  variant="soft"
                  onClick={() => openSettingsFrame("assistant", "models")}
                >
                  <ExternalLink size={12.5} />
                  <span>设置服务商</span>
                </PocketButton>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="stack" style={{ gap: 12 }}>
          <div className="v3-inset-section">
            <div className="v3-inset-section-head">
              <span className="v3-inset-section-label">后台打理与记忆沉淀</span>
            </div>
            <div className="v3-inset-group">
              <div className="v3-inset-row">
                <span className="v3-inset-row-icon"><Sparkles size={14} /></span>
                <div className="v3-inset-row-body">
                  <span className="v3-inset-row-title">对话后自动整理进展</span>
                  <span className="v3-inset-row-sub">自动提炼长期记忆与待办事项，省去手动记笔记</span>
                </div>
                <PocketSwitch
                  checked={subEnabled}
                  onCheckedChange={setSubEnabled}
                  label="对话后自动整理进展"
                />
              </div>
              {PRESET_AUTOMATIONS.map((preset) => (
                <div key={preset.id} className="v3-inset-row">
                  <span className="v3-inset-row-icon"><Calendar size={14} /></span>
                  <div className="v3-inset-row-body">
                    <span className="v3-inset-row-title">{preset.title}</span>
                    <span className="v3-inset-row-sub">{preset.schedule} · {preset.desc}</span>
                  </div>
                  <PocketSwitch
                    checked={Boolean(selectedPresets[preset.id])}
                    onCheckedChange={() => togglePreset(preset.id)}
                    label={preset.title}
                  />
                </div>
              ))}
            </div>
          </div>

          <div className="v3-inset-section">
            <div className="v3-inset-section-head">
              <span className="v3-inset-section-label">会话连续性</span>
            </div>
            <div className="v3-inset-group">
              <div className="v3-inset-row">
                <span className="v3-inset-row-icon"><RefreshCw size={14} /></span>
                <div className="v3-inset-row-body">
                  <span className="v3-inset-row-title">网络闪断后自动续跑</span>
                  <span className="v3-inset-row-sub">临时网络波动自动重试，额度或认证异常立刻停下</span>
                </div>
                <PocketSwitch
                  checked={autoResumeOn}
                  onCheckedChange={setAutoResumeOn}
                  label="网络闪断后自动续跑"
                />
              </div>
              <div className="v3-inset-row">
                <span className="v3-inset-row-icon"><Clock size={14} /></span>
                <div className="v3-inset-row-body">
                  <span className="v3-inset-row-title">点开休眠会话自动唤醒</span>
                  <span className="v3-inset-row-sub">重启后历史对话完整保留，点击或发消息无缝接续</span>
                </div>
                <PocketSwitch
                  checked={autoWakeSleeping}
                  onCheckedChange={setAutoWakeSleeping}
                  label="点开休眠会话自动唤醒"
                />
              </div>
            </div>
          </div>
        </div>
      )}

      <div className="v3-onboarding-footer">
        <PocketButton variant="ghost" onClick={onClose}>
          稍后再说
        </PocketButton>
        <div className="row" style={{ gap: 8 }}>
          {step === 1 ? (
            <PocketButton variant="soft" onClick={() => setStep(2)}>
              <span>下一步：日常习惯</span>
            </PocketButton>
          ) : (
            <PocketButton variant="ghost" onClick={() => setStep(1)}>
              <span>上一步</span>
            </PocketButton>
          )}
          <PocketButton
            variant="primary"
            disabled={saving}
            data-testid="assistant-onboarding-apply-btn"
            onClick={() => void handleApply()}
          >
            <Check size={14} />
            <span>{saving ? "正在应用…" : "保存并开始"}</span>
          </PocketButton>
        </div>
      </div>
    </div>
  );
}

interface SocialPlatformSpec {
  id: SocialQrPlatform;
  qrHint: string;
  endpointPlaceholder: string;
  guidance: string;
}

const SOCIAL_PLATFORMS: Record<SocialQrPlatform, SocialPlatformSpec> = {
  wechat: {
    id: "wechat",
    qrHint: "用微信扫一扫，在手机上确认连接。",
    endpointPlaceholder: "https://ilinkai.weixin.qq.com",
    guidance: "填写微信机器人令牌。未指定主人时，接入后用配对码绑定。",
  },
  feishu: {
    id: "feishu",
    qrHint: "用飞书或 Lark 扫一扫，确认创建机器人。",
    endpointPlaceholder: "",
    guidance: "",
  },
  qq: {
    id: "qq",
    qrHint: "用 QQ 扫一扫，确认创建并绑定机器人。",
    endpointPlaceholder: "QQ 开放平台 App ID",
    guidance: "在 QQ 开放平台获取机器人的 App ID 和 App Secret。",
  },
  wecom: {
    id: "wecom",
    qrHint: "用企业微信扫一扫，确认创建智能机器人。",
    endpointPlaceholder: "企业微信智能机器人 Bot ID",
    guidance: "从企业微信智能机器人设置中复制 Bot ID 和 Secret。",
  },
  dingtalk: {
    id: "dingtalk",
    qrHint: "用钉钉扫一扫，确认初始化机器人。",
    endpointPlaceholder: "钉钉机器人应用 Client ID",
    guidance: "从钉钉机器人应用获取 Client ID 和 Client Secret。",
  },
};

const FEISHU_PERMISSIONS_IMPORT_JSON = JSON.stringify(
  {
    scopes: {
      tenant: [
        "im:message",
        "im:message.group_msg",
        "im:message:send_as_bot",
        "im:message:update",
        "im:message.p2p_msg:readonly",
        "im:message.group_at_msg:readonly",
        "im:message:readonly",
        "im:message.reactions:write_only",
        "im:resource",
        "im:chat:read",
        "im:chat:readonly",
        "im:chat.members:read",
        "im:chat.members:bot_access",
      ],
      user: [],
    },
  },
  null,
  2,
);

interface PhoneConnectionSpaceProps {
  page?: PhoneConnectionPage | null;
  onPageChange?: (page: PhoneConnectionPage | null) => void;
}

export function AssistantSocialAccountsSpace({ page: controlled, onPageChange }: PhoneConnectionSpaceProps = {}) {
  const toast = useToast();
  const cfg = assistantConfigStore.use(s => s.config);
  const loading = assistantConfigStore.use(s => s.loading);
  const { connectors, reason, canConfigure } = usePhoneConnections("main");
  const [local, setLocal] = useState<PhoneConnectionPage | null>(null);
  const page = controlled === undefined ? local : controlled;
  const go = onPageChange ?? setLocal;
  const [manual, setManual] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const previousTop = useRef(0);
  useLayoutEffect(() => {
    if (!page && list.current) list.current.scrollTop = previousTop.current;
  }, [page]);
  useLayoutEffect(() => fitPhoneSourceRows(list.current), [page, connectors, manual, loading]);

  const reload = !cfg && (
    <div className="phone-connection-note">
      <span>{loading ? "正在读取连接…" : "暂时无法读取连接"}</span>
      <PocketButton size="sm" variant="ghost" disabled={loading || !canConfigure} onClick={async () => {
        if (!await loadAssistantConfig()) toast("暂时无法读取连接，请检查网络后重试", true);
      }}>重新加载</PocketButton>
    </div>
  );
  if (page) {
    const { kind, connectorId } = page;
    const target = connectors.find(c => c.id === connectorId && phoneConnectorKind(c) === kind);
    const back = () => go(null);
    const manage = (c: AssistantConnectorConfig) => (
      <PhoneManagedConnection key={c.id} connector={c} disabled={!canConfigure}
        onRemoved={page.mode === "manage" ? back : undefined}
        onRescan={() => go({ ...page, connectorId: c.id, mode: "quick" })}
        onRepair={() => go({ ...page, connectorId: c.id, mode: "manual" })} />
    );
    return (
      <div key={JSON.stringify(page)} className="ap-page-scroll phone-connection-detail" data-testid="assistant-connector-space">
        <div className="phone-connection-body" data-testid="social-platform-detail">
          {!onPageChange && (
            <PocketButton variant="ghost" size="sm" onClick={back} data-testid="social-detail-back">
              <ArrowLeft size={15} />{phoneChannelName[kind]}
            </PocketButton>
          )}
          {reason && <p className="phone-connection-note" role="status">{reason}</p>}
          {reload}
          {connectorId && !target ? (
            <p className="phone-connection-note" role="status">当前助理已无此连接，请返回列表。</p>
          ) : page.mode === "manage" ? (
            <>
              {target && manage(target)}
              {kind === "feishu" && target && target.role !== "subscription" && canConfigure && (
                <Suspense fallback={<p className="ap-note">正在读取绑定…</p>}>
                  <LazyFeishuSocialAccountsEnhance assistantId="main" connectorId={target.id} />
                </Suspense>
              )}
            </>
          ) : (
            <>
              {isPhoneQrKind(kind) ? (
                <PhoneImConnection key={phoneSyncEpoch()} activeSpec={SOCIAL_PLATFORMS[kind]} initialMode={page.mode}
                  canConfigure={canConfigure} manualBlocked={Boolean(reason)}
                  repair={page.mode === "manual" ? target : undefined} onReturn={back}
                  onSaved={id => go({ ...page, connectorId: id, mode: "manage" })} />
              ) : (
                <PhoneExternalConnection key={phoneSyncEpoch()} kind={kind} manual={page.mode === "manual"} blocked={Boolean(reason)} />
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="ap-page-scroll phone-connection-index" data-testid="assistant-connector-space" ref={list}
      onScroll={e => { previousTop.current = e.currentTarget.scrollTop; }}>
      <div className="phone-auth-modes" role="group" aria-label="选择接入方式">
        <PocketButton size="sm" variant="ghost" aria-pressed={!manual} onClick={() => setManual(false)}>
          <QrCode size={14} />快捷接入
        </PocketButton>
        <PocketButton size="sm" variant="ghost" aria-pressed={manual} data-testid="social-account-add-btn"
          onClick={() => setManual(true)}>
          <KeyRound size={14} />手动接入
        </PocketButton>
      </div>
      {reload}
      <div className="phone-channel-list" data-testid="social-platform-list">
        {phoneChannels.map(({ kind, name, method, credential }) => (
          <PocketButton key={kind} variant="ghost" className="phone-channel"
            data-testid={`social-platform-${kind}`}
            onClick={() => go({ kind, mode: manual ? "manual" : "quick" })}>
            <SocialBrandIcon brand={kind} size={28} />
            <span>
              <strong>{name}</strong>
              <small className="v3-social-platform-right">
                {manual ? credential : method === "qr" ? "扫码接入" : method === "device_flow" ? "设备授权" :
                  method === "oauth_link" ? "官方引导" : method === "managed_webhook" ? "生成地址" :
                    kind === "email" ? "选择邮箱" : "自动识别"}
              </small>
            </span>
          </PocketButton>
        ))}
      </div>
      {connectors.length > 0 && (
        <section className="phone-configured-list">
          <strong>管理连接</strong>
          {connectors.map(c => {
            const kind = phoneConnectorKind(c);
            const status = phoneConnectorStatus(c);
            return (
              <PocketButton key={c.id} variant="ghost" className="phone-configured-line" data-testid={`social-manage-${c.id}`}
                onClick={() => go({ kind, mode: "manage", connectorId: c.id })}>
                <SocialBrandIcon brand={kind} size={26} />
                <span className="phone-account-title">
                  <strong className="truncate">{c.label || phoneChannelName[kind]}</strong>
                  <small data-tone={status.tone}>{status.label}</small>
                </span>
                <ChevronRight size={15} />
              </PocketButton>
            );
          })}
        </section>
      )}
      {reason && <p className="phone-connection-note" role="status">{reason}</p>}
    </div>
  );
}

function PhoneImConnection({ activeSpec, initialMode, canConfigure, manualBlocked, repair, onReturn, onSaved }: {
  activeSpec: SocialPlatformSpec;
  initialMode: "quick" | "manual";
  canConfigure: boolean;
  manualBlocked: boolean;
  repair?: AssistantConnectorConfig;
  onReturn: () => void;
  onSaved: (connectorId: string) => void;
}) {
  const toast = useToast();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const assistantName = useAssistantDisplayName();
  const assistantNameRef = useRef(assistantName);
  assistantNameRef.current = assistantName;
  const cfg = assistantConfigStore.use(s => s.config);
  const [setupMode, setSetupMode] = useState<"qr" | "manual" | "binding">(initialMode === "quick" ? "qr" : initialMode);
  const [connLabel, setConnLabel] = useState(repair?.label || phoneChannelName[activeSpec.id]);
  const [feishuRegion, setFeishuRegion] = useState<"feishu" | "lark">(repair?.region || "feishu");
  const [feishuAppId, setFeishuAppId] = useState(repair?.accountHint || "");
  const [feishuAppSecret, setFeishuAppSecret] = useState("");
  const [manualIdField, setManualIdField] = useState(activeSpec.id === "wechat" ? "" : repair?.accountHint || "");
  const [manualSecretField, setManualSecretField] = useState("");
  const [manualExtraField, setManualExtraField] = useState("");
  const [saving, setSaving] = useState(false);
  const owner = phoneSyncEpoch();
  const [qrAttempt, setQrAttempt] = useState<SocialProvisionAttemptView | null>(null);
  const [qrImageUrl, setQrImageUrl] = useState<string | null>(null);
  const [qrStarting, setQrStarting] = useState(false);
  const [qrError, setQrError] = useState<string | null>(null);
  const [qrCompletingDemo, setQrCompletingDemo] = useState(false);
  const activeAttemptIdRef = useRef<string | null>(null);
  const startSeqRef = useRef(0);
  const qrReturnTimerRef = useRef<number | null>(null);

  const qrComplete = isSocialProvisionCompleteStatus(qrAttempt?.status);

  const clearQrAutoReturnTimer = useCallback(() => {
    if (qrReturnTimerRef.current !== null) {
      window.clearTimeout(qrReturnTimerRef.current);
      qrReturnTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    activeAttemptIdRef.current = qrAttempt?.id && !isSocialProvisionCompleteStatus(qrAttempt.status) ? qrAttempt.id : null;
  }, [qrAttempt?.id, qrAttempt?.status]);

  const stopActiveQr = useCallback(() => {
    clearQrAutoReturnTimer();
    startSeqRef.current += 1;
    if (activeAttemptIdRef.current) {
      if (owner === phoneSyncEpoch()) void cancelSocialProvision(activeAttemptIdRef.current);
      activeAttemptIdRef.current = null;
    }
    setQrAttempt(null);
    setQrStarting(false);
    setQrImageUrl(null);
    setQrError(null);
    setQrCompletingDemo(false);
  }, [clearQrAutoReturnTimer, owner]);

  const startQrFor = useCallback(async (platform: SocialQrPlatform) => {
    if (owner !== phoneSyncEpoch()) return;
    stopActiveQr();
    const seq = ++startSeqRef.current;
    setQrStarting(true);
    setQrError(null);
    try {
      const mainName = typeof assistantNameRef !== "undefined" ? assistantNameRef.current?.trim() : "";
      const attempt = await startSocialProvision(
        platform,
        platform === "feishu" ? { targetKind: "main", ...(mainName ? { name: mainName } : {}) } : undefined,
      );
      if (startSeqRef.current !== seq || owner !== phoneSyncEpoch()) {
        if (owner === phoneSyncEpoch()) void cancelSocialProvision(attempt.id);
        return;
      }
      activeAttemptIdRef.current = attempt.id;
      setQrAttempt(attempt);
      if (attempt.status === "failed" && attempt.error) {
        setQrError(attempt.error);
      }
    } catch (e) {
      if (startSeqRef.current !== seq) return;
      const msg = assistantActionError(e, "暂时无法生成二维码，可重试或切换到手动填凭证");
      setQrError(msg);
      setQrAttempt(null);
    } finally {
      if (startSeqRef.current === seq) {
        setQrStarting(false);
      }
    }
  }, [stopActiveQr, owner]);

  useEffect(() => {
    const url = qrAttempt?.qrUrl;
    if (!url) {
      setQrImageUrl(null);
      return;
    }
    let alive = true;
    void import("qrcode")
      .then(({ default: QRCode }) => QRCode.toDataURL(url, { width: 220, margin: 2, errorCorrectionLevel: "M" }))
      .then((dataUrl) => {
        if (alive) setQrImageUrl(dataUrl);
      })
      .catch(() => {
        if (alive) {
          setQrImageUrl(null);
          setQrError("二维码渲染失败，请刷新重试或改用手动填凭证");
        }
      });
    return () => {
      alive = false;
    };
  }, [qrAttempt?.qrUrl]);

  useEffect(() => {
    const id = qrAttempt?.id;
    const status = qrAttempt?.status;
    if (!id || !status) return;
    if (
      status !== "starting" &&
      status !== "pending" &&
      status !== "scanned" &&
      status !== "slow_down" &&
      status !== "saving"
    ) return;
    let alive = true;
    let consecutiveErrs = 0;
    let polling = false;
    const runPoll = () => {
      if (polling || owner !== phoneSyncEpoch() || activeAttemptIdRef.current !== id) return;
      polling = true;
      void pollSocialProvision(id)
        .then((next) => {
          if (!alive || activeAttemptIdRef.current !== id || owner !== phoneSyncEpoch()) return;
          consecutiveErrs = 0;
          setQrAttempt(next);
          if (next.status === "failed" && next.error) {
            setQrError(next.error);
          } else if (next.status !== "expired") {
            setQrError(null);
          }
          if (isSocialProvisionCompleteStatus(next.status)) {
            activeAttemptIdRef.current = null;
            toast(`已接入「${next.connectorLabel || "连接"}」`);
            refreshPhoneConnections();
          }
        })
        .catch((err) => {
          if (!alive || activeAttemptIdRef.current !== id || owner !== phoneSyncEpoch()) return;
          consecutiveErrs += 1;
          if (consecutiveErrs >= 3) {
            setQrError(assistantActionError(err, "扫码状态同步中断，请刷新二维码或改用手动凭证"));
          }
        })
        .finally(() => { polling = false; });
    };
    const intervalMs = status === "starting" || status === "saving" ? 600 : status === "slow_down" ? 4000 : 1800;
    const timer = window.setInterval(runPoll, intervalMs);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [qrAttempt?.id, qrAttempt?.status, toast, owner]);

  const leavePlatform = useCallback(() => {
    stopActiveQr();
    setFeishuAppSecret("");
    setManualSecretField("");
    onReturn();
  }, [onReturn, stopActiveQr]);

  const leavePlatformRef = useRef(leavePlatform);
  leavePlatformRef.current = leavePlatform;

  useEffect(() => {
    clearQrAutoReturnTimer();
    if (!qrComplete) return;
    qrReturnTimerRef.current = window.setTimeout(() => {
      qrReturnTimerRef.current = null;
      refreshPhoneConnections();
      leavePlatformRef.current();
    }, QR_COMPLETE_AUTO_RETURN_MS);
    return () => {
      if (qrReturnTimerRef.current !== null) {
        window.clearTimeout(qrReturnTimerRef.current);
        qrReturnTimerRef.current = null;
      }
    };
  }, [qrComplete, activeSpec]);

  useEffect(() => {
    return () => {
      startSeqRef.current += 1;
      if (qrReturnTimerRef.current !== null) {
        window.clearTimeout(qrReturnTimerRef.current);
        qrReturnTimerRef.current = null;
      }
      if (activeAttemptIdRef.current) {
        if (owner === phoneSyncEpoch()) void cancelSocialProvision(activeAttemptIdRef.current);
      }
    };
  }, [owner]);

  useEffect(() => {
    if (setupMode === "qr" && canConfigure) void startQrFor(activeSpec.id);
    else stopActiveQr();
  }, [activeSpec.id, setupMode, startQrFor, stopActiveQr, canConfigure]);

  const handleCompleteDemoQr = async () => {
    const attemptId = qrAttempt?.id;
    if (!attemptId || qrCompletingDemo || !cfg || owner !== phoneSyncEpoch()) return;
    const seq = startSeqRef.current;
    setQrCompletingDemo(true);
    try {
      const next = await completeDemoSocialProvision(attemptId);
      if (startSeqRef.current !== seq || activeAttemptIdRef.current !== attemptId || owner !== phoneSyncEpoch()) return;
      if (next) {
        if (isSocialProvisionCompleteStatus(next.status)) {
          activeAttemptIdRef.current = null;
          refreshPhoneConnections();
          toast(`已接入「${next.connectorLabel || "连接"}」（演示模式）`);
        }
        setQrAttempt(next);
      }
    } catch {
      setQrError("演示扫码未完成，请刷新后重试。");
    } finally {
      if (startSeqRef.current === seq) {
        setQrCompletingDemo(false);
      }
    }
  };

  async function showSaved(connector: AssistantConnectorConfig) {
    if (owner !== phoneSyncEpoch()) return;
    if (!connector?.id || phoneConnectorKind(connector) !== activeSpec.id ||
        (repair && repair.id !== connector.id)) {
      if (mounted.current) toast("中继尚未确认此连接，请重新读取状态。", true);
      return;
    }
    await refreshPhoneConnections(false);
    if (mounted.current && owner === phoneSyncEpoch()) onSaved(connector.id);
  }

  const handleConnectFeishuManual = async () => {
    if (saving || !cfg || manualBlocked || owner !== phoneSyncEpoch()) return;
    const appId = feishuAppId.trim();
    const appSecret = feishuAppSecret.trim();
    if (!appId || !appSecret) {
      toast("请填写完整的 App ID 和 App Secret", true);
      return;
    }
    setSaving(true);
    try {
      const res = await connectFeishuManual({
        appId,
        appSecret,
        region: feishuRegion,
        label: connLabel.trim() || undefined,
        connectorId: repair?.id,
      });
      setFeishuAppSecret("");
      await showSaved(res.connector);
    } catch (e) {
      if (mounted.current && owner === phoneSyncEpoch()) toast(assistantActionError(e, "验证飞书凭证失败，请核对 App ID 与 App Secret"), true);
    } finally {
      setSaving(false);
    }
  };

  const handleConnectPlatformManual = async (platform: "qq" | "wechat" | "wecom" | "dingtalk") => {
    if (saving || !cfg || manualBlocked || owner !== phoneSyncEpoch()) return;
    const primary = manualIdField.trim();
    const secret = manualSecretField.trim();
    const extra = manualExtraField.trim();
    if (platform === "wechat") {
      if (!secret) {
        toast("请填写微信机器人 Bot Token", true);
        return;
      }
    } else if (!primary || !secret) {
      toast("请填写完整的机器人标识与密钥", true);
      return;
    }
    setSaving(true);
    try {
      const res = await connectSocialManual(
        platform === "qq"
          ? {
              platform: "qq",
              appId: primary,
              appSecret: secret,
              ...(extra ? { ownerOpenId: extra } : {}),
              label: connLabel.trim() || undefined,
              connectorId: repair?.id,
            }
          : platform === "wechat"
            ? {
                platform: "wechat",
                botToken: secret,
                ...(primary ? { baseUrl: primary } : {}),
                ...(extra ? { ownerIlinkId: extra } : {}),
                label: connLabel.trim() || undefined,
                connectorId: repair?.id,
              }
            : platform === "wecom"
              ? {
                  platform: "wecom",
                  botId: primary,
                  secret,
                  label: connLabel.trim() || undefined,
                  connectorId: repair?.id,
                }
              : {
                  platform: "dingtalk",
                  clientId: primary,
                  clientSecret: secret,
                  label: connLabel.trim() || undefined,
                  connectorId: repair?.id,
                },
      );
      setManualSecretField("");
      await showSaved(res.connector);
    } catch (e) {
      if (mounted.current && owner === phoneSyncEpoch()) toast(assistantActionError(e, "验证机器人凭证失败，请核对后重试"), true);
    } finally {
      setSaving(false);
    }
  };

  const handleCopyText = (text: string, okMsg: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(
        () => toast(okMsg),
        () => toast("复制失败，请手动选中复制", true),
      );
    } else {
      toast("请手动选中复制");
    }
  };

  return (
    <>
      <div className="phone-auth-modes" role="group" aria-label="接入方式">
        <PocketButton size="sm" variant="ghost" aria-pressed={setupMode === "qr"} data-testid="social-mode-qr"
          disabled={saving || !canConfigure} onClick={() => setSetupMode("qr")}>
          <QrCode size={14} />扫码
        </PocketButton>
        <PocketButton size="sm" variant="ghost" aria-pressed={setupMode === "manual"} data-testid="social-mode-manual"
          disabled={saving} onClick={() => setSetupMode("manual")}>
          <KeyRound size={14} />手动填写
        </PocketButton>
        {activeSpec.id === "feishu" && (
          <PocketButton size="sm" variant="ghost" aria-pressed={setupMode === "binding"} data-testid="social-mode-binding"
            disabled={saving || !canConfigure} onClick={() => setSetupMode("binding")}>群聊与身份</PocketButton>
        )}
      </div>
      {!canConfigure && setupMode !== "manual" ? null : setupMode === "binding" ? (
        <Suspense fallback={<p className="ap-note">正在读取绑定…</p>}>
          <LazyFeishuSocialAccountsEnhance assistantId="main" connectorId={repair?.id} />
        </Suspense>
      ) : setupMode === "qr" ? (
          <div className="v3-social-qr-center" data-testid="social-qr-provision-stage">
            <div className="v3-social-qr-frame">
              {qrComplete ? (
                <div className="v3-social-qr-placeholder is-ok" data-testid="social-qr-completed-banner">
                  <Check size={28} />
                  <span>已接入</span>
                </div>
              ) : qrImageUrl ? (
                <img src={qrImageUrl} alt={`${phoneChannelName[activeSpec.id]}扫码二维码`} width={184} height={184} />
              ) : qrAttempt?.status === "saving" ? (
                <div className="v3-social-qr-placeholder">
                  <Loader2 size={20} className="pk-spin" />
                  <span>正在保存连接…</span>
                </div>
              ) : qrError || qrAttempt?.status === "failed" || qrAttempt?.status === "expired" ? (
                <div className="v3-social-qr-placeholder is-err">
                  <span>{qrError || qrAttempt?.error || "二维码已失效"}</span>
                </div>
              ) : (
                <div className="v3-social-qr-placeholder">
                  <Loader2 size={20} className="pk-spin" />
                  <span>正在申请二维码…</span>
                </div>
              )}
            </div>
            <p className="v3-social-qr-instr">
              {qrComplete ? `已接入 ${phoneChannelName[activeSpec.id]}，正在返回连接列表…` : qrAttempt?.demoMode ? "仅演示扫码流程，请勿使用真实账号。" : activeSpec.qrHint}
            </p>
            {(!qrAttempt?.demoMode || qrError) && !qrComplete && (
              <span className="phone-connection-note" role="status">
                {qrError || qrAttempt?.statusText || (qrStarting ? "正在连接平台…" : "等待扫码")}
              </span>
            )}
            {qrAttempt?.hint && (qrError || qrAttempt.status === "failed" || qrAttempt.status === "expired") ? (
              <span className="faint" style={{ fontSize: 11.5, textAlign: "center", maxWidth: 280 }} data-testid="social-qr-hint">
                {qrAttempt.hint}
              </span>
            ) : null}
            {qrAttempt?.referenceId && (qrError || qrAttempt.status === "failed" || qrAttempt.status === "expired") ? (
              <details className="faint" style={{ fontSize: 11, maxWidth: 280 }} data-testid="social-qr-diagnostics">
                <summary style={{ cursor: "pointer", textAlign: "center" }}>查看诊断信息</summary>
                <div className="mono" style={{ marginTop: 4, lineHeight: 1.5, wordBreak: "break-all" }}>
                  <div>参考号：{qrAttempt.referenceId}</div>
                  {qrAttempt.stage ? <div>阶段：{qrAttempt.stage}</div> : null}
                  {qrAttempt.errorCode ? <div>错误码：{qrAttempt.errorCode}</div> : null}
                  {qrAttempt.httpStatus ? <div>HTTP：{qrAttempt.httpStatus}</div> : null}
                </div>
              </details>
            ) : null}
            <div className="row" style={{ gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
              {qrComplete ? (
                <PocketButton
                  size="sm"
                  variant="primary"
                  data-testid="social-qr-return-now"
                  onClick={() => {
                    clearQrAutoReturnTimer();
                    refreshPhoneConnections();
                    leavePlatform();
                  }}
                >
                  <ArrowLeft size={12} />
                  <span>立即返回</span>
                </PocketButton>
              ) : (
                <>
                  {qrAttempt?.demoMode ? (
                    <PocketButton
                      size="sm"
                      variant="primary"
                      data-testid="social-qr-demo-confirm"
                      disabled={qrCompletingDemo || !cfg}
                      onClick={() => void handleCompleteDemoQr()}
                    >
                      <Check size={12} />
                      <span>{qrCompletingDemo ? "接入中…" : "模拟扫码确认"}</span>
                    </PocketButton>
                  ) : null}
                  <PocketButton
                    size="sm"
                    variant="soft"
                    data-testid="social-qr-refresh"
                    disabled={qrStarting}
                    onClick={() => void startQrFor(activeSpec.id)}
                  >
                    <RefreshCw size={12} />
                    <span>{qrStarting ? "申请中…" : "刷新二维码"}</span>
                  </PocketButton>
                </>
              )}
            </div>
          </div>
        ) : activeSpec.id === "feishu" ? (
          <div className="v3-asst-conn-form" data-testid="social-account-inline-form">
            <details className="phone-feishu-guide">
              <summary>准备飞书应用与权限</summary>
              <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <PocketButton
                  size="sm"
                  variant="ghost"
                  onClick={() => handleCopyText(FEISHU_PERMISSIONS_IMPORT_JSON, "已复制权限导入 JSON")}
                >
                  <Copy size={12} />
                  <span>复制权限 JSON</span>
                </PocketButton>
              </div>
              <ol>
                <li>在飞书开放平台创建企业自建应用并开启「机器人」能力，批量导入上方权限 JSON。</li>
                <li>在「事件与回调」选择「使用长连接接收事件」，添加事件 <code className="mono">im.message.receive_v1</code> 并发布版本。</li>
                <li>填入下方 App ID 与 App Secret 保存；首次私聊发送配对码即可双向对话（扫码接入则自动完成配对）。</li>
              </ol>
            </details>
            <div className="row" style={{ gap: 6 }}>
              <PocketButton
                size="sm"
                variant={feishuRegion === "feishu" ? "primary" : "soft"} aria-pressed={feishuRegion === "feishu"}
                onClick={() => setFeishuRegion("feishu")}
              >
                飞书中国版
              </PocketButton>
              <PocketButton
                size="sm"
                variant={feishuRegion === "lark" ? "primary" : "soft"} aria-pressed={feishuRegion === "lark"}
                onClick={() => setFeishuRegion("lark")}
              >
                Lark 国际版
              </PocketButton>
            </div>
            <label className="stack phone-credential">
              <span className="faint">显示名称（可选）</span>
              <PocketInput
                value={connLabel}
                onChange={(e) => setConnLabel(e.target.value)}
                placeholder="例如：飞书私人助理"
              />
            </label>
            <label className="stack phone-credential">
              <span className="faint">App ID</span>
              <PocketInput
                mono
                data-testid="social-feishu-appid-input"
                value={feishuAppId}
                onChange={(e) => setFeishuAppId(e.target.value)}
                placeholder="cli_xxxxxxxxxxxxxxxx"
              />
            </label>
            <label className="stack phone-credential">
              <span className="faint">App Secret（中继端加密保存，不回传）</span>
              <PocketInput
                mono
                type="password" autoComplete="new-password"
                data-testid="social-feishu-secret-input"
                value={feishuAppSecret}
                onChange={(e) => setFeishuAppSecret(e.target.value)}
                placeholder="输入应用的 App Secret"
              />
            </label>
            <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
              <PocketButton
                size="sm"
                variant="primary"
                data-testid="social-feishu-connect-btn"
                disabled={saving || !cfg || manualBlocked}
                onClick={() => void handleConnectFeishuManual()}
              >
                {saving ? "验证并连接中…" : "验证并启动长连接"}
              </PocketButton>
            </div>
          </div>
        ) : activeSpec.id === "qq" || activeSpec.id === "wechat" || activeSpec.id === "wecom" || activeSpec.id === "dingtalk" ? (
          <div className="v3-asst-conn-form" data-testid="social-account-inline-form">
            <p className="phone-connection-note">{activeSpec.guidance}</p>
            <label className="stack phone-credential">
              <span className="faint">显示名称（可选）</span>
              <PocketInput
                value={connLabel}
                onChange={(e) => setConnLabel(e.target.value)}
                placeholder={`例如：${phoneChannelName[activeSpec.id]}私人助理`}
              />
            </label>
            <label className="stack phone-credential">
              <span className="faint">
                {activeSpec.id === "qq"
                  ? "App ID"
                  : activeSpec.id === "wechat"
                    ? "iLink 服务地址（可选，默认官方地址）"
                    : activeSpec.id === "wecom"
                      ? "Bot ID"
                      : "Client ID"}
              </span>
              <PocketInput
                mono
                data-testid={`social-${activeSpec.id}-id-input`}
                value={manualIdField}
                onChange={(e) => setManualIdField(e.target.value)}
                placeholder={activeSpec.endpointPlaceholder}
              />
            </label>
            <label className="stack phone-credential">
              <span className="faint">
                {activeSpec.id === "qq"
                  ? "App Secret（中继端加密封存，不回传）"
                  : activeSpec.id === "wechat"
                    ? "Bot Token（中继端加密封存，不回传）"
                    : activeSpec.id === "wecom"
                      ? "Secret（中继端加密封存，不回传）"
                      : "Client Secret（中继端加密封存，不回传）"}
              </span>
              <PocketInput
                mono
                type="password" autoComplete="new-password"
                data-testid={`social-${activeSpec.id}-secret-input`}
                value={manualSecretField}
                onChange={(e) => setManualSecretField(e.target.value)}
                placeholder="输入对应平台机器人密钥"
              />
            </label>
            {activeSpec.id === "qq" || activeSpec.id === "wechat" ? (
              <label className="stack phone-credential">
                <span className="faint">
                  {activeSpec.id === "qq" ? "主人 QQ OpenID（可选，留空用配对码认主）" : "主人微信标识（可选，留空用认主口令绑定）"}
                </span>
                <PocketInput
                  mono
                  value={manualExtraField}
                  onChange={(e) => setManualExtraField(e.target.value)}
                  placeholder="留空则使用配对码"
                />
              </label>
            ) : null}
            <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
              <PocketButton
                size="sm"
                variant="primary"
                data-testid={`social-${activeSpec.id}-connect-btn`}
                disabled={saving || !cfg || manualBlocked}
                onClick={() => void handleConnectPlatformManual(activeSpec.id as "qq" | "wechat" | "wecom" | "dingtalk")}
              >
                {saving ? "验证并连接中…" : activeSpec.id === "wechat" ? "验证并启动长轮询" : "验证并启动长连接"}
              </PocketButton>
            </div>
          </div>
        ) : null}
    </>
  );
}

export function AssistantPresets({ onSchedule }: { onSchedule?: () => void }) {
  const toast = useToast();
  const tasks = taskBoardStore.use(s => s.tasks);
  const [seedingId, setSeedingId] = useState<string | null>(null);

  function disablePreset(id: string) {
    deleteTaskCard(id);
    toast("已停用并从日历移除");
  }

  async function enablePreset(id: PresetAutomationItem["id"]) {
    setSeedingId(id);
    try {
      const result = await applyAssistantOnboarding({ presets: [id] });
      if (activePresetTask(taskBoardStore.get().tasks, id)) toast(result.seededTasks ? "已添加到日历" : "日历中已有此任务");
      else toast("正在等待日历同步");
    } catch (e) {
      toast(assistantActionError(e, "暂时无法开启提醒"), true);
    } finally {
      setSeedingId(null);
    }
  }

  return (
    <PocketCard>
      <div className="stack" style={{ gap: 10 }}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div className="v3-asst-card-title"><Calendar size={15} /><strong>定时与主动提醒</strong></div>
          {onSchedule && <PocketButton size="sm" variant="ghost" data-testid="dot-quick-automation" onClick={onSchedule}>查看日程<ChevronRight size={13} /></PocketButton>}
        </div>
        {PRESET_AUTOMATIONS.map(preset => {
          const task = activePresetTask(tasks, preset.id);
          return (
            <div key={preset.id} className="v3-asst-preset-row" data-preset={preset.id}>
              <div className="v3-asst-preset-meta">
                <span className="v3-ability-title-row">
                  <strong>{preset.title}</strong>
                  <PocketBadge tone={task ? "pink" : "neutral"}>每日 {task?.scheduledTime || preset.schedule}</PocketBadge>
                </span>
                <span className="faint">自动执行 · {preset.desc}</span>
              </div>
              {onSchedule ? (
                <PocketSwitch label={preset.title} checked={!!task} disabled={seedingId !== null}
                  onCheckedChange={() => task ? disablePreset(task.id) : void enablePreset(preset.id)} />
              ) : task ? (
                <PocketButton size="sm" variant="soft" aria-label={`停用${preset.title}`} title="停用并从日历移除" onClick={() => disablePreset(task.id)}>
                  <span>已启用</span><Check size={13} />
                </PocketButton>
              ) : (
                <PocketButton size="sm" variant="soft" disabled={seedingId !== null} onClick={() => void enablePreset(preset.id)}>
                  <Plus size={12} /><span>{seedingId === preset.id ? "开启中…" : "一键启用"}</span>
                </PocketButton>
              )}
            </div>
          );
        })}
      </div>
    </PocketCard>
  );
}

export function AssistantAutomationSpace() {
  const toast = useToast();
  const tasks = taskBoardStore.use(s => s.tasks);
  const reminders = assistantStore.use(s => s.reminders);
  const [auditItems, setAuditItems] = useState<SideAssistantAuditEntry[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);
  const auditRequest = useRef(0);
  const refreshAudit = useCallback(async (notify = false) => {
    const request = ++auditRequest.current;
    setLoadingAudit(true);
    const list = await fetchSideAssistantAudit(25);
    if (request !== auditRequest.current) return;
    setAuditItems(list);
    setLoadingAudit(false);
    if (notify) toast(list.length ? "已刷新复盘记录" : "暂无可显示的复盘记录");
  }, [toast]);

  useEffect(() => {
    void refreshAudit();
    return () => { auditRequest.current++; };
  }, [refreshAudit]);

  const scheduledTasks = useMemo(() => tasks.filter(t => t.status !== "done" && Boolean(t.scheduledTime || t.triggerAt))
    .sort((a, b) => a.dateKey.localeCompare(b.dateKey) || (a.scheduledTime ?? "").localeCompare(b.scheduledTime ?? "")), [tasks]);

  return (
    <div className="v3-asst-inline-page" data-testid="assistant-automation-space">
      <AssistantPresets />
      <PocketCard>
        <div className="stack" style={{ gap: 10 }}>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <div className="v3-asst-card-title"><Clock size={15} /><strong>日历与提醒</strong></div>
            <PocketButton variant="ghost" size="sm" onClick={() => openTasksPage()}>打开日历<ChevronRight size={13} /></PocketButton>
          </div>
          {!scheduledTasks.length && !reminders.length && <span className="faint">暂无待执行的任务</span>}
          {scheduledTasks.map(task => <div key={task.id} className="v3-asst-preset-row">
            <strong>{task.title}</strong>
            <span className="faint">{task.dateKey} {task.scheduledTime}</span>
          </div>)}
          {reminders.map(reminder => <div className="v3-asst-preset-row" key={reminder.id}>
            <div className="v3-asst-preset-meta">
              <strong>{reminder.text}</strong>
              {reminder.dueAt && <span className="faint">{new Date(reminder.dueAt).toLocaleString()}</span>}
            </div>
            <PocketIconButton size="sm" tooltip="删除提醒" onClick={() => void deleteAssistantReminder(reminder.id)
              .then(() => toast("已删除提醒"), e => toast(assistantActionError(e, "无法删除提醒"), true))}>
              <Trash2 size={14} />
            </PocketIconButton>
          </div>)}
        </div>
      </PocketCard>
      <PocketCard>
        <div className="stack" style={{ gap: 10 }}>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <div className="v3-asst-card-title">
              <Activity size={15} />
              <strong>最近整理</strong>
            </div>
            <PocketButton size="sm" variant="ghost" disabled={loadingAudit} onClick={() => void refreshAudit(true)}>
              <RefreshCw size={12} />
              <span>刷新</span>
            </PocketButton>
          </div>
          {auditItems.length === 0 ? (
            <div className="faint" style={{ fontSize: 12.5 }}>
              {loadingAudit ? "正在读取复盘记录…" : "当前没有可显示的复盘记录。"}
            </div>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {auditItems.slice(0, 12).map((item) => {
                const sourceLabelMap: Record<string, string> = {
                  user_chat: "对话",
                  voice_call: "语音通话",
                  agent_notice: "智能体通知",
                  calendar_trigger: "日历提醒",
                  external_source: "外部信息",
                };
                const memOpLabelMap: Record<string, string> = {
                  upsert: "新增",
                  create: "新增",
                  update: "更新",
                  delete: "删除",
                  remove: "删除",
                };
                const calOpLabelMap: Record<string, string> = {
                  create: "新增",
                  upsert: "新增",
                  update: "更新",
                  done: "完成",
                  complete: "完成",
                  delete: "删除",
                  cancel: "取消",
                };
                const skippedReasonMap: Record<string, string> = {
                  "wake-suppressed": "暂无需打扰",
                  "review-error": "本次整理出错",
                  closed: "已停止",
                  disabled: "已关闭",
                  empty: "无新内容",
                  cooldown: "冷却中",
                  noise: "无需记录",
                };
                const sourceLabel = sourceLabelMap[item.sourceKind] ?? "后台整理";
                const skippedLabel = item.skippedReason
                  ? (skippedReasonMap[item.skippedReason] ?? "暂无需提醒")
                  : null;
                return (
                <div key={item.id} className="v3-asst-audit-row">
                  <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
                    <div className="row" style={{ gap: 6, alignItems: "center" }}>
                      <PocketBadge tone={item.wokeMain ? "pink" : "neutral"}>{sourceLabel}</PocketBadge>
                      <strong>{item.summary}</strong>
                    </div>
                    <span className="faint mono" style={{ fontSize: 11 }}>
                      {new Date(item.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                    </span>
                  </div>
                  <div className="row" style={{ gap: 6, flexWrap: "wrap", marginTop: 4 }}>
                    {item.memoryOps?.map((m, idx) => (
                      <PocketBadge key={`m-${idx}`} tone="mint">
                        记忆{memOpLabelMap[m.op] ?? "更新"}：{m.title}
                      </PocketBadge>
                    ))}
                    {item.calendarOps?.map((c, idx) => (
                      <PocketBadge key={`c-${idx}`} tone="pink">
                        日历{calOpLabelMap[c.op] ?? "更新"}：{c.title}
                      </PocketBadge>
                    ))}
                    {item.wokeMain ? (
                      <PocketBadge tone="warn">主动提醒：{item.wokeMain.topic}</PocketBadge>
                    ) : null}
                    {skippedLabel ? <span className="faint">未提醒：{skippedLabel}</span> : null}
                  </div>
                </div>
                );
              })}
            </div>
          )}
        </div>
      </PocketCard>
    </div>
  );
}

const BUILTIN_ACP_HARNESS_OPTIONS: ReadonlyArray<{ value: string; label: string }> =
  COMMON_ACP_HARNESS_CATALOG.map((h) => ({ value: h.id, label: h.label }));
const EFFORT_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "", label: "使用默认值" },
  { value: "low", label: "低（快速省流）" },
  { value: "medium", label: "中（均衡）" },
  { value: "high", label: "高（深度推理）" },
  { value: "xhigh", label: "超高（极深推理）" },
];

export function AssistantInlineConfigSpace({ subTab, onSubTab }: {
  subTab: AssistantTab;
  onSubTab: (tab: AssistantTab) => void;
}) {
  const cfg = assistantConfigStore.use((s) => s.config);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (panel.current) panel.current.scrollTop = 0; }, [subTab]);
  void BUILTIN_ACP_HARNESS_OPTIONS;
  void EFFORT_OPTIONS;

  return (
    <div className="v3-asst-inline-page" ref={panel} data-testid="assistant-inline-config-space">
      <AssistantSettings
        subTab={subTab}
        onSubTab={onSubTab}
        replyPanel={<AssistantReplyEnginePanel onOpenModelsTab={() => onSubTab("models")} />}
        drawerModelsPanel={
          cfg ? (
            <AssistantDrawerModelsQuickPanel
              cfg={cfg}
              onSwitchToReplyTab={() => onSubTab("reply")}
            />
          ) : undefined
        }
      />
    </div>
  );
}

export function AssistantInlineMemoriesSpace() {
  return (
    <div className="v3-asst-inline-page" data-testid="assistant-inline-memories-space">
      <AssistantMemoryPane drawerMode />
    </div>
  );
}
