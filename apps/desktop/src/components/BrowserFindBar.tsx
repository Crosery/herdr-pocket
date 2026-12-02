import { useEffect, useRef } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import {
  FIND_IN_PAGE_DEBOUNCE_MS,
  formatFindMatchCounter,
  handleFindKeyAction,
  isImeComposingEvent,
  type FindInPageState,
} from "../lib/browserUx";
import { PocketIconButton, PocketInput, fs } from "./PocketUI";

export interface BrowserFindBarProps {
  state: FindInPageState;
  onQueryChange: (query: string) => void;
  onCommitQuery: (query: string) => void;
  onFindNext: () => void;
  onFindPrev: () => void;
  onClose: () => void;
}

export function BrowserFindBar({
  state,
  onQueryChange,
  onCommitQuery,
  onFindNext,
  onFindPrev,
  onClose,
}: BrowserFindBarProps) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const onCommitRef = useRef(onCommitQuery);
  onCommitRef.current = onCommitQuery;

  useEffect(() => {
    if (!state.open) return;
    const id = window.setTimeout(() => {
      const input = barRef.current?.querySelector("input");
      input?.focus();
      input?.select();
    }, 0);
    return () => window.clearTimeout(id);
  }, [state.open]);

  useEffect(() => {
    if (!state.open) return;
    const q = state.query;
    if (!q) return;
    if (q === state.debouncedQuery && state.pendingRequestId !== null) return;
    const timer = window.setTimeout(() => {
      onCommitRef.current(q);
    }, FIND_IN_PAGE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [state.debouncedQuery, state.open, state.pendingRequestId, state.query]);

  if (!state.open) return null;

  const counterText = formatFindMatchCounter(state);
  const isNoMatches = counterText === "No matches";
  const hasMatches = state.hasResult && state.totalMatches > 0;

  return (
    <div
      ref={barRef}
      role="search"
      aria-label="页面内查找"
      data-testid="browser-find-bar"
      style={{
        position: "absolute",
        top: 10,
        right: 12,
        zIndex: 28,
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "5px 8px",
        borderRadius: 10,
        border: "1px solid var(--line-pink)",
        background: "var(--surface)",
        boxShadow: "var(--shadow)",
        color: "var(--ink)",
        maxWidth: "calc(100% - 24px)",
      }}
    >
      <Search size={13} style={{ color: "var(--muted)", flex: "none" }} aria-hidden="true" />
      <div style={{ position: "relative", minWidth: 0, width: 200 }}>
        <PocketInput
          value={state.query}
          placeholder="在页面中查找…"
          aria-label="查找关键词"
          style={{
            height: 26,
            padding: "0 8px",
            fontSize: fs(12),
            borderRadius: 7,
            width: "100%",
          }}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposingEvent(e)) return;
            const { action } = handleFindKeyAction(state, {
              key: e.key,
              shiftKey: e.shiftKey,
              isComposing: e.nativeEvent.isComposing,
              keyCode: e.keyCode,
            });
            if (action === "close") {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            } else if (action === "next") {
              e.preventDefault();
              e.stopPropagation();
              onFindNext();
            } else if (action === "prev") {
              e.preventDefault();
              e.stopPropagation();
              onFindPrev();
            }
          }}
        />
      </div>

      {counterText ? (
        <span
          className="mono"
          data-testid="browser-find-counter"
          style={{
            fontSize: fs(11),
            fontWeight: 600,
            whiteSpace: "nowrap",
            padding: "2px 6px",
            borderRadius: 6,
            background: isNoMatches ? "var(--blush-soft)" : "var(--surface-2)",
            color: isNoMatches ? "var(--blush-text)" : "var(--muted)",
          }}
        >
          {counterText}
        </span>
      ) : null}

      <div style={{ display: "inline-flex", alignItems: "center", gap: 2, flex: "none" }}>
        <PocketIconButton
          size="sm"
          tooltip="上一个匹配 (Shift+Enter)"
          aria-label="上一个匹配"
          disabled={!state.query.trim() || (state.hasResult && !hasMatches)}
          onClick={onFindPrev}
        >
          <ChevronUp size={14} />
        </PocketIconButton>
        <PocketIconButton
          size="sm"
          tooltip="下一个匹配 (Enter)"
          aria-label="下一个匹配"
          disabled={!state.query.trim() || (state.hasResult && !hasMatches)}
          onClick={onFindNext}
        >
          <ChevronDown size={14} />
        </PocketIconButton>
        <PocketIconButton
          size="sm"
          tooltip="关闭查找 (Esc)"
          aria-label="关闭查找"
          onClick={onClose}
        >
          <X size={13} />
        </PocketIconButton>
      </div>
    </div>
  );
}
