import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Copy, Download, ExternalLink, Eye, FolderOpen, Image as ImageIcon, RotateCw, X, ZoomIn, ZoomOut } from "lucide-react";
import { copyToClipboard, detectPlatform } from "../lib/bridge";
import { revealInFolderShortLabel } from "../lib/localFileActions";
import { overlayStore, useToast } from "./PocketUI";
import {
  canPan,
  clampPan,
  fitScale,
  formatZoomPercent,
  lightboxKeyAction,
  lightboxMeta,
  stepZoom,
  toggleZoomTarget,
  wheelZoom,
  wrapIndex,
  zoomAround,
  type Point,
  type Size,
  type ViewState,
} from "../lib/lightboxZoom";

export interface LightboxItem {
  id: string;
  name: string;
  /** Optional full file path displayed in the top bar (clickable to copy). */
  fullPath?: string;
  /** Image URL: makes the item zoomable and pannable. */
  imageSrc?: string;
  /** Human-readable size, e.g. `736 KB`. */
  sizeLabel?: string;
  /** Header icon for non-image items. */
  icon?: ReactNode;
  /** Non-image preview (video, audio, PDF, text), rendered centred on the stage. */
  content?: ReactNode;
  /** Optional handler for "外部打开" (OS default app). */
  onOpenExternal?: () => void;
  /** Optional handler for "在访达中显示" / platform folder reveal. */
  onRevealInFolder?: () => void;
  /** Optional handler to open the media in a full built-in viewer tab. */
  onOpenInTab?: () => void;
}

const FOCUSABLE = 'button:not([disabled]), [href], iframe, video, audio, [tabindex]:not([tabindex="-1"])';
/** Clockwise step per click for lightbox image rotation (matches mobile `MOBILE_LIGHTBOX_ROTATION_STEP_DEG`). */
const LIGHTBOX_ROTATION_STEP_DEG = 90;
const LIGHTBOX_FULL_ROTATION_DEG = 360;

async function imageSrcToPngBlob(src: string): Promise<Blob> {
  const res = await fetch(src);
  const blob = await res.blob();
  if (blob.type === "image/png") return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas unavailable");
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("encode failed"))), "image/png");
  });
}

/**
 * Full-window media viewer shared by attachment previews: frosted theater scrim, minimal top bar
 * (name, size, dimensions, `i / N`), floating glass zoom dock, wheel / pinch zoom around the
 * pointer, drag-to-pan, double-click 适应 ↔ 原尺寸, ←/→ between items, and copy / save actions.
 */
export function PocketLightbox({
  items,
  index,
  onIndexChange,
  onClose,
}: {
  items: readonly LightboxItem[];
  index: number;
  onIndexChange?: (next: number) => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const count = items.length;
  const current = items[wrapIndex(index, count)];
  const imageSrc = current?.imageSrc;
  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [stage, setStage] = useState<Size>({ w: 0, h: 0 });
  const [natural, setNatural] = useState<Size | null>(null);
  const [mode, setMode] = useState<"fit" | "manual">("fit");
  const [view, setView] = useState<ViewState>({ scale: 1, x: 0, y: 0 });
  const [rotationDeg, setRotationDeg] = useState(0);
  const [animate, setAnimate] = useState(true);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ id: number; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);

  const quarterTurn = rotationDeg % 180 !== 0;
  const effectiveNatural: Size | null = natural
    ? quarterTurn
      ? { w: natural.h, h: natural.w }
      : natural
    : null;
  const fit = effectiveNatural ? fitScale(effectiveNatural, stage) : 1;
  const shown: ViewState = mode === "fit" ? { scale: fit, x: 0, y: 0 } : view;
  const pannable = Boolean(effectiveNatural) && canPan(shown.scale, effectiveNatural ?? { w: 0, h: 0 }, stage);

  const live = useRef({ shown, fit, natural: effectiveNatural, stage });
  live.current = { shown, fit, natural: effectiveNatural, stage };

  const syncNaturalFromElement = useCallback((el: HTMLImageElement | null) => {
    if (!el || !el.complete || el.naturalWidth <= 0 || el.naturalHeight <= 0) return false;
    const w = el.naturalWidth;
    const h = el.naturalHeight;
    setNatural((prev) => (prev && prev.w === w && prev.h === h ? prev : { w, h }));
    return true;
  }, []);

  // A new item starts fitted. Hydrate synchronously before paint when the image is already
  // cached/decoded so a post-paint effect never clobbers `onLoad` or leaves controls disabled.
  useLayoutEffect(() => {
    let cancelled = false;
    const el = imageSrc ? imgRef.current : null;
    if (!syncNaturalFromElement(el)) {
      setNatural(null);
      if (el && typeof el.decode === "function") {
        void el
          .decode()
          .then(() => {
            if (!cancelled && imgRef.current === el) syncNaturalFromElement(el);
          })
          .catch(() => {});
      }
    }
    setMode("fit");
    setView({ scale: 1, x: 0, y: 0 });
    setRotationDeg(0);
    return () => {
      cancelled = true;
    };
  }, [current?.id, imageSrc, syncNaturalFromElement]);

  useEffect(() => {
    overlayStore.set((p) => ({ open: p.open + 1 }));
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Focus the dialog itself, not a button, so no focus ring flashes on open.
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
      prev?.focus({ preventScroll: true });
    };
  }, []);

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setStage({ w: el.clientWidth, h: el.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const applyScale = useCallback((nextScale: number, anchor: Point = { x: 0, y: 0 }, smooth = true) => {
    const { shown: base, fit: fitNow, natural: nat, stage: st } = live.current;
    if (!nat) return;
    setAnimate(smooth);
    if (Math.abs(nextScale - fitNow) < 0.001) {
      setMode("fit");
      return;
    }
    setView(clampPan(zoomAround(base, nextScale, anchor), nat, st));
    setMode("manual");
  }, []);

  const go = useCallback(
    (dir: 1 | -1) => {
      if (count < 2 || !onIndexChange) return;
      onIndexChange(wrapIndex(index + dir, count));
    },
    [count, index, onIndexChange],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab") {
        const root = dialogRef.current;
        if (!root) return;
        const nodes = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((n) => n.offsetParent !== null);
        if (!nodes.length) return;
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        const active = document.activeElement;
        if (e.shiftKey && (active === first || active === root)) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first?.focus();
        }
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      const action = lightboxKeyAction(e.key, { meta: e.metaKey, ctrl: e.ctrlKey, alt: e.altKey });
      if (!action) return;
      const { shown: s, fit: f, natural: nat } = live.current;
      if (!nat && action !== "close" && action !== "prev" && action !== "next") return;
      e.preventDefault();
      e.stopPropagation();
      if (action === "close") onClose();
      else if (action === "prev") go(-1);
      else if (action === "next") go(1);
      else if (action === "zoomIn") applyScale(stepZoom(s.scale, 1));
      else if (action === "zoomOut") applyScale(stepZoom(s.scale, -1));
      else if (action === "fit") applyScale(f);
      else if (action === "actual") applyScale(1);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [applyScale, go, onClose]);

  // Native listener: React registers wheel as passive, which cannot stop the page from scrolling.
  useEffect(() => {
    const el = stageRef.current;
    if (!el || !imageSrc) return;
    const onWheel = (e: WheelEvent) => {
      if (!live.current.natural) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const anchor = { x: e.clientX - (rect.left + rect.width / 2), y: e.clientY - (rect.top + rect.height / 2) };
      applyScale(wheelZoom(live.current.shown.scale, e.deltaY, e.ctrlKey, e.deltaMode), anchor, false);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [applyScale, imageSrc]);

  const anchorOf = (clientX: number, clientY: number): Point => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: clientX - (rect.left + rect.width / 2), y: clientY - (rect.top + rect.height / 2) };
  };

  const copyImage = async () => {
    if (!imageSrc) return;
    try {
      if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) throw new Error("unsupported");
      // Passing the promise keeps WebKit's user-gesture requirement satisfied.
      await navigator.clipboard.write([new ClipboardItem({ "image/png": imageSrcToPngBlob(imageSrc) })]);
      toast("已复制图片");
    } catch {
      toast("当前环境无法复制图片，可以改用保存", true);
    }
  };

  const saveImage = () => {
    if (!imageSrc || !current) return;
    const a = document.createElement("a");
    a.href = imageSrc;
    a.download = current.name || "image.png";
    a.rel = "noopener";
    a.click();
  };

  if (!current) return null;
  const meta = lightboxMeta({ size: current.sizeLabel, natural, index, count });
  const imgStyle = natural
    ? ({
        width: natural.w,
        height: natural.h,
        transform: `translate(-50%, -50%) translate3d(${shown.x}px, ${shown.y}px, 0) scale(${shown.scale}) rotate(${rotationDeg}deg)`,
        "--lb-scale": String(shown.scale),
      } as CSSProperties)
    : undefined;

  return createPortal(
    <div
      ref={dialogRef}
      className="pk-lb"
      role="dialog"
      aria-modal="true"
      aria-label={`预览 ${current.name}`}
      tabIndex={-1}
    >
      <div className="pk-lb-scrim" aria-hidden="true" onMouseDown={onClose} />

      <div className="pk-lb-top">
        <div className="pk-lb-title">
          <span className="pk-lb-title-ic" aria-hidden="true">
            {imageSrc ? <ImageIcon size={14} /> : (current.icon ?? <ImageIcon size={14} />)}
          </span>
          <span className="pk-lb-name truncate" title={current.fullPath || current.name}>
            {current.name}
          </span>
          {current.fullPath ? (
            <button
              type="button"
              className="pk-lb-path mono truncate"
              data-testid="lightbox-full-path"
              title={`点击复制完整路径：${current.fullPath}`}
              onClick={() => {
                void copyToClipboard(current.fullPath!).then((ok) =>
                  toast(ok ? "完整路径已复制" : "复制路径失败", !ok),
                );
              }}
            >
              {current.fullPath}
            </button>
          ) : null}
          {meta ? <span className="pk-lb-meta num">{meta}</span> : null}
        </div>
        {current.onOpenInTab || current.onOpenExternal || current.onRevealInFolder ? (
          <div className="pk-lb-top-actions">
            {current.onOpenInTab ? (
              <button
                type="button"
                className="pk-lb-pill-btn"
                data-testid="lightbox-open-tab-btn"
                title="在内置预览页打开"
                onClick={() => {
                  onClose();
                  current.onOpenInTab?.();
                }}
              >
                <Eye size={13} />
                <span>内置打开</span>
              </button>
            ) : null}
            {current.onOpenExternal ? (
              <button
                type="button"
                className="pk-lb-pill-btn"
                data-testid="lightbox-open-external-btn"
                title="外部打开（系统默认应用）"
                onClick={() => current.onOpenExternal?.()}
              >
                <ExternalLink size={13} />
                <span>外部打开</span>
              </button>
            ) : null}
            {current.onRevealInFolder ? (
              <button
                type="button"
                className="pk-lb-pill-btn"
                data-testid="lightbox-reveal-finder-btn"
                title={current.fullPath ? `${revealInFolderShortLabel(detectPlatform())}（${current.fullPath}）` : revealInFolderShortLabel(detectPlatform())}
                onClick={() => current.onRevealInFolder?.()}
              >
                <FolderOpen size={13} />
                <span>{revealInFolderShortLabel(detectPlatform())}</span>
              </button>
            ) : null}
          </div>
        ) : null}
        <button type="button" className="pk-lb-btn pk-lb-close" aria-label="关闭预览" title="关闭（Esc）" onClick={onClose}>
          <X size={16} />
        </button>
      </div>

      <div
        ref={stageRef}
        className={`pk-lb-stage${imageSrc ? " is-image" : ""}${pannable ? " can-pan" : ""}${dragging ? " is-dragging" : ""}`}
        onClick={(e) => {
          if (e.target !== e.currentTarget || dragRef.current?.moved) return;
          // Pointer capture retargets clicks on the image to the stage: only empty space closes.
          const r = imgRef.current?.getBoundingClientRect();
          if (r && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return;
          onClose();
        }}
        onPointerDown={(e) => {
          if (!pannable || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          dragRef.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: shown.x, oy: shown.y, moved: false };
          setDragging(true);
          setAnimate(false);
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (!d || d.id !== e.pointerId || !effectiveNatural) return;
          const dx = e.clientX - d.sx;
          const dy = e.clientY - d.sy;
          if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
          setMode("manual");
          setView(clampPan({ scale: shown.scale, x: d.ox + dx, y: d.oy + dy }, effectiveNatural, stage));
        }}
        onPointerUp={(e) => {
          const d = dragRef.current;
          if (!d || d.id !== e.pointerId) return;
          setDragging(false);
          // Keep `moved` until the click that follows this pointerup has been seen.
          window.setTimeout(() => {
            if (dragRef.current === d) dragRef.current = null;
          }, 0);
        }}
        onPointerCancel={() => {
          dragRef.current = null;
          setDragging(false);
        }}
      >
        {imageSrc ? (
          <img
            ref={imgRef}
            key={current.id}
            className={`pk-lb-img${natural ? " is-ready" : ""}${animate && !dragging ? " is-smooth" : ""}`}
            data-rotation={rotationDeg}
            src={imageSrc}
            alt={current.name}
            draggable={false}
            style={imgStyle}
            onLoad={(e) => {
              syncNaturalFromElement(e.currentTarget);
            }}
            onDoubleClick={(e) => {
              e.preventDefault();
              applyScale(toggleZoomTarget(shown.scale, fit), anchorOf(e.clientX, e.clientY));
            }}
          />
        ) : (
          <div className="pk-lb-content" onClick={(e) => e.stopPropagation()}>
            {current.content}
          </div>
        )}
      </div>

      {count > 1 && onIndexChange ? (
        <>
          <button type="button" className="pk-lb-btn pk-lb-nav prev" aria-label="上一个" title="上一个（←）" onClick={() => go(-1)}>
            <ChevronLeft size={20} />
          </button>
          <button type="button" className="pk-lb-btn pk-lb-nav next" aria-label="下一个" title="下一个（→）" onClick={() => go(1)}>
            <ChevronRight size={20} />
          </button>
        </>
      ) : null}

      {imageSrc ? (
        <div className="pk-lb-dock" role="toolbar" aria-label="图片缩放与操作">
          <button
            type="button"
            className="pk-lb-btn"
            aria-label="缩小"
            title="缩小（-）"
            disabled={!natural}
            onClick={() => applyScale(stepZoom(shown.scale, -1))}
          >
            <ZoomOut size={16} />
          </button>
          <span className="pk-lb-pct num" aria-live="polite">
            {formatZoomPercent(shown.scale)}
          </span>
          <button
            type="button"
            className="pk-lb-btn"
            aria-label="放大"
            title="放大（+）"
            disabled={!natural}
            onClick={() => applyScale(stepZoom(shown.scale, 1))}
          >
            <ZoomIn size={16} />
          </button>
          <span className="pk-lb-sep" aria-hidden="true" />
          <button
            type="button"
            className={`pk-lb-seg${mode === "fit" ? " on" : ""}`}
            aria-pressed={mode === "fit"}
            title="适应窗口（0）"
            disabled={!natural}
            onClick={() => applyScale(fit)}
          >
            适应
          </button>
          <button
            type="button"
            className={`pk-lb-seg${Math.abs(shown.scale - 1) < 0.001 ? " on" : ""}`}
            aria-pressed={Math.abs(shown.scale - 1) < 0.001}
            title="原尺寸 100%（1）"
            disabled={!natural}
            onClick={() => applyScale(1)}
          >
            原尺寸
          </button>
          <span className="pk-lb-sep" aria-hidden="true" />
          <button
            type="button"
            className="pk-lb-btn"
            aria-label="顺时针旋转 90 度"
            title="顺时针旋转 90°"
            disabled={!natural}
            onClick={() => {
              setAnimate(true);
              setRotationDeg((deg) => (deg + LIGHTBOX_ROTATION_STEP_DEG) % LIGHTBOX_FULL_ROTATION_DEG);
              setMode("fit");
              setView({ scale: 1, x: 0, y: 0 });
            }}
          >
            <RotateCw size={15} />
          </button>
          <button type="button" className="pk-lb-btn" aria-label="复制图片" title="复制图片" onClick={() => void copyImage()}>
            <Copy size={15} />
          </button>
          <button type="button" className="pk-lb-btn" aria-label="保存图片" title="保存图片" onClick={saveImage}>
            <Download size={15} />
          </button>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
