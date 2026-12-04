/**
 * Minimal, opt-in Agent Skill definition and installer for `hrp`.
 *
 * Design principles (impeccable-inspired):
 * - Ultra-compact (`<= 40` lines), zero prompt bloat or tutorials.
 * - Strict negative trigger boundary: fires ONLY on explicit Herdr Pocket (`hrp`)
 *   or AI browser automation (`hrp plugin browser`) requests.
 * - Purely opt-in: NEVER installed automatically; installed/removed only when the
 *   user explicitly runs `hrp skill install` / `hrp skill uninstall`.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const HRP_SKILL_NAME = "hrp";

export const HRP_SKILL_HARNESSES = ["agents", "claude", "codex", "gemini"] as const;
export type HrpSkillHarness = (typeof HRP_SKILL_HARNESSES)[number];

export const HRP_SKILL_MD = `---
name: hrp
description: Use ONLY when the user explicitly requests Herdr Pocket management (\`hrp\`) or AI browser automation (\`hrp plugin browser\`). Do NOT trigger for general coding, shell tasks, file edits, or web search.
---

# hrp — Herdr Pocket CLI

## Trigger Boundary
- Activate ONLY on explicit Herdr Pocket (\`hrp\` / \`herdr-pocket\`) or \`hrp plugin browser\` tasks.
- Never auto-invoke for ordinary git/shell commands, codebase work, or generic web lookup.
- Use \`--ai\` (auto when piped) or \`--json\` for structured output; never scrape colored TTY output.

## Platform Management
- \`hrp status\` | \`hrp devices\` | \`hrp spaces [show <id>]\` — check relay, hosts, and spaces.
- \`hrp agents [list|read|send|keys|stop]\` — inspect or steer remote agents (\`<device>/<agent>\`).
- \`hrp plugin list\` | \`hrp capabilities --json\` — discover enabled plugins and exact commands.

## AI Browser (\`hrp plugin browser\`)
- Enable once if disabled: \`hrp config set plugins.aiBrowser true\`. Full guide on demand: \`hrp plugin browser skill\`.
- Loop: \`open <url>\` -> \`snapshot\` -> act via \`@eN\` refs (\`click\`/\`fill\`/\`select\`/\`press\`) -> \`verify\` -> \`finish\`.
- Always \`snapshot\` before clicking unfamiliar UI; re-snapshot after navigation or DOM changes.
- Inspect APIs directly with \`hrp plugin browser net list|body|wait\` instead of guessing state.
- Login, 2FA, or CAPTCHA: run \`hrp plugin browser handoff --reason "<why>"\` and stop for the user. Never guess credentials or bypass CAPTCHAs.
- Clean up completed tasks with \`hrp plugin browser finish\` (pass \`--keep p1\` only if the user should keep viewing it).

## Exit Codes
- \`0\` ok · \`1\` fail · \`2\` usage · \`4\` auth required
`;

export const HRP_SKILL_LINE_COUNT = HRP_SKILL_MD.trimEnd().split("\n").length;

const HARNESS_ROOT_DIR: Record<HrpSkillHarness, string> = {
  agents: ".agents",
  claude: ".claude",
  codex: ".codex",
  gemini: ".gemini",
};

export function resolveSkillHome(override?: string): string {
  const envHome = process.env.HRP_SKILL_HOME?.trim();
  return override?.trim() || envHome || homedir();
}

export function skillTargetPath(harness: HrpSkillHarness, homeDir = resolveSkillHome()): string {
  return join(homeDir, HARNESS_ROOT_DIR[harness], "skills", HRP_SKILL_NAME, "SKILL.md");
}

export function parseSkillHarnesses(
  spec?: string,
  opts?: { homeDir?: string; mode?: "install" | "uninstall" | "status" },
): HrpSkillHarness[] {
  const homeDir = resolveSkillHome(opts?.homeDir);
  const raw = spec?.trim().toLowerCase();
  if (!raw) {
    if (opts?.mode === "install") {
      // Always install to shared ~/.agents/skills plus any harness root already present on this machine.
      const detected: HrpSkillHarness[] = ["agents"];
      for (const h of ["claude", "codex", "gemini"] as const) {
        if (existsSync(join(homeDir, HARNESS_ROOT_DIR[h]))) detected.push(h);
      }
      return detected;
    }
    return [...HRP_SKILL_HARNESSES];
  }
  if (raw === "all") return [...HRP_SKILL_HARNESSES];
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const out: HrpSkillHarness[] = [];
  for (const p of parts) {
    if (!HRP_SKILL_HARNESSES.includes(p as HrpSkillHarness)) {
      throw new Error(`unknown --harness "${p}" (expected claude|codex|agents|gemini|all)`);
    }
    const h = p as HrpSkillHarness;
    if (!out.includes(h)) out.push(h);
  }
  if (out.length === 0) {
    throw new Error("empty --harness value (expected claude|codex|agents|gemini|all)");
  }
  return out;
}

export interface HrpSkillTargetStatus {
  harness: HrpSkillHarness;
  path: string;
  installed: boolean;
  upToDate: boolean;
}

export interface HrpSkillStatus {
  name: string;
  lines: number;
  installedCount: number;
  targets: HrpSkillTargetStatus[];
}

export function getHrpSkillStatus(opts?: { harness?: string; homeDir?: string }): HrpSkillStatus {
  const homeDir = resolveSkillHome(opts?.homeDir);
  const harnesses = parseSkillHarnesses(opts?.harness, { homeDir, mode: "status" });
  const targets: HrpSkillTargetStatus[] = harnesses.map((harness) => {
    const path = skillTargetPath(harness, homeDir);
    if (!existsSync(path)) {
      return { harness, path, installed: false, upToDate: false };
    }
    let upToDate = false;
    try {
      upToDate = readFileSync(path, "utf8") === HRP_SKILL_MD;
    } catch {
      upToDate = false;
    }
    return { harness, path, installed: true, upToDate };
  });
  return {
    name: HRP_SKILL_NAME,
    lines: HRP_SKILL_LINE_COUNT,
    installedCount: targets.filter((t) => t.installed).length,
    targets,
  };
}

export function installHrpSkill(opts?: {
  harness?: string;
  homeDir?: string;
}): { name: string; lines: number; targets: Array<{ harness: HrpSkillHarness; path: string; status: "installed" | "updated" | "unchanged" }> } {
  const homeDir = resolveSkillHome(opts?.homeDir);
  const harnesses = parseSkillHarnesses(opts?.harness, { homeDir, mode: "install" });
  const targets: Array<{ harness: HrpSkillHarness; path: string; status: "installed" | "updated" | "unchanged" }> = [];
  for (const harness of harnesses) {
    const path = skillTargetPath(harness, homeDir);
    const existed = existsSync(path);
    if (existed) {
      try {
        if (readFileSync(path, "utf8") === HRP_SKILL_MD) {
          targets.push({ harness, path, status: "unchanged" });
          continue;
        }
      } catch {
        // overwrite unreadable file
      }
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, HRP_SKILL_MD, "utf8");
    targets.push({ harness, path, status: existed ? "updated" : "installed" });
  }
  return { name: HRP_SKILL_NAME, lines: HRP_SKILL_LINE_COUNT, targets };
}

export function uninstallHrpSkill(opts?: {
  harness?: string;
  homeDir?: string;
}): { name: string; removedCount: number; targets: Array<{ harness: HrpSkillHarness; path: string; removed: boolean }> } {
  const homeDir = resolveSkillHome(opts?.homeDir);
  const harnesses = parseSkillHarnesses(opts?.harness, { homeDir, mode: "uninstall" });
  const targets: Array<{ harness: HrpSkillHarness; path: string; removed: boolean }> = [];
  for (const harness of harnesses) {
    const path = skillTargetPath(harness, homeDir);
    if (!existsSync(path)) {
      targets.push({ harness, path, removed: false });
      continue;
    }
    unlinkSync(path);
    const skillDir = dirname(path);
    try {
      if (readdirSync(skillDir).length === 0) rmdirSync(skillDir);
    } catch {
      // leave directory if non-empty or busy
    }
    targets.push({ harness, path, removed: true });
  }
  return {
    name: HRP_SKILL_NAME,
    removedCount: targets.filter((t) => t.removed).length,
    targets,
  };
}
