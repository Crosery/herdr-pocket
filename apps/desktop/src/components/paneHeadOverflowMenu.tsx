import { Activity, Layers, MessageSquare, Terminal, type LucideIcon } from "lucide-react";
import { floatingDockStore, selectFloatingOverlaySummary } from "../lib/floatingDock";
import type { ChatTerminalMode } from "./ChatTerminalModeSwitch";

export const OPEN_RUNTIME_INSPECTOR_EVENT = "pocket:open-runtime-inspector";

export interface PaneHeadMenuItemProps {
  label: string;
  keys?: string;
  icon?: LucideIcon;
  onClick: () => void;
  disabled?: boolean;
}

export type PaneHeadMenuItemComponent = (props: PaneHeadMenuItemProps) => React.ReactNode;

/**
 * Resolves a visible bounding rect for anchoring runtime popovers.
 * When inline pane-head triggers are collapsed by narrow `@container panehead`
 * rules, `el.getBoundingClientRect()` is zero-sized; fall back to the parent
 * `.v3-pane-head` so the popover stays anchored inside the viewport.
 */
export function resolveRuntimeAnchorRect(el: HTMLElement | null): DOMRect | null {
  if (!el) return null;
  const direct = el.getBoundingClientRect();
  if (direct.width > 0 && direct.height > 0) return direct;
  const head = el.closest(".v3-pane-head");
  if (!head) return direct;
  const headRect = head.getBoundingClientRect();
  return headRect.width > 0 && headRect.height > 0 ? headRect : direct;
}

export function dispatchOpenRuntimeInspector(agentKey: string, tab?: "ports" | "processes" | "todos" | "subs"): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_RUNTIME_INSPECTOR_EVENT, { detail: { agentKey, tab } }));
}

export interface PaneHeadOverflowMenuItemsProps {
  agentKey: string;
  mode?: ChatTerminalMode;
  canSwitchMode: boolean;
  onModeChange?: (next: ChatTerminalMode) => void;
  onToggleOverlays: (agentKey: string) => void;
  onCloseMenu: () => void;
  MenuItem: PaneHeadMenuItemComponent;
}

/**
 * Equivalent overflow menu entries for pane-head controls that collapse
 * under narrow `@container panehead` breakpoints (`<= 360px` / `<= 210px` / `<= 130px`),
 * ensuring zero lost capabilities at any viewport or split width.
 */
export function PaneHeadOverflowMenuItems({
  agentKey,
  mode,
  canSwitchMode,
  onModeChange,
  onToggleOverlays,
  onCloseMenu,
  MenuItem,
}: PaneHeadOverflowMenuItemsProps) {
  const overlaySummary = selectFloatingOverlaySummary(floatingDockStore.get(), agentKey);
  const overlayCount = overlaySummary.totalCount;
  const nextMode: ChatTerminalMode = mode === "term" ? "chat" : "term";

  return (
    <>
      <div className="menu-sep" />
      <MenuItem
        label="打开运行态检查器"
        icon={Activity}
        onClick={() => {
          onCloseMenu();
          dispatchOpenRuntimeInspector(agentKey);
        }}
      />
      {overlayCount > 0 ? (
        <MenuItem
          label={overlaySummary.tucked ? `展开 ${overlayCount} 个悬浮窗口` : `收纳 ${overlayCount} 个悬浮窗口`}
          icon={Layers}
          onClick={() => {
            onCloseMenu();
            onToggleOverlays(agentKey);
          }}
        />
      ) : null}
      {canSwitchMode && mode && onModeChange ? (
        <MenuItem
          label={nextMode === "chat" ? "切换到对话视图" : "切换到终端视图"}
          icon={nextMode === "chat" ? MessageSquare : Terminal}
          onClick={() => {
            onCloseMenu();
            onModeChange(nextMode);
          }}
        />
      ) : null}
    </>
  );
}
