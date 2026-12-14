import { boundedMap, FS_READ_WIDTH } from "./boundedMap.ts";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { canonicalUnifloHarnessId, type SlashCommandItem } from "@herdr-pocket/protocol";

const CACHE_TTL_MS = 15_000;
const MAX_CACHE_ENTRIES = 128;
const MAX_FRONTMATTER_READ_BYTES = 4096;
const SAFE_HARNESS_DIR_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const cache = new Map<string, { at: number; commands: SlashCommandItem[] }>();
const inflight = new Map<string, Promise<SlashCommandItem[]>>();
const directoryScans = new Map<string, Promise<SlashCommandItem[]>>();

async function readTextPrefix(filePath: string, maxBytes = MAX_FRONTMATTER_READ_BYTES): Promise<string> {
  try {
    // EB-22: reject non-regular files (FIFOs, sockets, devices) before open() and cap reads at 4 KiB.
    const st = await stat(filePath);
    if (!st.isFile() || st.size <= 0) return "";
    const toRead = Math.min(st.size, maxBytes);
    const fh = await open(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fh.close();
    }
  } catch {
    return "";
  }
}

interface ScanDirSpec {
  dir: string;
  source: "project" | "user";
  category: "skill" | "custom";
  mode: "markdown-cmd" | "skill-folder" | "toml-cmd";
  prefix?: string;
}

function normalizeHarness(harness: string): string {
  const canonical = canonicalUnifloHarnessId(harness);
  if (canonical) return canonical;
  return harness.trim().toLowerCase();
}

function parseMarkdownDescription(raw: string): { description: string; argHint?: string } {
  const lines = raw.split(/\r?\n/);
  let description = "";
  let argHint: string | undefined;
  let i = 0;
  if (lines[0]?.trim() === "---") {
    i = 1;
    while (i < lines.length && lines[i]!.trim() !== "---") {
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(lines[i]!);
      if (m) {
        const key = m[1]!.toLowerCase();
        const val = m[2]!.trim().replace(/^["']|["']$/g, "");
        if (key === "description" && val) description = val;
        else if ((key === "argument-hint" || key === "arghint") && val) argHint = val;
      }
      i++;
    }
    if (i < lines.length && lines[i]!.trim() === "---") i++;
  }
  if (!description) {
    for (; i < lines.length; i++) {
      const l = lines[i]!.trim().replace(/^#+\s*/, "");
      if (l && !l.startsWith("<!--") && !l.startsWith("---")) {
        description = l;
        break;
      }
    }
  }
  if (description.length > 90) description = `${description.slice(0, 89)}…`;
  return { description: description || "自定义命令 / 技能", ...(argHint ? { argHint } : {}) };
}

function parseTomlDescription(raw: string): string {
  const m = /^\s*description\s*=\s*["']([^"'\n]+)["']/m.exec(raw);
  const d = m?.[1]?.trim() || "自定义 TOML 斜杠命令";
  return d.length > 90 ? `${d.slice(0, 89)}…` : d;
}

async function walkMarkdownFiles(dir: string, relParts: string[] = [], maxFiles = 80): Promise<Array<{ rel: string; full: string }>> {
  const out: Array<{ rel: string; full: string }> = [];
  let dirents;
  try {
    dirents = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of dirents) {
    if (out.length >= maxFiles) break;
    if (d.name.startsWith(".")) continue;
    const full = join(dir, d.name);
    if (d.isDirectory()) {
      const nested = await walkMarkdownFiles(full, [...relParts, d.name], maxFiles - out.length);
      out.push(...nested);
    } else if (d.isFile() && /\.(md|markdown)$/i.test(d.name)) {
      const stem = d.name.slice(0, -extname(d.name).length);
      const rel = [...relParts, stem].join(":");
      out.push({ rel, full });
    }
  }
  return out;
}

async function walkSkillFolders(
  dir: string,
  depth = 1,
  maxDepth = 2,
  limit = 100,
): Promise<Array<{ name: string; skillFile: string }>> {
  const out: Array<{ name: string; skillFile: string }> = [];
  let dirents;
  try {
    dirents = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  // Probe siblings together, then descend in directory order so nested bundles
  // keep their precedence and we stop scheduling work at the existing limit.
  for (let i = 0; i < dirents.length && out.length < limit; i += FS_READ_WIDTH) {
    const batch = dirents.slice(i, i + FS_READ_WIDTH)
      .filter(d => !d.name.startsWith(".") && (d.isDirectory() || d.isSymbolicLink()));
    const probes = await Promise.all(batch.map(async ({ name }) => {
      const sub = join(dir, name), skillFile = join(sub, "SKILL.md");
      const st = await stat(skillFile).catch(() => null);
      return { name, sub, skillFile, direct: st?.isFile() };
    }));
    for (const { name, sub, skillFile, direct } of probes) {
      if (out.length >= limit) break;
      if (direct) out.push({ name, skillFile });
      else if (depth < maxDepth) out.push(...await walkSkillFolders(sub, depth + 1, maxDepth, limit - out.length));
    }
  }
  return out;
}

/** Concurrent workspaces share only the matching directory read. Each still merges its own overrides. */
function sharedScan(spec: ScanDirSpec): Promise<SlashCommandItem[]> {
  const key = JSON.stringify([spec.dir, spec.mode, spec.source, spec.category, spec.prefix]);
  const pending = directoryScans.get(key);
  if (pending) return pending;
  const task = scanSpec(spec).finally(() => directoryScans.delete(key));
  directoryScans.set(key, task);
  return task;
}

async function scanSpec(spec: ScanDirSpec): Promise<SlashCommandItem[]> {
  const dirStat = await stat(spec.dir).catch(() => null);
  if (!dirStat?.isDirectory()) return [];
  if (spec.mode === "markdown-cmd") {
    const files = await walkMarkdownFiles(spec.dir);
    return boundedMap(files, FS_READ_WIDTH, async (f) => {
        const content = await readTextPrefix(f.full);
        const meta = parseMarkdownDescription(content);
        const name = `/${spec.prefix ? `${spec.prefix}:` : ""}${f.rel}`;
        return {
          name,
          description: meta.description,
          ...(meta.argHint ? { argHint: meta.argHint } : {}),
          category: spec.category,
          source: spec.source,
        } satisfies SlashCommandItem;
    });
  } else if (spec.mode === "skill-folder") {
    const skills = await walkSkillFolders(spec.dir);
    return boundedMap(skills, FS_READ_WIDTH, async (s) => {
        const content = await readTextPrefix(s.skillFile);
        const meta = parseMarkdownDescription(content);
        return {
          name: `/${s.name}`,
          description: meta.description,
          ...(meta.argHint ? { argHint: meta.argHint } : {}),
          category: "skill" as const,
          source: spec.source,
        } satisfies SlashCommandItem;
    });
  } else if (spec.mode === "toml-cmd") {
    let dirents;
    try {
      dirents = await readdir(spec.dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const tomlFiles = dirents.slice(0, 60).filter((d) => d.isFile() && d.name.endsWith(".toml"));
    return boundedMap(tomlFiles, FS_READ_WIDTH, async (d) => {
        const full = join(spec.dir, d.name);
        const content = await readTextPrefix(full);
        const stem = basename(d.name, ".toml");
        return {
          name: `/${stem}`,
          description: parseTomlDescription(content),
          category: spec.category,
          source: spec.source,
        } satisfies SlashCommandItem;
    });
  }
  return [];
}

/**
 * Scans workspace and user custom `/` commands & skills for a given harness.
 * Returns normalized slash commands deduplicated by `name`.
 */
export async function scanAgentSlashCommands(harness: string, cwd?: string, homeDir = homedir()): Promise<SlashCommandItem[]> {
  const norm = normalizeHarness(harness);
  const cacheKey = `${norm}\0${cwd ?? ""}\0${homeDir}`;
  const now = Date.now();
  const hit = cache.get(cacheKey);
  if (hit && now - hit.at < CACHE_TTL_MS) {
    // Refresh LRU position.
    cache.delete(cacheKey);
    cache.set(cacheKey, hit);
    return hit.commands;
  }
  const existing = inflight.get(cacheKey);
  if (existing) return existing;

  const task = (async (): Promise<SlashCommandItem[]> => {
    const specs: ScanDirSpec[] = [];
    const addProj = (relDir: string, mode: ScanDirSpec["mode"], category: ScanDirSpec["category"]) => {
      if (cwd) specs.push({ dir: join(cwd, relDir), source: "project", mode, category });
    };
    const addHome = (relDir: string, mode: ScanDirSpec["mode"], category: ScanDirSpec["category"]) => {
      specs.push({ dir: join(homeDir, relDir), source: "user", mode, category });
    };

  if (norm === "claude") {
    addProj(".claude/commands", "markdown-cmd", "custom");
    addProj(".claude/skills", "skill-folder", "skill");
    addHome(".claude/commands", "markdown-cmd", "custom");
    addHome(".claude/skills", "skill-folder", "skill");
  } else if (norm === "codex") {
    addProj(".codex/prompts", "markdown-cmd", "custom");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".codex/prompts", "markdown-cmd", "custom");
    addHome(".agents/skills", "skill-folder", "skill");
  } else if (norm === "antigravity" || norm === "gemini") {
    addProj(".gemini/commands", "toml-cmd", "custom");
    addProj(".agent/workflows", "markdown-cmd", "skill");
    addProj(".agents/workflows", "markdown-cmd", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".gemini/commands", "toml-cmd", "custom");
    addHome(".gemini/antigravity/global_workflows", "markdown-cmd", "skill");
    addHome(".gemini/antigravity-cli/skills", "skill-folder", "skill");
    addHome(".gemini/antigravity-cli/builtin/skills", "skill-folder", "skill");
    addHome(".gemini/skills", "skill-folder", "skill");
    addHome(".gemini/config/skills", "skill-folder", "skill");
  } else if (norm === "omp") {
    addProj(".omp/commands", "markdown-cmd", "custom");
    addProj(".omp/skills", "skill-folder", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".omp/commands", "markdown-cmd", "custom");
    addHome(".omp/agent/skills", "skill-folder", "skill");
    addHome(".omp/agent/managed-skills", "skill-folder", "skill");
    addHome(".omp/agent/skills-upstream", "skill-folder", "skill");
    addHome(".agents/skills", "skill-folder", "skill");
  } else if (norm === "pi") {
    addProj(".pi/prompts", "markdown-cmd", "custom");
    addProj(".pi/skills", "skill-folder", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".pi/prompts", "markdown-cmd", "custom");
    addHome(".pi/agent/prompts", "markdown-cmd", "custom");
    addHome(".pi/agent/skills", "skill-folder", "skill");
    addHome(".pi/agent/pi-hermes-memory/skills", "skill-folder", "skill");
  } else if (norm === "dsh") {
    addProj(".dsh/commands", "markdown-cmd", "custom");
    addProj(".dsh/skills", "skill-folder", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".dsh/commands", "markdown-cmd", "custom");
    addHome(".dsh/skills", "skill-folder", "skill");
  } else if (norm === "hermes") {
    addProj(".hermes/skills", "skill-folder", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".hermes/skills", "skill-folder", "skill");
    addHome(".hermes/hermes-agent/skills", "skill-folder", "skill");
  } else if (norm === "grok") {
    addProj(".grok/commands", "markdown-cmd", "custom");
    addProj(".grok/skills", "skill-folder", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".grok/commands", "markdown-cmd", "custom");
    addHome(".grok/skills", "skill-folder", "skill");
    addHome(".grok/bundled/skills", "skill-folder", "skill");
  } else if (norm === "mimocode") {
    addProj(".mimocode/commands", "markdown-cmd", "custom");
    addProj(".mimocode/skills", "skill-folder", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".mimocode/skills", "skill-folder", "skill");
    addHome(".local/share/mimocode/skills", "skill-folder", "skill");
    addHome(".local/share/mimocode/builtin_skills", "skill-folder", "skill");
  } else if (norm === "minimax") {
    addProj(".minimax/skills", "skill-folder", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".minimax/skills", "skill-folder", "skill");
    addHome(".minimax/.builtin-skills", "skill-folder", "skill");
  } else if (norm === "codebuddy" || norm === "workbuddy") {
    addProj(".codebuddy/commands", "markdown-cmd", "custom");
    addProj(".codebuddy/skills", "skill-folder", "skill");
    addProj(".workbuddy/skills", "skill-folder", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".codebuddy/commands", "markdown-cmd", "custom");
    addHome(".codebuddy/skills", "skill-folder", "skill");
    addHome(".workbuddy/skills", "skill-folder", "skill");
  } else if (norm === "qoder" || norm === "qwen") {
    addProj(".qoder/commands", "markdown-cmd", "custom");
    addProj(".qoder/skills", "skill-folder", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".qoder/commands", "markdown-cmd", "custom");
    addHome(".qoder/skills", "skill-folder", "skill");
    addHome(".qoder-cn/skills", "skill-folder", "skill");
    addHome(".qwenworkcn/skills", "skill-folder", "skill");
  } else if (norm === "cursor") {
    addProj(".cursor/commands", "markdown-cmd", "custom");
    addHome(".cursor/commands", "markdown-cmd", "custom");
  } else if (norm === "opencode") {
    addProj(".opencode/command", "markdown-cmd", "custom");
    addProj(".opencode/commands", "markdown-cmd", "custom");
    addHome(".config/opencode/command", "markdown-cmd", "custom");
  } else if (norm === "kilo") {
    addProj(".kilocode/workflows", "markdown-cmd", "skill");
    addHome(".kilocode/workflows", "markdown-cmd", "skill");
  } else if (norm === "cline") {
    addProj(".clinerules/workflows", "markdown-cmd", "skill");
  } else if (norm === "roo") {
    addProj(".roo/commands", "markdown-cmd", "custom");
    addHome(".roo/commands", "markdown-cmd", "custom");
  } else if (norm === "kiro") {
    addProj(".kiro/prompts", "markdown-cmd", "custom");
    addHome(".kiro/prompts", "markdown-cmd", "custom");
  } else if (norm === "factory") {
    addProj(".factory/commands", "markdown-cmd", "custom");
    addHome(".factory/commands", "markdown-cmd", "custom");
  } else if (norm === "reasonix") {
    addProj(".reasonix/skills", "skill-folder", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".reasonix/skills", "skill-folder", "skill");
  } else if (norm === "commandcode") {
    addProj(".commandcode/skills", "skill-folder", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".commandcode/skills", "skill-folder", "skill");
  } else if (norm === "copilot") {
    addProj(".copilot/skills", "skill-folder", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".copilot/skills", "skill-folder", "skill");
  } else if (norm === "prime") {
    addProj(".prime/agent/skills", "skill-folder", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".prime/agent/skills", "skill-folder", "skill");
  } else if (norm === "crosery") {
    addProj(".crosery/commands", "markdown-cmd", "custom");
    addProj(".claude/commands", "markdown-cmd", "custom");
    addHome(".claude/commands", "markdown-cmd", "custom");
  } else if (norm === "kimi") {
    addProj(".kimi-code/skills", "skill-folder", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".kimi-code/skills", "skill-folder", "skill");
  } else if (norm === "zcode") {
    addProj(".zcode/skills", "skill-folder", "skill");
    addProj(".agents/skills", "skill-folder", "skill");
    addHome(".zcode/skills", "skill-folder", "skill");
    } else {
      addProj(".agents/skills", "skill-folder", "skill");
      // EB-22: only construct fallback `.${norm}/...` directories for strictly sanitized harness identifiers.
      if (SAFE_HARNESS_DIR_RE.test(norm)) {
        addProj(`.${norm}/commands`, "markdown-cmd", "custom");
        addProj(`.${norm}/skills`, "skill-folder", "skill");
        addHome(`.${norm}/commands`, "markdown-cmd", "custom");
        addHome(`.${norm}/skills`, "skill-folder", "skill");
      }
      addHome(".agents/skills", "skill-folder", "skill");
    }

    const results = await boundedMap(specs, FS_READ_WIDTH, sharedScan);
    const merged: SlashCommandItem[] = [];
    const seen = new Set<string>();
    for (const list of results) {
      for (const cmd of list) {
        const k = cmd.name.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        merged.push({ ...cmd });
      }
    }
    const ts = Date.now();
    for (const [k, v] of cache) {
      if (ts - v.at >= CACHE_TTL_MS) cache.delete(k);
    }
    if (cache.has(cacheKey)) {
      cache.delete(cacheKey);
    } else if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(cacheKey, { at: ts, commands: merged });
    return merged;
  })().finally(() => {
    if (inflight.get(cacheKey) === task) inflight.delete(cacheKey);
  });

  inflight.set(cacheKey, task);
  return task;
}
