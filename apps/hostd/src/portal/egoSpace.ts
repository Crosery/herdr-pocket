import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EgoSpacePhase, RemoteWindowInfo } from "@herdr-pocket/protocol";

export interface EgoTaskSpaceEntry {
  id: number;
  name: string;
  taskId: string;
  createdBy: string;
  ownership: string;
  profileId?: string;
  profileName?: string;
  recentTabTitles?: string[];
}

export interface EgoWindowMatchTarget {
  spaceId?: number;
  spaceName?: string;
  activeTabTitle?: string;
  recentTabTitles?: string[];
}

const EGO_SPACE_QUERY_TTL_MS = 1200;
const spaceQueryCache = new Map<string, { at: number; spaces: EgoTaskSpaceEntry[] }>();
const spaceQueryInflight = new Map<string, Promise<EgoTaskSpaceEntry[]>>();

/**
 * Resolves the local `ego-browser` CLI executable, checking common macOS/Linux user-bin directories
 * so background launchd/systemd daemons find it even under a minimal `PATH`.
 */
export function resolveEgoBrowserBin(): string | null {
  const isWin = process.platform === "win32";
  const sep = isWin ? ";" : ":";
  const pathDirs = (process.env.PATH ?? "").split(sep).filter(Boolean);
  const home = homedir();
  const extraDirs = isWin
    ? [join(home, ".local", "bin")]
    : [join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  const names = isWin ? ["ego-browser.exe", "ego-browser.cmd", "ego-browser"] : ["ego-browser"];

  for (const dir of [...pathDirs, ...extraDirs]) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function normalizeSpaceEntry(raw: unknown): EgoTaskSpaceEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "number" || !Number.isSafeInteger(r.id) || r.id < 0) return null;
  if (typeof r.name !== "string" || typeof r.createdBy !== "string" || typeof r.ownership !== "string") return null;
  const titles = Array.isArray(r.recentTabTitles)
    ? r.recentTabTitles.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim())
    : undefined;
  return {
    id: r.id,
    name: r.name,
    taskId: typeof r.taskId === "string" ? r.taskId : "",
    createdBy: r.createdBy,
    ownership: r.ownership,
    ...(typeof r.profileId === "string" && r.profileId ? { profileId: r.profileId } : {}),
    ...(typeof r.profileName === "string" && r.profileName ? { profileName: r.profileName } : {}),
    ...(titles?.length ? { recentTabTitles: titles } : {}),
  };
}

/** The CLI buffers console output on either channel, alongside unrelated update notices. */
export function parseEgoPayload(stdout: string, stderr: string, tag: string): unknown {
  const lines = [stdout, stderr].flatMap(channel => channel.split(/\r?\n/)).filter(line => line.startsWith(tag));
  if (lines.length !== 1) return null;
  try {
    return JSON.parse(lines[0]!.slice(tag.length));
  } catch {
    return null;
  }
}

/**
 * Queries `ego-browser` read-only (`listTaskSpaces()`) with per-server inflight coalescing and a short cache.
 */
export async function defaultQueryEgoTaskSpaces(
  serverName?: string,
  timeoutMs = 2400,
): Promise<EgoTaskSpaceEntry[]> {
  const key = serverName?.trim() || "__default__";
  const cached = spaceQueryCache.get(key);
  const now = Date.now();
  if (cached && now - cached.at < EGO_SPACE_QUERY_TTL_MS) {
    return cached.spaces;
  }
  const inflight = spaceQueryInflight.get(key);
  if (inflight) return inflight;

  const bin = resolveEgoBrowserBin();
  if (!bin) return [];

  const tag = `pocket-spaces-${randomUUID()}:`;
  const args = [
    ...(serverName?.trim() ? [`--ego-server-name=${serverName.trim()}`] : []),
    "nodejs",
    "-e",
    `console.log(${JSON.stringify(tag)} + JSON.stringify(await listTaskSpaces()))`,
  ];

  const promise = new Promise<EgoTaskSpaceEntry[]>((resolveQuery) => {
    execFile(bin, args, { timeout: timeoutMs, encoding: "utf8", windowsHide: true }, (err, stdout, stderr) => {
      const parsed = err ? null : parseEgoPayload(stdout, stderr, tag);
      if (!Array.isArray(parsed)) return resolveQuery([]);
      const spaces: EgoTaskSpaceEntry[] = [];
      const ids = new Set<number>();
      for (const raw of parsed) {
        const entry = normalizeSpaceEntry(raw);
        // Never silently drop a conflicting space and then treat its window as unclaimed.
        if (!entry || ids.has(entry.id)) return resolveQuery([]);
        spaces.push(entry);
        ids.add(entry.id);
      }
      spaceQueryCache.set(key, { at: Date.now(), spaces });
      resolveQuery(spaces);
    });
  }).finally(() => {
    spaceQueryInflight.delete(key);
  });

  spaceQueryInflight.set(key, promise);
  return promise;
}

/** Maps Ego Lite `ownership` state (plus an optional `handOff()` hint) into a normalized phase badge. */
export function ownershipToEgoPhase(ownership?: string, handoffHint?: boolean): EgoSpacePhase {
  if (handoffHint || ownership === "agentDelegatedToUser") return "handoff";
  if (ownership === "user") return "user";
  return "running";
}

function normalizeTitleToken(s?: string): string {
  return (s ?? "").trim().toLowerCase();
}

function windowMatchesAnyToken(winTitleLower: string, tokens: string[]): boolean {
  if (!winTitleLower) return false;
  return tokens.some((tok) => tok.length >= 2 && winTitleLower.includes(tok));
}

/**
 * Selects only the OS window belonging to the target Ego Lite TaskSpace.
 * Never returns a user's personal Space window when titles distinguish spaces.
 */
export function selectMatchingEgoSpaceWindow(
  wins: RemoteWindowInfo[],
  target: EgoWindowMatchTarget,
  allSpaces: EgoTaskSpaceEntry[],
): RemoteWindowInfo | undefined {
  const egoWins = wins.filter(
    (w) =>
      !w.isScreen &&
      /ego\s*lite/i.test(w.appName) &&
      (w.bounds?.width ?? 200) >= 140 &&
      (w.bounds?.height ?? 200) >= 100,
  );
  if (egoWins.length === 0) return undefined;

  const targetName = normalizeTitleToken(target.spaceName);
  const myTitleSet = new Set<string>();
  for (const raw of [target.spaceName, target.activeTabTitle, ...(target.recentTabTitles ?? [])]) {
    const norm = normalizeTitleToken(raw);
    if (norm.length >= 2 && norm !== "新标签页" && norm !== "new tab") {
      myTitleSet.add(norm);
    }
  }
  const myTabTitles: string[] = [];
  for (const raw of [target.activeTabTitle, ...(target.recentTabTitles ?? [])]) {
    const norm = normalizeTitleToken(raw);
    if (norm.length >= 2 && norm !== "新标签页" && norm !== "new tab") {
      myTabTitles.push(norm);
    }
  }

  const otherExclusiveTitles: string[] = [];
  const ambiguous = new Set<string>();
  for (const s of allSpaces) {
    const isOther =
      target.spaceId !== undefined
        ? s.id !== target.spaceId
        : s.createdBy === "user" || (Boolean(targetName) && normalizeTitleToken(s.name) !== targetName);
    if (!isOther) continue;
    for (const raw of [s.name, ...(s.recentTabTitles ?? [])]) {
      const norm = normalizeTitleToken(raw);
      if (myTitleSet.has(norm)) ambiguous.add(norm);
      if (norm.length >= 2 && !myTitleSet.has(norm) && norm !== "新标签页" && norm !== "new tab") {
        otherExclusiveTitles.push(norm);
      }
    }
  }

  const eligible = egoWins.filter((w) => !windowMatchesAnyToken(w.title.toLowerCase(), otherExclusiveTitles));
  // A shared tab title (or multiple matching windows) cannot identify a task.
  for (const tokens of [[targetName], myTabTitles]) {
    const unique = tokens.filter(token => myTitleSet.has(token) && !ambiguous.has(token));
    const matches = eligible.filter(w => windowMatchesAnyToken(w.title.toLowerCase(), unique));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return undefined;
  }

  // Priority 3: untitled/generic "ego lite" window or single non-conflicting Ego Lite window.
  // Never hijack an existing user/other-space browser window when multiple spaces exist or a named
  // TaskSpace / specific tab title was requested but has not appeared in any OS window title yet.
  const hasOtherSpaces = allSpaces.some((s) =>
    target.spaceId !== undefined
      ? s.id !== target.spaceId
      : s.createdBy === "user" || (Boolean(targetName) && normalizeTitleToken(s.name) !== targetName),
  );
  const genericSingle = eligible.filter((w) => {
    const wt = normalizeTitleToken(w.title);
    return wt === "ego lite" || wt === "";
  });
  if (genericSingle.length === 1 && !hasOtherSpaces) {
    return genericSingle[0];
  }
  if (egoWins.length === 1 && eligible.length === 1 && !hasOtherSpaces && !targetName && myTabTitles.length === 0) {
    return eligible[0];
  }
  return undefined;
}
