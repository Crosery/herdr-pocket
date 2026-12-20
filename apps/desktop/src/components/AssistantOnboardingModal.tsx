import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Cpu,
  ExternalLink,
  Globe,
  KeyRound,
  Laptop,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Zap,
} from "lucide-react";
import {
  LIVE_AVATAR_BACKGROUND_HEX,
  PROVIDER_PRESETS,
  clampAcpModelEffort,
  createDefaultLiveAvatarRig,
  isLiveAvatarId,
  mergeAcpHarnessModelChoices,
  resolveAcpModelThinkingLevels,
  type AcpHarnessInfoView,
  type AssistantExecutionMode,
  type AssistantOnboardingStepId,
  type Device,
  type LiveAvatarBuiltinPresetId,
  type LiveAvatarRigConfigV1,
  type ModelProtocol,
  type ModelRef,
  type ProviderPatch,
} from "@herdr-pocket/protocol";
import {
  LEGACY_RELAY_ONBOARDING_LOCAL_TOAST,
  applyAssistantOnboarding,
  assistantActionError,
  assistantConfigStore,
  closeAssistantOnboardingModal,
  fetchAcpHarnesses,
  getCachedAcpModelsMap,
  isLegacyRelayOnboardingError,
  loadAssistantConfig,
  markLocalAssistantOnboardingDismissed,
  patchOnboardingLifecycle,
  saveAssistantConfig,
  updateAssistantSettings,
  useAcpModelsCacheVersion,
} from "../lib/assistant";
import {
  COMPANION_CHARACTERS,
  DEFAULT_ASSISTANT_AVATAR_ID,
  assistantAvatarStore,
  resolveCompanionCharacter,
  resolveCompanionMoodAsset,
  resolveCompanionMoodMotionVideo,
  setAssistantAvatarId,
  setAssistantCustomName,
  setLiveAvatarDiyEnabled,
  setLiveAvatarRig,
  type CompanionCharacterId,
  type CompanionMood,
} from "../lib/assistantAvatarStore";
import { LIVE_AVATAR_PRESET_LIST } from "../lib/liveAvatar/presets";
import {
  DEFAULT_ONBOARDING_ASSISTANT_NAME,
  MAX_ONBOARDING_ASSISTANT_NAME_LEN,
  ONBOARDING_STEP_ORDER,
  formatOnboardingEngineDisplayName,
  nextOnboardingStep,
  normalizeOnboardingAssistantName,
  onboardingStepIndex,
  prevOnboardingStep,
  resolveDefaultExecutionMode,
  resolveInitialOnboardingStep,
  summarizeLiveEnvironment,
} from "../lib/assistantOnboardingFlow";
import { assetUrl } from "../lib/bridge";
import { liveStore, settingsStore } from "../lib/store";
import { setTutorialStatus } from "../lib/relay";
import { openSettingsFrame, setWorkbenchMode } from "../shell/shellStore";
import { testDraft } from "../views/settings/modelTests";
import { AssistantUnifiedModelPopover } from "./AssistantUnifiedModelPopover";
import { LiveAvatarCanvas } from "./LiveAvatarCanvas";
import { LiveAvatarDiyModal } from "./LiveAvatarDiyModal";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { useEnvironmentMotionPaused } from "./XiaoyangLivingSvg";
import {
  PocketButton,
  PocketInput,
  PocketModal,
  PocketSelect,
  PocketSwitch,
  useToast,
} from "./PocketUI";

const AVATAR_PRESETS = COMPANION_CHARACTERS.slice(0, 6);
/** Per-tile CSS stagger step (ms) so the 6 companion cards breathe naturally without locking in unison. */
const ONBOARDING_TILE_BREATH_STAGGER_MS = 280;
/** Default 2.5D pure-white dynamic preset selected when toggling DIY ON inside onboarding. */
const DEFAULT_ONBOARDING_LIVE_PRESET_ID: LiveAvatarBuiltinPresetId = "cloud-lamb";
/** Minimum diameter (px) where OnboardingAnimatedCompanion mounts an MP4 video instead of lightweight animated WebP. */
const ONBOARDING_VIDEO_MIN_DIAMETER_PX = 60;

export function OnboardingAnimatedCompanion({
  characterId,
  mood,
  size,
  alt,
  staggerIndex = 0,
  testId,
}: {
  characterId: CompanionCharacterId;
  mood: CompanionMood;
  size: number;
  alt: string;
  staggerIndex?: number;
  testId?: string;
}) {
  const motionPaused = useEnvironmentMotionPaused(false);
  const portraitSrc = useMemo(
    () => assetUrl(resolveCompanionMoodAsset(characterId, mood, { staticOnly: false })),
    [characterId, mood],
  );
  const animatedWebpRel = `motion/${characterId}/idle.webp`;
  const animatedWebpSrc = useMemo(() => assetUrl(animatedWebpRel), [animatedWebpRel]);
  const videoRel = useMemo(
    () => resolveCompanionMoodMotionVideo(characterId, mood, { staticOnly: false }),
    [characterId, mood],
  );
  const videoSrc = useMemo(() => (videoRel ? assetUrl(videoRel) : null), [videoRel]);
  const [videoReady, setVideoReady] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false);

  useEffect(() => {
    setVideoReady(false);
    setVideoFailed(false);
  }, [videoSrc, characterId]);

  const useVideo = size >= ONBOARDING_VIDEO_MIN_DIAMETER_PX && Boolean(videoSrc) && !motionPaused && !videoFailed;
  const imgSrc = motionPaused ? portraitSrc : !useVideo || videoFailed ? animatedWebpSrc : portraitSrc;

  const delayStyle =
    staggerIndex > 0
      ? ({ animationDelay: `${staggerIndex * ONBOARDING_TILE_BREATH_STAGGER_MS}ms` } as const)
      : undefined;

  return (
    <span
      className={`v3-asst-onb-living-media is-living-anim is-anim-${mood}${videoReady && useVideo ? " is-video-ready" : ""}`}
      data-testid={testId}
      data-animated-companion="true"
      data-character-id={characterId}
      data-motion-video={videoRel ?? ""}
      data-motion-webp={animatedWebpRel}
      style={{ width: size, height: size, backgroundColor: LIVE_AVATAR_BACKGROUND_HEX }}
    >
      <img
        src={imgSrc}
        alt={alt}
        width={size}
        height={size}
        draggable={false}
        className="v3-asst-onb-avatar-img is-living-img"
        style={{ ...delayStyle, backgroundColor: LIVE_AVATAR_BACKGROUND_HEX }}
      />
      {useVideo && videoSrc ? (
        <video
          key={videoSrc}
          src={videoSrc}
          poster={portraitSrc}
          width={size}
          height={size}
          className={`v3-asst-onb-living-video${videoReady ? " is-ready" : ""}`}
          autoPlay
          loop
          muted
          playsInline
          disableRemotePlayback
          preload="auto"
          aria-hidden="true"
          onLoadedData={() => setVideoReady(true)}
          onCanPlay={() => setVideoReady(true)}
          onError={() => {
            setVideoReady(false);
            setVideoFailed(true);
          }}
        />
      ) : null}
    </span>
  );
}

export interface AssistantOnboardingModalProps {
  open: boolean;
  mode: "auto" | "manual";
  onClose: () => void;
  onEnterAssistant?: () => void;
}

export function AssistantOnboardingModal({
  open,
  mode,
  onClose,
  onEnterAssistant,
}: AssistantOnboardingModalProps) {
  const toast = useToast();
  const cfg = assistantConfigStore.use((s) => s.config);
  const cfgLoaded = assistantConfigStore.use((s) => s.loaded);
  const _acpModelsCacheVersion = useAcpModelsCacheVersion();
  void _acpModelsCacheVersion;
  const devicesMap = liveStore.use((s) => s.devices);
  const agentsMap = liveStore.use((s) => s.agents);
  const lifecycle = liveStore.use((s) => s.lifecycle);
  const lifecycleLegacyFallback = liveStore.use((s) => s.lifecycleLegacyFallback);
  const currentAvatarId = assistantAvatarStore.use((s) => s.avatarId);
  const currentCustomName = assistantAvatarStore.use((s) => s.customName);
  const storeLiveDiyEnabled = assistantAvatarStore.use((s) => s.liveAvatarDiyEnabled);
  const storeLiveRig = assistantAvatarStore.use((s) => s.liveAvatarRig);
  const liveAvatarCustomSourceDataUrl = assistantAvatarStore.use((s) => s.liveAvatarCustomSourceDataUrl);

  const onlineHosts = useMemo(
    () => Object.values(devicesMap).filter((d): d is Device => d.kind === "host" && d.online),
    [devicesMap],
  );
  const envSummary = useMemo(
    () => summarizeLiveEnvironment(devicesMap, agentsMap),
    [agentsMap, devicesMap],
  );

  const [step, setStep] = useState<AssistantOnboardingStepId>("identity");
  const [maxVisitedIdx, setMaxVisitedIdx] = useState(0);
  const [skipConfirmOpen, setSkipConfirmOpen] = useState(false);
  const [skipping, setSkipping] = useState(false);

  // Step 1: identity + optional experimental 2.5D pure-white dynamic avatar opt-in
  const [avatarId, setAvatarId] = useState<string>(() => {
    const initial = currentAvatarId || DEFAULT_ASSISTANT_AVATAR_ID;
    return isLiveAvatarId(initial)
      ? (assistantAvatarStore.get().lastBuiltInAvatarId || DEFAULT_ASSISTANT_AVATAR_ID)
      : initial;
  });
  const [nameInput, setNameInput] = useState<string>(
    currentCustomName || cfg?.name || DEFAULT_ONBOARDING_ASSISTANT_NAME,
  );
  const [liveDiyEnabled, setLiveDiyEnabled] = useState<boolean>(storeLiveDiyEnabled);
  const [useLiveRig, setUseLiveRig] = useState<boolean>(
    () => storeLiveDiyEnabled && isLiveAvatarId(currentAvatarId) && storeLiveRig !== null,
  );
  const [liveRigDraft, setLiveRigDraft] = useState<LiveAvatarRigConfigV1>(
    () => storeLiveRig ?? createDefaultLiveAvatarRig(DEFAULT_ONBOARDING_LIVE_PRESET_ID),
  );
  const [liveDiyStudioOpen, setLiveDiyStudioOpen] = useState(false);

  // Step 2: brain (local agent vs API model)
  const [execMode, setExecMode] = useState<AssistantExecutionMode>("acp");
  const [acpDeviceId, setAcpDeviceId] = useState<string>(cfg?.acp?.deviceId ?? "");
  const [acpHarness, setAcpHarness] = useState<string>(cfg?.acp?.harness || "claude");
  const [acpModel, setAcpModel] = useState<string>(cfg?.acp?.model || "");
  const [acpEffort, setAcpEffort] = useState<string>(cfg?.acp?.effort || "");
  const [autoApproveSafe, setAutoApproveSafe] = useState<boolean>(cfg?.acp?.permissionMode !== "ask");
  const [harnesses, setHarnesses] = useState<AcpHarnessInfoView[]>([]);
  const [scanningHarnesses, setScanningHarnesses] = useState(false);
  const [scanDone, setScanDone] = useState(false);
  const userTouchedHarnessRef = useRef(false);

  // Step 2: API model selection & inline quick-add provider
  const [selectedApiModelKey, setSelectedApiModelKey] = useState<string>("");
  const [showQuickAddProvider, setShowQuickAddProvider] = useState(false);
  const [presetId, setPresetId] = useState<string>(PROVIDER_PRESETS[0]?.id ?? "deepseek");
  const [provBaseUrl, setProvBaseUrl] = useState<string>(PROVIDER_PRESETS[0]?.baseUrl ?? "");
  const [provProtocol, setProvProtocol] = useState<ModelProtocol>(PROVIDER_PRESETS[0]?.protocol ?? "openai");
  const [provApiKey, setProvApiKey] = useState<string>("");
  const [provModelName, setProvModelName] = useState<string>(PROVIDER_PRESETS[0]?.recommendedModel ?? "");
  const [provTesting, setProvTesting] = useState(false);
  const [provSaving, setProvSaving] = useState(false);
  const [provTestResult, setProvTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  // Step 3: readiness & upkeep preferences
  const [autoMemoryAndTodo, setAutoMemoryAndTodo] = useState<boolean>(
    cfg?.subAssistant?.autoMemory !== false,
  );
  const [proactiveAlerts, setProactiveAlerts] = useState<boolean>(
    cfg?.subAssistant?.autoWake !== false,
  );
  const [step3SyncState, setStep3SyncState] = useState<"idle" | "syncing" | "ready" | "error">("idle");
  const [step3Error, setStep3Error] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);

  const prevOpenRef = useRef(false);

  // Initialize fresh wizard draft each time the modal transitions from closed -> open.
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened) return;

    if (!cfgLoaded) {
      void loadAssistantConfig();
    }
    const initStep = resolveInitialOnboardingStep(lifecycle, mode);
    setStep(initStep);
    setMaxVisitedIdx(onboardingStepIndex(initStep));
    setSkipConfirmOpen(false);
    setSkipping(false);
    setFinishing(false);
    setStep3SyncState("idle");
    setStep3Error(null);

    const avatarSnap = assistantAvatarStore.get();
    const initialBuiltIn = isLiveAvatarId(avatarSnap.avatarId)
      ? (avatarSnap.lastBuiltInAvatarId || DEFAULT_ASSISTANT_AVATAR_ID)
      : (avatarSnap.avatarId || DEFAULT_ASSISTANT_AVATAR_ID);
    setAvatarId(initialBuiltIn);
    setLiveDiyEnabled(avatarSnap.liveAvatarDiyEnabled);
    setLiveRigDraft(avatarSnap.liveAvatarRig ?? createDefaultLiveAvatarRig(DEFAULT_ONBOARDING_LIVE_PRESET_ID));
    setUseLiveRig(
      avatarSnap.liveAvatarDiyEnabled &&
        isLiveAvatarId(avatarSnap.avatarId) &&
        avatarSnap.liveAvatarRig !== null,
    );
    setLiveDiyStudioOpen(false);
    setNameInput(
      avatarSnap.customName ||
        assistantConfigStore.get().config?.name ||
        DEFAULT_ONBOARDING_ASSISTANT_NAME,
    );

    const latestCfg = assistantConfigStore.get().config;
    const defaultMode = resolveDefaultExecutionMode({
      onlineHostCount: onlineHosts.length,
      savedMode: latestCfg?.executionMode,
      apiModelCount: latestCfg?.models?.length ?? 0,
    });
    setExecMode(defaultMode);
    setAcpDeviceId(latestCfg?.acp?.deviceId ?? "");
    setAcpHarness(latestCfg?.acp?.harness || "claude");
    setAcpModel(latestCfg?.acp?.model || "");
    setAcpEffort(latestCfg?.acp?.effort || "");
    setAutoApproveSafe(latestCfg?.acp?.permissionMode !== "ask");
    userTouchedHarnessRef.current = Boolean(latestCfg?.acp?.harness);
    const primaryApi = latestCfg?.models?.[0];
    setSelectedApiModelKey(primaryApi ? `${primaryApi.provider}::${primaryApi.model}` : "");
    setShowQuickAddProvider(!(latestCfg?.models?.length));
    setProvTestResult(null);
    setAutoMemoryAndTodo(latestCfg?.subAssistant?.autoMemory !== false);
    setProactiveAlerts(latestCfg?.subAssistant?.autoWake !== false);
  }, [cfgLoaded, lifecycle, mode, onlineHosts.length, open]);

  // Keep primary API selection populated once config arrives asynchronously.
  useEffect(() => {
    if (!open || selectedApiModelKey || !cfg?.models?.length) return;
    const first = cfg.models[0]!;
    setSelectedApiModelKey(`${first.provider}::${first.model}`);
    setShowQuickAddProvider(false);
  }, [cfg?.models, open, selectedApiModelKey]);

  const scanHarnesses = useCallback(
    async (refresh = false) => {
      if (onlineHosts.length === 0) {
        setHarnesses([]);
        setScanDone(true);
        return;
      }
      setScanningHarnesses(true);
      try {
        const res = await fetchAcpHarnesses(acpDeviceId || undefined, refresh);
        setHarnesses(res.harnesses);
        setScanDone(true);
        if (!userTouchedHarnessRef.current) {
          const firstReady = res.harnesses.find((h) => h.available);
          if (firstReady) setAcpHarness(firstReady.id);
        }
        if (refresh) {
          const count = res.harnesses.filter((h) => h.available).length;
          toast(count > 0 ? `已检测到 ${count} 款就绪智能体` : "暂未检测到已安装的本地智能体");
        }
      } finally {
        setScanningHarnesses(false);
      }
    },
    [acpDeviceId, onlineHosts.length, toast],
  );

  // Trigger local agent scan when entering Step 2 (or changing target computer).
  useEffect(() => {
    if (!open || step !== "engine") return;
    void scanHarnesses(false);
  }, [open, scanHarnesses, step]);

  const resolvedName = useMemo(
    () => normalizeOnboardingAssistantName(nameInput),
    [nameInput],
  );

  const selectedApiModel = useMemo<ModelRef | null>(() => {
    const models = cfg?.models ?? [];
    if (models.length === 0) return null;
    if (selectedApiModelKey) {
      const hit = models.find((m) => `${m.provider}::${m.model}` === selectedApiModelKey);
      if (hit) return hit;
    }
    return models[0] ?? null;
  }, [cfg?.models, selectedApiModelKey]);

  const engineDisplayName = useMemo(
    () =>
      formatOnboardingEngineDisplayName({
        mode: execMode,
        acpHarness,
        acpModel,
        apiModel: selectedApiModel,
      }),
    [acpHarness, acpModel, execMode, selectedApiModel],
  );

  const readyHarnessesCount = useMemo(
    () => harnesses.filter((h) => h.available).length,
    [harnesses],
  );

  const selectedCharacter = useMemo(
    () => resolveCompanionCharacter(avatarId),
    [avatarId],
  );
  const livePresetRigs = useMemo(
    () =>
      LIVE_AVATAR_PRESET_LIST.map((preset) => ({
        preset,
        rig:
          liveRigDraft.presetId === preset.id
            ? liveRigDraft
            : createDefaultLiveAvatarRig(preset.id),
      })),
    [liveRigDraft],
  );
  const activeLiveRig = liveDiyEnabled && useLiveRig ? liveRigDraft : null;

  const handleToggleLiveDiy = useCallback((nextEnabled: boolean) => {
    setLiveDiyEnabled(nextEnabled);
    if (nextEnabled) {
      setLiveRigDraft((prev) => prev ?? createDefaultLiveAvatarRig(DEFAULT_ONBOARDING_LIVE_PRESET_ID));
      setUseLiveRig(true);
    } else {
      setUseLiveRig(false);
      setLiveDiyStudioOpen(false);
    }
  }, []);

  const handleSelectLivePreset = useCallback((presetId: LiveAvatarBuiltinPresetId) => {
    setLiveDiyEnabled(true);
    setUseLiveRig(true);
    setLiveRigDraft((prev) =>
      prev.presetId === presetId ? prev : createDefaultLiveAvatarRig(presetId),
    );
  }, []);

  const handleOpenLiveStudio = useCallback(() => {
    setLiveDiyEnabled(true);
    setUseLiveRig(true);
    // Seed local store draft without broadcasting yet so Studio opens on the currently chosen preset.
    setLiveAvatarDiyEnabled(true, { fromRemote: true });
    setLiveAvatarRig(liveRigDraft, { fromRemote: true });
    setLiveDiyStudioOpen(true);
  }, [liveRigDraft]);

  const handleLiveStudioOpenChange = useCallback((nextOpen: boolean) => {
    setLiveDiyStudioOpen(nextOpen);
    if (!nextOpen) {
      const saved = assistantAvatarStore.get().liveAvatarRig;
      if (saved) {
        setLiveRigDraft(saved);
        setUseLiveRig(true);
      }
    }
  }, []);

  const syncStepProgress = useCallback(
    (nextStep: AssistantOnboardingStepId, chosenMode?: AssistantExecutionMode) => {
      if (mode !== "auto" || lifecycleLegacyFallback) return;
      void patchOnboardingLifecycle({
        status: "in_progress",
        lastStep: nextStep,
        ...(chosenMode ? { chosenMode } : {}),
      }).catch(() => {});
    },
    [lifecycleLegacyFallback, mode],
  );

  const goToStep = useCallback(
    (target: AssistantOnboardingStepId) => {
      setSkipConfirmOpen(false);
      setStep(target);
      setMaxVisitedIdx((prev) => Math.max(prev, onboardingStepIndex(target)));
      syncStepProgress(target, target === "ready" ? execMode : undefined);
    },
    [execMode, syncStepProgress],
  );

  // Step 3 real backend check & draft preparation (no fake timers).
  const runStep3Preparation = useCallback(async () => {
    setStep3SyncState("syncing");
    setStep3Error(null);
    try {
      // Apply avatar & nickname locally without echoing incompatible onboarding-only payloads to legacy relays.
      setAssistantAvatarId(avatarId, { fromRemote: lifecycleLegacyFallback });
      setAssistantCustomName(resolvedName, { fromRemote: lifecycleLegacyFallback });
      if (mode === "auto" && !lifecycleLegacyFallback) {
        await patchOnboardingLifecycle({
          status: "in_progress",
          lastStep: "ready",
          chosenMode: execMode,
        });
      }
      setStep3SyncState("ready");
    } catch (e) {
      if (isLegacyRelayOnboardingError(e)) {
        liveStore.set({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
        setStep3SyncState("ready");
        return;
      }
      setStep3Error(assistantActionError(e, "暂时没能连接中转服务，点下方重试即可"));
      setStep3SyncState("error");
    }
  }, [avatarId, execMode, lifecycleLegacyFallback, mode, resolvedName]);

  useEffect(() => {
    if (!open || step !== "ready") return;
    void runStep3Preparation();
  }, [open, runStep3Preparation, step]);

  const handleApplyPreset = (nextPresetId: string) => {
    setPresetId(nextPresetId);
    const found = PROVIDER_PRESETS.find((p) => p.id === nextPresetId);
    if (found) {
      setProvBaseUrl(found.baseUrl);
      setProvProtocol(found.protocol);
      setProvModelName(found.recommendedModel ?? "");
      setProvTestResult(null);
    }
  };

  const buildDraftProvider = (): { patch: ProviderPatch; model: string } | null => {
    const cleanUrl = provBaseUrl.trim();
    const cleanModel = provModelName.trim();
    if (!cleanUrl || !cleanModel) return null;
    const preset = PROVIDER_PRESETS.find((p) => p.id === presetId);
    const id = preset?.id || "custom-api";
    return {
      patch: {
        id,
        label: preset?.label || id,
        protocol: provProtocol,
        baseUrl: cleanUrl,
        ...(preset?.auth ? { auth: preset.auth } : {}),
        ...(provApiKey.trim() ? { apiKey: provApiKey.trim() } : {}),
      },
      model: cleanModel,
    };
  };

  const handleTestQuickProvider = async () => {
    const draft = buildDraftProvider();
    if (!draft) {
      setProvTestResult({ ok: false, text: "请先填写接口地址和模型名称" });
      return;
    }
    setProvTesting(true);
    setProvTestResult(null);
    try {
      const res = await testDraft(draft.patch, draft.model);
      setProvTestResult({
        ok: res.ok,
        text: res.ok
          ? `连接成功${res.firstMs ? `（首字 ${(res.firstMs / 1000).toFixed(1)} 秒）` : ""}`
          : res.error || "连接测试未通过，请检查地址与密钥",
      });
    } catch (e) {
      setProvTestResult({ ok: false, text: assistantActionError(e, "测试请求失败") });
    } finally {
      setProvTesting(false);
    }
  };

  const handleSaveQuickProvider = async () => {
    const draft = buildDraftProvider();
    if (!draft) {
      setProvTestResult({ ok: false, text: "请先填写接口地址和模型名称" });
      return;
    }
    setProvSaving(true);
    setProvTestResult(null);
    try {
      if (!assistantConfigStore.get().config) await loadAssistantConfig();
      const latest = assistantConfigStore.get().config;
      if (!latest) throw new Error("暂时无法读取助理设置");
      const nextRef: ModelRef = { provider: draft.patch.id, model: draft.model };
      const mergedModels = [
        nextRef,
        ...latest.models.filter((m) => !(m.provider === nextRef.provider && m.model === nextRef.model)),
      ];
      await saveAssistantConfig({
        rev: latest.rev,
        providers: [draft.patch],
        models: mergedModels,
        executionMode: "model",
      });
      setSelectedApiModelKey(`${nextRef.provider}::${nextRef.model}`);
      setProvApiKey("");
      setShowQuickAddProvider(false);
      toast("服务商与模型已保存");
    } catch (e) {
      setProvTestResult({ ok: false, text: assistantActionError(e, "保存失败，请检查填写内容") });
    } finally {
      setProvSaving(false);
    }
  };

  const handleConfirmSkip = async () => {
    if (mode === "manual") {
      closeAssistantOnboardingModal();
      onClose();
      return;
    }
    const activeServer = settingsStore.get().server;
    setSkipping(true);
    // Immediate local dismissal latch so legacy/unreachable relays can never trap the user in an infinite modal.
    markLocalAssistantOnboardingDismissed(activeServer, "skipped");
    try {
      const wasLegacy = lifecycleLegacyFallback || liveStore.get().lifecycleLegacyFallback;
      if (!wasLegacy) {
        await patchOnboardingLifecycle({ status: "skipped", lastStep: step });
      }
      const isLegacyNow = wasLegacy || liveStore.get().lifecycleLegacyFallback;
      if (settingsStore.get().tutorialStatus === 0) {
        await setTutorialStatus(1).catch(() => {});
      }
      toast(
        isLegacyNow
          ? LEGACY_RELAY_ONBOARDING_LOCAL_TOAST
          : "已跳过，随时可在助理菜单「使用引导」重新打开",
      );
      closeAssistantOnboardingModal();
      onClose();
    } catch (e) {
      if (isLegacyRelayOnboardingError(e)) {
        liveStore.set({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
        toast(LEGACY_RELAY_ONBOARDING_LOCAL_TOAST);
      } else {
        toast(LEGACY_RELAY_ONBOARDING_LOCAL_TOAST);
      }
      closeAssistantOnboardingModal();
      onClose();
    } finally {
      setSkipping(false);
    }
  };

  const handleFinish = async () => {
    const activeServer = settingsStore.get().server;
    const effectiveAvatarId = activeLiveRig ? activeLiveRig.id : avatarId;
    setFinishing(true);
    setStep3Error(null);

    const finalizeLocalClose = (legacyToast: boolean) => {
      markLocalAssistantOnboardingDismissed(activeServer, "completed");
      setLiveAvatarDiyEnabled(liveDiyEnabled, { fromRemote: true });
      if (liveDiyEnabled) {
        setLiveAvatarRig(liveRigDraft, { activate: Boolean(activeLiveRig), fromRemote: true });
      }
      setAssistantAvatarId(effectiveAvatarId, { fromRemote: true });
      setAssistantCustomName(resolvedName, { fromRemote: true });
      if (onEnterAssistant) {
        onEnterAssistant();
      } else {
        setWorkbenchMode("assistant");
      }
      toast(legacyToast ? LEGACY_RELAY_ONBOARDING_LOCAL_TOAST : `${resolvedName} 已就绪`);
      closeAssistantOnboardingModal();
      onClose();
    };

    try {
      const wasLegacy = lifecycleLegacyFallback || liveStore.get().lifecycleLegacyFallback;
      if (wasLegacy) {
        if (mode === "auto" && settingsStore.get().tutorialStatus === 0) {
          await setTutorialStatus(2).catch(() => {});
        }
        finalizeLocalClose(true);
        return;
      }

      // If user chose an API model that is not yet first in the model chain, promote it first.
      if (execMode === "model" && selectedApiModel && cfg?.models?.length) {
        const curFirst = cfg.models[0];
        if (
          !curFirst ||
          curFirst.provider !== selectedApiModel.provider ||
          curFirst.model !== selectedApiModel.model
        ) {
          const ordered = [
            selectedApiModel,
            ...cfg.models.filter(
              (m) =>
                !(m.provider === selectedApiModel.provider && m.model === selectedApiModel.model),
            ),
          ];
          await saveAssistantConfig({ rev: cfg.rev, models: ordered }).catch(() => {});
        }
      }

      const presets = autoMemoryAndTodo ? ["daily_memory_digest"] : [];
      await applyAssistantOnboarding({
        name: resolvedName,
        avatarId: effectiveAvatarId,
        liveAvatarDiyEnabled: liveDiyEnabled,
        ...(liveDiyEnabled ? { liveAvatarRig: liveRigDraft } : {}),
        executionMode: execMode,
        ...(execMode === "acp"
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
        subAssistant: {
          enabled: autoMemoryAndTodo || proactiveAlerts,
          autoMemory: autoMemoryAndTodo,
          autoCalendar: autoMemoryAndTodo,
          autoWake: proactiveAlerts,
        },
        presets,
        triggerGreeting: true,
      });

      const isLegacyNow = liveStore.get().lifecycleLegacyFallback;
      if (!isLegacyNow) {
        // Explicitly persist experimental live-avatar settings across Desktop + Mobile without assistant_reset.
        await updateAssistantSettings({
          liveAvatarDiyEnabled: liveDiyEnabled,
          ...(liveDiyEnabled ? { liveAvatarRig: liveRigDraft } : {}),
          avatarId: effectiveAvatarId,
          customName: resolvedName,
        }).catch(() => {});
      }

      if (mode === "auto" && settingsStore.get().tutorialStatus === 0) {
        await setTutorialStatus(2).catch(() => {});
      }

      finalizeLocalClose(isLegacyNow);
    } catch (e) {
      if (isLegacyRelayOnboardingError(e)) {
        liveStore.set({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
        if (mode === "auto" && settingsStore.get().tutorialStatus === 0) {
          await setTutorialStatus(2).catch(() => {});
        }
        finalizeLocalClose(true);
        return;
      }
      // Even on unexpected server rejection (e.g. legacy relay returning 400 on newer settings schema),
      // never lock the user inside onboarding permanently.
      const msg = assistantActionError(e, "暂时没能完成保存，请重试");
      setStep3Error(msg);
      if (mode === "auto") {
        finalizeLocalClose(true);
      } else {
        toast(msg, true);
      }
    } finally {
      setFinishing(false);
    }
  };

  const currentIdx = onboardingStepIndex(step);

  return (
    <PocketModal
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          if (mode === "manual") {
            onClose();
          } else {
            setSkipConfirmOpen(true);
          }
        }
      }}
      title="助理初始化引导"
      subtitle="三步完成你的私人助理设置"
      width={680}
      hideHeader
      onOpenAutoFocus={(e) => e.preventDefault()}
      className="v3-asst-onb-modal"
      overlayClassName="v3-asst-onb-overlay"
    >
      <div className="v3-asst-onb-shell" data-testid="assistant-onboarding-modal" data-step={step}>
        {/* Top shared bar: 3-step capsule progress + quiet "稍后设置" */}
        <div className="v3-asst-onb-topbar">
          <div className="v3-asst-onb-progress" role="tablist" aria-label="引导步骤">
            {ONBOARDING_STEP_ORDER.map((stepId, idx) => {
              const isCurrent = stepId === step;
              const isVisited = idx <= maxVisitedIdx;
              const isDone = idx < currentIdx;
              const label =
                stepId === "identity"
                  ? "步骤 1：认识你的助理"
                  : stepId === "engine"
                    ? "步骤 2：选择回复大脑"
                    : "步骤 3：了解工作环境";
              return (
                <button
                  key={stepId}
                  type="button"
                  role="tab"
                  aria-selected={isCurrent}
                  aria-label={label}
                  disabled={!isVisited}
                  data-testid={`onb-progress-${stepId}`}
                  className={`v3-asst-onb-pill${isCurrent ? " is-current" : ""}${isDone ? " is-done" : ""}`}
                  onClick={() => {
                    if (isVisited) goToStep(stepId);
                  }}
                />
              );
            })}
            <span className="v3-asst-onb-step-count mono">{currentIdx + 1} / 3</span>
          </div>
          <button
            type="button"
            className="v3-asst-onb-skip-link"
            data-testid="onb-skip-btn"
            onClick={() => {
              if (mode === "manual") {
                onClose();
              } else {
                setSkipConfirmOpen((v) => !v);
              }
            }}
          >
            {mode === "manual" ? "关闭" : "稍后设置"}
          </button>
        </div>

        {/* Inline non-blocking skip confirmation bar (zero window.confirm) */}
        {skipConfirmOpen && mode === "auto" ? (
          <div className="inline-alert v3-asst-onb-skip-bar" role="alert" data-testid="onb-skip-confirm-bar">
            <AlertCircle size={15} />
            <span className="grow">
              稍后再设助理？随时可在助理菜单「使用引导」中重新打开。
            </span>
            <div className="row" style={{ gap: 6, flexShrink: 0 }}>
              <PocketButton size="sm" variant="ghost" onClick={() => setSkipConfirmOpen(false)}>
                继续设置
              </PocketButton>
              <PocketButton
                size="sm"
                variant="soft"
                disabled={skipping}
                data-testid="onb-skip-confirm-btn"
                onClick={() => void handleConfirmSkip()}
              >
                {skipping ? "处理中…" : "确认跳过"}
              </PocketButton>
            </div>
          </div>
        ) : null}

        {/* Scrollable central body */}
        <div className="v3-asst-onb-body">
          {step === "identity" ? (
            <div className="v3-asst-onb-step is-identity" data-testid="onb-step-identity">
              <div className="v3-asst-onb-avatar-hero">
                <div
                  className={`v3-asst-onb-avatar-stage${activeLiveRig ? " is-live-white" : ""}`}
                  style={{ backgroundColor: LIVE_AVATAR_BACKGROUND_HEX }}
                >
                  {activeLiveRig ? (
                    <LiveAvatarCanvas
                      rig={activeLiveRig}
                      size={90}
                      mood="greeting"
                      interactive
                      customSourceDataUrl={liveAvatarCustomSourceDataUrl}
                      shape="rounded"
                      testId="onb-live-avatar-hero"
                    />
                  ) : (
                    <OnboardingAnimatedCompanion
                      characterId={selectedCharacter.id}
                      mood="greeting"
                      size={88}
                      alt={resolvedName}
                      testId="onb-animated-avatar-hero"
                    />
                  )}
                </div>
                <span className="v3-asst-onb-avatar-name">
                  {activeLiveRig ? `${resolvedName} · 2.5D 动态形象` : resolvedName}
                </span>
              </div>

              <div className="v3-asst-onb-heading is-centered">
                <h2>给助理起个名字</h2>
                <p>跨电脑与手机协同，随时跟进任务进度。</p>
              </div>

              <div className="v3-asst-onb-avatar-strip" role="listbox" aria-label="选择助理头像">
                {AVATAR_PRESETS.map((char, idx) => {
                  const active = !activeLiveRig && char.id === selectedCharacter.id;
                  return (
                    <button
                      key={char.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      aria-label={char.tagline}
                      title={char.tagline}
                      data-testid={`onb-avatar-${char.id}`}
                      className={`v3-asst-onb-avatar-tile${active ? " is-active" : ""}`}
                      style={{ backgroundColor: "#FFFFFF" }}
                      onClick={() => {
                        setAvatarId(char.id);
                        setUseLiveRig(false);
                      }}
                    >
                      <OnboardingAnimatedCompanion
                        characterId={char.id}
                        mood={active ? "greeting" : "idle"}
                        size={46}
                        alt={char.tagline}
                        staggerIndex={idx}
                        testId={`onb-avatar-anim-${char.id}`}
                      />
                      {active ? (
                        <span className="v3-asst-onb-avatar-check" aria-hidden="true">
                          <Check size={10} strokeWidth={3} />
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>

              <div
                className={`v3-asst-onb-diy-card${liveDiyEnabled ? " is-open" : ""}`}
                data-testid="onboarding-live-avatar-diy-card"
              >
                <div className="v3-asst-onb-diy-head">
                  <div className="v3-asst-onb-diy-copy">
                    <span className="v3-asst-onb-diy-title">
                      <Sparkles size={13} aria-hidden="true" />
                      <span>动态形象工坊（实验性）</span>
                    </span>
                    <span className="v3-asst-onb-diy-desc">
                      开启后可自定义纯白底 2.5D 动态形象，关闭保留 6 款官方头像。
                    </span>
                  </div>
                  <PocketSwitch
                    checked={liveDiyEnabled}
                    onCheckedChange={handleToggleLiveDiy}
                    label="开启动态形象工坊（纯白底 2.5D 动态形象，实验性）"
                    data-testid="onboarding-live-avatar-diy-toggle"
                  />
                </div>

                {liveDiyEnabled ? (
                  <div className="v3-asst-onb-diy-body" data-testid="onboarding-live-avatar-presets">
                    <div
                      className="v3-asst-onb-diy-presets"
                      role="radiogroup"
                      aria-label="选择纯白底 2.5D 动态形象预设"
                    >
                      {livePresetRigs.map(({ preset, rig }) => {
                        const selected = Boolean(activeLiveRig && liveRigDraft.presetId === preset.id);
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            data-testid={`onb-live-preset-${preset.id}`}
                            className={`v3-asst-onb-diy-preset-card${selected ? " is-active" : ""}`}
                            onClick={() => handleSelectLivePreset(preset.id)}
                          >
                            <span
                              className="v3-asst-onb-diy-preset-canvas"
                              style={{ backgroundColor: LIVE_AVATAR_BACKGROUND_HEX }}
                            >
                              <LiveAvatarCanvas
                                rig={rig}
                                size={50}
                                mood={selected ? "greeting" : "idle"}
                                interactive
                                shape="rounded"
                                testId={`onb-live-preset-canvas-${preset.id}`}
                              />
                            </span>
                            <span className="v3-asst-onb-diy-preset-meta">
                              <span className="v3-asst-onb-diy-preset-name">{preset.name}</span>
                              <span className="v3-asst-onb-diy-preset-tag">{preset.tagline}</span>
                            </span>
                            {selected ? (
                              <span className="v3-asst-onb-avatar-check" aria-hidden="true">
                                <Check size={10} strokeWidth={3} />
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>

                    <div className="v3-asst-onb-diy-actions">
                      <span className="v3-asst-onb-diy-hint">
                        支持眼神跟随、配色、配饰与自定义图片
                      </span>
                      <PocketButton
                        size="sm"
                        variant="soft"
                        data-testid="onb-open-live-avatar-studio-btn"
                        onClick={handleOpenLiveStudio}
                      >
                        <Sparkles size={13} />
                        <span>动态形象工坊</span>
                      </PocketButton>
                    </div>
                  </div>
                ) : null}
              </div>

              <div className="v3-asst-onb-name-field">
                <label className="v3-asst-onb-field-label" htmlFor="onb-assistant-name-input">
                  助理名称
                </label>
                <PocketInput
                  id="onb-assistant-name-input"
                  data-testid="onb-name-input"
                  value={nameInput}
                  maxLength={MAX_ONBOARDING_ASSISTANT_NAME_LEN}
                  placeholder="例如：小羊、阿柚"
                  onChange={(e) => setNameInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      goToStep(nextOnboardingStep("identity"));
                    }
                  }}
                />
              </div>
            </div>
          ) : null}

          {step === "engine" ? (
            <div className="v3-asst-onb-step is-engine" data-testid="onb-step-engine">
              <div className="v3-asst-onb-heading">
                <h2>选择回复大脑</h2>
                <p>优先使用本机已装智能体（免密钥），也可切换云端 API 模型。</p>
              </div>

              <div className="v3-engine-mode-bar" role="radiogroup" aria-label="回复大脑来源">
                <button
                  type="button"
                  role="radio"
                  aria-checked={execMode === "acp"}
                  data-testid="onb-mode-acp"
                  className={`v3-engine-mode-card${execMode === "acp" ? " is-active" : ""}`}
                  onClick={() => setExecMode("acp")}
                >
                  <div className="v3-engine-mode-head">
                    <span className="v3-engine-mode-title">
                      <Laptop size={14} />
                      <span>本机智能体</span>
                    </span>
                    <span className="v3-engine-mode-pill">免填密钥</span>
                  </div>
                  <span className="v3-engine-mode-desc">
                    复用电脑里已登录的智能体账号，直接查看并操作工作区
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={execMode === "model"}
                  data-testid="onb-mode-model"
                  className={`v3-engine-mode-card${execMode === "model" ? " is-active" : ""}`}
                  onClick={() => setExecMode("model")}
                >
                  <div className="v3-engine-mode-head">
                    <span className="v3-engine-mode-title">
                      <Globe size={14} />
                      <span>API 模型</span>
                    </span>
                    <span className="v3-engine-mode-pill is-neutral">离线可用</span>
                  </div>
                  <span className="v3-engine-mode-desc">
                    通过已添加的服务商接口回复，电脑关机时也能继续对话
                  </span>
                </button>
              </div>

              {execMode === "acp" ? (
                <div className="stack" style={{ gap: 10 }}>
                  {onlineHosts.length > 1 ? (
                    <div className="v3-inset-group">
                      <div className="v3-inset-row">
                        <span className="v3-inset-row-icon"><Laptop size={14} /></span>
                        <div className="v3-inset-row-body">
                          <span className="v3-inset-row-title">运行电脑</span>
                          <span className="v3-inset-row-sub">选择运行本地智能体的在线电脑</span>
                        </div>
                        <div className="v3-inset-row-ctrl">
                          <PocketSelect
                            ariaLabel="运行电脑"
                            size="sm"
                            value={acpDeviceId}
                            onValueChange={(v) => {
                              setAcpDeviceId(v);
                              setScanDone(false);
                            }}
                            options={[
                              { value: "", label: "自动选择在线电脑" },
                              ...onlineHosts.map((h) => ({ value: h.id, label: h.name })),
                            ]}
                          />
                        </div>
                      </div>
                    </div>
                  ) : null}

                  <div className="v3-asst-onb-status-bar">
                    <div className="v3-asst-onb-status-left">
                      <span
                        className={`v3-asst-onb-status-dot${
                          onlineHosts.length > 0 && readyHarnessesCount > 0 ? " is-ready" : ""
                        }`}
                        aria-hidden="true"
                      />
                      <span>
                        {onlineHosts.length === 0
                          ? "当前没有在线的电脑"
                          : scanningHarnesses
                            ? "正在检测这台电脑上的智能体…"
                            : readyHarnessesCount > 0
                              ? `已在这台电脑检测到 ${readyHarnessesCount} 款智能体`
                              : "暂未在这台电脑检测到已安装的智能体"}
                      </span>
                    </div>
                    {onlineHosts.length > 0 ? (
                      <button
                        type="button"
                        className="v3-asst-text-link"
                        data-testid="onb-refresh-harnesses-btn"
                        disabled={scanningHarnesses}
                        onClick={() => void scanHarnesses(true)}
                      >
                        <RefreshCw size={11.5} className={scanningHarnesses ? "pk-spin" : ""} />
                        <span>重新检测</span>
                      </button>
                    ) : null}
                  </div>

                  {onlineHosts.length === 0 ? (
                    <div className="v3-asst-onb-empty-card" data-testid="onb-zero-host-card">
                      <strong>当前没有在线的电脑</strong>
                      <p>可以先改用云端 API 模型立即开始对话，或打开设备页连接一台电脑。</p>
                      <div className="row wrap" style={{ gap: 8 }}>
                        <PocketButton
                          size="sm"
                          variant="soft"
                          data-testid="onb-zero-host-use-api-btn"
                          onClick={() => setExecMode("model")}
                        >
                          <Globe size={13} />
                          <span>先改用 API 模型</span>
                        </PocketButton>
                        <PocketButton
                          size="sm"
                          variant="ghost"
                          data-testid="onb-zero-host-open-devices-btn"
                          onClick={() => {
                            openSettingsFrame("machines");
                          }}
                        >
                          <ExternalLink size={13} />
                          <span>查看设备连接</span>
                        </PocketButton>
                      </div>
                    </div>
                  ) : (
                    <>
                      {scanDone && !scanningHarnesses && readyHarnessesCount === 0 ? (
                        <div className="v3-asst-onb-empty-card" data-testid="onb-zero-harness-card">
                          <strong>未检测到已安装的智能体命令行</strong>
                          <p>
                            安装任意一款常用智能体（如{" "}
                            <code className="mono">claude</code>、
                            <code className="mono">codex</code>、
                            <code className="mono">opencode</code>、
                            <code className="mono">gemini</code>
                            ）并登录后点重新检测，或先改用 API 模型。
                          </p>
                          <div className="row wrap" style={{ gap: 8 }}>
                            <PocketButton
                              size="sm"
                              variant="soft"
                              onClick={() => void scanHarnesses(true)}
                            >
                              <RefreshCw size={13} />
                              <span>重新检测</span>
                            </PocketButton>
                            <PocketButton
                              size="sm"
                              variant="ghost"
                              onClick={() => setExecMode("model")}
                            >
                              <Globe size={13} />
                              <span>改用 API 模型</span>
                            </PocketButton>
                          </div>
                        </div>
                      ) : null}

                      <AssistantUnifiedModelPopover
                        embedded
                        acpOnly
                        cfg={cfg}
                        harnesses={harnesses}
                        scanningHarnesses={scanningHarnesses}
                        onRefreshHarnesses={() => void scanHarnesses(true)}
                        driverMode="model"
                        activeAgentKey={null}
                        selectedAcp={{
                          harness: acpHarness,
                          model: acpModel,
                          effort: acpEffort,
                          deviceId: acpDeviceId || undefined,
                        }}
                        onSelectAcp={(harnessId, modelId, explicitEffort) => {
                          userTouchedHarnessRef.current = true;
                          const cleanModel = modelId ?? "";
                          const harnessChanged = harnessId !== acpHarness;
                          const liveHarness = harnesses.find((h) => h.id === harnessId);
                          const cachedModels = getCachedAcpModelsMap(acpDeviceId || undefined)[harnessId] ?? [];
                          const liveModels = liveHarness?.models?.length ? liveHarness.models : cachedModels;
                          const mergedChoices = mergeAcpHarnessModelChoices(
                            harnessId,
                            liveModels,
                            cleanModel || undefined,
                          );
                          const nextLevels = resolveAcpModelThinkingLevels({
                            harnessId,
                            modelId: cleanModel || undefined,
                            models: mergedChoices,
                            supportsEffort: liveHarness?.supportsEffort,
                          });
                          const nextEffort = clampAcpModelEffort(
                            nextLevels,
                            explicitEffort !== undefined
                              ? explicitEffort
                              : harnessChanged
                                ? undefined
                                : acpEffort,
                            cleanModel || undefined,
                          );
                          setAcpHarness(harnessId);
                          setAcpModel(cleanModel);
                          setAcpEffort(nextEffort ?? "");
                        }}
                        onSelectEffort={(effort) => setAcpEffort(effort ?? "")}
                        onSelectHttpModel={() => setExecMode("model")}
                        testId="onb-acp-unified-picker"
                      />
                    </>
                  )}

                  <div className="v3-inset-group">
                    <div className="v3-inset-row">
                      <span className="v3-inset-row-icon"><ShieldCheck size={14} /></span>
                      <div className="v3-inset-row-body">
                        <span className="v3-inset-row-title">安全只读操作自动放行</span>
                        <span className="v3-inset-row-sub">
                          查看状态、读取文件与汇总进度免打断，敏感修改仍会询问。
                        </span>
                      </div>
                      <PocketSwitch
                        checked={autoApproveSafe}
                        onCheckedChange={setAutoApproveSafe}
                        label="安全只读操作自动放行"
                        data-testid="onb-safe-readonly-switch"
                      />
                    </div>
                  </div>
                </div>
              ) : (
                <div className="stack" style={{ gap: 10 }} data-testid="onb-api-model-pane">
                  {(cfg?.models?.length ?? 0) > 0 && !showQuickAddProvider ? (
                    <>
                      <div className="v3-asst-onb-model-list" role="listbox" aria-label="可用 API 模型">
                        {cfg!.models.map((m) => {
                          const key = `${m.provider}::${m.model}`;
                          const active =
                            selectedApiModel?.provider === m.provider &&
                            selectedApiModel?.model === m.model;
                          const prov = cfg!.providers.find((p) => p.id === m.provider);
                          return (
                            <button
                              key={key}
                              type="button"
                              role="option"
                              aria-selected={active}
                              data-testid={`onb-api-model-${m.provider}-${m.model}`}
                              className={`v3-asst-onb-model-row${active ? " is-active" : ""}`}
                              onClick={() => setSelectedApiModelKey(key)}
                            >
                              <ModelBrandIcon model={m.model} provider={m.provider} size={15} />
                              <span className="v3-asst-onb-model-copy">
                                <strong className="truncate">{m.model}</strong>
                                <span className="truncate">{prov?.label || m.provider}</span>
                              </span>
                              <span className="v3-asst-onb-model-check">
                                {active ? <Check size={14} /> : null}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                      <div className="row wrap" style={{ justifyContent: "space-between", gap: 8 }}>
                        <PocketButton
                          size="sm"
                          variant="soft"
                          data-testid="onb-quick-add-provider-btn"
                          onClick={() => setShowQuickAddProvider(true)}
                        >
                          <Plus size={13} />
                          <span>快速添加服务商</span>
                        </PocketButton>
                        <PocketButton
                          size="sm"
                          variant="ghost"
                          onClick={() => openSettingsFrame("assistant", "models")}
                        >
                          <KeyRound size={13} />
                          <span>管理服务商与密钥</span>
                        </PocketButton>
                      </div>
                    </>
                  ) : (
                    <div className="v3-asst-onb-provider-card" data-testid="onb-quick-provider-form">
                      <div className="between" style={{ gap: 8 }}>
                        <strong className="row" style={{ gap: 6, fontSize: "calc(13.5px * var(--ts, 1))" }}>
                          <Cpu size={14} />
                          <span>快速添加服务商</span>
                        </strong>
                        {(cfg?.models?.length ?? 0) > 0 ? (
                          <button
                            type="button"
                            className="v3-asst-text-link"
                            onClick={() => setShowQuickAddProvider(false)}
                          >
                            返回已有模型
                          </button>
                        ) : null}
                      </div>
                      <div className="v3-asst-onb-form-grid">
                        <div className="stack" style={{ gap: 4 }}>
                          <label className="v3-asst-onb-field-label">服务商预设</label>
                          <PocketSelect
                            ariaLabel="服务商预设"
                            value={presetId}
                            onValueChange={handleApplyPreset}
                            options={PROVIDER_PRESETS.map((p) => ({
                              value: p.id,
                              label: p.label,
                            }))}
                          />
                        </div>
                        <div className="stack" style={{ gap: 4 }}>
                          <label className="v3-asst-onb-field-label">模型名称</label>
                          <PocketInput
                            mono
                            value={provModelName}
                            placeholder="例如：deepseek-chat"
                            onChange={(e) => setProvModelName(e.target.value)}
                          />
                        </div>
                      </div>
                      <div className="stack" style={{ gap: 4 }}>
                        <label className="v3-asst-onb-field-label">接口地址</label>
                        <PocketInput
                          mono
                          value={provBaseUrl}
                          placeholder="https://api.example.com/v1"
                          onChange={(e) => setProvBaseUrl(e.target.value)}
                        />
                      </div>
                      <div className="stack" style={{ gap: 4 }}>
                        <label className="v3-asst-onb-field-label">接口密钥</label>
                        <PocketInput
                          type="password"
                          mono
                          value={provApiKey}
                          placeholder={provProtocol === "ollama" ? "本地服务可留空" : "sk-..."}
                          onChange={(e) => setProvApiKey(e.target.value)}
                        />
                      </div>
                      {provTestResult ? (
                        <div
                          className={`v3-asst-onb-test-note${provTestResult.ok ? " is-ok" : " is-err"}`}
                          role="status"
                        >
                          {provTestResult.text}
                        </div>
                      ) : null}
                      <div className="row wrap" style={{ justifyContent: "flex-end", gap: 8 }}>
                        <PocketButton
                          size="sm"
                          variant="ghost"
                          disabled={provTesting || provSaving}
                          onClick={() => void handleTestQuickProvider()}
                        >
                          <Zap size={13} />
                          <span>{provTesting ? "测试中…" : "一键测试"}</span>
                        </PocketButton>
                        <PocketButton
                          size="sm"
                          variant="soft"
                          disabled={provSaving || provTesting}
                          onClick={() => void handleSaveQuickProvider()}
                        >
                          <Check size={13} />
                          <span>{provSaving ? "保存中…" : "保存并使用"}</span>
                        </PocketButton>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : null}

          {step === "ready" ? (
            <div className="v3-asst-onb-step is-ready" data-testid="onb-step-ready">
              <div className="v3-asst-onb-ready-head">
                <div
                  className={`v3-asst-onb-avatar-stage is-compact${activeLiveRig ? " is-live-white" : ""}`}
                  style={{ backgroundColor: LIVE_AVATAR_BACKGROUND_HEX }}
                >
                  {activeLiveRig ? (
                    <LiveAvatarCanvas
                      rig={activeLiveRig}
                      size={60}
                      mood="greeting"
                      interactive
                      customSourceDataUrl={liveAvatarCustomSourceDataUrl}
                      shape="rounded"
                      testId="onb-ready-live-avatar"
                    />
                  ) : (
                    <OnboardingAnimatedCompanion
                      characterId={selectedCharacter.id}
                      mood="greeting"
                      size={58}
                      alt={resolvedName}
                      testId="onb-ready-animated-avatar"
                    />
                  )}
                </div>
                <div className="v3-asst-onb-heading" style={{ gap: 3 }}>
                  <h2>
                    {step3SyncState === "syncing"
                      ? "正在准备你的助理"
                      : `${resolvedName} 已经准备好了`}
                  </h2>
                  <p>{resolvedName} · 由 {engineDisplayName} 驱动</p>
                </div>
              </div>

              {step3Error ? (
                <div className="inline-alert" role="alert">
                  <AlertCircle size={15} />
                  <span className="grow">{step3Error}</span>
                  <PocketButton size="sm" variant="soft" onClick={() => void runStep3Preparation()}>
                    重试
                  </PocketButton>
                </div>
              ) : null}

              <div className="v3-asst-onb-checklist" data-testid="onb-ready-checklist">
                <div className="v3-asst-onb-check-item">
                  <span className="v3-asst-onb-check-icon">
                    {step3SyncState === "syncing" ? (
                      <Loader2 size={16} className="pk-spin" />
                    ) : step3SyncState === "error" ? (
                      <AlertCircle size={16} />
                    ) : (
                      <CheckCircle2 size={16} />
                    )}
                  </span>
                  <div className="v3-asst-onb-check-body">
                    <strong>保存助理名称、头像与回复引擎</strong>
                    <span>{resolvedName} · {engineDisplayName}</span>
                  </div>
                </div>

                <div className="v3-asst-onb-check-item">
                  <span className="v3-asst-onb-check-icon">
                    <CheckCircle2 size={16} />
                  </span>
                  <div className="v3-asst-onb-check-body">
                    <strong>同步在线电脑与当前工作区状态</strong>
                    <span data-testid="onb-env-summary">{envSummary.summaryText}</span>
                  </div>
                </div>

                <div className="v3-asst-onb-check-item is-block">
                  <div className="row" style={{ gap: 10, alignItems: "center" }}>
                    <span className="v3-asst-onb-check-icon">
                      <Sparkles size={16} />
                    </span>
                    <div className="v3-asst-onb-check-body">
                      <strong>开启后台整理偏好</strong>
                      <span>后续可随时在助理设置里单独调整</span>
                    </div>
                  </div>
                  <div className="v3-asst-onb-upkeep-list">
                    <div className="v3-asst-onb-upkeep-row">
                      <span>对话后自动沉淀记忆与待办</span>
                      <PocketSwitch
                        checked={autoMemoryAndTodo}
                        onCheckedChange={setAutoMemoryAndTodo}
                        label="对话后自动沉淀记忆与待办"
                        data-testid="onb-toggle-memory"
                      />
                    </div>
                    <div className="v3-asst-onb-upkeep-row">
                      <span>异常与完成进展主动提醒</span>
                      <PocketSwitch
                        checked={proactiveAlerts}
                        onCheckedChange={setProactiveAlerts}
                        label="异常与完成进展主动提醒"
                        data-testid="onb-toggle-wake"
                      />
                    </div>
                  </div>
                </div>
              </div>
            </div>
          ) : null}
        </div>

        {/* Sticky bottom action bar */}
        <div className="v3-asst-onb-footer">
          <div className="v3-asst-onb-footer-left">
            {step !== "identity" ? (
              <PocketButton
                variant="ghost"
                disabled={finishing}
                data-testid="onb-back-btn"
                onClick={() => goToStep(prevOnboardingStep(step))}
              >
                <ArrowLeft size={14} />
                <span>上一步</span>
              </PocketButton>
            ) : null}
          </div>
          <div className="v3-asst-onb-footer-right">
            {step === "identity" ? (
              <PocketButton
                variant="primary"
                data-testid="onb-next-btn"
                onClick={() => {
                  setNameInput(resolvedName);
                  goToStep("engine");
                }}
              >
                <span>下一步</span>
                <ArrowRight size={14} />
              </PocketButton>
            ) : step === "engine" ? (
              <PocketButton
                variant="primary"
                data-testid="onb-next-btn"
                onClick={() => goToStep("ready")}
              >
                <span>下一步</span>
                <ArrowRight size={14} />
              </PocketButton>
            ) : (
              <PocketButton
                variant="primary"
                disabled={finishing}
                data-testid="onb-finish-btn"
                onClick={() => void handleFinish()}
              >
                {finishing ? <Loader2 size={14} className="pk-spin" /> : <Check size={14} />}
                <span>{finishing ? "正在保存…" : "开始对话"}</span>
              </PocketButton>
            )}
          </div>
        </div>
      </div>
      {open && liveDiyEnabled && liveDiyStudioOpen ? (
        <LiveAvatarDiyModal
          open={liveDiyStudioOpen}
          onOpenChange={handleLiveStudioOpenChange}
        />
      ) : null}
    </PocketModal>
  );
}
