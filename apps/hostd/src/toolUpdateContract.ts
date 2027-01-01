import type { GuardedUpdateMode, HostdUpdateReceipt, HostToolId, HostTools, ToolUpdateItemResult, UpdateChannel } from "@herdr-pocket/protocol";
import type { downloadWithResilience } from "./computerUseRuntime.ts";

export type StageId = "hc" | "uniflo";

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface AppLatestTarget {
  url: string;
  sha256: string;
}

export interface AppLatestManifest {
  version: string;
  targets?: Record<string, AppLatestTarget>;
}

export interface ToolUpdateDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
  hostVersion?: string;
  runCmd?: (cmd: string, args: string[], timeoutMs: number) => Promise<ExecResult>;
  fetchText?: (url: string, timeoutMs: number) => Promise<string>;
  fetchBytes?: (url: string, timeoutMs: number) => Promise<Buffer>;
  findPrograms?: (names: string[]) => Promise<Map<string, string>>;
  hcBin?: () => string;
  hc?: {
    version?: string;
    available: () => Promise<boolean>;
    hello: () => Promise<{ version?: string; generation?: number } | undefined>;
  };
  app?: {
    ls: () => Promise<unknown>;
    command: (cmd: any, args: Record<string, unknown>) => Promise<unknown>;
  };
  herdrAppPlaces?: (platform?: NodeJS.Platform, home?: string, env?: NodeJS.ProcessEnv) => string[];
  herdrAppVersion?: (places?: string[]) => Promise<string | undefined>;
  getTools: () => HostTools;
  setToolVersion: (id: "hc" | "herdr" | "uniflo" | "app", version: string | undefined) => void;
  setLatestVersion: (id: "hc" | "herdr" | "uniflo" | "app" | "hostd", version: string | undefined) => void;
  refreshUpstream: () => Promise<void>;
  getToolBin: (id: "herdr" | "uniflo") => string | undefined;
  setToolBin: (id: "herdr" | "uniflo", bin: string) => void;
  updateHostd?: (
    onProgress?: (message: string) => void,
    opts?: { force?: boolean; mode?: GuardedUpdateMode },
  ) => Promise<ToolUpdateItemResult>;
  hostdHandoff?: () => HostdUpdateReceipt | undefined;
  resumeRollback?: (handoffId: string) => Promise<void>;
  automaticEnabled?: (id: HostToolId) => boolean;
  isManagedInstall?: () => boolean;
  channel?: () => UpdateChannel;
  busy?: (id: HostToolId) => boolean | Promise<boolean>;
  busyReasons?: () => string[];
  download?: typeof downloadWithResilience;
  stage?: (id: StageId) => Promise<ToolUpdateItemResult>;
  log?: (msg: string) => void;
}
