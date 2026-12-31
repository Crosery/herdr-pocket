import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { brandEnv } from "@herdr-pocket/protocol";
import { configDir, controlAddress } from "./platform.ts";

export interface HostConfig {
  server: string;
  token: string;
  deviceId: string;
  name: string;
  /** Direct links from phones on the same network or VPN (default on); `false` turns them off. */
  direct?: boolean;
  /** Port for direct links (default 7421; a busy one falls back to any free port). */
  directPort?: number;
  /** Automatically resume persisted agents after a crash/reboot (default on); `false` turns it off. */
  autoResume?: boolean;
  /** Explicit alias for post-crash/reboot auto-resume + idempotent continuation (default on; `false` turns it off). */
  autoResumeAfterCrash?: boolean;
  /**
   * Auto-resume policy after crash/reboot:
   * - `"working_first"` (default): recover previously-running (`working`) sessions first at full speed, then quietly restore remaining idle sessions without raising attention popups.
   * - `"working_only"`: auto-recover only previously-running (`working`) sessions and leave idle sessions for on-demand resume.
   */
  autoResumeMode?: "working_first" | "working_only";
  /** Continue interrupted work after a successful automatic launch. Defaults to enabled. */
  autoContinueOnRestart?: boolean;
}

export type RestoreSettingsPatch = Pick<HostConfig, "autoResume" | "autoResumeMode" | "autoContinueOnRestart">;
export interface RestoreSettingsState extends Required<RestoreSettingsPatch> {
  autoResumeLocked?: boolean;
  autoResumeModeLocked?: boolean;
  autoContinueLocked?: boolean;
}

export function restoreSettings(config: HostConfig, readOnly = false): RestoreSettingsState {
  const mode = brandEnv("AUTO_RESUME_MODE")?.trim();
  const forcedMode = mode === "working_first" || mode === "working_only" ? mode : undefined;
  const autoResumeLocked = readOnly || brandEnv("AUTO_RESUME") === "0";
  const autoContinueLocked = readOnly || brandEnv("AUTO_CONTINUE") === "0";
  return {
    autoResume: !autoResumeLocked && config.autoResume !== false && config.autoResumeAfterCrash !== false,
    autoResumeMode: forcedMode ?? (config.autoResumeMode === "working_only" ? "working_only" : "working_first"),
    autoContinueOnRestart: !autoContinueLocked && config.autoContinueOnRestart !== false && config.autoResumeAfterCrash !== false,
    autoResumeLocked,
    autoResumeModeLocked: readOnly || !!forcedMode,
    autoContinueLocked,
  };
}

export function isRestoreSettingsPatch(input: unknown): input is RestoreSettingsPatch {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  return Object.entries(input).every(([key, value]) =>
    key === "autoResumeMode" ? value === "working_first" || value === "working_only"
      : (key === "autoResume" || key === "autoContinueOnRestart") && typeof value === "boolean",
  );
}

export const CONFIG_DIR = configDir();
export const CONFIG_PATH = join(CONFIG_DIR, "hostd.json");
/** Unix socket, or a named pipe on Windows. */
export const CONTROL_SOCKET = controlAddress(CONFIG_DIR);
/** The Windows background service's own channel (start, stop, restart). */
export const SERVICE_SOCKET = controlAddress(CONFIG_DIR, undefined, "service");

export function loadConfig(path = CONFIG_PATH): HostConfig | null {
  if (!existsSync(path)) return null;
  try {
    const c = JSON.parse(readFileSync(path, "utf8")) as HostConfig;
    return c.server && c.token ? c : null;
  } catch {
    return null;
  }
}

/** The file holds the device token: owner read/write only (on Windows the per-user %APPDATA% keeps it private). */
export function saveConfig(c: HostConfig, path = CONFIG_PATH): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp.${randomUUID()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(c, null, 2)}\n`, { mode: 0o600, flag: "wx", flush: true });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Preserve unrelated fields and never overwrite credentials belonging to a different pairing. */
export function syncRestoreSettings(config: HostConfig, path = CONFIG_PATH, patch?: RestoreSettingsPatch): void {
  const disk = loadConfig(path);
  if (!disk || disk.deviceId !== config.deviceId || disk.server !== config.server || disk.token !== config.token) {
    if (patch) throw new Error("主机配置不可用或配对已更改");
    return;
  }
  if (patch && Object.keys(patch).length) {
    Object.assign(disk, patch);
    if (patch.autoResume !== undefined) {
      disk.autoResumeAfterCrash = patch.autoResume;
    }
    saveConfig(disk, path);
  }
  config.autoResume = disk.autoResume;
  config.autoResumeAfterCrash = disk.autoResumeAfterCrash;
  config.autoResumeMode = disk.autoResumeMode;
  config.autoContinueOnRestart = disk.autoContinueOnRestart;
}
