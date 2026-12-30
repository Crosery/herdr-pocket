import { CompanionTourOffer } from "./CompanionTourOffer";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  Globe,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Zap,
} from "lucide-react";
import {
  LIVE_AVATAR_BACKGROUND_HEX,
  MINIMAL_ONBOARDING_STEPS,
  PROVIDER_PRESETS,
  buildAutoFailoverCandidates,
  buildOnboardingEnginePlan,
  createDefaultLiveAvatarRig,
  isLiveAvatarId,
  type AcpHarnessInfoView,
  type AssistantOnboardingStepId,
  type Device,
  type LiveAvatarBuiltinPresetId,
  type LiveAvatarRigConfigV1,
  type ModelProtocol,
  type ModelRef,
  type OnboardingEngineChoice,
  type ProviderPatch,
} from "@herdr-pocket/protocol";
import {
  LEGACY_RELAY_ONBOARDING_LOCAL_TOAST,
  applyAssistantOnboarding,
  assistantActionError,
  assistantConfigStore,
  closeAssistantOnboardingModal,
  fetchAcpHarnesses,
  isLegacyRelayOnboardingError,
  loadAssistantConfig,
  markLocalAssistantOnboardingDismissed,
  patchOnboardingLifecycle,
  saveAssistantConfig,
  saveAssistantConfigWithRevRetry,
  updateAssistantSettings,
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
  normalizeOnboardingAssistantName,
} from "../lib/assistantOnboardingFlow";
import { assetUrl } from "../lib/bridge";
import { firstRunOverlayScopeKey, markFirstRunAutoOverlayHandled } from "../lib/firstRunOverlayCoordinator";
import { liveStore, settingsStore } from "../lib/store";
import { setTutorialStatus } from "../lib/relay";
import { setWorkbenchMode } from "../shell/shellStore";
import { testDraft } from "../views/settings/modelTests";
import { LiveAvatarCanvas } from "./LiveAvatarCanvas";
import { LiveAvatarDiyModal } from "./LiveAvatarDiyModal";
import { VendorIcon } from "./MascotAndVendor";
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
/** Centered Rev 2 minimal modal card width (px). */
const MINIMAL_ONBOARDING_MODAL_WIDTH_PX = 448;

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

  const useVideo =
    size >= ONBOARDING_VIDEO_MIN_DIAMETER_PX && Boolean(videoSrc) && !motionPaused && !videoFailed;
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

function EngineChoiceIcon({ choice, size }: { choice: OnboardingEngineChoice; size: number }) {
  return (
    <span
      className="v3-onb-vendor-ic"
      style={{ width: size, height: size, borderRadius: size >= 30 ? 9 : 6 }}
      aria-hidden="true"
    >
      {choice.mode === "acp" && choice.harnessId ? (
        <VendorIcon harness={choice.harnessId} isShell={false} size={Math.round(size * 0.68)} />
      ) : (
        <ModelBrandIcon
          model={choice.modelId}
          provider={choice.providerId}
          size={Math.round(size * 0.62)}
        />
      )}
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
  const devicesMap = liveStore.use((s) => s.devices);
  const agentsMap = liveStore.use((s) => s.agents);
  const lifecycleLegacyFallback = liveStore.use((s) => s.lifecycleLegacyFallback);
  const currentAvatarId = assistantAvatarStore.use((s) => s.avatarId);
  const currentCustomName = assistantAvatarStore.use((s) => s.customName);
  const storeLiveDiyEnabled = assistantAvatarStore.use((s) => s.liveAvatarDiyEnabled);
  const storeLiveRig = assistantAvatarStore.use((s) => s.liveAvatarRig);
  const liveAvatarCustomSourceDataUrl = assistantAvatarStore.use(
    (s) => s.liveAvatarCustomSourceDataUrl,
  );

  const onlineHosts = useMemo(
    () => Object.values(devicesMap).filter((d): d is Device => d.kind === "host" && d.online),
    [devicesMap],
  );

  // Two-step minimal flow: Step 1 ("engine" · 引擎与 Auto) -> Step 2 ("identity" · 形象与名称)
  const [step, setStep] = useState<AssistantOnboardingStepId>("engine");
  const [maxVisitedIdx, setMaxVisitedIdx] = useState(0);
  const [skipping, setSkipping] = useState(false);

  // Step 1: silent recommended engine + inline swap drawer + Auto failover toggle
  const [acpDeviceId, setAcpDeviceId] = useState<string>(cfg?.acp?.deviceId ?? "");
  const [harnesses, setHarnesses] = useState<AcpHarnessInfoView[]>([]);
  const [scanningHarnesses, setScanningHarnesses] = useState(false);
  const [scanDone, setScanDone] = useState(false);
  const [selectedChoiceKey, setSelectedChoiceKey] = useState<string>("");
  const [altsOpen, setAltsOpen] = useState(false);
  const [autoFailover, setAutoFailover] = useState<boolean>(
    typeof cfg?.autoFailover === "boolean"
      ? cfg.autoFailover
      : cfg?.acp?.fallbackToModel !== false,
  );
  const userPickedChoiceRef = useRef(false);

  // Optional inline cloud provider quick-add (only shown when user clicks "+ 添加云端模型" or zero engines ready)
  const [showQuickAddCloud, setShowQuickAddCloud] = useState(false);
  const [presetId, setPresetId] = useState<string>(PROVIDER_PRESETS[0]?.id ?? "deepseek");
  const [provBaseUrl, setProvBaseUrl] = useState<string>(PROVIDER_PRESETS[0]?.baseUrl ?? "");
  const [provProtocol, setProvProtocol] = useState<ModelProtocol>(
    PROVIDER_PRESETS[0]?.protocol ?? "openai",
  );
  const [provApiKey, setProvApiKey] = useState<string>("");
  const [provModelName, setProvModelName] = useState<string>(
    PROVIDER_PRESETS[0]?.recommendedModel ?? "",
  );
  const [provTesting, setProvTesting] = useState(false);
  const [provSaving, setProvSaving] = useState(false);
  const [provTestResult, setProvTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  // Step 2: pure-white animated avatar + optional DIY workshop + nickname
  const [avatarId, setAvatarId] = useState<string>(() => {
    const initial = currentAvatarId || DEFAULT_ASSISTANT_AVATAR_ID;
    return isLiveAvatarId(initial)
      ? assistantAvatarStore.get().lastBuiltInAvatarId || DEFAULT_ASSISTANT_AVATAR_ID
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

  const [submitError, setSubmitError] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);
  const prevOpenRef = useRef(false);
  const [offerPhone, setOfferPhone] = useState(false);

  // Reset draft cleanly whenever modal opens.
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened) return;
    setOfferPhone(false);

    if (!cfgLoaded) void loadAssistantConfig();
    setStep("engine");
    setMaxVisitedIdx(0);
    setSkipping(false);
    setFinishing(false);
    setSubmitError(null);
    setAltsOpen(false);
    setShowQuickAddCloud(false);
    setProvTestResult(null);
    userPickedChoiceRef.current = false;
    setSelectedChoiceKey("");
    setScanDone(false);

    const latestCfg = assistantConfigStore.get().config;
    setAcpDeviceId(latestCfg?.acp?.deviceId ?? "");
    const initialAuto =
      typeof latestCfg?.autoFailover === "boolean"
        ? latestCfg.autoFailover
        : latestCfg?.acp?.fallbackToModel !== false;
    setAutoFailover(initialAuto);

    const avatarSnap = assistantAvatarStore.get();
    const initialBuiltIn = isLiveAvatarId(avatarSnap.avatarId)
      ? avatarSnap.lastBuiltInAvatarId || DEFAULT_ASSISTANT_AVATAR_ID
      : avatarSnap.avatarId || DEFAULT_ASSISTANT_AVATAR_ID;
    setAvatarId(initialBuiltIn);
    setLiveDiyEnabled(avatarSnap.liveAvatarDiyEnabled);
    setLiveRigDraft(
      avatarSnap.liveAvatarRig ?? createDefaultLiveAvatarRig(DEFAULT_ONBOARDING_LIVE_PRESET_ID),
    );
    setUseLiveRig(
      avatarSnap.liveAvatarDiyEnabled &&
        isLiveAvatarId(avatarSnap.avatarId) &&
        avatarSnap.liveAvatarRig !== null,
    );
    setLiveDiyStudioOpen(false);
    setNameInput(
      avatarSnap.customName ||
        latestCfg?.name ||
        DEFAULT_ONBOARDING_ASSISTANT_NAME,
    );
  }, [cfgLoaded, open]);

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
        if (refresh) {
          const count = res.harnesses.filter((h) => h.available && !h.authRequired).length;
          toast(count > 0 ? `已找到 ${count} 款可用智能体` : "暂未检测到就绪的本地智能体");
        }
      } finally {
        setScanningHarnesses(false);
      }
    },
    [acpDeviceId, onlineHosts.length, toast],
  );

  // Silently probe local engines immediately on open (or when switching target host).
  useEffect(() => {
    if (!open) return;
    void scanHarnesses(false);
  }, [open, scanHarnesses]);

  const enginePlan = useMemo(
    () =>
      buildOnboardingEnginePlan({
        harnesses,
        agents: agentsMap,
        apiModels: cfg?.models,
        providers: cfg?.providers,
        onlineHostCount: onlineHosts.length,
        savedMode: cfg?.executionMode,
        savedAcp: cfg?.acp,
      }),
    [agentsMap, cfg?.acp, cfg?.executionMode, cfg?.models, cfg?.providers, harnesses, onlineHosts.length],
  );

  // Sync default recommended selection automatically until the user explicitly picks another engine.
  useEffect(() => {
    if (!open) return;
    if (userPickedChoiceRef.current && selectedChoiceKey) {
      const stillExists = enginePlan.choices.some((c) => c.key === selectedChoiceKey);
      if (stillExists) return;
    }
    if (enginePlan.recommended && enginePlan.recommended.key !== selectedChoiceKey) {
      setSelectedChoiceKey(enginePlan.recommended.key);
    }
  }, [enginePlan.choices, enginePlan.recommended, open, selectedChoiceKey]);

  const activeChoice = useMemo<OnboardingEngineChoice | null>(() => {
    if (selectedChoiceKey) {
      const hit = enginePlan.choices.find((c) => c.key === selectedChoiceKey);
      if (hit) return hit;
    }
    return enginePlan.recommended ?? enginePlan.choices[0] ?? null;
  }, [enginePlan.choices, enginePlan.recommended, selectedChoiceKey]);

  const resolvedName = useMemo(
    () => normalizeOnboardingAssistantName(nameInput),
    [nameInput],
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

  const handleSelectLivePreset = useCallback((preset: LiveAvatarBuiltinPresetId) => {
    setLiveDiyEnabled(true);
    setUseLiveRig(true);
    setLiveRigDraft((prev) =>
      prev.presetId === preset ? prev : createDefaultLiveAvatarRig(preset),
    );
  }, []);

  const handleOpenLiveStudio = useCallback(() => {
    setLiveDiyEnabled(true);
    setUseLiveRig(true);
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

  const goToStep = useCallback(
    (target: AssistantOnboardingStepId) => {
      setStep(target);
      setSubmitError(null);
      const idx = MINIMAL_ONBOARDING_STEPS.indexOf(target);
      if (idx >= 0) setMaxVisitedIdx((prev) => Math.max(prev, idx));
      if (mode === "auto" && !lifecycleLegacyFallback) {
        void patchOnboardingLifecycle({
          status: "in_progress",
          lastStep: target,
          ...(activeChoice ? { chosenMode: activeChoice.mode } : {}),
        }).catch(() => {});
      }
    },
    [activeChoice, lifecycleLegacyFallback, mode],
  );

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
        ...latest.models.filter(
          (m) => !(m.provider === nextRef.provider && m.model === nextRef.model),
        ),
      ];
      await saveAssistantConfig({
        rev: latest.rev,
        providers: [draft.patch],
        models: mergedModels,
        executionMode: "model",
        autoFailover,
      });
      userPickedChoiceRef.current = true;
      setSelectedChoiceKey(`cloud:${nextRef.provider}::${nextRef.model}`);
      setProvApiKey("");
      setShowQuickAddCloud(false);
      setAltsOpen(false);
      toast("云端模型已保存");
    } catch (e) {
      setProvTestResult({ ok: false, text: assistantActionError(e, "保存失败，请检查填写内容") });
    } finally {
      setProvSaving(false);
    }
  };

  const handleSkipOrClose = async () => {
    if (mode === "manual") {
      closeAssistantOnboardingModal();
      onClose();
      return;
    }
    const activeServer = settingsStore.get().server;
    setSkipping(true);
    markFirstRunAutoOverlayHandled(firstRunOverlayScopeKey(activeServer, settingsStore.get().deviceId), "assistant_onboarding", "dismissed");
    markLocalAssistantOnboardingDismissed(activeServer, "skipped");
    try {
      const wasLegacy = lifecycleLegacyFallback || liveStore.get().lifecycleLegacyFallback;
      if (!wasLegacy) await patchOnboardingLifecycle({ status: "skipped", lastStep: step });
      const isLegacyNow = wasLegacy || liveStore.get().lifecycleLegacyFallback;
      if (settingsStore.get().tutorialStatus === 0) await setTutorialStatus(1).catch(() => {});
      toast(isLegacyNow ? LEGACY_RELAY_ONBOARDING_LOCAL_TOAST : "已跳过，随时可在助理菜单「使用引导」重新打开");
      closeAssistantOnboardingModal();
      onClose();
    } catch (e) {
      if (isLegacyRelayOnboardingError(e)) {
        liveStore.set({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
      }
      toast(LEGACY_RELAY_ONBOARDING_LOCAL_TOAST);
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
    setSubmitError(null);

    const finalizeLocalClose = (legacyToast: boolean) => {
      markFirstRunAutoOverlayHandled(firstRunOverlayScopeKey(activeServer, settingsStore.get().deviceId), "assistant_onboarding", "completed");
      markLocalAssistantOnboardingDismissed(activeServer, "completed");
      setLiveAvatarDiyEnabled(liveDiyEnabled, { fromRemote: true });
      if (liveDiyEnabled) {
        setLiveAvatarRig(liveRigDraft, { activate: Boolean(activeLiveRig), fromRemote: true });
      }
      setAssistantAvatarId(effectiveAvatarId, { fromRemote: true });
      setAssistantCustomName(resolvedName, { fromRemote: true });
      if (onEnterAssistant) onEnterAssistant();
      else setWorkbenchMode("assistant");
      if (legacyToast) toast(LEGACY_RELAY_ONBOARDING_LOCAL_TOAST);
      setOfferPhone(true);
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

      const chosenMode = activeChoice?.mode ?? (cfg?.models?.length ? "model" : "acp");
      const chosenHarness = activeChoice?.harnessId || cfg?.acp?.harness || "claude";
      const chosenApiModel = activeChoice?.apiModel ?? cfg?.models?.[0] ?? null;

      if (chosenMode === "model" && chosenApiModel && cfg?.models?.length) {
        const curFirst = cfg.models[0];
        if (
          !curFirst ||
          curFirst.provider !== chosenApiModel.provider ||
          curFirst.model !== chosenApiModel.model
        ) {
          await saveAssistantConfigWithRevRetry((latest) => {
            const latestMatch = latest.models.find(
              (m) => m.provider === chosenApiModel.provider && m.model === chosenApiModel.model,
            );
            const head = latestMatch ?? chosenApiModel;
            return {
              rev: latest.rev,
              models: [
                head,
                ...latest.models.filter(
                  (m) => !(m.provider === head.provider && m.model === head.model),
                ),
              ],
              autoFailover,
            };
          });
        }
      }

      const autoBackups = buildAutoFailoverCandidates({
        primaryHarness: chosenHarness,
        harnesses,
        autoFailover,
      });

      await applyAssistantOnboarding({
        name: resolvedName,
        avatarId: effectiveAvatarId,
        liveAvatarDiyEnabled: liveDiyEnabled,
        ...(liveDiyEnabled ? { liveAvatarRig: liveRigDraft } : {}),
        executionMode: chosenMode,
        autoFailover,
        ...(chosenMode === "acp"
          ? {
              acp: {
                ...cfg?.acp,
                deviceId: acpDeviceId || undefined,
                harness: chosenHarness,
                model: activeChoice?.modelId || "",
                permissionMode: cfg?.acp?.permissionMode === "ask" ? "ask" : "auto",
                fallbackToModel: autoFailover,
                fallbacks: autoBackups,
              },
            }
          : {}),
        subAssistant: {
          enabled: cfg?.subAssistant?.enabled !== false,
          autoMemory: cfg?.subAssistant?.autoMemory !== false,
          autoCalendar: cfg?.subAssistant?.autoCalendar !== false,
          autoWake: cfg?.subAssistant?.autoWake !== false,
        },
        presets: ["daily_memory_digest"],
        triggerGreeting: true,
      });

      const isLegacyNow = liveStore.get().lifecycleLegacyFallback;
      if (!isLegacyNow) {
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
      const msg = assistantActionError(e, "暂时没能完成保存，请重试");
      setSubmitError(msg);
      toast(msg, true);
    } finally {
      setFinishing(false);
    }
  };

  if (!open && offerPhone) return <CompanionTourOffer dismiss={() => setOfferPhone(false)} />;
  const currentIdx = Math.max(0, MINIMAL_ONBOARDING_STEPS.indexOf(step));
  const step1Title =
    activeChoice?.ready
      ? "助理已就绪"
      : scanningHarnesses && !scanDone
        ? "正在准备助理"
        : "选择助理引擎";
  const step1Subtitle =
    activeChoice?.ready
      ? activeChoice.mode === "acp"
        ? "已为你选好常用的智能体，直接点下一步即可开始。"
        : "已为你选好可用的云端模型，直接点下一步即可开始。"
      : scanningHarnesses && !scanDone
        ? "正在检测本机可用智能体…"
        : "暂未检测到就绪引擎，可添加云端模型或稍后再说。";

  return (
    <PocketModal
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          void handleSkipOrClose();
        }
      }}
      title="助理初始化引导"
      subtitle="极简快速启用你的私人助理"
      width={MINIMAL_ONBOARDING_MODAL_WIDTH_PX}
      hideHeader
      onOpenAutoFocus={(e) => e.preventDefault()}
      className="v3-asst-onb-modal"
      overlayClassName="v3-asst-onb-overlay"
    >
      <div
        className="v3-asst-onb-shell"
        data-testid="assistant-onboarding-modal"
        data-step={step}
      >
        {/* Minimal top bar: 2 progress bars + quiet skip/close link */}
        <div className="v3-asst-onb-topbar">
          <div className="v3-asst-onb-progress" role="tablist" aria-label="引导步骤">
            {MINIMAL_ONBOARDING_STEPS.map((stepId, idx) => {
              const isCurrent = stepId === step;
              const isOn = idx <= currentIdx;
              const isVisited = idx <= maxVisitedIdx;
              const label = stepId === "engine" ? "步骤 1：推荐引擎与自动容灾" : "步骤 2：选择形象";
              return (
                <button
                  key={stepId}
                  type="button"
                  role="tab"
                  aria-selected={isCurrent}
                  aria-label={label}
                  disabled={!isVisited}
                  data-testid={`onb-progress-${stepId}`}
                  className={`v3-asst-onb-pill${isOn ? " is-current" : ""}`}
                  onClick={() => {
                    if (isVisited) goToStep(stepId);
                  }}
                />
              );
            })}
          </div>
          <button
            type="button"
            className="v3-asst-onb-skip-link"
            data-testid="onb-skip-btn"
            disabled={skipping}
            onClick={() => void handleSkipOrClose()}
          >
            {mode === "manual" ? "关闭" : skipping ? "处理中…" : "稍后再说"}
          </button>
        </div>

        {/* Central minimal body */}
        <div className="v3-asst-onb-body">
          {step === "engine" ? (
            <div className="v3-asst-onb-step is-minimal-engine" data-testid="onb-step-engine">
              <div className="v3-asst-onb-heading">
                <h2>{step1Title}</h2>
                <p>{step1Subtitle}</p>
              </div>

              {/* Single clean unified engine card + inline expandable list (zero stacked cards) */}
              <div className="v3-onb-engine-frame" data-testid="onb-recommended-card">
                {activeChoice ? (
                  <div className="v3-onb-rec-row">
                    <EngineChoiceIcon choice={activeChoice} size={34} />
                    <div className="v3-onb-rec-copy">
                      <div className="v3-onb-rec-title-line">
                        <strong className="truncate" data-testid="onb-rec-name">
                          {activeChoice.name}
                        </strong>
                        {activeChoice.recommended ? (
                          <span className="v3-onb-pill is-mint" data-testid="onb-rec-badge">
                            推荐
                          </span>
                        ) : null}
                      </div>
                      <div className="v3-onb-rec-meta mono truncate" data-testid="onb-rec-meta">
                        {activeChoice.modelLabel} · {activeChoice.statusText}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={`v3-onb-swap-btn${altsOpen ? " is-open" : ""}`}
                      data-testid="onb-swap-btn"
                      aria-expanded={altsOpen}
                      aria-controls="onb-engine-drawer"
                      onClick={() => setAltsOpen((prev) => !prev)}
                    >
                      <span>更换</span>
                      <ChevronDown
                        size={13}
                        className={`v3-onb-swap-caret${altsOpen ? " is-open" : ""}`}
                        aria-hidden="true"
                      />
                    </button>
                  </div>
                ) : (
                  <div className="v3-onb-empty-row" data-testid="onb-zero-engine-card">
                    <div className="v3-onb-rec-copy">
                      <strong>
                        {scanningHarnesses ? "正在检测本机可用智能体…" : "暂未检测到就绪引擎"}
                      </strong>
                      <span className="v3-onb-rec-meta">
                        {onlineHosts.length > 0
                          ? "可在电脑登录常用智能体后点重新检测，或直接添加云端模型。"
                          : "当前没有在线电脑，可直接添加云端模型立即对话。"}
                      </span>
                    </div>
                    <div className="v3-onb-empty-actions">
                      {onlineHosts.length > 0 ? (
                        <PocketButton
                          size="sm"
                          variant="soft"
                          disabled={scanningHarnesses}
                          data-testid="onb-refresh-engines-btn"
                          onClick={() => void scanHarnesses(true)}
                        >
                          <RefreshCw size={12.5} className={scanningHarnesses ? "pk-spin" : ""} />
                          <span>重新检测</span>
                        </PocketButton>
                      ) : null}
                      <PocketButton
                        size="sm"
                        variant="soft"
                        data-testid="onb-add-cloud-btn"
                        onClick={() => {
                          setAltsOpen(true);
                          setShowQuickAddCloud(true);
                        }}
                      >
                        <Plus size={12.5} />
                        <span>添加云端模型</span>
                      </PocketButton>
                    </div>
                  </div>
                )}

                {/* Smooth inline engine drawer inside the exact same card border */}
                <div
                  id="onb-engine-drawer"
                  className={`v3-onb-alt-drawer${altsOpen ? " is-open" : ""}`}
                  data-testid="onb-engine-drawer"
                  aria-hidden={!altsOpen}
                >
                  <div className="v3-onb-alt-drawer-inner">
                    {onlineHosts.length > 1 ? (
                      <div className="v3-onb-host-row">
                        <span className="v3-onb-host-label">运行电脑</span>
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
                    ) : null}

                    {!showQuickAddCloud ? (
                      <>
                        <div className="v3-onb-alt-list" role="listbox" aria-label="全部可选引擎">
                          {enginePlan.choices.map((choice) => {
                            const selected = activeChoice?.key === choice.key;
                            return (
                              <button
                                key={choice.key}
                                type="button"
                                role="option"
                                aria-selected={selected}
                                data-testid={`onb-engine-opt-${choice.key}`}
                                className={`v3-onb-alt-row${selected ? " is-active" : ""}`}
                                onClick={() => {
                                  userPickedChoiceRef.current = true;
                                  setSelectedChoiceKey(choice.key);
                                  setAltsOpen(false);
                                }}
                              >
                                <EngineChoiceIcon choice={choice} size={24} />
                                <div className="v3-onb-alt-copy">
                                  <div className="v3-onb-alt-name-line">
                                    <span className="v3-onb-alt-name truncate">{choice.name}</span>
                                    {choice.recommended ? (
                                      <span className="v3-onb-pill is-mint is-xs">推荐</span>
                                    ) : null}
                                    {!choice.ready ? (
                                      <span className="v3-onb-pill is-warn is-xs">{choice.statusText}</span>
                                    ) : null}
                                  </div>
                                  <span className="v3-onb-alt-model mono truncate">
                                    {choice.modelLabel}
                                  </span>
                                </div>
                                <span className="v3-onb-alt-check" aria-hidden="true">
                                  {selected ? <Check size={14} strokeWidth={2.5} /> : null}
                                </span>
                              </button>
                            );
                          })}
                        </div>

                        <div className="v3-onb-drawer-foot">
                          {onlineHosts.length > 0 ? (
                            <button
                              type="button"
                              className="v3-onb-text-action"
                              disabled={scanningHarnesses}
                              data-testid="onb-refresh-engines-btn"
                              onClick={() => void scanHarnesses(true)}
                            >
                              <RefreshCw size={12} className={scanningHarnesses ? "pk-spin" : ""} />
                              <span>{scanningHarnesses ? "检测中…" : "重新检测"}</span>
                            </button>
                          ) : (
                            <span />
                          )}
                          <button
                            type="button"
                            className="v3-onb-text-action"
                            data-testid="onb-add-cloud-btn"
                            onClick={() => setShowQuickAddCloud(true)}
                          >
                            <Globe size={12} />
                            <span>添加云端模型</span>
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className="v3-onb-cloud-form" data-testid="onb-quick-provider-form">
                        <div className="v3-onb-cloud-head">
                          <strong>添加云端模型</strong>
                          <button
                            type="button"
                            className="v3-onb-text-action"
                            onClick={() => setShowQuickAddCloud(false)}
                          >
                            返回引擎列表
                          </button>
                        </div>
                        <div className="v3-asst-onb-form-grid">
                          <div className="stack" style={{ gap: 4 }}>
                            <label className="v3-asst-onb-field-label">服务商预设</label>
                            <PocketSelect
                              ariaLabel="服务商预设"
                              size="sm"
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
                            <Zap size={12.5} />
                            <span>{provTesting ? "测试中…" : "测试连接"}</span>
                          </PocketButton>
                          <PocketButton
                            size="sm"
                            variant="soft"
                            disabled={provSaving || provTesting}
                            onClick={() => void handleSaveQuickProvider()}
                          >
                            <Check size={12.5} />
                            <span>{provSaving ? "保存中…" : "保存并使用"}</span>
                          </PocketButton>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Default-ON, toggleable Auto failover row */}
              <div className="v3-onb-auto-row" data-testid="onb-auto-failover-row">
                <div className="v3-onb-auto-copy">
                  <div className="v3-onb-auto-title-line">
                    <strong>自动容灾切换</strong>
                    <span className="v3-onb-pill is-accent" data-testid="onb-auto-badge">
                      Auto
                    </span>
                  </div>
                  <div className="v3-onb-auto-desc" data-testid="onb-auto-failover-desc">
                    {autoFailover
                      ? "主引擎额度不足或离线时自动切换可用备用"
                      : "已关闭，仅使用当前所选引擎"}
                  </div>
                </div>
                <PocketSwitch
                  checked={autoFailover}
                  onCheckedChange={setAutoFailover}
                  label="自动容灾切换"
                  data-testid="onb-auto-failover-switch"
                />
              </div>
            </div>
          ) : (
            <div className="v3-asst-onb-step is-minimal-identity" data-testid="onb-step-identity">
              <div className="v3-asst-onb-heading">
                <h2>选个形象</h2>
                <p>全部为纯白底动态头像，选中后全端同步。</p>
              </div>

              <div className="v3-onb-identity-preview">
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
                      testId="onb-live-avatar-hero"
                    />
                  ) : (
                    <OnboardingAnimatedCompanion
                      characterId={selectedCharacter.id}
                      mood="greeting"
                      size={60}
                      alt={resolvedName}
                      testId="onb-animated-avatar-hero"
                    />
                  )}
                </div>
                <div className="v3-onb-name-inline">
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
                      if (e.key === "Enter" && !e.nativeEvent.isComposing && !finishing) {
                        e.preventDefault();
                        void handleFinish();
                      }
                    }}
                  />
                </div>
              </div>

              <div className="v3-onb-av-grid" role="listbox" aria-label="选择助理头像">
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
                      className={`v3-onb-av-tile${active ? " is-active" : ""}`}
                      style={{ backgroundColor: LIVE_AVATAR_BACKGROUND_HEX }}
                      onClick={() => {
                        setAvatarId(char.id);
                        setUseLiveRig(false);
                      }}
                    >
                      <OnboardingAnimatedCompanion
                        characterId={char.id}
                        mood={active ? "greeting" : "idle"}
                        size={42}
                        alt={char.tagline}
                        staggerIndex={idx}
                        testId={`onb-avatar-anim-${char.id}`}
                      />
                      <span className="v3-onb-av-label truncate">{char.name}</span>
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
                      <span>自定义动态形象工坊</span>
                    </span>
                    <span className="v3-asst-onb-diy-desc">
                      默认关闭，开启后可自由搭配纯白底 2.5D 动态形象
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
                        const selected = Boolean(
                          activeLiveRig && liveRigDraft.presetId === preset.id,
                        );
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
                                size={48}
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
                      <span className="v3-asst-onb-diy-hint">支持配色、配饰与眼神跟随</span>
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

              {submitError ? (
                <div className="inline-alert" role="alert">
                  <AlertCircle size={15} />
                  <span className="grow">{submitError}</span>
                </div>
              ) : null}
            </div>
          )}
        </div>

        {/* Clean sticky footer */}
        <div className="v3-asst-onb-footer">
          <div className="v3-asst-onb-footer-left">
            {step === "engine" ? (
              <span className="v3-onb-foot-hint">随时可在输入框底部修改</span>
            ) : (
              <PocketButton
                variant="ghost"
                disabled={finishing}
                data-testid="onb-back-btn"
                onClick={() => goToStep("engine")}
              >
                <ArrowLeft size={14} />
                <span>上一步</span>
              </PocketButton>
            )}
          </div>
          <div className="v3-asst-onb-footer-right">
            {step === "engine" ? (
              <PocketButton
                variant="primary"
                data-testid="onb-next-btn"
                onClick={() => goToStep("identity")}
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
        <LiveAvatarDiyModal open={liveDiyStudioOpen} onOpenChange={handleLiveStudioOpenChange} />
      ) : null}
    </PocketModal>
  );
}
