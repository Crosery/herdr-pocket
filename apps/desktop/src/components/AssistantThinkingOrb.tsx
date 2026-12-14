import { memo } from "react";

const DEFAULT_THINKING_LABEL = "正在想…";

/**
 * Grok / ChatGPT Dot inspired fluid thinking indicator:
 * - Multi-layered luminous breathing orb with rotating orbital ring and orbiting micro-particles
 * - Liquid gradient shimmer sweeping smoothly across the live thinking phrase
 * - Staggered spring-bounce trailing dots (`•••`)
 *
 * Pure GPU-composited CSS animations; respects `prefers-reduced-motion` and idle/blurred calm states.
 */
export const AssistantThinkingOrb = memo(function AssistantThinkingOrb({
  label,
  compact = false,
}: {
  label?: string | null;
  compact?: boolean;
}) {
  const displayLabel = label?.trim() || DEFAULT_THINKING_LABEL;
  return (
    <div
      className={`asst-think-pill${compact ? " is-compact" : ""}`}
      role="status"
      aria-live="polite"
      data-testid="assistant-thinking-orb"
    >
      <span className="asst-think-orb" aria-hidden="true">
        <span className="asst-think-aura" />
        <span className="asst-think-ring" />
        <span className="asst-think-orbit">
          <span className="asst-think-spark s1" />
          <span className="asst-think-spark s2" />
          <span className="asst-think-spark s3" />
        </span>
        <span className="asst-think-core" />
      </span>

      <span className="asst-think-text">{displayLabel}</span>

      <span className="asst-think-dots" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
    </div>
  );
});
