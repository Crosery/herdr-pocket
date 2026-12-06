#!/usr/bin/env node
/**
 * Computes the next release version and ensures `docs/releases/vX.Y.Z.md` exists
 * with the mandatory Chinese release announcement structure required by AGENTS.md
 * and `.github/workflows/release.yml`.
 *
 * Usage:
 *   node scripts/prepare-release.mjs --bump patch|minor|major|custom [--version X.Y.Z] \
 *     [--notes "亮点说明"] [--write] [--github-output "$GITHUB_OUTPUT"]
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function parseSemver(raw) {
  const clean = String(raw ?? "").trim().replace(/^v/i, "");
  const m = SEMVER_RE.exec(clean);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ?? "",
    raw: clean,
  };
}

export function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre === b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  const pa = a.pre.split(".");
  const pb = b.pre.split(".");
  for (let i = 0; i < Math.min(pa.length, pb.length); i += 1) {
    const x = pa[i];
    const y = pb[i];
    if (x === y) continue;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) return Number(x) - Number(y);
    if (xNum !== yNum) return xNum ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return pa.length - pb.length;
}

export function computeNextVersion(baseVersion, bump, customVersion = "") {
  if (bump === "custom") {
    const parsed = parseSemver(customVersion);
    if (!parsed) {
      throw new Error(`Invalid custom version: "${customVersion}" (expected X.Y.Z or X.Y.Z-rc.1)`);
    }
    if (parsed.minor > 999 || parsed.patch > 999) {
      throw new Error("minor and patch must stay below 1000 (shared Android/iOS/Harmony versionCode)");
    }
    return parsed.raw;
  }
  const base = parseSemver(baseVersion);
  if (!base) {
    throw new Error(`Invalid base version: "${baseVersion}"`);
  }
  let { major, minor, patch } = base;
  if (bump === "major") {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (bump === "minor") {
    minor += 1;
    patch = 0;
  } else if (bump === "patch") {
    patch += 1;
  } else {
    throw new Error(`Unsupported bump mode: "${bump}" (expected patch, minor, major, or custom)`);
  }
  if (minor > 999 || patch > 999) {
    throw new Error(`Bumped version ${major}.${minor}.${patch} exceeds 999 limit for minor/patch`);
  }
  return `${major}.${minor}.${patch}`;
}

function git(args, { allowFail = false } = {}) {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (err) {
    if (allowFail) return "";
    throw err;
  }
}

function getLatestVersionTag() {
  const tags = git(["tag", "-l", "v*"], { allowFail: true })
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean);
  let best = null;
  for (const tag of tags) {
    const parsed = parseSemver(tag);
    if (!parsed || parsed.pre) continue;
    if (!best || compareSemver(parsed, best.parsed) > 0) {
      best = { tag, parsed };
    }
  }
  return best;
}

function tagExists(tag) {
  return Boolean(git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], { allowFail: true }));
}

export function classifyCommits(subjects) {
  const features = [];
  const fixes = [];
  const improvements = [];
  for (const raw of subjects) {
    const subject = raw.trim();
    if (!subject) continue;
    if (/^(?:release|chore\(release\)):/i.test(subject)) continue;
    if (/^feat(?:\([^)]+\))?:/i.test(subject)) {
      features.push(subject);
    } else if (/^fix(?:\([^)]+\))?:/i.test(subject)) {
      fixes.push(subject);
    } else {
      improvements.push(subject);
    }
  }
  return { features, fixes, improvements };
}

export function renderReleaseNotes({ version, prevTag, subjects, customHighlights = "" }) {
  const { features, fixes, improvements } = classifyCommits(subjects);
  const bulletList = (items, fallback) =>
    items.length > 0 ? items.map((s) => `- ${s}`).join("\n") : `- ${fallback}`;

  const highlightItems = customHighlights.trim()
    ? customHighlights
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => (line.startsWith("-") ? line : `- ${line}`))
        .join("\n")
    : bulletList(
        [...features.slice(0, 3), ...fixes.slice(0, 2), ...improvements.slice(0, 2)].slice(0, 5),
        `基于 ${prevTag || "上一版本"} 的常规维护与稳定性更新。`,
      );

  return [
    `# Herdr Pocket v${version} 发布说明`,
    "",
    `本次 **v${version}** 基于 \`${prevTag || "main"}\` 自动汇总自上一版本以来的提交，覆盖多端功能迭代与稳定性改进。`,
    "",
    "## 更新亮点",
    "",
    highlightItems,
    "",
    "## 新增功能",
    "",
    bulletList(features, "本次版本无新增用户侧功能，详见下方优化与修复。"),
    "",
    "## 交互与体验优化",
    "",
    bulletList(improvements, "围绕构建发布与运行稳定性完成常规优化。"),
    "",
    "## 问题修复",
    "",
    bulletList(fixes, "本次版本无独立缺陷修复记录，详见上述更新项。"),
    "",
    "## 多端与升级说明",
    "",
    `- **支持平台**：macOS（\`arm64\` / \`x64\` \`.dmg\`）、Windows（\`-setup.exe\` / \`.msi\`）、Linux（\`.AppImage\` / \`.deb\`）、Android（\`arm64 .apk\`）、iOS（\`arm64 .ipa\` 及 TestFlight 内部测试）、HarmonyOS NEXT（\`arm64 .hap\`）与中转/主机守护进程（\`herdr-pocket-${version}.tar.gz\`）。`,
    "- **兼容与升级**：向下兼容现有配对配置；未发生源码改动的平台通道将由发布流水线自动沿用上一版本产物。",
    "",
  ].join("\n");
}

function main() {
  const { values } = parseArgs({
    options: {
      bump: { type: "string", default: "patch" },
      version: { type: "string", default: "" },
      notes: { type: "string", default: "" },
      write: { type: "boolean", default: false },
      "github-output": { type: "string", default: "" },
    },
  });

  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const pkgVer = parseSemver(pkg.version);
  const latestTag = getLatestVersionTag();

  let base = pkgVer;
  if (latestTag && (!base || compareSemver(latestTag.parsed, base) > 0)) {
    base = latestTag.parsed;
  }
  if (!base) {
    throw new Error("Could not determine current base version from package.json or git tags");
  }

  const nextVersion = computeNextVersion(base.raw, values.bump, values.version);
  const tag = `v${nextVersion}`;
  if (tagExists(tag)) {
    throw new Error(`Tag ${tag} already exists; pick a newer version or run Release workflow directly for ${tag}`);
  }

  const prevTag = latestTag?.tag ?? "";
  const range = prevTag ? `${prevTag}..HEAD` : "HEAD";
  const subjects = git(["log", "--no-merges", "--pretty=format:%s", range], { allowFail: true })
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const notesRel = `docs/releases/${tag}.md`;
  const notesAbs = join(ROOT, notesRel);
  let notesCreated = false;

  if (existsSync(notesAbs)) {
    const existing = readFileSync(notesAbs, "utf8").trim();
    if (Buffer.byteLength(existing, "utf8") < 40) {
      throw new Error(`Existing ${notesRel} is too short (< 40 bytes); please complete it before releasing`);
    }
  } else {
    const rendered = renderReleaseNotes({
      version: nextVersion,
      prevTag,
      subjects,
      customHighlights: values.notes,
    });
    if (values.write) {
      mkdirSync(dirname(notesAbs), { recursive: true });
      writeFileSync(notesAbs, rendered, "utf8");
      notesCreated = true;
    }
  }

  const outputs = {
    version: nextVersion,
    tag,
    prev_tag: prevTag,
    commit_count: String(subjects.length),
    notes_file: notesRel,
    notes_created: notesCreated ? "true" : "false",
  };

  for (const [k, v] of Object.entries(outputs)) {
    console.log(`${k}=${v}`);
  }
  if (values["github-output"]) {
    const lines = Object.entries(outputs)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    appendFileSync(values["github-output"], `${lines}\n`, "utf8");
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
