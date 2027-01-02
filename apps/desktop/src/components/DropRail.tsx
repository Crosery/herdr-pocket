import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, FileText, Folder, Image as ImageIcon, Play, X } from "lucide-react";
import { PocketLightbox, type LightboxItem } from "./PocketLightbox";
import { PocketAudioPlayer, PocketVideoPlayer } from "./PocketMediaPlayer";
import { useToast } from "./PocketUI";
import { detectPlatform } from "../lib/bridge";
import { revealInFolderShortLabel } from "../lib/localFileActions";
import { openFileExternally, revealFileInFolder } from "../lib/mediaFileActions";
import {
  KIND_TEXT_ZH,
  formatDropBytes,
  kindBadge,
  looksBinary,
  type StagedAttachment,
} from "../lib/dropPreview";
import { parseAttachmentPlaceholder } from "../lib/chatImages";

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

/** In-page preview for non-image attachments (video, audio, PDF, text) inside `PocketLightbox`. */
function DropPreviewContent({
  item,
  onOpenExternal,
  onRevealInFolder,
  revealLabel,
}: {
  item: StagedAttachment;
  onOpenExternal?: () => void;
  onRevealInFolder?: () => void;
  revealLabel?: string;
}) {
  const [textState, setTextState] = useState<{ status: "loading" | "ready" | "binary"; text: string }>({
    status: "loading",
    text: "",
  });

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

  if (item.kind === "video" && item.previewUrl) {
    return (
      <div className="hp-drop-stage-video" style={{ width: "min(960px, 100%)", height: "min(72vh, 640px)", borderRadius: 12, overflow: "hidden" }}>
        <PocketVideoPlayer
          src={item.previewUrl}
          title={item.name}
          autoPlay
          onOpenExternal={onOpenExternal}
          onRevealInFolder={onRevealInFolder}
          revealLabel={revealLabel}
        />
      </div>
    );
  }
  if (item.kind === "audio" && item.previewUrl) {
    return (
      <PocketAudioPlayer
        src={item.previewUrl}
        title={item.name}
        autoPlay
        onOpenExternal={onOpenExternal}
        onRevealInFolder={onRevealInFolder}
        revealLabel={revealLabel}
      />
    );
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
}

/** True when clicking the attachment opens the in-page lightbox (not a host file tab). */
export function previewsInLightbox(item: StagedAttachment, canOpenHostFile: boolean): boolean {
  if (item.hostRef && !item.isDir && canOpenHostFile) {
    return Boolean(
      item.previewUrl &&
        !item.openPath &&
        (item.kind === "image" || item.kind === "video" || item.kind === "audio" || item.kind === "pdf"),
    );
  }
  return Boolean(item.file || item.previewUrl);
}

function toLightboxItem(
  item: StagedAttachment,
  notify: (msg: string, isErr?: boolean) => void,
  revealLabel: string,
): LightboxItem {
  const isImage = item.kind === "image" && Boolean(item.previewUrl);
  const fullPath = item.openPath || item.hostRef || undefined;
  const actionTarget = {
    path: item.openPath || item.hostRef,
    absPath: item.openPath,
    mediaUrl: item.previewUrl,
    fileName: item.name,
    notify,
  };
  const onOpenExternal = fullPath || item.previewUrl ? () => void openFileExternally(actionTarget) : undefined;
  const onRevealInFolder = fullPath || item.previewUrl ? () => void revealFileInFolder(actionTarget) : undefined;
  return {
    id: item.id,
    name: item.name,
    fullPath,
    sizeLabel: formatDropBytes(item.size) || undefined,
    imageSrc: isImage ? item.previewUrl : undefined,
    icon: isImage ? undefined : <FileText size={14} />,
    onOpenExternal,
    onRevealInFolder,
    content: isImage ? undefined : (
      <DropPreviewContent
        key={item.id}
        item={item}
        onOpenExternal={onOpenExternal}
        onRevealInFolder={onRevealInFolder}
        revealLabel={revealLabel}
      />
    ),
  };
}

/**
 * Unified attachment strip shown inside the top of `.composer-card`:
 * images and videos render as 64 px rounded thumbnails, while PDFs, text/code, audio,
 * documents and archives render as 64 px identity cards with folded-corner badges.
 */
export function DropRail({
  items,
  onRemove,
  onOpenFile,
  wrapperClassName,
  itemClassName,
  removeClassName,
  testId,
}: {
  items: readonly StagedAttachment[];
  onRemove: (id: string) => void;
  onOpenFile?: (item: StagedAttachment) => void;
  wrapperClassName?: string;
  itemClassName?: string;
  removeClassName?: string;
  testId?: string;
}) {
  const toast = useToast();
  const revealShort = revealInFolderShortLabel(detectPlatform());
  const [openId, setOpenId] = useState<string | null>(null);
  const overflow = useOverflowControls(items.length);
  const canOpenHostFile = Boolean(onOpenFile);
  const viewable = useMemo(
    () => items.filter((i) => previewsInLightbox(i, canOpenHostFile)),
    [items, canOpenHostFile],
  );
  const lightboxItems = useMemo(
    () => viewable.map((item) => toLightboxItem(item, toast, revealShort)),
    [revealShort, toast, viewable],
  );
  const openIndex = openId ? viewable.findIndex((i) => i.id === openId) : -1;

  useEffect(() => {
    if (openId && openIndex < 0) setOpenId(null);
  }, [openId, openIndex]);

  if (!items.length) return null;

  return (
    <div className={`hp-drop-wrap${wrapperClassName ? ` ${wrapperClassName}` : ""}`} data-testid={testId}>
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
          const placeholderTag = parseAttachmentPlaceholder(item.placeholder);
          const placeholderNo = placeholderTag?.index ?? null;
          // The thumbnail tag repeats the inline token (视频 #n for a video), never a fixed 图片.
          const placeholderLabel = placeholderTag?.label ?? (item.kind === "video" ? "视频" : "图片");
          const opensInLightbox = previewsInLightbox(item, canOpenHostFile);
          const canOpen = Boolean(opensInLightbox || (item.hostRef && !item.isDir && onOpenFile));
          const sizeText = item.isDir ? "" : formatDropBytes(item.size);
          const metaParts = [
            placeholderNo ? `#${placeholderNo}` : "",
            item.isDir ? "文件夹" : sizeText || KIND_TEXT_ZH[item.kind],
          ].filter(Boolean);
          const meta = metaParts.join(" · ");
          const openItem = () => {
            if (opensInLightbox) {
              setOpenId(item.id);
              return;
            }
            if (item.hostRef && !item.isDir && onOpenFile) {
              onOpenFile(item);
            }
          };
          if (isVisual) {
            const visualTitle = [item.placeholder, item.name, sizeText].filter(Boolean).join(" · ");
            return (
              <div key={item.id} className={`hp-drop-item is-visual${itemClassName ? ` ${itemClassName}` : ""}`}>
                <button
                  type="button"
                  className={`hp-drop-thumb${item.kind === "video" ? " is-video" : ""}`}
                  disabled={!canOpen}
                  title={visualTitle || item.hostRef || item.name}
                  aria-label={`预览 ${item.name}${sizeText ? ` (${sizeText})` : ""}`}
                  onClick={openItem}
                >
                  {item.kind === "image" ? (
                    <img src={item.previewUrl} alt={item.name} />
                  ) : (
                    <video src={`${item.previewUrl}#t=0.1`} muted playsInline disableRemotePlayback preload="metadata" />
                  )}
                  {placeholderNo ? (
                    <span className="hp-drop-index num" aria-hidden="true">
                      {placeholderLabel} <span className="hp-drop-index-hash">#</span>
                      {placeholderNo}
                    </span>
                  ) : null}
                  {item.kind === "video" && sizeText ? (
                    <span className="hp-drop-size num" aria-hidden="true">
                      {sizeText}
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
                  className={`hp-drop-remove${removeClassName ? ` ${removeClassName}` : ""}`}
                  aria-label={`移除 ${item.name}`}
                  title="移除附件"
                  onMouseDown={(e) => e.preventDefault()}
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
              className={`hp-drop-pill${isImageRef ? " is-image" : " is-file"}${itemClassName ? ` ${itemClassName}` : ""}`}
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
                className={`hp-drop-pill-x${removeClassName ? ` ${removeClassName}` : ""}`}
                aria-label={`移除 ${item.name}`}
                title="移除附件"
                onMouseDown={(e) => e.preventDefault()}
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
      {openIndex >= 0 ? (
        <PocketLightbox
          items={lightboxItems}
          index={openIndex}
          onIndexChange={(next) => setOpenId(viewable[next]?.id ?? null)}
          onClose={() => setOpenId(null)}
        />
      ) : null}
    </div>
  );
}
