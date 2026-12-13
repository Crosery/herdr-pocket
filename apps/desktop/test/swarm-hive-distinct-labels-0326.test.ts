import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { SubSession, SwarmHiveOverview } from "@herdr-pocket/protocol";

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

describe("SwarmHiveVisuals two-pass final-label and truncated SVG graph deduplication", () => {
  test("7 identical self workers on the same model render 7 distinct list labels and 7 distinct truncated SVG graph labels", () => {
    const subs: SubSession[] = Array.from({ length: 7 }, (_, i) => ({
      key: `agy:sub-worker-${i + 1}`,
      harness: "antigravity",
      title: "self",
      model: "gemini-4-neon",
      status: i < 2 ? "working" : "idle",
      updatedAt: 1_700_000_000_000 + i,
    }));

    const overview: SwarmHiveOverview = {
      isSwarmHive: true,
      coordinatorLabel: "蜂王 · Coordinator",
      workingCount: 2,
      totalCount: 7,
      workers: subs.map((s) => ({
        key: s.key,
        rosterName: "self",
        roleLabel: "工蜂",
        status: s.status === "working" ? "working" : "idle",
        headline: "self",
      })),
    };

    const map = resolveDistinctWorkerNameMap(overview.workers, new Map(subs.map((s) => [s.key, s])));
    const displayLabels = [...map.values()].map((v) => v.displayName);
    const graphLabels = [...map.values()].map((v) => v.graphLabel);

    assert.equal(new Set(displayLabels).size, 7, `expected 7 distinct display names, got: ${displayLabels.join(", ")}`);
    assert.equal(new Set(graphLabels).size, 7, `expected 7 distinct SVG graph labels, got: ${graphLabels.join(", ")}`);
    for (let i = 0; i < 7; i += 1) {
      assert.ok(displayLabels[i]!.startsWith(`#${i + 1} `), `ordinal must be prefixed so truncation preserves it: ${displayLabels[i]}`);
      assert.ok(graphLabels[i]!.startsWith(`#${i + 1} `), `SVG graph label must keep prefix ordinal: ${graphLabels[i]}`);
    }

    const html = renderToStaticMarkup(
      createElement(SwarmHiveMapStrip, {
        overview,
        items: subs,
        defaultShowGraph: true,
        onSelectWorker: () => {},
      }),
    );
    const svgNames = [...html.matchAll(/class="swarm-hex-name">([^<]+)</g)].map((m) => m[1]!);
    assert.equal(svgNames.length, 7);
    assert.equal(new Set(svgNames).size, 7, `rendered SVG worker labels collided: ${svgNames.join(", ")}`);
  });

  test("preserves genuine distinct roster names untouched while disambiguating shared long prefixes in SVG graph", () => {
    const subs: SubSession[] = [
      { key: "k1", harness: "antigravity", title: "ui-craft", status: "working", updatedAt: 1 },
      { key: "k2", harness: "antigravity", title: "watchdog", status: "idle", updatedAt: 2 },
      { key: "k3", harness: "antigravity", title: "frontend-builder-alpha", status: "working", updatedAt: 3 },
      { key: "k4", harness: "antigravity", title: "frontend-builder-beta", status: "working", updatedAt: 4 },
    ];
    const overview: SwarmHiveOverview = {
      isSwarmHive: true,
      coordinatorLabel: "蜂王 · Coordinator",
      workingCount: 3,
      totalCount: 4,
      workers: [
        { key: "k1", rosterName: "ui-craft", roleLabel: "架构", status: "working", headline: "" },
        { key: "k2", rosterName: "watchdog", roleLabel: "巡检", status: "idle", headline: "" },
        { key: "k3", rosterName: "frontend-builder-alpha", roleLabel: "工蜂", status: "working", headline: "" },
        { key: "k4", rosterName: "frontend-builder-beta", roleLabel: "工蜂", status: "working", headline: "" },
      ],
    };

    const map = resolveDistinctWorkerNameMap(overview.workers, new Map(subs.map((s) => [s.key, s])));
    assert.equal(map.get("k1")?.displayName, "ui-craft");
    assert.equal(map.get("k1")?.isGenericFallback, false);
    assert.equal(map.get("k2")?.displayName, "watchdog");
    assert.notEqual(map.get("k3")?.graphLabel, map.get("k4")?.graphLabel);
  });

  test("15-worker hive surfaces hidden graph node count while keeping all 15 workers in the roster", () => {
    const subs: SubSession[] = Array.from({ length: 15 }, (_, i) => ({
      key: `agy:w-${i + 1}`,
      harness: "antigravity",
      title: `worker-${i + 1}`,
      status: "working",
      updatedAt: i + 1,
    }));
    const overview: SwarmHiveOverview = {
      isSwarmHive: true,
      coordinatorLabel: "蜂王",
      workingCount: 15,
      totalCount: 15,
      workers: subs.map((s, i) => ({
        key: s.key,
        rosterName: `worker-${i + 1}`,
        roleLabel: "工蜂",
        status: "working",
        headline: "",
      })),
    };
    const html = renderToStaticMarkup(
      createElement(SwarmHiveMapStrip, { overview, items: subs, defaultShowGraph: true, onSelectWorker: () => {} }),
    );
    assert.match(html, /另有 3 名见下方列表/);
  });
});
