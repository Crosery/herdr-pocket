/**
 * Legacy `hrp` Skill deprecation pointer & migration helpers.
 *
 * When a harness already has a managed legacy `<harness>/skills/hrp/` directory,
 * syncing `atma` updates that legacy `hrp/SKILL.md` in place into a concise
 * deprecation stub pointing models and users to `atma` (and prunes stale managed
 * `hrp/reference/*.md` files), without ever creating a new `hrp/` directory on
 * clean machines or overwriting hand-written user files.
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HrpSkillBundle } from "./hrpSkillFiles.ts";
import { inspectSkill, ownedSkill, removeSkill, stampSkill, syncSkill } from "./hrpSkillFiles.ts";

export const ATMA_SKILL_NAME = "atma";
export const LEGACY_HRP_SKILL_NAME = "hrp";

const LEGACY_HRP_DEPRECATION_DESCRIPTION =
  "DEPRECATED alias for atma. The hrp CLI and hrp skill are deprecated; always use the `atma` skill and `atma` commands instead.";

export function renderDeprecatedHrpSkillMd(): string {
  const body = [
    "---",
    "name: hrp",
    `description: ${LEGACY_HRP_DEPRECATION_DESCRIPTION}`,
    "---",
    "",
    "# hrp — Deprecated (Migrate to `atma`)",
    "",
    "> **`hrp` 已废弃，请改用 `atma`（`hrp` is deprecated and replaced by `atma`).**",
    "",
    "- Use the **`atma`** skill (`../atma/SKILL.md`) and `atma` commands as the sole primary entry for cross-pane/cross-device collaboration, AI Browser (`atma plugin browser`), and Computer Use (`atma cu`).",
    "- Migrate every `hrp <subcommand>` call to `atma <subcommand>` (e.g. `atma where`, `atma agents tell`, `atma agents reply`, `atma skill sync`).",
    "- Calling `hrp` remains supported only as a compatibility shim and emits a deprecation warning to `stderr`.",
    "",
  ].join("\n");
  return stampSkill(body);
}

export function renderDeprecatedHrpSkillBundle(): HrpSkillBundle {
  const skillMd = renderDeprecatedHrpSkillMd();
  return {
    name: LEGACY_HRP_SKILL_NAME,
    skillMd,
    lines: skillMd.trimEnd().split("\n").length,
    references: {},
    referenceFiles: [],
    indexedPlugins: [],
  };
}

export function legacyHrpSkillDirFromPrimary(primarySkillDir: string): string {
  return join(dirname(primarySkillDir), LEGACY_HRP_SKILL_NAME);
}

function ownedLegacyHrp(name: string, content: string): boolean {
  if (name === "SKILL.md" && !/^---\r?\nname: hrp\r?\n/.test(content)) return false;
  return ownedSkill(content, () => {
    const normalized = content.replaceAll("\r\n", "\n");
    if (name === "SKILL.md") {
      return (
        normalized.startsWith("---\nname: hrp\n") &&
        normalized.includes("# hrp — Dynamic Index Skill") &&
        normalized.includes("Do NOT trigger for general coding")
      );
    }
    return (
      normalized.startsWith("# hrp Platform Management") ||
      normalized.startsWith("# AI Browser Plugin") ||
      normalized.startsWith("# Computer Use Plugin") ||
      normalized.startsWith("# hrp Live Catalog")
    );
  });
}

export function hasManagedLegacyHrpSkill(homeDir: string, primarySkillDir: string): boolean {
  const legacyDir = legacyHrpSkillDirFromPrimary(primarySkillDir);
  const legacyFile = join(legacyDir, "SKILL.md");
  if (!existsSync(legacyFile)) return false;
  try {
    const raw = readFileSync(legacyFile, "utf8");
    return ownedLegacyHrp("SKILL.md", raw);
  } catch {
    return false;
  }
}

export function isLegacyHrpSkillUpToDate(homeDir: string, primarySkillDir: string): boolean {
  const legacyDir = legacyHrpSkillDirFromPrimary(primarySkillDir);
  if (!existsSync(join(legacyDir, "SKILL.md"))) return true;
  try {
    const status = inspectSkill(homeDir, legacyDir, renderDeprecatedHrpSkillBundle(), ownedLegacyHrp);
    return status === "unchanged" || status === "skipped_custom" || status === "skipped";
  } catch {
    return true;
  }
}

/**
 * If a managed legacy `skills/hrp` directory already exists alongside `skills/atma`,
 * rewrites it in place to the deprecation stub (never creates a new `hrp/` dir and
 * never modifies hand-written custom files).
 */
export function syncLegacyDeprecatedHrpSkillIfPresent(
  homeDir: string,
  primarySkillDir: string,
  mode: "refresh" | "sync" = "refresh",
): "updated" | "unchanged" | "skipped" | "skipped_custom" {
  const legacyDir = legacyHrpSkillDirFromPrimary(primarySkillDir);
  if (!existsSync(join(legacyDir, "SKILL.md"))) return "skipped";
  const status = syncSkill(homeDir, legacyDir, renderDeprecatedHrpSkillBundle(), ownedLegacyHrp, mode);
  return status === "installed" ? "updated" : status;
}

export function removeLegacyManagedHrpSkillIfPresent(
  homeDir: string,
  primarySkillDir: string,
): { removed: boolean; skippedCustom: boolean } {
  const legacyDir = legacyHrpSkillDirFromPrimary(primarySkillDir);
  if (!existsSync(legacyDir)) return { removed: false, skippedCustom: false };
  return removeSkill(homeDir, legacyDir, ownedLegacyHrp);
}

function isFileOrSymlink(candidate: string): boolean {
  try {
    if (!existsSync(candidate)) return false;
    const st = lstatSync(candidate);
    return st.isFile() || st.isSymbolicLink();
  } catch {
    return false;
  }
}

function splitPathEntries(rawPath: string, targetPlatform: NodeJS.Platform): string[] {
  if (!rawPath) return [];
  if (targetPlatform === "win32") return rawPath.split(";");
  const parts = rawPath.split(":");
  const entries: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const cur = parts[i] ?? "";
    const next = parts[i + 1];
    if (
      /^[A-Za-z]$/.test(cur) &&
      typeof next === "string" &&
      (next.startsWith("\\") || (process.platform === "win32" && next.startsWith("/")))
    ) {
      entries.push(`${cur}:${next}`);
      i += 1;
      continue;
    }
    entries.push(cur);
  }
  return entries;
}

/**
 * Checks whether `atma` (primary) or legacy `hrp`/`herdr-pocket` CLI binary is reachable via
 * `PATH` or standard user-relative install folders derived strictly from `homeDir` / `env`.
 */
export function detectAtmaCliBinary(opts: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir: string;
}): { reachable: boolean; cliPath?: string; legacyCliPath?: string } {
  const env = opts.env ?? process.env;
  const targetPlatform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir;
  const exts = targetPlatform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  const rawPath = env.PATH ?? env.Path ?? "";
  const searchDirs: string[] = [];
  const seen = new Set<string>();
  const addDir = (dir: string | undefined | null) => {
    const trimmed = dir?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    searchDirs.push(trimmed);
  };

  for (const dir of splitPathEntries(rawPath, targetPlatform)) addDir(dir);
  addDir(join(homeDir, ".local", "bin"));
  addDir(join(homeDir, ".local", "share", "atmamis", "bin"));
  addDir(join(homeDir, ".local", "share", "herdr-pocket", "bin"));
  addDir(join(homeDir, ".herdr-pocket", "bin"));
  if (targetPlatform === "win32" && env.LOCALAPPDATA) {
    addDir(join(env.LOCALAPPDATA, "Programs", "atmamis", "bin"));
    addDir(join(env.LOCALAPPDATA, "Programs", "herdr-pocket", "bin"));
    addDir(join(env.LOCALAPPDATA, "Programs", "herdr-pocket"));
  }

  const findBin = (name: string): string | undefined => {
    for (const dir of searchDirs) {
      for (const ext of exts) {
        const candidate = join(dir, `${name}${ext}`);
        if (isFileOrSymlink(candidate)) return candidate;
      }
    }
    return undefined;
  };

  const atmaPath = findBin("atma");
  const hrpPath = findBin("hrp");
  const herdrPocketPath = findBin("herdr-pocket");
  const cliPath = atmaPath ?? hrpPath;
  const legacyCliPath = atmaPath ? (hrpPath ?? herdrPocketPath) : herdrPocketPath;
  return {
    reachable: Boolean(cliPath || legacyCliPath),
    ...(cliPath ? { cliPath } : {}),
    ...(legacyCliPath ? { legacyCliPath } : {}),
  };
}
