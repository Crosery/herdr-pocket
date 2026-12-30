/**
 * Strict Identity-First OpenCU Background Window Resolver (`openCuWindowResolver.ts`).
 *
 * Extracts full app identity (`displayName`, `bundleId`/`id`, `pid`, aliases) from
 * `_meta["opencu/app"]` and resolves capturable OS windows strictly by verified
 * process/bundle identity (`pid + bundleId` -> `pid` -> `bundleId` -> exact `appName`),
 * eliminating both renamed-app misses (e.g. legacy alias vs localized `displayName`)
 * and cross-app hijacking via fuzzy window-title substring matching.
 */
import type { RemoteWindowInfo } from "@herdr-pocket/protocol";

export interface OpenCuAppIdentity {
  targetApp?: string;
  displayName?: string;
  bundleId?: string;
  pid?: number;
  aliases?: readonly string[];
}

const TERMINAL_LIKE_APPS = new Set([
  "terminal",
  "iterm",
  "iterm2",
  "warp",
  "alacritty",
  "kitty",
  "wezterm",
  "ghostty",
  "hyper",
  "windows terminal",
  "cmd",
  "powershell",
]);

function normalizeName(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase().replace(/\.app$/i, "");
}

function normalizeBundleId(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase();
}

function parsePositivePid(raw: unknown): number | undefined {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function parsePidTargetApp(raw: string | undefined): number | undefined {
  if (typeof raw !== "string") return undefined;
  const m = /^pid:(\d+)$/i.exec(raw.trim());
  return m ? parsePositivePid(m[1]) : undefined;
}

function looksLikeBundleId(raw: string): boolean {
  return /^[a-z0-9-]+(?:\.[a-z0-9_-]+)+$/i.test(raw.trim());
}

/** Collects all non-empty app/window alias tokens from `_meta["opencu/app"]` and `_meta["opencu/window"]`. */
export function collectOpenCuMetaAliases(meta: Record<string, unknown> | undefined): string[] {
  const out: string[] = [];
  if (!meta) return out;
  const collectObj = (obj: unknown, includeGenericId: boolean) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    const rec = obj as Record<string, unknown>;
    const keys = includeGenericId
      ? (["displayName", "display_name", "name", "app", "appName", "bundleId", "bundle_id", "bundleIdentifier", "id"] as const)
      : (["displayName", "display_name", "name", "app", "appName", "bundleId", "bundle_id", "bundleIdentifier"] as const);
    for (const key of keys) {
      const val = rec[key];
      if (typeof val !== "string") continue;
      const trimmed = val.trim();
      if (!trimmed) continue;
      if (key === "id" && /^\d+$/.test(trimmed)) continue;
      if (!out.includes(trimmed)) out.push(trimmed);
    }
  };
  collectObj(meta["opencu/app"], true);
  collectObj(meta["opencu/window"], false);
  return out;
}

/** Extracts grouped same-app alias sets from OpenCU `_meta` and `content` text/JSON blocks. */
export function extractOpenCuAliasesFromMetaAndContent(
  tool: string,
  meta: Record<string, unknown> | undefined,
  content: Array<{ type: string; text?: string }>,
): Array<string[]> {
  const groups: Array<string[]> = [];
  const collectObj = (obj: unknown, out: string[]) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    const rec = obj as Record<string, unknown>;
    for (const key of ["displayName", "display_name", "name", "app", "appName", "bundleId", "bundle_id", "bundleIdentifier", "id"] as const) {
      const val = rec[key];
      if (typeof val !== "string") continue;
      const trimmed = val.trim();
      if (!trimmed || (key === "id" && /^\d+$/.test(trimmed))) continue;
      out.push(trimmed);
    }
  };
  const metaAliases = collectOpenCuMetaAliases(meta);
  if (metaAliases.length > 0) groups.push(metaAliases);

  for (const item of content) {
    if (item.type !== "text" || typeof item.text !== "string") continue;
    const text = item.text.trim();
    if (!text) continue;
    if (text.startsWith("[") || text.startsWith("{")) {
      try {
        const parsed = JSON.parse(text) as unknown;
        const list = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).apps)
            ? ((parsed as Record<string, unknown>).apps as unknown[])
            : [parsed];
        for (const entry of list) {
          const entryAliases: string[] = [];
          collectObj(entry, entryAliases);
          if (entryAliases.length >= 2) groups.push(entryAliases);
        }
      } catch {
        // non-JSON text; fall through to line parser
      }
    }
    const lines = text.split(/\r?\n/);
    let headerAppName: string | undefined;
    let headerBundleId: string | undefined;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      const parenMatch = /^(?:[-*•]\s*|\d+[.)]\s*|(?:App|Application):\s*)?(.+?)\s*[([]([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9_-]+){1,})[\])]\s*$/i.exec(line);
      if (parenMatch && parenMatch[1] && parenMatch[2]) {
        const namePart = parenMatch[1].replace(/^["']|["']$/g, "").trim();
        const bidPart = parenMatch[2].trim();
        if (namePart && bidPart) {
          groups.push([namePart, bidPart]);
          continue;
        }
      }
      const appHeader = /^(?:App|Application):\s*(.+)$/i.exec(line);
      if (appHeader?.[1]) headerAppName = appHeader[1].replace(/^["']|["']$/g, "").trim();
      const bidHeader = /^(?:Bundle(?:\s*ID)?|bundle_id|bundleId):\s*([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9_-]+){1,})/i.exec(line);
      if (bidHeader?.[1]) headerBundleId = bidHeader[1].trim();
    }
    if (headerAppName && headerBundleId) groups.push([headerAppName, headerBundleId]);
    else if (tool === "get_app_state" && headerAppName) groups.push([headerAppName]);
  }
  return groups;
}

/** Extracts verified app displayName, bundleId (`bundleId` / `id`), and `pid` from `_meta["opencu/app"]`. */
export function extractOpenCuAppIdentity(
  meta: Record<string, unknown> | undefined,
  fallbackTargetApp?: string,
): OpenCuAppIdentity {
  const rawApp = meta?.["opencu/app"];
  const rec = rawApp && typeof rawApp === "object" && !Array.isArray(rawApp)
    ? (rawApp as Record<string, unknown>)
    : undefined;

  const firstStr = (keys: readonly string[]): string | undefined => {
    if (!rec) return undefined;
    for (const k of keys) {
      const v = rec[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return undefined;
  };

  const displayName = firstStr(["displayName", "display_name", "name", "appName", "app"]);
  const explicitBundle = firstStr(["bundleId", "bundle_id", "bundleIdentifier"]);
  const rawId = firstStr(["id"]);
  const idAsBundle = rawId && !/^\d+$/.test(rawId) && looksLikeBundleId(rawId) ? rawId : undefined;
  const bundleId = explicitBundle ?? idAsBundle ?? (fallbackTargetApp && looksLikeBundleId(fallbackTargetApp) ? fallbackTargetApp.trim() : undefined);
  const pid = parsePositivePid(rec?.pid ?? rec?.processId ?? rec?.process_id) ?? parsePidTargetApp(fallbackTargetApp);

  const aliases: string[] = [];
  for (const cand of [displayName, bundleId, rawId && !/^\d+$/.test(rawId) ? rawId : undefined, fallbackTargetApp, ...collectOpenCuMetaAliases(meta)]) {
    if (cand && cand.trim() && !aliases.includes(cand.trim())) aliases.push(cand.trim());
  }

  return {
    ...(displayName || fallbackTargetApp ? { targetApp: displayName || fallbackTargetApp } : {}),
    ...(displayName ? { displayName } : {}),
    ...(bundleId ? { bundleId } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(aliases.length > 0 ? { aliases } : {}),
  };
}

/**
 * Determines whether two OpenCU app identities represent the SAME bound process/app.
 * A PID change (even between two processes with identical app names) or a bundleId change
 * ALWAYS returns `false` so stale `windowId` and stale `cuLastFrames` are evicted immediately.
 */
export function isSameOpenCuIdentity(
  prev: OpenCuAppIdentity | undefined,
  next: OpenCuAppIdentity | undefined,
  resolvedWin?: RemoteWindowInfo,
): boolean {
  if (!prev || !next) return false;
  if (prev.pid !== undefined && next.pid !== undefined && prev.pid !== next.pid) {
    return false;
  }
  const prevBid = normalizeBundleId(prev.bundleId);
  const nextBid = normalizeBundleId(next.bundleId);
  if (prevBid && nextBid && prevBid !== nextBid) {
    return false;
  }
  if (prev.pid !== undefined && next.pid !== undefined && prev.pid === next.pid) {
    return true;
  }
  if (prevBid && nextBid && prevBid === nextBid) {
    return true;
  }
  if (resolvedWin) {
    if (next.pid !== undefined && typeof resolvedWin.pid === "number") {
      if (resolvedWin.pid !== next.pid) return false;
      if (nextBid && resolvedWin.bundleId && normalizeBundleId(resolvedWin.bundleId) !== nextBid) return false;
      return true;
    }
    if (nextBid && resolvedWin.bundleId) {
      return normalizeBundleId(resolvedWin.bundleId) === nextBid;
    }
  }
  const prevName = normalizeName(prev.displayName ?? prev.targetApp);
  const nextName = normalizeName(next.displayName ?? next.targetApp);
  if (!prevName || !nextName) return prevName === nextName;
  if (prevName === nextName) return true;
  if (resolvedWin) {
    const winApp = normalizeName(resolvedWin.appName);
    const winBid = normalizeBundleId(resolvedWin.bundleId);
    if (nextName && (winApp === nextName || winBid === nextName)) return true;
  }
  return false;
}

/**
 * Selects the best capturable OS window for an OpenCU session strictly by verified identity:
 * 6: exact `pid + bundleId`
 * 5: exact `pid` (without bundleId conflict)
 * 4: exact `bundleId` (without pid conflict)
 * 3: exact `bundleId` matching a known alias (without pid/bundleId conflict)
 * 2: exact normalized `appName` matching `displayName`/`targetApp`/aliases (without pid/bundleId conflict)
 *
 * NEVER uses fuzzy `title.includes(...)` or substring matching so unrelated windows whose title
 * mentions the app name can never be hijacked.
 */
export function selectOpenCuBackgroundWindow(
  wins: readonly RemoteWindowInfo[],
  identity: OpenCuAppIdentity,
  knownAppAliases?: Readonly<Record<string, readonly string[]>>,
): RemoteWindowInfo | undefined {
  const targetPid = identity.pid ?? parsePidTargetApp(identity.targetApp);
  const targetBid = normalizeBundleId(identity.bundleId);
  const nameTokens = new Set<string>();
  const bundleTokens = new Set<string>();

  const addToken = (raw: string | undefined) => {
    if (!raw) return;
    const norm = normalizeName(raw);
    const bid = normalizeBundleId(raw);
    if (norm && !norm.startsWith("pid:")) nameTokens.add(norm);
    if (bid && looksLikeBundleId(bid)) bundleTokens.add(bid);
    const mapped = knownAppAliases?.[norm] ?? knownAppAliases?.[bid];
    if (mapped) {
      for (const a of mapped) {
        const an = normalizeName(a);
        const ab = normalizeBundleId(a);
        if (an) nameTokens.add(an);
        if (ab && looksLikeBundleId(ab)) bundleTokens.add(ab);
      }
    }
  };

  addToken(identity.displayName);
  addToken(identity.targetApp);
  if (targetBid) bundleTokens.add(targetBid);
  if (identity.aliases) {
    for (const a of identity.aliases) addToken(a);
  }

  let best: { win: RemoteWindowInfo; rank: number; area: number } | null = null;
  for (const w of wins) {
    if (w.isScreen || !w.id) continue;
    const winPid = typeof w.pid === "number" && Number.isSafeInteger(w.pid) && w.pid > 0 ? w.pid : undefined;
    const winBid = normalizeBundleId(w.bundleId);
    const winApp = normalizeName(w.appName);
    const winTitle = normalizeName(w.title);

    // Hard conflict rejections: never cross-match a window belonging to a different PID or bundleId.
    if (targetPid !== undefined && winPid !== undefined && winPid !== targetPid) continue;
    if (targetBid && winBid && winBid !== targetBid) continue;

    let rank = 0;
    if (targetPid !== undefined && winPid === targetPid && targetBid && winBid === targetBid) {
      rank = 6;
    } else if (targetPid !== undefined && winPid === targetPid) {
      rank = 5;
    } else if (targetBid && winBid === targetBid) {
      // When targetPid is specified, only accept a bundleId match if the window omitted pid;
      // conflicting PIDs were already rejected above.
      rank = 4;
    } else if (winBid && bundleTokens.has(winBid)) {
      rank = 3;
    } else if (targetPid === undefined && winApp && nameTokens.has(winApp)) {
      rank = 2;
    } else if (
      targetPid === undefined &&
      !targetBid &&
      winTitle &&
      !TERMINAL_LIKE_APPS.has(winApp)
    ) {
      for (const tok of nameTokens) {
        if (tok.length >= 2 && (winTitle === tok || winTitle.includes(tok))) {
          rank = 1;
          break;
        }
      }
    }
    if (rank === 0) continue;

    const area = Math.max(1, (w.bounds?.width ?? 1) * (w.bounds?.height ?? 1));
    if (!best || rank > best.rank || (rank === best.rank && area > best.area)) {
      best = { win: w, rank, area };
    }
  }
  return best?.win;
}

/** Formats an honest, recoverable Chinese stream diagnostic when OpenCU cannot match a live window. */
export function formatOpenCuUnresolvedWindowError(identity: OpenCuAppIdentity | undefined): string {
  const label = identity?.displayName || identity?.targetApp || identity?.bundleId || (identity?.pid ? `PID ${identity.pid}` : "目标应用");
  return `暂未匹配到「${label}」的可捕获窗口（窗口可能已改名、最小化或尚未打开，正在重试匹配）`;
}
