import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ANTIGRAVITY_BUILTIN_SUBAGENT_SLUGS,
  buildSubagentRelayMessage,
  buildSwarmHiveOverview,
  classifySubSessionKind,
  detectAgentSpecialModes,
  extractSwarmWorkerName,
  isAntigravityRegularSubagent,
  isSwarmWorkerSub,
  partitionSwarmAndSubagents,
  resolveAntigravitySwarmRosterName,
  resolveSubagentRouteTarget,
  type Agent,
  type SubSession,
} from "../src/index.ts";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeSub(overrides: Partial<SubSession> & { key: string }): SubSession {
  return {
    parent: "antigravity:root-1",
    harness: "antigravity",
    status: "idle",
    updatedAt: 1_700_000_000_000,
    children: 0,
    ...overrides,
  };
}

function makeAgyAgent(overrides?: Partial<Agent>): Agent {
  return {
    key: "dev-1/hc:agy-1",
    deviceId: "dev-1",
    source: "hc",
    localId: "agy-1",
    harness: "antigravity",
    title: "Antigravity Session",
    status: "working",
    isShell: false,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("Antigravity Subagent vs Swarm Worker classification (protocol SSOT)", () => {
  const builtinSubagentSlugs = [
    "self",
    "subagent",
    "research",
    "coder",
    "qa",
    "pm",
    "advisor",
    "strict-leader",
    "image-generator",
    "explore",
    "planner",
    "reviewer",
  ];

  test("built-in invoke_subagent slugs are NEVER misclassified as Swarm workers or routed to swarm board", () => {
    const coord = { harness: "antigravity", key: "dev-1/hc:agy-main" };
    for (const slug of builtinSubagentSlugs) {
      assert.ok(ANTIGRAVITY_BUILTIN_SUBAGENT_SLUGS.has(slug), `expected ${slug} in ANTIGRAVITY_BUILTIN_SUBAGENT_SLUGS`);
      const sub = makeSub({ key: `antigravity:sub-${slug}`, title: slug, status: "working" });
      assert.equal(isAntigravityRegularSubagent(sub), true, `${slug} must be regular subagent`);
      assert.equal(classifySubSessionKind(sub, "antigravity"), "subagent", `${slug} kind must be subagent`);
      assert.equal(isSwarmWorkerSub(sub), false, `${slug} must NOT be swarm worker`);
      assert.equal(resolveAntigravitySwarmRosterName(sub, "antigravity"), null, `${slug} must have null roster`);

      const route = resolveSubagentRouteTarget(coord, sub);
      assert.equal(route.kind, "coordinator_context", `${slug} must route via coordinator_context`);
      assert.equal(route.rosterName, null);
      assert.doesNotMatch(route.pillLabel, /发给工蜂/);
      assert.match(route.pillLabel, /发给主对话/);

      const overview = buildSwarmHiveOverview("antigravity", [sub], 1);
      assert.equal(overview.isSwarmHive, false, `${slug}-only session must NOT activate Swarm Hive`);
      assert.equal(overview.paradigm, "subagent");
      assert.equal(overview.panelTitle, "子 Agent");
      assert.equal(overview.triggerPrefix, "");
      assert.equal(overview.coordinatorLabel, "主会话");
      assert.equal(overview.activeLabel, "运行中");
      assert.equal(overview.workers[0]?.kind, "subagent");
      assert.notEqual(overview.workers[0]?.roleLabel, "工蜂");
    }
  });

  test("custom define_subagent roles with authoritative kind='subagent' stay regular subagents even with slug titles", () => {
    const coord = { harness: "antigravity", key: "dev-1/hc:agy-main" };
    const customSubs: SubSession[] = [
      makeSub({ key: "antigravity:c1", title: "gift-creator", role: "gift-creator", kind: "subagent", status: "working" }),
      makeSub({ key: "antigravity:c2", title: "content-graph-architect", role: "Graph Designer", kind: "subagent", status: "idle" }),
      makeSub({ key: "antigravity:c3", title: "security_auditor", kind: "subagent", status: "done" }),
    ];

    for (const sub of customSubs) {
      assert.equal(classifySubSessionKind(sub, "antigravity"), "subagent");
      assert.equal(isSwarmWorkerSub(sub), false);
      const route = resolveSubagentRouteTarget(coord, sub);
      assert.equal(route.kind, "coordinator_context");
      assert.equal(route.rosterName, null);
    }

    const overview = buildSwarmHiveOverview("antigravity", customSubs, customSubs.length);
    assert.equal(overview.isSwarmHive, false);
    assert.equal(overview.paradigm, "subagent");
    assert.equal(overview.panelTitle, "子 Agent");
    assert.equal(overview.triggerPrefix, "");
    assert.equal(overview.swarmWorkerCount, 0);
    assert.equal(overview.subagentCount, 3);
    assert.equal(overview.workers.every((w) => w.kind === "subagent"), true);

    const modes = detectAgentSpecialModes(makeAgyAgent({ subagents: 3, swarmWorkers: 0 }), customSubs);
    assert.equal(modes.length, 0, "pure custom subagent session must not emit agy-swarm badge");
  });

  test("genuine Swarm workers (explicit kind='swarm_worker' or 'Swarm Worker (<name>)') classify and route as swarm_worker", () => {
    const coord = { harness: "antigravity", key: "dev-1/hc:agy-coord" };
    const explicitWorker = makeSub({
      key: "antigravity:sw-1",
      title: "qa",
      role: "qa",
      kind: "swarm_worker",
      swarmRosterName: "qa",
      status: "working",
    });
    const rolePatternWorker = makeSub({
      key: "antigravity:sw-2",
      role: "Swarm Worker (foo)",
      title: "",
      status: "idle",
    });

    assert.equal(extractSwarmWorkerName("Swarm Worker (foo)"), "foo");
    assert.equal(extractSwarmWorkerName("Swarm Worker (all)"), null);
    assert.equal(extractSwarmWorkerName("Swarm Worker (coordinator)"), null);

    // Even when a genuine swarm worker happens to be named "qa", authoritative kind='swarm_worker' wins!
    assert.equal(classifySubSessionKind(explicitWorker, "antigravity"), "swarm_worker");
    assert.equal(isSwarmWorkerSub(explicitWorker), true);
    const r1 = resolveSubagentRouteTarget(coord, explicitWorker);
    assert.equal(r1.kind, "swarm_worker");
    assert.equal(r1.rosterName, "qa");
    assert.match(r1.pillLabel, /@qa/);

    assert.equal(classifySubSessionKind(rolePatternWorker, "antigravity"), "swarm_worker");
    assert.equal(isSwarmWorkerSub(rolePatternWorker), true);
    const r2 = resolveSubagentRouteTarget(coord, rolePatternWorker);
    assert.equal(r2.kind, "swarm_worker");
    assert.equal(r2.rosterName, "foo");
    assert.match(r2.pillLabel, /@foo/);

    // Spoofed reserved targets are STILL blocked even if kind='swarm_worker'
    for (const bad of ["all", "coordinator", "coordinator-1"]) {
      const evil = makeSub({ key: `antigravity:evil-${bad}`, title: bad, kind: "swarm_worker", swarmRosterName: bad });
      const rEvil = resolveSubagentRouteTarget(coord, evil);
      assert.equal(rEvil.kind, "coordinator_context");
      assert.equal(rEvil.rosterName, null);
      const relay = buildSubagentRelayMessage({ text: "ping", rosterName: bad, subLabel: bad });
      assert.equal(relay.sanitizedRoster, null);
    }
  });

  test("mixed Antigravity session (Swarm workers + invoke_subagent subagents) preserves, partitions, counts, and routes BOTH cleanly", () => {
    const coord = { harness: "antigravity", key: "dev-1/hc:agy-mixed" };
    const mixed: SubSession[] = [
      makeSub({ key: "antigravity:sw-mon", title: "monitor", role: "monitor", kind: "swarm_worker", swarmRosterName: "monitor", status: "working" }),
      makeSub({ key: "antigravity:sw-dev", title: "b32-dev", role: "b32-dev", kind: "swarm_worker", swarmRosterName: "b32-dev", status: "idle" }),
      makeSub({ key: "antigravity:sub-self", title: "self", kind: "subagent", preview: "Inspect logs", status: "working" }),
      makeSub({ key: "antigravity:sub-res", title: "research", role: "research", kind: "subagent", preview: "Survey API", status: "done" }),
      makeSub({ key: "antigravity:sub-custom", title: "gift-creator", role: "Gift Artist", kind: "subagent", status: "idle" }),
    ];

    const parts = partitionSwarmAndSubagents("antigravity", mixed);
    assert.deepEqual(parts.swarmWorkers.map((s) => s.key), ["antigravity:sw-mon", "antigravity:sw-dev"]);
    assert.deepEqual(parts.subagents.map((s) => s.key), ["antigravity:sub-self", "antigravity:sub-res", "antigravity:sub-custom"]);

    const overview = buildSwarmHiveOverview("antigravity", mixed, mixed.length);
    assert.equal(overview.isSwarmHive, true);
    assert.equal(overview.hasMixedSubagents, true);
    assert.equal(overview.panelTitle, "工蜂群与子 Agent");
    assert.equal(overview.totalCount, 5);
    assert.equal(overview.workingCount, 2);
    assert.equal(overview.swarmWorkerCount, 2);
    assert.equal(overview.swarmWorkingCount, 1);
    assert.equal(overview.subagentCount, 3);
    assert.equal(overview.subagentWorkingCount, 1);
    assert.equal(overview.workers.length, 5);
    assert.equal(overview.workers.find((w) => w.key === "antigravity:sw-mon")?.kind, "swarm_worker");
    assert.equal(overview.workers.find((w) => w.key === "antigravity:sw-mon")?.roleLabel, "巡检");
    assert.equal(overview.workers.find((w) => w.key === "antigravity:sub-self")?.kind, "subagent");
    assert.equal(overview.workers.find((w) => w.key === "antigravity:sub-self")?.roleLabel, "子会话");
    assert.equal(overview.workers.find((w) => w.key === "antigravity:sub-res")?.roleLabel, "调研");
    assert.equal(overview.workers.find((w) => w.key === "antigravity:sub-custom")?.kind, "subagent");

    // Routing differs cleanly per item inside the SAME coordinator session
    assert.equal(resolveSubagentRouteTarget(coord, mixed[0]!).kind, "swarm_worker");
    assert.equal(resolveSubagentRouteTarget(coord, mixed[0]!).rosterName, "monitor");
    assert.equal(resolveSubagentRouteTarget(coord, mixed[2]!).kind, "coordinator_context");
    assert.equal(resolveSubagentRouteTarget(coord, mixed[4]!).kind, "coordinator_context");

    // Special mode badge counts ONLY genuine Swarm workers (1/2), not all 5 children
    const modes = detectAgentSpecialModes(makeAgyAgent({ subagents: 5, subagentsWorking: 2, swarmWorkers: 2, swarmWorkersWorking: 1 }), mixed);
    assert.equal(modes.length, 1);
    assert.equal(modes[0]!.label, "蜂群 1/2");
  });

  test("detectAgentSpecialModes and buildSwarmHiveOverview honor agent.swarmWorkers === 0 before children load", () => {
    const pureSubAgent = makeAgyAgent({ subagents: 4, subagentsWorking: 2, swarmWorkers: 0, swarmWorkersWorking: 0 });
    assert.deepEqual(detectAgentSpecialModes(pureSubAgent, []), []);

    const overview = buildSwarmHiveOverview("antigravity", [], 4, { swarmWorkerCount: 0 });
    assert.equal(overview.isSwarmHive, false);
    assert.equal(overview.paradigm, "subagent");
    assert.equal(overview.panelTitle, "子 Agent");
    assert.equal(overview.triggerPrefix, "");
    assert.equal(overview.totalCount, 4);
  });

  test("200 seeded mixed topologies obey exact partition conservation and routing invariants", () => {
    const rand = mulberry32(0x2026b32a);
    const swarmNames = ["monitor", "ui-dev", "qa-gate", "release-ops", "verifier"];
    const subSlugs = ["self", "research", "coder", "qa", "pm", "advisor", "strict-leader", "image-generator", "custom-helper"];
    const statuses: Array<SubSession["status"]> = ["working", "idle", "done"];
    const coord = { harness: "antigravity", key: "dev-1/hc:coord" };

    for (let trial = 0; trial < 200; trial++) {
      const nSwarm = Math.floor(rand() * 5);
      const nSub = Math.floor(rand() * 6);
      const items: SubSession[] = [];
      for (let i = 0; i < nSwarm; i++) {
        const nm = `${swarmNames[Math.floor(rand() * swarmNames.length)]!}-${i}`;
        items.push(makeSub({
          key: `antigravity:sw-${trial}-${i}`,
          title: nm,
          role: nm,
          kind: "swarm_worker",
          swarmRosterName: nm,
          status: statuses[Math.floor(rand() * statuses.length)]!,
        }));
      }
      for (let j = 0; j < nSub; j++) {
        const slug = subSlugs[Math.floor(rand() * subSlugs.length)]!;
        items.push(makeSub({
          key: `antigravity:sub-${trial}-${j}`,
          title: slug,
          role: slug,
          kind: "subagent",
          status: statuses[Math.floor(rand() * statuses.length)]!,
        }));
      }
      items.sort(() => rand() - 0.5);

      const parts = partitionSwarmAndSubagents("antigravity", items);
      assert.equal(parts.swarmWorkers.length, nSwarm, `trial ${trial}: swarm worker count mismatch`);
      assert.equal(parts.subagents.length, nSub, `trial ${trial}: subagent count mismatch`);

      const ov = buildSwarmHiveOverview("antigravity", items, items.length, { swarmWorkerCount: nSwarm });
      assert.equal(ov.isSwarmHive, nSwarm > 0, `trial ${trial}: isSwarmHive must match nSwarm > 0`);
      assert.equal(Boolean(ov.hasMixedSubagents), nSwarm > 0 && nSub > 0);
      assert.equal(ov.workers.length, nSwarm + nSub);

      for (const s of parts.subagents) {
        assert.equal(resolveSubagentRouteTarget(coord, s).kind, "coordinator_context");
      }
      for (const w of parts.swarmWorkers) {
        assert.equal(resolveSubagentRouteTarget(coord, w).kind, "swarm_worker");
      }
    }
  });
});
