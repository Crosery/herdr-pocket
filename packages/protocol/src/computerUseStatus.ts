import type {
  ComputerUseDeviceSummary,
  ComputerUsePlatform,
  ComputerUseRuntimeMode,
  ComputerUseSessionSummary,
  ComputerUseUpstreamInfo,
} from "./computerUseContracts.ts";

/** Local capabilities and the last completed slow-probe snapshot, not permission to act. */
export interface ComputerUseStatus {
  enabled: boolean;
  installed: boolean;
  desktopReady?: boolean;
  androidReady?: boolean;
  runtimeMode?: ComputerUseRuntimeMode;
  platform: ComputerUsePlatform;
  arch: string;
  supported: boolean;
  backgroundControlSupported: boolean;
  agentDesktopSupported: boolean;
  androidAdbAvailable: boolean;
  version?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  autoUpdateEnabled?: boolean;
  installPath?: string;
  source?: "managed" | "system" | "none";
  upstream: ComputerUseUpstreamInfo;
  sessions: ComputerUseSessionSummary[];
  devices?: ComputerUseDeviceSummary[];
  note?: string;
  /** Omitted when unsupported or not yet read. Applies across apps and sessions of this OS user. */
  windowMoveConsentAlways?: boolean;
  /** A single background probe is updating the snapshot. */
  refreshing?: boolean;
  /** Suggest a next step for this host. Never a grant or a request to perform it. */
  repairAction?: "enable_opencu" | "install_opencu";
}
