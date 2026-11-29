import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, FileText, Folder, Image as ImageIcon, Play, X } from "lucide-react";
import { overlayStore } from "../components/PocketUI";
import { PocketAudioPlayer, PocketVideoPlayer } from "./PocketMediaPlayer";
import {
  KIND_TEXT_ZH,
  formatDropBytes,
  kindBadge,
  looksBinary,
  type StagedAttachment,
} from "../lib/dropPreview";
import { extractAttachmentPlaceholderNumber } from "../lib/chatImages";

const TEXT_PREVIEW_BYTES = 64 * 1024;

function useOverflowControls(count: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  const sync = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    setEdges({
      left: el.scrollLeft > 4,
      right: el.scrollLeft + el.clientWidth < el.scrollWidth - 4,
    });
  }, []);

  useEffect(() => {
    sync();
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [count, sync]);

  const page = (dir: -1 | 1) => {
    const el = ref.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(180, el.clientWidth * 0.7), behavior: "smooth" });
  };

  return { ref, ...edges, sync, page };
}

function DropLightbox({ item, onClose }: { item: StagedAttachment; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const [textState, setTextState] = useState<{ status: "loading" | "ready" | "binary"; text: string }>({
    status: "loading",
    text: "",
  });

  useEffect(() => {
    overlayStore.set((p) => ({ open: p.open + 1 }));
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
      prev?.focus();
    };
  }, [onClose]);

  useEffect(() => {
    if (item.kind !== "text" || !item.file) return;
    let alive = true;
    setTextState({ status: "loading", text: "" });
    void item.file
      .slice(0, TEXT_PREVIEW_BYTES)
      .text()
      .then((sample) => {
        if (!alive) return;
        if (looksBinary(sample)) setTextState({ status: "binary", text: "" });
        else setTextState({ status: "ready", text: sample });
      })
      .catch(() => {
        if (alive) setTextState({ status: "binary", text: "" });
      });
    return () => {
      alive = false;
    };
  }, [item]);

  const size = formatDropBytes(item.size);
  const stage = (() => {
    if (item.kind === "image" && item.previewUrl) {
      return <img className="hp-drop-stage-img" src={item.previewUrl} alt={item.name} />;
    }
    if (item.kind === "video" && item.previewUrl) {
      return (
        <div className="hp-drop-stage-video" style={{ width: "min(960px, 90vw)", height: "min(72vh, 640px)", borderRadius: 12, overflow: "hidden" }}>
          <PocketVideoPlayer src={item.previewUrl} title={item.name} autoPlay />
        </div>
      );
    }
    if (item.kind === "audio" && item.previewUrl) {
      return <PocketAudioPlayer src={item.previewUrl} title={item.name} autoPlay />;
    }
    if (item.kind === "pdf" && item.previewUrl) {
      return <iframe className="hp-drop-stage-frame" src={item.previewUrl} title={item.name} />;
    }
    if (item.kind === "text") {
      if (textState.status === "loading") return <div className="hp-drop-stage-empty">正在读取文本…</div>;
      if (textState.status === "binary") return <div className="hp-drop-stage-empty">这个文件包含二进制内容，发送后会直接交给 Agent 读取。</div>;
      return (
        <pre className="hp-drop-stage-text">
          {textState.text}
          {item.size > TEXT_PREVIEW_BYTES ? `\n\n…（预览仅显示前 64 KB，发送后会完整读取）` : ""}
        </pre>
      );
    }
    return <div className="hp-drop-stage-empty">这类文件暂不支持页面内直接预览，发送后会交给 Agent 读取。</div>;
  })();

  return createPortal(
    <div className="hp-drop-lightbox" role="dialog" aria-modal="true" aria-label={item.name}>
      <div className="hp-drop-mask" aria-hidden="true" onMouseDown={onClose} />
      <div className="hp-drop-head">
        <span className="hp-drop-head-name">{item.name}</span>
        {size ? <span className="hp-drop-head-meta num">{size}</span> : null}
        <button ref={closeRef} type="button" className="hp-drop-head-close" aria-label="关闭预览" onClick={onClose}>
          <X size={15} />
        </button>
      </div>
      <div className="hp-drop-stage">{stage}</div>
    </div>,
    document.body,
  );
}

/**
 * `dsh-drop`-style unified attachment strip shown inside the top of `.composer-card`:
 * images and videos render as 64 px rounded thumbnails, while PDFs, text/code, audio,
 * documents and archives render as 64 px identity cards with folded-corner badges.
 */
export function DropRail({
  items,
  onRemove,
  onOpenFile,
}: {
  items: readonly StagedAttachment[];
  onRemove: (id: string) => void;
  onOpenFile?: (item: StagedAttachment) => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const overflow = useOverflowControls(items.length);
  const previewed = items.find((i) => i.id === openId) ?? null;

  useEffect(() => {
    if (openId && !previewed) setOpenId(null);
  }, [openId, previewed]);

  if (!items.length) return null;

  return (
    <div className="hp-drop-wrap">
      <div
        ref={overflow.ref}
        className="hp-drop-rail"
        role="group"
        aria-label="待发送附件"
        onScroll={overflow.sync}
      >
        {items.map((item) => {
          const isVisual = (item.kind === "image" || item.kind === "video") && Boolean(item.previewUrl);
          const badge = item.isDir ? "" : kindBadge(item.name);
          const placeholderNo = extractAttachmentPlaceholderNumber(item.placeholder);
          const canOpen = Boolean((item.hostRef && !item.isDir && onOpenFile) || item.file);
          const metaParts = [
            placeholderNo ? `#${placeholderNo}` : "",
            item.isDir ? "文件夹" : formatDropBytes(item.size) || KIND_TEXT_ZH[item.kind],
          ].filter(Boolean);
          const meta = metaParts.join(" · ");
          const openItem = () => {
            if (item.hostRef && !item.isDir && onOpenFile) {
              onOpenFile(item);
              return;
            }
            if (item.file) setOpenId(item.id);
          };
          if (isVisual) {
            return (
              <div key={item.id} className="hp-drop-item is-visual">
                <button
                  type="button"
                  className="hp-drop-thumb"
                  disabled={!canOpen}
                  title={item.placeholder ? `${item.placeholder} · ${item.hostRef || item.name}` : item.hostRef || item.name}
                  aria-label={`预览 ${item.name}`}
                  onClick={openItem}
                >
                  {item.kind === "image" ? (
                    <img src={item.previewUrl} alt={item.name} />
                  ) : (
                    <video src={`${item.previewUrl}#t=0.1`} muted playsInline preload="metadata" />
                  )}
                  {placeholderNo ? (
                    <span className="hp-drop-index num" aria-hidden="true">
                      图片 #{placeholderNo}
                    </span>
                  ) : null}
                  {item.kind === "video" ? (
                    <span className="hp-drop-play" aria-hidden="true">
                      <Play size={10} fill="currentColor" />
                    </span>
                  ) : null}
                </button>
                <button
                  type="button"
                  className="hp-drop-remove"
                  aria-label={`移除 ${item.name}`}
                  title="移除附件"
                  onClick={() => onRemove(item.id)}
                >
                  <X size={10} strokeWidth={2.5} />
                </button>
              </div>
            );
          }
          // Non-visual files & restored image references adopt the soft-pink capsule pill style
          // matching ComposerSlashChip (`/btw · 旁路 ×`).
          const isImageRef = item.kind === "image";
          return (
            <div
              key={item.id}
              className={`hp-drop-pill${isImageRef ? " is-image" : " is-file"}`}
              data-kind={isImageRef ? "image" : "file"}
            >
              <button
                type="button"
                className="hp-drop-pill-main"
                disabled={!canOpen}
                title={item.hostRef || item.name}
                aria-label={canOpen ? (item.hostRef && !item.isDir ? `打开 ${item.name}` : `预览 ${item.name}`) : item.name}
                onClick={openItem}
              >
                <span className="hp-drop-pill-ic" aria-hidden="true">
                  {item.isDir ? (
                    <Folder size={13} />
                  ) : isImageRef ? (
                    <ImageIcon size={13} />
                  ) : badge ? (
                    <span className="hp-drop-pill-ext">{badge}</span>
                  ) : (
                    <FileText size={13} />
                  )}
                </span>
                <span className="hp-drop-pill-name truncate">{item.name}</span>
                {meta ? <span className="hp-drop-pill-meta num">· {meta}</span> : null}
              </button>
              <button
                type="button"
                className="hp-drop-pill-x"
                aria-label={`移除 ${item.name}`}
                title="移除附件"
                onClick={() => onRemove(item.id)}
              >
                <X size={11} />
              </button>
            </div>
          );
        })}
      </div>
      {overflow.left ? (
        <button type="button" className="hp-drop-arrow left" aria-label="向左滚动" onClick={() => overflow.page(-1)}>
          <ChevronLeft size={14} />
        </button>
      ) : null}
      {overflow.right ? (
        <button type="button" className="hp-drop-arrow right" aria-label="向右滚动" onClick={() => overflow.page(1)}>
          <ChevronRight size={14} />
        </button>
      ) : null}
      {previewed ? <DropLightbox item={previewed} onClose={() => setOpenId(null)} /> : null}
    </div>
  );
}
