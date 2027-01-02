import type { SpaceInfo } from "@herdr-pocket/protocol";
import type {
  AgentSpaceRef, AssistantInlineBrowserTarget, FileTab, ShellState, ShellTab, SplitLeafNode,
} from "./workspaceModel";

/**
 * Narrow workspace capabilities for notifications, link routing and telemetry.
 * The desktop shell owns mutations and storage. Importing a low-level bridge or
 * parsing a file path must not initialize the shell, restore tabs or mount UI.
 */
interface WorkspaceAccess {
  store: { get(): ShellState; subscribe(listener: () => void): () => void };
  activeTabIdForSpace(
    state: Pick<ShellState, "tabs" | "active" | "selectedSpace" | "activeBySpace">,
    lookup: (key: string) => AgentSpaceRef | undefined,
    spaces?: Record<string, readonly Pick<SpaceInfo, "id" | "name">[]>,
  ): string | null;
  tabLeaves(tab: ShellTab): SplitLeafNode[];
  focusedLeafOfTab(tab: ShellTab): SplitLeafNode;
  revealAttentionAgent(agentKey: string): void;
  openFileTab(key: string, path: string, title: string, location: Pick<FileTab, "absPath" | "line" | "endLine">): void;
  openPortalTab(hostId: string, agentKey: string, title: string, opts?: { activePortalId?: string; spaceKey?: string | null; focus?: boolean }): void;
  openWebTab(url: string, title?: string, opts?: { spaceKey?: string | null }): void;
  closeTab(id: string): void;
  openAssistantInlineBrowser(target: AssistantInlineBrowserTarget): void;
}

let attached: WorkspaceAccess | undefined;
const waiting = new Set<(access: WorkspaceAccess) => void>();
export function attachWorkspace(access: WorkspaceAccess): void {
  attached = access;
  for (const listener of waiting) {
    waiting.delete(listener);
    listener(access);
  }
}

/** A background notification may predate the workspace. Resolve once, or
 * cancel on teardown, without loading a shell for an idle background viewer. */
export function whenWorkspaceReady(run: (access: WorkspaceAccess) => void): () => void {
  if (attached) run(attached);
  else waiting.add(run);
  return () => { waiting.delete(run); };
}

/** Headless/background notifications may arrive before a workspace exists. */
export function currentWorkspace(): WorkspaceAccess | undefined {
  return attached;
}

/** Never acknowledge navigation as successful if there is no desktop owner. */
export function workspace(): WorkspaceAccess {
  if (!attached) throw new Error("Desktop workspace is not attached");
  return attached;
}
