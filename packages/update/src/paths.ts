// Folders of a computer's install, shared by the host daemon, its CLI and the updater.
// macOS and Linux keep XDG-style folders; Windows uses %APPDATA% (settings) and %LOCALAPPDATA%
// (state). Functions take the environment and platform so tests can ask for the other OS.
//
// Atmamis dual-read & non-destructive migration policy:
// - Explicit env overrides always win: ATMAMIS_HOME > ATMA_HOME > HERDR_POCKET_HOME (and
//   ATMAMIS_STATE > ATMA_STATE > HERDR_POCKET_STATE).
// - Default config directory prefers ~/.config/atmamis (%APPDATA%\atmamis). When it does not yet
//   exist and legacy ~/.config/herdr-pocket (%APPDATA%\herdr-pocket) exists on the current OS,
//   config files are copied once into the new directory via sibling staging + atomic rename
//   (never deleting the legacy directory). If migration fails, reads fall back to the legacy dir.
// - Default state directory prefers ~/.local/state/atmamis (%LOCALAPPDATA%\atmamis). When it does
//   not exist and legacy ~/.local/state/herdr-pocket exists on the current OS, reads/writes fall
//   back to the legacy directory without copying large state data.

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { PRODUCT_LEGACY_SLUG, PRODUCT_SLUG } from "@herdr-pocket/protocol";

export const IS_WINDOWS = process.platform === "win32";

export type Env = Record<string, string | undefined>;

export function appData(env: Env = process.env, home = homedir()): string {
  return env.APPDATA || win32.join(home, "AppData", "Roaming");
}

export function localAppData(env: Env = process.env, home = homedir()): string {
  return env.LOCALAPPDATA || win32.join(home, "AppData", "Local");
}

/** Legacy settings folder (`~/.config/herdr-pocket` or `%APPDATA%\herdr-pocket`). */
export function legacyConfigDir(env: Env = process.env, windows = IS_WINDOWS, home = homedir()): string {
  return windows
    ? win32.join(appData(env, home), PRODUCT_LEGACY_SLUG)
    : posix.join(home, ".config", PRODUCT_LEGACY_SLUG);
}

/** Legacy state folder (`~/.local/state/herdr-pocket` or `%LOCALAPPDATA%\herdr-pocket`). */
export function legacyStateDir(env: Env = process.env, windows = IS_WINDOWS, home = homedir()): string {
  return windows
    ? win32.join(localAppData(env, home), PRODUCT_LEGACY_SLUG)
    : posix.join(home, ".local", "state", PRODUCT_LEGACY_SLUG);
}

/** Copies regular files and directories from `srcDir` into `dstDir`, skipping Unix sockets, symlinks, and transient temp files. */
function copyConfigTreeSafely(srcDir: string, dstDir: string): void {
  for (const entry of readdirSync(srcDir)) {
    if (entry.endsWith(".sock") || entry.includes(".tmp.")) continue;
    const srcPath = join(srcDir, entry);
    const dstPath = join(dstDir, entry);
    let st;
    try {
      st = lstatSync(srcPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      mkdirSync(dstPath, { recursive: true, mode: st.mode & 0o777 || 0o700 });
      copyConfigTreeSafely(srcPath, dstPath);
    } else if (st.isFile()) {
      copyFileSync(srcPath, dstPath);
      if (!IS_WINDOWS) {
        try {
          chmodSync(dstPath, st.mode & 0o777);
        } catch {
          /* ignore chmod errors on special filesystems */
        }
      }
    }
  }
}

/**
 * One-time atomic copy migration from legacy `~/.config/herdr-pocket` to `~/.config/atmamis`.
 * Never deletes or modifies `legacyDir`. Returns `primaryDir` on success (or concurrent creation),
 * or falls back to `legacyDir` if migration cannot complete.
 */
export function migrateConfigDirOnce(legacyDir: string, primaryDir: string): string {
  if (existsSync(primaryDir)) return primaryDir;
  if (!existsSync(legacyDir)) return primaryDir;
  const parent = dirname(primaryDir);
  const stage = join(parent, `.atmamis-migrate-${process.pid}-${randomUUID().slice(0, 8)}`);
  try {
    mkdirSync(parent, { recursive: true });
    mkdirSync(stage, { recursive: true, mode: 0o700 });
    copyConfigTreeSafely(legacyDir, stage);
    renameSync(stage, primaryDir);
    return primaryDir;
  } catch {
    try {
      rmSync(stage, { recursive: true, force: true });
    } catch {
      /* ignore cleanup failure */
    }
    return existsSync(primaryDir) ? primaryDir : legacyDir;
  }
}

/** Settings: hostd.json (the device token) and config.json (everything else). */
export function configDir(env: Env = process.env, windows = IS_WINDOWS, home = homedir()): string {
  const explicit = env.ATMAMIS_HOME?.trim() || env.ATMA_HOME?.trim() || env.HERDR_POCKET_HOME?.trim();
  if (explicit) return explicit;
  const primary = windows
    ? win32.join(appData(env, home), PRODUCT_SLUG)
    : posix.join(home, ".config", PRODUCT_SLUG);
  if (windows !== IS_WINDOWS) return primary;
  if (existsSync(primary)) return primary;
  const legacy = legacyConfigDir(env, windows, home);
  if (!existsSync(legacy)) return primary;
  // Never mutate the real developer/CI machine's $HOME during unit tests that omit an isolated home.
  if (env.NODE_TEST_CONTEXT && home === homedir()) return legacy;
  return migrateConfigDirOnce(legacy, primary);
}

/** Things this computer keeps but never syncs: received pictures, the source race, the Windows service log. */
export function stateDir(env: Env = process.env, windows = IS_WINDOWS, home = homedir()): string {
  const explicit = env.ATMAMIS_STATE?.trim() || env.ATMA_STATE?.trim() || env.HERDR_POCKET_STATE?.trim();
  if (explicit) return explicit;
  const primary = windows
    ? win32.join(localAppData(env, home), PRODUCT_SLUG)
    : posix.join(home, ".local", "state", PRODUCT_SLUG);
  if (windows !== IS_WINDOWS) return primary;
  if (existsSync(primary)) return primary;
  const legacy = legacyStateDir(env, windows, home);
  if (existsSync(legacy)) return legacy;
  return primary;
}
