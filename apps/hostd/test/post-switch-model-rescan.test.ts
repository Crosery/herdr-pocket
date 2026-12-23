import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { Agent, RpcParams } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { binding } from "../src/observedModels.ts";

function makeHost() {
  const host = new Host({
    config: { deviceId: "dev1", name: "fixture", server: "http://127.0.0.1:1", token: "fixture" },
    readOnly: false,
    autoStartUniflo: false,
    log: () => {},
  });
  return host;
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    deviceId: "dev1",
    key: "dev1/hc:pane1",
    localId: "pane1",
    source: "hc",
    harness: "claude",
    status: "done",
    isShell: false,
    programPid: 4242,
    sessionKey: "claude:sess-1",
    model: "claude-sonnet-5",
    thinkingLevel: "high",
    updatedAt: 1,
    ...overrides,
  };
}

function wireSingleHcAgent(host: Host, rawRef: { current: Agent }, screenRef: { current: string }) {
  let publishes = 0;
  host.hc.terminals.set(rawRef.current.localId, {
    address: rawRef.current.localId,
    foreground: { pid: rawRef.current.programPid, name: rawRef.current.harness },
    status: { state: rawRef.current.status, app: rawRef.current.harness },
  } as never);
  host["publishNow"] = () => {
    publishes += 1;
    const projected = host["observedModels"].project(rawRef.current);
    host.agents = [projected];
    host["selfByKey"].set(projected.key, projected);
    host["selfByLocal"].set(projected.localId, projected);
  };
  host["publishNow"]();
  host.hc.snapshotText = async () => screenRef.current;
  host.hc.snapshotWithMeta = async () => ({
    text: screenRef.current,
    ansi: screenRef.current,
    cursor: { x: 2, y: 1, visible: true },
    cols: 120,
    rows: 24,
  });
  host.hc.read = async () => ({ text: screenRef.current, lines: screenRef.current.split("\n"), truncated: false }) as never;
  host.hc.send = async () => {};
  host.hc.keys = async () => {};
  host.hc.input = async () => {};
  return {
    get publishes() {
      return publishes;
    },
  };
}

test("late terminal footer repaint after submitted agent.setModel updates agent.model and publishes without a new turn", async (t) => {
  const host = makeHost();
  t.after(() => host.stop());
  const rawRef = { current: makeAgent({ harness: "claude", status: "done", model: "claude-sonnet-5", thinkingLevel: "high" }) };
  const screenRef = { current: "────────────\n> \n────────────\nclaude-sonnet-5 | high\n" };
  const state = wireSingleHcAgent(host, rawRef, screenRef);

  // Seed a prior scanned signature matching rawHcSig so we verify it gets cleared unconditionally.
  const sig = host["rawHcSig"](rawRef.current.localId, rawRef.current);
  host["scannedIdleSigByAgent"].set(rawRef.current.key, { sig, settled: true, at: Date.now() });

  const initialPublishes = state.publishes;
  const res = await host["handlers"]["agent.setModel"](
    { agent: rawRef.current.key, modelId: "claude-opus-5" } as RpcParams<"agent.setModel">,
    "viewer",
  );

  assert.equal(res.ok, true);
  assert.equal(res.application, "submitted");
  assert.equal(res.currentModel, "claude-sonnet-5");
  assert.ok(host["lastSendAtByAgent"].has(rawRef.current.key), "must record lastSendAtByAgent even without clearedInlineQuota");
  assert.equal(host["scannedIdleSigByAgent"].has(rawRef.current.key), false, "must invalidate scannedIdleSigByAgent");
  assert.equal(host["postSwitchModelRechecks"].has(rawRef.current.key), true, "must schedule post-switch recheck");

  // Simulate an intermediate refreshScreenQueues pass while footer still echoes the OLD model;
  // it must NOT latch the stale model or kill the pending recheck.
  await host["runRefreshScreenQueues"]();
  assert.equal(host.agents[0]?.model, "claude-sonnet-5");
  assert.equal(host["postSwitchModelRechecks"].has(rawRef.current.key), true);

  // Terminal repaints ~260ms after agent.setModel returned (well past the 160ms readSwitchReceipt window).
  await delay(120);
  screenRef.current = "────────────\n> \n────────────\nclaude-opus-5 | high\n";

  // Wait for the bounded recheck tick (350ms / 900ms) to pick up the new footer.
  await delay(500);

  assert.equal(host.agents[0]?.model, "claude-opus-5");
  assert.ok(state.publishes > initialPublishes, "must publish after observing late footer repaint");
  assert.equal(host["postSwitchModelRechecks"].has(rawRef.current.key), false, "must clear recheck once matched");
});

test("post-switch recheck handles codex exact-provider effort updates when initial switch returned submitted", async (t) => {
  const host = makeHost();
  t.after(() => host.stop());
  const rawRef = {
    current: makeAgent({
      harness: "codex",
      status: "idle",
      model: "demo/gpt-6.3-astra",
      thinkingLevel: "xhigh",
      sessionKey: "codex:fixture-1",
    }),
  };
  const screenRef = { current: "────────────\n› \n────────────\n  GPT-6.3 Astra xhigh · ~/project\n" };
  const state = wireSingleHcAgent(host, rawRef, screenRef);

  const initialPublishes = state.publishes;
  host["schedulePostSwitchModelRecheck"]({
    agent: rawRef.current,
    originalBinding: binding(rawRef.current),
    version: host["observedModels"].version(rawRef.current),
    requested: { modelId: rawRef.current.model, thinkingLevel: "low" },
    requestedModel: undefined,
    requestedThinking: "low",
    previousModel: rawRef.current.model,
    previousThinking: "xhigh",
    exactProvider: true,
  });

  // Still showing old effort on first scan -> must NOT latch previousThinking or wipe effort.
  await host["runRefreshScreenQueues"]();
  assert.equal(host.agents[0]?.thinkingLevel, "xhigh");
  assert.equal(host["postSwitchModelRechecks"].has(rawRef.current.key), true);

  // Late repaint updates effort to low.
  screenRef.current = "────────────\n› \n────────────\n  GPT-6.3 Astra low · ~/project\n";
  await delay(500);

  assert.equal(host.agents[0]?.model, "demo/gpt-6.3-astra");
  assert.equal(host.agents[0]?.thinkingLevel, "low");
  assert.ok(state.publishes > initialPublishes);
  assert.equal(host["postSwitchModelRechecks"].has(rawRef.current.key), false);
});

test("runRefreshScreenQueues scans both done and idle agents within recentSend window even when rawSig is unchanged", async (t) => {
  for (const status of ["done", "idle"] as const) {
    const host = makeHost();
    t.after(() => host.stop());
    const rawRef = { current: makeAgent({ key: `dev1/hc:${status}`, localId: status, status, model: "claude-sonnet-5" }) };
    const screenRef = { current: "────────────\n> \n────────────\nclaude-sonnet-5 | high\n" };
    wireSingleHcAgent(host, rawRef, screenRef);

    let reads = 0;
    host.hc.snapshotWithMeta = async () => {
      reads += 1;
      return {
        text: screenRef.current,
        ansi: screenRef.current,
        cursor: { x: 2, y: 1, visible: true },
        cols: 120,
        rows: 24,
      };
    };

    const sig = host["rawHcSig"](rawRef.current.localId, rawRef.current);
    host["scannedIdleSigByAgent"].set(rawRef.current.key, { sig, settled: true, at: Date.now() - 20_000 });
    host["lastRawStatusByAgent"].set(rawRef.current.key, { status, changedAt: Date.now() - 20_000 });

    // Outside recentSend window with unchanged sig -> skipped.
    host["lastSendAtByAgent"].set(rawRef.current.key, Date.now() - 20_000);
    await host["runRefreshScreenQueues"]();
    assert.equal(reads, 0, `${status} agent outside recentSend window with unchanged sig must be skipped`);

    // Inside recentSend window with unchanged sig -> scanned!
    host["lastSendAtByAgent"].set(rawRef.current.key, Date.now());
    await host["runRefreshScreenQueues"]();
    assert.equal(reads, 1, `${status} agent inside recentSend window must be scanned even when rawSig is unchanged`);
  }
});

test("superseded switches, binding changes, and stop() cleanly cancel pending recheck timers", async (t) => {
  const host = makeHost();
  const rawRef = { current: makeAgent({ harness: "claude", status: "done", model: "claude-sonnet-5" }) };
  const screenRef = { current: "────────────\n> \n────────────\nclaude-sonnet-5 | high\n" };
  wireSingleHcAgent(host, rawRef, screenRef);

  // 1. Supersede: a newer switch replaces the older pending recheck.
  host["schedulePostSwitchModelRecheck"]({
    agent: rawRef.current,
    originalBinding: binding(rawRef.current),
    version: host["observedModels"].version(rawRef.current),
    requested: { modelId: "claude-opus-5" },
    requestedModel: "claude-opus-5",
    previousModel: "claude-sonnet-5",
    exactProvider: false,
  });
  const firstEntry = host["postSwitchModelRechecks"].get(rawRef.current.key);
  assert.ok(firstEntry);

  host["schedulePostSwitchModelRecheck"]({
    agent: rawRef.current,
    originalBinding: binding(rawRef.current),
    version: host["observedModels"].version(rawRef.current),
    requested: { modelId: "claude-haiku-5" },
    requestedModel: "claude-haiku-5",
    previousModel: "claude-sonnet-5",
    exactProvider: false,
  });
  const secondEntry = host["postSwitchModelRechecks"].get(rawRef.current.key);
  assert.ok(secondEntry && secondEntry !== firstEntry);

  // 2. Binding change: changing sessionKey causes the tick to abort without bleeding stale model.
  rawRef.current = { ...rawRef.current, sessionKey: "claude:sess-2" };
  host["publishNow"]();
  screenRef.current = "────────────\n> \n────────────\nclaude-haiku-5 | high\n";
  await delay(450);
  assert.equal(host.agents[0]?.model, "claude-sonnet-5", "must not apply stale switch after session binding changed");
  assert.equal(host["postSwitchModelRechecks"].size, 0, "must clear recheck entry after binding mismatch");

  // 3. stop() clears any active recheck timer and prevents updates.
  host["schedulePostSwitchModelRecheck"]({
    agent: rawRef.current,
    originalBinding: binding(rawRef.current),
    version: host["observedModels"].version(rawRef.current),
    requested: { modelId: "claude-opus-5" },
    requestedModel: "claude-opus-5",
    previousModel: "claude-sonnet-5",
    exactProvider: false,
  });
  assert.equal(host["postSwitchModelRechecks"].size, 1);
  host.stop();
  assert.equal(host["postSwitchModelRechecks"].size, 0);
  screenRef.current = "────────────\n> \n────────────\nclaude-opus-5 | high\n";
  await delay(450);
  assert.equal(host.agents[0]?.model, "claude-sonnet-5", "must not observe after host.stop()");
});

test("desktop and mobile submitted model-switch fallback schedules sequence-guarded delayed refreshes with cleanup", () => {
  const repoRoot = join(import.meta.dirname, "..", "..", "..");
  const desktopSrc = readFileSync(join(repoRoot, "apps/desktop/src/views/AgentsView.tsx"), "utf8");
  const mobileSrc = readFileSync(join(repoRoot, "apps/mobile/src/components/detail.tsx"), "utf8");

  assert.match(desktopSrc, /const POST_SWITCH_MODEL_REFRESH_DELAYS_MS = \[800, 2000\] as const;/);
  assert.match(desktopSrc, /clearModelSwitchRefreshTimers\(\);[\s\S]{0,120}\}, \[agent\.key, agent\.sessionKey, agent\.programPid, clearModelSwitchRefreshTimers\]\);/);
  assert.match(desktopSrc, /const seq = \+\+modelSwitchSeq\.current;\s*clearModelSwitchRefreshTimers\(\);/);
  assert.match(desktopSrc, /for \(const delayMs of POST_SWITCH_MODEL_REFRESH_DELAYS_MS\)[\s\S]{0,220}if \(seq !== modelSwitchSeq\.current\) return;\s*modelMetaRefreshRef\.current\(\);/);

  assert.match(mobileSrc, /const POST_SWITCH_MODEL_REFRESH_DELAYS_MS = \[800, 2000\] as const;/);
  assert.match(mobileSrc, /clearModelSwitchRefreshTimers\(\);[\s\S]{0,120}\}, \[modelBinding, clearModelSwitchRefreshTimers\]\);/);
  assert.match(mobileSrc, /const switchSeq = \+\+modelSwitchSeqRef\.current;\s*clearModelSwitchRefreshTimers\(\);/);
  assert.match(mobileSrc, /for \(const delayMs of POST_SWITCH_MODEL_REFRESH_DELAYS_MS\)[\s\S]{0,220}refreshModels\(\);/);
  assert.match(mobileSrc, /if \(draftKeyRef\.current !== reqAgentKey \|\| modelSwitchSeqRef\.current !== switchSeq\) return;/);
});
