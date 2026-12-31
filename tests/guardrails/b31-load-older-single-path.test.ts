/**
 * Static guardrail enforcing a single production/test path for `AgentsView.tsx` `loadOlderEvents`:
 * - Zero `typeof` dead-code guards inside `loadOlderEvents`
 * - Zero direct fast-path / prefetch / retry calls inside `loadOlderEvents` (reads ONLY via `rpcCall`)
 * - `relay.ts` routes `session.events` underneath `rpcCall` via `routeSessionEventsRpc`
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("loadOlderEvents has ZERO typeof guards and delegates session.events solely through rpcCall", () => {
  const agentsView = readFileSync(resolve(REPO_ROOT, "apps/desktop/src/views/AgentsView.tsx"), "utf8");
  const start = agentsView.indexOf("const loadOlderEvents = useCallback(");
  const end = agentsView.indexOf("const loadOlderEventsRef =", start);
  assert.ok(start > 0 && end > start, "loadOlderEvents callback must exist in AgentsView.tsx");
  const body = agentsView.slice(start, end);

  assert.doesNotMatch(
    body,
    /\btypeof\b/,
    "loadOlderEvents must not contain any `typeof` sandbox-only dead-code guards",
  );
  assert.match(
    body,
    /rpcCall\(\s*agent\.deviceId,\s*"session\.events",/,
    "loadOlderEvents must read older history pages exclusively through injectable rpcCall()",
  );
  assert.doesNotMatch(
    body,
    /\b(?:fetchSessionEventsFastPath|fetchOlderSessionPageWithPrefetchAndRetry|prefetchAdjacentOlderPage|consumeOrAwaitPrefetchedOlderPage|fetchOlderHistoryPageWithRetry)\b/,
    "fast-path, prefetch, and retry belong below rpcCall(), not inside loadOlderEvents()",
  );

  const relaySrc = readFileSync(resolve(REPO_ROOT, "apps/desktop/src/lib/relay.ts"), "utf8");
  const rpcStart = relaySrc.indexOf("export async function rpcCall");
  const rpcEnd = relaySrc.indexOf("export const readCoalescer", rpcStart);
  assert.ok(rpcStart > 0 && rpcEnd > rpcStart);
  assert.match(
    relaySrc.slice(rpcStart, rpcEnd),
    /routeSessionEventsRpc\(/,
    "relay.ts rpcCall() must route session.events through routeSessionEventsRpc()",
  );
});
