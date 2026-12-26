/** Read-only source adapters. Only inert, bounded folder metadata crosses this boundary. */
import { createHash } from "node:crypto";
import { opendir } from "node:fs/promises";
import { basename, join } from "node:path";
import { FILES_IGNORED, type DiscoverImportableRequest, type WorkspaceImportPlan } from "@herdr-pocket/protocol";
import { isPrivateName } from "./files.ts";
import { RpcFailure } from "./sessionRpc.ts";
import { importPathAccess, invalidImport, type FolderEvidence, type ImportPathPolicy } from "./workspaceImportPaths.ts";

// One interactive preview, not a recursive indexer. Reject oversized input, never imply a partial scan is complete.
const MAX_ROOTS = 32;
const MAX_DIRECTORY_ENTRIES = 12_000; // Same work bound as the host workspace suffix search.
const MAX_FOLDER_PROBES = 512;
const MAX_JSON_DEPTH = 24;
const MAX_JSON_NODES = 32_768;
const MAX_TABLE_ROWS = 1_024;
const MAX_PREVIEW = 256;
const MAX_NAME_LENGTH = 128; // A human-readable space or group label.
const PROJECT_MARKERS = new Set([".git", "package.json", "Cargo.toml", "go.mod", "pyproject.toml", "pom.xml", "build.gradle", "CMakeLists.txt"]);
const IGNORED = new Set<string>(FILES_IGNORED);

type Row = Record<string, unknown>;
type PathAccess = Awaited<ReturnType<typeof importPathAccess>>;
interface SourceFolder extends FolderEvidence { name: string; groupName?: string }
interface Reference { path: string; name?: string; groupName?: string }
export interface WorkspaceSource {
  kind: WorkspaceImportPlan["sourceKind"];
  revision: string;
  folders: SourceFolder[];
}

function row(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function importName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_NAME_LENGTH ||
      /[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value) || /^\.\.?$/.test(value.trim())) {
    throw invalidImport("空间或分组名称无效，请修改后重试");
  }
  return value.trim().normalize("NFC");
}

function archiveRows(content: Uint8Array): Reference[] {
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content)); }
  catch { throw invalidImport("无法识别 JSON 工作区记录"); }
  if (!row(raw)) throw invalidImport();
  let count = 0;
  const visit = (v: unknown, depth: number) => {
    if (++count > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) throw invalidImport();
    if (v && typeof v === "object") for (const child of Object.values(v)) visit(child, depth + 1);
  };
  visit(raw, 0);
  const tables = ["repos", "projects", "projectGroups", "folderWorkspaces"] as const;
  if (tables.filter(k => Object.hasOwn(raw, k)).length < 2 ||
      (raw.worktreeMeta !== undefined && !row(raw.worktreeMeta)) ||
      (raw.settings !== undefined && !row(raw.settings)) ||
      (raw.schemaVersion !== undefined && raw.schemaVersion !== 1)) throw invalidImport("不支持此工作区记录结构或版本");
  const meta = Object.entries(raw.worktreeMeta ?? {});
  let total = meta.length;
  const readTable = (key: typeof tables[number]): Row[] => {
    const rows = raw[key] === undefined ? [] : raw[key];
    if (!Array.isArray(rows) || !rows.every(row)) throw invalidImport();
    total += rows.length;
    if (total > MAX_TABLE_ROWS) throw invalidImport("记录过多，请按目录分批预览");
    return rows;
  };
  const projects = readTable("projects");
  const repos = readTable("repos");
  const groups = readTable("projectGroups");
  const workspaces = readTable("folderWorkspaces");
  const id = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : undefined;
  const index = (rows: Row[]) => {
    const map = new Map<string, Row>();
    for (const item of rows) {
      const key = id(item.id);
      if (!key) continue;
      if (map.has(key)) throw invalidImport("工作区记录存在重复标识");
      map.set(key, item);
    }
    return map;
  };
  const byGroup = index(groups);
  const byProject = index(projects);
  const byRepo = index(repos);
  const memberships = new Map<string, string>();
  for (const group of groups) {
    if (!Array.isArray(group.projectIds) || !id(group.name)) continue;
    for (const key of group.projectIds) {
      if (!id(key)) continue;
      const name = importName(group.name);
      if (memberships.has(key) && memberships.get(key) !== name) throw invalidImport("项目分组不明确");
      memberships.set(key, name);
    }
  }

  const refs: Reference[] = [];
  // Unlike a display label or archive id, whitespace can name a different directory.
  function pathOf(item?: Row) {
    if (!item) return;
    for (const value of [item.folder, item.path, item.worktreePath, item.rootPath]) {
      if (value === undefined || value === null || value === "") continue;
      if (typeof value !== "string") throw invalidImport();
      return value; // preserve the exact spelling until the common path validator runs
    }
  }
  function append(item: Row, fallback?: Row, linkedProject?: Row) {
    const path = pathOf(item) ?? pathOf(fallback);
    if (!path) return;
    const project = linkedProject ?? byProject.get(id(item.projectId) ?? "");
    const groupId = id(item.groupId) ?? id(item.projectGroupId) ?? id(project?.groupId) ?? id(project?.projectGroupId);
    const groupName = id(item.groupName) ?? id(byGroup.get(groupId ?? "")?.name) ?? memberships.get(id(project?.id) ?? "");
    const name = id(item.name) ?? id(item.label) ?? id(fallback?.name);
    refs.push({ path, ...(name ? { name: importName(name) } : {}), ...(groupName ? { groupName: importName(groupName) } : {}) });
  }

  // Resolve explicit references only. No launch, settings, environment or tab payload is copied.
  for (const item of projects) append(item, byRepo.get(id(item.repoId) ?? ""), item);
  for (const item of workspaces) append(item);
  for (const item of repos) append(item);
  for (const [, item] of meta) if (row(item)) append(item);
  if (!refs.length && (repos.length || projects.length || workspaces.length)) throw invalidImport("记录中没有可识别的目录，请改为选择文件夹");
  return refs;
}

async function fromDirectories(roots: FolderEvidence[], access: PathAccess): Promise<Reference[]> {
  const refs: Reference[] = [];
  let entries = 0;
  let probes = 0;
  async function probe(path: string, children?: string[]) {
    if (++probes > MAX_FOLDER_PROBES) throw invalidImport("子目录过多，请缩小预览范围");
    const dir = await opendir(path);
    for await (const entry of dir) {
      if (++entries > MAX_DIRECTORY_ENTRIES) throw invalidImport("目录项目过多，请缩小预览范围");
      if (entry.isSymbolicLink()) continue;
      if (PROJECT_MARKERS.has(entry.name) && (entry.isDirectory() || entry.isFile())) return true;
      if (children && entry.isDirectory() && !entry.name.startsWith(".") && !isPrivateName(entry.name) && !IGNORED.has(entry.name)) {
        children.push(join(path, entry.name));
      }
    }
    return false;
  }
  for (const root of roots) {
    const children: string[] = [];
    const before = refs.length;
    if (!await probe(root.folder, children)) {
      for (const child of children.sort()) {
        const evidence = await access.folder(child, [root.folder]);
        if (evidence.identity && await probe(evidence.folder)) refs.push({ path: evidence.folder });
      }
    }
    // An explicitly selected folder is also useful for projects with no known markers.
    if (refs.length === before) refs.push({ path: root.folder });
    if ((await access.folder(root.folder)).identity !== root.identity) throw new RpcFailure("conflict", "来源目录已变化，请重新预览");
  }
  return refs;
}

async function discover(input: DiscoverImportableRequest, policy: ImportPathPolicy): Promise<WorkspaceSource> {
  if (!row(input) || Object.keys(input).some(k => k !== "roots" && k !== "archivePath") ||
      (input.archivePath !== undefined && typeof input.archivePath !== "string") ||
      (input.roots !== undefined && (!Array.isArray(input.roots) || input.roots.length > MAX_ROOTS)) ||
      (input.archivePath === undefined && !input.roots?.length)) throw invalidImport("请先指定要读取的目录或记录文件");

  const access = await importPathAccess(policy);
  const roots: FolderEvidence[] = [];
  for (const value of new Set(input.roots)) {
    const root = await access.folder(value);
    if (!root.identity) throw invalidImport("所选目录不可读");
    roots.push(root);
  }
  const archive = input.archivePath === undefined ? undefined : await access.archive(input.archivePath);
  const refs = archive ? archiveRows(archive.content) : await fromDirectories(roots, access);
  const allowed = archive && !roots.length ? [archive.parent] : roots.map(r => r.folder);
  const distinct = new Map<string, SourceFolder>();
  for (const ref of refs) {
    const path = archive ? access.reference(ref.path, archive.parent) : ref.path;
    const evidence = await access.folder(path, allowed);
    const key = evidence.identity ?? evidence.folder;
    const earlier = distinct.get(key);
    if (earlier) {
      if (ref.groupName && !earlier.groupName) earlier.groupName = ref.groupName;
      continue;
    }
    distinct.set(key, {
      ...evidence, name: ref.name ?? importName(basename(evidence.folder)),
      ...(ref.groupName ? { groupName: ref.groupName } : {}),
    });
    if (distinct.size > MAX_PREVIEW) throw invalidImport("工作区数量过多，请分批导入");
  }
  const folders = [...distinct.values()];
  const revision = createHash("sha256").update(JSON.stringify([roots, archive?.revision, folders])).digest("hex");
  return { kind: archive ? "archive" : "directory", revision, folders };
}

export async function discoverWorkspaceSource(input: DiscoverImportableRequest, policy: ImportPathPolicy): Promise<WorkspaceSource> {
  try { return await discover(input, policy); }
  catch (e) {
    if (e instanceof RpcFailure) throw e;
    throw invalidImport("无法读取指定的工作区来源，请检查路径和权限");
  }
}
