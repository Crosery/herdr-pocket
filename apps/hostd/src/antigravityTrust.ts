import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import {
  ambiguous,
  fileError,
  parseJsonObjectStrict,
  pathKey,
  resolveProjectTrustPaths,
  runSerializedFileEdit,
  TRUST_DIR_MODE,
  type WorkspaceTrustOptions,
  type WorkspaceTrustResult,
} from "./workspaceTrust.ts";

export const ANTIGRAVITY_SETTINGS_FILENAME = "settings.json";
export const ANTIGRAVITY_DEFAULT_GEMINI_SUBDIR = ".gemini";
export const ANTIGRAVITY_DEFAULT_APP_DATA_NAME = "antigravity-cli";

function isSafeRelativeSubpath(baseDir: string, rawRelative: string): string | null {
  if (!rawRelative || rawRelative.includes("\0")) return null;
  const candidate = resolve(baseDir, rawRelative);
  const rel = relative(baseDir, candidate);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return null;
  }
  return candidate;
}

function trustEntryKey(entry: string): string {
  const normalized = isAbsolute(entry) ? resolve(entry) : normalize(entry);
  return pathKey(normalized);
}

/**
 * Resolves the Antigravity CLI `settings.json` path from explicit options,
 * CLI overrides (`--gemini-dir` / `--app-data-dir`), `AGY_APP_DATA_DIR`, or
 * the default `~/.gemini/antigravity-cli/settings.json`.
 *
 * Returns `null` when an override is unsafe (relative env path, traversal, empty root).
 */
export function resolveAntigravitySettingsPath(
  options: WorkspaceTrustOptions = {},
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (options.antigravitySettingsPath !== undefined) {
    const explicit = options.antigravitySettingsPath.trim();
    if (!explicit || explicit.includes("\0") || !isAbsolute(explicit)) return null;
    return resolve(explicit);
  }

  const rawHome = options.homeDir ?? env.HOME ?? homedir();
  const safeHome = rawHome && isAbsolute(rawHome) ? resolve(rawHome) : null;

  let geminiBaseDir: string | null = null;
  if (options.antigravityGeminiDir !== undefined) {
    const explicitGemini = options.antigravityGeminiDir.trim();
    if (!explicitGemini || explicitGemini.includes("\0") || !isAbsolute(explicitGemini)) return null;
    geminiBaseDir = resolve(explicitGemini);
  }

  if (options.antigravityAppDataDir !== undefined) {
    const rawAppData = options.antigravityAppDataDir.trim();
    if (rawAppData) {
      if (rawAppData.includes("\0")) return null;
      if (isAbsolute(rawAppData)) {
        return join(resolve(rawAppData), ANTIGRAVITY_SETTINGS_FILENAME);
      }
      const base = geminiBaseDir ?? (safeHome ? join(safeHome, ANTIGRAVITY_DEFAULT_GEMINI_SUBDIR) : null);
      if (!base) return null;
      const joined = isSafeRelativeSubpath(base, rawAppData);
      if (!joined) return null;
      return join(joined, ANTIGRAVITY_SETTINGS_FILENAME);
    }
  }

  if (geminiBaseDir) {
    return join(geminiBaseDir, ANTIGRAVITY_DEFAULT_APP_DATA_NAME, ANTIGRAVITY_SETTINGS_FILENAME);
  }

  if (options.antigravityEnvAppDataDir !== undefined) {
    const envAppData = options.antigravityEnvAppDataDir.trim();
    if (envAppData) {
      if (envAppData.includes("\0") || !isAbsolute(envAppData)) return null;
      return join(resolve(envAppData), ANTIGRAVITY_SETTINGS_FILENAME);
    }
  } else if (options.antigravityAppDataDir === undefined) {
    const envAppData = env.AGY_APP_DATA_DIR?.trim();
    if (envAppData) {
      if (envAppData.includes("\0") || !isAbsolute(envAppData)) return null;
      return join(resolve(envAppData), ANTIGRAVITY_SETTINGS_FILENAME);
    }
  }

  if (!safeHome) return null;
  return join(
    safeHome,
    ANTIGRAVITY_DEFAULT_GEMINI_SUBDIR,
    ANTIGRAVITY_DEFAULT_APP_DATA_NAME,
    ANTIGRAVITY_SETTINGS_FILENAME,
  );
}

/**
 * Pre-seeds Antigravity CLI (`agy`) workspace trust inside `settings.json` (`trustedWorkspaces: string[]`).
 *
 * Security & durability invariants:
 * - Preserves 100% of existing keys (`model`, `permissions`, `statusLine`, `title`, `toolPermission`, etc.).
 * - Uses per-file lock + `O_NOFOLLOW` read + `0600` temp file + atomic rename.
 * - Fails safely (`status: "unavailable"`) on symlinks, hardlinks, malformed/non-object JSON,
 *   read-only files, or non-array / non-string `trustedWorkspaces` without modifying user settings.
 */
export async function ensureAntigravityProjectTrust(
  cwd: string,
  options: WorkspaceTrustOptions = {},
): Promise<WorkspaceTrustResult> {
  try {
    const paths = await resolveProjectTrustPaths(cwd, options.includeGitRoot !== false);
    if (!paths.length) return { harness: "antigravity", status: "unavailable" };

    const targetPath = resolveAntigravitySettingsPath(options);
    if (!targetPath) return { harness: "antigravity", status: "unavailable" };

    const parent = dirname(targetPath);
    await mkdir(parent, { recursive: true, mode: TRUST_DIR_MODE });
    const file = join(await realpath(parent), basename(targetPath));

    const status = await runSerializedFileEdit(file, (rawText) => {
      const root = parseJsonObjectStrict(rawText);
      const existingRaw = root.trustedWorkspaces;
      if (existingRaw !== undefined) {
        if (!Array.isArray(existingRaw) || existingRaw.some((item) => typeof item !== "string")) {
          ambiguous();
        }
      }
      const existing: string[] = existingRaw ? [...(existingRaw as string[])] : [];
      const seen = new Set<string>(existing.map(trustEntryKey));

      let changed = false;
      for (const candidate of paths) {
        const key = trustEntryKey(candidate);
        if (seen.has(key)) continue;
        seen.add(key);
        existing.push(candidate);
        changed = true;
      }

      if (!changed) return { action: "noop", status: "trusted" };
      const next = { ...root, trustedWorkspaces: existing };
      return { action: "write", content: `${JSON.stringify(next, null, 2)}\n` };
    });

    return { harness: "antigravity", status };
  } catch (error) {
    console.warn("[hostd] Antigravity project trust unchanged", fileError(error) ?? "unsafe settings");
    return { harness: "antigravity", status: "unavailable" };
  }
}
