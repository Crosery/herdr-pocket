import { lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, Pencil, Plus, Sparkles, X } from "lucide-react";
import { assetUrl } from "../lib/bridge";
import {
  COMPANION_CHARACTERS,
  COMPANION_MOOD_META,
  DEFAULT_ASSISTANT_CUSTOM_NAME,
  MAX_ASSISTANT_CUSTOM_NAME_LEN,
  addCustomAvatarImage,
  assistantAvatarStore,
  isLiveAvatarActive,
  moodToCompanionExpression,
  removeCustomAvatarImage,
  resolveAssistantDisplayName,
  resolveAssistantMotionAsset,
  resolveCompanionAvatarPlate,
  resolveCompanionCharacter,
  resolveCompanionMoodAsset,
  resolveCompanionMoodMotionVideo,
  resolveCustomAvatarDataUrl,
  resolveEffectiveAvatarId,
  setAssistantAvatarId,
  setAssistantCustomName,
  type CompanionCharacterId,
  type CompanionExpression,
  type CompanionMood,
} from "../lib/assistantAvatarStore";
import { LiveAvatarCanvas } from "./LiveAvatarCanvas";
const LiveAvatarDiyModal = lazy(() => import("./LiveAvatarDiyModal").then(m => ({ default: m.LiveAvatarDiyModal })));
import {
  isModalSuspended,
  modalStackStore,
  overlayStore,
  registerOpenModal,
  unregisterOpenModal,
  useIsTopModal,
} from "./PocketUI";

const PRIMARY_AVATAR_TILES = COMPANION_CHARACTERS;

function resizeImageToAvatarDataUrl(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onerror = () => resolve(null);
    reader.onload = () => {
      const src = typeof reader.result === "string" ? reader.result : "";
      if (!src) { resolve(null); return; }
      const img = new Image();
      img.onerror = () => resolve(null);
      img.onload = () => {
        const size = 256;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        if (!ctx) { resolve(null); return; }
        const minSide = Math.min(img.width, img.height);
        const sx = Math.max(0, (img.width - minSide) / 2);
        const sy = Math.max(0, (img.height - minSide) / 2);
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
        try {
          const webp = canvas.toDataURL("image/webp", 0.9);
          resolve(webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png"));
        } catch {
          resolve(null);
        }
      };
      img.src = src;
    };
    reader.readAsDataURL(file);
  });
}
import { useEnvironmentMotionPaused } from "./XiaoyangLivingSvg";

import { computeAvatarTrayBounds } from "../lib/popoverLayout";
export { computeAvatarTrayBounds };

interface VideoCrossfadeState {
  characterId: CompanionCharacterId;
  activeSlot: 0 | 1 | null;
  prevSlot: 0 | 1 | null;
  slots: [string | null, string | null];
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => prefersReducedMotion());
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = (ev?: MediaQueryListEvent) => {
      setReduced(typeof ev?.matches === "boolean" ? ev.matches : mq.matches);
    };
    sync();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", sync);
      return () => mq.removeEventListener("change", sync);
    }
    const legacy = mq as MediaQueryList & {
      addListener?: (cb: (ev: MediaQueryListEvent) => void) => void;
      removeListener?: (cb: (ev: MediaQueryListEvent) => void) => void;
    };
    legacy.addListener?.(sync);
    return () => legacy.removeListener?.(sync);
  }, []);
  return reduced;
}

function expressionToDefaultMood(expr?: CompanionExpression, busy = false): CompanionMood {
  if (expr === "thinking" || busy) return "thinking";
  if (expr === "happy") return "happy";
  if (expr === "listening") return "listening";
  if (expr === "alert") return "alert";
  return "idle";
}

/**
 * Dynamic Companion Portrait + 1-Click Avatar & Nickname Picker (6 full-color official
 * companions + custom uploads + Live2D DIY, all on crisp pure `#FFFFFF` backgrounds).
 */
export const AssistantAvatarChooser = memo(function AssistantAvatarChooser({
  variant,
  assistantName,
  busy = false,
  expression,
  mood,
  driverLabel,
  greetingBubble,
  onToggleProfile,
  profileOpen,
}: {
  variant: "header" | "welcome" | "stage";
  onToggleProfile?: () => void;
  profileOpen?: boolean;
  assistantName: string;
  busy?: boolean;
  expression?: CompanionExpression;
  mood?: CompanionMood;
  driverLabel?: string | null;
  greetingBubble?: string;
}) {
  const avatarId = assistantAvatarStore.use((s) => s.avatarId);
  const customName = assistantAvatarStore.use((s) => s.customName);
  const customMotionPacks = assistantAvatarStore.use((s) => s.customMotionPacks);
  const customAvatars = assistantAvatarStore.use((s) => s.customAvatars);
  const liveAvatarDiyEnabled = assistantAvatarStore.use((s) => s.liveAvatarDiyEnabled);
  const liveAvatarRig = assistantAvatarStore.use((s) => s.liveAvatarRig);
  const liveAvatarSnapshotDataUrl = assistantAvatarStore.use((s) => s.liveAvatarSnapshotDataUrl);
  const liveAvatarCustomSourceDataUrl = assistantAvatarStore.use((s) => s.liveAvatarCustomSourceDataUrl);
  const effectiveAvatarId = resolveEffectiveAvatarId(avatarId, liveAvatarDiyEnabled, liveAvatarRig);
  const liveRigActive = isLiveAvatarActive(avatarId, liveAvatarDiyEnabled, liveAvatarRig);
  const character = resolveCompanionCharacter(effectiveAvatarId);
  const customImageSrc = resolveCustomAvatarDataUrl(effectiveAvatarId);

  const [open, setOpen] = useState(false);
  const [diyOpen, setDiyOpen] = useState(false);
  const [pickerMounted, setPickerMounted] = useState(false);
  const [pickerPhase, setPickerPhase] = useState<"entering" | "open" | "closing">("entering");
  const pickerMountedRef = useRef(false);
  const [nameDraft, setNameDraft] = useState<string>(customName);
  const [wakeRippleSeq, setWakeRippleSeq] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const portraitRef = useRef<HTMLButtonElement>(null);
  const modalCardRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const videoRef0 = useRef<HTMLVideoElement>(null);
  const videoRef1 = useRef<HTMLVideoElement>(null);
  const composingRef = useRef(false);

  const effectiveMood: CompanionMood = mood ?? expressionToDefaultMood(expression, busy);
  const effectiveExpression: CompanionExpression = mood
    ? moodToCompanionExpression(effectiveMood)
    : (expression ?? moodToCompanionExpression(effectiveMood));
  const moodMeta = COMPANION_MOOD_META[effectiveMood] ?? COMPANION_MOOD_META.idle;
  const displayName = resolveAssistantDisplayName(customName, assistantName);

  useEffect(() => {
    if (!composingRef.current) {
      setNameDraft(customName);
    }
  }, [customName, open]);

  const reducedMotion = usePrefersReducedMotion();
  const motionPaused = useEnvironmentMotionPaused(reducedMotion);

  const [videoFailed, setVideoFailed] = useState(false);
  const [previewVideoFailed, setPreviewVideoFailed] = useState(false);
  const [previewVideoReady, setPreviewVideoReady] = useState(false);

  // Live mood-reactive portrait for the selected full-color companion or custom upload.
  const portraitSrc = customImageSrc
    ? customImageSrc
    : assetUrl(resolveCompanionMoodAsset(character.id, effectiveMood, { staticOnly: motionPaused }));
  const animatedWebpSrc = customImageSrc ? null : assetUrl(`motion/${character.id}/idle.webp`);

  // Play real video motion clips whenever the selected companion ships a motionPack (or user custom pack),
  // automatically suspending to static poster when hidden or under reduced-motion, and seamlessly
  // falling back to looping animated WebP on `<video onError>` (e.g. Linux WebKit2GTK missing H.264).
  const customPack = !customImageSrc ? (customMotionPacks[character.id] ?? customMotionPacks[avatarId]) : undefined;
  const rawMotion = customImageSrc
    ? null
    : customPack
      ? resolveAssistantMotionAsset(customPack === customMotionPacks[character.id] ? character.id : avatarId, effectiveExpression)
      : resolveCompanionMoodMotionVideo(character.id, effectiveMood, { staticOnly: motionPaused });
  const motionSrc = rawMotion
    ? /^(?:https?:|blob:)/i.test(rawMotion)
      ? rawMotion
      : assetUrl(rawMotion)
    : null;

  useEffect(() => {
    setVideoFailed(false);
    setPreviewVideoFailed(false);
    setPreviewVideoReady(false);
  }, [character.id, motionSrc]);

  const playCustomMotion = Boolean(!liveRigActive && motionSrc && !motionPaused && !reducedMotion && !videoFailed);
  const effectivePortraitSrc =
    !customImageSrc && videoFailed && animatedWebpSrc && !motionPaused && !reducedMotion
      ? animatedWebpSrc
      : portraitSrc;
  const avatarPlate = liveRigActive ? "light" : resolveCompanionAvatarPlate(effectiveAvatarId, playCustomMotion);

  // Ready-gated 2-slot video crossfade: keeps the previous video (same companion) or matched static
  // poster (character switch / initial mount) visible until the incoming clip fires loadeddata/canplay,
  // eliminating blank frames and 2-image flashes without unmounting via `key={motionSrc}`.
  const [videoState, setVideoState] = useState<VideoCrossfadeState>(() => ({
    characterId: character.id,
    activeSlot: null,
    prevSlot: null,
    slots: [playCustomMotion ? motionSrc : null, null],
  }));

  useEffect(() => {
    if (!playCustomMotion || !motionSrc) {
      setVideoState((prev) =>
        prev.activeSlot === null && prev.prevSlot === null && prev.slots[0] === null && prev.slots[1] === null
          ? prev
          : { characterId: character.id, activeSlot: null, prevSlot: null, slots: [null, null] },
      );
      return;
    }
    setVideoState((prev) => {
      if (prev.characterId !== character.id) {
        return {
          characterId: character.id,
          activeSlot: null,
          prevSlot: null,
          slots: [motionSrc, null],
        };
      }
      if (prev.activeSlot !== null && prev.slots[prev.activeSlot] === motionSrc) {
        return prev;
      }
      if (prev.activeSlot === null) {
        if (prev.slots[0] === motionSrc && prev.slots[1] === null) return prev;
        return {
          characterId: character.id,
          activeSlot: null,
          prevSlot: null,
          slots: [motionSrc, null],
        };
      }
      const nextSlot: 0 | 1 = prev.activeSlot === 0 ? 1 : 0;
      if (prev.slots[nextSlot] === motionSrc) return prev;
      const nextSlots: [string | null, string | null] =
        nextSlot === 0 ? [motionSrc, prev.slots[1]] : [prev.slots[0], motionSrc];
      return {
        characterId: character.id,
        activeSlot: prev.activeSlot,
        prevSlot: prev.prevSlot,
        slots: nextSlots,
      };
    });
  }, [character.id, motionSrc, playCustomMotion]);

  const markVideoSlotReady = useCallback(
    (slotIdx: 0 | 1, expectedSrc: string) => {
      setVideoState((prev) => {
        if (prev.slots[slotIdx] !== expectedSrc) return prev;
        if (prev.activeSlot === slotIdx) return prev;
        const oldActive = prev.activeSlot;
        const hasPrev = oldActive !== null && oldActive !== slotIdx && Boolean(prev.slots[oldActive]);
        return {
          characterId: prev.characterId,
          activeSlot: slotIdx,
          prevSlot: hasPrev ? oldActive : null,
          slots: prev.slots,
        };
      });
    },
    [],
  );

  const retirePrevVideoSlot = useCallback((readySlotIdx: 0 | 1) => {
    setVideoState((prev) => {
      if (prev.activeSlot !== readySlotIdx || prev.prevSlot === null) return prev;
      const deadSlot = prev.prevSlot;
      const nextSlots: [string | null, string | null] =
        deadSlot === 0 ? [null, prev.slots[1]] : [prev.slots[0], null];
      return {
        characterId: prev.characterId,
        activeSlot: prev.activeSlot,
        prevSlot: null,
        slots: nextSlots,
      };
    });
  }, []);

  const handleVideoSlotError = useCallback((slotIdx: 0 | 1, expectedSrc: string) => {
    setVideoFailed(true);
    setVideoState((prev) => {
      if (prev.slots[slotIdx] !== expectedSrc) return prev;
      const nextSlots: [string | null, string | null] =
        slotIdx === 0 ? [null, prev.slots[1]] : [prev.slots[0], null];
      return {
        characterId: prev.characterId,
        activeSlot: prev.activeSlot === slotIdx ? null : prev.activeSlot,
        prevSlot: prev.prevSlot === slotIdx ? null : prev.prevSlot,
        slots: nextSlots,
      };
    });
  }, []);

  useEffect(() => {
    if (!playCustomMotion) return;
    const syncPlayback = () => {
      const canPlay =
        typeof document !== "undefined" &&
        document.visibilityState === "visible" &&
        !motionPaused;
      for (const [idx, ref] of [
        [0, videoRef0] as const,
        [1, videoRef1] as const,
      ]) {
        const v = ref.current;
        if (!v) continue;
        const slotSrc = videoState.slots[idx];
        if (slotSrc && v.readyState >= 2) {
          markVideoSlotReady(idx, slotSrc);
        }
        if (canPlay) {
          void v.play().catch((err: unknown) => {
            if ((err as { name?: string } | null)?.name === "NotAllowedError") {
              setVideoFailed(true);
            }
          });
        } else {
          v.pause();
        }
      }
    };
    syncPlayback();
    document.addEventListener("visibilitychange", syncPlayback);
    window.addEventListener("focus", syncPlayback);
    window.addEventListener("pointerdown", syncPlayback, { passive: true, capture: true });
    return () => {
      document.removeEventListener("visibilitychange", syncPlayback);
      window.removeEventListener("focus", syncPlayback);
      window.removeEventListener("pointerdown", syncPlayback, { capture: true });
    };
  }, [markVideoSlotReady, motionPaused, playCustomMotion, videoState.slots]);

  const playPop = useCallback(() => {
    if (reducedMotion || prefersReducedMotion()) return;
    portraitRef.current?.animate?.(
      [
        { transform: "scale(0.88) rotate(-5deg)" },
        { transform: "scale(1.06) rotate(2deg)" },
        { transform: "scale(1) rotate(0deg)" },
      ],
      { duration: 360, easing: "cubic-bezier(0.34, 1.56, 0.64, 1)" },
    );
  }, [reducedMotion]);

  const prevMoodRef = useRef<CompanionMood>(effectiveMood);
  useEffect(() => {
    if (prevMoodRef.current !== effectiveMood) {
      prevMoodRef.current = effectiveMood;
      playPop();
    }
  }, [effectiveMood, playPop]);

  // Silky double-rAF two-phase fade/scale presence for the Avatar & Name Picker overlay (zero transitioncancel).
  const pickerReactId = useId();
  const pickerModalId = `avatar-picker:${pickerReactId}`;
  const isPickerTopModal = useIsTopModal(pickerModalId);
  const isPickerInStack = modalStackStore.use((s) => s.stack.includes(pickerModalId));
  const pickerSuspended = pickerMounted && isPickerInStack && !isPickerTopModal;
  const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useIsomorphicLayoutEffect(() => {
    if (!pickerMounted) return;
    registerOpenModal(pickerModalId);
    return () => {
      unregisterOpenModal(pickerModalId);
    };
  }, [pickerMounted, pickerModalId]);

  useEffect(() => {
    if (!pickerMounted) return;
    overlayStore.set((p) => ({ open: p.open + 1 }));
    return () => overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
  }, [pickerMounted]);

  const openLiveAvatarDiy = useCallback(() => {
    pickerMountedRef.current = false;
    setPickerMounted(false);
    setOpen(false);
    setDiyOpen(true);
  }, []);

  useEffect(() => {
    if (open) {
      pickerMountedRef.current = true;
      setPickerMounted(true);
      setPickerPhase("entering");
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => setPickerPhase("open"));
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    }
    if (!pickerMountedRef.current) return;
    setPickerPhase("closing");
    const timer = window.setTimeout(() => {
      pickerMountedRef.current = false;
      setPickerMounted(false);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (isModalSuspended(pickerModalId)) return;
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, pickerModalId]);

  const handleToggle = () => {
    playPop();
    setWakeRippleSeq((n) => n + 1);
    if (onToggleProfile) onToggleProfile();
    else setOpen((v) => !v);
  };

  const handleCharacterPick = (nextId: string) => {
    setAssistantAvatarId(nextId);
    setWakeRippleSeq((n) => n + 1);
    playPop();
  };

  const handleUploadCustomAvatar = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const dataUrl = await resizeImageToAvatarDataUrl(file);
    if (dataUrl) {
      addCustomAvatarImage(dataUrl);
      setWakeRippleSeq((n) => n + 1);
      playPop();
    }
  };

  const portraitPx = variant === "stage" ? 58 : variant === "welcome" ? 96 : 44;
  const profileAction = `${profileOpen ? "收起" : "展开"}${displayName}的资料`;
  const videoRefs = [videoRef0, videoRef1] as const;

  return (
    <div
      ref={wrapRef}
      className={`asst-avatar-stage is-${variant} is-expr-${effectiveExpression} is-mood-${effectiveMood}${open ? " is-open" : ""}${busy ? " is-thinking" : ""}${playCustomMotion ? " has-motion" : ""} has-living-motion`}
      data-expression={effectiveExpression}
      data-mood={effectiveMood}
      data-avatar-style={character.id}
      data-testid={`assistant-avatar-${variant}`}
    >
      {variant === "welcome" && greetingBubble ? (
        <span className="asst-dot-speech-bubble">{greetingBubble}</span>
      ) : null}

      <button
        ref={portraitRef}
        type="button"
        className={variant === "welcome" ? "asst-dot-welcome-mascot is-bighead" : `asst-dot-mascot-anchor is-bighead is-pure-avatar${busy ? " is-thinking" : ""}`}
        aria-expanded={onToggleProfile ? profileOpen : open}
        aria-controls={onToggleProfile ? "assistant-profile" : undefined}
        aria-haspopup={onToggleProfile ? undefined : "listbox"}
        aria-label={onToggleProfile ? profileAction : `${displayName} · 更换头像与昵称`}
        data-testid={variant === "stage" || onToggleProfile ? "assistant-stage-profile" : "assistant-avatar-trigger"}
        title={onToggleProfile ? profileAction : `${displayName}${driverLabel ? ` · ${driverLabel}` : ""} · ${moodMeta.label}`}
        onClick={handleToggle}
      >
        <span className={variant === "welcome" ? "asst-dot-welcome-aura" : "asst-dot-mascot-halo"} aria-hidden="true" />
        {wakeRippleSeq > 0 && !reducedMotion && !motionPaused ? (
          <span key={wakeRippleSeq} className="asst-dot-wake-ripple" aria-hidden="true" />
        ) : null}
        {busy ? <span className="asst-bighead-orbit-ring" aria-hidden="true" /> : null}
        <span
          className={`asst-bighead-frame is-living-anim is-anim-${effectiveMood}${videoState.activeSlot !== null ? " is-video-ready" : ""}${liveRigActive ? " is-live-rig" : ""}`}
          data-plate={avatarPlate}
          data-video-fallback={videoFailed ? "webp" : undefined}
          style={{ backgroundColor: "#FFFFFF", backgroundImage: "none" }}
        >
          {liveRigActive && liveAvatarRig ? (
            <LiveAvatarCanvas
              rig={liveAvatarRig}
              size={portraitPx}
              mood={effectiveMood}
              speaking={busy}
              interactive={variant !== "header"}
              reducedMotion={reducedMotion}
              customSourceDataUrl={liveAvatarCustomSourceDataUrl}
              shape="circle"
              testId={`live-avatar-${variant}`}
            />
          ) : (
            <img
              src={effectivePortraitSrc}
              alt={`${displayName}（${moodMeta.label}）`}
              className="asst-bighead-img is-living-img"
              draggable={false}
              decoding="sync"
              width={portraitPx}
              height={portraitPx}
              style={{ backgroundColor: "#FFFFFF" }}
            />
          )}
          {playCustomMotion
            ? ([0, 1] as const).map((slotIdx) => {
                const slotSrc = videoState.slots[slotIdx];
                if (!slotSrc) return null;
                const isReady = videoState.activeSlot === slotIdx;
                const isPrev = videoState.prevSlot === slotIdx;
                return (
                  <video
                    key={slotIdx}
                    ref={videoRefs[slotIdx]}
                    src={slotSrc}
                    poster={portraitSrc}
                    className={`asst-bighead-video${isReady ? " is-ready" : ""}${isPrev ? " is-prev" : ""}`}
                    autoPlay
                    loop
                    muted
                    playsInline
                    disableRemotePlayback
                    preload="auto"
                    aria-hidden="true"
                    onLoadedData={() => markVideoSlotReady(slotIdx, slotSrc)}
                    onCanPlay={() => markVideoSlotReady(slotIdx, slotSrc)}
                    onTransitionEnd={(e) => {
                      if (e.propertyName === "opacity" && isReady) {
                        retirePrevVideoSlot(slotIdx);
                      }
                    }}
                    onError={() => handleVideoSlotError(slotIdx, slotSrc)}
                  />
                );
              })
            : null}
        </span>
        {(variant === "stage" || onToggleProfile) && (
          <span className="asst-stage-caption"><span className="truncate">{displayName}</span>{onToggleProfile ? <ChevronRight size={14} aria-hidden="true" /> : null}</span>
        )}
      </button>

      {pickerMounted && typeof document !== "undefined"
        ? createPortal(
            <div
              className={`asst-avatar-picker-backdrop${pickerSuspended ? " pk-modal-suspended" : ""}`}
              data-motion={pickerPhase}
              data-modal-suspended={pickerSuspended ? "true" : undefined}
              data-testid="assistant-avatar-picker-modal"
              role="dialog"
              aria-modal="true"
              aria-label="更换助理头像与名称"
              onPointerDown={(e) => {
                if (isModalSuspended(pickerModalId)) return;
                if (e.target === e.currentTarget) setOpen(false);
              }}
            >
              <div ref={modalCardRef} className="asst-avatar-picker-sheet" data-motion={pickerPhase}>
                <button
                  type="button"
                  className="asst-avatar-picker-close"
                  aria-label="关闭头像选择"
                  onClick={() => setOpen(false)}
                >
                  <X size={16} />
                </button>

                <div className="asst-avatar-picker-hero">
                  <div
                    className={`asst-avatar-picker-preview is-living-anim is-anim-${effectiveMood}${liveRigActive ? " is-live-rig" : ""}`}
                    style={{ backgroundColor: "#FFFFFF", position: "relative", overflow: "hidden" }}
                  >
                    {liveRigActive && liveAvatarRig ? (
                      <LiveAvatarCanvas
                        rig={liveAvatarRig}
                        size={88}
                        mood={effectiveMood}
                        interactive
                        reducedMotion={reducedMotion}
                        customSourceDataUrl={liveAvatarCustomSourceDataUrl}
                        shape="circle"
                        testId="live-avatar-picker-preview"
                      />
                    ) : (
                      <>
                        <img
                          src={
                            !customImageSrc && animatedWebpSrc && !motionPaused && !reducedMotion
                              ? animatedWebpSrc
                              : portraitSrc
                          }
                          alt={displayName}
                          className="is-living-img"
                          width={88}
                          height={88}
                          style={{ backgroundColor: "#FFFFFF" }}
                        />
                        {!customImageSrc && motionSrc && !motionPaused && !reducedMotion && !previewVideoFailed ? (
                          <video
                            src={motionSrc}
                            poster={portraitSrc}
                            width={88}
                            height={88}
                            autoPlay
                            loop
                            muted
                            playsInline
                            disableRemotePlayback
                            preload="auto"
                            aria-hidden="true"
                            onLoadedData={() => setPreviewVideoReady(true)}
                            onCanPlay={() => setPreviewVideoReady(true)}
                            onError={() => {
                              setPreviewVideoReady(false);
                              setPreviewVideoFailed(true);
                            }}
                            style={{
                              position: "absolute",
                              inset: 0,
                              width: "100%",
                              height: "100%",
                              objectFit: "cover",
                              backgroundColor: "#FFFFFF",
                              opacity: previewVideoReady ? 1 : 0,
                              transition: "opacity 160ms ease",
                              pointerEvents: "none",
                            }}
                          />
                        ) : null}
                      </>
                    )}
                  </div>
                  <div className="asst-avatar-picker-name-wrap">
                    <input
                      type="text"
                      className="asst-avatar-picker-name-input"
                      data-testid="assistant-custom-name-input"
                      aria-label="助理昵称"
                      placeholder={DEFAULT_ASSISTANT_CUSTOM_NAME}
                      maxLength={MAX_ASSISTANT_CUSTOM_NAME_LEN}
                      value={nameDraft}
                      onCompositionStart={() => {
                        composingRef.current = true;
                      }}
                      onCompositionEnd={(e) => {
                        composingRef.current = false;
                        const next = e.currentTarget.value;
                        setNameDraft(next);
                        setAssistantCustomName(next);
                      }}
                      onChange={(e) => {
                        const next = e.currentTarget.value;
                        setNameDraft(next);
                        if (!composingRef.current) {
                          setAssistantCustomName(next);
                        }
                      }}
                      onBlur={() => {
                        const saved = setAssistantCustomName(nameDraft, { immediate: true });
                        setNameDraft(saved);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          const saved = setAssistantCustomName(nameDraft, { immediate: true });
                          setNameDraft(saved);
                          e.currentTarget.blur();
                        }
                      }}
                    />
                    {nameDraft.trim().length > 0 ? (
                      <button
                        type="button"
                        className="asst-avatar-name-reset"
                        data-testid="assistant-custom-name-reset"
                        onClick={() => {
                          setNameDraft("");
                          setAssistantCustomName("");
                        }}
                      >
                        恢复默认
                      </button>
                    ) : null}
                  </div>
                </div>

                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  style={{ display: "none" }}
                  onChange={(e) => void handleUploadCustomAvatar(e)}
                />

                <div
                  className="asst-companion-grid is-square-tiles"
                  role="listbox"
                  aria-label="选择助理头像"
                  data-testid="assistant-avatar-reel"
                >
                  <button
                    type="button"
                    className="asst-companion-tile is-upload"
                    data-testid="assistant-avatar-upload-btn"
                    aria-label="上传自定义头像"
                    title="上传本地图片"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Plus size={22} />
                  </button>
                  {PRIMARY_AVATAR_TILES.map((ch, idx) => {
                    const active = effectiveAvatarId === ch.id;
                    const colOffset = ((idx + 1) % 4) - 1.5;
                    const tileRel = reducedMotion || motionPaused ? ch.previewAsset : `motion/${ch.id}/idle.webp`;
                    return (
                      <button
                        key={ch.id}
                        type="button"
                        role="option"
                        aria-selected={active}
                        aria-label={`选择头像 ${idx + 1}`}
                        data-style-id={ch.id}
                        data-animated-tile={!reducedMotion && !motionPaused ? "true" : "false"}
                        className={`asst-companion-tile${active ? " is-active" : ""}`}
                        style={{
                          backgroundColor: "#FFFFFF",
                          ["--reel-x" as string]: `${Math.round(-colOffset * 10)}px`,
                          ["--reel-rot" as string]: `${Math.round(-colOffset * 3)}deg`,
                        }}
                        onClick={() => handleCharacterPick(ch.id)}
                      >
                        <img
                          src={assetUrl(tileRel)}
                          alt={ch.name}
                          width={64}
                          height={64}
                          className="asst-companion-tile-img asst-avatar-reel-img"
                          style={{ backgroundColor: "#FFFFFF" }}
                        />
                        {active ? (
                          <span className="asst-companion-tile-badge" aria-hidden="true">
                            <Pencil size={11} />
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                  {customAvatars.map((item) => {
                    const active = effectiveAvatarId === item.id;
                    return (
                      <div key={item.id} className="asst-companion-tile-wrap">
                        <button
                          type="button"
                          role="option"
                          aria-selected={active}
                          aria-label="选择已上传头像"
                          data-style-id={item.id}
                          className={`asst-companion-tile${active ? " is-active" : ""}`}
                          onClick={() => handleCharacterPick(item.id)}
                        >
                          <img
                            src={item.dataUrl}
                            alt="自定义头像"
                            width={64}
                            height={64}
                            className="asst-companion-tile-img"
                          />
                        </button>
                        <button
                          type="button"
                          className="asst-companion-tile-del"
                          aria-label="移除自定义头像"
                          onClick={(e) => {
                            e.stopPropagation();
                            removeCustomAvatarImage(item.id);
                          }}
                        >
                          <X size={10} />
                        </button>
                      </div>
                    );
                  })}
                  {liveAvatarDiyEnabled && liveAvatarRig ? (
                    <div className="asst-companion-tile-wrap" data-testid="assistant-live-avatar-tile-wrap">
                      <button
                        type="button"
                        role="option"
                        aria-selected={effectiveAvatarId === liveAvatarRig.id}
                        aria-label="选择动态形象"
                        data-style-id={liveAvatarRig.id}
                        data-testid="assistant-live-avatar-tile"
                        className={`asst-companion-tile${effectiveAvatarId === liveAvatarRig.id ? " is-active" : ""}`}
                        style={{ backgroundColor: "#FFFFFF" }}
                        onClick={() => handleCharacterPick(liveAvatarRig.id)}
                      >
                        <img
                          src={
                            liveAvatarSnapshotDataUrl ??
                            (liveAvatarRig.presetId === "custom-upload" && liveAvatarCustomSourceDataUrl
                              ? liveAvatarCustomSourceDataUrl
                              : assetUrl(
                                  `live-rigs/${liveAvatarRig.presetId === "custom-upload" ? "cloud-lamb" : liveAvatarRig.presetId}/preview.webp`,
                                ))
                          }
                          alt="纯白底动态形象"
                          width={64}
                          height={64}
                          className="asst-companion-tile-img"
                          style={{ backgroundColor: "#FFFFFF" }}
                        />
                        <span className="asst-live-avatar-tile-badge">动态</span>
                      </button>
                      <button
                        type="button"
                        className="asst-companion-tile-del"
                        aria-label="重新编辑动态形象"
                        data-testid="assistant-live-avatar-edit-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          openLiveAvatarDiy();
                        }}
                      >
                        <Pencil size={10} />
                      </button>
                    </div>
                  ) : null}
                </div>

                  {liveAvatarDiyEnabled ? (
                  <button
                    type="button"
                    className="asst-live-avatar-diy-btn"
                    data-testid="assistant-open-live-avatar-diy"
                    onClick={() => {
                      openLiveAvatarDiy();
                    }}
                  >
                    <Sparkles size={14} aria-hidden="true" />
                    <span>{liveAvatarRig ? "编辑动态形象" : "创建动态形象"}</span>
                  </button>
                ) : null}
              </div>
            </div>,
            document.body,
          )
        : null}

      {liveAvatarDiyEnabled && diyOpen ? (
        <Suspense fallback={null}><LiveAvatarDiyModal
          open={diyOpen}
          onOpenChange={setDiyOpen}
          onReturnToPicker={() => setOpen(true)}
        /></Suspense>
      ) : null}
    </div>
  );
});
