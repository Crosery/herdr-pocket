import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as pip from "../src/lib/aiBrowserPip.ts";

const ROUNDS = 2_048;
const EDGES = ["n", "e", "s", "w", "ne", "nw", "se", "sw"] as const;

function randomInt(seed: number) {
  return (min: number, max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return min + Math.floor((seed / 2 ** 32) * (max - min + 1));
  };
}

function inside(box: pip.FloatingPipBox, width: number, height: number) {
  const { x, y, w, h } = box;
  const margin = pip.PIP_MARGIN;
  assert.ok([x, y, w, h].every(Number.isFinite));
  assert.ok(x >= margin && y >= margin && w >= 0 && h >= 0);
  assert.ok(w <= width - margin * 2 && h <= height - margin * 2);
  assert.ok(x + w <= width - margin && y + h <= height - margin);
  // The 22px close target follows the right padding, even on a stopped surface.
  const right = x + w - 9;
  const top = y + 7;
  assert.ok(right - 22 >= x && right <= width && top + 22 <= y + h);
}

test("a dragged long-title pill uses its actual 420px width on pane shrink", () => {
  assert.equal(pip.PIP_MARGIN, 14);
  const collapsed = { collapsed: true };
  const pill = { x: 854, y: 338, w: 420, h: 34 };
  assert.deepEqual(pip.clampFloatingPipBox(pill, 526, 394, collapsed), { ...pill, x: 92 });
  assert.deepEqual(pip.clampFloatingPipBox(pill, 312, 330, collapsed), { x: 14, y: 282, w: 284, h: 34 });
  const auto = pip.clampFloatingPipBox({ x: null, y: null, w: 352, h: 248 }, 272, 330);
  assert.deepEqual(auto, { x: 14, y: 38, w: 244, h: 248 });
});

test("a fractional responsive width keeps the right inset during a west-edge scale preview", () => {
  // At 34% of an 814px pane the browser lays out a fractional border box.
  const w = 276.75;
  const start = pip.clampFloatingPipBox({ x: null, y: 52, w, h: 204 }, 814, 500, { measured: true });
  const next = pip.resizeFloatingPipBox(start, "w", 600, 0, 814, 500, false);
  const left = 814 - pip.PIP_MARGIN - w;
  const right = left + (next.x - start.x) + w * (next.w / start.w);
  assert.equal(right, 814 - pip.PIP_MARGIN);
  assert.equal(start.w, w);
  assert.equal(next.w, 264);
});

test("2,048 seeded viewports, drags, resizes on all eight edges, rotation, collapse and shrink", () => {
  const rand = randomInt(0x0332c1a0);
  for (let i = 0; i < ROUNDS; i++) {
    const width = rand(320, 3840);
    const height = rand(174, 2160);
    const portrait = Boolean(i & 1);
    const anchor = pip.clampFloatingPipBox({
      x: null, y: null, w: portrait ? 224 : 352, h: portrait ? 400 : 248,
    }, width, height, { portrait });
    inside(anchor, width, height);
    assert.equal(anchor.x + anchor.w, width - pip.PIP_MARGIN);
    const moved = pip.clampFloatingPipBox({
      ...anchor, x: anchor.x + rand(-5000, 5000), y: anchor.y + rand(-5000, 5000),
    }, width, height, { portrait });
    inside(moved, width, height);
    const edge = EDGES[i % EDGES.length]!;
    const resized = pip.resizeFloatingPipBox(moved, edge, rand(-5000, 5000), rand(-5000, 5000), width, height, portrait);
    inside(resized, width, height);
    if (edge.includes("w")) assert.equal(resized.x + resized.w, moved.x + moved.w);
    else assert.equal(resized.x, moved.x);
    if (edge.includes("n")) assert.equal(resized.y + resized.h, moved.y + moved.h);
    else assert.equal(resized.y, moved.y);
    if (!edge.includes("w") && !edge.includes("e")) assert.equal(resized.w, moved.w);
    if (!edge.includes("n") && !edge.includes("s")) assert.equal(resized.h, moved.h);
    const smallW = rand(120, width) + 0.5;
    const smallH = rand(90, height) + 0.25;
    const rotated = pip.clampFloatingPipBox(resized, smallW, smallH, { portrait: !portrait });
    inside(rotated, smallW, smallH);
    assert.deepEqual(pip.clampFloatingPipBox(rotated, smallW, smallH, { portrait: !portrait }), rotated);
    inside(pip.clampFloatingPipBox({ ...rotated, w: rand(220, 420), h: 38 }, smallW, smallH, { collapsed: true }), smallW, smallH);
  }
});

test("non-finite input and panes smaller than both margins never produce invalid geometry", () => {
  for (const n of [NaN, Infinity, -Infinity, Number.MAX_VALUE, -10, 0, 1, 13, 14, 27, 28, 29]) {
    for (const size of [n, 320]) {
      const box = pip.clampFloatingPipBox({ x: n, y: n, w: n, h: n }, size, size);
      const limit = Number.isFinite(size) ? Math.max(0, size) : 0;
      assert.ok(Object.values(box).every((v) => Number.isFinite(v) && v >= 0));
      assert.ok(box.x + box.w <= limit && box.y + box.h <= limit);
    }
  }
});

test("a burst queues one frame, uses the last sample and cancels outstanding work on teardown", () => {
  let scheduled = 0;
  const pending = new Map<number, FrameRequestCallback>();
  const draws: number[][] = [];
  const preview = pip.createPipPreview((x, y) => draws.push([x, y]), {
    requestAnimationFrame(fn) { pending.set(scheduled, fn); return scheduled++; },
    cancelAnimationFrame(id) { pending.delete(id); },
  });
  for (let i = 0; i < 100_000; i++) preview.move(i, -i);
  assert.equal(scheduled, 1);
  assert.deepEqual(draws, []);
  const queued = pending.get(0)!;
  pending.delete(0);
  queued(0);
  assert.deepEqual(draws, [[99_999, -99_999]]);
  preview.move(12, 14);
  assert.equal(scheduled, 2);
  preview.cancel();
  assert.equal(pending.size, 0);
  assert.equal(draws.length, 1);
});

test("assistant and terminal identities stay separate through 2,048 host, key and ownership changes", () => {
  const rand = randomInt(0xace5c0de);
  for (let i = 0; i < ROUNDS; i++) {
    const hostId = `host-${rand(0, 12)}`;
    const key = `t${rand(1, 999)}`;
    const assistant = ["__assistant__", `${hostId}/__assistant__`, `${hostId}/hc:__assistant__`][i % 3]!;
    const terminal = `${hostId}/hc:${key}`;
    const ownership = ["agentWorking", "agentHandoff", "user", "stoppedByPerson"][i % 4]!;
    const portalItems = [
      { hostId, id: "cu", agentKey: assistant, computerUse: { sessionId: "cu", ownership } },
      { hostId, id: "browser", agentKey: assistant, aiBrowserSpaceId: "space", aiBrowserOwnership: "agentHandoff" },
      { hostId, id: "local", agentKey: key, aiBrowserSpaceId: "local", aiBrowserOwnership: "agentWorking" },
      { hostId: "other", id: "remote", agentKey: key, aiBrowserSpaceId: "remote", aiBrowserOwnership: "agentWorking" },
    ];
    const selected = (agentKey: string, strictScopeOnly: boolean) => pip.selectFloatingAiBrowserItems({
      portalItems, activeAgentKeys: [agentKey], strictScopeOnly,
    }).items.map((it) => it.id).sort();
    assert.deepEqual(selected(terminal, false), ["local"]);
    assert.deepEqual(selected("__assistant__", true), ["browser", "cu"]);
    assert.deepEqual(selected(`${hostId}/hc:__assistant__`, true), ["browser", "cu"]);
  }
});

test("the assistant provides the positioning context and the corner handle clears the close target", () => {
  const css = readFileSync(new URL("../src/styles/ai-browser-pip.css", import.meta.url), "utf8");
  assert.match(css, /\.v3-assistant-stage\s*\{[^}]*position:\s*relative/);
  assert.match(css, /\.aib-pip\s*\{[^}]*max-width:\s*calc\(100% - 28px\)/);
  assert.match(css, /\.aib-pip\s*\{[^}]*contain:\s*layout style/);
  const corner = css.match(/\.aib-pip-resize-ne\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.ok(Number(/width:\s*(\d+)px/.exec(corner)?.[1]) <= 8);
});

test("a resize survives a stale start box, vanishing parent and non-finite pointer samples", () => {
  for (const edge of EDGES) {
    for (const parent of [NaN, Infinity, -1, 0, 13, 23, 29, 112, 290.5, 320, 8192]) {
      const result = pip.resizeFloatingPipBox({ x: 1250, y: 760, w: 620, h: 500 }, edge, NaN, Infinity, parent, parent, false);
      const limit = Number.isFinite(parent) ? Math.max(0, parent) : 0;
      assert.ok(Object.values(result).every((value) => Number.isFinite(value) && value >= 0));
      assert.ok(result.x + result.w <= limit && result.y + result.h <= limit);
    }
  }
});

test("multi-window controls wrap before the close button can overflow a narrow title bar", () => {
  const css = readFileSync(new URL("../src/styles/ai-browser-pip.css", import.meta.url), "utf8");
  const controls = css.match(/\.aib-pip-head > \.aib-pip-actions\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(controls, /justify-content:\s*flex-end/);
  assert.match(controls, /flex-wrap:\s*wrap-reverse/);
});

test("the left handles also yield the button gutter in a 52px split", () => {
  const box = pip.clampFloatingPipBox({ x: null, y: null, w: 224, h: 400 }, 52, 450, { portrait: true });
  assert.equal(box.w, 22 + 2, "a full icon plus both borders fits exactly");
  const css = readFileSync(new URL("../src/styles/ai-browser-pip.css", import.meta.url), "utf8");
  for (const edge of ["nw", "w", "ne", "e"]) {
    const group = new RegExp(`\\.aib-pip-resize-${edge}\\b[^{}]*\\{[^}]*max-width:\\s*var\\(--pip-head-inset\\)`);
    assert.match(css, group);
  }
});

test("a pin or stale terminal leaf cannot bypass a dedicated assistant scope", () => {
  const terminal = "host-a/hc:t1";
  const portalItems = ["__assistant__", "host-a/__assistant__", "host-a/hc:__assistant__", terminal].map((agentKey, i) => ({
    hostId: "host-a", id: `portal-${i}`, agentKey,
    computerUse: { sessionId: `s-${i}`, ownership: "agentHandoff" },
  }));
  const pinnedIds = new Set(portalItems.map((item) => item.id));
  const workspace = { portalItems, visibleLeaves: [{ content: { kind: "agent", agentKey: terminal } }] };
  const dedicated = { ...workspace, strictScopeOnly: true, activeAgentKeys: ["__assistant__"] };
  const ids = (input: pip.SelectFloatingAiBrowserInput) => pip.selectFloatingAiBrowserItems(input).items.map((item) => item.id);
  assert.deepEqual(ids({ ...workspace, pinnedIds }), ["portal-3"]);
  assert.deepEqual(ids(dedicated), ["portal-0", "portal-1", "portal-2"]);
  assert.deepEqual(ids({ ...dedicated, pinnedIds }), ["portal-0", "portal-1", "portal-2"]);
  assert.deepEqual(ids({ ...dedicated, pinnedIds, activeAgentKeys: [] }), []);
  assert.deepEqual(ids({ ...dedicated, pinnedIds, activeAgentKeys: ["host-b/__assistant__"] }), []);
});
