/** Workspace value contracts. No runtime stores, navigation or React views. */
import type { SubSession } from "@herdr-pocket/protocol";

export type SettingsSection =
  | "general"
  | "connection"
  | "quotas"
  | "voice"
  | "notifications"
  | "plugins"
  | "browser"
  | "updates"
  | "performance"
  | "logs"
  | "experimental"
  | "about";

/** Settings frame sections, Herdr's order first, then ours. */
export type FrameSection =
  | "look"
  | "keyboard"
  | "machines"
  | "quotas"
  | "alerts"
  | "updates"
  | "privacy"
  | "voice"
  | "plugins"
  | "browser"
  | "performance"
  | "logs"
  | "experimental"
  | "about";

export type SplitDirection = "left" | "right" | "up" | "down";
export type SplitAxis = "row" | "column";

export type PaneContent =
  | { kind: "agent"; agentKey: string; mode?: "chat" | "term" }
  | {
      kind: "file";
      agentKey: string;
      path: string;
      title: string;
      absPath?: string;
      line?: number;
      endLine?: number;
      spaceKey?: string | null;
    }
  | {
      kind: "web";
      webId: string;
      url: string;
      title: string;
      browserSpaceId?: string;
      spaceKey?: string | null;
      globalPinned?: boolean;
    }
  | {
      kind: "portal";
      hostId: string;
      agentKey: string;
      title: string;
      activePortalId?: string;
      spaceKey?: string | null;
    }
  | {
      kind: "ai-browser";
      hostId: string;
      spaceId: string;
      title: string;
      portalId?: string;
      spaceKey?: string | null;
      globalPinned?: boolean;
    }
  | {
      kind: "diff";
      deviceId: string;
      agentKey?: string;
      cwd: string;
      path: string;
      staged: boolean;
      commit?: string;
      title: string;
      spaceKey?: string | null;
    }
  | {
      kind: "tasks";
      title: string;
      spaceKey?: string | null;
      globalPinned?: boolean;
    };

export interface SplitLeafNode {
  type: "leaf";
  id: string;
  weight: number;
  content: PaneContent;
}

export interface SplitBranchNode {
  type: "split";
  id: string;
  axis: SplitAxis;
  weight: number;
  children: SplitNode[];
}

export type SplitNode = SplitLeafNode | SplitBranchNode;

export interface TabSplitState {
  root: SplitNode;
  focusedPaneId: string;
  zoomedPaneId?: string | null;
}

export type AgentPaneMode = "chat" | "term";

export interface TabSplitFields {
  mountKey?: string;
  primaryPaneId?: string;
  split?: TabSplitState;
  docHostId?: string;
  docSpaceId?: string;
  docSpaceName?: string;
  docTabId?: string;
  docTabName?: string;
}

export type AgentTab = TabSplitFields & { id: string; kind: "agent"; agentKey: string; mode?: AgentPaneMode };
export type FileTab = TabSplitFields & {
  id: string;
  kind: "file";
  resolvedFrom?: string[];
  agentKey: string;
  path: string;
  title: string;
  absPath?: string;
  line?: number;
  endLine?: number;
  spaceKey?: string | null;
};
export type WebTab = TabSplitFields & {
  id: string;
  kind: "web";
  webId?: string;
  url: string;
  title: string;
  browserSpaceId?: string;
  spaceKey?: string | null;
  globalPinned?: boolean;
};
export type PortalTab = TabSplitFields & {
  id: string;
  kind: "portal";
  hostId: string;
  agentKey: string;
  title: string;
  activePortalId?: string;
  spaceKey?: string | null;
};
export type AiBrowserTab = TabSplitFields & {
  id: string;
  kind: "ai-browser";
  hostId: string;
  spaceId: string;
  title: string;
  portalId?: string;
  spaceKey?: string | null;
  globalPinned?: boolean;
};
export type DiffTab = TabSplitFields & {
  id: string;
  kind: "diff";
  deviceId: string;
  agentKey?: string;
  cwd: string;
  path: string;
  staged: boolean;
  commit?: string;
  title: string;
  spaceKey?: string | null;
};
export type TasksTab = TabSplitFields & {
  id: string;
  kind: "tasks";
  title: string;
  spaceKey?: string | null;
  globalPinned?: boolean;
};
export type ShellTab = AgentTab | FileTab | WebTab | DiffTab | PortalTab | AiBrowserTab | TasksTab;

/** Top-level workspace layout mode: Work, Pure Assistant, or Standalone Tasks page. */
export type WorkbenchMode = "work" | "assistant" | "tasks";

/** Side panel sections (Herdr: files / changes; ours adds git, 小羊, and subagent aside). */
export type PanelId = "files" | "git" | "assistant" | "subagent";

export interface SubagentAside {
  agentKey: string;
  sub: SubSession;
  trail: SubSession[];
}

export interface AgentSpaceRef {
  cwd?: string;
  deviceId: string;
  where?: string;
  spaceId?: string;
  spaceName?: string;
}

export interface ShellState {
  tabs: ShellTab[];
  active: string | null;
  /** Sidebar Space filter (`${deviceId}\u0000${spaceName}`), or null when showing all spaces. */
  selectedSpace: string | null;
  /** Remembered active tab per space (`ALL_SPACES_KEY` for unfiltered view). */
  activeBySpace: Record<string, string | null>;
  /** Per-space tab navigation history stack so closing a jumped-to file/image returns strictly one level back. */
  navHistoryBySpace?: Record<string, string[]>;
  /** Transient map from opened preview tab ID -> agent key shown in PeekOverlay before opening. */
  peekReturnByTab?: Record<string, string>;
  /** The side panel's section, or null when the panel is hidden. */
  panel: PanelId | null;
  /** Remembered side panel section per space (`ALL_SPACES_KEY` for unfiltered view). */
  panelBySpace?: Record<string, PanelId | null>;
  panelWidth: number;
  /** Subagent currently opened in the right-hand side panel. */
  subagentAside: SubagentAside | null;
  /** The settings frame's section, or null when it is closed. */
  settings: FrameSection | null;
  /** Optional sub-tab hint when opening a settings section (e.g. "themes" in plugins). */
  settingsSubTab: string | null;
  /** The palette: all commands, or "jump" (agents and tabs only, from the brand row's search). */
  palette: false | "command" | "jump";
  /** Agent shown in the peek overlay (a sub-agent or a row opened without a tab). */
  peek: string | null;
  /** Browser spaces overlay open state (transient, not persisted). */
  browserHubOpen: boolean;
  /** Live interactive browser/portal docked inside Pure Assistant Stage (transient, not persisted). */
  assistantInlineBrowser: AssistantInlineBrowserTarget | null;
  /** Session Recovery / `/resume` modal open state (transient, not persisted). */
  recoveryOpen: boolean;
  /** Optional pre-scope seed passed by `/resume [query]` in ChatUI (transient, not persisted). */
  recoverySeed: RecoveryModalSeed | null;
  /** Top-left Mode Switcher: `"work"` (default workbench) vs `"assistant"` (pure Xiaoyang stage). */
  workbenchMode: WorkbenchMode;
  /** Non-null when user jumped from Pure Assistant Mode straight into an Agent in Work Mode. */
  returnToAssistantFromAgent: string | null;
}

export type AssistantInlineBrowserTarget =
  | {
      kind: "ai-browser";
      hostId: string;
      spaceId: string;
      portalId?: string;
      title: string;
      fromPip?: boolean;
    }
  | {
      kind: "native-browser";
      browserSpaceId: string;
      webId: string;
      url: string;
      title: string;
      fromPip?: boolean;
    }
  | {
      kind: "portal";
      hostId: string;
      portalId: string;
      agentKey: string;
      title: string;
      fromPip?: boolean;
    };

export interface RecoveryModalSeed {
  hostId?: string;
  hostName?: string;
  cwd?: string;
  harness?: string;
  initialQuery?: string;
  agentKey?: string;
  /** Terminal address (`agent.localId`) of the active instance for in-place `/resume`. */
  localId?: string;
  /** Space name of the active instance so resumed sessions land in the exact same space. */
  space?: string;
  agentTitle?: string;
  agentStatus?: string;
  currentSessionKey?: string;
  source?: "slash_resume" | "topbar";
}
