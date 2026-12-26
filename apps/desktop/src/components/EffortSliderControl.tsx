import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { ChevronRight, Infinity as InfinityIcon } from "lucide-react";
import { formatEffortLabel, formatUserModelDisplayName } from "@herdr-pocket/protocol";

/** Deterministic starlight specks inside the cosmic `∞ 持续` slider track. */
const COSMIC_STARS: ReadonlyArray<{ x: number; y: number; size: number; delay: number; dur: number }> = [
  { x: 8, y: 42, size: 3, delay: 0.0, dur: 2.8 },
  { x: 14, y: 66, size: 2, delay: 0.6, dur: 3.2 },
  { x: 19, y: 34, size: 2.5, delay: 1.1, dur: 2.5 },
  { x: 25, y: 58, size: 2, delay: 0.3, dur: 3.4 },
  { x: 31, y: 28, size: 1.8, delay: 1.5, dur: 2.9 },
  { x: 38, y: 62, size: 2.6, delay: 0.8, dur: 3.1 },
  { x: 44, y: 46, size: 2, delay: 1.9, dur: 2.7 },
  { x: 51, y: 72, size: 2.8, delay: 0.4, dur: 3.3 },
  { x: 56, y: 36, size: 2.2, delay: 1.3, dur: 2.6 },
  { x: 61, y: 64, size: 3.2, delay: 0.2, dur: 3.0 },
  { x: 66, y: 50, size: 2.4, delay: 1.6, dur: 2.8 },
  { x: 71, y: 74, size: 2.2, delay: 0.9, dur: 3.5 },
  { x: 76, y: 32, size: 2.8, delay: 1.2, dur: 2.9 },
  { x: 82, y: 58, size: 2.4, delay: 0.5, dur: 3.1 },
  { x: 86, y: 40, size: 1.8, delay: 1.7, dur: 2.6 },
  { x: 22, y: 74, size: 1.6, delay: 1.0, dur: 3.0 },
  { x: 48, y: 26, size: 1.8, delay: 0.7, dur: 2.7 },
  { x: 68, y: 24, size: 2.0, delay: 1.4, dur: 3.2 },
];

function formatSliderModelSubtitle(modelId?: string): string {
  const raw = (modelId || "").trim();
  if (!raw) return "切换模型";
  return formatUserModelDisplayName(raw, { fallback: "切换模型" });
}

export function EffortSliderControl({
  levels,
  currentLevel,
  disabled,
  compact = false,
  allowReselect = false,
  modelLabel,
  stopTestIdPrefix,
  onSelect,
  onOpenModels,
}: {
  levels: readonly string[];
  currentLevel?: string;
  disabled?: boolean;
  compact?: boolean;
  /** When true (e.g. clicking an effort stop on a browsed non-active harness or stale sync), clicking the visually selected stop still fires `onSelect`. */
  allowReselect?: boolean;
  modelLabel?: string;
  stopTestIdPrefix?: string;
  onSelect: (lvl: string) => void;
  onOpenModels?: () => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [draggingIdx, setDraggingIdx] = useState<number | null>(null);
  const stepLevels = useMemo(
    () => levels.filter((l) => l.toLowerCase() !== "persistent"),
    [levels],
  );
  const hasPersistent = useMemo(
    () => levels.some((l) => l.toLowerCase() === "persistent"),
    [levels],
  );
  const normCurrent = (currentLevel || "").trim().toLowerCase();
  const isPersistent = hasPersistent && normCurrent === "persistent" && draggingIdx === null;
  const rawActiveIdx = stepLevels.findIndex((l) => l.toLowerCase() === normCurrent);
  const committedIdx = rawActiveIdx >= 0 ? rawActiveIdx : -1;
  const displayIdx = draggingIdx ?? committedIdx;
  const hasActiveStep = displayIdx >= 0;
  const activeLvl = isPersistent ? "persistent" : (hasActiveStep ? (stepLevels[displayIdx] ?? "") : "");
  const stepCount = stepLevels.length;
  const thumbRatio = stepCount <= 1 ? 0.5 : Math.max(0, displayIdx) / (stepCount - 1);
  const insetPx = compact ? 14 : 16;
  const thumbLeftCss = `calc(${insetPx}px + (100% - ${insetPx * 2}px) * ${thumbRatio})`;
  const fillWidthCss = hasActiveStep
    ? `min(100%, calc(${insetPx}px + (100% - ${insetPx * 2}px) * ${thumbRatio} + ${insetPx}px))`
    : "0px";

  const idxFromClientX = (clientX: number): number => {
    const el = trackRef.current;
    if (!el || stepCount <= 1) return 0;
    const rect = el.getBoundingClientRect();
    const usable = Math.max(1, rect.width - insetPx * 2);
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left - insetPx) / usable));
    return Math.round(ratio * (stepCount - 1));
  };

  const commitLevelIfChanged = (chosen: string | undefined) => {
    if (!chosen) return;
    if (!allowReselect && normCurrent && chosen.toLowerCase() === normCurrent) return;
    onSelect(chosen);
  };

  const handleTrackPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || stepCount === 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const nextIdx = idxFromClientX(e.clientX);
    setDraggingIdx(nextIdx);
  };

  const handleTrackPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (draggingIdx === null || disabled) return;
    setDraggingIdx(idxFromClientX(e.clientX));
  };

  const handleTrackPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (draggingIdx === null) return;
    const finalIdx = idxFromClientX(e.clientX);
    setDraggingIdx(null);
    commitLevelIfChanged(stepLevels[finalIdx]);
  };

  const titleText = activeLvl ? formatEffortLabel(activeLvl, true) : "默认";

  return (
    <div className={`effort-slider-card${compact ? " is-compact" : ""}${isPersistent ? " is-persistent" : ""}`}>
      {!compact ? (
        <button
          type="button"
          className="effort-slider-head"
          data-testid="effort-slider-model-switch"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onOpenModels?.()}
        >
          <span className={`effort-slider-title${isPersistent ? " is-persistent" : ""}`}>
            {titleText}
          </span>
          <span className="effort-slider-sub mono truncate">
            <span>{formatSliderModelSubtitle(modelLabel)}</span>
            {onOpenModels ? <ChevronRight size={12} aria-hidden="true" /> : null}
          </span>
        </button>
      ) : (
        <div className="effort-slider-compact-head">
          <span className="effort-slider-compact-k">思考强度</span>
          <span className={`effort-slider-compact-v${isPersistent ? " is-persistent" : ""}`}>
            {titleText}
          </span>
        </div>
      )}

      <div className="effort-slider-controls">
        {isPersistent ? (
          <div
            ref={trackRef}
            className="effort-slider-track is-cosmic"
            role="slider"
            tabIndex={0}
            aria-label="思考强度滑条（当前持续模式）"
            aria-valuetext="持续"
            data-testid="effort-slider-track"
            onPointerDown={handleTrackPointerDown}
            onPointerMove={handleTrackPointerMove}
            onPointerUp={handleTrackPointerUp}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" && stepLevels.length > 0) {
                e.preventDefault();
                onSelect(stepLevels[stepLevels.length - 1]!);
              }
            }}
          >
            <div className="effort-cosmic-stars" aria-hidden="true">
              {COSMIC_STARS.map((star, si) => (
                <span
                  key={si}
                  className="effort-cosmic-star"
                  style={{
                    left: `${star.x}%`,
                    top: `${star.y}%`,
                    width: star.size,
                    height: star.size,
                    animationDelay: `${star.delay}s`,
                    animationDuration: `${star.dur}s`,
                  }}
                />
              ))}
            </div>
            <span className="effort-slider-thumb is-cosmic-thumb" aria-hidden="true">
              <InfinityIcon size={15} />
            </span>
          </div>
        ) : (
          <>
            <div
              ref={trackRef}
              className="effort-slider-track"
              role="slider"
              tabIndex={0}
              aria-label="思考强度滑条"
              aria-valuemin={0}
              aria-valuemax={Math.max(0, stepCount - 1)}
              aria-valuenow={hasActiveStep ? displayIdx : undefined}
              aria-valuetext={titleText}
              data-testid="effort-slider-track"
              onPointerDown={handleTrackPointerDown}
              onPointerMove={handleTrackPointerMove}
              onPointerUp={handleTrackPointerUp}
              onKeyDown={(e) => {
                if (disabled || stepCount === 0) return;
                if (e.key === "ArrowLeft") {
                  if (!hasActiveStep) {
                    e.preventDefault();
                    onSelect(stepLevels[0]!);
                  } else if (displayIdx > 0) {
                    e.preventDefault();
                    onSelect(stepLevels[displayIdx - 1]!);
                  }
                } else if (e.key === "ArrowRight") {
                  e.preventDefault();
                  if (!hasActiveStep) onSelect(stepLevels[0]!);
                  else if (displayIdx < stepCount - 1) onSelect(stepLevels[displayIdx + 1]!);
                  else if (hasPersistent) onSelect("persistent");
                }
              }}
            >
              <div
                className="effort-slider-fill"
                style={{ width: fillWidthCss }}
              />
              <div className="effort-slider-dots" aria-hidden="true">
                {stepLevels.map((lvl, idx) => (
                  <button
                    key={lvl}
                    type="button"
                    tabIndex={-1}
                    className={`effort-slider-dot${hasActiveStep && idx <= displayIdx ? " is-passed" : ""}${hasActiveStep && idx === displayIdx ? " is-current" : ""}`}
                    title={formatEffortLabel(lvl)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!disabled) commitLevelIfChanged(lvl);
                    }}
                  />
                ))}
              </div>
              {hasActiveStep ? (
                <span
                  className="effort-slider-thumb"
                  style={{ left: thumbLeftCss }}
                  aria-hidden="true"
                />
              ) : null}
            </div>

            {hasPersistent ? (
              <button
                type="button"
                disabled={disabled}
                className="effort-persistent-orb"
                data-testid="effort-persistent-orb"
                aria-label="切换到持续思考模式"
                title="持续模式（∞）"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => commitLevelIfChanged("persistent")}
              >
                <InfinityIcon size={15} />
              </button>
            ) : null}
          </>
        )}
      </div>

      {!isPersistent && stepLevels.length > 1 ? (
        <div className="effort-slider-stops" role="group" aria-label="思考等级刻度">
          {stepLevels.map((lvl, idx) => {
            const on = hasActiveStep && idx === displayIdx;
            return (
              <button
                key={lvl}
                type="button"
                disabled={disabled}
                data-testid={stopTestIdPrefix ? `${stopTestIdPrefix}-${lvl || "default"}` : undefined}
                className={`effort-slider-stop${on ? " is-active" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => commitLevelIfChanged(lvl)}
              >
                {formatEffortLabel(lvl, true)}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
