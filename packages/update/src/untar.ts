// Unpacks a release .tar.gz with Node alone. Used on Windows, where the bundle's links
// (pnpm's node_modules are links) can't be made by tar.exe without Developer Mode: each
// link to a folder becomes a directory junction, which any user may create.
//
// No imports outside Node, so scripts/install-host.ps1 can run this one file from the
// bundle before anything else is unpacked:
//   node untar.ts <bundle.tar.gz>            print the bundle's version
//   node untar.ts <bundle.tar.gz> <folder>   unpack it into <folder> (its top folder dropped)

import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export interface TarEntry {
  /** Path inside the archive, with `/` separators. */
  name: string;
  type: "file" | "dir" | "symlink" | "hardlink" | "other";
  mode: number;
  data: Buffer;
  /** Target of a symlink or hard link. */
  link: string;
}

const text = (b: Buffer, start: number, len: number) => {
  const s = b.subarray(start, start + len);
  const end = s.indexOf(0);
  return (end < 0 ? s : s.subarray(0, end)).toString("utf8");
};

function octal(b: Buffer, start: number, len: number): number {
  // Base-256 for values too big for octal (GNU): high bit of the first byte set.
  if (b[start]! & 0x80) {
    if (b[start]! & 0x40) throw new Error("invalid negative base-256 tar header field");
    let n = b[start]! & 0x7f;
    for (let i = 1; i < len; i++) n = n * 256 + b[start + i]!;
    if (!Number.isSafeInteger(n) || n < 0) throw new Error("invalid base-256 tar header field");
    return n;
  }
  const s = text(b, start, len).trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) throw new Error(`invalid octal tar header field: ${JSON.stringify(s)}`);
  const n = Number.parseInt(s, 8);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`invalid octal tar header field: ${JSON.stringify(s)}`);
  return n;
}

/** `key=value` records of a pax header. */
function pax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  let i = 0;
  while (i < data.length) {
    const space = data.indexOf(0x20, i);
    if (space < 0) break;
    const len = Number.parseInt(data.subarray(i, space).toString("utf8"), 10);
    if (!(len > 0)) break;
    const record = data.subarray(space + 1, i + len - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    i += len;
  }
  return out;
}

/** The entries of an uncompressed tar (ustar, pax and GNU long names). */
export function readTar(tar: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let longName: string | undefined;
  let longLink: string | undefined;
  let next: Record<string, string> = Object.create(null);
  let off = 0;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const size = octal(h, 124, 12);
    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    if (!Number.isSafeInteger(size) || size < 0 || dataEnd > tar.length) {
      throw new Error(`truncated tar archive: entry needs ${size} bytes at offset ${off}`);
    }
    const flag = String.fromCharCode(h[156]!);
    const data = tar.subarray(dataStart, dataEnd);
    off += 512 + Math.ceil(size / 512) * 512;
    if (flag === "L") {
      longName = text(data, 0, data.length);
      continue;
    }
    if (flag === "K") {
      longLink = text(data, 0, data.length);
      continue;
    }
    if (flag === "x") {
      next = pax(data);
      continue;
    }
    if (flag === "g") continue;
    let name = text(h, 0, 100);
    if (text(h, 257, 5) === "ustar") {
      const prefix = text(h, 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    name = next.path ?? longName ?? name;
    const link = next.linkpath ?? longLink ?? text(h, 157, 100);
    longName = longLink = undefined;
    next = Object.create(null);
    const type =
      flag === "0" || flag === "\0" || flag === "7" ? "file" : flag === "5" ? "dir" : flag === "2" ? "symlink" : flag === "1" ? "hardlink" : "other";
    entries.push({ name, type, mode: octal(h, 100, 8) & 0o7777, data: Buffer.from(data), link });
  }
  return entries;
}

export interface ExtractOptions {
  /** Leading path parts to drop, like tar's --strip-components. */
  strip?: number;
  /** Paths (after stripping) to leave out, with everything under them. */
  exclude?: string[];
  /** Junctions instead of symlinks (default: on Windows). */
  junctions?: boolean;
}

/** Path inside the archive after stripping, or undefined to skip. Throws on paths that leave the folder. */
function inside(name: string, strip: number): string | undefined {
  const parts = name.replace(/\\/g, "/").split("/").filter((p) => p && p !== ".");
  if (parts.some((p) => p === "..") || isAbsolute(name) || /^[A-Za-z]:/.test(name)) throw new Error(`unsafe path in the archive: ${name}`);
  const rest = parts.slice(strip);
  return rest.length ? rest.join("/") : undefined;
}

const MAX_UNCOMPRESSED_TAR_BYTES = 512 * 1024 * 1024;
const SAFE_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function isSafeTarVersion(v: string): boolean {
  if (!v || v.length > 128) return false;
  if (v.includes("..") || v.includes("/") || v.includes("\\") || v.includes("\0")) return false;
  return SAFE_SEMVER_RE.test(v);
}

/** Unpacks a .tar.gz into `dest` (created if missing). */
export function extractTarGz(file: string, dest: string, o: ExtractOptions = {}): void {
  extractTar(gunzipSync(readFileSync(file), { maxOutputLength: MAX_UNCOMPRESSED_TAR_BYTES }), dest, o);
}

export function extractTar(tar: Buffer, dest: string, o: ExtractOptions = {}): void {
  const strip = o.strip ?? 0;
  const junctions = o.junctions ?? process.platform === "win32";
  const exclude = (o.exclude ?? []).map((e) => e.replace(/^\/+|\/+$/g, ""));
  const root = resolve(dest);
  mkdirSync(root, { recursive: true });
  const realRoot = realpathSync(root);
  const within = (p: string, base = realRoot) => p === base || p.startsWith(base + sep);

  const ensureSafeDir = (relParts: readonly string[], name: string): string => {
    let cur = realRoot;
    for (const seg of relParts) {
      cur = join(cur, seg);
      try {
        const st = lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`unsafe path in the archive: ${name}`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          mkdirSync(cur);
        } else {
          throw err;
        }
      }
    }
    return cur;
  };

  const assertNoSymlinkLeaf = (leafPath: string, name: string): void => {
    try {
      if (lstatSync(leafPath).isSymbolicLink()) {
        throw new Error(`unsafe path in the archive: ${name}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  };

  const resolveSymlinkTarget = (parentReal: string, linkTarget: string, name: string): string => {
    if (!linkTarget || isAbsolute(linkTarget) || /^[A-Za-z]:/.test(linkTarget) || linkTarget.startsWith("\\")) {
      throw new Error(`link outside the archive: ${name} -> ${linkTarget}`);
    }
    let cur = parentReal;
    const queue = linkTarget.replace(/\\/g, "/").split("/");
    let hops = 0;
    while (queue.length > 0) {
      const seg = queue.shift()!;
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        const up = dirname(cur);
        if (up === cur || !within(up)) {
          throw new Error(`link outside the archive: ${name} -> ${linkTarget}`);
        }
        cur = up;
        continue;
      }
      const next = join(cur, seg);
      let st;
      try {
        st = lstatSync(next);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          cur = next;
          continue;
        }
        throw err;
      }
      if (st.isSymbolicLink()) {
        if (++hops > 40) throw new Error(`unsafe symlink loop in the archive: ${name} -> ${linkTarget}`);
        const raw = readlinkSync(next);
        if (isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) {
          const resolvedRaw = resolve(raw);
          if (!within(resolvedRaw)) {
            throw new Error(`link outside the archive: ${name} -> ${linkTarget}`);
          }
          cur = realRoot;
          const relFromRoot = resolvedRaw.slice(realRoot.length).replace(/^[\\/]+/, "");
          if (relFromRoot) queue.unshift(...relFromRoot.split(/[\\/]/));
        } else {
          queue.unshift(...raw.replace(/\\/g, "/").split("/"));
        }
        continue;
      }
      cur = next;
    }
    if (!within(cur)) throw new Error(`link outside the archive: ${name} -> ${linkTarget}`);
    return cur;
  };

  const links: Array<{ name: string; relParts: string[]; path: string; link: string; target: string; hard: boolean }> = [];

  for (const e of readTar(tar)) {
    const rel = inside(e.name, strip);
    if (!rel || exclude.some((x) => rel === x || rel.startsWith(`${x}/`))) continue;
    const parts = rel.split("/");
    const path = join(realRoot, ...parts);
    if (e.type === "dir") {
      ensureSafeDir(parts, e.name);
    } else if (e.type === "file") {
      const parentReal = ensureSafeDir(parts.slice(0, -1), e.name);
      const leafPath = join(parentReal, parts[parts.length - 1]!);
      assertNoSymlinkLeaf(leafPath, e.name);
      writeFileSync(leafPath, e.data, { mode: (e.mode & 0o777) | 0o600 });
    } else if (e.type === "symlink" || e.type === "hardlink") {
      // Hard links name another entry of the archive; symlinks are relative to their folder.
      let target: string;
      if (e.type === "hardlink") {
        const targetRel = inside(e.link, strip);
        if (!targetRel) throw new Error(`link outside the archive: ${e.name} -> ${e.link}`);
        target = join(realRoot, ...targetRel.split("/"));
      } else {
        if (!e.link || isAbsolute(e.link) || /^[A-Za-z]:/.test(e.link) || e.link.startsWith("\\")) {
          throw new Error(`link outside the archive: ${e.name} -> ${e.link}`);
        }
        target = resolve(dirname(path), e.link);
      }
      if (!within(target)) throw new Error(`link outside the archive: ${e.name} -> ${e.link}`);
      links.push({ name: e.name, relParts: parts, path, link: e.link, target, hard: e.type === "hardlink" });
    }
  }

  if (!junctions) {
    const createdSymlinks: Array<{ parentReal: string; leafPath: string; link: string; name: string }> = [];
    for (const l of links) {
      const parentReal = ensureSafeDir(l.relParts.slice(0, -1), l.name);
      const leafPath = join(parentReal, l.relParts[l.relParts.length - 1]!);
      assertNoSymlinkLeaf(leafPath, l.name);
      if (l.hard) {
        const targetStat = lstatSync(l.target);
        if (targetStat.isSymbolicLink() || !within(realpathSync(l.target))) {
          throw new Error(`link outside the archive: ${l.name} -> ${l.link}`);
        }
        copyFileSync(l.target, leafPath);
      } else {
        resolveSymlinkTarget(parentReal, l.link, l.name);
        symlinkSync(l.link, leafPath);
        createdSymlinks.push({ parentReal, leafPath, link: l.link, name: l.name });
      }
    }
    // Re-validate all created symlinks once all links exist, catching reverse-order symlink chains.
    for (const s of createdSymlinks) {
      try {
        resolveSymlinkTarget(s.parentReal, s.link, s.name);
      } catch (err) {
        for (const created of createdSymlinks) {
          try {
            unlinkSync(created.leafPath);
          } catch {
            /* best-effort cleanup */
          }
        }
        throw err;
      }
    }
    return;
  }
  // Junctions last, so their targets exist; a link to a link resolves once that one is made.
  let pending = links;
  for (let round = 0; pending.length && round < 8; round++) {
    const later: typeof links = [];
    for (const l of pending) {
      const parentReal = ensureSafeDir(l.relParts.slice(0, -1), l.name);
      const resolvedTarget = l.hard ? l.target : resolveSymlinkTarget(parentReal, l.link, l.name);
      if (!existsSync(resolvedTarget)) {
        later.push(l);
        continue;
      }
      const leafPath = join(parentReal, l.relParts[l.relParts.length - 1]!);
      assertNoSymlinkLeaf(leafPath, l.name);
      if (l.hard && lstatSync(resolvedTarget).isSymbolicLink()) {
        throw new Error(`link outside the archive: ${l.name} -> ${l.link}`);
      }
      const realTarget = realpathSync(resolvedTarget);
      if (!within(realTarget)) throw new Error(`link outside the archive: ${l.name} -> ${l.link}`);
      if (statSync(realTarget).isDirectory()) symlinkSync(realTarget, leafPath, "junction");
      else copyFileSync(realTarget, leafPath);
    }
    pending = later;
  }
  if (pending.length) throw new Error(`links to nothing in the archive: ${pending.map((l) => l.link).join(", ")}`);
}

/** The version in the archive's top-level package.json. */
export function tarVersion(file: string): string {
  for (const e of readTar(gunzipSync(readFileSync(file), { maxOutputLength: MAX_UNCOMPRESSED_TAR_BYTES }))) {
    const parts = e.name.replace(/\\/g, "/").split("/").filter((p) => p && p !== ".");
    if (e.type === "file" && parts.length === 2 && parts[0] !== ".." && parts[1] === "package.json") {
      const v = JSON.parse(e.data.toString("utf8")).version;
      if (typeof v === "string" && v) {
        if (!isSafeTarVersion(v)) throw new Error(`unsafe release version in ${file}: ${JSON.stringify(v)}`);
        return v;
      }
    }
  }
  throw new Error(`${file} has no package.json with a version`);
}

// What install-host.ps1 runs (see the top of this file).
const same = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
if (process.argv[1] && same(resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  const [file, dest] = process.argv.slice(2);
  if (!file) {
    console.error("usage: node untar.ts <bundle.tar.gz> [<folder>]");
    process.exit(2);
  }
  if (dest) extractTarGz(file, dest, { strip: 1, exclude: ["apps/mobile", "docs"] });
  console.log(tarVersion(file));
}
