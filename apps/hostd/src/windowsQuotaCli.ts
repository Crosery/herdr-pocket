import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, normalize } from "node:path";
import { commonBins } from "./create.ts";
import { programExtensions, windowsBins } from "./platform.ts";
export type QuotaCliName = "omp" | "agy" | "gh";

export const WINDOWS_EXECUTABLE_EXTS = [".exe", ".cmd", ".bat", ""] as const;

interface Search {
  path?: string;
  common?: readonly string[];
  fallback?: readonly string[];
  preferred?: string;
  skipFallback?: boolean;
  probe?: (file: string) => Promise<string | undefined>;
}

async function executable(file: string): Promise<string | undefined> {
  try {
    if (!(await stat(file)).isFile()) return undefined;
    return await realpath(file).catch(() => normalize(file));
  } catch { return undefined; }
}

/**
 * The background quota refresh must never walk Windows PATH synchronously on
 * the session.events loop. Probe one location at a time, preserve extension
 * priority and reuse each result across the preferred and PATHEXT passes.
 */
export async function windowsQuotaCliCandidates(name: QuotaCliName, opts: Search = {}): Promise<string[]> {
  const path = (opts.path ?? process.env.PATH ?? process.env.Path ?? "").split(";");
  const common = opts.common ?? [join(homedir(), ".local", "bin"), ...commonBins()];
  const checked = new Map<string, string | undefined>();
  const found = new Map<string, string>();
  const probe = opts.probe ?? executable;
  async function inspect(file: string) {
    const key = normalize(file).toLowerCase();
    if (!checked.has(key)) checked.set(key, await probe(file));
    const canonical = checked.get(key)?.toLowerCase();
    if (!canonical) return false;
    if (!found.has(canonical)) found.set(canonical, file);
    return true;
  }
  async function search(dirs: readonly string[], extensions: readonly string[], firstOnly: boolean) {
    const seen = new Set<string>();
    for (const raw of dirs) {
      const dir = raw.trim().replace(/^"(.*)"$/, "$1");
      const key = normalize(dir).toLowerCase();
      if (!dir || seen.has(key)) continue;
      seen.add(key);
      for (const ext of extensions) {
        const size = found.size;
        if (await inspect(join(dir, name + ext))) {
          if (firstOnly) return;
          if (found.size !== size) break;
        }
      }
    }
  }
  if (opts.preferred) await inspect(opts.preferred);
  await search([...path, ...common], WINDOWS_EXECUTABLE_EXTS, false);
  if (!found.size && !opts.skipFallback) {
    await search([...path, ...(opts.fallback ?? windowsBins())], programExtensions(), true);
  }
  return [...found.values()];
}
