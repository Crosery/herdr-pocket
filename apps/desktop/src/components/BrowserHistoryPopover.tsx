import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Clock, Globe, RotateCcw, Search, Trash2, X } from "lucide-react";
import {
  clearHistoryRange,
  createBrowserHistoryState,
  groupHistoryEntriesByDay,
  isImeComposingEvent,
  recordHistoryVisit,
  removeHistoryEntry,
  searchHistoryEntries,
  undoRemoveHistoryEntry,
  type BrowserHistoryClearRange,
  type BrowserHistoryDayGroup,
  type BrowserHistoryEntry,
  type BrowserHistoryState,
} from "../lib/browserUx";
import { createStore } from "../lib/store";
import { PocketButton, PocketIconButton, PocketInput, fs, overlayStore } from "./PocketUI";

const HISTORY_STORAGE_KEY = "herdr-pocket:browser-history:v1";

function loadPersistedHistory(): BrowserHistoryEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is BrowserHistoryEntry =>
        typeof item === "object" &&
        item !== null &&
        typeof item.url === "string" &&
        typeof item.title === "string" &&
        typeof item.visitedAt === "number" &&
        typeof item.visitCount === "number",
    );
  } catch {
    return [];
  }
}

function persistHistory(entries: readonly BrowserHistoryEntry[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(entries.slice(0, 500)));
  } catch {
    // ignore storage quota errors
  }
}

export const sharedBrowserHistoryStore = createStore<BrowserHistoryState>(
  createBrowserHistoryState(loadPersistedHistory()),
);

export function recordSharedBrowserHistory(visit: {
  url: string;
  title?: string;
  visitedAt?: number;
  faviconUrl?: string | null;
}): void {
  sharedBrowserHistoryStore.set((prev) => {
    const next = recordHistoryVisit(prev, {
      url: visit.url,
      title: visit.title,
      visitedAt: visit.visitedAt ?? Date.now(),
      faviconUrl: visit.faviconUrl,
    });
    if (next !== prev) {
      persistHistory(next.entries);
    }
    return next;
  });
}

export function removeSharedBrowserHistory(url: string): void {
  sharedBrowserHistoryStore.set((prev) => {
    const next = removeHistoryEntry(prev, url);
    if (next !== prev) {
      persistHistory(next.entries);
    }
    return next;
  });
}

export function undoRemoveSharedBrowserHistory(): void {
  sharedBrowserHistoryStore.set((prev) => {
    const next = undoRemoveHistoryEntry(prev);
    if (next !== prev) {
      persistHistory(next.entries);
    }
    return next;
  });
}

export function clearSharedBrowserHistory(range: BrowserHistoryClearRange): void {
  const now = Date.now();
  const tzOffsetMinutes = -new Date(now).getTimezoneOffset();
  sharedBrowserHistoryStore.set((prev) => {
    const next = clearHistoryRange(prev, range, now, tzOffsetMinutes);
    persistHistory(next.entries);
    return next;
  });
}

const GROUP_LABELS: Record<BrowserHistoryDayGroup, string> = {
  today: "今天",
  yesterday: "昨天",
  older: "更早",
};

function formatVisitedTime(epochMs: number): string {
  try {
    const d = new Date(epochMs);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  } catch {
    return "";
  }
}

function shortHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host || rawUrl;
  } catch {
    return rawUrl;
  }
}

export interface BrowserHistoryPopoverProps {
  open: boolean;
  anchorPos: { left: number; top: number } | null;
  historyState: BrowserHistoryState;
  onNavigate: (url: string) => void;
  onRemoveEntry: (url: string) => void;
  onUndoRemove: () => void;
  onClearRange: (range: BrowserHistoryClearRange) => void;
  onClose: () => void;
}

export function BrowserHistoryPopover({
  open,
  anchorPos,
  historyState,
  onNavigate,
  onRemoveEntry,
  onUndoRemove,
  onClearRange,
  onClose,
}: BrowserHistoryPopoverProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [query, setQuery] = useState("");
  const [confirmClearAll, setConfirmClearAll] = useState(false);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setConfirmClearAll(false);
      return;
    }
    overlayStore.set((prev) => ({ open: prev.open + 1 }));
    return () => {
      overlayStore.set((prev) => ({ open: Math.max(0, prev.open - 1) }));
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (panelRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingEvent(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    const onCloseAll = () => onClose();
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onCloseAll);
    window.addEventListener("pocket:close-popovers", onCloseAll);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onCloseAll);
      window.removeEventListener("pocket:close-popovers", onCloseAll);
    };
  }, [onClose, open]);

  const filtered = useMemo(
    () => searchHistoryEntries(historyState, query),
    [historyState, query],
  );

  const grouped = useMemo(() => {
    const now = Date.now();
    const tzOffsetMinutes = -new Date(now).getTimezoneOffset();
    return groupHistoryEntriesByDay(filtered, now, tzOffsetMinutes);
  }, [filtered]);

  if (!open || !anchorPos || typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label="浏览历史"
      data-testid="browser-history-popover"
      style={{
        position: "fixed",
        left: anchorPos.left,
        top: anchorPos.top,
        zIndex: 230,
        width: 360,
        maxWidth: "calc(100vw - 20px)",
        maxHeight: 460,
        display: "flex",
        flexDirection: "column",
        borderRadius: 12,
        border: "1px solid var(--divider)",
        background: "var(--surface)",
        boxShadow: "var(--shadow-lg)",
        color: "var(--ink)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "8px 10px",
          borderBottom: "1px solid var(--divider)",
          background: "var(--surface-2)",
        }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <Clock size={14} style={{ color: "var(--primary)", flex: "none" }} />
          <span style={{ fontWeight: 700, fontSize: fs(12.5) }}>浏览历史</span>
          <span
            className="mono"
            style={{
              fontSize: fs(10.5),
              color: "var(--muted)",
              padding: "1px 6px",
              borderRadius: 999,
              background: "var(--surface)",
              border: "1px solid var(--divider)",
            }}
          >
            {historyState.entries.length}
          </span>
        </div>
        <PocketIconButton size="sm" aria-label="关闭浏览历史" onClick={onClose}>
          <X size={13} />
        </PocketIconButton>
      </div>

      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 6,
          padding: "8px 10px",
          borderBottom: "1px solid var(--divider)",
        }}
      >
        <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
          <Search
            size={13}
            style={{
              position: "absolute",
              left: 9,
              color: "var(--faint)",
              pointerEvents: "none",
            }}
          />
          <PocketInput
            value={query}
            placeholder="搜索标题或网址…"
            aria-label="搜索浏览历史"
            style={{
              width: "100%",
              height: 28,
              paddingLeft: 28,
              paddingRight: 8,
              fontSize: fs(12),
              borderRadius: 8,
            }}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
            flexWrap: "wrap",
          }}
        >
          <span style={{ fontSize: fs(11), color: "var(--faint)" }}>清除记录：</span>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <PocketButton
              size="sm"
              variant="ghost"
              disabled={historyState.entries.length === 0}
              onClick={() => {
                setConfirmClearAll(false);
                onClearRange("last-hour");
              }}
            >
              近 1 小时
            </PocketButton>
            <PocketButton
              size="sm"
              variant="ghost"
              disabled={historyState.entries.length === 0}
              onClick={() => {
                setConfirmClearAll(false);
                onClearRange("today");
              }}
            >
              今天
            </PocketButton>
            <PocketButton
              size="sm"
              variant="ghost"
              disabled={historyState.entries.length === 0}
              onClick={() => setConfirmClearAll(true)}
            >
              全部
            </PocketButton>
          </div>
        </div>

        {confirmClearAll ? (
          <div
            className="inline-alert"
            role="status"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "6px 8px",
              borderRadius: 8,
              background: "var(--blush-soft)",
              color: "var(--blush-text)",
              fontSize: fs(11.5),
            }}
          >
            <span>确认清空全部历史记录？</span>
            <div style={{ display: "inline-flex", gap: 4, flex: "none" }}>
              <PocketButton size="sm" variant="ghost" onClick={() => setConfirmClearAll(false)}>
                取消
              </PocketButton>
              <PocketButton
                size="sm"
                variant="danger"
                onClick={() => {
                  setConfirmClearAll(false);
                  onClearRange("all");
                }}
              >
                清空
              </PocketButton>
            </div>
          </div>
        ) : null}

        {historyState.lastRemoved ? (
          <div
            role="status"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "5px 8px",
              borderRadius: 8,
              background: "var(--accent-soft)",
              color: "var(--accent-text)",
              fontSize: fs(11.5),
            }}
          >
            <span className="truncate" style={{ minWidth: 0 }}>
              已移除「{historyState.lastRemoved.title}」
            </span>
            <PocketButton size="sm" variant="soft" onClick={onUndoRemove}>
              <RotateCcw size={11} />
              <span>撤销</span>
            </PocketButton>
          </div>
        ) : null}
      </div>

      <div style={{ flex: "1 1 auto", overflowY: "auto", padding: "6px 6px 8px" }}>
        {grouped.length === 0 ? (
          <div
            style={{
              padding: "28px 14px",
              textAlign: "center",
              color: "var(--faint)",
              fontSize: fs(12),
            }}
          >
            {query.trim() ? "没有匹配的历史记录" : "暂无浏览历史记录"}
          </div>
        ) : (
          grouped.map((bucket) => (
            <div key={bucket.group} style={{ marginBottom: 8 }}>
              <div
                style={{
                  padding: "4px 8px",
                  fontSize: fs(10.5),
                  fontWeight: 700,
                  color: "var(--faint)",
                }}
              >
                {GROUP_LABELS[bucket.group]}
              </div>
              {bucket.entries.map((entry) => (
                <div
                  key={entry.url}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    borderRadius: 8,
                    padding: "4px 6px",
                  }}
                >
                  <button
                    type="button"
                    className="aib-menu-item"
                    style={{ flex: "1 1 auto", minWidth: 0, padding: "4px 6px" }}
                    onClick={() => {
                      onNavigate(entry.url);
                      onClose();
                    }}
                  >
                    <span
                      style={{
                        width: 20,
                        height: 20,
                        borderRadius: 6,
                        display: "grid",
                        placeItems: "center",
                        background: "var(--surface-2)",
                        color: "var(--muted)",
                        flex: "none",
                      }}
                    >
                      <Globe size={12} />
                    </span>
                    <span
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        minWidth: 0,
                        flex: "1 1 auto",
                        gap: 1,
                      }}
                    >
                      <span className="truncate" style={{ fontSize: fs(12), fontWeight: 600 }}>
                        {entry.title || shortHost(entry.url)}
                      </span>
                      <span
                        className="mono truncate"
                        style={{ fontSize: fs(10.5), color: "var(--faint)" }}
                      >
                        {entry.url}
                      </span>
                    </span>
                    <span
                      className="mono"
                      style={{
                        fontSize: fs(10.5),
                        color: "var(--faint)",
                        flex: "none",
                      }}
                    >
                      {entry.visitCount > 1 ? `×${entry.visitCount} · ` : ""}
                      {formatVisitedTime(entry.visitedAt)}
                    </span>
                  </button>
                  <PocketIconButton
                    size="sm"
                    tooltip="移除此记录"
                    aria-label={`移除历史 ${entry.title || entry.url}`}
                    onClick={() => onRemoveEntry(entry.url)}
                  >
                    <Trash2 size={12} />
                  </PocketIconButton>
                </div>
              ))}
            </div>
          ))
        )}
      </div>
    </div>,
    document.body,
  );
}
