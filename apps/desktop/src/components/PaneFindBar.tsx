import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useImeKeyGuard } from "../lib/composerKeys";
import {
  pushFocusRestore,
  registerActivePaneFind,
  type PaneFindOptions,
} from "../lib/paneFind";
import { fs } from "./PocketUI";

export interface PaneFindBarProps {
  open: boolean;
  query: string;
  onQueryChange: (query: string) => void;
  options: PaneFindOptions;
  onOptionsChange: (next: PaneFindOptions) => void;
  matchCount: number;
  activeIndex: number;
  error?: string;
  status?: string;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
  placeholder?: string;
  className?: string;
  style?: CSSProperties;
  /** Increment to re-focus and select the input while already open (e.g. repeated Cmd+F). */
  focusSeq?: number;
}

const TOGGLE_BTN_BASE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  height: 24,
  minWidth: 24,
  padding: "0 5px",
  borderRadius: 6,
  border: "1px solid transparent",
  background: "transparent",
  color: "var(--muted)",
  fontFamily: "var(--font-mono)",
  fontSize: fs(11),
  fontWeight: 600,
  lineHeight: 1,
  cursor: "pointer",
  whiteSpace: "nowrap",
  flex: "none",
};

const NAV_BTN_BASE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  height: 24,
  width: 24,
  padding: 0,
  borderRadius: 6,
  border: "1px solid transparent",
  background: "transparent",
  color: "var(--muted)",
  cursor: "pointer",
  flex: "none",
};

/**
 * Reusable, self-contained in-pane Find bar styled exclusively with Herdr Pocket
 * theme tokens (`--panel`/`--surface`, `--line`/`--divider`, `--ink`, `--accent`).
 *
 * Handles auto-focus + select on open, focus restoration on close, global active-find
 * registration (`Mod+G` / `Mod+Shift+G`), and CJK IME composition safety.
 */
export function PaneFindBar({
  open,
  query,
  onQueryChange,
  options,
  onOptionsChange,
  matchCount,
  activeIndex,
  error,
  status,
  onNext,
  onPrev,
  onClose,
  placeholder = "查找…",
  className,
  style,
  focusSeq = 0,
}: PaneFindBarProps) {
  const instanceId = useId();
  const ime = useImeKeyGuard();
  const barRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const restoreFocusRef = useRef<(() => void) | null>(null);
  const [inputFocused, setInputFocused] = useState(false);

  // Register open find bar globally so Mod+G / Mod+Shift+G navigate matches.
  useEffect(() => {
    if (!open) return;
    return registerActivePaneFind(`pane-find-bar:${instanceId}`);
  }, [instanceId, open]);

  // Capture prior focus on open transition, focus + select input, and restore focus on close.
  useEffect(() => {
    if (!open) {
      const restore = restoreFocusRef.current;
      restoreFocusRef.current = null;
      restore?.();
      return;
    }
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    if (!restoreFocusRef.current && (!activeEl || !barRef.current?.contains(activeEl))) {
      restoreFocusRef.current = pushFocusRestore(activeEl);
    }
    let rafId: number | null = null;
    const focusInput = () => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    };
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(focusInput);
    } else {
      focusInput();
    }
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      const restore = restoreFocusRef.current;
      restoreFocusRef.current = null;
      restore?.();
    };
  }, [open]);

  // Re-focus and select query when user presses Cmd/Ctrl+F while already open.
  useEffect(() => {
    if (!open || focusSeq === 0) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [focusSeq, open]);

  const handleClose = useCallback(() => {
    const restore = restoreFocusRef.current;
    restoreFocusRef.current = null;
    onClose();
    restore?.();
  }, [onClose]);

  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLInputElement>) => {
      if (ime.isBlocked(e)) return;
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) onPrev();
        else onNext();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        handleClose();
      }
    },
    [handleClose, ime, onNext, onPrev],
  );

  if (!open) return null;

  const hasError = Boolean(error);
  const hasQuery = query.length > 0;
  const isNoMatches = !hasError && hasQuery && matchCount === 0;
  const clampedActive = matchCount > 0 ? ((activeIndex % matchCount) + matchCount) % matchCount : 0;
  const countLabel = status ?? (hasError
    ? "正则无效"
    : !hasQuery
      ? ""
      : matchCount === 0
        ? "无结果"
        : `${clampedActive + 1} / ${matchCount}`);

  const toggleStyle = (active: boolean): CSSProperties =>
    active
      ? {
          ...TOGGLE_BTN_BASE,
          background: "var(--accent-soft)",
          border: "1px solid var(--line-pink, var(--accent, var(--accent-text)))",
          color: "var(--accent, var(--accent-text))",
        }
      : TOGGLE_BTN_BASE;

  const navDisabled = matchCount === 0 || hasError;

  return (
    <div
      ref={barRef}
      role="search"
      aria-label="面板内查找"
      data-testid="pane-find-bar"
      className={className}
      style={{
        position: "relative",
        zIndex: 10,
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        padding: "4px 8px",
        borderRadius: 10,
        border: "1px solid var(--line-pink, var(--line, var(--divider)))",
        background: "var(--panel, var(--surface))",
        boxShadow: "var(--shadow-sm)",
        color: "var(--ink)",
        maxWidth: "100%",
        minWidth: 0,
        flexWrap: "wrap",
        boxSizing: "border-box",
        ...style,
      }}
    >
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 5,
          height: 26,
          padding: "0 8px",
          borderRadius: 7,
          border: hasError
            ? "1px solid var(--blush-text)"
            : inputFocused
              ? "1px solid var(--line-pink, var(--accent, var(--accent-text)))"
              : "1px solid var(--line, var(--divider))",
          boxShadow: inputFocused && !hasError ? "var(--ring-focus)" : "none",
          background: "var(--surface-2)",
          color: inputFocused ? "var(--ink)" : "var(--muted)",
          minWidth: 110,
          width: 180,
          maxWidth: "100%",
          flex: "1 1 140px",
          boxSizing: "border-box",
        }}
      >
        <Search size={13} style={{ color: "var(--muted)", flex: "none" }} aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          placeholder={placeholder}
          aria-label="查找文本"
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          {...ime.compositionProps}
          onFocus={() => setInputFocused(true)}
          onBlur={() => {
            setInputFocused(false);
            ime.onBlur();
          }}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={handleKeyDown}
          style={{
            appearance: "none",
            WebkitAppearance: "none",
            border: 0,
            outline: "none",
            background: "transparent",
            color: "var(--ink)",
            fontFamily: "var(--font-mono)",
            fontSize: fs(12),
            lineHeight: 1.2,
            width: "100%",
            minWidth: 0,
            padding: 0,
          }}
        />
      </div>

      {countLabel ? (
        <span
          className="mono"
          data-testid="pane-find-count"
          aria-live="polite"
          title={status ?? (hasError ? error : undefined)}
          style={{
            fontSize: fs(11),
            fontWeight: 600,
            whiteSpace: "nowrap",
            padding: "2px 6px",
            borderRadius: 6,
            fontVariantNumeric: "tabular-nums",
            background: hasError || isNoMatches ? "var(--blush-soft)" : "var(--surface-2)",
            color: hasError || isNoMatches ? "var(--blush-text)" : "var(--muted)",
            flex: "none",
          }}
        >
          {countLabel}
        </span>
      ) : null}

      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 5,
          flex: "none",
          marginLeft: "auto",
        }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 2, flex: "none" }}>
          <button
            type="button"
            title="区分大小写"
            aria-label="区分大小写"
            aria-pressed={options.caseSensitive}
            style={toggleStyle(options.caseSensitive)}
            onClick={() => onOptionsChange({ ...options, caseSensitive: !options.caseSensitive })}
          >
            Aa
          </button>
          <button
            type="button"
            title="全词匹配"
            aria-label="全词匹配"
            aria-pressed={options.wholeWord}
            style={toggleStyle(options.wholeWord)}
            onClick={() => onOptionsChange({ ...options, wholeWord: !options.wholeWord })}
          >
            Ab
          </button>
          <button
            type="button"
            title="正则表达式"
            aria-label="正则表达式"
            aria-pressed={options.regex}
            style={toggleStyle(options.regex)}
            onClick={() => onOptionsChange({ ...options, regex: !options.regex })}
          >
            .*
          </button>
        </div>

        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 2,
            flex: "none",
            paddingLeft: 4,
            borderLeft: "1px solid var(--line, var(--divider))",
          }}
        >
          <button
            type="button"
            title="上一个匹配 (⇧Enter)"
            aria-label="上一个匹配"
            disabled={navDisabled}
            onClick={onPrev}
            style={{
              ...NAV_BTN_BASE,
              opacity: navDisabled ? 0.38 : 1,
              cursor: navDisabled ? "default" : "pointer",
            }}
          >
            <ChevronUp size={14} />
          </button>
          <button
            type="button"
            title="下一个匹配 (Enter)"
            aria-label="下一个匹配"
            disabled={navDisabled}
            onClick={onNext}
            style={{
              ...NAV_BTN_BASE,
              opacity: navDisabled ? 0.38 : 1,
              cursor: navDisabled ? "default" : "pointer",
            }}
          >
            <ChevronDown size={14} />
          </button>
          <button
            type="button"
            title="关闭查找 (Esc)"
            aria-label="关闭查找"
            onClick={handleClose}
            style={NAV_BTN_BASE}
          >
            <X size={13} />
          </button>
        </div>
      </div>
    </div>
  );
}
