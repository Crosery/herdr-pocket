import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  MAX_SYNCED_AGENT_VIEW_MODES,
  MAX_SYNCED_QUOTA_ACKS,
  SYNCED_UI_STATE_VERSION,
  acknowledgeQuotaAlertMap,
  buildQuotaAlertWindowKey,
  createEmptySyncedUiState,
  evaluateQuotaAlerts,
  filterEligibleQuotaAlerts,
  isQuotaAlertEligible,
  mergeSyncedUiState,
  mergeSyncedUiStatePatch,
  paneModeToSurfaceMode,
  sanitizeSyncedUiState,
  shouldApplyRemoteFocus,
  surfaceModeToPaneMode,
  type AgentQuotaBar,
  type SyncedQuotaAlertTier,
} from "../src/index.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const YEAR_MS = 365 * DAY_MS;

function makePrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("SyncedUiStateV1 deterministic merge, LRU caps & focus guard", () => {
  test("merges ChatUI/Terminal view modes, enforces 128-entry LRU cap, and rejects prototype pollution keys", () => {
    let state = createEmptySyncedUiState();
    assert.equal(state.version, SYNCED_UI_STATE_VERSION);
    assert.equal(state.rev, 0);

    state = mergeSyncedUiState(
      state,
      {
        defaultAgentViewMode: "chat",
        agentViewModes: {
          "mac-a/hc:t1": "chat",
          "mac-a/hc:t2": "terminal",
          __proto__: "chat" as unknown as "chat",
          constructor: "terminal" as unknown as "terminal",
        },
      },
      { nowMs: 1_700_000_000_000 },
    );

    assert.equal(state.rev, 1);
    assert.equal(state.defaultAgentViewMode, "chat");
    assert.equal(state.agentViewModes?.["mac-a/hc:t1"], "chat");
    assert.equal(state.agentViewModes?.["mac-a/hc:t2"], "terminal");
    assert.equal(Object.hasOwn(state.agentViewModes ?? {}, "__proto__"), false);
    assert.equal(Object.hasOwn(state.agentViewModes ?? {}, "constructor"), false);

    // Fill beyond MAX_SYNCED_AGENT_VIEW_MODES (128) and verify oldest entries evict deterministically.
    const bulk: Record<string, "chat" | "terminal"> = {};
    for (let i = 0; i < MAX_SYNCED_AGENT_VIEW_MODES + 25; i += 1) {
      bulk[`host/hc:agent-${i}`] = i % 2 === 0 ? "chat" : "terminal";
    }
    const capped = mergeSyncedUiState(state, { agentViewModes: bulk }, { nowMs: 1_700_000_001_000 });
    const keys = Object.keys(capped.agentViewModes ?? {});
    assert.equal(keys.length, MAX_SYNCED_AGENT_VIEW_MODES);
    assert.equal(capped.agentViewModes?.["host/hc:agent-0"], undefined, "oldest entry must be evicted");
    assert.equal(
      capped.agentViewModes?.[`host/hc:agent-${MAX_SYNCED_AGENT_VIEW_MODES + 24}`],
      "chat",
      "newest entry must be retained",
    );

    // Null deletes a specific entry cleanly.
    const removedKey = keys[keys.length - 1]!;
    const afterDelete = mergeSyncedUiState(
      capped,
      { agentViewModes: { [removedKey]: null } },
      { nowMs: 1_700_000_002_000 },
    );
    assert.equal(afterDelete.agentViewModes?.[removedKey], undefined);
    assert.equal(afterDelete.rev, capped.rev + 1);

    // Pane <-> Surface conversion helpers are exact inverses.
    assert.equal(surfaceModeToPaneMode("chat"), "chat");
    assert.equal(surfaceModeToPaneMode("terminal"), "term");
    assert.equal(paneModeToSurfaceMode("chat"), "chat");
    assert.equal(paneModeToSurfaceMode("term"), "terminal");
  });

  test("lastFocus enforces timestamp-ordered LWW and shouldApplyRemoteFocus never yanks active local focus", () => {
    const base = mergeSyncedUiState(
      createEmptySyncedUiState(),
      {
        lastFocus: {
          workbenchMode: "work",
          selectedAgentKey: "mac-a/hc:t1",
          selectedSpaceKey: "mac-a\u0000repo",
          updatedAt: 5_000,
          sourceDeviceId: "dev-pc-a",
        },
      },
      { nowMs: 5_000 },
    );

    // Stale focus from an older device timestamp MUST NOT overwrite newer focus.
    const afterStale = mergeSyncedUiState(
      base,
      {
        lastFocus: {
          workbenchMode: "assistant",
          selectedAgentKey: "mac-b/hc:t9",
          updatedAt: 4_500,
          sourceDeviceId: "dev-pc-b",
        },
      },
      { nowMs: 5_100 },
    );
    assert.equal(afterStale.lastFocus?.selectedAgentKey, "mac-a/hc:t1");
    assert.equal(afterStale.lastFocus?.workbenchMode, "work");
    assert.equal(afterStale.rev, base.rev, "no-op stale focus must not bump rev");

    // Newer focus overwrites cleanly.
    const afterNewer = mergeSyncedUiState(
      base,
      {
        lastFocus: {
          workbenchMode: "assistant",
          assistantSection: "memory",
          updatedAt: 6_000,
          sourceDeviceId: "dev-phone",
        },
      },
      { nowMs: 6_000 },
    );
    assert.equal(afterNewer.lastFocus?.workbenchMode, "assistant");
    assert.equal(afterNewer.lastFocus?.assistantSection, "memory");
    assert.equal(afterNewer.lastFocus?.sourceDeviceId, "dev-phone");

    // Focus hydration gate:
    // 1. Fresh startup (localLastInteractionAt === 0): hydrate remote focus.
    assert.equal(shouldApplyRemoteFocus(0, afterNewer.lastFocus, "dev-pc-b"), true);
    // 2. Local device already interacted at or after remote timestamp: NEVER yank focus.
    assert.equal(shouldApplyRemoteFocus(6_000, afterNewer.lastFocus, "dev-pc-b"), false);
    assert.equal(shouldApplyRemoteFocus(7_500, afterNewer.lastFocus, "dev-pc-b"), false);
    // 3. Same device echo after local interaction: NEVER yank focus.
    assert.equal(shouldApplyRemoteFocus(1_000, afterNewer.lastFocus, "dev-phone"), false);
    // 4. Another device interacted strictly more recently: hydrate seamlessly.
    assert.equal(shouldApplyRemoteFocus(5_500, afterNewer.lastFocus, "dev-pc-b"), true);
  });

  test("deterministic seen-once quota alert suppression: monotonic tier escalation, reset unlock, 128 cap, and ±24h/±1y clock-skew invariance", () => {
    const baseNow = Date.UTC(2026, 11, 19, 8, 0, 0);
    const resetAt1 = baseNow + 3 * HOUR_MS;
    const resetAt2 = baseNow + 8 * HOUR_MS;

    const warnBar: AgentQuotaBar = {
      provider: "openai",
      source: "codex",
      label: "5h窗口",
      usedPct: 84, // 16% remaining -> warn
      windowMinutes: 300,
      resetAt: resetAt1,
    };

    const warnAlerts = evaluateQuotaAlerts([warnBar], { warnRemainingPct: 20, nowMs: baseNow });
    assert.equal(warnAlerts.length, 1);
    const warnAlert = warnAlerts[0]!;
    const expectedWindowKey = `openai:${warnAlert.windowLabel}:${new Date(resetAt1).toISOString()}`;
    assert.equal(buildQuotaAlertWindowKey(warnAlert), expectedWindowKey);
    assert.equal(isQuotaAlertEligible(warnAlert, {}), true);

    // Acknowledge at "warn" tier
    const { next: ackAfterWarn, changed } = acknowledgeQuotaAlertMap({}, warnAlerts);
    assert.equal(changed, true);
    assert.equal(ackAfterWarn[expectedWindowKey], "warn");
    assert.equal(isQuotaAlertEligible(warnAlert, ackAfterWarn), false, "already-seen warn alert must be suppressed");

    // Zero magic time windows: shifting wall-clock `nowMs` by ±24h and ±1y MUST keep suppression identical!
    for (const skew of [-YEAR_MS, -DAY_MS, -HOUR_MS, 0, HOUR_MS, DAY_MS, YEAR_MS]) {
      const skewedAlerts = evaluateQuotaAlerts([warnBar], {
        warnRemainingPct: 20,
        nowMs: baseNow + skew,
      });
      assert.equal(skewedAlerts.length, 1);
      assert.equal(
        buildQuotaAlertWindowKey(skewedAlerts[0]!),
        expectedWindowKey,
        `window key must stay invariant under clock skew ${skew}ms`,
      );
      assert.deepEqual(
        filterEligibleQuotaAlerts(skewedAlerts, ackAfterWarn),
        [],
        `suppression must stay invariant under clock skew ${skew}ms`,
      );
    }

    // Escalation warn -> critical MUST cleanly re-trigger.
    const criticalAlerts = evaluateQuotaAlerts([{ ...warnBar, usedPct: 95 }], {
      warnRemainingPct: 20,
      nowMs: baseNow,
    });
    assert.equal(criticalAlerts[0]!.severity, "critical");
    assert.equal(isQuotaAlertEligible(criticalAlerts[0]!, ackAfterWarn), true);

    const { next: ackAfterCritical } = acknowledgeQuotaAlertMap(ackAfterWarn, criticalAlerts);
    assert.equal(ackAfterCritical[expectedWindowKey], "critical");
    assert.equal(isQuotaAlertEligible(criticalAlerts[0]!, ackAfterCritical), false);

    // Older device trying to merge "warn" over "critical" MUST NOT downgrade acknowledgment.
    const mergedState = mergeSyncedUiState(
      { version: 1, rev: 2, acknowledgedQuotaAlerts: ackAfterCritical, updatedAt: baseNow },
      { acknowledgedQuotaAlerts: { [expectedWindowKey]: "warn" } },
      { nowMs: baseNow + 1_000 },
    );
    assert.equal(mergedState.acknowledgedQuotaAlerts?.[expectedWindowKey], "critical");
    assert.equal(mergedState.rev, 2, "downgrade attempt must be a monotonic no-op");

    // Escalation critical -> exhausted MUST cleanly re-trigger.
    const exhaustedAlerts = evaluateQuotaAlerts([{ ...warnBar, usedPct: 100 }], {
      warnRemainingPct: 20,
      nowMs: baseNow,
    });
    assert.equal(exhaustedAlerts[0]!.severity, "exhausted");
    assert.equal(isQuotaAlertEligible(exhaustedAlerts[0]!, mergedState.acknowledgedQuotaAlerts), true);

    const { next: ackAfterExhausted } = acknowledgeQuotaAlertMap(
      mergedState.acknowledgedQuotaAlerts,
      exhaustedAlerts,
    );
    assert.equal(isQuotaAlertEligible(exhaustedAlerts[0]!, ackAfterExhausted), false);

    // Brand-new resetAt cycle MUST unlock and fire cleanly even at warn tier.
    const nextCycleAlerts = evaluateQuotaAlerts([{ ...warnBar, resetAt: resetAt2 }], {
      warnRemainingPct: 20,
      nowMs: baseNow,
    });
    assert.notEqual(buildQuotaAlertWindowKey(nextCycleAlerts[0]!), expectedWindowKey);
    assert.equal(isQuotaAlertEligible(nextCycleAlerts[0]!, ackAfterExhausted), true);

    // Bounded LRU cap on acknowledgedQuotaAlerts (128).
    const manyAcks: Record<string, SyncedQuotaAlertTier> = {};
    for (let i = 0; i < MAX_SYNCED_QUOTA_ACKS + 30; i += 1) {
      manyAcks[`openai:5h:${new Date(baseNow + i * HOUR_MS).toISOString()}`] = "warn";
    }
    const capped = sanitizeSyncedUiState({ version: 1, rev: 5, acknowledgedQuotaAlerts: manyAcks, updatedAt: baseNow });
    assert.equal(Object.keys(capped.acknowledgedQuotaAlerts ?? {}).length, MAX_SYNCED_QUOTA_ACKS);
  });

  test("PBT (300 seeded runs): mergeSyncedUiState & patch coalescing uphold caps, monotonicity, and sanitization", () => {
    const rand = makePrng(20261219);
    const tiers: SyncedQuotaAlertTier[] = ["warn", "critical", "exhausted"];
    const tierRank = { warn: 1, critical: 2, exhausted: 3 };
    let state = createEmptySyncedUiState();

    for (let i = 0; i < 300; i += 1) {
      const prevAcks = { ...(state.acknowledgedQuotaAlerts ?? {}) };
      const k = `provider-${Math.floor(rand() * 160)}:5h:2026-12-19T00:00:00.000Z`;
      const tier = tiers[Math.floor(rand() * tiers.length)]!;
      const agentKey = `host-${Math.floor(rand() * 3)}/hc:t${Math.floor(rand() * 170)}`;
      const mode = rand() > 0.5 ? "chat" : "terminal";

      const p1 = { agentViewModes: { [agentKey]: mode }, acknowledgedQuotaAlerts: { [k]: tier } };
      const p2 = { defaultAgentViewMode: mode };
      const combined = mergeSyncedUiStatePatch(p1, p2);
      state = mergeSyncedUiState(state, combined, { nowMs: 1_700_000_000_000 + i * 10 });

      assert.ok(Object.keys(state.agentViewModes ?? {}).length <= MAX_SYNCED_AGENT_VIEW_MODES);
      assert.ok(Object.keys(state.acknowledgedQuotaAlerts ?? {}).length <= MAX_SYNCED_QUOTA_ACKS);
      if (prevAcks[k] && state.acknowledgedQuotaAlerts?.[k]) {
        assert.ok(
          tierRank[state.acknowledgedQuotaAlerts[k]!] >= tierRank[prevAcks[k]!],
          "ack severity must never regress",
        );
      }
    }
  });
});
