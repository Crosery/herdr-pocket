/**
 * Desktop Relay Client for Deterministic Governance Summary (`/v1/assistant/governance/items/:id/summary`).
 *
 * Returns `null` when an item has zero governance records (e.g. personal/manual tasks)
 * or when offline/unconfigured, so TaskDetailDrawer stays clean with zero layout clutter.
 */
import { GOVERNANCE_API_PREFIX, type GovernanceItemSummary } from "@herdr-pocket/protocol";
import { isMockServer } from "./mock";
import { getActiveToken, restRequest } from "./relay";
import { settingsStore } from "./store";

export interface GovernanceSummaryResponse {
  summary: GovernanceItemSummary | null;
  hasGovernance: boolean;
}

const GOVERNANCE_FETCH_TIMEOUT_MS = 8_000;

/** Fetches governance summary for a task item from Relay; returns `null` when ungoverned or unavailable. */
export async function fetchTaskGovernanceSummary(
  itemId: string,
  opts?: { isDemo?: boolean; fetchImpl?: typeof fetch },
): Promise<GovernanceItemSummary | null> {
  if (!itemId.trim() || opts?.isDemo) return null;
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) return null;
  const token = getActiveToken(server);
  if (!token) return null;
  try {
    const path = `${GOVERNANCE_API_PREFIX}/items/${encodeURIComponent(itemId.trim())}/summary`;
    const res = await restRequest<GovernanceSummaryResponse>(server, path, {
      token,
      timeoutMs: GOVERNANCE_FETCH_TIMEOUT_MS,
      ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
    if (!res || !res.hasGovernance || !res.summary) return null;
    return res.summary;
  } catch {
    return null;
  }
}
