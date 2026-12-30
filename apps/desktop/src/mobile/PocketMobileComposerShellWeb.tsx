/**
 * H5 / HarmonyOS mobile composer shell & keyboard-sync helper.
 * Mirrors `apps/mobile/src/components/PocketMobileComposerShell.tsx` with `visualViewport`
 * keyboard height tracking, downward-swipe keyboard dismissal, quiet single-line progress
 * capsule, and collision-avoiding floating overlay placement.
 */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";

export const WEB_COMPOSER_IME_THRESHOLD_PX = 120;
export const WEB_COMPOSER_SWIPE_DISMISS_DY_PX = 28;
export const WEB_COMPOSER_COLLISION_CLEARANCE_PX = 8;

export interface WebUiRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface WebKeyboardSyncState {
  readonly keyboardOpen: boolean;
  readonly keyboardHeight: number;
  readonly companionProgress: number;
  readonly hideBottomNav: boolean;
  readonly auxiliaryCollapsed: boolean;
}

export function computeWebComposerKeyboardSync(input: {
  readonly layoutHeight: number;
  readonly visualHeight: number;
  readonly targetImeHeight?: number;
}): WebKeyboardSyncState {
  const layoutH = Number.isFinite(input.layoutHeight) && input.layoutHeight > 0 ? input.layoutHeight : 800;
  const visualH = Number.isFinite(input.visualHeight) && input.visualHeight > 0 ? input.visualHeight : layoutH;
  const keyboardHeight = Math.max(0, Math.round(layoutH - visualH));
  const keyboardOpen = keyboardHeight >= WEB_COMPOSER_IME_THRESHOLD_PX;
  const targetH = Math.max(WEB_COMPOSER_IME_THRESHOLD_PX, input.targetImeHeight ?? 280);
  const progress = Math.max(0, Math.min(1, 1 - keyboardHeight / targetH));
  return {
    keyboardOpen,
    keyboardHeight,
    companionProgress: Math.round(progress * 1000) / 1000,
    hideBottomNav: keyboardOpen,
    auxiliaryCollapsed: keyboardOpen && progress <= 0.15,
  };
}

export function solveWebFloatingRectAvoidance(input: {
  readonly viewportHeight: number;
  readonly overlayHeight: number;
  readonly preferredAnchor: "top" | "bottom";
  readonly safeTop?: number;
  readonly safeBottom?: number;
  readonly reservedRects: readonly WebUiRect[];
}): { readonly top: number; readonly displaced: boolean; readonly fitsViewport: boolean } {
  const vh = Number.isFinite(input.viewportHeight) && input.viewportHeight > 0 ? input.viewportHeight : 800;
  const h = Math.max(1, input.overlayHeight);
  const clear = WEB_COMPOSER_COLLISION_CLEARANCE_PX;
  const minTop = Math.max(0, Math.min(vh - h, (input.safeTop ?? 0) + clear));
  const maxTop = Math.max(minTop, Math.min(vh - h, vh - (input.safeBottom ?? 0) - clear - h));
  const preferred = input.preferredAnchor === "bottom" ? maxTop : minTop;

  const forbidden: Array<[number, number]> = [];
  for (const r of input.reservedRects) {
    if (!r || r.height <= 0 || r.width <= 0) continue;
    const lo = r.y - h - clear;
    const hi = r.y + r.height + clear;
    if (hi > minTop && lo < maxTop) forbidden.push([lo, hi]);
  }
  forbidden.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const seg of forbidden) {
    const prev = merged[merged.length - 1];
    if (!prev || seg[0] > prev[1]) merged.push([...seg]);
    else if (seg[1] > prev[1]) prev[1] = seg[1];
  }
  const free: Array<[number, number]> = [];
  let cursor = minTop;
  for (const [lo, hi] of merged) {
    if (lo >= cursor) free.push([cursor, Math.min(lo, maxTop)]);
    if (hi > cursor) cursor = hi;
  }
  if (cursor <= maxTop) free.push([cursor, maxTop]);

  let chosen = preferred;
  if (free.length > 0) {
    let bestDist = Number.POSITIVE_INFINITY;
    for (const [lo, hi] of free) {
      const cand = Math.max(lo, Math.min(hi, preferred));
      const dist = Math.abs(cand - preferred);
      if (dist < bestDist) {
        bestDist = dist;
        chosen = cand;
      }
    }
  }
  const top = Math.round(chosen);
  return {
    top,
    displaced: Math.abs(top - preferred) > 1,
    fitsViewport: top >= 0 && top + h <= vh + 1,
  };
}

/** Tracks mobile browser / HarmonyOS WebView soft keyboard height via `visualViewport`. */
export function useWebMobileKeyboardSync(): WebKeyboardSyncState {
  const [state, setState] = useState<WebKeyboardSyncState>({
    keyboardOpen: false,
    keyboardHeight: 0,
    companionProgress: 1,
    hideBottomNav: false,
    auxiliaryCollapsed: false,
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      const next = computeWebComposerKeyboardSync({
        layoutHeight: window.innerHeight,
        visualHeight: vv.height,
      });
      setState((prev) =>
        prev.keyboardOpen === next.keyboardOpen && prev.keyboardHeight === next.keyboardHeight ? prev : next,
      );
    };
    update();
    vv.addEventListener("resize", update);
    return () => vv.removeEventListener("resize", update);
  }, []);

  return state;
}

/** Quiet single-line progress capsule for H5 / HarmonyOS mobile chat surfaces. */
export const WebQuietProgressCapsule = memo(function WebQuietProgressCapsule({
  visible,
  label,
  detail,
}: {
  visible: boolean;
  label: string;
  detail?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!visible || !label.trim()) return null;
  const hasDetail = Boolean(detail?.trim());
  return (
    <div
      data-testid="web-quiet-progress-capsule"
      style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4, padding: "4px 12px" }}
    >
      <button
        type="button"
        aria-expanded={hasDetail ? expanded : undefined}
        onClick={hasDetail ? () => setExpanded((v) => !v) : undefined}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 7,
          minHeight: 30,
          maxWidth: "100%",
          padding: "0 12px",
          borderRadius: 999,
          border: "1px solid var(--divider)",
          background: "var(--surface)",
          color: "var(--ink)",
          fontSize: 12,
          fontWeight: 600,
          cursor: hasDetail ? "pointer" : "default",
        }}
      >
        <span style={{ width: 6, height: 6, borderRadius: 3, background: "var(--primary)", flexShrink: 0 }} aria-hidden="true" />
        <span className="truncate">{label}</span>
        {hasDetail ? (
          <ChevronRight
            size={13}
            style={{
              flexShrink: 0,
              color: "var(--faint)",
              transform: expanded ? "rotate(90deg)" : "rotate(0deg)",
              transition: "transform 160ms ease",
            }}
          />
        ) : null}
      </button>
      {expanded && hasDetail ? (
        <div
          style={{
            maxWidth: "100%",
            padding: "6px 10px",
            borderRadius: 10,
            background: "var(--surface-2)",
            border: "1px solid var(--divider)",
            color: "var(--muted)",
            fontSize: 12,
          }}
        >
          {detail}
        </div>
      ) : null}
    </div>
  );
});

/** Wraps mobile web composer with swipe-down keyboard dismiss and keyboard-state CSS attribute. */
export const PocketMobileComposerShellWeb = memo(function PocketMobileComposerShellWeb({
  progressLabel,
  progressDetail,
  children,
}: {
  progressLabel?: string | null;
  progressDetail?: string | null;
  children: ReactNode;
}) {
  const kb = useWebMobileKeyboardSync();
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  return (
    <div
      data-testid="pocket-mobile-composer-shell-web"
      data-kb-open={kb.keyboardOpen ? "true" : "false"}
      data-aux-collapsed={kb.auxiliaryCollapsed ? "true" : "false"}
      onTouchStart={(e) => {
        const t = e.touches[0];
        if (t) touchStartRef.current = { x: t.clientX, y: t.clientY };
      }}
      onTouchEnd={(e) => {
        const start = touchStartRef.current;
        touchStartRef.current = null;
        const t = e.changedTouches[0];
        if (!start || !t) return;
        const dy = t.clientY - start.y;
        const dx = Math.abs(t.clientX - start.x);
        if (dy >= WEB_COMPOSER_SWIPE_DISMISS_DY_PX && dy > dx * 1.25 && typeof document !== "undefined") {
          const active = document.activeElement as HTMLElement | null;
          active?.blur?.();
        }
      }}
      style={{ flexShrink: 0 }}
    >
      {progressLabel ? <WebQuietProgressCapsule visible label={progressLabel} detail={progressDetail ?? undefined} /> : null}
      {children}
    </div>
  );
});
