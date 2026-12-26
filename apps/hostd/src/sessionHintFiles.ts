/** Local session evidence. The live host uses the asynchronous methods, not the legacy direct lookup. */
import { constants, readFileSync, statSync, type Stats } from "node:fs";
import { open, readdir, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { cleanTitle } from "./util.ts";

/** Parses the first JSON object in `s`, ignoring whatever follows it. */
export function firstJsonObject(s: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(s) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    /* fall through: trailing garbage */
  }
  let depth = 0;
  let inStr = false;
  let esc = false;
  const start = s.indexOf("{");
  if (start < 0) return undefined;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try {
        const parsed = JSON.parse(s.slice(start, i + 1)) as unknown;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : undefined;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export const ID = /^[0-9A-Za-z][0-9A-Za-z_-]{7,}$/;

// Existing on-disk index budget. A per-PID registry holds just one JSON object;
// cap it at the same single-header read budget as a rollout.
const MAX_INDEX_BYTES = 4 * 1024 * 1024;
const MAX_REGISTRY_BYTES = 64 * 1024;
const INDEX_YIELD_BYTES = MAX_REGISTRY_BYTES;
// Default libuv filesystem pool width; avoid enqueuing thousands of readlinks per process.
const IO_WIDTH = 4;

export async function boundedMap<T, R>(values: readonly T[], read: (value: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(values.length, IO_WIDTH) }, async () => {
    while (next < values.length) {
      const index = next++;
      results[index] = await read(values[index]!);
    }
  }));
  return results;
}

export function descriptorNumbers(names: string[], limit: number) {
  return names.filter(name => /^\d+$/.test(name)).map(name => ({ name, num: Number(name) }))
    .sort((a, b) => a.num - b.num).slice(0, limit);
}

export async function readDescriptors(dir: string, limit: number, current: () => boolean) {
  const fds = descriptorNumbers(await readdir(dir), limit);
  const entries = await boundedMap(fds, async fd => {
    if (!current()) return;
    try { return { target: await readlink(join(dir, fd.name)), fdNum: fd.num }; }
    catch { return undefined; } // Descriptor closed while reading the directory.
  });
  return entries.filter(e => e !== undefined);
}

type Stamped<T> = { stamp: string; value: T };
export type RegistryEntry = Stamped<string>;

function stamp(st: Stats): string {
  return [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(":");
}

/** Open nonblocking, bound memory, and reject truncated reads, path replacement and in-place rewrites. */
async function readStable<T>(
  path: string, limit: number, cached: Stamped<T> | undefined,
  parse: (data: string) => Promise<T | undefined> | T | undefined,
): Promise<Stamped<T> | undefined> {
  const info = await stat(path);
  if (!info.isFile() || info.size > limit || !info.size) return;
  const before = stamp(info);
  if (cached?.stamp === before) return cached;
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const opened = await file.stat();
    if (!opened.isFile() || stamp(opened) !== before) return;
    const data = Buffer.allocUnsafe(info.size);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    if (bytesRead !== data.length) return;
    const value = await parse(data.toString("utf8"));
    if (value === undefined || stamp(await stat(path)) !== before) return;
    return { stamp: before, value };
  } finally {
    await file.close();
  }
}

function registryId(raw: string, pid: number): string | undefined {
  const parsed = firstJsonObject(raw);
  if (!parsed || (parsed.pid !== undefined && parsed.pid !== pid)) return;
  return typeof parsed.sessionId === "string" && ID.test(parsed.sessionId) ? parsed.sessionId : undefined;
}

export function readRegistry(path: string, pid: number, cached?: RegistryEntry): Promise<RegistryEntry | undefined> {
  return readStable(path, MAX_REGISTRY_BYTES, cached, data => registryId(data, pid)).catch(() => undefined);
}

/** Direct lookup remains synchronous for callers outside the host's snapshot publisher. */
export function readRegistrySync(path: string, pid: number, cached?: RegistryEntry): RegistryEntry | undefined {
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > MAX_REGISTRY_BYTES) return;
    const before = stamp(info);
    if (cached?.stamp === before) return cached;
    const value = registryId(readFileSync(path, "utf8"), pid);
    if (value && stamp(statSync(path)) === before) return { stamp: before, value };
  } catch { /* Missing or incomplete registry entries are not parse hits. */ }
  return undefined;
}

type Names = Map<string, string[]>;

/** One immutable parse shared by all footer lookups, even for different thread names. */
export class ThreadNameIndex {
  private cached?: Stamped<Names>;
  private pending?: Promise<Stamped<Names> | undefined>;
  private readonly path: string;
  private readonly idPattern: RegExp;

  constructor(path: string, idPattern: RegExp) {
    this.path = path;
    this.idPattern = idPattern;
  }

  async ids(name: string): Promise<string[] | undefined> {
    const index = this.pending ??= readStable(this.path, MAX_INDEX_BYTES, this.cached, raw => this.parse(raw))
      .catch(() => undefined)
      .then(value => {
        this.cached = value;
        this.pending = undefined;
        return value;
      });
    const result = await index;
    return result ? [...(result.value.get(name) ?? [])] : undefined;
  }

  private async parse(raw: string): Promise<Names | undefined> {
    const latest = new Map<string, string>();
    let sinceYield = 0;
    for (const line of raw.split("\n")) {
      sinceYield += Buffer.byteLength(line) + 1;
      if (sinceYield >= INDEX_YIELD_BYTES) {
        await setImmediate();
        sinceYield = 0;
      }
      if (!line.trim()) continue;
      let row: { id?: unknown; thread_name?: unknown };
      try { row = JSON.parse(line); } catch { return; } // A partial record can hide a competing title.
      if (typeof row?.id === "string" && this.idPattern.test(row.id) && typeof row.thread_name === "string") {
        latest.set(row.id, row.thread_name);
      }
    }
    const byName: Names = new Map();
    for (const [id, title] of latest) {
      sinceYield += Buffer.byteLength(title) + id.length;
      if (sinceYield >= INDEX_YIELD_BYTES) {
        await setImmediate();
        sinceYield = 0;
      }
      const key = cleanTitle(title);
      if (!key) continue;
      const ids = byName.get(key);
      if (ids) ids.push(id);
      else byName.set(key, [id]);
    }
    return byName;
  }
}

/** Coalesce one synchronous collect() sweep, bound concurrent PID scans and notify once per changed batch. */
export class LocalProbeQueue {
  private pending: Array<() => Promise<boolean>> = [];
  private running = false;
  private readonly changed: () => void;

  constructor(changed: () => void) { this.changed = changed; }

  enqueue(work: () => Promise<boolean>): Promise<boolean> {
    const result = new Promise<boolean>(resolve => {
      this.pending.push(async () => {
        const changed = await work().catch(() => false);
        resolve(changed);
        return changed;
      });
    });
    if (!this.running) {
      this.running = true;
      queueMicrotask(() => { void this.drain(); });
    }
    return result;
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending.length) {
        const batch = this.pending;
        this.pending = [];
        const results = await boundedMap(batch, probe => probe());
        if (results.some(Boolean)) this.changed();
      }
    } finally { this.running = false; }
  }
}
