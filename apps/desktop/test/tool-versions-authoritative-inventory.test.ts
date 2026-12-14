import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, test } from "node:test";
import type { HostTools, ToolUpdateJobSnapshot } from "@herdr-pocket/protocol";
import {
  dispatchFleetUpdates,
  dismissHostUpgrade,
  fleetUpdateStore,
  hostUpgradeStore,
  nextHostInventorySeq,
  resetLocalHostCoUpgradeDedup,
  type FleetUpdateEntry,
  type HostUpgradeEntry,
} from "../src/lib/hostUpgrade.ts";
import {
  applyHostInventoryReply,
  computeOutdatedToolIds,
  fleetPlanStore,
  isFleetResultSupersededByInventory,
  isHostUpgradeTerminalSupersededByInventory,
  recordFleetPlan,
  resolveDisplayedHostVersion,
  summarizeFleetBanner,
  type HostInventoryState,
} from "../src/views/settings/toolVersionsModel.ts";

const GUARD_EMPTY = { autoInstall: true, staged: {}, deferred: [] as never[] };

function makeTools(
  latestHostd: string,
  hostdReceipt?: NonNullable<HostTools["guard"]>["hostd"],
  extra: Partial<HostTools> = {},
): HostTools {
  return {
    ...extra,
    latest: { hostd: latestHostd, ...(extra.latest ?? {}) },
    guard: {
      ...GUARD_EMPTY,
      ...(extra.guard ?? {}),
      ...(hostdReceipt ? { hostd: hostdReceipt } : {}),
    },
  };
}

async function runSingleHostFleetUpgrade(
  hostId: string,
  fromVersion = "1.0.0",
  toVersion = "2.0.0",
  ticket = `key-${hostId}`,
) {
  let upgraded = false;
  const beforeTools = makeTools(toVersion);
  const afterTools = makeTools(toVersion, {
    id: ticket,
    fromVersion,
    toVersion,
    status: "healthy",
  });
  const entry: FleetUpdateEntry = {
    hostId,
    hostName: hostId,
    tools: beforeTools,
    targets: ["hostd"],
    fromVersion,
    targetVersion: toVersion,
  };
  recordFleetPlan([entry]);
  const results = await dispatchFleetUpdates([entry], {
    rpc: (async (_id: string, method: string) => {
      if (method === "host.info") {
        return upgraded
          ? { version: toVersion, tools: afterTools }
          : { version: fromVersion, tools: beforeTools };
      }
      upgraded = true;
      const snap: ToolUpdateJobSnapshot = {
        jobId: `job-${hostId}`,
        handoffId: ticket,
        running: false,
        targets: ["hostd"],
        hostVersion: fromVersion,
        tools: beforeTools,
        startedAt: 1,
        finishedAt: 2,
        completed: [
          {
            id: "hostd",
            ok: true,
            status: "restarting",
            fromVersion,
            toVersion,
            handoffId: ticket,
            message: "restarting",
          },
        ],
      };
      return snap;
    }) as any,
  });
  return {
    result: results[0]!,
    beforeTools,
    afterTools,
  };
}

afterEach(() => {
  resetLocalHostCoUpgradeDedup();
  fleetPlanStore.set(null);
  for (const id of Object.keys(hostUpgradeStore.get().byHost)) dismissHostUpgrade(id);
});

describe("Authoritative inventory superseding & causal sequence ordering", () => {
  test("control: post-completion host.info matching 2.0.0 and healthy receipt preserves row badge and batch exclusion", async () => {
    const { result, afterTools } = await runSingleHostFleetUpgrade("h00");
    assert.equal(result.status, "completed");
    assert.equal(typeof result.settledSeq, "number");

    const upgrade = hostUpgradeStore.get().byHost.h00;
    assert.equal(upgrade?.phase, "done");
    assert.equal(upgrade?.settledSeq, result.settledSeq);

    const postInfoSeq = nextHostInventorySeq();
    assert.ok(postInfoSeq > result.settledSeq!);
    const postInventory = { hostVersion: "2.0.0", tools: afterTools, seq: postInfoSeq };

    assert.equal(isFleetResultSupersededByInventory(result, postInventory, "2.0.0"), false);
    assert.equal(isHostUpgradeTerminalSupersededByInventory(upgrade, postInventory, "2.0.0"), false);

    const displayed = resolveDisplayedHostVersion({
      entryHostVersion: postInventory.hostVersion,
      deviceVersion: "2.0.0",
      tools: postInventory.tools,
      hostUpgrade: upgrade,
      fleetResult: result,
      inventorySeq: postInventory.seq,
      deviceVersionSeq: result.settledSeq!,
    });
    assert.equal(displayed, "2.0.0");
    assert.deepEqual(computeOutdatedToolIds(postInventory.tools, displayed, "2.0.0"), []);
  });

  test("reinstall: newer authoritative tools.check returning 1.0.0 supersedes completed 2.0.0 row, badge and batch eligibility while keeping fleet history", async () => {
    const { result, afterTools } = await runSingleHostFleetUpgrade("h00");
    const postInfoSeq = nextHostInventorySeq();
    let invState = applyHostInventoryReply(
      undefined,
      { seq: postInfoSeq, ok: true, tools: afterTools, hostVersion: "2.0.0" },
      result.settledSeq!,
    );
    assert.ok(invState && invState.entry !== "loading" && invState.entry !== "error");

    // Simulate done entry auto-clearing after linger window while fleetUpdateStore retains completed history.
    dismissHostUpgrade("h00");
    assert.equal(hostUpgradeStore.get().byHost.h00, undefined);
    assert.equal(fleetUpdateStore.get().results.length, 1);

    // Same-id host reinstalled to 1.0.0 with no proof; user clicks 检查更新 (tools.check).
    const deviceDowngradeSeq = nextHostInventorySeq();
    const checkSeq = nextHostInventorySeq();
    const reinstalledTools = makeTools("2.0.0");
    invState = applyHostInventoryReply(
      invState,
      { seq: checkSeq, ok: true, tools: reinstalledTools, hostVersion: "1.0.0" },
      result.settledSeq!,
    );
    assert.ok(invState && invState.entry !== "loading" && invState.entry !== "error");
    const liveInventory = invState.entry;

    const retainedFleetResult = fleetUpdateStore.get().results.find((r) => r.hostId === "h00");
    assert.ok(retainedFleetResult, "fleetUpdateStore must retain historical fleet result");
    assert.equal(
      isFleetResultSupersededByInventory(retainedFleetResult, liveInventory, "2.0.0"),
      true,
      "newer authoritative 1.0.0 inventory must supersede stale completed fleetResult for the current row",
    );

    const displayed = resolveDisplayedHostVersion({
      entryHostVersion: liveInventory.hostVersion,
      deviceVersion: "1.0.0",
      tools: liveInventory.tools,
      hostUpgrade: undefined,
      fleetResult: retainedFleetResult,
      inventorySeq: liveInventory.seq,
      deviceVersionSeq: deviceDowngradeSeq,
    });
    assert.equal(displayed, "1.0.0");
    assert.deepEqual(
      computeOutdatedToolIds(liveInventory.tools, displayed, "2.0.0"),
      ["hostd"],
      "reinstalled 1.0.0 host must immediately regain follow-up update and batch eligibility",
    );

    // Even if relay liveStore deviceVersion still lags at 2.0.0 from before the check,
    // the newer direct tools.check (checkSeq > lagDeviceSeq) must still display 1.0.0.
    const displayedWithLaggingRelay = resolveDisplayedHostVersion({
      entryHostVersion: liveInventory.hostVersion,
      deviceVersion: "2.0.0",
      tools: liveInventory.tools,
      hostUpgrade: undefined,
      fleetResult: retainedFleetResult,
      inventorySeq: liveInventory.seq,
      deviceVersionSeq: result.settledSeq!,
    });
    assert.equal(displayedWithLaggingRelay, "1.0.0");

    // Fleet history and top-level banner stay intact across remounts.
    const banner = summarizeFleetBanner(
      fleetUpdateStore.get().running,
      fleetUpdateStore.get().results,
      fleetPlanStore.get(),
    );
    assert.equal(banner?.kind, "completed");
    assert.equal(banner?.counts.completed, 1);

    // A follow-up batch update on the same host produces a strictly newer settledSeq and converges back to 2.0.0.
    const followUp = await runSingleHostFleetUpgrade("h00", "1.0.0", "2.0.0", "key-h00-2");
    assert.ok(followUp.result.settledSeq! > checkSeq);
    assert.equal(
      resolveDisplayedHostVersion({
        entryHostVersion: liveInventory.hostVersion,
        deviceVersion: "2.0.0",
        tools: liveInventory.tools,
        hostUpgrade: hostUpgradeStore.get().byHost.h00,
        fleetResult: followUp.result,
        inventorySeq: liveInventory.seq,
        deviceVersionSeq: followUp.result.settledSeq!,
      }),
      "2.0.0",
    );
  });

  test("later-rollback: newer tools.check returning 1.0.0 rolled_back supersedes lingering done hostUpgrade and fleetResult", async () => {
    const { result } = await runSingleHostFleetUpgrade("h00");
    // Do NOT clear hostUpgrade: it is still in phase === "done"!
    const lingeringDone = hostUpgradeStore.get().byHost.h00;
    assert.equal(lingeringDone?.phase, "done");

    const checkSeq = nextHostInventorySeq();
    const rollbackTools = makeTools("2.1.0", {
      id: "later-job",
      fromVersion: "1.0.0",
      toVersion: "2.1.0",
      status: "rolled_back",
    });
    const inventory = { hostVersion: "1.0.0", tools: rollbackTools, seq: checkSeq };

    assert.equal(
      isHostUpgradeTerminalSupersededByInventory(lingeringDone, inventory, "2.1.0"),
      true,
      "newer authoritative rollback inventory must clear lingering done badge immediately",
    );
    assert.equal(isFleetResultSupersededByInventory(result, inventory, "2.1.0"), true);

    const displayed = resolveDisplayedHostVersion({
      entryHostVersion: inventory.hostVersion,
      deviceVersion: "1.0.0",
      tools: inventory.tools,
      hostUpgrade: lingeringDone,
      fleetResult: result,
      inventorySeq: inventory.seq,
      deviceVersionSeq: checkSeq - 1,
    });
    assert.equal(displayed, "1.0.0");
    assert.deepEqual(computeOutdatedToolIds(inventory.tools, displayed, "2.1.0"), ["hostd"]);
  });

  test("delayed-check: a late pre-update read initiated before completion never overwrites or supersedes verified 2.0.0", async () => {
    const initialSeq = nextHostInventorySeq();
    const initialTools = makeTools("2.0.0");
    let invState: HostInventoryState | undefined = applyHostInventoryReply(undefined, {
      seq: initialSeq,
      ok: true,
      tools: initialTools,
      hostVersion: "1.0.0",
    });

    // User clicks 检查更新 BEFORE the update runs; this RPC hangs carrying stale 1.0.0.
    const lateOldCheckSeq = nextHostInventorySeq();

    // Update completes 1.0.0 -> 2.0.0 at settledSeq > lateOldCheckSeq.
    const { result, afterTools } = await runSingleHostFleetUpgrade("h00");
    assert.ok(result.settledSeq! > lateOldCheckSeq);
    const doneEntry = hostUpgradeStore.get().byHost.h00;

    // Case A: Late old read arrives BEFORE any post-completion host.info landed.
    const afterLateBeforePost = applyHostInventoryReply(
      invState,
      { seq: lateOldCheckSeq, ok: true, tools: initialTools, hostVersion: "1.0.0" },
      result.settledSeq!,
    );
    assert.equal(afterLateBeforePost, invState, "pre-settlement late reply must not overwrite populated inventory");

    // Even if evaluated directly against the model (e.g. if initial inventory was still loading),
    // lateOldCheckSeq <= settledSeq must NEVER supersede doneEntry or fleetResult.
    const lateInventory = { hostVersion: "1.0.0", tools: initialTools, seq: lateOldCheckSeq };
    assert.equal(isFleetResultSupersededByInventory(result, lateInventory, "2.0.0"), false);
    assert.equal(isHostUpgradeTerminalSupersededByInventory(doneEntry, lateInventory, "2.0.0"), false);
    assert.equal(
      resolveDisplayedHostVersion({
        entryHostVersion: lateInventory.hostVersion,
        deviceVersion: "1.0.0",
        tools: lateInventory.tools,
        hostUpgrade: doneEntry,
        fleetResult: result,
        inventorySeq: lateInventory.seq,
        deviceVersionSeq: initialSeq,
      }),
      "2.0.0",
    );

    // Even after done banner clears, retained fleetResult still fences the late pre-update read.
    dismissHostUpgrade("h00");
    assert.equal(
      resolveDisplayedHostVersion({
        entryHostVersion: lateInventory.hostVersion,
        deviceVersion: "1.0.0",
        tools: lateInventory.tools,
        hostUpgrade: undefined,
        fleetResult: result,
        inventorySeq: lateInventory.seq,
        deviceVersionSeq: initialSeq,
      }),
      "2.0.0",
    );

    // Case B: After post-completion host.info (postSeq > settledSeq) lands, late pre-update read is also dropped.
    const postSeq = nextHostInventorySeq();
    invState = applyHostInventoryReply(
      invState,
      { seq: postSeq, ok: true, tools: afterTools, hostVersion: "2.0.0" },
      result.settledSeq!,
    );
    const afterLateAfterPost = applyHostInventoryReply(
      invState,
      { seq: lateOldCheckSeq, ok: true, tools: initialTools, hostVersion: "1.0.0" },
      result.settledSeq!,
    );
    assert.equal(afterLateAfterPost, invState);
    assert.ok(afterLateAfterPost && afterLateAfterPost.entry !== "loading" && afterLateAfterPost.entry !== "error");
    assert.equal(afterLateAfterPost.entry.hostVersion, "2.0.0");
  });

  test("older-postcheck: delayed post-completion host.info (2.0.0) arriving after a newer tools.check (1.0.0) is ignored", async () => {
    const { result, afterTools } = await runSingleHostFleetUpgrade("h00");
    const floor = result.settledSeq!;

    // Post-completion host.info starts first (capturing 2.0.0 + healthy receipt) but hangs on the wire.
    const delayedPostInfoSeq = nextHostInventorySeq();

    // Host is reinstalled to 1.0.0 and user clicks 检查更新; newer tools.check finishes first.
    const newerCheckSeq = nextHostInventorySeq();
    assert.ok(newerCheckSeq > delayedPostInfoSeq && delayedPostInfoSeq > floor);

    const reinstalledTools = makeTools("2.0.0");
    const afterCheck = applyHostInventoryReply(
      undefined,
      { seq: newerCheckSeq, ok: true, tools: reinstalledTools, hostVersion: "1.0.0" },
      floor,
    );
    assert.ok(afterCheck && afterCheck.entry !== "loading" && afterCheck.entry !== "error");
    assert.equal(afterCheck.entry.hostVersion, "1.0.0");

    // Delayed post-completion host.info (2.0.0) now arrives out of order: MUST be dropped!
    const afterDelayed = applyHostInventoryReply(
      afterCheck,
      { seq: delayedPostInfoSeq, ok: true, tools: afterTools, hostVersion: "2.0.0" },
      floor,
    );
    assert.equal(afterDelayed, afterCheck);
    assert.ok(afterDelayed && afterDelayed.entry !== "loading" && afterDelayed.entry !== "error");
    assert.equal(afterDelayed.entry.hostVersion, "1.0.0");
    assert.equal(afterDelayed.entry.seq, newerCheckSeq);
    assert.equal(isFleetResultSupersededByInventory(result, afterDelayed.entry, "2.0.0"), true);
    assert.equal(
      isHostUpgradeTerminalSupersededByInventory(hostUpgradeStore.get().byHost.h00, afterDelayed.entry, "2.0.0"),
      true,
    );
    assert.equal(
      resolveDisplayedHostVersion({
        entryHostVersion: afterDelayed.entry.hostVersion,
        deviceVersion: "1.0.0",
        tools: afterDelayed.entry.tools,
        hostUpgrade: hostUpgradeStore.get().byHost.h00,
        fleetResult: result,
        inventorySeq: afterDelayed.entry.seq,
        deviceVersionSeq: delayedPostInfoSeq,
      }),
      "1.0.0",
    );
    assert.deepEqual(computeOutdatedToolIds(afterDelayed.entry.tools, "1.0.0", "2.0.0"), ["hostd"]);
  });

  test("concurrent out-of-order checks and late errors converge deterministically to the highest sequence", () => {
    const olderSeq = nextHostInventorySeq();
    const newerSeq = nextHostInventorySeq();
    const tools2 = makeTools("2.0.0");
    const tools1 = makeTools("2.0.0");

    // Order 1: newer (1.0.0) resolves before older (2.0.0).
    let stateA = applyHostInventoryReply(undefined, { seq: newerSeq, ok: true, tools: tools1, hostVersion: "1.0.0" });
    stateA = applyHostInventoryReply(stateA, { seq: olderSeq, ok: true, tools: tools2, hostVersion: "2.0.0" });
    assert.ok(stateA && stateA.entry !== "loading" && stateA.entry !== "error");
    assert.equal(stateA.entry.hostVersion, "1.0.0");
    assert.equal(stateA.appliedSeq, newerSeq);

    // Late error from olderSeq must never clobber valid newerSeq inventory.
    const stateAfterLateErr = applyHostInventoryReply(stateA, { seq: olderSeq, ok: false });
    assert.equal(stateAfterLateErr, stateA);

    // Order 2: older (2.0.0) resolves before newer (1.0.0).
    let stateB = applyHostInventoryReply(undefined, { seq: olderSeq, ok: true, tools: tools2, hostVersion: "2.0.0" });
    stateB = applyHostInventoryReply(stateB, { seq: newerSeq, ok: true, tools: tools1, hostVersion: "1.0.0" });
    assert.ok(stateB && stateB.entry !== "loading" && stateB.entry !== "error");
    assert.equal(stateB.entry.hostVersion, "1.0.0");
    assert.equal(stateB.appliedSeq, newerSeq);

    // Active in-flight hostUpgrade is NEVER superseded by any newer inventory read.
    const activeUpgrade: HostUpgradeEntry = {
      hostId: "h00",
      hostName: "h00",
      phase: "restarting",
      fromVersion: "1.0.0",
      targetVersion: "2.0.0",
      message: "restarting",
      startedAt: 1,
      updatedAt: 2,
      sawOffline: false,
      guarded: true,
      settledSeq: olderSeq,
    };
    assert.equal(
      isHostUpgradeTerminalSupersededByInventory(activeUpgrade, stateB.entry, "2.0.0"),
      false,
    );
  });

  test("newer upstream release (3.0.0) after completed 2.0.0 supersedes stale row badge so follow-up update is visible", async () => {
    const { result } = await runSingleHostFleetUpgrade("h00", "1.0.0", "2.0.0");
    const checkSeq = nextHostInventorySeq();
    const newerUpstreamTools = makeTools("3.0.0", {
      id: "key-h00",
      fromVersion: "1.0.0",
      toVersion: "2.0.0",
      status: "healthy",
    });
    const inv = { hostVersion: "2.0.0", tools: newerUpstreamTools, seq: checkSeq };

    assert.equal(isFleetResultSupersededByInventory(result, inv, "3.0.0"), true);
    assert.equal(
      isHostUpgradeTerminalSupersededByInventory(hostUpgradeStore.get().byHost.h00, inv, "3.0.0"),
      true,
    );
    assert.deepEqual(computeOutdatedToolIds(inv.tools, "2.0.0", "3.0.0"), ["hostd"]);
  });

  test("causal ordering uses strictly monotonic sequences with zero hardcoded time windows and complete ToolVersions wiring", () => {
    const modelSrc = readFileSync(new URL("../src/views/settings/toolVersionsModel.ts", import.meta.url), "utf8");
    const tvSrc = readFileSync(new URL("../src/views/settings/ToolVersions.tsx", import.meta.url), "utf8");

    assert.doesNotMatch(
      modelSrc,
      /\b(?:Date\.now|performance\.now|setTimeout|setInterval)\s*\(/,
      "toolVersionsModel.ts must decide causal superseding via monotonic sequences, never wall-clock windows",
    );
    assert.match(tvSrc, /\bnextHostInventorySeq\s*\(/);
    assert.match(tvSrc, /\bapplyHostInventoryReply\s*\(/);
    assert.equal(
      (tvSrc.match(/\bisFleetResultSupersededByInventory\s*\(/g) ?? []).length >= 2,
      true,
      "both HostToolCard and ToolVersionsSection must supersede stale fleetResult per row",
    );
    assert.equal(
      (tvSrc.match(/\bisHostUpgradeTerminalSupersededByInventory\s*\(/g) ?? []).length >= 2,
      true,
      "both HostToolCard and ToolVersionsSection must supersede stale terminal hostUpgrade per row",
    );
    assert.equal(
      (tvSrc.match(/\binventorySeq:/g) ?? []).length >= 2,
      true,
      "both HostToolCard and ToolVersionsSection must pass inventorySeq into resolveDisplayedHostVersion",
    );
  });
});
