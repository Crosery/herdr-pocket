/** One ownership check and one publication path for automatic and explicit skill updates. */
import { createHash, randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
export interface HrpSkillBundle {
  name: string;
  skillMd: string;
  lines: number;
  references: Record<string, string>;
  referenceFiles: string[];
  indexedPlugins: Array<{
    id: string;
    cliName: string;
    prefix: string;
    enabled: boolean;
  }>;
}

const INDEX = "SKILL.md";
const REFERENCE = "reference";
const MARK = "<!-- hrp-managed-sha256:";
const REFERENCE_NAME = /^(?:platform|catalog|plugin-[a-z0-9_-]+)\.md$/i;

type DocumentOwner = (relative: string, content: string) => boolean;
export type SkillSyncOutcome = "installed" | "updated" | "unchanged" | "skipped_custom" | "skipped";

/** A checksum detects local edits even when the generated frontmatter was retained. */
export function stampSkill(content: string): string {
  return content + MARK + createHash("sha256").update(content).digest("hex") + " -->\n";
}

export function ownedSkill(content: string, legacy: () => boolean): boolean {
  const at = content.lastIndexOf(MARK);
  return at === -1 ? legacy() : stampSkill(content.slice(0, at)) === content;
}

function read(file: string): string | undefined {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error("Skill target is not a regular file");
  return readFileSync(file, "utf8");
}

/** The user-selected home is the trust boundary. Never follow links inside a harness. */
function checkTree(home: string, dir: string): void {
  const parts = relative(home, dir).split(sep);
  let parent = home;
  for (const part of parts) {
    if (part === ".." || !part) throw new Error("Invalid skill directory");
    parent = join(parent, part);
    const stat = lstatSync(parent, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("Skill directory is not a regular directory");
  }
}

type Edit = { path: string; before?: string; after?: string; preserve?: string };

function publish(home: string, edit: Edit): void {
  const { path, before, after } = edit;
  const dir = dirname(path);
  checkTree(home, dir);
  const check = () => {
    checkTree(home, dir);
    if (read(path) !== before) throw new Error("Skill changed during synchronization");
  };
  if (after === undefined) {
    check();
    if (edit.preserve) {
      linkSync(path, edit.preserve); // no replacement if an editor already preserved a copy
      check();
    }
    unlinkSync(path);
    return;
  }
  mkdirSync(dir, { recursive: true });
  checkTree(home, dir);
  const temp = join(dir, ".hrp-" + randomUUID() + ".tmp");
  try {
    writeFileSync(temp, after, { flag: "wx", mode: 0o600 });
    check();
    // Never replace a file somebody created after preflight. Replacing an
    // existing generated file is a same-directory atomic rename.
    if (before === undefined) linkSync(temp, path);
    else renameSync(temp, path);
  } finally {
    try { unlinkSync(temp); } catch { /* rename already consumed it */ }
  }
}

function references(dir: string): string[] {
  const path = join(dir, REFERENCE);
  return lstatSync(path, { throwIfNoEntry: false })
    ? readdirSync(path).filter(name => REFERENCE_NAME.test(name)).map(name => REFERENCE + "/" + name)
    : [];
}

function plan(home: string, dir: string, bundle: HrpSkillBundle, owned: DocumentOwner, mode: "install" | "refresh" | "sync") {
  checkTree(home, join(dir, REFERENCE));
  const path = join(dir, INDEX);
  const index = read(path);
  if (index === undefined && mode !== "install") return { status: "skipped" as const };
  if (index !== undefined && !owned(INDEX, index)) return { status: "skipped_custom" as const };

  const changes: Edit[] = [];
  const stale: Edit[] = [];
  for (const [name, after] of Object.entries(bundle.references)) {
    if (!name.startsWith("reference/") || !REFERENCE_NAME.test(name.slice("reference/".length))) throw new Error("Invalid skill reference");
    const path = join(dir, name);
    const before = read(path);
    if (before === after) continue;
    if (before !== undefined && !owned(name, before)) return { status: "skipped_custom" as const };
    changes.push({ path, before, after });
  }
  for (const name of references(dir)) {
    if (Object.hasOwn(bundle.references, name)) continue;
    const path = join(dir, name);
    const before = read(path);
    if (before === undefined) continue;
    if (owned(name, before)) stale.push({ path, before });
    // Explicit CLI sync retires obsolete plugin-*.md slots. Preserve any
    // pre-checksum content we cannot prove we generated, without clobbering
    // an earlier copy. Automatic sync and uninstall never touch these slots.
    else if (mode === "sync" && !before.includes(MARK)) {
      const preserve = path + ".previous";
      if (!lstatSync(preserve, { throwIfNoEntry: false })) stale.push({ path, before, preserve });
    }
  }
  // References first, index last; only then prune anything no longer linked.
  if (index !== bundle.skillMd) changes.push({ path, before: index, after: bundle.skillMd });
  changes.push(...stale);
  const status: SkillSyncOutcome = changes.length === 0 ? "unchanged" : index === undefined ? "installed" : "updated";
  return { status, changes };
}

export function inspectSkill(home: string, dir: string, bundle: HrpSkillBundle, owned: DocumentOwner): SkillSyncOutcome {
  return plan(home, dir, bundle, owned, "refresh").status;
}

export function syncSkill(home: string, dir: string, bundle: HrpSkillBundle, owned: DocumentOwner, mode: "install" | "refresh" | "sync"): SkillSyncOutcome {
  const result = plan(home, dir, bundle, owned, mode);
  for (const edit of result.changes ?? []) publish(home, edit);
  return result.status;
}

export function removeSkill(home: string, dir: string, owned: DocumentOwner) {
  checkTree(home, join(dir, REFERENCE));
  const index = read(join(dir, INDEX));
  if (index !== undefined && !owned(INDEX, index)) return { removed: false, skippedCustom: true };
  let removed = false;
  for (const name of [INDEX, ...references(dir)]) {
    const path = join(dir, name);
    const before = read(path);
    if (before === undefined || !owned(name, before)) continue;
    publish(home, { path, before });
    removed = true;
  }
  for (const path of [join(dir, REFERENCE), dir]) {
    try { rmdirSync(path); } catch { /* retain user files and non-empty directories */ }
  }
  return { removed, skippedCustom: false };
}
