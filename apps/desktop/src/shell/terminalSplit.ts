import { parseAgentKey } from "@herdr-pocket/protocol";
import { MAX_SPLIT_LEAVES_PER_TAB } from "./splitTree";
import { shellStore, splitTabPane, tabLeaves, type SplitDirection } from "./shellStore";
import { flushHostNow, registerPendingSplitPlacement, syncHostNow } from "./herdrDocSync";

export type SplitTarget = { tabId: string; paneId: string; direction: SplitDirection };

export const noSplitTarget = "先在工作台打开要分屏的标签。";

// A dropped snapshot may no longer list this agent. An explicit terminal
// still belongs to its original machine, never to the next online host.
export function splitAnchorHost(activeHost?: string, agentKey?: string, documentHost?: string) {
  return activeHost ?? (agentKey ? parseAgentKey(agentKey)?.deviceId : undefined) ?? documentHost;
}

// Reserve a slot before asking a host to create a process. Two distinct requests
// against the last free slot must not both start a terminal.
export function reserveTerminalSplit(target: SplitTarget, reservations: Map<string, number>) {
  const { tabs, workbenchMode } = shellStore.get();
  const tab = tabs.find(t => t.id === target.tabId);
  if (!tab || workbenchMode !== "work") return noSplitTarget;
  const leaves = tabLeaves(tab);
  if (!leaves.some(l => l.id === target.paneId)) return "原窗格已关闭，请重新选择。";
  const reserved = reservations.get(tab.id) ?? 0;
  if (leaves.length + reserved >= MAX_SPLIT_LEAVES_PER_TAB) {
    return `每个标签最多分成 ${MAX_SPLIT_LEAVES_PER_TAB} 个窗格。请先关闭一个窗格，或新建标签。`;
  }
  reservations.set(tab.id, reserved + 1);
  return () => {
    const remaining = (reservations.get(tab.id) ?? 1) - 1;
    if (remaining) reservations.set(tab.id, remaining);
    else reservations.delete(tab.id);
  };
}

/** The host may push the document before the response. Adopt a matching
 * terminal once, never map an obsolete pane ID to whichever pane has focus. */
export function placeTerminalSplit(target: SplitTarget, hostId: string, agentKey: string, terminalId: string, newPaneId?: string) {
  const tab = shellStore.get().tabs.find(t => t.id === target.tabId);
  if (!tab) return false;
  const leaves = tabLeaves(tab);
  if (leaves.some(l => l.content.kind === "agent" && l.content.agentKey === agentKey)) return true;
  if (!leaves.some(l => l.id === target.paneId)) return false;
  const pane = splitTabPane(
    tab.id, target.paneId, target.direction, { kind: "agent", agentKey, mode: "term" },
    { newPaneId, dedupeOtherTabs: true },
  );
  if (!pane) return false;
  if (newPaneId) {
    void syncHostNow(hostId);
  } else {
    if (terminalId) registerPendingSplitPlacement(hostId, {
      terminalId, agentKey, targetTabId: tab.id, targetDocTabId: tab.docTabId,
      anchorPaneId: target.paneId, direction: target.direction,
    });
    void flushHostNow(hostId);
  }
  return true;
}

// A timeout is not evidence that the command failed. Retrying by creating a
// second terminal can strand the first one on the remote computer.
export function uncertainSplit(error: unknown, created = false): boolean {
  if (created) return true;
  if (!error || typeof error !== "object") return false;
  const { code, uncertain } = error as { code?: string; uncertain?: boolean };
  return uncertain === true || code === "timeout";
}
