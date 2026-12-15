import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { buildSwarmHiveOverview, type ConvEvent, type SubSession } from "@herdr-pocket/protocol";
import {
  buildSwarmMeshTopology,
  SWARM_MESH_MAX_VISIBLE_PULSES,
} from "../src/lib/swarmMeshTopology.ts";
import {
  clearSwarmMessageSignalsForTest,
  extractSwarmMessageSignals,
  getSwarmMessageSignals,
  setSwarmMessageSignals,
  SWARM_MESSAGE_SIGNAL_MAX_COUNT,
  SWARM_QUEEN_KEY,
} from "../src/lib/swarmMessageSignals.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { SwarmHiveMapStrip, resolveDistinctWorkerNameMap } = await import(
  "../src/components/harnesses/SwarmHiveVisuals.tsx"
);

function makeSub(
  key: string,
  role: string,
  status: SubSession["status"],
  opts?: Partial<SubSession>,
): SubSession {
  return {
    key,
    parent: opts?.parent ?? "agy:queen",
    parentCall: opts?.parentCall,
    harness: "antigravity",
    role,
    title: opts?.title ?? role,
    preview: opts?.preview ?? "",
    status,
    startedAt: opts?.startedAt,
    steps: opts?.steps ?? 24,
    costUsd: opts?.costUsd ?? 0.5,
    updatedAt: opts?.updatedAt ?? 1_700_000_000_000,
    children: opts?.children ?? 0,
  };
}

function parseQuadPath(pathD: string): { x0: number; y0: number; cx: number; cy: number; x1: number; y1: number } {
  const m = pathD.match(
    /^M\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+Q\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)$/,
  );
  assert.ok(m, `Expected quadratic Bezier path, got: ${pathD}`);
  return {
    x0: Number(m[1]),
    y0: Number(m[2]),
    cx: Number(m[3]),
    cy: Number(m[4]),
    x1: Number(m[5]),
    y1: Number(m[6]),
  };
}

function buildImage54Roster(): SubSession[] {
  const t0 = 1_700_000_000_000;
  return [
    makeSub("agy:mobile-ui-ux", "mobile-ui-ux", "working", { startedAt: t0 + 1000 }),
    makeSub("agy:swarm-graph-ui", "swarm-graph-ui", "working", { startedAt: t0 + 2000 }),
    makeSub("agy:desktop-polish", "desktop-polish", "working", { startedAt: t0 + 3000 }),
    makeSub("agy:monitor", "monitor", "idle", { startedAt: t0 + 4000 }),
    makeSub("agy:gpt-hook-supervisor", "gpt-hook-supervisor", "idle", { startedAt: t0 + 5000 }),
    makeSub("agy:qa-verifier", "qa-verifier", "idle", { startedAt: t0 + 6000 }),
    makeSub("agy:hrp-ai-dx", "hrp-ai-dx", "idle", { startedAt: t0 + 7000 }),
    makeSub("agy:rust-energy-perf", "rust-energy-perf", "idle", { startedAt: t0 + 8000, parentCall: "call-sub-rust" }),
  ];
}

describe("BUG-SWARM-TWITCH-AND-MESSAGE-FLOW-0329 (image-54.png)", () => {
  test("ring seat positions, curves, and bob timings stay 100% invariant across status flips, updatedAt ticks, and array shuffles", () => {
    const subsA = buildImage54Roster();
    const overviewA = buildSwarmHiveOverview("antigravity", subsA, subsA.length);
    const subByKeyA = new Map(subsA.map((s) => [s.key, s]));
    const topoA = buildSwarmMeshTopology({
      workers: overviewA.workers,
      subByKey: subByKeyA,
      resolvedNames: resolveDistinctWorkerNameMap(overviewA.workers, subByKeyA),
    });

    // Flip statuses, bump updatedAt/steps/costUsd, and reverse/rotate worker order
    const subsB: SubSession[] = [...subsA]
      .reverse()
      .map((s, idx) => ({
        ...s,
        status: idx % 2 === 0 ? "idle" : "working",
        updatedAt: s.updatedAt + 95_000 + idx * 1000,
        steps: (s.steps ?? 0) + 40,
        costUsd: (s.costUsd ?? 0) + 1.2,
      }));
    const overviewB = buildSwarmHiveOverview("antigravity", subsB, subsB.length);
    const subByKeyB = new Map(subsB.map((s) => [s.key, s]));
    const topoB = buildSwarmMeshTopology({
      workers: overviewB.workers,
      subByKey: subByKeyB,
      resolvedNames: resolveDistinctWorkerNameMap(overviewB.workers, subByKeyB),
    });

    assert.equal(topoA.nodes.length, topoB.nodes.length);
    for (let i = 0; i < topoA.nodes.length; i += 1) {
      const a = topoA.nodes[i]!;
      const b = topoB.nodes[i]!;
      assert.equal(a.worker.key, b.worker.key, `seat ${i} must never shuffle worker keys`);
      assert.equal(a.x, b.x, `${a.worker.key} x jumped`);
      assert.equal(a.y, b.y, `${a.worker.key} y jumped`);
      assert.equal(a.labelX, b.labelX, `${a.worker.key} labelX jumped`);
      assert.equal(a.labelY, b.labelY, `${a.worker.key} labelY jumped`);
      assert.equal(a.bobDurationSec, b.bobDurationSec, `${a.worker.key} bobDurationSec changed`);
      assert.equal(a.bobDelaySec, b.bobDelaySec, `${a.worker.key} bobDelaySec changed`);
    }

    const queenPathA = new Map(topoA.queenEdges.map((e) => [e.workerKey, e.pathD]));
    for (const qe of topoB.queenEdges) {
      assert.equal(qe.pathD, queenPathA.get(qe.workerKey), `queen spoke for ${qe.workerKey} bent/jumped`);
    }
  });

  test("ZERO fake sparks on idle/role-collab/working-without-messages hive (exact image-54.png regression)", () => {
    const subs = buildImage54Roster();
    const overview = buildSwarmHiveOverview("antigravity", subs, subs.length);
    const subByKey = new Map(subs.map((s) => [s.key, s]));
    const topo = buildSwarmMeshTopology({
      workers: overview.workers,
      subByKey,
      resolvedNames: resolveDistinctWorkerNameMap(overview.workers, subByKey),
    });

    assert.equal(topo.messagePulses.length, 0, "must emit 0 directional pulses when no real messages occurred");
    assert.ok(
      topo.queenEdges.every((e) => !e.hasSpark),
      "no Queen spoke may emit fake perpetual sparks without real message traffic",
    );
    assert.ok(
      topo.peerEdges.every((e) => !e.hasSpark),
      "no Bee<->Bee edge (role-collab/hive-ring/hive-chord) may emit fake sparks without real messages",
    );
    assert.ok(topo.peerEdges.length >= 8, "structural honeycomb mesh threads must still render");

    const html = renderToStaticMarkup(
      createElement(SwarmHiveMapStrip, {
        overview,
        items: subs,
        defaultShowGraph: true,
        onSelectWorker: () => {},
      }),
    );
    assert.doesNotMatch(html, /data-testid="swarm-spark-layer"/, "must not render spark layer without real messages");
    assert.doesNotMatch(html, /data-testid="swarm-message-pulse"/, "must not render fake message pulses");
  });

  test("real post_message, read_board, swarm(add), send_message, invoke_subagent events emit exact directional A->B pulses with immutable IDs", () => {
    const subs = buildImage54Roster();
    const overview = buildSwarmHiveOverview("antigravity", subs, subs.length);
    const subByKey = new Map(subs.map((s) => [s.key, s]));
    const resolvedNames = resolveDistinctWorkerNameMap(overview.workers, subByKey);

    const t0 = 1_700_100_000_000;
    const events: ConvEvent[] = [
      // 1. Coordinator posts to @desktop-polish and @swarm-graph-ui -> gets seq 170
      {
        id: "e1",
        session: "s-coord",
        ts: t0 + 1000,
        kind: "tool_call",
        call_id: "call-post-170",
        name: "post_message",
        input: { text: "@desktop-polish @swarm-graph-ui start v0.3.29 wave" },
      },
      {
        id: "e2",
        session: "s-coord",
        ts: t0 + 1100,
        kind: "tool_result",
        call_id: "call-post-170",
        name: "post_message",
        output: JSON.stringify({ status: "posted", seq: 170 }),
        is_error: false,
      },
      // 2. Coordinator spawns qa-verifier via swarm(add)
      {
        id: "e3",
        session: "s-coord",
        ts: t0 + 2000,
        kind: "tool_call",
        call_id: "call-swarm-add",
        name: "swarm",
        input: { action: "add", name: "qa-verifier", brief: "Audit release" },
      },
      // 3. Coordinator invokes subagent correlated via parentCall
      {
        id: "e4",
        session: "s-coord",
        ts: t0 + 2500,
        kind: "tool_call",
        call_id: "call-sub-rust",
        name: "invoke_subagent",
        input: { description: "profile memory" },
      },
      // 4. Direct send_message from desktop-polish -> monitor
      {
        id: "e5",
        session: "s-coord",
        ts: t0 + 3000,
        kind: "tool_call",
        call_id: "call-send-1",
        name: "send_message",
        input: { from: "desktop-polish", to: "monitor", text: "status ping" },
      },
      // 5. read_board returns seq 170 (must deduplicate!), 171 (A->B), 172 (B->A), 173 (A->Queen), 174 (report->Queen), 175 (@all)
      {
        id: "e6",
        session: "s-coord",
        ts: t0 + 4000,
        kind: "tool_result",
        call_id: "call-rb-1",
        name: "read_board",
        output: JSON.stringify({
          messages: [
            { seq: 170, agent: "coordinator", text: "@desktop-polish @swarm-graph-ui start v0.3.29 wave" },
            { seq: 171, agent: "desktop-polish", text: "@qa-verifier PR ready for audit" },
            { seq: 172, agent: "qa-verifier", text: "@desktop-polish Gate PASS" },
            { seq: 173, agent: "desktop-polish", text: "@coordinator [done] all desktop fixes green" },
            { seq: 174, agent: "swarm-graph-ui", text: "[status] mesh fix in progress" },
            { seq: 175, agent: "coordinator", text: "@all freeze edits before release tag" },
          ],
        }),
        is_error: false,
      },
    ];

    const signals = extractSwarmMessageSignals(events);
    // Deduplication check: seq 170 coordinator->desktop-polish appears ONCE, not twice
    const seq170ToDesktop = signals.filter(
      (s) => s.id === `board-seq-170:${SWARM_QUEEN_KEY}->desktop-polish`,
    );
    assert.equal(seq170ToDesktop.length, 1, "post_message + read_board for seq 170 must coalesce to 1 immutable signal");

    const topo = buildSwarmMeshTopology({
      workers: overview.workers,
      subByKey,
      resolvedNames,
      messageSignals: signals,
    });

    const nodeByKey = new Map(topo.nodes.map((n) => [n.worker.key, n]));
    const byId = new Map(topo.messagePulses.map((p) => [p.id, p]));

    // Queen -> Bee (post_message seq 170)
    const p170 = byId.get(`board-seq-170:${SWARM_QUEEN_KEY}->desktop-polish`);
    assert.ok(p170, "expected Queen -> desktop-polish pulse");
    assert.equal(p170.direction, "queen-to-bee");
    assert.equal(p170.fromKey, SWARM_QUEEN_KEY);
    assert.equal(p170.toKey, "agy:desktop-polish");
    const q2b = parseQuadPath(p170.pathD);
    assert.equal(q2b.x0, topo.queenX);
    assert.equal(q2b.y0, topo.queenY);
    assert.equal(q2b.x1, nodeByKey.get("agy:desktop-polish")!.x);
    assert.equal(q2b.y1, nodeByKey.get("agy:desktop-polish")!.y);

    // Queen -> Bee via swarm(add) & invoke_subagent parentCall
    assert.ok(byId.get(`swarm:call-swarm-add:${SWARM_QUEEN_KEY}->qa-verifier`));
    const pSub = byId.get(`sub:call-sub-rust:${SWARM_QUEEN_KEY}->call-sub-rust`);
    assert.ok(pSub && pSub.toKey === "agy:rust-energy-perf", "invoke_subagent must resolve via parentCall");

    // Bee -> Bee forward (desktop-polish -> qa-verifier) AND reverse (qa-verifier -> desktop-polish) ride same curve in opposite directions!
    const p171 = byId.get("board-seq-171:desktop-polish->qa-verifier");
    const p172 = byId.get("board-seq-172:qa-verifier->desktop-polish");
    assert.ok(p171 && p172, "expected both forward and reverse Bee<->Bee pulses");
    assert.equal(p171.direction, "bee-to-bee");
    assert.equal(p172.direction, "bee-to-bee");
    const fwd = parseQuadPath(p171.pathD);
    const rev = parseQuadPath(p172.pathD);
    assert.equal(fwd.x0, nodeByKey.get("agy:desktop-polish")!.x);
    assert.equal(fwd.x1, nodeByKey.get("agy:qa-verifier")!.x);
    assert.equal(rev.x0, nodeByKey.get("agy:qa-verifier")!.x);
    assert.equal(rev.x1, nodeByKey.get("agy:desktop-polish")!.x);
    assert.equal(fwd.cx, rev.cx, "forward and reverse Bee<->Bee pulses must ride exact same Bezier control point X");
    assert.equal(fwd.cy, rev.cy, "forward and reverse Bee<->Bee pulses must ride exact same Bezier control point Y");

    // Bee -> Queen (@coordinator AND unmentioned general board report)
    const p173 = byId.get(`board-seq-173:desktop-polish->${SWARM_QUEEN_KEY}`);
    const p174 = byId.get(`board-seq-174:swarm-graph-ui->${SWARM_QUEEN_KEY}`);
    assert.ok(p173 && p173.direction === "bee-to-queen");
    assert.ok(p174 && p174.direction === "bee-to-queen");
    const b2q = parseQuadPath(p173.pathD);
    assert.equal(b2q.x0, nodeByKey.get("agy:desktop-polish")!.x);
    assert.equal(b2q.x1, topo.queenX);
    assert.equal(b2q.cx, q2b.cx, "Queen->Bee and Bee->Queen must ride exact same spoke curve");

    // @all fanned out to active working peers ONLY (not idle hrp-ai-dx / gpt-hook-supervisor!)
    const allTargets = topo.messagePulses
      .filter((p) => p.id.startsWith(`board-seq-175:${SWARM_QUEEN_KEY}->@all#`))
      .map((p) => p.toKey);
    assert.deepEqual(
      new Set(allTargets),
      new Set(["agy:mobile-ui-ux", "agy:swarm-graph-ui", "agy:desktop-polish"]),
    );
    assert.equal(
      topo.messagePulses.some((p) => p.fromKey === "agy:hrp-ai-dx" || p.toKey === "agy:hrp-ai-dx"),
      false,
      "unrelated idle hrp-ai-dx must receive zero fake pulses",
    );

    // Appending a new message MUST NOT alter durationSec, delaySec, or pathD of earlier pulses
    const eventsWithNew: ConvEvent[] = [
      ...events,
      {
        id: "e7",
        session: "s-coord",
        ts: t0 + 5000,
        kind: "tool_call",
        call_id: "call-post-176",
        name: "post_message",
        input: { text: "@mobile-ui-ux check iOS WebP" },
      },
    ];
    const topoNext = buildSwarmMeshTopology({
      workers: overview.workers,
      subByKey,
      resolvedNames,
      messageSignals: extractSwarmMessageSignals(eventsWithNew),
    });
    const next171 = topoNext.messagePulses.find((p) => p.id === p171.id);
    assert.ok(next171);
    assert.equal(next171.durationSec, p171.durationSec);
    assert.equal(next171.delaySec, p171.delaySec);
    assert.equal(next171.pathD, p171.pathD);

    // Reactive store wiring via setSwarmMessageSignals + SwarmHiveMapStrip({ agentKey })
    const agentKey = "mac/hc:swarm-coord-test";
    clearSwarmMessageSignalsForTest(agentKey);
    try {
      setSwarmMessageSignals(agentKey, events);
      assert.ok(getSwarmMessageSignals(agentKey).length > 0);
      const html = renderToStaticMarkup(
        createElement(SwarmHiveMapStrip, {
          overview,
          items: subs,
          agentKey,
          defaultShowGraph: true,
          onSelectWorker: () => {},
        }),
      );
      assert.match(html, /data-testid="swarm-spark-layer"/);
      assert.match(html, /data-testid="swarm-message-pulse"/);
      assert.match(html, /data-pulse-from="agy:desktop-polish" data-pulse-to="agy:qa-verifier"/);
      assert.match(html, /data-pulse-from="agy:desktop-polish" data-pulse-to="__queen__"/);
      assert.match(html, /data-pulse-direction="queen-to-bee"/);
      assert.match(html, /data-pulse-direction="bee-to-queen"/);
      assert.match(html, /data-pulse-direction="bee-to-bee"/);
    } finally {
      clearSwarmMessageSignalsForTest(agentKey);
    }
  });

  test("zero WebKit fill-box twitch: always-mounted halo, fixed transformOrigin, separated bob/scale, and SubagentNav/Popover agentKey wiring", () => {
    const css = readFileSync(new URL("../src/styles/swarm-hive-mesh.css", import.meta.url), "utf8");
    const visualsTsx = readFileSync(new URL("../src/components/harnesses/SwarmHiveVisuals.tsx", import.meta.url), "utf8");
    const subNavTsx = readFileSync(new URL("../src/components/SubagentNav.tsx", import.meta.url), "utf8");
    const popoverTsx = readFileSync(new URL("../src/components/InstanceRuntimePopover.tsx", import.meta.url), "utf8");

    assert.doesNotMatch(css, /transform-box:\s*fill-box/, "must never use transform-box: fill-box (causes WebKit SVG bbox twitch)");
    assert.doesNotMatch(css, /swarmGoldSpokeFlow|\.is-flow/, "must remove fake perpetual spoke marching-ants flow");
    assert.match(css, /\.swarm-worker-scale\s*\{/);
    assert.match(css, /\.swarm-graph-worker\.is-hot\s+\.swarm-worker-scale\s*\{[^}]*transform:\s*scale\(/s);
    assert.doesNotMatch(css, /\.swarm-graph-worker\.is-hot\s+\.swarm-worker-bob/, "hover scale must never collide with .swarm-worker-bob animation");
    assert.match(visualsTsx, /transform=\{`translate\(\$\{x\}, \$\{y\}\)`\}/);
    assert.match(visualsTsx, /transform=\{`translate\(\$\{queenX\}, \$\{queenY\}\)`\}/);
    assert.match(css, /\.swarm-worker-halo\s*\{[^}]*transform-origin:\s*0px 0px/s);
    assert.match(css, /\.swarm-queen-halo\s*\{[^}]*transform-origin:\s*0px 0px/s);
    assert.match(subNavTsx, /<SwarmHiveMapStrip[\s\S]*?agentKey=\{agentKey\}/);
    assert.match(popoverTsx, /<SwarmHiveMapStrip[\s\S]*?agentKey=\{agent\.key\}/);

    // Always-mounted `.swarm-worker-halo` even for idle workers!
    const subs = buildImage54Roster();
    const overview = buildSwarmHiveOverview("antigravity", subs, subs.length);
    const html = renderToStaticMarkup(
      createElement(SwarmHiveMapStrip, {
        overview,
        items: subs,
        defaultShowGraph: true,
        onSelectWorker: () => {},
      }),
    );
    const haloMatches = [...html.matchAll(/class="swarm-worker-halo"/g)];
    assert.equal(haloMatches.length, subs.length, "every bee (working & idle) must always mount .swarm-worker-halo");
    const scaleMatches = [...html.matchAll(/class="swarm-worker-scale"/g)];
    assert.equal(scaleMatches.length, subs.length, "every bee must separate .swarm-worker-scale from .swarm-worker-bob");
  });

  test("high-load chaos stress: 500 overlapping board & tool events stay fast, bounded, deduplicated, and NaN-free", () => {
    const subs = buildImage54Roster();
    const overview = buildSwarmHiveOverview("antigravity", subs, subs.length);
    const subByKey = new Map(subs.map((s) => [s.key, s]));
    const roles = subs.map((s) => s.role!);

    const t0 = performance.now();
    const events: ConvEvent[] = [];
    for (let i = 0; i < 250; i += 1) {
      const from = i % 3 === 0 ? "coordinator" : roles[i % roles.length]!;
      const to = roles[(i + 2) % roles.length]!;
      events.push({
        id: `stress-ev-${i}`,
        session: "s-stress",
        ts: 1_700_200_000_000 + i * 100,
        kind: "tool_result",
        call_id: `rb-${i}`,
        name: "read_board",
        output: JSON.stringify({
          messages: [
            // Repeat overlapping sequences to hammer deduplication
            { seq: Math.max(1, i - 1), agent: from, text: `@${to} sync #${i - 1}` },
            { seq: i, agent: from, text: `@${to} sync #${i}` },
          ],
        }),
        is_error: false,
      });
    }

    const signals = extractSwarmMessageSignals(events);
    assert.ok(signals.length > 0 && signals.length <= SWARM_MESSAGE_SIGNAL_MAX_COUNT);
    assert.equal(new Set(signals.map((s) => s.id)).size, signals.length, "all extracted signal IDs must be unique");

    const topo = buildSwarmMeshTopology({
      workers: overview.workers,
      subByKey,
      messageSignals: signals,
    });
    const elapsedMs = performance.now() - t0;

    assert.ok(topo.messagePulses.length > 0 && topo.messagePulses.length <= SWARM_MESH_MAX_VISIBLE_PULSES);
    assert.equal(new Set(topo.messagePulses.map((p) => p.id)).size, topo.messagePulses.length);
    for (const p of topo.messagePulses) {
      assert.notEqual(p.fromKey, p.toKey);
      assert.equal(/NaN|Infinity/.test(p.pathD), false, `invalid pulse path: ${p.pathD}`);
    }
    assert.ok(elapsedMs < 150, `stress extraction + topology must stay fast, took ${elapsedMs.toFixed(1)}ms`);
  });
});
