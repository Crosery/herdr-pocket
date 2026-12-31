import { memo, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, ExternalLink, FileDiff } from "lucide-react";
import {
  formatTurnDiffBadgeText,
  TURN_DIFF_MINUS_SIGN,
  type TurnDiffSummary,
} from "@herdr-pocket/protocol";
import {
  computeDesktopTurnDiffByAnchorRow,
  computeDesktopTurnDiffMap,
  desktopChangeKindLabel,
} from "../lib/turnDiffModel";
import { PocketButton, PocketModal } from "./PocketUI";

export { computeDesktopTurnDiffByAnchorRow, computeDesktopTurnDiffMap, desktopChangeKindLabel };

export interface TurnDiffBadgeProps {
  summary: TurnDiffSummary;
  onClick: () => void;
  className?: string;
  testId?: string;
}

export const TurnDiffBadge = memo(function TurnDiffBadge({
  summary,
  onClick,
  className = "",
  testId = "turn-diff-badge",
}: TurnDiffBadgeProps) {
  if (!summary.hasChanges) return null;
  const label = formatTurnDiffBadgeText(summary);
  return (
    <button
      type="button"
      className={`turn-diff-badge mono${className ? ` ${className}` : ""}`}
      data-testid={testId}
      aria-label={`查看本轮代码改动：${label}`}
      title={`查看本轮 Diff（${label}）`}
      onClick={onClick}
    >
      <FileDiff size={12} aria-hidden="true" />
      <span className="turn-diff-badge-add">+{summary.added}</span>
      {summary.deleted > 0 ? (
        <span className="turn-diff-badge-del">
          {TURN_DIFF_MINUS_SIGN}
          {summary.deleted}
        </span>
      ) : null}
      <span className="turn-diff-badge-sep" aria-hidden="true">
        ·
      </span>
      <span className="turn-diff-badge-files">{summary.fileCount} 文件</span>
    </button>
  );
});

export interface TurnDiffDrawerProps {
  open: boolean;
  summary: TurnDiffSummary | null;
  turnLabel?: string;
  onClose: () => void;
  onOpenFile?: (path: string) => void;
}

export const TurnDiffDrawer = memo(function TurnDiffDrawer({
  open,
  summary,
  turnLabel,
  onClose,
  onOpenFile,
}: TurnDiffDrawerProps) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const title = turnLabel ? `${turnLabel} · 本轮代码改动` : "本轮代码改动";
  const subtitle = useMemo(
    () => (summary ? `共 ${summary.fileCount} 个文件，+${summary.added} / ${TURN_DIFF_MINUS_SIGN}${summary.deleted} 行` : ""),
    [summary],
  );

  if (!summary) return null;

  return (
    <PocketModal
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      title={title}
      subtitle={subtitle}
      icon={<FileDiff size={16} aria-hidden="true" />}
      width={680}
    >
      <div className="turn-diff-drawer-body" data-testid="turn-diff-drawer">
        <div className="turn-diff-drawer-summary">
          <span className="turn-diff-drawer-counts mono">
            <span className="turn-diff-badge-add">+{summary.added}</span>
            <span className="turn-diff-badge-del">
              {TURN_DIFF_MINUS_SIGN}
              {summary.deleted}
            </span>
            <span className="turn-diff-badge-files">{summary.fileCount} 个文件</span>
          </span>
          <PocketButton size="sm" variant="ghost" data-testid="turn-diff-drawer-close" onClick={onClose}>
            返回对话
          </PocketButton>
        </div>

        {summary.files.map((file) => {
          const isCollapsed = Boolean(collapsed[file.path]);
          return (
            <div key={file.path} className="turn-diff-file-card" data-testid="turn-diff-file-card">
              <div className="turn-diff-file-head">
                <button
                  type="button"
                  style={{
                    appearance: "none",
                    border: 0,
                    background: "transparent",
                    color: "inherit",
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    minWidth: 0,
                    flex: 1,
                    padding: 0,
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                  aria-expanded={!isCollapsed}
                  onClick={() =>
                    setCollapsed((prev) => ({ ...prev, [file.path]: !prev[file.path] }))
                  }
                >
                  {isCollapsed ? <ChevronRight size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
                  <span className={`turn-diff-file-kind is-${file.kind}`}>{desktopChangeKindLabel(file.kind)}</span>
                  <span className="mono truncate" title={file.path}>
                    {file.path}
                  </span>
                </button>
                <span className="turn-diff-file-meta mono">
                  <span className="turn-diff-badge-add">+{file.added}</span>
                  {file.deleted > 0 ? (
                    <span className="turn-diff-badge-del">
                      {TURN_DIFF_MINUS_SIGN}
                      {file.deleted}
                    </span>
                  ) : null}
                  {onOpenFile ? (
                    <button
                      type="button"
                      className="turn-diff-open-btn"
                      onClick={() => {
                        onOpenFile(file.path);
                        onClose();
                      }}
                    >
                      <ExternalLink size={11} aria-hidden="true" />
                      <span>打开</span>
                    </button>
                  ) : null}
                </span>
              </div>

              {!isCollapsed && file.hunks.length > 0 ? (
                <div className="turn-diff-snippet mono">
                  {file.hunks.map((line, idx) => (
                    <div key={`${file.path}-${idx}`} className={`turn-diff-line is-${line.kind}`}>
                      <span className="turn-diff-line-sign" aria-hidden="true">
                        {line.kind === "add" ? "+" : line.kind === "del" ? TURN_DIFF_MINUS_SIGN : line.kind === "hunk" ? "@" : " "}
                      </span>
                      <span>{line.text}</span>
                    </div>
                  ))}
                  {file.truncatedLines > 0 ? (
                    <div className="turn-diff-truncated">
                      已折叠其余 {file.truncatedLines} 行预览片段
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}

        <div className="turn-diff-drawer-footer">
          <PocketButton size="sm" variant="soft" onClick={onClose}>
            关闭
          </PocketButton>
        </div>
      </div>
    </PocketModal>
  );
});

export interface TurnDiffBadgeWithDrawerProps {
  summary: TurnDiffSummary;
  turnLabel?: string;
  onOpenFile?: (path: string) => void;
  className?: string;
  testId?: string;
}

/** Self-contained badge + drawer pair with 1-click open and 1-click reversible close. */
export const TurnDiffBadgeWithDrawer = memo(function TurnDiffBadgeWithDrawer({
  summary,
  turnLabel,
  onOpenFile,
  className,
  testId,
}: TurnDiffBadgeWithDrawerProps) {
  const [open, setOpen] = useState(false);
  if (!summary.hasChanges) return null;
  return (
    <>
      <TurnDiffBadge summary={summary} onClick={() => setOpen(true)} className={className} testId={testId} />
      <TurnDiffDrawer
        open={open}
        summary={summary}
        turnLabel={turnLabel}
        onClose={() => setOpen(false)}
        onOpenFile={onOpenFile}
      />
    </>
  );
});
