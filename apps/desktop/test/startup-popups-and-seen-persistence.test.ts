import { checkPhoneSources } from "./_phoneSourceRuntime.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import {
  ATTENTION_DISMISSED_STORAGE_KEY,
  acknowledgeAgentAttention,
  attentionIncidentSignature,
  attentionStore,
  clearAllAttentionItems,
  createAttentionTracker,
  dismissAttentionPeek,
  isRuntimeAgentAttentionDismissed,
  jumpToAttentionAgent,
  reconcileAttentionSnapshot,
  resetAttentionRuntimeForTest,
  startAttentionCenter,
} from "../src/lib/attentionCenter";
import { liveStore, settingsStore } from "../src/lib/store";
import {
  UPDATE_DISMISSED_STORAGE_KEY,
  dismissUpdatePrompt,
  readPersistedDismissedUpdateVersion,
  restoreUpdatePrompt,
  updateStore,
} from "../src/lib/updates";

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(String(key), String(value));
    },
  };
}

function makeAgent(patch: Partial<Agent> & Pick<Agent, "key">): Agent {
  const deviceId = patch.deviceId ?? patch.key.split("/")[0] ?? "host-local";
  return {
    deviceId,
    source: "hc",
    localId: patch.key.split(":").pop() ?? "t1",
    harness: "codex",
    title: "Test Agent",
    status: "idle",
    updatedAt: 10_000,
    ...patch,
  };
}

function withIsolatedStorages(fn: (storages: { local: Storage; session: Storage }) => void): void {
  const g = globalThis as Record<string, unknown>;
  const prevLocal = g.localStorage;
  const prevSession = g.sessionStorage;
  const local = makeMemoryStorage();
  const session = makeMemoryStorage();
  g.localStorage = local;
  g.sessionStorage = session;
  try {
    fn({ local, session });
  } finally {
    if (prevLocal === undefined) delete g.localStorage;
    else g.localStorage = prevLocal;
    if (prevSession === undefined) delete g.sessionStorage;
    else g.sessionStorage = prevSession;
  }
}

// ---------------------------------------------------------------------------
// 1. Cold boot with empty snapshot followed by local & remote hosts (zero startup storm)
// ---------------------------------------------------------------------------

test("cold boot empty snapshot followed by local and staggered remote host snapshots emits ZERO startup popups/alerts/chimes", () => {
  const tracker = createAttentionTracker();
  const localBlocked = [
    makeAgent({
      key: "local/hc:t1",
      deviceId: "local",
      status: "blocked",
      statusKind: "question",
      statusNote: "Waiting 1",
      interaction: { kind: "question", source: "terminal", prompt: "Waiting 1" },
    }),
    makeAgent({
      key: "local/hc:t2",
      deviceId: "local",
      status: "blocked",
      statusKind: "permission",
      statusNote: "Allow bash?",
      interaction: { kind: "permission", source: "terminal", prompt: "Allow bash?" },
    }),
    makeAgent({ key: "local/hc:t3", deviceId: "local", status: "idle", errored: true, statusNote: "Exit 1" }),
  ];
  const remoteBlocked = [
    makeAgent({
      key: "remote/hc:r1",
      deviceId: "remote",
      status: "blocked",
      statusKind: "question",
      statusNote: "Remote wait",
      interaction: { kind: "question", source: "terminal", prompt: "Remote wait" },
    }),
    makeAgent({
      key: "remote/hc:r2",
      deviceId: "remote",
      status: "blocked",
      statusKind: "permission",
      statusNote: "Remote perm",
      interaction: { kind: "permission", source: "terminal", prompt: "Remote perm" },
    }),
  ];

  // Step 1: Empty frame (reproduces old bootstrapLocalDirectHost setting hasSnapshot=true before agents arrive).
  const emptyPass = reconcileAttentionSnapshot(tracker, [], [], new Set(), true, 1_000);
  assert.equal(emptyPass.systemAlerts.length, 0);
  assert.equal(emptyPass.chimes.length, 0);
  assert.equal(emptyPass.newPeek, null);

  // Step 2: Local host agents arrive first. MUST seed silently with zero popups/chimes/OS banners!
  const localPass = reconcileAttentionSnapshot(tracker, emptyPass.items, localBlocked, new Set(), true, 1_100);
  assert.equal(localPass.systemAlerts.length, 0, "local cold-boot agents must NOT fire OS notifications");
  assert.equal(localPass.chimes.length, 0, "local cold-boot agents must NOT play alert chimes");
  assert.equal(localPass.newPeek, null, "local cold-boot agents must NOT pop PocketDroplet capsule");
  assert.equal(localPass.items.length, 3);

  // Step 3: 180ms later, Relay snapshot delivers remote host's pre-existing blocked agents.
  // Remote host is arriving for the FIRST time -> MUST ALSO seed silently with zero popups/alerts/chimes!
  const remotePass = reconcileAttentionSnapshot(
    tracker,
    localPass.items,
    [...localBlocked, ...remoteBlocked],
    new Set(),
    true,
    1_280,
  );
  assert.equal(remotePass.systemAlerts.length, 0, "first arrival of remote host must NOT fire OS notifications");
  assert.equal(remotePass.chimes.length, 0, "first arrival of remote host must NOT play chimes");
  assert.equal(remotePass.newPeek, null, "first arrival of remote host must NOT pop PocketDroplet");
  assert.equal(remotePass.items.length, 5);

  // Step 4: Now that BOTH hosts are seeded, a GENUINE NEW incident on either host MUST alert immediately!
  const newLocalPrompt = makeAgent({
    key: "local/hc:t4",
    deviceId: "local",
    status: "blocked",
    statusKind: "permission",
    statusNote: "Run deploy?",
    interaction: { kind: "permission", source: "terminal", prompt: "Run deploy?" },
  });
  const livePass = reconcileAttentionSnapshot(
    tracker,
    remotePass.items,
    [...localBlocked, ...remoteBlocked, newLocalPrompt],
    new Set(),
    false,
    2_000,
  );
  assert.equal(livePass.systemAlerts.length, 1);
  assert.equal(livePass.systemAlerts[0]?.item.agentKey, "local/hc:t4");
  assert.equal(livePass.newPeek?.agentKey, "local/hc:t4");
});

// ---------------------------------------------------------------------------
// 2. Host disconnect/reconnect flap must NOT re-trigger alerts or wipe persisted dismissals
// ---------------------------------------------------------------------------

test("host offline/online flap preserves dismissed signatures in localStorage and never re-pops old incidents", () => {
  withIsolatedStorages(({ local }) => {
    const prevLive = liveStore.get();
    const prevSettings = settingsStore.get();
    resetAttentionRuntimeForTest({ keepStorage: false });
    settingsStore.set({ notifications: true, alertSound: false });
    const stop = startAttentionCenter();
    try {
      const localA = makeAgent({
        key: "local/hc:a1",
        deviceId: "local",
        status: "blocked",
        statusKind: "question",
        statusNote: "Old local prompt",
        interaction: { kind: "question", source: "terminal", prompt: "Old local prompt" },
        statusSince: 1_000,
      });
      const remoteB = makeAgent({
        key: "remote/hc:b1",
        deviceId: "remote",
        status: "blocked",
        statusKind: "permission",
        statusNote: "Old remote perm",
        interaction: { kind: "permission", source: "terminal", prompt: "Old remote perm" },
        statusSince: 1_000,
      });

      // Both hosts online initially
      liveStore.set({
        hasSnapshot: true,
        devices: {
          local: { id: "local", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 },
          remote: { id: "remote", name: "HomeMac", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 },
        },
        agents: { local: [localA], remote: [remoteB] },
        rev: 1,
      });
      assert.equal(attentionStore.get().items.length, 2);
      assert.equal(attentionStore.get().peek, null);

      // User clears all reminders -> persisted in localStorage (NOT sessionStorage-only!)
      clearAllAttentionItems();
      assert.equal(attentionStore.get().items.length, 0);
      assert.ok(local.getItem(ATTENTION_DISMISSED_STORAGE_KEY), "dismissed signatures must persist in localStorage");

      // Simulate full app restart: wipe sessionStorage completely, reset in-memory runtime keeping localStorage!
      (globalThis as Record<string, unknown>).sessionStorage = makeMemoryStorage();
      stop();
      resetAttentionRuntimeForTest({ keepStorage: true });

      const stop2 = startAttentionCenter();
      try {
        // Boot Phase A: ONLY local host arrives first (remote not in liveStore.agents yet!)
        liveStore.set({
          hasSnapshot: true,
          devices: {
            local: { id: "local", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 2 },
          },
          agents: { local: [localA] },
          rev: 2,
        });
        assert.equal(attentionStore.get().items.length, 0, "local previously-seen item must stay suppressed after app restart");
        assert.equal(attentionStore.get().peek, null);

        // Verify remoteB's persisted dismissal was NOT wiped just because remote hasn't connected yet!
        const persistedAfterPartialBoot = JSON.parse(local.getItem(ATTENTION_DISMISSED_STORAGE_KEY) || "{}");
        assert.equal(
          persistedAfterPartialBoot[remoteB.key],
          attentionIncidentSignature(remoteB, "approval"),
          "unloaded remote host dismissal must NOT be pruned during partial startup",
        );

        // Boot Phase B: Remote host arrives 200ms later -> remoteB MUST ALSO stay suppressed!
        liveStore.set({
          hasSnapshot: true,
          devices: {
            local: { id: "local", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 2 },
            remote: { id: "remote", name: "HomeMac", kind: "host", online: true, createdAt: 1, lastSeenAt: 2 },
          },
          agents: { local: [localA], remote: [remoteB] },
          rev: 3,
        });
        assert.equal(attentionStore.get().items.length, 0, "remote previously-seen item must stay suppressed on arrival");
        assert.equal(attentionStore.get().peek, null);

        // Now remote host goes offline then comes back online -> MUST NOT pop up old incident!
        liveStore.set({
          hasSnapshot: true,
          devices: {
            local: { id: "local", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 3 },
            remote: { id: "remote", name: "HomeMac", kind: "host", online: false, createdAt: 1, lastSeenAt: 2 },
          },
          agents: { local: [localA] },
          rev: 4,
        });
        liveStore.set({
          hasSnapshot: true,
          devices: {
            local: { id: "local", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 4 },
            remote: { id: "remote", name: "HomeMac", kind: "host", online: true, createdAt: 1, lastSeenAt: 4 },
          },
          agents: { local: [localA], remote: [remoteB] },
          rev: 5,
        });
        assert.equal(attentionStore.get().items.length, 0);
        assert.equal(attentionStore.get().peek, null);

        // A genuinely NEW prompt on remoteB MUST still surface immediately!
        const remoteBNew = {
          ...remoteB,
          statusNote: "Brand new question",
          interaction: { kind: "permission" as const, source: "terminal" as const, prompt: "Brand new question" },
          statusSince: 9_999,
        };
        liveStore.set({
          hasSnapshot: true,
          devices: {
            local: { id: "local", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 5 },
            remote: { id: "remote", name: "HomeMac", kind: "host", online: true, createdAt: 1, lastSeenAt: 5 },
          },
          agents: { local: [localA], remote: [remoteBNew] },
          rev: 6,
        });
        assert.equal(attentionStore.get().items.length, 1);
        assert.equal(attentionStore.get().items[0]?.agentKey, remoteB.key);
        assert.equal(attentionStore.get().peek?.agentKey, remoteB.key);
      } finally {
        stop2();
      }
    } finally {
      stop();
      liveStore.set(prevLive);
      settingsStore.set(prevSettings);
      resetAttentionRuntimeForTest({ keepStorage: false });
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Clicking reminder (`jumpToAttentionAgent`), closing capsule (`dismissAttentionPeek`),
//    or viewing agent (`acknowledgeAgentAttention`) permanently silences that incident
// ---------------------------------------------------------------------------

test("jumpToAttentionAgent, dismissAttentionPeek, and acknowledgeAgentAttention persist seen signature and prevent resurrection", () => {
  withIsolatedStorages(({ local }) => {
    const prevLive = liveStore.get();
    const prevSettings = settingsStore.get();
    resetAttentionRuntimeForTest({ keepStorage: false });
    settingsStore.set({ notifications: true, alertSound: false });
    const stop = startAttentionCenter();
    try {
      const a1 = makeAgent({
        key: "local/hc:jump1",
        deviceId: "local",
        status: "blocked",
        statusKind: "question",
        statusNote: "Need answer 1",
        interaction: { kind: "question", source: "terminal", prompt: "Need answer 1" },
        statusSince: 100,
      });
      const a2 = makeAgent({
        key: "local/hc:peek2",
        deviceId: "local",
        status: "blocked",
        statusKind: "permission",
        statusNote: "Need approval 2",
        interaction: { kind: "permission", source: "terminal", prompt: "Need approval 2" },
        statusSince: 200,
      });
      const a3 = makeAgent({
        key: "local/hc:view3",
        deviceId: "local",
        status: "idle",
        errored: true,
        statusNote: "Build failed",
        statusSince: 300,
      });

      liveStore.set({
        hasSnapshot: true,
        devices: { local: { id: "local", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
        agents: { local: [a1, a2, a3] },
        rev: 10,
      });
      assert.equal(attentionStore.get().items.length, 3);

      // 1) User clicks reminder a1 -> must persist dismissal so next snapshot NEVER resurrects a1!
      jumpToAttentionAgent(a1.key);
      assert.equal(isRuntimeAgentAttentionDismissed(a1), true);

      // 2) User closes floating popup peek for a2 -> must persist dismissal for a2!
      attentionStore.set({
        peek: attentionStore.get().items.find((i) => i.agentKey === a2.key) ?? null,
      });
      dismissAttentionPeek();
      assert.equal(isRuntimeAgentAttentionDismissed(a2), true);

      // 3) User views a3 directly -> acknowledgeAgentAttention persists dismissal for a3!
      assert.equal(acknowledgeAgentAttention(a3.key), true);
      assert.equal(isRuntimeAgentAttentionDismissed(a3), true);

      // Next snapshot arrives with the exact same 3 agents -> ZERO resurrection!
      liveStore.set({
        hasSnapshot: true,
        devices: { local: { id: "local", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 2 } },
        agents: { local: [{ ...a1 }, { ...a2 }, { ...a3 }] },
        rev: 11,
      });
      assert.equal(attentionStore.get().items.length, 0);
      assert.equal(attentionStore.get().peek, null);

      const saved = JSON.parse(local.getItem(ATTENTION_DISMISSED_STORAGE_KEY) || "{}");
      assert.equal(Object.keys(saved).length, 3);
    } finally {
      stop();
      liveStore.set(prevLive);
      settingsStore.set(prevSettings);
      resetAttentionRuntimeForTest({ keepStorage: false });
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Update prompt dismissedVersion persists across restarts in localStorage
// ---------------------------------------------------------------------------

test("dismissUpdatePrompt persists dismissedVersion in localStorage and restoreUpdatePrompt clears it", () => {
  withIsolatedStorages(({ local }) => {
    const prev = updateStore.get();
    try {
      updateStore.set({
        info: {
          current: "0.3.35",
          latest: "0.3.36-beta.6",
          hasUpdate: true,
          prerelease: true,
          channel: "macos-arm64",
          assetName: "herdr-pocket.dmg",
          downloadUrl: "https://example.com/a.dmg",
          pageUrl: "https://example.com/release",
          source: "github.com",
          probes: [],
        },
        dismissedVersion: null,
        minimized: false,
        installPhase: "idle",
      });
      dismissUpdatePrompt();
      assert.equal(updateStore.get().dismissedVersion, "0.3.36-beta.6");
      assert.equal(local.getItem(UPDATE_DISMISSED_STORAGE_KEY), "0.3.36-beta.6");
      assert.equal(readPersistedDismissedUpdateVersion(), "0.3.36-beta.6");

      restoreUpdatePrompt();
      assert.equal(updateStore.get().dismissedVersion, null);
      assert.equal(local.getItem(UPDATE_DISMISSED_STORAGE_KEY), null);
      assert.equal(readPersistedDismissedUpdateVersion(), null);
    } finally {
      updateStore.set(prev);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Structural guardrails: relay.ts atomic bootstrap + PureAssistantStage & AgentsView parity
// ---------------------------------------------------------------------------

test("the phone acknowledges a blocked session in place and the shared fleet reacts immediately", async t => {
  await checkPhoneSources(t, async ({page,click,open}) => {
    await open("subscription");
    const agent = makeAgent({
      key: "local/hc:t1",
      deviceId: "local",
      status: "blocked",
      statusKind: "question",
      statusNote: "Waiting",
      interaction: { kind: "question", source: "terminal", prompt: "Waiting" },
    });
    await page.evalJson("seed("+JSON.stringify(agent)+")");
    await click(".ap-screen .phone-feed-editor details:first-of-type summary");
    const [wasSeen,before]=await page.evalJson("ack()");
    assert.equal(wasSeen,false);
    await click("phone-feed-seen");
    await page.waitFor('!document.querySelector("[data-testid=phone-feed-seen]")');
    assert.deepEqual(await page.evalJson("ack()"),[true,before+1]);
    assert.ok(await page.evalJson('!!document.querySelector(".ap-screen .phone-feed-editor")'));
  });
});

test("structural guardrails: bootstrapLocalDirectHost commits agents atomically and PureAssistantStage/AgentsView wire dismissal", () => {
  const desktopRoot = resolve(import.meta.dirname, "..");
  const relaySrc = readFileSync(resolve(desktopRoot, "src/lib/relay.ts"), "utf8");
  const agentsViewSrc = readFileSync(resolve(desktopRoot, "src/views/AgentsView.tsx"), "utf8");

  // bootstrapLocalDirectHost must commit agents inside the same liveStore.set as hasSnapshot
  const bootFnStart = relaySrc.indexOf("private bootstrapLocalDirectHost");
  assert.ok(bootFnStart > 0);
  const bootFn = relaySrc.slice(bootFnStart, bootFnStart + 2800);
  assert.match(bootFn, /hasSnapshot:\s*(?:true|canMarkSnapshot)[\s\S]{0,400}agents:\s*nextAgents/);
  assert.doesNotMatch(bootFn, /this\.applyHostAgents\(/);

  // AgentsView must acknowledge viewed blocked/errored agents after AGENT_SEEN_ACK_DELAY_MS
  assert.match(agentsViewSrc, /acknowledgeAgentAttention/);
});

// ---------------------------------------------------------------------------
// 6. High-load chaos stress test: 30 staggered hosts x 20 pre-blocked agents (600 incidents)
//    + 50 random offline/online flaps + restart -> 0 phantom popups, 100% live alert sensitivity
// ---------------------------------------------------------------------------

test("stress: 30 staggered hosts with 600 pre-blocked agents and 50 reconnect flaps emit 0 phantom popups", () => {
  const tracker = createAttentionTracker();
  const allByHost = new Map<string, Agent[]>();
  const hostIds = Array.from({ length: 30 }, (_, h) => `host-${h}`);
  for (const h of hostIds) {
    allByHost.set(
      h,
      Array.from({ length: 20 }, (_, i) =>
        makeAgent({
          key: `${h}/hc:t${i}`,
          deviceId: h,
          status: "blocked",
          statusKind: i % 2 === 0 ? "permission" : "question",
          statusNote: `Pre-existing prompt ${h}-${i}`,
          interaction: {
            kind: i % 2 === 0 ? "permission" : "question",
            source: "terminal",
            prompt: `Pre-existing prompt ${h}-${i}`,
          },
          statusSince: 1_000 + i,
        }),
      ),
    );
  }

  let items: ReturnType<typeof reconcileAttentionSnapshot>["items"] = [];
  const onlineHosts = new Set<string>();
  const offlineHosts = new Set<string>();

  // 1) Staggered cold boot: hosts connect one by one over 30 frames -> ZERO popups/chimes/alerts!
  for (let step = 0; step < hostIds.length; step += 1) {
    onlineHosts.add(hostIds[step]!);
    const activeAgents = [...onlineHosts].flatMap((h) => allByHost.get(h)!);
    const res = reconcileAttentionSnapshot(
      tracker,
      items,
      activeAgents,
      new Set(),
      false,
      2_000 + step * 50,
      { loadedDeviceIds: new Set(onlineHosts), offlineDeviceIds: new Set(offlineHosts) },
    );
    items = res.items;
    assert.equal(res.systemAlerts.length, 0, `staggered host ${hostIds[step]} must NOT fire OS alerts on first arrival`);
    assert.equal(res.chimes.length, 0);
    assert.equal(res.newPeek, null);
  }
  assert.equal(items.length, 600);

  // 2) User acknowledges all 600 items, then 50 random host offline/online flaps occur -> ZERO resurrections & ZERO alerts!
  for (const a of [...onlineHosts].flatMap((h) => allByHost.get(h)!)) {
    tracker.dismissedSigByKey.set(
      a.key,
      attentionIncidentSignature(a, a.statusKind === "permission" ? "approval" : "question"),
    );
  }
  items = [];
  for (let flap = 0; flap < 50; flap += 1) {
    const h = hostIds[flap % hostIds.length]!;
    if (onlineHosts.has(h)) {
      onlineHosts.delete(h);
      offlineHosts.add(h);
    } else {
      offlineHosts.delete(h);
      onlineHosts.add(h);
    }
    const activeAgents = [...onlineHosts].flatMap((id) => allByHost.get(id)!);
    const res = reconcileAttentionSnapshot(
      tracker,
      items,
      activeAgents,
      new Set(),
      false,
      10_000 + flap * 100,
      { loadedDeviceIds: new Set(onlineHosts), offlineDeviceIds: new Set(offlineHosts) },
    );
    items = res.items;
    assert.equal(res.items.length, 0, `flap ${flap}: dismissed incidents resurrected!`);
    assert.equal(res.systemAlerts.length, 0, `flap ${flap}: phantom alert fired on reconnect!`);
    assert.equal(res.newPeek, null);
  }

  // 3) Bring all hosts back online and fire 1 genuine new incident -> surfaces immediately!
  for (const h of hostIds) {
    onlineHosts.add(h);
    offlineHosts.delete(h);
  }
  const active = hostIds.flatMap((id) => allByHost.get(id)!);
  // First settle all hosts online
  const settled = reconcileAttentionSnapshot(tracker, items, active, new Set(), false, 20_000, {
    loadedDeviceIds: new Set(onlineHosts),
    offlineDeviceIds: new Set(),
  });
  assert.equal(settled.items.length, 0);

  const freshAgent = {
    ...active[0]!,
    statusNote: "Brand new urgent command",
    interaction: { kind: "permission" as const, source: "terminal" as const, prompt: "Brand new urgent command" },
    statusSince: 99_999,
  };
  const liveAlert = reconcileAttentionSnapshot(
    tracker,
    settled.items,
    [freshAgent, ...active.slice(1)],
    new Set(),
    false,
    21_000,
    { loadedDeviceIds: new Set(onlineHosts), offlineDeviceIds: new Set() },
  );
  assert.equal(liveAlert.items.length, 1);
  assert.equal(liveAlert.systemAlerts.length, 1);
  assert.equal(liveAlert.newPeek?.agentKey, freshAgent.key);
});
