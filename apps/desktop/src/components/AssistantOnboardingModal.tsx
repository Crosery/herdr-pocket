import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, ChevronRight, Pencil } from "lucide-react";
import { LIVE_AVATAR_BACKGROUND_HEX, acpCatalogIssue, buildAutoFailoverCandidates, isLiveAvatarId, type OnboardingEngineChoice } from "@herdr-pocket/protocol";
import {
  LEGACY_RELAY_ONBOARDING_LOCAL_TOAST, applyAssistantOnboarding, assistantActionError,
  closeAssistantOnboardingModal, isLegacyRelayOnboardingError, markLocalAssistantOnboardingDismissed,
  patchOnboardingLifecycle, updateAssistantSettings,
} from "../lib/assistant";
import { createMianmianRig } from "../lib/liveAvatar/faceShaping";
import { isMockServer } from "../lib/mock";
import { AssistantSetupModels } from "./AssistantSetupModels";
import { promoteApiModel, useSetupModel } from "./useSetupModel";
import { PocketButton, PocketInput, PocketIconButton, PocketModal, PocketSwitch, useToast } from "./PocketUI";
import "../styles/assistant-meet.css";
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
import { LiveAvatarCanvas } from "./LiveAvatarCanvas";
import { LiveAvatarDiyModal } from "./LiveAvatarDiyModal";
import { VendorIcon } from "./MascotAndVendor";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { usePrefersReducedMotion } from "../lib/usePrefersReducedMotion";
import { useEnvironmentMotionPaused } from "./XiaoyangLivingSvg";
const AVATAR_PRESETS = COMPANION_CHARACTERS.slice(0, 6);
/** Per-tile CSS stagger step (ms) so the 6 companion cards breathe naturally without locking in unison. */
const ONBOARDING_TILE_BREATH_STAGGER_MS = 280;
/** Minimum diameter (px) where OnboardingAnimatedCompanion mounts an MP4 video instead of lightweight animated WebP. */
const ONBOARDING_VIDEO_MIN_DIAMETER_PX = 60;

export function OnboardingAnimatedCompanion({
  characterId,
  mood,
  size,
  alt,
  still = false,
  staggerIndex = 0,
  testId,
}: {
  characterId: CompanionCharacterId;
  mood: CompanionMood;
  size: number;
  alt: string;
  still?: boolean;
  staggerIndex?: number;
  testId?: string;
}) {
  const paused = useEnvironmentMotionPaused(usePrefersReducedMotion());
  const motionPaused = paused || still;
  const portraitSrc = useMemo(
    () => assetUrl(resolveCompanionMoodAsset(characterId, mood, { staticOnly: motionPaused })),
    [characterId, mood, motionPaused],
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
      className={`v3-asst-onb-living-media ${motionPaused ? "" : "is-living-anim"} is-anim-${mood}${videoReady && useVideo ? " is-video-ready" : ""}`}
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

export function AssistantOnboardingModal(props: AssistantOnboardingModalProps) {
  const server = settingsStore.use(s => s.server);
  const device = settingsStore.use(s => s.deviceId);
  if (!props.open) return null;
  return <MeetAssistant key={firstRunOverlayScopeKey(server, device)} {...props} />;
}

type Page = "hello" | "models" | "portrait";

function MeetAssistant({ mode, onClose, onEnterAssistant }: AssistantOnboardingModalProps) {
  const toast = useToast();
  const model = useSetupModel();
  const { cfg, selected: activeChoice, deviceId: acpDeviceId, harnesses } = model;
  const [preview, setPreview] = useState<CompanionCharacterId | null>(null);
  const [page, go] = useState<Page>("hello");
  const [detail, setDetail] = useState<{ back(): void } | null>(null);
  const [savingService, setSavingService] = useState(false);
  const [skipping, setSkipping] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [failover, setFailover] = useState<boolean>();
  const autoFailover = failover ?? cfg?.autoFailover ?? (cfg?.acp?.fallbackToModel !== false);
  const demo = settingsStore.use(s => isMockServer(s.server));
  const busy = skipping || finishing;
  const processing = useRef(false);
  const step = page === "models" ? "engine" : "identity";
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const current = () => mounted.current;
  const lifecycleLegacyFallback = liveStore.use((s) => s.lifecycleLegacyFallback);
  const currentAvatarId = assistantAvatarStore.use((s) => s.avatarId);
  const currentCustomName = assistantAvatarStore.use((s) => s.customName);
  const storeLiveDiyEnabled = assistantAvatarStore.use((s) => s.liveAvatarDiyEnabled);
  const storeLiveRig = assistantAvatarStore.use((s) => s.liveAvatarRig);
  const liveAvatarCustomSourceDataUrl = assistantAvatarStore.use(
    (s) => s.liveAvatarCustomSourceDataUrl,
  );

  const [avatarId, setAvatarId] = useState<string>(() => {
    const initial = currentAvatarId || DEFAULT_ASSISTANT_AVATAR_ID;
    return isLiveAvatarId(initial)
      ? assistantAvatarStore.get().lastBuiltInAvatarId || DEFAULT_ASSISTANT_AVATAR_ID
      : initial;
  });
  // Follow a late settings response only until the first keystroke.
  const [draft, setDraft] = useState<string>();
  const nameInput = draft ?? (currentCustomName || cfg?.name || DEFAULT_ONBOARDING_ASSISTANT_NAME);
  const resolvedName = normalizeOnboardingAssistantName(nameInput);
  const initialStudioRig = useRef(storeLiveRig);
  const [liveDiyStudioOpen, openStudio] = useState(false);
  const [liveDiyEnabled, setLiveDiyEnabled] = useState(storeLiveDiyEnabled);
  const [useLiveRig, setUseLiveRig] = useState(isLiveAvatarId(currentAvatarId));
  const liveRigDraft = useMemo(() => storeLiveRig ?? createMianmianRig(), [storeLiveRig]);
  const activeLiveRig = liveDiyEnabled && useLiveRig ? liveRigDraft : null;
  const selectedCharacter = resolveCompanionCharacter(avatarId);
  const ready = model.ready || demo;
  const enter = (next: Page) => {
    setPreview(null);
    if (processing.current) return;
    setSubmitError(null);
    go(next);
  };

  const handleSkipOrClose = async () => {
    if (processing.current) return;
    processing.current = true;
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
      if (!current()) return;
      const isLegacyNow = wasLegacy || liveStore.get().lifecycleLegacyFallback;
      if (settingsStore.get().tutorialStatus === 0) await setTutorialStatus(1).catch(() => {});
      if (isLegacyNow) toast(LEGACY_RELAY_ONBOARDING_LOCAL_TOAST);
      closeAssistantOnboardingModal();
      onClose();
    } catch (e) {
      if (!current()) return;
      if (isLegacyRelayOnboardingError(e)) {
        liveStore.set({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
      }
      toast(LEGACY_RELAY_ONBOARDING_LOCAL_TOAST);
      closeAssistantOnboardingModal();
      onClose();
    } finally {
      processing.current = false;
      setSkipping(false);
    }
  };

  const handleFinish = async () => {
    if (processing.current) return;
    if (!ready || (!activeChoice && !demo)) return enter("models");
    processing.current = true;
    const activeServer = settingsStore.get().server;
    const effectiveAvatarId = activeLiveRig ? activeLiveRig.id : avatarId;
    setFinishing(true);
    setSubmitError(null);

    const finalizeLocalClose = (legacyToast: boolean) => {
      if (!current()) return;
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

      if (demo) {
        finalizeLocalClose(false);
        return;
      }
      if (!activeChoice) return;
      const chosenMode = activeChoice.mode;
      const chosenHarness = activeChoice.harnessId || "";
      if (chosenMode === "model" && activeChoice.apiModel) {
        await promoteApiModel(activeChoice.apiModel);
        if (!current()) return;
      }
      const sameTool = chosenHarness === cfg?.acp?.harness && (cfg.acp.deviceId ?? "") === acpDeviceId;
      const autoBackups = buildAutoFailoverCandidates({
        primaryHarness: chosenHarness,
        explicitFallbacks: sameTool ? cfg?.acp?.fallbacks : undefined,
        harnesses: harnesses.filter(h => !acpCatalogIssue(h)),
        autoFailover,
      });

      const result = await applyAssistantOnboarding({
        name: resolvedName,
        avatarId: effectiveAvatarId,
        liveAvatarDiyEnabled: liveDiyEnabled,
        ...(liveDiyEnabled ? { liveAvatarRig: liveRigDraft } : {}),
        executionMode: chosenMode,
        autoFailover,
        ...(chosenMode === "acp"
          ? {
              acp: {
                ...(sameTool ? cfg?.acp : {}),
                deviceId: acpDeviceId || undefined,
                harness: chosenHarness,
                model: activeChoice.modelId,
                permissionMode: sameTool ? cfg?.acp?.permissionMode ?? "ask" : "ask",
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

      if (!current()) return;
      const isLegacyNow = liveStore.get().lifecycleLegacyFallback;
      if (!isLegacyNow && !result?.settings) {
        await updateAssistantSettings({
          liveAvatarDiyEnabled: liveDiyEnabled,
          ...(liveDiyEnabled ? { liveAvatarRig: liveRigDraft } : {}),
          avatarId: effectiveAvatarId,
          customName: resolvedName,
        }).catch(() => {});
      }

      if (!current()) return;
      if (mode === "auto" && settingsStore.get().tutorialStatus === 0) {
        await setTutorialStatus(2).catch(() => {});
      }

      finalizeLocalClose(isLegacyNow);
    } catch (e) {
      if (!current()) return;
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
      processing.current = false;
      setFinishing(false);
    }
  };

  const title = page === "models" ? "选择模型" : page === "portrait" ? "选择形象" : "认识助理";
  const back = () => {
    if (liveDiyStudioOpen || processing.current || savingService) return;
    if (detail) return detail.back();
    if (page === "models") model.cancelBrowse();
    if (page !== "hello") enter("hello");
    else void handleSkipOrClose();
  };
  const searching = !model.loaded || model.scanning;
  const showModel = !demo && activeChoice && model.ready;
  return (
    <PocketModal open title={title} subtitle="助理设置" hideHeader width={448}
      className="v3-asst-onb-modal meet-modal" overlayClassName="v3-asst-onb-overlay"
      onOpenChange={open => { if (!open) back(); }}>
      <div className="meet" data-testid="assistant-onboarding-modal" data-page={page}>
        {page === "hello" ? (
          <PocketButton variant="ghost" className="meet-close" data-testid="onb-skip-btn"
            disabled={busy} onClick={back}>以后再说</PocketButton>
        ) : detail ? null : (
          <div className="meet-nav">
            <PocketIconButton aria-label="返回" data-testid="onb-back-btn" onClick={back}>
              <ArrowLeft size={18} />
            </PocketIconButton>
            <strong>{title}</strong>
          </div>
        )}
        <div className="meet-body" key={page}>
          {page === "hello" && (
            <div className="meet-hello" data-testid="onb-step-identity">
              <PocketButton variant="ghost" className="meet-portrait" aria-label="更换形象"
                data-testid="onb-portrait" onClick={() => enter("portrait")} disabled={busy}>
                {activeLiveRig ? (
                  <LiveAvatarCanvas rig={activeLiveRig} size={96} mood="greeting"
                    customSourceDataUrl={liveAvatarCustomSourceDataUrl} shape="rounded" testId="onb-live-avatar-hero" />
                ) : (
                  <OnboardingAnimatedCompanion characterId={selectedCharacter.id} mood="greeting"
                    size={96} alt={selectedCharacter.name} testId="onb-animated-avatar-hero" />
                )}
                <span className="meet-edit"><Pencil size={13} /></span>
              </PocketButton>
              <label className="meet-name">
                <span>你好，想叫我什么？</span>
                <PocketInput aria-label="助理名字" data-testid="onb-name-input" value={nameInput}
                  maxLength={MAX_ONBOARDING_ASSISTANT_NAME_LEN} disabled={busy}
                  placeholder={DEFAULT_ONBOARDING_ASSISTANT_NAME}
                  onFocus={event => event.currentTarget.select()} onChange={event => setDraft(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) void handleFinish();
                  }} />
              </label>
              {showModel && (
                <PocketButton variant="ghost" className="meet-engine" data-testid="onb-swap-btn"
                  onClick={() => enter("models")} disabled={busy}>
                  <EngineChoiceIcon choice={activeChoice} size={24} />
                  <span data-testid="onb-rec-name" className="truncate">{activeChoice.name}</span>
                  <span data-testid="onb-rec-meta" className="truncate">{activeChoice.modelLabel}</span>
                  <ChevronRight size={15} />
                </PocketButton>
              )}
              {submitError && <p role="alert">{submitError}</p>}
              <PocketButton className="meet-next" variant="primary" disabled={busy}
                data-testid={demo ? "onb-demo-chat" : ready ? "onb-finish-btn" : "onb-swap-btn"}
                onClick={() => void handleFinish()}>
                {finishing ? "正在保存…" : ready ? "开始对话" : "选择模型"}<ArrowRight size={16} />
              </PocketButton>
              {!ready && <span className="meet-note" role="status">
                {searching ? "正在查找可用模型…" : "选一个模型，我就能回复你。"}
              </span>}
            </div>
          )}
          {page === "models" && (
            <div className="meet-models" data-testid="onb-step-engine">
              <AssistantSetupModels {...model} onDetail={setDetail} onSaving={setSavingService} disabled={busy} onSelect={choice => {
                model.onSelect(choice);
                enter("hello");
              }} />
              {model.error && <p role="alert">{model.error}</p>}
              {!detail && <div className="meet-setting" data-testid="onb-auto-failover-row">
                <span>不可用时切换备用模型</span>
                <PocketSwitch checked={autoFailover} onCheckedChange={setFailover}
                  label="不可用时切换备用模型" data-testid="onb-auto-failover-switch" />
              </div>}
            </div>
          )}
          {page === "portrait" && (
            <>
              <div className="meet-grid">
                {AVATAR_PRESETS.map((char, idx) => {
                  const active = !activeLiveRig && selectedCharacter.id === char.id;
                  const lively = preview ? preview === char.id : active;
                  return <PocketButton key={char.id} aria-pressed={active} variant="ghost"
                    onPointerEnter={() => setPreview(char.id)} onPointerLeave={() => setPreview(null)}
                    onFocus={() => setPreview(char.id)} onBlur={() => setPreview(null)}
                    data-testid={`onb-avatar-${char.id}`} onClick={() => {
                      setAvatarId(char.id);
                      setUseLiveRig(false);
                      enter("hello");
                    }}>
                    <OnboardingAnimatedCompanion characterId={char.id} mood={lively ? "greeting" : "idle"}
                      still={!lively} size={88} alt={char.tagline} staggerIndex={idx} testId={`onb-avatar-anim-${char.id}`} />
                    <span>{char.name}</span>
                    {active && <Check aria-hidden="true" size={14} />}
                  </PocketButton>;
                })}
              </div>
              <div className="meet-setting">
                <span>自定义动态形象</span>
                <PocketSwitch checked={liveDiyEnabled} onCheckedChange={enabled => {
                  setLiveDiyEnabled(enabled);
                  setUseLiveRig(enabled);
                }} label="自定义动态形象" data-testid="onboarding-live-avatar-diy-toggle" />
              </div>
              {liveDiyEnabled && (
                <PocketButton className="meet-next" variant="soft" data-testid="onb-open-live-avatar-studio-btn"
                  onClick={() => { initialStudioRig.current = storeLiveRig; openStudio(true); }}>打开形象工坊<ChevronRight size={16} /></PocketButton>
              )}
            </>
          )}
        </div>
      </div>
      {liveDiyStudioOpen && <LiveAvatarDiyModal open onOpenChange={open => {
        if (!open && assistantAvatarStore.get().liveAvatarRig !== initialStudioRig.current) setUseLiveRig(true);
        openStudio(open);
      }} />}
    </PocketModal>
  );
}
