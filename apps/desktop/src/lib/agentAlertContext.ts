import { canonicalUnifloHarnessId, type Agent, type SpaceInfo } from "@herdr-pocket/protocol";
import { activeTabIdForSpace, shellStore, tabLeaves, type ShellState } from "../shell/shellStore";
import { getAgentByKeyIndex, liveStore } from "./store";

type ViewState = Pick<ShellState, "tabs" | "active" | "selectedSpace" | "activeBySpace"> &
  Partial<Pick<ShellState, "workbenchMode" | "peek" | "settings">>;

/** null: no reliable view yet. An empty set is a known view (e.g. a file or assistant). */
export type VisibleAgentKeys = ReadonlySet<string> | null;

export function visibleAgentKeys(
  state: ViewState = shellStore.get(),
  byKey: ReadonlyMap<string, Agent> = getAgentByKeyIndex(liveStore.get().agents),
  spaces: Record<string, readonly SpaceInfo[]> = liveStore.get().spaces,
): Set<string> | null {
  const visible = new Set<string>();
  if (state.settings) return visible;
  if (state.peek) return visible.add(state.peek);
  if (state.workbenchMode === "assistant") return visible;
  const id = activeTabIdForSpace(state, key => byKey.get(key), spaces);
  const tab = state.tabs.find(t => t.id === id);
  if (!tab) return state.selectedSpace ? visible : null;
  for (const leaf of tabLeaves(tab)) {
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

// hc can publish a speculative review block before its host finishes reading the
// terminal. Do not infer an actionable prompt from a status label or free text.
export function needsPromptEvidence(agent: Pick<Agent, "harness">): boolean {
  return canonicalUnifloHarnessId(agent.harness) === "antigravity";
}

export function unconfirmedPrompt(
  agent?: Pick<Agent, "harness" | "interaction" | "errored">,
): boolean {
  return !!agent && !agent.errored && !agent.interaction?.kind && needsPromptEvidence(agent);
}
