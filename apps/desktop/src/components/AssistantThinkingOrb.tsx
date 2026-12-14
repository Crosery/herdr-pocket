import { memo, useEffect, useId, useState } from "react";

const DEFAULT_THINKING_LABEL = "正在思考";
const TERSE_THINKING_LABELS = new Set(["在想", "正在想"]);
const ELAPSED_SHOW_AFTER_SEC = 3;
const ELAPSED_TICK_MS = 1000;

/**
 * Grok Bot (`grokbot-animation-anatomy`) + ChatGPT-o3 inspired borderless thinking indicator:
 * - Zero boxy outer capsule border or bouncing `•••` dots
 * - Living 26px Grok-Bot monochrome studio sphere with organic breathing head-tilt,
 *   spherical pseudo-3D glancing & naturally blinking pill eyes, and a whisper-thin
 *   tilted orbital slash ring + orbiting spark
 * - Silky ChatGPT-o3 diagonal light-sweep shimmer across the live phrase + subtle elapsed seconds
 *
 * Pure GPU-composited CSS animations; respects `prefers-reduced-motion` and every idle/blurred pause state.
 */
export const AssistantThinkingOrb = memo(function AssistantThinkingOrb({
  label,
  compact = false,
}: {
  label?: string | null;
  compact?: boolean;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const rawLabel = (label ?? "").trim().replace(/[…\.]+$/, "");
  const cleanLabel =
    !rawLabel || TERSE_THINKING_LABELS.has(rawLabel) ? DEFAULT_THINKING_LABEL : rawLabel;
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    setElapsedSec(0);
    const id = window.setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, ELAPSED_TICK_MS);
    return () => window.clearInterval(id);
  }, [cleanLabel]);

  const bodyGradId = `grok-body-${uid}`;
  const rimGradId = `grok-rim-${uid}`;

  return (
    <div
      className={`asst-think-pill${compact ? " is-compact" : ""}`}
      role="status"
      aria-live="polite"
      data-testid="assistant-thinking-orb"
    >
      <span className="asst-think-orb" aria-hidden="true">
        <span className="asst-think-aura" />
        <svg className="asst-think-svg" viewBox="0 0 32 32" width="26" height="26">
          <defs>
            <radialGradient id={bodyGradId} cx="34%" cy="28%" r="72%">
              <stop offset="0%" className="asst-grok-stop-hi" />
              <stop offset="56%" className="asst-grok-stop-mid" />
              <stop offset="100%" className="asst-grok-stop-lo" />
            </radialGradient>
            <linearGradient id={rimGradId} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" className="asst-grok-rim-a" />
              <stop offset="100%" className="asst-grok-rim-b" />
            </linearGradient>
          </defs>

          {/* Back half of Grok tilted orbital slash ring */}
          <g className="asst-think-ring">
            <ellipse
              cx="16"
              cy="16"
              rx="13.2"
              ry="4.8"
              transform="rotate(-24 16 16)"
              className="asst-think-track"
              stroke={`url(#${rimGradId})`}
            />
          </g>

          {/* Living Grok-Bot 3D spherical body + Rodrigues-style glancing & blinking pill eyes */}
          <g className="asst-grok-head">
            <circle cx="16" cy="16" r="9.4" fill={`url(#${bodyGradId})`} className="asst-grok-sphere" />
            <ellipse cx="13.2" cy="11.4" rx="3.2" ry="1.6" transform="rotate(-24 13.2 11.4)" className="asst-grok-glint" />
            <g className="asst-grok-gaze">
              <g className="asst-grok-blink">
                <rect x="11.65" y="13.45" width="2.3" height="4.5" rx="1.15" className="asst-grok-eye is-left" />
                <rect x="17.85" y="13.45" width="2.3" height="4.5" rx="1.15" className="asst-grok-eye is-right" />
              </g>
            </g>
          </g>

          {/* Single crisp photon spark gliding along the Grok orbital slash */}
          <g className="asst-think-orbit">
            <circle cx="28.2" cy="11.2" r="1.55" className="asst-think-core" />
          </g>
        </svg>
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
