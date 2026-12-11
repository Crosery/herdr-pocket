import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  Bot,
  Brain,
  Clock,
  Compass,
  Cpu,
  Eraser,
  FolderOpen,
  Gauge,
  GitBranch,
  GitCompare,
  Globe,
  HelpCircle,
  History,
  Keyboard,
  Layers,
  LogOut,
  Minimize2,
  Plug,
  PlusCircle,
  SearchCheck,
  Settings,
  Share2,
  ShieldCheck,
  Sliders,
  Sparkles,
  Target,
  TerminalSquare,
  UserCheck,
  Zap,
} from "lucide-react";
import type { SlashCommandItem } from "@herdr-pocket/protocol";
import { SLASH_CATEGORIES, slashCommandIconKind, type SlashCategory, type SlashIconKind } from "../lib/slashCommands";

const SLASH_PORTAL_Z_INDEX = 62;
const SLASH_PORTAL_ANCHOR_GAP_PX = 6;
const SLASH_PORTAL_VIEWPORT_MARGIN_PX = 8;
const SLASH_PORTAL_TOP_CLEARANCE_PX = 18;
const SLASH_PORTAL_MIN_HEIGHT_PX = 140;
const SLASH_PORTAL_MAX_HEIGHT_PX = 310;
const SLASH_PORTAL_WIDTH_INSET_PX = 8;
const SLASH_PORTAL_MIN_WIDTH_PX = 240;

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

interface SlashPortalPlacement {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
}

function computeSlashPortalPlacement(anchor: HTMLElement | null | undefined): SlashPortalPlacement | null {
  if (!anchor || typeof window === "undefined") return null;
  const rect = anchor.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const viewportW = window.innerWidth;
  const viewportH = window.innerHeight;
  const maxViewportW = Math.max(SLASH_PORTAL_MIN_WIDTH_PX, viewportW - SLASH_PORTAL_VIEWPORT_MARGIN_PX * 2);
  const width = Math.min(
    maxViewportW,
    Math.max(SLASH_PORTAL_MIN_WIDTH_PX, Math.round(rect.width - SLASH_PORTAL_WIDTH_INSET_PX)),
  );
  const rawLeft = Math.round(rect.left + SLASH_PORTAL_WIDTH_INSET_PX / 2);
  const left = Math.max(
    SLASH_PORTAL_VIEWPORT_MARGIN_PX,
    Math.min(rawLeft, viewportW - width - SLASH_PORTAL_VIEWPORT_MARGIN_PX),
  );
  const availAbove = Math.floor(rect.top - SLASH_PORTAL_TOP_CLEARANCE_PX);
  const maxViewportH = Math.max(SLASH_PORTAL_MIN_HEIGHT_PX, viewportH - SLASH_PORTAL_VIEWPORT_MARGIN_PX * 2);
  if (availAbove >= SLASH_PORTAL_MIN_HEIGHT_PX) {
    return {
      left,
      bottom: Math.max(
        SLASH_PORTAL_VIEWPORT_MARGIN_PX,
        Math.round(viewportH - (rect.top - SLASH_PORTAL_ANCHOR_GAP_PX)),
      ),
      width,
      maxHeight: Math.min(SLASH_PORTAL_MAX_HEIGHT_PX, Math.min(maxViewportH, availAbove)),
    };
  }
  return {
    left,
    top: SLASH_PORTAL_VIEWPORT_MARGIN_PX,
    width,
    maxHeight: Math.min(SLASH_PORTAL_MAX_HEIGHT_PX, maxViewportH),
  };
}

export function SlashKindIcon({ kind, size = 12 }: { kind: SlashIconKind; size?: number }) {
  const s = size;
  switch (kind) {
    case "usage":
      return <Gauge size={s} />;
    case "context":
      return <Layers size={s} />;
    case "help":
      return <HelpCircle size={s} />;
    case "keyboard":
      return <Keyboard size={s} />;
    case "status":
      return <Activity size={s} />;
    case "clear":
      return <Eraser size={s} />;
    case "compact":
      return <Minimize2 size={s} />;
    case "new":
      return <PlusCircle size={s} />;
    case "history":
      return <History size={s} />;
    case "branch":
      return <GitBranch size={s} />;
    case "share":
      return <Share2 size={s} />;
    case "exit":
      return <LogOut size={s} />;
    case "model":
      return <Cpu size={s} />;
    case "speed":
      return <Zap size={s} />;
    case "shield":
      return <ShieldCheck size={s} />;
    case "memory":
      return <Brain size={s} />;
    case "auth":
      return <UserCheck size={s} />;
    case "settings":
      return <Settings size={s} />;
    case "plan":
      return <Compass size={s} />;
    case "review":
      return <SearchCheck size={s} />;
    case "git":
      return <GitCompare size={s} />;
    case "mcp":
      return <Plug size={s} />;
    case "browser":
      return <Globe size={s} />;
    case "schedule":
      return <Clock size={s} />;
    case "workspace":
      return <FolderOpen size={s} />;
    case "goal":
      return <Target size={s} />;
    case "agents":
      return <Bot size={s} />;
    case "skill":
      return <Sparkles size={s} />;
    case "custom":
    default:
      return <Sliders size={s} />;
  }
}

export function SlashCommandPopup({
  commands,
  selectedIndex,
  category,
  onCategoryChange,
  onHoverIndex,
  onPick,
  harnessLabel,
  anchorRef,
}: {
  commands: SlashCommandItem[];
  selectedIndex: number;
  category: "all" | SlashCategory;
  onCategoryChange: (cat: "all" | SlashCategory) => void;
  onHoverIndex: (idx: number) => void;
  onPick: (cmd: SlashCommandItem) => void;
  harnessLabel: string;
  anchorRef?: RefObject<HTMLElement | null>;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const [portalPos, setPortalPos] = useState<SlashPortalPlacement | null>(() =>
    typeof document !== "undefined" ? computeSlashPortalPlacement(anchorRef?.current) : null,
  );

  useIsomorphicLayoutEffect(() => {
    if (!anchorRef || typeof window === "undefined" || typeof document === "undefined") {
      setPortalPos(null);
      return;
    }
    const update = () => {
      const next = computeSlashPortalPlacement(anchorRef.current);
      setPortalPos((prev) => {
        if (!prev && !next) return prev;
        if (
          prev &&
          next &&
          prev.left === next.left &&
          prev.top === next.top &&
          prev.bottom === next.bottom &&
          prev.width === next.width &&
          prev.maxHeight === next.maxHeight
        ) {
          return prev;
        }
        return next;
      });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && anchorRef.current) {
      ro = new ResizeObserver(update);
      ro.observe(anchorRef.current);
    }
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      ro?.disconnect();
    };
  }, [anchorRef]);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const row = list.querySelector<HTMLElement>(`[data-slash-idx="${selectedIndex}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  const usePortal = Boolean(anchorRef && portalPos && typeof document !== "undefined");
  const popupNode = (
    <div
      className="slash-pop"
      role="listbox"
      aria-label={`${harnessLabel} 斜杠命令`}
      style={
        usePortal && portalPos
          ? {
              position: "fixed",
              zIndex: SLASH_PORTAL_Z_INDEX,
              left: portalPos.left,
              right: "auto",
              ...(portalPos.top !== undefined
                ? { top: portalPos.top, bottom: "auto" }
                : { top: "auto", bottom: portalPos.bottom }),
              width: portalPos.width,
              maxHeight: portalPos.maxHeight,
            }
          : undefined
      }
    >
      <div className="slash-pop-head" style={{ flexShrink: 0 }}>
        <span className="slash-pop-title">
          <TerminalSquare size={12} />
          <span>{harnessLabel} · 斜杠命令</span>
        </span>
        <div className="slash-cats" role="tablist" aria-label="命令分类">
          {SLASH_CATEGORIES.map((c) => (
            <button
              key={c.id}
              type="button"
              role="tab"
              aria-selected={category === c.id}
              className={`slash-cat${category === c.id ? " on" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onCategoryChange(c.id)}
            >
              {c.label}
            </button>
          ))}
        </div>
      </div>

      <div ref={listRef} className="slash-pop-list">
        {commands.length === 0 ? (
          <div className="slash-pop-empty">没有匹配的斜杠命令</div>
        ) : (
          commands.map((cmd, idx) => {
            const on = idx === selectedIndex;
            const badge = cmd.source === "project" ? "项目" : cmd.source === "user" ? "全局" : null;
            const kind = slashCommandIconKind(cmd);
            return (
              <button
                key={`${cmd.name}-${cmd.source ?? "b"}`}
                type="button"
                role="option"
                aria-selected={on}
                data-slash-idx={idx}
                className={`slash-row${on ? " on" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onPick(cmd)}
                onMouseEnter={() => onHoverIndex(idx)}
              >
                <span className="slash-row-ic" data-cat={cmd.category ?? "session"}>
                  <SlashKindIcon kind={kind} />
                </span>
                <span className="slash-row-name mono">{cmd.name}</span>
                {cmd.argHint ? <span className="slash-row-arg mono">{cmd.argHint}</span> : null}
                <span className="slash-row-desc truncate">{cmd.description}</span>
                {badge ? <span className="slash-row-badge">{badge}</span> : null}
              </button>
            );
          })
        )}
      </div>

      <div className="slash-pop-foot" style={{ flexShrink: 0 }}>
        <span>↑↓ 选择</span>
        <span>·</span>
        <span>Tab / Enter 填入命令</span>
        <span>·</span>
        <span>Esc 关闭</span>
      </div>
    </div>
  );

  if (usePortal && typeof document !== "undefined") {
    return createPortal(popupNode, document.body);
  }
  return popupNode;
}
