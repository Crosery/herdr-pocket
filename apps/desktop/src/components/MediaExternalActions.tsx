import { useCallback, useEffect, useState } from "react";
import { Check, Copy, ExternalLink, Eye, FolderOpen, Globe, Loader2 } from "lucide-react";
import { copyToClipboard, detectPlatform } from "../lib/bridge";
import { revealInFolderLabel, revealInFolderShortLabel } from "../lib/localFileActions";
import {
  openFileExternally,
  resolveDisplayFullPath,
  revealFileInFolder,
  type UniversalMediaActionTarget,
} from "../lib/mediaFileActions";
import { PocketButton, useToast } from "./PocketUI";

const COPY_FEEDBACK_RESET_MS = 1_600;

export interface MediaExternalActionButtonsProps {
  target: Omit<UniversalMediaActionTarget, "notify">;
  /** `"compact"` renders inline toolbar ghost buttons; `"soft"` renders prominent soft buttons; `"icon"` renders icon-only buttons. */
  variant?: "compact" | "soft" | "icon";
  /** Optional "Open in built-in browser" action (e.g. local HTML or files). */
  onOpenBuiltinBrowser?: () => void;
  /** Optional "Open in built-in viewer tab" action (e.g. from lightbox or chat preview). */
  onOpenBuiltinTab?: () => void;
  /** Optional compact className wrapper. */
  className?: string;
}

/**
 * Consistent Pocket UI action strip providing **「外部打开」** and **「在访达中显示」**
 * across EVERY built-in media/file viewer (local, remote, and assistant media blobs).
 */
export function MediaExternalActionButtons({
  target,
  variant = "compact",
  onOpenBuiltinBrowser,
  onOpenBuiltinTab,
  className,
}: MediaExternalActionButtonsProps) {
  const toast = useToast();
  const [busyMode, setBusyMode] = useState<"open" | "reveal" | null>(null);
  const platform = target.platform ?? detectPlatform();
  const revealShort = revealInFolderShortLabel(platform);
  const revealFull = revealInFolderLabel(platform);
  const fullPath = resolveDisplayFullPath(target);
  const revealTitle = fullPath ? `${revealFull}（${fullPath}）` : revealFull;
  const openTitle = fullPath ? `外部打开（${fullPath}）` : "外部打开（系统默认应用）";

  const handleOpen = useCallback(async () => {
    if (busyMode) return;
    setBusyMode("open");
    try {
      await openFileExternally({ ...target, notify: toast });
    } finally {
      setBusyMode(null);
    }
  }, [busyMode, target, toast]);

  const handleReveal = useCallback(async () => {
    if (busyMode) return;
    setBusyMode("reveal");
    try {
      await revealFileInFolder({ ...target, notify: toast });
    } finally {
      setBusyMode(null);
    }
  }, [busyMode, target, toast]);

  if (variant === "icon") {
    return (
      <>
        {onOpenBuiltinBrowser ? (
          <button
            type="button"
            className="side-icon-btn"
            aria-label="用内置浏览器打开"
            title="用内置浏览器打开"
            onClick={onOpenBuiltinBrowser}
          >
            <Globe size={14} />
          </button>
        ) : null}
        <button
          type="button"
          className="side-icon-btn"
          data-testid="media-open-external-btn"
          aria-label="外部打开"
          title={openTitle}
          disabled={busyMode !== null}
          onClick={() => void handleOpen()}
        >
          {busyMode === "open" ? <Loader2 size={14} className="pk-spin" /> : <ExternalLink size={14} />}
        </button>
        <button
          type="button"
          className="side-icon-btn"
          data-testid="media-reveal-finder-btn"
          aria-label={revealShort}
          title={revealTitle}
          disabled={busyMode !== null}
          onClick={() => void handleReveal()}
        >
          {busyMode === "reveal" ? <Loader2 size={14} className="pk-spin" /> : <FolderOpen size={14} />}
        </button>
      </>
    );
  }

  const btnVariant = variant === "soft" ? "soft" : "ghost";
  const icoSize = variant === "soft" ? 13 : 12;

  return (
    <div
      className={className}
      style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}
    >
      {onOpenBuiltinTab ? (
        <PocketButton
          size="sm"
          variant={btnVariant}
          data-testid="media-open-builtin-btn"
          onClick={onOpenBuiltinTab}
          title="在内置预览页打开"
        >
          <Eye size={icoSize} />
          <span>内置打开</span>
        </PocketButton>
      ) : null}
      {onOpenBuiltinBrowser ? (
        <PocketButton
          size="sm"
          variant={btnVariant}
          onClick={onOpenBuiltinBrowser}
          title="用内置浏览器打开"
        >
          <Globe size={icoSize} />
          <span>内置浏览器</span>
        </PocketButton>
      ) : null}
      <PocketButton
        size="sm"
        variant={btnVariant}
        data-testid="media-open-external-btn"
        disabled={busyMode !== null}
        onClick={() => void handleOpen()}
        title={openTitle}
      >
        {busyMode === "open" ? <Loader2 size={icoSize} className="pk-spin" /> : <ExternalLink size={icoSize} />}
        <span>外部打开</span>
      </PocketButton>
      <PocketButton
        size="sm"
        variant={btnVariant}
        data-testid="media-reveal-finder-btn"
        disabled={busyMode !== null}
        onClick={() => void handleReveal()}
        title={revealTitle}
      >
        {busyMode === "reveal" ? <Loader2 size={icoSize} className="pk-spin" /> : <FolderOpen size={icoSize} />}
        <span>{revealShort}</span>
      </PocketButton>
    </div>
  );
}

/** Clickable full-path readout with instant copy feedback so users always see a file's exact location. */
export function MediaFullPathPill({
  fullPath,
  className = "",
}: {
  fullPath: string;
  className?: string;
}) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), COPY_FEEDBACK_RESET_MS);
    return () => window.clearTimeout(t);
  }, [copied]);

  if (!fullPath.trim()) return null;

  return (
    <button
      type="button"
      className={`mono truncate ${className}`.trim()}
      data-testid="media-full-path-copy"
      title={`点击复制完整路径：${fullPath}`}
      aria-label={`复制完整路径 ${fullPath}`}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        minWidth: 0,
        maxWidth: "100%",
        border: 0,
        padding: "2px 6px",
        borderRadius: 6,
        background: "transparent",
        color: "inherit",
        cursor: "pointer",
        textAlign: "left",
      }}
      onClick={() => {
        void copyToClipboard(fullPath).then((ok) => {
          if (ok) setCopied(true);
          toast(ok ? "完整路径已复制" : "复制路径失败", !ok);
        });
      }}
    >
      <span className="truncate">{fullPath}</span>
      {copied ? <Check size={11} style={{ flexShrink: 0 }} /> : <Copy size={11} style={{ flexShrink: 0, opacity: 0.65 }} />}
    </button>
  );
}
