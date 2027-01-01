import type { AppNames, HcTerminal } from "./hcContract.ts";

/**
 * Grace window (ms) matching `HcAdapter.where` so a freshly spawned terminal whose `herdr-app`
 * document has not yet synced is not treated as a stale closed tab.
 */
export const HC_STALE_CLOSED_GRACE_MS = 15_000;

export interface HcSpaceIdentity {
  spaceId?: string;
  spaceName?: string;
  tabId?: string;
}

function normalizeAuthoritativeId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Extracts authoritative stable `spaceId`, `spaceName`, and `tabId` for an `hc` terminal without ever
 * guessing or deriving identifiers from display strings (`where`, `tabName`, `title`, `cwd`).
 *
 * Source precedence:
 * 1. Live desktop metadata (`names.terminals.get(t.address)`) populated from `herdr-app ls` / `docs.json`.
 *    When `meta.spaceId` is present, a label `herdr.tab` is only used as fallback if `herdr.space`
 *    is absent or matches `meta.spaceId` (preventing stale tab IDs after cross-space moves).
 * 2. Authoritative `hc` terminal labels (`herdr.space` / `herdr.tab`), guarded by the same
 *    stale-closed tab filter as `HcAdapter.where` so closed `keep: true` terminals never leak old IDs.
 *
 * Returns `{}` when no authoritative IDs exist (preserving full backward compatibility with older hosts).
 */
export function extractHcSpaceIdentity(
  t: HcTerminal,
  names?: AppNames,
  nowMs: number = Date.now(),
): HcSpaceIdentity {
  const meta = names?.terminals?.get(t.address);
  const labelSpaceId = normalizeAuthoritativeId(t.labels?.["herdr.space"]);
  const labelTabId = normalizeAuthoritativeId(t.labels?.["herdr.tab"]);

  const metaSpaceId = normalizeAuthoritativeId(meta?.spaceId);
  const metaTabId = normalizeAuthoritativeId(meta?.tabId);

  if (metaSpaceId) {
    const consistentLabelTabId = !labelSpaceId || labelSpaceId === metaSpaceId ? labelTabId : undefined;
    const tabId = metaTabId ?? consistentLabelTabId;
    const spaceName = normalizeAuthoritativeId(meta?.spaceName) ?? normalizeAuthoritativeId(names?.spaces?.get(metaSpaceId));
    return {
      spaceId: metaSpaceId,
      ...(spaceName ? { spaceName } : {}),
      ...(tabId ? { tabId } : {}),
    };
  }

  const isRecentCreation = typeof t.created_ms === "number" && nowMs - t.created_ms < HC_STALE_CLOSED_GRACE_MS;
  const isStaleClosed =
    Boolean(names?.terminals) &&
    !labelSpaceId &&
    t.labels?.["herdr.seen"] !== undefined &&
    !isRecentCreation;
  if (isStaleClosed) {
    return {};
  }

  const spaceId = labelSpaceId;
  const spaceName = spaceId ? normalizeAuthoritativeId(names?.spaces?.get(spaceId)) : undefined;
  const tabId = metaTabId ?? labelTabId;
  if (!spaceId && !spaceName && !tabId) return {};
  return {
    ...(spaceId ? { spaceId } : {}),
    ...(spaceName ? { spaceName } : {}),
    ...(tabId ? { tabId } : {}),
  };
}
