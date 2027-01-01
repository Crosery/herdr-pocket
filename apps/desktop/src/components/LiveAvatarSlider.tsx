import { useCallback, useRef } from "react";

/**
 * Custom Pocket-themed range slider (`role="slider"`, zero native OS range input).
 * Supports pointer drag, keyboard arrow nudging, and double-click to reset to `defaultValue`.
 */
export function LiveAvatarSlider({
  label,
  value,
  min,
  max,
  step = 0.05,
  defaultValue,
  formatValue,
  onChange,
  testId,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  defaultValue: number;
  formatValue?: (v: number) => string;
  onChange: (next: number) => void;
  testId?: string;
}) {
  const trackRef = useRef<HTMLDivElement>(null);

  const clampAndSnap = useCallback(
    (raw: number) => {
      const clamped = Math.max(min, Math.min(max, raw));
      const snapped = Math.round((clamped - min) / step) * step + min;
      return Number(Math.max(min, Math.min(max, snapped)).toFixed(4));
    },
    [max, min, step],
  );

  const updateFromClientX = useCallback(
    (clientX: number) => {
      const rect = trackRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      onChange(clampAndSnap(min + ratio * (max - min)));
    },
    [clampAndSnap, max, min, onChange],
  );

  const pct = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;
  const shown = formatValue ? formatValue(value) : value.toFixed(2);

  return (
    <div className="la-slider-row" data-testid={testId}>
      <div className="la-slider-head">
        <span className="la-slider-label">{label}</span>
        <span className="la-slider-val mono">{shown}</span>
      </div>
      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        aria-valuetext={shown}
        title="拖动调节，双击恢复默认"
        className="la-slider-track"
        onDoubleClick={() => onChange(defaultValue)}
        onPointerDown={(e) => {
          e.preventDefault();
          e.currentTarget.focus({ preventScroll: true });
          try {
            e.currentTarget.setPointerCapture?.(e.pointerId);
          } catch {
            // Synthetic or non-active pointer events cannot be captured; still apply value cleanly.
          }
          updateFromClientX(e.clientX);
        }}
        onPointerMove={(e) => {
          if ((e.buttons & 1) === 1) {
            updateFromClientX(e.clientX);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
            e.preventDefault();
            onChange(clampAndSnap(value - step));
          } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
            e.preventDefault();
            onChange(clampAndSnap(value + step));
          } else if (e.key === "Home") {
            e.preventDefault();
            onChange(min);
          } else if (e.key === "End") {
            e.preventDefault();
            onChange(max);
          } else if (e.key === "0" || e.key === "Backspace") {
            e.preventDefault();
            onChange(defaultValue);
          }
        }}
      >
        <div className="la-slider-fill" style={{ width: `${pct}%` }} />
        <div className="la-slider-thumb" style={{ left: `${pct}%` }} />
      </div>
    </div>
  );
}
