import type { AgentSource } from "./agentIdentity.ts";

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

export type DeviceKind = "host" | "viewer";

export interface Device {
  /** Opaque, short-lived invitation correlation, never accepted as a pairing credential. */
  invitationId?: string;
  id: string;
  name: string;
  kind: DeviceKind;
  platform?: string; // darwin | linux | ios | android | h5-ios | h5-macos | ...
  online: boolean;
  /** Additive presence phase during Relay host-disconnect grace windows (`reconnecting` retains last agents snapshot). */
  connectionState?: "online" | "reconnecting" | "offline";
  /** Epoch ms when an active `reconnecting` grace window expires if the host has not returned. */
  graceExpiresAt?: number;
  createdAt: number; // epoch ms
  lastSeenAt: number; // epoch ms
  /** Agent sources a host can bridge, e.g. ["hc", "herdr", "uniflo"]. */
  sources?: AgentSource[];
  version?: string;
  /** Native app build identifier (e.g. iOS CFBundleVersion / Android versionCode), distinguishing builds with the same version. */
  appBuild?: string;
  capabilities?: import("./guardedIdleClose.ts").HostCapabilities;
  /** Live version inventory only. Query host.info for update policy and handoff receipts. */
  tools?: Omit<HostTools, "guard">;
  /** True when the browser/viewer has registered a hardware Passkey or persistent key anchor. */
  passkeyLinked?: boolean;
}

export type HostToolId = "app" | "herdr" | "hc" | "uniflo" | "hostd";
export type GuardedUpdateMode = "fleet" | "automatic";
/** Public projection of the supervisor ticket. No process, device or filesystem identifiers. */
export interface HostdUpdateReceipt {
  id: string;
  fromVersion: string;
  toVersion: string;
  status: "armed" | "healthy" | "deferred" | "rolled_back" | "failed" | "superseded";
  /** The old release is selected on disk. A busy replacement must drain before rollback. */
  rollbackPending?: boolean;
}
export interface ToolUpdateGuard {
  /** Effective per-computer policy. A viewer cannot enable this via tools.update. */
  autoInstall: boolean;
  /** False when hostd runs from a git checkout/unmanaged directory and cannot self-upgrade automatically. */
  managedInstall?: boolean;
  /** Verified on disk for next launch. This does not change a running daemon's version. */
  staged: Partial<Record<"hc" | "uniflo", string>>;
  /** Busy targets retained by this host for the next idle pass. */
  deferred: HostToolId[];
  /** Specific live reasons currently blocking idle updates (e.g. "agent:working", "control_rpc:browser.act"). */
  busyReasons?: string[];
  /** Last handoff for this installation. Only a matching healthy receipt confirms a restart. */
  hostd?: HostdUpdateReceipt;
}

export interface ToolUpdateItemResult {
  id: HostToolId;
  ok: boolean;
  status: "updated" | "up_to_date" | "restarting" | "staged" | "deferred" | "failed";
  /** Matches the supervisor receipt across process replacement. */
  handoffId?: string;
  fromVersion?: string;
  toVersion?: string;
  message: string;
}

export interface ToolUpdateJobSnapshot {
  jobId: string;
  /** Reserved by the host as soon as hostd joins. Survives a lost final job response. */
  handoffId?: string;
  running: boolean;
  targets: HostToolId[];
  completed: ToolUpdateItemResult[];
  current?: HostToolId;
  /** Optional human-readable live step message for the currently running target (e.g. downloading/verifying). */
  currentMessage?: string;
  tools: HostTools;
  hostVersion: string;
  startedAt: number;
  finishedAt?: number;
}

/**
 * Versions of the programs a host works with (`host.info` `tools`), each as the program itself
 * says; missing when not installed. `herdr` is the herdr terminal UI, `app` the Herdr desktop app
 * (dev.herdr.app): two programs with their own version numbers.
 */
export interface HostTools {
  herdr?: string;
  hc?: string;
  uniflo?: string;
  app?: string;
  /** Presence advertises guarded fleet support. Older daemons ignore the optional request mode. */
  guard?: ToolUpdateGuard;
  /** What hostd's daily check (`update.checkTools`) found upstream. */
  latest?: UpstreamLatest;
}

/**
 * The newest release each installed program can move to. hc: `core/latest.json` of the Herdr
 * release server, only when its `generation` is the installed core's (`hc update` stays within a
 * generation). app: `app/latest.json`. uniflo: `uniflo update --check`. A key is missing when that
 * program is not installed or did not answer yet; an older answer is kept while offline.
 */
export interface UpstreamLatest {
  hc?: string;
  app?: string;
  herdr?: string;
  uniflo?: string;
  hostd?: string;
  /** When a check last got an answer (ms since epoch). */
  checkedAt?: number;
}
