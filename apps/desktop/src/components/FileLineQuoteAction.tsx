import { memo, useCallback, useEffect, useState } from "react";
import { MessageSquareQuote, X } from "lucide-react";
import { extractLineRangeText, type LineRangeSelection } from "../lib/codeViewerModel";
import {
  buildFileLineQuotePayload,
  computeSafeCodeFence,
  FILE_LINE_QUOTE_MAX_SNIPPET_CHARS,
  FILE_LINE_QUOTE_MAX_SNIPPET_LINES,
  formatFileLineQuoteRef,
  mergeQuoteIntoComposerDraft,
  resolveDomSelectionLineRange,
  type FileLineQuoteEvent,
} from "../lib/fileLineQuote";

export {
  buildFileLineQuotePayload,
  computeSafeCodeFence,
  FILE_LINE_QUOTE_MAX_SNIPPET_CHARS,
  FILE_LINE_QUOTE_MAX_SNIPPET_LINES,
  formatFileLineQuoteRef,
  mergeQuoteIntoComposerDraft,
  resolveDomSelectionLineRange,
  type FileLineQuoteEvent,
};

export interface FileLineQuoteActionProps {
  filePath: string;
  lines: readonly string[];
  lineSelection: LineRangeSelection | null;
  containerRef: React.RefObject<HTMLElement | null>;
  onQuoteToChat?: (quote: FileLineQuoteEvent) => void;
  onClearLineSelection?: () => void;
}

/**
 * Floating "引用到对话" action pill shown inside code previews whenever the user
 * highlights lines via gutter selection or drags across source text.
 */
export const FileLineQuoteAction = memo(function FileLineQuoteAction({
  filePath,
  lines,
  lineSelection,
  containerRef,
  onQuoteToChat,
  onClearLineSelection,
}: FileLineQuoteActionProps) {
  const [domQuote, setDomQuote] = useState<{
    startLine: number;
    endLine: number;
    selectedText: string;
  } | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!onQuoteToChat || typeof document === "undefined") return;
    const syncSelection = () => {
      const resolved = resolveDomSelectionLineRange(
        containerRef.current,
        typeof window !== "undefined" ? window.getSelection() : null,
      );
      setDomQuote(resolved);
    };
    document.addEventListener("selectionchange", syncSelection);
    return () => document.removeEventListener("selectionchange", syncSelection);
  }, [containerRef, onQuoteToChat]);

  const activeRange = domQuote
    ? {
        startLine: domQuote.startLine,
        endLine: domQuote.endLine,
        selectedText: domQuote.selectedText,
      }
    : lineSelection
      ? {
          startLine: lineSelection.startLine,
          endLine: lineSelection.endLine,
          selectedText: extractLineRangeText(lines, lineSelection.startLine, lineSelection.endLine),
        }
      : null;

  const selectionKey = activeRange
    ? `${filePath}:${activeRange.startLine}-${activeRange.endLine}`
    : null;

  useEffect(() => {
    if (dismissedKey && dismissedKey !== selectionKey) {
      setDismissedKey(null);
    }
  }, [dismissedKey, selectionKey]);

  const handleQuote = useCallback(() => {
    if (!onQuoteToChat || !activeRange) return;
    const event = buildFileLineQuotePayload({
      filePath,
      startLine: activeRange.startLine,
      endLine: activeRange.endLine,
      selectedText: activeRange.selectedText,
    });
    onQuoteToChat(event);
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      /* ignore */
    }
    setDomQuote(null);
  }, [activeRange, filePath, onQuoteToChat]);

  if (!onQuoteToChat || !activeRange || (selectionKey && dismissedKey === selectionKey)) {
    return null;
  }

  const refLabel = formatFileLineQuoteRef(filePath, activeRange.startLine, activeRange.endLine);

  return (
    <div
      className="file-line-quote-bar"
      role="toolbar"
      aria-label="引用代码到对话"
      data-testid="file-line-quote-bar"
    >
      <span className="file-line-quote-ref mono truncate" title={refLabel}>
        {refLabel}
      </span>
      <button
        type="button"
        className="file-line-quote-btn"
        data-testid="file-line-quote-btn"
        onMouseDown={(ev) => ev.preventDefault()}
        onClick={handleQuote}
      >
        <MessageSquareQuote size={13} aria-hidden="true" />
        <span>引用到对话</span>
      </button>
      <button
        type="button"
        className="file-line-quote-dismiss"
        aria-label="隐藏引用按钮"
        onClick={() => {
          setDismissedKey(selectionKey);
          setDomQuote(null);
          onClearLineSelection?.();
        }}
      >
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  );
});
