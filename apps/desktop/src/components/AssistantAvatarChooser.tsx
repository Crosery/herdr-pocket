import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { assetUrl } from "../lib/bridge";
import {
  COMPANION_CHARACTERS,
  COMPANION_MOOD_META,
  DEFAULT_ASSISTANT_CUSTOM_NAME,
  MAX_ASSISTANT_CUSTOM_NAME_LEN,
  assistantAvatarStore,
  moodToCompanionExpression,
  resolveAssistantDisplayName,
  resolveAssistantMotionAsset,
  resolveCompanionCharacter,
  resolveCompanionMoodAsset,
  resolveCompanionMoodMotionVideo,
  setAssistantAvatarId,
  setAssistantCustomName,
  type CompanionCharacterId,
  type CompanionExpression,
  type CompanionMood,
} from "../lib/assistantAvatarStore";
import { XiaoyangLivingSvg, useEnvironmentMotionPaused } from "./XiaoyangLivingSvg";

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
 * Dynamic Companion Portrait + Effortless 1-Click Avatar, Nickname & Mood Picker.
 *
 * - Clean nameless 8-avatar visual grid (including monochrome manga & restored colorful Xiaoyang).
 * - Assistant display name defaults to `小羊` and supports persisted user-editable nickname.
 * - Every avatar animates dynamically and pauses automatically when unfocused, hidden, idle, or under reduced-motion.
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
  const character = resolveCompanionCharacter(avatarId);

  const [open, setOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState<string>(customName);
  const [trayBounds, setTrayBounds] = useState<{ maxWidth: number; shiftX: number } | null>(null);
  const [wakeRippleSeq, setWakeRippleSeq] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const portraitRef = useRef<HTMLButtonElement>(null);
  const reelRef = useRef<HTMLDivElement>(null);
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

  // Live mood-reactive asset for the selected companion (monochrome poses, colorful animated WebP, or portrait).
  // Swap multi-frame animated WebPs to a static frame when inactive/blurred/idle/reduced-motion so
  // Chromium/WebKit stop decoding frames, and resume automatically when eligible again.
  const portraitSrc = assetUrl(resolveCompanionMoodAsset(character.id, effectiveMood, { staticOnly: motionPaused }));

  // Play real Veo/video motion clips whenever the companion ships a motionPack (or user custom pack),
  // automatically suspending to the crisp static manga poster on blur/hidden/idle/reduced-motion
  // so idle CPU & decoder footprint stay zero when inactive.
  const customPack = customMotionPacks[character.id] ?? customMotionPacks[avatarId];
  const rawMotion = customPack
    ? resolveAssistantMotionAsset(customPack === customMotionPacks[character.id] ? character.id : avatarId, effectiveExpression)
    : resolveCompanionMoodMotionVideo(character.id, effectiveMood, { staticOnly: motionPaused });
  const motionSrc = rawMotion
    ? /^(?:https?:|blob:)/i.test(rawMotion)
      ? rawMotion
      : assetUrl(rawMotion)
    : null;

  const playCustomMotion = Boolean(motionSrc && !motionPaused && !reducedMotion);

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
          void v.play().catch(() => {});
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

  const syncTrayBounds = useCallback(() => {
    if (typeof window === "undefined") return;
    const anchor = wrapRef.current;
    if (!anchor) return;
    const container =
      anchor.closest<HTMLElement>(".asst-dot-stage, .asst-chat, .v3-pane-body, main") ?? anchor.parentElement;
    const anchorRect = anchor.getBoundingClientRect();
    const containerRect = container?.getBoundingClientRect() ?? { left: 0, right: window.innerWidth };
    const naturalWidth = reelRef.current?.scrollWidth || 384;
    setTrayBounds(computeAvatarTrayBounds(anchorRect, containerRect, window.innerWidth, naturalWidth));
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setTrayBounds(null);
      return;
    }
    syncTrayBounds();
    window.addEventListener("resize", syncTrayBounds);
    return () => window.removeEventListener("resize", syncTrayBounds);
  }, [open, syncTrayBounds]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const handleToggle = () => {
    playPop();
    setWakeRippleSeq((n) => n + 1);
    if (onToggleProfile) onToggleProfile();
    else setOpen((v) => !v);
  };

  const handleCharacterPick = (nextId: CompanionCharacterId) => {
    setAssistantAvatarId(nextId);
    setWakeRippleSeq((n) => n + 1);
    playPop();
  };

  const portraitPx = variant === "stage" ? 82 : variant === "welcome" ? 104 : 58;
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
        aria-label={onToggleProfile ? profileAction : `${displayName}${driverLabel ? ` · ${driverLabel}` : ""}（点击切换头像与名称）`}
        data-testid={onToggleProfile ? "assistant-stage-profile" : "assistant-avatar-trigger"}
        title={onToggleProfile ? profileAction : `${displayName}${driverLabel ? ` · ${driverLabel}` : ""} · 当前情绪：${moodMeta.label}（点击切换头像与名称）`}
        onClick={handleToggle}
      >
        <span className={variant === "welcome" ? "asst-dot-welcome-aura" : "asst-dot-mascot-halo"} aria-hidden="true" />
        {wakeRippleSeq > 0 && !reducedMotion && !motionPaused ? (
          <span key={wakeRippleSeq} className="asst-dot-wake-ripple" aria-hidden="true" />
        ) : null}
        {busy ? <span className="asst-bighead-orbit-ring" aria-hidden="true" /> : null}
        <span className={`asst-bighead-frame is-living-anim is-anim-${effectiveMood}`}>
          {character.kind === "living-svg" && !playCustomMotion ? (
            <XiaoyangLivingSvg
              mood={effectiveMood}
              size={portraitPx}
              animated
              reducedMotion={reducedMotion}
              className="asst-bighead-svg"
            />
          ) : (
            <img
              src={portraitSrc}
              alt={`${displayName}（${moodMeta.label}）`}
              className="asst-bighead-img is-living-img"
              width={portraitPx}
              height={portraitPx}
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
                    className={`asst-bighead-video${isReady ? " is-ready" : ""}${isPrev ? " is-prev" : ""}`}
                    autoPlay
                    loop
                    muted
                    playsInline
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
        {onToggleProfile && (
          <span className="asst-stage-caption"><span className="truncate">{displayName}</span><ChevronRight size={14} aria-hidden="true" /></span>
        )}
      </button>

      {open ? (
        <div
          ref={reelRef}
          className="asst-avatar-reel-pop is-companion-picker"
          style={
            trayBounds
              ? {
                  maxWidth: `${trayBounds.maxWidth}px`,
                  ["--reel-shift-x" as string]: `${trayBounds.shiftX}px`,
                }
              : undefined
          }
        >
          <div
            className="asst-companion-grid"
            role="listbox"
            aria-label="选择助理头像"
            data-testid="assistant-avatar-reel"
          >
            {COMPANION_CHARACTERS.map((ch, idx) => {
              const active = ch.id === character.id;
              const colOffset = (idx % 4) - 1.5;
              const rollX = Math.round(-colOffset * 18);
              const rollDeg = Math.round(-colOffset * 6);
              return (
                <button
                  key={ch.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  aria-label={`选择头像 ${idx + 1}`}
                  data-style-id={ch.id}
                  className={`asst-companion-card${active ? " is-active" : ""}`}
                  style={{
                    ["--reel-x" as string]: `${rollX}px`,
                    ["--reel-rot" as string]: `${rollDeg}deg`,
                    ["--reel-delay" as string]: `${Math.round(Math.abs(colOffset) * 24)}ms`,
                  }}
                  onClick={() => handleCharacterPick(ch.id)}
                >
                  <span className="asst-companion-card-ring">
                    <img
                      src={assetUrl(ch.previewAsset)}
                      alt={`头像 ${idx + 1}`}
                      width={52}
                      height={52}
                      className="asst-avatar-reel-img"
                    />
                  </span>
                </button>
              );
            })}
          </div>

          <div className="asst-avatar-name-row">
            <input
              type="text"
              className="pk-input asst-avatar-name-input"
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
      ) : null}
    </div>
  );
});
