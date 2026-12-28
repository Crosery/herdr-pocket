// Folders of a computer's install, shared by the host daemon, its CLI and the updater.
// macOS and Linux keep XDG-style folders; Windows uses %APPDATA% (settings) and %LOCALAPPDATA%
// (state). Functions take the environment and platform so tests can ask for the other OS.
//
// Atmamis transition compatibility:
// - Default path remains ~/.config/herdr-pocket (%APPDATA%\herdr-pocket) and
//   ~/.local/state/herdr-pocket (%LOCALAPPDATA%\herdr-pocket).
// - HERDR_POCKET_HOME / HERDR_POCKET_STATE ALWAYS take top priority.
// - ATMA_HOME / ATMAMIS_HOME (and ATMA_STATE / ATMAMIS_STATE) are honored ONLY when the legacy
//   variable is unset AND no existing legacy Herdr Pocket config/state directory is present,
//   guaranteeing zero configuration loss for existing users.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export const IS_WINDOWS = process.platform === "win32";

export type Env = Record<string, string | undefined>;

export function appData(env: Env = process.env, home = homedir()): string {
  return env.APPDATA || win32.join(home, "AppData", "Roaming");
}

export function localAppData(env: Env = process.env, home = homedir()): string {
  return env.LOCALAPPDATA || win32.join(home, "AppData", "Local");
}

function hasExistingLegacyConfig(legacyDir: string, windows: boolean): boolean {
  if (windows !== IS_WINDOWS) return false;
  const joinPath = windows ? win32.join : posix.join;
  return existsSync(joinPath(legacyDir, "hostd.json")) || existsSync(joinPath(legacyDir, "config.json"));
}

/** Settings: hostd.json (the device token) and config.json (everything else). */
export function configDir(env: Env = process.env, windows = IS_WINDOWS, home = homedir()): string {
  const explicitLegacy = env.HERDR_POCKET_HOME?.trim();
  if (explicitLegacy) return explicitLegacy;
  const legacy = windows
    ? win32.join(appData(env, home), "herdr-pocket")
    : posix.join(home, ".config", "herdr-pocket");
  const atmaHome = env.ATMA_HOME?.trim() || env.ATMAMIS_HOME?.trim();
  if (atmaHome && !hasExistingLegacyConfig(legacy, windows)) {
    return atmaHome;
  }
  return legacy;
}

/** Things this computer keeps but never syncs: received pictures, the source race, the Windows service log. */
export function stateDir(env: Env = process.env, windows = IS_WINDOWS, home = homedir()): string {
  const explicitLegacy = env.HERDR_POCKET_STATE?.trim();
  if (explicitLegacy) return explicitLegacy;
  const legacy = windows
    ? win32.join(localAppData(env, home), "herdr-pocket")
    : posix.join(home, ".local", "state", "herdr-pocket");
  const atmaState = env.ATMA_STATE?.trim() || env.ATMAMIS_STATE?.trim();
  if (atmaState && !(windows === IS_WINDOWS && existsSync(legacy))) {
    return atmaState;
  }
  return legacy;
}
