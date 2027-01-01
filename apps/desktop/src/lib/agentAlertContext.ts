import { hasPromptEvidence } from "./agentPromptEvidence";
import { noticeIdentity, type Agent, type SpaceInfo } from "@herdr-pocket/protocol";
import { currentWorkspace } from "./workspaceAccess";
import type { ShellState } from "./workspaceModel";
import { getAgentByKeyIndex, liveStore } from "./store";

type ViewState = Pick<ShellState, "tabs" | "active" | "selectedSpace" | "activeBySpace"> &
  Partial<Pick<ShellState, "workbenchMode" | "peek" | "settings">>;

/** null: no reliable view yet. An empty set is a known view (e.g. a file or assistant). */
export type VisibleAgentKeys = ReadonlySet<string> | null;

export function visibleAgentKeys(
  state: ViewState | undefined = currentWorkspace()?.store.get(),
  byKey: ReadonlyMap<string, Agent> = getAgentByKeyIndex(liveStore.get().agents),
  spaces: Record<string, readonly SpaceInfo[]> = liveStore.get().spaces,
): Set<string> | null {
  if (!state) return null;
  const visible = new Set<string>();
  if (state.settings) return visible;
  if (state.peek) return visible.add(state.peek);
  if (state.workbenchMode === "assistant" || state.workbenchMode === "tasks") return visible;
  const view = currentWorkspace();
  if (!view) return null;
  const id = view.activeTabIdForSpace(state, key => byKey.get(key), spaces);
  const tab = state.tabs.find(t => t.id === id);
  if (!tab) return state.selectedSpace ? visible : null;
  for (const leaf of view.tabLeaves(tab)) {
    if (tab.split?.zoomedPaneId && leaf.id !== tab.split.zoomedPaneId) continue;
    if (leaf.content.kind === "agent") visible.add(leaf.content.agentKey);
  }
  return visible;
}

/** OS banner suppression is window-wide. Audio is scoped to the actual surface instead.
 * Only a missing agent/context falls back to the conservative window preference. */
export function silenceForFocus(
  windowFocused: boolean,
  suppressUnknown: boolean,
  agentKey?: string,
  visible?: VisibleAgentKeys,
): boolean {
  if (!windowFocused) return false;
  if (!agentKey) return suppressUnknown;
  return (visible === undefined ? visibleAgentKeys() : visible)?.has(agentKey) ?? suppressUnknown;
}

/** A snapshot label cannot trigger an approval chime. Errors have their own category. */
export function unconfirmedPrompt(agent?: Partial<Agent>): boolean {
  return !agent || !hasPromptEvidence(agent);
}

/** An explicit relay decision may be independent of the terminal (or precede the first
 * snapshot). Never use it to resurrect a withdrawn request or retarget a different turn. */
export function unconfirmedRelayPrompt(agent: Agent | undefined, verdict?: string, targetIdentity?: string): boolean {
  if (!agent) return verdict !== "decide";
  const current = targetIdentity && noticeIdentity(agent);
  if (current && current !== targetIdentity) return true;
  if (agent.status === "blocked" || agent.interaction || agent.errored || agent.dormant || agent.isShell || agent.exitedToShell || agent.subscreen) {
    return !hasPromptEvidence(agent);
  }
  return verdict !== "decide";
}
