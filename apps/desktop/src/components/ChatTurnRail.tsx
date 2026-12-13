import { memo, useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import type { ChatFoldRow } from "../lib/chatFold";

interface TurnRailItem {
  id: string;
  kind: "user" | "peer";
  index: number;
  label: string;
  preview: string;
}

const MIN_TURNS_FOR_RAIL = 2;
const MAX_PREVIEW_CHARS = 44;
const MAX_VISIBLE_TICKS = 28;

function extractTurnPreview(raw: string): string {
  const firstLine = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstLine) return "空消息";
  const cleaned = firstLine.replace(/\s+/g, " ");
  return cleaned.length > MAX_PREVIEW_CHARS ? `${cleaned.slice(0, MAX_PREVIEW_CHARS - 1)}…` : cleaned;
}

export function extractChatTurnRailItems(rows: readonly ChatFoldRow[]): TurnRailItem[] {
  const out: TurnRailItem[] = [];
  let idx = 0;
  for (const row of rows) {
    if (row.kind === "user") {
      idx += 1;
      out.push({
        id: row.id,
        kind: "user",
        index: idx,
        label: `第 ${idx} 轮`,
        preview: extractTurnPreview(row.text || ""),
      });
    } else if (row.kind === "peer") {
      idx += 1;
      const latest = row.messages.at(-1)?.text ?? "";
      const alias = row.peer.alias?.trim() || "协作消息";
      out.push({
        id: row.id,
        kind: "peer",
        index: idx,
        label: `协作 · ${alias}`,
        preview: extractTurnPreview(latest),
      });
    }
  }
  return out;
}

export interface ChatTurnRailProps {
  rows: readonly ChatFoldRow[];
  scrollRef: RefObject<HTMLDivElement | null>;
}

/**
 * DeepSeek Harness-inspired ultra-minimal floating left-edge conversation turn scrubber.
 * Shows hairline ticks for user prompts and HRP peer handoffs; hovering smoothly reveals
 * a frosted-glass jump directory without ever obscuring chat prose.
 */
export const ChatTurnRail = memo(function ChatTurnRail({ rows, scrollRef }: ChatTurnRailProps) {
  const turns = useMemo(() => extractChatTurnRailItems(rows), [rows]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [hovered, setHovered] = useState(false);

  const displayTurns = useMemo(
    () => (turns.length > MAX_VISIBLE_TICKS ? turns.slice(-MAX_VISIBLE_TICKS) : turns),
    [turns],
  );

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || displayTurns.length < MIN_TURNS_FOR_RAIL) return;

    const syncActive = () => {
      const topLine = scroller.getBoundingClientRect().top + 88;
      let currentId = displayTurns[0]?.id ?? null;
      for (const item of displayTurns) {
        const node = scroller.querySelector<HTMLElement>(`[data-turn-row-id="${CSS.escape(item.id)}"]`);
        if (!node) continue;
        if (node.getBoundingClientRect().top <= topLine) {
          currentId = item.id;
        } else {
          break;
        }
      }
      setActiveId(currentId);
    };

    syncActive();
    scroller.addEventListener("scroll", syncActive, { passive: true });
    return () => scroller.removeEventListener("scroll", syncActive);
  }, [displayTurns, scrollRef]);

  const jumpToTurn = useCallback(
    (id: string) => {
      const scroller = scrollRef.current;
      if (!scroller) return;
      const node = scroller.querySelector<HTMLElement>(`[data-turn-row-id="${CSS.escape(id)}"]`);
      if (!node) return;
      node.scrollIntoView({ behavior: "smooth", block: "start" });
      setActiveId(id);
    },
    [scrollRef],
  );

  if (displayTurns.length < MIN_TURNS_FOR_RAIL) return null;

  return (
    <nav
      className={`chat-turn-rail${hovered ? " is-open" : ""}`}
      aria-label="对话轮次导航"
      data-testid="chat-turn-rail"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div className="chat-turn-rail-ticks" aria-hidden="true">
        {displayTurns.map((item) => (
          <span
            key={item.id}
            className={`chat-turn-tick kind-${item.kind}${activeId === item.id ? " is-active" : ""}`}
          />
        ))}
      </div>

      {hovered ? (
        <div className="chat-turn-rail-pop" role="list">
          <div className="chat-turn-rail-pop-head">
            <span>对话轮次</span>
            <span className="mono num">{turns.length}</span>
          </div>
          <div className="chat-turn-rail-pop-list">
            {displayTurns.map((item) => (
              <button
                key={item.id}
                type="button"
                role="listitem"
                className={`chat-turn-rail-item kind-${item.kind}${activeId === item.id ? " is-active" : ""}`}
                onClick={() => jumpToTurn(item.id)}
              >
                <span className="chat-turn-rail-item-meta">
                  <span className={`chat-turn-dot kind-${item.kind}`} aria-hidden="true" />
                  <span className="truncate">{item.label}</span>
                </span>
                <span className="chat-turn-rail-item-preview truncate">{item.preview}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </nav>
  );
});
