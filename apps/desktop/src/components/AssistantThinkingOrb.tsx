import { memo, useEffect, useId, useRef, useState } from "react";
import {
  assistantAvatarStore,
  resolveCompanionCharacter,
  resolveCompanionMoodAsset,
  resolveCompanionMoodMotionVideo,
  type CompanionMood,
} from "../lib/assistantAvatarStore";
import { assetUrl } from "../lib/bridge";
import {
  createXiaoyangRig,
  deriveBusyMoodFromLabel,
  evaluateXiaoyangFrame,
  impulseXiaoyangMoodShift,
} from "../lib/xiaoyangMotionEngine";
import { useEnvironmentMotionPaused } from "./XiaoyangLivingSvg";

const DEFAULT_THINKING_LABEL = "正在思考";
const TERSE_THINKING_LABELS = new Set(["在想", "正在想"]);
const ELAPSED_SHOW_AFTER_SEC = 3;
const ELAPSED_TICK_MS = 1000;
/** Lock the thinking indicator's video/poster to the companion's `thinking` clip throughout a busy turn. */
const LOCKED_THINKING_MEDIA_MOOD: CompanionMood = "thinking";

const PAUSE_ATTRS = [
  "data-idle",
  "data-calm",
  "data-blurred",
  "data-user-idle",
  "data-window-hidden",
  "data-window-idle",
] as const;

function isOrbPaused(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return true;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return true;
  if (document.visibilityState !== "visible") return true;
  const root = document.documentElement;
  if (root.dataset.appFocused === "false") return true;
  for (const attr of PAUSE_ATTRS) {
    const val = root.getAttribute(attr);
    if (val !== null && val !== "0" && val !== "false") return true;
  }
  return false;
}

/**
 * Original borderless procedural SVG living Xiaoyang thinking indicator:
 * - Zero boxy capsule border, zero bouncing dots, and zero black third-party orb silhouettes
 * - Bespoke monochrome manga-ink Xiaoyang sheep head with spring-driven perking ears,
 *   fluffy cloud wool crown, Rodrigues-projected glancing/blinking eyes, and phase-reactive spark
 * - Diagonal text light-sweep shimmer across the live phrase + subtle elapsed seconds
 * - Automatically suspends spring RAF on hidden/blurred/idle/reduced-motion states
 */
export const AssistantThinkingOrb = memo(function AssistantThinkingOrb({
  label,
  compact = false,
  mood,
}: {
  label?: string | null;
  compact?: boolean;
  mood?: CompanionMood;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const rawLabel = (label ?? "").trim().replace(/[…\.]+$/, "");
  const cleanLabel =
    !rawLabel || TERSE_THINKING_LABELS.has(rawLabel) ? DEFAULT_THINKING_LABEL : rawLabel;
  const activeMood: CompanionMood = mood ?? deriveBusyMoodFromLabel(cleanLabel);
  const avatarId = assistantAvatarStore.use((s) => s.avatarId);
  const character = resolveCompanionCharacter(avatarId);
  const reducedMotion =
    typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  const motionPaused = useEnvironmentMotionPaused(reducedMotion);
  // Lock both static poster and looping video to the companion's `thinking` clip so
  // mid-turn busyLabel changes ("在思考" -> "在查" -> "在整理") never swap video files or flash.
  const portraitSrc = assetUrl(
    resolveCompanionMoodAsset(character.id, LOCKED_THINKING_MEDIA_MOOD, { staticOnly: motionPaused }),
  );
  const rawMotionVideo = resolveCompanionMoodMotionVideo(character.id, LOCKED_THINKING_MEDIA_MOOD, {
    staticOnly: motionPaused,
  });
  const motionVideoSrc = rawMotionVideo
    ? /^(?:https?:|blob:)/i.test(rawMotionVideo)
      ? rawMotionVideo
      : assetUrl(rawMotionVideo)
    : null;
  const playThinkingVideo = Boolean(motionVideoSrc && !motionPaused && !reducedMotion);
  const [mediaFailed, setMediaFailed] = useState(false);
  const [videoFailedSrc, setVideoFailedSrc] = useState<string | null>(null);
  const [loadedVideoSrc, setLoadedVideoSrc] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    setMediaFailed(false);
  }, [portraitSrc]);

  useEffect(() => {
    if (!playThinkingVideo || !motionVideoSrc) {
      setLoadedVideoSrc(null);
      return;
    }
    const v = videoRef.current;
    if (v && v.readyState >= 2) {
      setLoadedVideoSrc(motionVideoSrc);
    }
    const syncPlayback = () => {
      const el = videoRef.current;
      if (!el) return;
      const focused =
        typeof document !== "undefined" &&
        document.visibilityState === "visible" &&
        document.documentElement.dataset.appFocused !== "false";
      if (focused) {
        void el.play().catch(() => {});
      } else {
        el.pause();
      }
    };
    syncPlayback();
    document.addEventListener("visibilitychange", syncPlayback);
    window.addEventListener("focus", syncPlayback);
    window.addEventListener("blur", syncPlayback);
    return () => {
      document.removeEventListener("visibilitychange", syncPlayback);
      window.removeEventListener("focus", syncPlayback);
      window.removeEventListener("blur", syncPlayback);
    };
  }, [motionVideoSrc, playThinkingVideo]);

  const headRef = useRef<SVGGElement>(null);
  const earLRef = useRef<SVGGElement>(null);
  const earRRef = useRef<SVGGElement>(null);
  const gazeRef = useRef<SVGGElement>(null);
  const blinkRef = useRef<SVGGElement>(null);
  const rigRef = useRef(createXiaoyangRig(activeMood));
  const moodRef = useRef<CompanionMood>(activeMood);

  useEffect(() => {
    setElapsedSec(0);
    const id = window.setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, ELAPSED_TICK_MS);
    return () => window.clearInterval(id);
  }, [cleanLabel]);

  useEffect(() => {
    if (moodRef.current !== activeMood) {
      moodRef.current = activeMood;
      impulseXiaoyangMoodShift(rigRef.current, activeMood);
    }
  }, [activeMood]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let rafId = 0;
    let lastTs = 0;
    let elapsed = 0;
    let disposed = false;

    const applyPose = (reduced: boolean, dtSec: number) => {
      const pose = evaluateXiaoyangFrame(rigRef.current, moodRef.current, elapsed, dtSec, reduced);
      const scale = 0.5;
      headRef.current?.setAttribute(
        "transform",
        `translate(0 ${(pose.headTranslateY * scale).toFixed(2)}) rotate(${(pose.headRotateDeg * 0.7).toFixed(2)} 16 17)`,
      );
      earLRef.current?.setAttribute("transform", `rotate(${pose.earLRotateDeg.toFixed(2)} 7.5 16)`);
      earRRef.current?.setAttribute("transform", `rotate(${pose.earRRotateDeg.toFixed(2)} 24.5 16)`);
      gazeRef.current?.setAttribute(
        "transform",
        `translate(${(pose.eyeOffsetX * 0.52).toFixed(2)} ${(pose.eyeOffsetY * 0.52).toFixed(2)})`,
      );
      blinkRef.current?.setAttribute(
        "transform",
        `translate(16 18) scale(${pose.eyeScaleX.toFixed(3)} ${(pose.eyeScaleY * pose.blinkScaleY).toFixed(3)}) translate(-16 -18)`,
      );
    };

    const tick = (ts: number) => {
      rafId = 0;
      if (disposed || isOrbPaused()) {
        lastTs = 0;
        return;
      }
      const dtSec = lastTs > 0 ? Math.min(0.05, Math.max(0, (ts - lastTs) / 1000)) : 1 / 60;
      lastTs = ts;
      elapsed += dtSec;
      applyPose(false, dtSec);
      rafId = window.requestAnimationFrame(tick);
    };

    const syncRun = () => {
      if (disposed) return;
      if (isOrbPaused()) {
        if (rafId) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
        lastTs = 0;
        applyPose(true, 0);
        return;
      }
      if (!rafId) {
        lastTs = 0;
        rafId = window.requestAnimationFrame(tick);
      }
    };

    syncRun();
    const obs = typeof MutationObserver !== "undefined" ? new MutationObserver(syncRun) : null;
    obs?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-app-focused", ...PAUSE_ATTRS],
    });
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    mq?.addEventListener?.("change", syncRun);
    document.addEventListener("visibilitychange", syncRun);
    window.addEventListener("focus", syncRun);
    window.addEventListener("blur", syncRun);

    return () => {
      disposed = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      obs?.disconnect();
      mq?.removeEventListener?.("change", syncRun);
      document.removeEventListener("visibilitychange", syncRun);
      window.removeEventListener("focus", syncRun);
      window.removeEventListener("blur", syncRun);
    };
  }, [activeMood]);

  const faceGradId = `xy-orb-face-${uid}`;
  const rimGradId = `xy-orb-rim-${uid}`;

  return (
    <div
      className={`asst-think-pill${compact ? " is-compact" : ""}`}
      role="status"
      aria-live="polite"
      data-testid="assistant-thinking-orb"
      data-xiaoyang-mood={activeMood}
    >
      <span className="asst-think-orb" aria-hidden="true">
        <span className="asst-think-aura" />
        {!mediaFailed ? (
          <span className="asst-think-media-ring">
            <img
              src={portraitSrc}
              alt=""
              width={compact ? 26 : 32}
              height={compact ? 26 : 32}
              className="asst-think-media-img"
              onError={() => setMediaFailed(true)}
            />
            {playThinkingVideo && motionVideoSrc && videoFailedSrc !== motionVideoSrc ? (
              <video
                ref={videoRef}
                src={motionVideoSrc}
                className={`asst-think-media-video${loadedVideoSrc === motionVideoSrc ? " is-ready" : ""}`}
                autoPlay
                loop
                muted
                playsInline
                disableRemotePlayback
                preload="auto"
                aria-hidden="true"
                onLoadedData={() => setLoadedVideoSrc(motionVideoSrc)}
                onCanPlay={() => setLoadedVideoSrc(motionVideoSrc)}
                onError={() => {
                  setVideoFailedSrc(motionVideoSrc);
                  setLoadedVideoSrc(null);
                }}
              />
            ) : null}
          </span>
        ) : (
        <svg className="asst-think-svg xy-think-sheep-svg" viewBox="0 0 32 32" width="28" height="28">
          <defs>
            <radialGradient id={faceGradId} cx="36%" cy="28%" r="74%">
              <stop offset="0%" className="xy-paper-hi" />
              <stop offset="100%" className="xy-paper-lo" />
            </radialGradient>
            <linearGradient id={rimGradId} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" className="asst-grok-rim-a" />
              <stop offset="100%" className="asst-grok-rim-b" />
            </linearGradient>
          </defs>

          {/* Subtle delicate ink halo ring behind Xiaoyang */}
          <g className="asst-think-ring">
            <ellipse
              cx="16"
              cy="17"
              rx="13.8"
              ry="4.6"
              transform="rotate(-18 16 17)"
              className="asst-think-track"
              stroke={`url(#${rimGradId})`}
            />
          </g>

          {/* Original living monochrome manga-ink Xiaoyang sheep silhouette */}
          <g ref={headRef} className="asst-grok-head xy-mini-head">
            {/* Spring-driven twin lamb ears */}
            <g ref={earLRef}>
              <path
                d="M 7.8 14.8 C 3.4 14.3, 2.4 19.2, 4.9 21.0 C 6.6 22.0, 8.2 19.8, 8.2 17.6 Z"
                fill={`url(#${faceGradId})`}
                className="xy-ink-stroke"
                strokeWidth="1.45"
                strokeLinejoin="round"
              />
            </g>
            <g ref={earRRef}>
              <path
                d="M 24.2 14.8 C 28.6 14.3, 29.6 19.2, 27.1 21.0 C 25.4 22.0, 23.8 19.8, 23.8 17.6 Z"
                fill={`url(#${faceGradId})`}
                className="xy-ink-stroke"
                strokeWidth="1.45"
                strokeLinejoin="round"
              />
            </g>

            {/* Tiny curled lamb horns */}
            <path d="M 9.4 11.4 C 7.7 8.9, 10.0 6.8, 11.8 8.4" fill="none" className="xy-ink-stroke" strokeWidth="1.35" strokeLinecap="round" />
            <path d="M 22.6 11.4 C 24.3 8.9, 22.0 6.8, 20.2 8.4" fill="none" className="xy-ink-stroke" strokeWidth="1.35" strokeLinecap="round" />

            {/* Soft rounded chibi face */}
            <path
              d="M 8.1 16.8 C 8.1 12.2, 11.5 9.8, 16 9.8 C 20.5 9.8, 23.9 12.2, 23.9 16.8 C 23.9 22.3, 20.6 25.8, 16 25.8 C 11.4 25.8, 8.1 22.3, 8.1 16.8 Z"
              fill={`url(#${faceGradId})`}
              className="xy-ink-stroke"
              strokeWidth="1.45"
            />

            {/* Fluffy scalloped wool cloud crown */}
            <path
              d="M 7.8 14.2 C 6.7 11.8, 8.3 9.2, 10.9 9.4 C 11.7 7.0, 14.7 6.2, 16.4 7.7 C 18.2 6.2, 21.3 7.1, 21.9 9.5 C 24.4 9.4, 25.7 12.1, 24.3 14.3 C 22.7 13.1, 20.6 13.4, 19.2 14.2 C 17.9 12.6, 14.4 12.5, 13.0 14.2 C 11.5 13.3, 9.3 13.1, 7.8 14.2 Z"
              fill={`url(#${faceGradId})`}
              className="xy-ink-stroke"
              strokeWidth="1.4"
              strokeLinejoin="round"
            />

            {/* Rodrigues spherical glancing & naturally blinking anime eyes */}
            <g ref={gazeRef} className="asst-grok-gaze">
              <g ref={blinkRef} className="asst-grok-blink">
                <ellipse cx="12.5" cy="18.0" rx="1.55" ry="1.85" className="asst-grok-eye xy-mini-eye" />
                <circle cx="12.0" cy="17.3" r="0.52" className="xy-eye-spark" />
                <ellipse cx="19.5" cy="18.0" rx="1.55" ry="1.85" className="asst-grok-eye xy-mini-eye" />
                <circle cx="19.0" cy="17.3" r="0.52" className="xy-eye-spark" />
              </g>
              {activeMood === "searching" ? (
                <circle cx="16" cy="21.7" r="1.05" fill="none" className="xy-ink-stroke" strokeWidth="1.15" />
              ) : (
                <path
                  d="M 14.4 21.6 Q 15.8 20.9 17.4 21.8"
                  fill="none"
                  className="xy-ink-stroke"
                  strokeWidth="1.2"
                  strokeLinecap="round"
                />
              )}
            </g>
          </g>

          {/* Crisp ink thought spark gliding along the orbit */}
          <g className="asst-think-orbit">
            <path
              d="M 27.6 8.4 L 28.3 10.1 L 30.0 10.8 L 28.3 11.5 L 27.6 13.2 L 26.9 11.5 L 25.2 10.8 L 26.9 10.1 Z"
              className="asst-think-core xy-orbit-spark"
            />
          </g>
        </svg>
        )}
      </span>

      <span className="asst-think-text">{cleanLabel}</span>

      {elapsedSec >= ELAPSED_SHOW_AFTER_SEC ? (
        <span className="asst-think-elapsed num mono" aria-hidden="true">
          {elapsedSec}s
        </span>
      ) : null}
    </div>
  );
});
