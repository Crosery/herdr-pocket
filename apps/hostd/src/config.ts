import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  /**
   * Auto-resume policy after crash/reboot:
   * - `"working_first"` (default): recover previously-running (`working`) sessions first at full speed, then quietly restore remaining idle sessions without raising attention popups.
   * - `"working_only"`: auto-recover only previously-running (`working`) sessions and leave idle sessions for on-demand resume.
   */
  autoResumeMode?: "working_first" | "working_only";
}

export const CONFIG_DIR = configDir();
export const CONFIG_PATH = join(CONFIG_DIR, "hostd.json");
/** Unix socket, or a named pipe on Windows. */
export const CONTROL_SOCKET = controlAddress(CONFIG_DIR);
/** The Windows background service's own channel (start, stop, restart). */
export const SERVICE_SOCKET = controlAddress(CONFIG_DIR, undefined, "service");

export function loadConfig(): HostConfig | null {
  if (!existsSync(CONFIG_PATH)) return null;
  try {
    const c = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as HostConfig;
    return c.server && c.token ? c : null;
  } catch {
    return null;
  }
}

/** The file holds the device token: owner read/write only (on Windows the per-user %APPDATA% keeps it private). */
export function saveConfig(c: HostConfig): void {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(CONFIG_PATH, `${JSON.stringify(c, null, 2)}\n`, { mode: 0o600 });
  chmodSync(CONFIG_PATH, 0o600);
}
