import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { buildSwarmHiveOverview, type SubSession, type SwarmHiveOverview } from "@herdr-pocket/protocol";
import {
  buildSwarmMeshTopology,
  computeSwarmLabelRect,
  shouldAnimateSwarmMesh,
  SWARM_MESH_WORKER_RING_RADIUS,
  type SwarmPeerSignal,
} from "../src/lib/swarmMeshTopology.ts";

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

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

function makeSub(
  key: string,
  role: string,
  status: SubSession["status"],
  opts?: Partial<SubSession>,
): SubSession {
  return {
    key,
    parent: opts?.parent ?? "agy:queen",
    harness: "antigravity",
    role,
    title: opts?.title ?? role,
    preview: opts?.preview ?? "",
    status,
    steps: opts?.steps ?? 120,
    costUsd: opts?.costUsd ?? 1.25,
    updatedAt: opts?.updatedAt ?? 1_700_000_000_000,
    children: opts?.children ?? 0,
  };
}

function buildImage50EightBeeHive(): { subs: SubSession[]; overview: SwarmHiveOverview } {
  const subs: SubSession[] = [
    makeSub("agy:webhook-watcher", "webhook-watcher", "working", {
      preview: "同步 PR webhook 事件并通知 @repo-arch-anchor 与 @monitor",
      steps: 353,
      costUsd: 46.41,
    }),
    makeSub("agy:repo-arch-anchor", "repo-arch-anchor", "working", {
      preview: "架构评审并交付给 @codex-dev-audit",
      steps: 425,
      costUsd: 46.35,
    }),
    makeSub("agy:codex-dev-audit", "codex-dev-audit", "working", {
      preview: "核心实现完成后移交 @codex-qa-audit 联调验证",
      steps: 567,
      costUsd: 46.22,
    }),
    makeSub("agy:codex-qa-audit", "codex-qa-audit", "working", {
      preview: "核验 @codex-dev-audit 补丁并汇总给 @verifier",
      steps: 425,
      costUsd: 41.11,
    }),
    makeSub("agy:monitor", "monitor", "working", {
      preview: "巡检工蜂进度与 @watchdog-whip 同步异常",
      steps: 745,
      costUsd: 36.86,
    }),
    makeSub("agy:watchdog-whip", "watchdog-whip", "waiting", {
      preview: "纪律督察与停滞巡检",
      steps: 192,
      costUsd: 9.8,
    }),
    makeSub("agy:verifier", "verifier", "working", {
      preview: "端到端验证并向 @project-manager 汇报",
      steps: 288,
      costUsd: 18.4,
    }),
    makeSub("agy:project-manager", "project-manager", "working", {
      preview: "拆解任务并协调各工蜂联调",
      steps: 310,
      costUsd: 22.15,
    }),
  ];
  return { subs, overview: buildSwarmHiveOverview("antigravity", subs, subs.length) };
}

describe("Swarm Hive Peer-to-Peer Mesh Topology & Visuals (image-50)", () => {
  test("extracts real Bee<->Bee peer chords from @mentions, spawns, board signals, and role collaboration", () => {
    const { subs, overview } = buildImage50EightBeeHive();
    const subByKey = new Map(subs.map((s) => [s.key, s]));
    const resolvedNames = resolveDistinctWorkerNameMap(overview.workers, subByKey);

    const extraSignals: SwarmPeerSignal[] = [
      { fromName: "verifier", toName: "codex-dev-audit", text: "Gate 1 verified", active: true },
    ];
    const topology = buildSwarmMeshTopology({
      workers: overview.workers,
      subByKey,
      resolvedNames,
      peerSignals: extraSignals,
    });

    assert.equal(topology.queenEdges.length, 8, "all 8 bees must have Queen<->Bee spokes");
    assert.ok(topology.peerEdges.length >= 8, `expected rich Bee<->Bee mesh edges, got ${topology.peerEdges.length}`);
    assert.ok(topology.activePeerEdgeCount >= 4, `expected active Bee<->Bee chords, got ${topology.activePeerEdgeCount}`);

    // Verify explicit @mentions became high-priority Bee<->Bee peer edges
    const hasPair = (a: string, b: string, reason?: string) =>
      topology.peerEdges.some(
        (e) =>
          ((e.fromKey === a && e.toKey === b) || (e.fromKey === b && e.toKey === a)) &&
          (!reason || e.reason === reason),
      );

    assert.equal(hasPair("agy:webhook-watcher", "agy:repo-arch-anchor", "mention"), true);
    assert.equal(hasPair("agy:webhook-watcher", "agy:monitor", "mention"), true);
    assert.equal(hasPair("agy:codex-dev-audit", "agy:codex-qa-audit", "mention"), true);
    assert.equal(hasPair("agy:verifier", "agy:codex-dev-audit", "mention"), true);

    // Must contain non-ring interior cross-hive curved Bezier chords (not just outer dotted circle)
    const interiorChords = topology.peerEdges.filter((e) => !e.isRingEdge);
    assert.ok(interiorChords.length >= 4, `expected >=4 interior Bee<->Bee cross-chords, got ${interiorChords.length}`);
    for (const edge of [...topology.queenEdges, ...topology.peerEdges]) {
      assert.match(edge.pathD, /^M\s+-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+Q\s+/, `edge ${edge.id} must be a curved Bezier path`);
    }

    // Worker-to-worker spawn linkage (`sub.parent === other.key`) produces explicit spawn peer edge
    const spawnedSubs: SubSession[] = [
      makeSub("agy:author", "dev-author", "working", { preview: "Implement API" }),
      makeSub("agy:helper", "helper-test", "working", { parent: "agy:author", preview: "Verify API" }),
      makeSub("agy:watcher", "monitor", "idle", { preview: "Watch swarm" }),
    ];
    const spawnOverview = buildSwarmHiveOverview("antigravity", spawnedSubs, spawnedSubs.length);
    const spawnTopo = buildSwarmMeshTopology({
      workers: spawnOverview.workers,
      subByKey: new Map(spawnedSubs.map((s) => [s.key, s])),
    });
    assert.ok(
      spawnTopo.peerEdges.some((e) => e.fromKey === "agy:author" && e.toKey === "agy:helper" && e.reason === "spawn"),
      "worker-spawned helper must link directly with a spawn peer edge",
    );

    // SSR markup renders both peer-edge layer, queen-edge layer, honey sparks, and preserves Chinese copy
    const html = renderToStaticMarkup(
      createElement(SwarmHiveMapStrip, {
        overview,
        items: subs,
        defaultShowGraph: true,
        peerSignals: extraSignals,
        onSelectWorker: () => {},
      }),
    );
    assert.match(html, /data-testid="swarm-hive-graph"/);
    assert.match(html, /data-testid="swarm-peer-edge-layer"/);
    assert.match(html, /data-testid="swarm-queen-edge-layer"/);
    assert.match(html, /data-testid="swarm-spark-layer"/);
    assert.match(html, /data-edge-kind="peer"/);
    assert.match(html, /data-edge-kind="queen"/);
    assert.match(html, /条蜂间联调/);
    assert.match(html, /待命 \/ 已完成/);
  });

  test("zero bright-green status colors and strict CSS/UI hygiene in swarm-hive-mesh.css and SwarmHiveVisuals.tsx", () => {
    const css = readFileSync(new URL("../src/styles/swarm-hive-mesh.css", import.meta.url), "utf8");
    const tsx = readFileSync(new URL("../src/components/harnesses/SwarmHiveVisuals.tsx", import.meta.url), "utf8");
    const topoSrc = readFileSync(new URL("../src/lib/swarmMeshTopology.ts", import.meta.url), "utf8");

    const forbiddenGreenPatterns: ReadonlyArray<{ label: string; re: RegExp }> = [
      { label: "Tailwind green-700 #15803d", re: /#15803d/i },
      { label: "Tailwind green-600 #16a34a", re: /#16a34a/i },
      { label: "Tailwind green-500 #22c55e", re: /#22c55e/i },
      { label: "Emerald green #10b981", re: /#10b981/i },
      { label: "RGB bright green", re: /rgba?\(\s*(?:21\s*,\s*128\s*,\s*61|22\s*,\s*163\s*,\s*74|34\s*,\s*197\s*,\s*94)/i },
      { label: "Legacy --mint-text green token", re: /var\(--mint-text\)/i },
    ];

    for (const { label, re } of forbiddenGreenPatterns) {
      assert.doesNotMatch(css, re, `swarm-hive-mesh.css must not use bright green (${label})`);
      assert.doesNotMatch(tsx, re, `SwarmHiveVisuals.tsx must not use bright green (${label})`);
    }

    // Must define cohesive warm honey-amber editorial palette in BOTH light and dark themes
    assert.match(css, /--hive-honey:\s*#d97706/i);
    assert.match(css, /:root\[data-theme="dark"\]\s+\.swarm-roster-panel[\s\S]*?--hive-honey:\s*#f59e0b/i);
    assert.match(css, /\.swarm-roster-panel\s+\.swarm-hive-dot\.status-working/);
    assert.match(css, /\.swarm-roster-panel\s+\.swarm-worker-pulse\.status-working/);
    assert.match(css, /\.swarm-roster-panel\s+\.swarm-graph-mesh-edge\.activity-active-peer/);

    // Repo-wide UI guardrails: zero pure #fff/#000, zero :has(), zero Emoji, zero native form controls
    assert.doesNotMatch(css, /#(?:fff|ffffff|000|000000)\b/i, "swarm-hive-mesh.css must not hardcode #fff/#000");
    assert.doesNotMatch(css, /:has\(/, "swarm-hive-mesh.css must not use :has()");
    assert.doesNotMatch(css, EMOJI_RE, "swarm-hive-mesh.css must not contain Emoji");
    for (const [name, src] of [
      ["SwarmHiveVisuals.tsx", tsx],
      ["swarmMeshTopology.ts", topoSrc],
    ] as const) {
      assert.doesNotMatch(src, EMOJI_RE, `${name} must not contain Emoji`);
      assert.doesNotMatch(src, /<select[\s>]|type=["']checkbox["']|\bwindow\.(?:confirm|alert|prompt)\s*\(/, `${name} must obey ui-component-rules.md`);
    }
  });

  test("zero label clipping bounds across 3, 8, and 14 bees (including bottom monitor and side long labels)", () => {
    const sampleRoles = [
      "webhook-watcher",
      "repo-arch-anchor",
      "codex-dev-audit",
      "codex-qa-audit",
      "monitor",
      "watchdog-whip",
      "verifier",
      "project-manager",
      "mobile-portal-perf",
      "calendar-ux-owner",
      "desktop-polish-ui",
      "swarm-graph-architect",
      "release-shepherd",
      "telemetry-scout",
    ];

    for (const count of [2, 3, 8, 12, 14]) {
      const subs = sampleRoles.slice(0, count).map((role, idx) =>
        makeSub(`agy:w-${idx}`, role, idx % 3 === 2 ? "waiting" : "working"),
      );
      const overview = buildSwarmHiveOverview("antigravity", subs, subs.length);
      const subByKey = new Map(subs.map((s) => [s.key, s]));
      const resolvedNames = resolveDistinctWorkerNameMap(overview.workers, subByKey);

      // Test both direct 14-worker topology math AND the 12-node SVG graph slice
      const topo = buildSwarmMeshTopology({
        workers: overview.workers,
        subByKey,
        resolvedNames,
      });

      assert.equal(topo.nodes.length, count);
      for (const node of topo.nodes) {
        assert.ok(
          Number.isFinite(node.x) && Number.isFinite(node.y) && Number.isFinite(node.labelX) && Number.isFinite(node.labelY),
          `count=${count} node=${node.displayName} must have finite coords`,
        );
        // Bee circle inside viewBox with generous margin
        assert.ok(node.x - 18 >= 0 && node.x + 18 <= topo.width, `count=${count} ${node.displayName} x=${node.x} out of [0, ${topo.width}]`);
        assert.ok(node.y - 18 >= 0 && node.y + 18 <= topo.height, `count=${count} ${node.displayName} y=${node.y} out of [0, ${topo.height}]`);

        // Label bounding box strictly inside viewBox (top, bottom, left, right) respecting radial labelAnchor
        const rect = computeSwarmLabelRect(node);
        assert.ok(
          rect.left >= 7,
          `count=${count} ${node.graphLabel} left edge clips: ${rect.left}`,
        );
        assert.ok(
          rect.right <= topo.width - 7,
          `count=${count} ${node.graphLabel} right edge clips: ${rect.right} > ${topo.width - 7}`,
        );
        assert.ok(rect.top >= 4, `count=${count} ${node.graphLabel} top clips: top=${rect.top}`);
        assert.ok(
          rect.bottom <= topo.height - 8,
          `count=${count} ${node.graphLabel} bottom clips: bottom=${rect.bottom} vs height=${topo.height}`,
        );
      }

      // Verify bottom `monitor` specifically in the 8-bee hive has >= 18px bottom clearance
      if (count === 8) {
        const monitorNode = topo.nodes.find((n) => n.worker.rosterName === "monitor");
        assert.ok(monitorNode, "8-bee hive must contain monitor node");
        assert.ok(
          topo.height - monitorNode.labelY >= 18,
          `monitor label must have >=18px bottom clearance, got ${topo.height - monitorNode.labelY}px`,
        );
      }
    }
  });

  test("BUG-SWARM-MESH-12CJK-COVER-01: 12 long Chinese worker labels have 0 viewBox clips, 0 label collisions, and 0 ring intersections", () => {
    const longChineseRoles = [
      "多语言国际化兼容回归测试",
      "图形渲染与设计一致性审计",
      "动态模型切换缺陷定位",
      "调度与异步并发架构分析",
      "多端发布流程核查",
      "浏览器联调回归验收",
      "文件变更情况交叉复核",
      "系统故障诊断与结果汇总",
      "执行轨迹数据交互链路",
      "数据共享与通信架构重构",
      "全量并发任务性能监控",
      "测试用例回归覆盖率核验",
    ];
    const subs = longChineseRoles.map((role, i) => makeSub(`agy:cjk-${i + 1}`, role, i < 6 ? "working" : "idle"));
    const overview = buildSwarmHiveOverview("antigravity", subs, subs.length);
    const subByKey = new Map(subs.map((s) => [s.key, s]));
    const resolvedNames = resolveDistinctWorkerNameMap(overview.workers, subByKey);

    const topo = buildSwarmMeshTopology({
      workers: overview.workers,
      subByKey,
      resolvedNames,
    });
    assert.equal(topo.nodes.length, 12);
    const rects = topo.nodes.map((node) => computeSwarmLabelRect(node));

    // All 12 graph labels remain distinct after CJK visual-unit truncation
    assert.equal(new Set(topo.nodes.map((n) => n.graphLabel)).size, 12);

    for (let i = 0; i < topo.nodes.length; i += 1) {
      const r = rects[i]!;
      assert.ok(r.left >= 0 && r.right <= topo.width && r.top >= 0 && r.bottom <= topo.height, `node ${i} label clips viewBox`);
      for (let j = i + 1; j < topo.nodes.length; j += 1) {
        const b = rects[j]!;
        const overlaps = r.left < b.right - 0.5 && b.left < r.right - 0.5 && r.top < b.bottom - 0.5 && b.top < r.bottom - 0.5;
        assert.equal(overlaps, false, `CJK label ${i} (${topo.nodes[i]!.graphLabel}) collides with ${j} (${topo.nodes[j]!.graphLabel})`);
      }
      for (let j = 0; j < topo.nodes.length; j += 1) {
        const ringNode = topo.nodes[j]!;
        const dx = Math.max(r.left - ringNode.x, 0, ringNode.x - r.right);
        const dy = Math.max(r.top - ringNode.y, 0, ringNode.y - r.bottom);
        const minDistSq = (SWARM_MESH_WORKER_RING_RADIUS - 0.8) ** 2;
        assert.equal(
          dx * dx + dy * dy < minDistSq,
          false,
          `CJK label ${i} (${topo.nodes[i]!.graphLabel}) intersects ring ${j} (${ringNode.graphLabel})`,
        );
      }
    }
  });

  test("motion pauses deterministically on reduced-motion, hidden document, blurred window, or idle hive (zero CPU drain)", () => {
    assert.equal(
      shouldAnimateSwarmMesh({ workingCount: 3, prefersReducedMotion: false, documentHidden: false, windowFocused: true }),
      true,
    );
    assert.equal(
      shouldAnimateSwarmMesh({ workingCount: 0, prefersReducedMotion: false, documentHidden: false, windowFocused: true }),
      false,
      "idle hive with 0 working bees must pause all motion",
    );
    assert.equal(
      shouldAnimateSwarmMesh({ workingCount: 3, prefersReducedMotion: true, documentHidden: false, windowFocused: true }),
      false,
      "prefers-reduced-motion must pause all motion",
    );
    assert.equal(
      shouldAnimateSwarmMesh({ workingCount: 3, prefersReducedMotion: false, documentHidden: true, windowFocused: true }),
      false,
      "hidden document must pause all motion",
    );
    assert.equal(
      shouldAnimateSwarmMesh({ workingCount: 3, prefersReducedMotion: false, documentHidden: false, windowFocused: false }),
      false,
      "blurred window must pause all motion",
    );

    // Idle hive SSR omits spark layer completely & sets data-motion-paused="true"
    const idleSubs: SubSession[] = [
      makeSub("agy:a", "dev-author", "idle"),
      makeSub("agy:b", "qa-verifier", "done"),
      makeSub("agy:c", "monitor", "idle"),
    ];
    const idleOverview = buildSwarmHiveOverview("antigravity", idleSubs, idleSubs.length);
    const idleHtml = renderToStaticMarkup(
      createElement(SwarmHiveMapStrip, {
        overview: idleOverview,
        items: idleSubs,
        defaultShowGraph: true,
        onSelectWorker: () => {},
      }),
    );
    assert.match(idleHtml, /data-motion-paused="true"/);
    assert.doesNotMatch(idleHtml, /data-testid="swarm-spark-layer"/);
    assert.match(idleHtml, /3 已完成/);

    // CSS pauses every infinite animation in every pause state & prefers-reduced-motion
    const css = readFileSync(new URL("../src/styles/swarm-hive-mesh.css", import.meta.url), "utf8");
    for (const guard of [
      "@media (prefers-reduced-motion: reduce)",
      ".swarm-graph-wrap.is-motion-paused",
      ':root[data-app-focused="false"]',
      ':root[data-window-hidden="1"]',
      ':root[data-window-idle="1"]',
      ":root[data-idle]",
      ":root[data-calm]",
      ":root[data-blurred]",
      ":root[data-user-idle]",
      ".chat-pane-layer.is-hidden",
      ".v3-tab-layer.is-hidden",
    ]) {
      assert.ok(css.includes(guard), `swarm-hive-mesh.css must pause animations under ${guard}`);
    }
  });

  test("extreme adversarial scale (1..20 bees + 200 chaotic peer signals): bounded chords, zero self-loops, zero NaN", () => {
    const t0 = performance.now();
    for (let n = 1; n <= 20; n += 1) {
      const subs = Array.from({ length: n }, (_, i) =>
        makeSub(`agy:stress-${i}`, i % 4 === 0 ? "self" : `bee-${i}-${i % 2 === 0 ? "dev" : "qa"}`, i % 2 === 0 ? "working" : "waiting", {
          preview: i > 0 ? `@bee-${(i - 1)}-${(i - 1) % 2 === 0 ? "dev" : "qa"} handoff @unknown-ghost` : "root",
        }),
      );
      const signals: SwarmPeerSignal[] = Array.from({ length: 200 }, (_, k) => ({
        fromKey: `agy:stress-${k % n}`,
        toKey: `agy:stress-${(k + 3) % n}`,
        text: `sync #${k}`,
        active: k % 2 === 0,
      }));
      const overview = buildSwarmHiveOverview("antigravity", subs, subs.length);
      const topo = buildSwarmMeshTopology({
        workers: overview.workers,
        subByKey: new Map(subs.map((s) => [s.key, s])),
        peerSignals: signals,
      });

      const seenPairs = new Set<string>();
      for (const edge of topo.peerEdges) {
        assert.notEqual(edge.fromKey, edge.toKey, "must never emit self-loop peer edge");
        const pair = edge.fromKey < edge.toKey ? `${edge.fromKey}|${edge.toKey}` : `${edge.toKey}|${edge.fromKey}`;
        assert.equal(seenPairs.has(pair), false, `duplicate peer edge ${pair} for n=${n}`);
        seenPairs.add(pair);
        assert.equal(/NaN|Infinity/.test(edge.pathD), false, `invalid Bezier path for n=${n}: ${edge.pathD}`);
      }
      if (n >= 2) {
        assert.ok(topo.peerEdges.length >= 1, `n=${n} must have at least 1 Bee<->Bee peer edge`);
      } else {
        assert.equal(topo.peerEdges.length, 0, "single bee has 0 peer edges");
      }
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 500, `stress suite across n=1..20 with 200 signals should stay fast, took ${elapsedMs.toFixed(1)}ms`);
  });
});
