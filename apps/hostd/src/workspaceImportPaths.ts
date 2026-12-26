/** Constrain untrusted workspace references to both the host file policy and the viewer's explicit selection. */
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { inside, isPrivateAgentCredentialsPath, isPrivateName } from "./files.ts";
import { RpcFailure } from "./sessionRpc.ts";

// Workspace records are small metadata, not exports of source files or session history.
export const IMPORT_FILE_BYTES = 4 * 1024 * 1024;
const PATH_BYTES = 4096; // Upper bound on a local metadata reference, not an entitlement to open it.
const MAX_PATH_PARTS = 64; // Bound component checks independently of JSON structure depth.
export const invalidImport = (message = "工作区记录格式无效或超出范围") => new RpcFailure("bad_request", message);
const forbidden = () => new RpcFailure("forbidden", "请仅选择允许读取的普通本地目录或记录文件，不要使用链接或私密位置");
const replaced = () => new RpcFailure("conflict", "工作区来源已改变，请重新预览");

export interface ImportPathPolicy { privateDirs: readonly string[]; filesDir: string }
export interface FolderEvidence { folder: string; identity: string | null }
type Base = { alias: string; root: string };
type Checked = { path: string; stat: BigIntStats | null };

function clean(value: unknown, absolute: boolean): string {
  if (typeof value !== "string" || !value || value !== value.trim() || Buffer.byteLength(value) > PATH_BYTES ||
      /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value) || /^[\\/]{2}/.test(value) ||
      (absolute && !isAbsolute(value)) || (sep === "/" && value.includes("\\"))) throw invalidImport("请使用本机的绝对路径");
  const parts = value.slice(parse(value).root.length).split(/[\\/]+/).filter(Boolean);
  if (parts.length > MAX_PATH_PARTS || parts.some(p => p === "." || p === ".." || p === "~" || p.includes(":"))) throw invalidImport();
  if (isPrivateAgentCredentialsPath(value) || parts.some(isPrivateName)) throw forbidden();
  // Device and trailing-dot aliases must not defeat name checks on Windows.
  if (sep === "\\" && (parse(value).root === "\\" || parts.some(p =>
    /[ .]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p)))) throw forbidden();
  return value;
}

function identity(s: BigIntStats) {
  return [s.dev, s.ino, s.birthtimeNs].join(":");
}

function stamp(s: BigIntStats) {
  return [identity(s), s.size, s.mtimeNs, s.ctimeNs].join(":");
}

function verifyRegular(s: BigIntStats) {
  if (!s.isFile() || s.nlink !== 1n) throw forbidden();
  if (s.size < 1n || s.size > BigInt(IMPORT_FILE_BYTES)) throw invalidImport("工作区记录文件为空或过大");
}

/** Only trusted host roots may have OS-provided aliases. Never canonicalize away a user-supplied link. */
export async function importPathAccess(policy: ImportPathPolicy) {
  const bases: Base[] = [];
  for (const root of new Set([homedir(), tmpdir(), policy.filesDir])) {
    if (!root || !isAbsolute(root) || resolve(root) === parse(root).root) continue;
    const canonical = await realpath(root).catch(() => null);
    if (!canonical || canonical === parse(canonical).root) continue;
    bases.push({ alias: resolve(root), root: canonical }, { alias: canonical, root: canonical });
  }
  bases.sort((a, b) => b.alias.length - a.alias.length);
  const blocked = new Set<string>();
  for (const path of policy.privateDirs) {
    blocked.add(resolve(path));
    blocked.add(await realpath(path).catch(() => resolve(path)));
  }

  function normalize(value: unknown): { root: string; path: string } {
    const source = resolve(clean(value, true));
    const base = bases.find(b => inside(b.alias, source));
    if (!base || source === base.alias) throw forbidden();
    const path = join(base.root, relative(base.alias, source));
    if ([...blocked].some(dir => inside(dir, path) || inside(dir, source))) throw forbidden();
    return { root: base.root, path };
  }

  async function inspect(value: string, allowed?: readonly string[]): Promise<Checked> {
    const { root, path } = normalize(value);
    if (allowed && !allowed.some(folder => inside(folder, path))) throw forbidden();
    let cursor = root;
    let stat: BigIntStats | null = null;
    for (const part of relative(root, path).split(sep)) {
      cursor = join(cursor, part);
      stat = await lstat(cursor, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "EACCES" || error.code === "ENOTDIR") return null;
        throw forbidden();
      });
      if (!stat) return { path, stat: null };
      if (stat.isSymbolicLink()) throw forbidden();
      if (cursor !== path && !stat.isDirectory()) return { path, stat: null };
    }
    const actual = await realpath(path).catch(() => null);
    if (!actual || !inside(root, actual) || (allowed && !allowed.some(folder => inside(folder, actual))) ||
        [...blocked].some(dir => inside(dir, actual))) throw forbidden();
    if (actual !== path && actual.toLowerCase() !== path.toLowerCase()) throw forbidden();
    clean(actual, true);
    return { path: actual, stat };
  }

  async function folder(value: string, allowed?: readonly string[]): Promise<FolderEvidence> {
    const { path, stat } = await inspect(value, allowed);
    return { folder: path, identity: stat?.isDirectory() ? identity(stat) : null };
  }

  async function archive(value: string) {
    if (!/\.json$/i.test(clean(value, true))) throw invalidImport("请选择 JSON 工作区记录文件");
    const initial = await inspect(value);
    if (!initial.stat) throw invalidImport("无法读取工作区记录文件");
    verifyRegular(initial.stat);
    const file = await open(initial.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      .catch(() => { throw forbidden(); });
    try {
      const before = await file.stat({ bigint: true });
      verifyRegular(before);
      if (stamp(before) !== stamp(initial.stat)) throw replaced();
      // Bounded reads even if a concurrent writer appends during the read.
      const data = Buffer.alloc(Number(before.size) + 1);
      let used = 0;
      while (used < data.length) {
        const { bytesRead } = await file.read(data, used, data.length - used, used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      const after = await inspect(value);
      if (!after.stat || stamp(after.stat) !== stamp(before) || BigInt(used) !== before.size ||
          stamp(await file.stat({ bigint: true })) !== stamp(before)) throw replaced();
      const content = data.subarray(0, used);
      return {
        parent: dirname(initial.path),
        revision: stamp(before) + ":" + createHash("sha256").update(content).digest("hex"),
        content,
      };
    } finally { await file.close(); }
  }

  function reference(value: string, parent: string): string {
    const path = clean(value, false);
    return isAbsolute(path) ? path : join(parent, path);
  }
  function localKey(value: string): string | null {
    try { return normalize(value).path; } catch { return null; }
  }

  return { folder, archive, reference, localKey };
}
