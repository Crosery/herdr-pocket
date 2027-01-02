/**
 * Cross-platform Desktop / H5 chat deliverable card for `file`, `photo`, and `card` items.
 *
 * - File & photo cards offer 1-click Preview, Download, and Locate/Copy Path with zero noise.
 * - Micro-widget `card` items delegate to `<ChatMicroWidgetFrame>`.
 * - Follows Atmamis visual rules: zero emoji, Pocket design tokens, `lucide-react` semantic icons,
 *   and action bar placed strictly below the Header.
 */

import { memo, useCallback, useEffect, useState } from "react";
import {
  Check,
  Download,
  ExternalLink,
  Eye,
  FileArchive,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Music,
} from "lucide-react";
import {
  buildDeliverableHttpUrl,
  type ChatDeliverableFileItem,
  type ChatDeliverableItem,
  type ChatDeliverablePhotoItem,
} from "@herdr-pocket/protocol";
import { copyToClipboard, detectPlatform } from "../lib/bridge";
import { revealInFolderShortLabel } from "../lib/localFileActions";
import { openFileExternally, resolveDisplayFullPath, revealFileInFolder } from "../lib/mediaFileActions";
import { rpcCall } from "../lib/relay";
import { ChatMicroWidgetFrame, type WidgetPromptDispatchMeta } from "./ChatMicroWidgetFrame";
import { useToast } from "./PocketUI";
import "../styles/chat-deliverables.css";

export function formatDeliverableBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`;
  return `${Math.round(bytes)} B`;
}

function shortMimeLabel(mime: string): string {
  const clean = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!clean || clean === "application/octet-stream") return "FILE";
  const slash = clean.indexOf("/");
  const sub = slash >= 0 ? clean.slice(slash + 1) : clean;
  if (sub.includes("spreadsheet") || sub === "csv") return "TABLE";
  if (sub.includes("wordprocessing") || sub === "msword") return "DOC";
  if (sub.includes("presentation")) return "SLIDES";
  return sub.slice(0, 12).toUpperCase();
}

function renderFileGlyph(mime: string) {
  const m = mime.toLowerCase();
  if (m.startsWith("image/")) return <ImageIcon size={15} />;
  if (m.startsWith("video/")) return <Film size={15} />;
  if (m.startsWith("audio/")) return <Music size={15} />;
  if (m.includes("zip") || m.includes("gzip") || m.includes("tar")) return <FileArchive size={15} />;
  if (m.includes("spreadsheet") || m.includes("csv")) return <FileSpreadsheet size={15} />;
  if (m.includes("json") || m.includes("html") || m.includes("xml") || m.includes("yaml")) return <FileCode2 size={15} />;
  return <FileText size={15} />;
}

export interface ChatDeliverableCardProps {
  readonly item: ChatDeliverableItem;
  /** Optional hostd direct HTTP origin (e.g. `http://127.0.0.1:4321`) for direct download / inline photo preview. */
  readonly directHttpBaseUrl?: string | null;
  readonly deviceId?: string;
  readonly agentKey?: string;
  readonly cwd?: string;
  readonly onOpenFile?: (targetPath: string, item?: ChatDeliverableFileItem | ChatDeliverablePhotoItem) => void;
  readonly onDownloadFile?: (item: ChatDeliverableFileItem | ChatDeliverablePhotoItem, url: string | null) => void;
  readonly onRevealPath?: (item: ChatDeliverableFileItem | ChatDeliverablePhotoItem) => void;
  readonly onSendPrompt?: (promptText: string, meta: WidgetPromptDispatchMeta) => void;
}

export const ChatDeliverableCard = memo(function ChatDeliverableCard({
  item,
  directHttpBaseUrl,
  deviceId,
  agentKey,
  cwd,
  onOpenFile,
  onDownloadFile,
  onRevealPath,
  onSendPrompt,
}: ChatDeliverableCardProps) {
  const toast = useToast();
  const [pathCopied, setPathCopied] = useState(false);
  const [relayPhotoSrc, setRelayPhotoSrc] = useState<string | null>(null);
  const revealShort = revealInFolderShortLabel(detectPlatform());

  useEffect(() => {
    if (item.kind !== "photo" || directHttpBaseUrl || !deviceId || !agentKey) {
      setRelayPhotoSrc(null);
      return;
    }
    let cancelled = false;
    void rpcCall(deviceId, "files.read", {
      agent: agentKey,
      path: item.path,
      ...(cwd ? { cwd } : {}),
      thumbnail: true,
    })
      .then((res) => {
        if (cancelled) return;
        const mime = res.mime || item.mime || "image/png";
        if (res.base64) {
          setRelayPhotoSrc(`data:${mime};base64,${res.base64}`);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [agentKey, cwd, deviceId, directHttpBaseUrl, item]);

  useEffect(() => {
    if (!pathCopied) return;
    const timer = window.setTimeout(() => setPathCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [pathCopied]);

  const handleDownload = useCallback(
    (target: ChatDeliverableFileItem | ChatDeliverablePhotoItem) => {
      const url = directHttpBaseUrl ? buildDeliverableHttpUrl(directHttpBaseUrl, target, { download: true }) : null;
      if (onDownloadFile) {
        onDownloadFile(target, url);
        return;
      }
      if (url && typeof document !== "undefined") {
        const a = document.createElement("a");
        a.href = url;
        a.download = target.fileName;
        a.rel = "noopener noreferrer";
        a.click();
        return;
      }
      onOpenFile?.(target.path, target);
    },
    [directHttpBaseUrl, onDownloadFile, onOpenFile],
  );

  const handleOpenExternal = useCallback(
    (target: ChatDeliverableFileItem | ChatDeliverablePhotoItem) => {
      const mediaUrl = directHttpBaseUrl ? buildDeliverableHttpUrl(directHttpBaseUrl, target) : null;
      void openFileExternally({
        path: target.path,
        agentCwd: cwd,
        deviceId,
        agentKey,
        mediaUrl,
        fileName: target.fileName,
        notify: toast,
      });
    },
    [agentKey, cwd, deviceId, directHttpBaseUrl, toast],
  );

  const handleReveal = useCallback(
    (target: ChatDeliverableFileItem | ChatDeliverablePhotoItem) => {
      if (onRevealPath) {
        onRevealPath(target);
        return;
      }
      const mediaUrl = directHttpBaseUrl ? buildDeliverableHttpUrl(directHttpBaseUrl, target) : null;
      void revealFileInFolder({
        path: target.path,
        agentCwd: cwd,
        deviceId,
        agentKey,
        mediaUrl,
        fileName: target.fileName,
        notify: toast,
      }).then((res) => {
        if (res.mode === "copied_path") setPathCopied(true);
      });
    },
    [agentKey, cwd, deviceId, directHttpBaseUrl, onRevealPath, toast],
  );

  const handleCopyFullPath = useCallback(
    (rawPath: string) => {
      const full = resolveDisplayFullPath({ path: rawPath, agentCwd: cwd }) || rawPath;
      void copyToClipboard(full).then((ok) => {
        if (ok) setPathCopied(true);
        toast(ok ? "完整路径已复制" : "复制路径失败", !ok);
      });
    },
    [cwd, toast],
  );

  if (item.kind === "card") {
    return <ChatMicroWidgetFrame item={item} onSendPrompt={onSendPrompt} />;
  }

  if (item.kind === "photo") {
    const previewUrl = directHttpBaseUrl ? buildDeliverableHttpUrl(directHttpBaseUrl, item) : relayPhotoSrc;
    const dimLabel = item.width && item.height ? `${item.width} × ${item.height}` : null;
    const sizeLabel = formatDeliverableBytes(item.sizeBytes);

    return (
      <section
        className="chat-deliv-card"
        data-testid="chat-deliverable-card"
        data-deliverable-kind="photo"
        data-deliverable-id={item.id}
        aria-label={`图片交付：${item.caption || item.fileName}`}
      >
        <header className="chat-deliv-head" data-testid="chat-deliverable-header">
          <div className="chat-deliv-head-main">
            <span className="chat-deliv-icon-badge" aria-hidden="true">
              <ImageIcon size={15} />
            </span>
            <div className="chat-deliv-title-wrap">
              <div className="chat-deliv-title truncate" title={item.fileName}>
                {item.fileName}
              </div>
              <div className="chat-deliv-meta">
                {dimLabel ? <span className="mono">{dimLabel}</span> : null}
                {sizeLabel ? <span className="mono">{sizeLabel}</span> : null}
              </div>
            </div>
          </div>
          <span className="chat-deliv-badge">{shortMimeLabel(item.mime)}</span>
        </header>

        <div className="chat-deliv-actionbar" data-testid="chat-deliverable-actionbar">
          <div className="chat-deliv-actions">
            <button
              type="button"
              className="chat-deliv-btn primary"
              data-testid="chat-deliverable-preview-btn"
              onClick={() => onOpenFile?.(item.path, item)}
            >
              <Eye size={13} aria-hidden="true" />
              <span>预览大图</span>
            </button>
            <button
              type="button"
              className="chat-deliv-btn"
              data-testid="chat-deliverable-open-external-btn"
              onClick={() => handleOpenExternal(item)}
            >
              <ExternalLink size={13} aria-hidden="true" />
              <span>外部打开</span>
            </button>
            <button
              type="button"
              className="chat-deliv-btn"
              data-testid="chat-deliverable-locate-btn"
              onClick={() => handleReveal(item)}
            >
              {pathCopied ? <Check size={13} aria-hidden="true" /> : <FolderOpen size={13} aria-hidden="true" />}
              <span>{pathCopied ? "已复制路径" : revealShort}</span>
            </button>
            <button
              type="button"
              className="chat-deliv-btn"
              data-testid="chat-deliverable-download-btn"
              onClick={() => handleDownload(item)}
            >
              <Download size={13} aria-hidden="true" />
              <span>下载</span>
            </button>
          </div>
        </div>

        <div className="chat-deliv-photo-stage">
          {previewUrl ? (
            <button
              type="button"
              className="chat-deliv-photo-frame"
              onClick={() => onOpenFile?.(item.path, item)}
              aria-label={`打开图片 ${item.fileName}`}
            >
              <img
                className="chat-deliv-photo-img"
                src={previewUrl}
                alt={item.alt || item.caption || item.fileName}
                loading="lazy"
              />
            </button>
          ) : null}
          {item.caption ? <div className="chat-deliv-caption">{item.caption}</div> : null}
          <button
            type="button"
            className="chat-deliv-meta mono truncate"
            style={{ border: 0, background: "transparent", padding: 0, cursor: "pointer", textAlign: "left" }}
            title={`点击复制完整路径：${resolveDisplayFullPath({ path: item.path, agentCwd: cwd }) || item.path}`}
            onClick={() => handleCopyFullPath(item.path)}
          >
            {resolveDisplayFullPath({ path: item.path, agentCwd: cwd }) || item.path}
          </button>
        </div>
      </section>
    );
  }

  const displayTitle = item.title?.trim() || item.fileName;
  const sizeLabel = formatDeliverableBytes(item.sizeBytes);

  return (
    <section
      className="chat-deliv-card"
      data-testid="chat-deliverable-card"
      data-deliverable-kind="file"
      data-deliverable-id={item.id}
      aria-label={`文件交付：${displayTitle}`}
    >
      <header className="chat-deliv-head" data-testid="chat-deliverable-header">
        <div className="chat-deliv-head-main">
          <span className="chat-deliv-icon-badge" aria-hidden="true">
            {renderFileGlyph(item.mime)}
          </span>
          <div className="chat-deliv-title-wrap">
            <div className="chat-deliv-title truncate" title={displayTitle}>
              {displayTitle}
            </div>
            <div className="chat-deliv-meta">
              {item.title && item.title !== item.fileName ? <span className="mono truncate">{item.fileName}</span> : null}
              {sizeLabel ? <span className="mono">{sizeLabel}</span> : null}
            </div>
          </div>
        </div>
        <span className="chat-deliv-badge">{shortMimeLabel(item.mime)}</span>
      </header>

      <div className="chat-deliv-actionbar" data-testid="chat-deliverable-actionbar">
        <div className="chat-deliv-actions">
          <button
            type="button"
            className="chat-deliv-btn primary"
            data-testid="chat-deliverable-preview-btn"
            onClick={() => onOpenFile?.(item.path, item)}
          >
            <Eye size={13} aria-hidden="true" />
            <span>预览</span>
          </button>
          <button
            type="button"
            className="chat-deliv-btn"
            data-testid="chat-deliverable-open-external-btn"
            onClick={() => handleOpenExternal(item)}
          >
            <ExternalLink size={13} aria-hidden="true" />
            <span>外部打开</span>
          </button>
          <button
            type="button"
            className="chat-deliv-btn"
            data-testid="chat-deliverable-locate-btn"
            onClick={() => handleReveal(item)}
          >
            {pathCopied ? <Check size={13} aria-hidden="true" /> : <FolderOpen size={13} aria-hidden="true" />}
            <span>{pathCopied ? "已复制路径" : revealShort}</span>
          </button>
          <button
            type="button"
            className="chat-deliv-btn"
            data-testid="chat-deliverable-download-btn"
            onClick={() => handleDownload(item)}
          >
            <Download size={13} aria-hidden="true" />
            <span>下载</span>
          </button>
        </div>
      </div>

      <div className="chat-deliv-path-row">
        <button
          type="button"
          className="chat-deliv-path-text mono truncate"
          style={{ border: 0, background: "transparent", padding: 0, cursor: "pointer", textAlign: "left", width: "100%" }}
          title={`点击复制完整路径：${resolveDisplayFullPath({ path: item.path, agentCwd: cwd }) || item.path}`}
          onClick={() => handleCopyFullPath(item.path)}
        >
          {resolveDisplayFullPath({ path: item.path, agentCwd: cwd }) || item.path}
        </button>
      </div>
    </section>
  );
});
