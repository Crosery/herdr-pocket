import { useEffect } from "react";
import type { Agent } from "@herdr-pocket/protocol";
import { agentSpace, agentTitle } from "../lib/store";
import { canUseChatUi } from "../shell/agentInfo";

export interface QuickMenuState {
  agent: Agent;
  x: number;
  y: number;
  /** Bottom sheet (long press, narrow windows) instead of a menu at the pointer. */
  sheet: boolean;
}

/** Quick actions for an agent row: a menu at the pointer, or a bottom sheet on touch / narrow windows. */
export function AgentQuickMenu({
  state,
  onClose,
  onOpen,
  onNewHere,
  onCopyPath,
}: {
  state: QuickMenuState;
  onClose: () => void;
  onOpen: (tab: "chat" | "term") => void;
  onNewHere: () => void;
  onCopyPath: () => void;
}) {
  const space = agentSpace(state.agent);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);
  const item = (label: string, fn: () => void, disabled = false) => (
    <button
      className="menu-item"
      role="menuitem"
      disabled={disabled}
      onClick={() => {
        onClose();
        fn();
      }}
    >
      {label}
    </button>
  );
  const items = (
    <>
      {canUseChatUi(state.agent) ? item("打开对话", () => onOpen("chat")) : null}
      {item("看终端", () => onOpen("term"))}
      {item(space ? `在「${space}」再开一个` : "在这台电脑再开一个", onNewHere)}
      {item("复制文件夹路径", onCopyPath, !state.agent.cwd)}
    </>
  );
  if (state.sheet) {
    return (
      <div className="sheet-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
        <div className="action-sheet" role="menu" aria-label={agentTitle(state.agent)}>
          <div className="action-sheet-title truncate">{agentTitle(state.agent)}</div>
          {items}
          <button className="menu-item action-sheet-cancel" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="ctx-backdrop" onPointerDown={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }}>
      <div
        className="ctx-menu"
        role="menu"
        style={{ left: Math.min(state.x, window.innerWidth - 200), top: Math.min(state.y, window.innerHeight - 190) }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        {items}
      </div>
    </div>
  );
}
