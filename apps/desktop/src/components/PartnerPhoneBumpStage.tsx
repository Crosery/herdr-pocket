import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Radio, RotateCw, Sparkles, UserPlus } from "lucide-react";
import {
  PartnerBumpTimelineController,
  resolvePartnerBumpPhaseMeta,
  type PartnerBumpPhase,
} from "../lib/partnerPhoneBumpModel";
import "../styles/partner-phone-bump.css";

export interface PartnerPhoneBumpStageProps {
  /** Display name shown on the left ("我的手机") contact card. */
  selfName: string;
  /** Optional avatar image URL for the owner handset. */
  selfAvatarSrc?: string;
  /** Optional invited or connected friend name shown on the right handset. */
  peerName?: string;
  /** Optional invited or connected friend avatar image URL. */
  peerAvatarSrc?: string;
  /** True when an active invite link/QR has been created and is ready to hand off. */
  hasInvite?: boolean;
  /** Monotonic trigger key (e.g. invite token, copy counter, accept event) that auto-plays the bump sequence when incremented. */
  triggerKey?: string | number | null;
  /** Compact height variant for narrow phone-in-phone invitation modals. */
  compact?: boolean;
  /** Optional callback invoked when the user clicks the replay/preview button. */
  onReplay?: () => void;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Interactive Atmamis dual-phone near-field contact exchange stage.
 * Renders two sculpted slim phone models with pill earpieces, soft glass sheen,
 * and a pure-GPU 3-stage top-edge light wave & contact card glide animation.
 */
export const PartnerPhoneBumpStage = memo(function PartnerPhoneBumpStage({
  selfName,
  selfAvatarSrc,
  peerName,
  peerAvatarSrc,
  hasInvite = false,
  triggerKey,
  compact = false,
  onReplay,
}: PartnerPhoneBumpStageProps) {
  const [phase, setPhase] = useState<PartnerBumpPhase>("idle");
  const [runId, setRunId] = useState(0);
  const ctrlRef = useRef<PartnerBumpTimelineController | null>(null);
  const lastTriggerKeyRef = useRef<string | number | null | undefined>(undefined);

  if (!ctrlRef.current) {
    ctrlRef.current = new PartnerBumpTimelineController({
      reducedMotion: prefersReducedMotion,
      onPhaseChange: (nextPhase, nextRunId) => {
        setPhase(nextPhase);
        setRunId(nextRunId);
      },
    });
  }

  useEffect(() => {
    return () => {
      ctrlRef.current?.dispose();
      ctrlRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (triggerKey === undefined || triggerKey === null || triggerKey === "") {
      lastTriggerKeyRef.current = triggerKey;
      return;
    }
    if (lastTriggerKeyRef.current === triggerKey) return;
    lastTriggerKeyRef.current = triggerKey;
    ctrlRef.current?.trigger();
  }, [triggerKey]);

  const handleReplay = useCallback(() => {
    ctrlRef.current?.trigger();
    onReplay?.();
  }, [onReplay]);

  const meta = useMemo(
    () => resolvePartnerBumpPhaseMeta({ phase, hasInvite, peerName }),
    [hasInvite, peerName, phase],
  );

  const safeSelfName = (selfName || "").trim() || "我的名片";
  const safePeerName = (peerName || "").trim() || (phase === "connected" ? "新伙伴" : "受邀好友");
  const isConnected = phase === "connected";

  return (
    <div
      className={`partner-bump-stage${compact ? " is-compact" : ""}`}
      data-testid="partner-phone-bump-stage"
      data-phase={phase}
      data-run-id={runId}
    >
      <div className="partner-bump-arena" aria-hidden="true">
        {/* Top contact radial pearlescent glow & concentric ripple rings */}
        <div key={`halo-${runId}`} className="partner-bump-halo-anchor">
          <span className="partner-bump-glow-bloom" />
          <span className="partner-bump-glow-core" />
          <span className="partner-bump-ripple-ring" />
          <span className="partner-bump-ripple-ring is-outer" />
        </div>

        {/* Left handset: Owner Atmamis phone */}
        <div key={`self-${runId}`} className="partner-bump-phone is-self" data-testid="partner-bump-phone-self">
          <div className="partner-bump-screen">
            <span className="partner-bump-earpiece" />
            <span className="partner-bump-glass-sheen" />
            <span className="partner-bump-screen-wash" />
            <div className="partner-bump-card">
              <div className="partner-bump-avatar-ring">
                {selfAvatarSrc ? (
                  <img src={selfAvatarSrc} alt="" draggable={false} />
                ) : (
                  <span className="partner-bump-avatar-placeholder">
                    <Sparkles size={16} />
                  </span>
                )}
              </div>
              <span className="partner-bump-card-name truncate">{safeSelfName}</span>
              <span className="partner-bump-card-tag truncate">
                <Radio size={9} />
                <span>我的名片</span>
              </span>
            </div>
            <span className="partner-bump-brand-mark">Atmamis</span>
          </div>
        </div>

        {/* Flying card bridge capsule during Stage 3 */}
        <span key={`pill-${runId}`} className="partner-bump-transfer-pill">
          <Sparkles size={11} />
          <span>名片交接</span>
        </span>

        {/* Right handset: Invited / connected friend phone */}
        <div key={`peer-${runId}`} className="partner-bump-phone is-peer" data-testid="partner-bump-phone-peer">
          <div className="partner-bump-screen">
            <span className="partner-bump-earpiece" />
            <span className="partner-bump-glass-sheen" />
            <span className="partner-bump-screen-wash" />
            <div className="partner-bump-card">
              <div className="partner-bump-avatar-ring">
                {peerAvatarSrc ? (
                  <img src={peerAvatarSrc} alt="" draggable={false} />
                ) : (
                  <span className="partner-bump-avatar-placeholder">
                    {isConnected ? <Check size={16} /> : <UserPlus size={15} />}
                  </span>
                )}
              </div>
              <span className="partner-bump-card-name truncate">{safePeerName}</span>
              <span className={`partner-bump-card-tag truncate${isConnected ? " is-connected" : ""}`}>
                {isConnected ? <Check size={9} /> : <Sparkles size={9} />}
                <span className="truncate">{meta.peerBadgeText}</span>
              </span>
            </div>
            <span className="partner-bump-brand-mark">Atmamis</span>
          </div>
        </div>
      </div>

      <div className="partner-bump-footer">
        <div className="partner-bump-status" role="status" aria-live="polite" data-testid="partner-bump-status">
          <span className="partner-bump-status-dot" aria-hidden="true" />
          <span className="truncate">{meta.statusLabel}</span>
        </div>
        <button
          type="button"
          className="partner-bump-replay-btn"
          data-testid="partner-bump-replay-btn"
          onClick={handleReplay}
        >
          <RotateCw size={11} aria-hidden="true" />
          <span>{meta.actionLabel}</span>
        </button>
      </div>
    </div>
  );
});
