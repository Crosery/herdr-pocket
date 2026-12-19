#!/usr/bin/env node
/**
 * Real-Chromium AI Browser Multi-Action Chain & Game/Canvas Input Benchmark (`B01`–`B07`).
 *
 * Boots an ephemeral-port local HTTP harness (`<canvas>` keyboard/mouse/drag telemetry recorder +
 * interactive DOM controls) and drives real headless Chromium via `AiBrowserEngine` / `CdpSession`.
 *
 * Benchmarks:
 *   B01: Continuous `W/A/S/D` & `Shift+W` `holdMs` on unfocused `<canvas>` (auto-focus + `autoRepeat` + hold duration fidelity)
 *   B02: 8-step `batch` (`key_down`, `press holdMs`, `drag`, `key_up`, `click`, `wait durationMs`, `press`, `screenshotAfter: true`)
 *        vs 8+1 individual RPCs (exact wall-clock ms speedup & RPC reduction)
 *   B03: `wait` with `durationMs` precision (never 10s fallback)
 *   B04: Mid-batch error stuck-key/mouse `finally` cleanup (0 stuck inputs)
 *   B05: `norm1000` + `visualDiffAfter` + `screenshotAfter` single-RPC round-trip
 *   B06: Numeric-string coercion + `repeat` burst timing
 *   B07: Mixed multi-op chain (`mouse_move`, `mouse_down`, `mouse_up`, `dblclick`, `scroll`, `fill`, `select`, `verify`)
 *
 * Usage:
 *   node scripts/verify/bench-browser-action-chain.mjs
 */
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

import "./workspace-resolve-hook.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: PROTO_URL, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") return { url: UPDATE_URL, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { AiBrowserEngine } = await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/aiBrowserEngine.ts")).href
);
const { KEY_HOLD_REPEAT_INTERVAL_MS } = await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/portal/cdpBrowser.ts")).href
);

const VIEWPORT_W = 1280;
const VIEWPORT_H = 720;
const B01_HOLD_MS = 350;
const B02_PRESS_HOLD_MS = 160;
const B02_DRAG_DURATION_MS = 120;
const B02_WAIT_MS = 80;
const B03_WAIT_MS = 180;
const B03_MAX_WALL_MS = 1_200;
const B06_HOLD_MS = 200;
const B06_REPEAT_COUNT = 3;
const B06_REPEAT_INTERVAL_MS = 45;

const HARNESS_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Herdr Browser Action Chain Arena</title>
  <style>
    html, body { margin: 0; padding: 0; background: #101622; color: #f4f7fb; font-family: system-ui, sans-serif; height: 2200px; }
    #arena { display: block; width: 900px; height: 420px; border: 2px solid #e11d48; margin: 16px auto; background: #182234; }
    #controls { width: 900px; margin: 12px auto; display: flex; gap: 12px; align-items: center; }
    button, input, select { font-size: 14px; padding: 8px 12px; }
    #status { width: 900px; margin: 8px auto; font-family: monospace; font-size: 13px; }
  </style>
</head>
<body>
  <canvas id="arena" width="900" height="420"></canvas>
  <div id="controls">
    <button id="action-btn" type="button">Action</button>
    <input id="note-input" type="text" value="initial" />
    <select id="mode-select">
      <option value="alpha">Alpha</option>
      <option value="beta">Beta</option>
      <option value="gamma">Gamma</option>
    </select>
    <span id="badge">READY</span>
  </div>
  <div id="status">idle</div>
  <script>
    const canvas = document.getElementById('arena');
    const ctx = canvas.getContext('2d');
    const state = {
      px: 450,
      py: 210,
      hue: 210,
      keyDowns: [],
      keyUps: [],
      heldKeys: new Set(),
      heldButtons: new Set(),
      repeatCountByKey: {},
      holdDurationsByKey: {},
      downAtByKey: {},
      mouseDowns: 0,
      mouseMoves: 0,
      mouseUps: 0,
      clicks: 0,
      dblclicks: 0,
      wheels: 0,
      focusTagOnKeyDown: [],
    };
    window.__arenaState = state;
    window.__resetArena = function() {
      state.px = 450;
      state.py = 210;
      state.hue = 210;
      state.keyDowns = [];
      state.keyUps = [];
      state.heldKeys = new Set();
      state.heldButtons = new Set();
      state.repeatCountByKey = {};
      state.holdDurationsByKey = {};
      state.downAtByKey = {};
      state.mouseDowns = 0;
      state.mouseMoves = 0;
      state.mouseUps = 0;
      state.clicks = 0;
      state.dblclicks = 0;
      state.wheels = 0;
      state.focusTagOnKeyDown = [];
      if (document.activeElement && document.activeElement !== document.body) {
        document.activeElement.blur();
      }
      render();
      return true;
    };
    function render() {
      ctx.fillStyle = 'hsl(' + (state.hue % 360) + ', 45%, 18%)';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = 'hsl(' + ((state.hue + 140) % 360) + ', 82%, 58%)';
      ctx.fillRect(state.px - 45, state.py - 45, 90, 90);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 20px monospace';
      ctx.fillText('POS ' + Math.round(state.px) + ',' + Math.round(state.py) + ' HELD:' + Array.from(state.heldKeys).join('+'), 24, 42);
    }
    render();

    window.addEventListener('keydown', (e) => {
      const k = e.key.toLowerCase();
      state.focusTagOnKeyDown.push(document.activeElement ? document.activeElement.tagName : 'NONE');
      state.keyDowns.push({ key: e.key, code: e.code, repeat: Boolean(e.repeat), shift: Boolean(e.shiftKey), t: performance.now() });
      state.heldKeys.add(k);
      if (e.repeat) {
        state.repeatCountByKey[k] = (state.repeatCountByKey[k] || 0) + 1;
      } else if (state.downAtByKey[k] === undefined) {
        state.downAtByKey[k] = performance.now();
      }
      const step = e.shiftKey ? 24 : 12;
      if (k === 'w') state.py = Math.max(50, state.py - step);
      if (k === 's') state.py = Math.min(370, state.py + step);
      if (k === 'a') state.px = Math.max(50, state.px - step);
      if (k === 'd') state.px = Math.min(850, state.px + step);
      state.hue += 19;
      render();
    });

    window.addEventListener('keyup', (e) => {
      const k = e.key.toLowerCase();
      state.keyUps.push({ key: e.key, code: e.code, shift: Boolean(e.shiftKey), t: performance.now() });
      state.heldKeys.delete(k);
      if (state.downAtByKey[k] !== undefined) {
        const dur = performance.now() - state.downAtByKey[k];
        state.holdDurationsByKey[k] = (state.holdDurationsByKey[k] || 0) + dur;
        delete state.downAtByKey[k];
      }
      render();
    });

    window.addEventListener('mousedown', (e) => {
      state.mouseDowns += 1;
      state.heldButtons.add(e.button);
      state.hue += 29;
      render();
    });
    window.addEventListener('mousemove', () => {
      state.mouseMoves += 1;
    });
    window.addEventListener('mouseup', (e) => {
      state.mouseUps += 1;
      state.heldButtons.delete(e.button);
      state.hue += 17;
      render();
    });
    window.addEventListener('click', (e) => {
      state.clicks += 1;
      state.px = Math.max(50, Math.min(850, e.clientX - canvas.getBoundingClientRect().left));
      state.py = Math.max(50, Math.min(370, e.clientY - canvas.getBoundingClientRect().top));
      state.hue += 53;
      render();
    });
    window.addEventListener('dblclick', () => {
      state.dblclicks += 1;
      document.getElementById('badge').textContent = 'DBLCLICKED';
    });
    window.addEventListener('wheel', () => {
      state.wheels += 1;
    }, { passive: true });
    document.getElementById('action-btn').addEventListener('click', () => {
      document.getElementById('status').textContent = 'clicked:' + state.clicks;
    });
    document.getElementById('mode-select').addEventListener('change', (e) => {
      document.getElementById('badge').textContent = 'MODE:' + e.target.value;
    });
    window.__snapshotArena = function() {
      return {
        px: state.px,
        py: state.py,
        keyDownCount: state.keyDowns.length,
        keyUpCount: state.keyUps.length,
        keyDowns: state.keyDowns,
        keyUps: state.keyUps,
        heldKeys: Array.from(state.heldKeys),
        heldButtons: Array.from(state.heldButtons),
        repeatCountByKey: state.repeatCountByKey,
        holdDurationsByKey: state.holdDurationsByKey,
        mouseDowns: state.mouseDowns,
        mouseMoves: state.mouseMoves,
        mouseUps: state.mouseUps,
        clicks: state.clicks,
        dblclicks: state.dblclicks,
        wheels: state.wheels,
        focusTagOnKeyDown: state.focusTagOnKeyDown,
        inputVal: document.getElementById('note-input').value,
        selectVal: document.getElementById('mode-select').value,
        badge: document.getElementById('badge').textContent,
        scrollY: window.scrollY,
      };
    };
  </script>
</body>
</html>`;

async function startHarnessServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(HARNESS_HTML);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind ephemeral port");
  return { server, url: `http://127.0.0.1:${addr.port}/arena` };
}

function assertCond(cond, msg) {
  if (!cond) throw new Error(msg);
}

const tempProfileDir = mkdtempSync(path.join(tmpdir(), "hp-bench-chain-"));
const { server, url } = await startHarnessServer();
const engine = new AiBrowserEngine({ profileRoot: tempProfileDir });
const results = [];
let b02Metrics = null;

async function runCase(id, title, fn) {
  const t0 = performance.now();
  try {
    const detail = await fn();
    const ms = Math.round(performance.now() - t0);
    results.push({ id, title, pass: true, ms, detail });
  } catch (err) {
    const ms = Math.round(performance.now() - t0);
    results.push({ id, title, pass: false, ms, detail: err instanceof Error ? err.message : String(err) });
  }
}

try {
  const opened = await engine.act({
    op: "open",
    url,
    actor: "agent",
    agentKey: "bench-chain",
    profileMode: "ephemeral",
    viewport: { width: VIEWPORT_W, height: VIEWPORT_H, dpr: 1 },
  });
  assertCond(opened.ok, `failed to open harness page: ${opened.note ?? opened.code}`);
  const spaceId = opened.spaceId;

  const resetArena = async () => {
    await engine.act({ spaceId, op: "eval", expression: "window.__resetArena()", actor: "agent", agentKey: "bench-chain" });
  };
  const readArena = async () => {
    const r = await engine.act({
      spaceId,
      op: "eval",
      readOnly: true,
      expression: "window.__snapshotArena()",
      actor: "agent",
      agentKey: "bench-chain",
    });
    return r.value;
  };

  // B01: Continuous W/A/S/D & Shift+W holdMs on unfocused canvas
  await runCase("B01", "Canvas auto-focus + Shift+W continuous autoRepeat hold fidelity", async () => {
    await resetArena();
    const t0 = performance.now();
    const res = await engine.act({
      spaceId,
      op: "press",
      keys: ["Shift", "w"],
      holdMs: B01_HOLD_MS,
      actor: "agent",
      agentKey: "bench-chain",
    });
    const wallMs = Math.round(performance.now() - t0);
    assertCond(res.ok, "press Shift+w failed");
    const st = await readArena();
    const wRepeats = st.repeatCountByKey?.w ?? 0;
    const wHoldMs = Math.round(st.holdDurationsByKey?.w ?? 0);
    const minExpectedRepeats = Math.max(2, Math.floor(B01_HOLD_MS / KEY_HOLD_REPEAT_INTERVAL_MS) - 3);
    assertCond(st.focusTagOnKeyDown.includes("CANVAS"), `expected CANVAS focus on keydown, got ${JSON.stringify(st.focusTagOnKeyDown)}`);
    assertCond(wRepeats >= minExpectedRepeats, `expected >= ${minExpectedRepeats} autoRepeat ticks for w, got ${wRepeats}`);
    assertCond(wHoldMs >= B01_HOLD_MS - 60, `expected held duration >= ${B01_HOLD_MS - 60}ms, got ${wHoldMs}ms`);
    assertCond(st.heldKeys.length === 0, `stuck keys remained: ${JSON.stringify(st.heldKeys)}`);
    assertCond(st.keyDowns.some((k) => k.code === "KeyW" && k.shift === true), "expected KeyW with shift=true");
    return `wall=${wallMs}ms hold=${wHoldMs}ms autoRepeats=${wRepeats} focus=CANVAS stuck=0`;
  });

  // B02: 8-step batch (+ screenshotAfter) vs 8+1 individual RPCs head-to-head
  await runCase("B02", "8-step batch (+screenshotAfter) vs 9 individual RPCs head-to-head", async () => {
    // Baseline: 8 individual action RPCs + 1 screenshot RPC = 9 RPCs
    await resetArena();
    const tSingle0 = performance.now();
    const singleSteps = [
      { op: "key_down", key: "Shift" },
      { op: "press", key: "w", holdMs: B02_PRESS_HOLD_MS },
      { op: "drag", x: 400, y: 400, toX: 650, toY: 400, coordSpace: "norm1000", steps: 10, durationMs: B02_DRAG_DURATION_MS, button: "right" },
      { op: "key_up", key: "Shift" },
      { op: "click", x: 500, y: 350, coordSpace: "norm1000" },
      { op: "wait", durationMs: B02_WAIT_MS },
      { op: "press", key: "d" },
      { op: "mouse_move", x: 520, y: 360, coordSpace: "norm1000" },
    ];
    for (const step of singleSteps) {
      const r = await engine.act({ spaceId, actor: "agent", agentKey: "bench-chain", ...step });
      assertCond(r.ok, `single step ${step.op} failed: ${r.note ?? r.code}`);
    }
    const singleShot = await engine.act({
      spaceId,
      op: "screenshot",
      format: "jpeg",
      quality: 72,
      actor: "agent",
      agentKey: "bench-chain",
    });
    const singleWallMs = Math.round(performance.now() - tSingle0);
    assertCond(singleShot.ok && Boolean(singleShot.screenshotBase64), "single screenshot failed");
    const singleRpcCount = singleSteps.length + 1;

    // 1-shot batch: 1 RPC for all 8 actions + final JPEG screenshot
    await resetArena();
    const tBatch0 = performance.now();
    const batchRes = await engine.act({
      spaceId,
      op: "batch",
      actions: singleSteps,
      screenshotAfter: true,
      actor: "agent",
      agentKey: "bench-chain",
    });
    const batchWallMs = Math.round(performance.now() - tBatch0);
    assertCond(batchRes.ok, `batch failed: ${batchRes.note ?? batchRes.code}`);
    assertCond(batchRes.batchResults?.length === singleSteps.length, `expected ${singleSteps.length} receipts`);
    assertCond(batchRes.screenshotBase64?.startsWith("/9j/"), "expected JPEG screenshotBase64 in same batch RPC");

    const st = await readArena();
    assertCond(st.heldKeys.length === 0 && st.heldButtons.length === 0, "expected 0 stuck inputs after batch");
    const fixedInputMs = B02_PRESS_HOLD_MS + B02_DRAG_DURATION_MS + B02_WAIT_MS;
    const singleOverheadMs = Math.max(1, singleWallMs - fixedInputMs);
    const batchOverheadMs = Math.max(1, batchWallMs - fixedInputMs);
    const speedup = Number((singleWallMs / Math.max(1, batchWallMs)).toFixed(2));
    const overheadReductionPct = Math.round(((singleOverheadMs - batchOverheadMs) / singleOverheadMs) * 100);
    b02Metrics = {
      singleRpcCount,
      batchRpcCount: 1,
      singleWallMs,
      batchWallMs,
      fixedInputMs,
      singleOverheadMs,
      batchOverheadMs,
      speedup,
      overheadReductionPct,
      jpegChars: batchRes.screenshotBase64.length,
    };
    return `1-shot=${batchWallMs}ms (1 RPC) vs individual=${singleWallMs}ms (${singleRpcCount} RPCs), speedup=${speedup}x, overhead=${batchOverheadMs}ms vs ${singleOverheadMs}ms (-${overheadReductionPct}%), jpeg=${batchRes.screenshotBase64.length}ch`;
  });

  // B03: wait with durationMs precision (never 10s!)
  await runCase("B03", "wait durationMs precision (never 10s default fallback)", async () => {
    const t0 = performance.now();
    const r = await engine.act({
      spaceId,
      op: "wait",
      durationMs: B03_WAIT_MS,
      actor: "agent",
      agentKey: "bench-chain",
    });
    const wallMs = Math.round(performance.now() - t0);
    assertCond(r.ok, "wait failed");
    assertCond(
      wallMs >= B03_WAIT_MS - 30 && wallMs <= B03_MAX_WALL_MS,
      `expected wait(${B03_WAIT_MS}ms) within [${B03_WAIT_MS - 30}..${B03_MAX_WALL_MS}]ms, got ${wallMs}ms`,
    );
    return `requested=${B03_WAIT_MS}ms actual=${wallMs}ms`;
  });

  // B04: Mid-batch error stuck-key/mouse finally cleanup (0 stuck inputs)
  await runCase("B04", "Mid-batch error stuck-key & mouse finally cleanup", async () => {
    await resetArena();
    const res = await engine.act({
      spaceId,
      op: "batch",
      stopOnError: true,
      actor: "agent",
      agentKey: "bench-chain",
      actions: [
        { op: "key_down", key: "Shift" },
        { op: "key_down", key: "w" },
        { op: "mouse_down", x: 500, y: 350, coordSpace: "norm1000", button: "right" },
        { op: "click", target: "#non-existent-mid-batch-selector" },
        { op: "key_up", key: "w" },
      ],
    });
    assertCond(res.ok === false, "expected mid-batch failure");
    const st = await readArena();
    assertCond(st.heldKeys.length === 0, `stuck keys after error: ${JSON.stringify(st.heldKeys)}`);
    assertCond(st.heldButtons.length === 0, `stuck mouse buttons after error: ${JSON.stringify(st.heldButtons)}`);
    assertCond(st.keyUpCount >= 2, `expected >= 2 keyups dispatched by finally, got ${st.keyUpCount}`);
    assertCond(st.mouseUps >= 1, `expected >= 1 mouseup dispatched by finally, got ${st.mouseUps}`);
    return `heldKeys=0 heldButtons=0 cleanupKeyUps=${st.keyUpCount} cleanupMouseUps=${st.mouseUps}`;
  });

  // B05: norm1000 + visualDiffAfter + screenshotAfter single-RPC round-trip
  await runCase("B05", "norm1000 + visualDiffAfter + screenshotAfter single-RPC round-trip", async () => {
    await resetArena();
    const res = await engine.act({
      spaceId,
      op: "batch",
      coordSpace: "norm1000",
      visualDiffAfter: true,
      screenshotAfter: true,
      actor: "agent",
      agentKey: "bench-chain",
      actions: [
        { op: "click", x: 350, y: 300 },
        { op: "drag", x: 350, y: 300, toX: 650, toY: 300, steps: 8, durationMs: 60 },
      ],
    });
    assertCond(res.ok, `B05 failed: ${res.note ?? res.code}`);
    assertCond(res.visualDiff?.changed === true, `expected visualDiff.changed=true, got ${JSON.stringify(res.visualDiff)}`);
    assertCond((res.visualDiff?.changedRatio ?? 0) > 0, "expected changedRatio > 0");
    assertCond(res.screenshotBase64?.startsWith("/9j/"), "expected JPEG screenshotBase64");
    return `changed=${res.visualDiff.changed} ratio=${res.visualDiff.changedRatio} jpeg=${res.screenshotBase64.length}ch`;
  });

  // B06: Numeric-string coercion + repeat burst timing
  await runCase("B06", "Numeric-string coercion (holdMs/durationMs/coords) + repeat burst timing", async () => {
    await resetArena();
    const t0 = performance.now();
    const res = await engine.act({
      spaceId,
      op: "batch",
      coordSpace: "norm1000",
      actor: "agent",
      agentKey: "bench-chain",
      actions: [
        { op: "press", key: "w", holdMs: String(B06_HOLD_MS) },
        { op: "press", key: "a", repeat: String(B06_REPEAT_COUNT), intervalMs: String(B06_REPEAT_INTERVAL_MS) },
        { op: "click", x: "500", y: "350" },
        { op: "wait", durationMs: "60" },
      ],
    });
    const wallMs = Math.round(performance.now() - t0);
    assertCond(res.ok, `B06 failed: ${res.note ?? res.code}`);
    assertCond(res.batchResults?.length === 1 + B06_REPEAT_COUNT + 1 + 1, `unexpected expanded receipt count: ${res.batchResults?.length}`);
    const st = await readArena();
    const wHoldMs = Math.round(st.holdDurationsByKey?.w ?? 0);
    const aPresses = st.keyDowns.filter((k) => k.key.toLowerCase() === "a" && !k.repeat).length;
    assertCond(wHoldMs >= B06_HOLD_MS - 60, `numeric-string holdMs dropped! actual=${wHoldMs}ms`);
    assertCond(aPresses === B06_REPEAT_COUNT, `expected ${B06_REPEAT_COUNT} 'a' presses, got ${aPresses}`);
    const minBurstMs = B06_HOLD_MS + (B06_REPEAT_COUNT - 1) * B06_REPEAT_INTERVAL_MS + 40;
    assertCond(wallMs >= minBurstMs - 50, `expected burst wall >= ${minBurstMs - 50}ms, got ${wallMs}ms`);
    return `wall=${wallMs}ms wHold=${wHoldMs}ms aBurst=${aPresses} receipts=${res.batchResults.length}`;
  });

  // B07: Mixed multi-op chain (mouse_move, mouse_down, mouse_up, dblclick, scroll, fill, select, verify)
  await runCase("B07", "Mixed multi-op chain (mouse/dblclick/scroll/fill/select/verify)", async () => {
    await resetArena();
    const res = await engine.act({
      spaceId,
      op: "batch",
      actor: "agent",
      agentKey: "bench-chain",
      actions: [
        { op: "mouse_move", x: 300, y: 200 },
        { op: "mouse_down", x: 300, y: 200, button: "left" },
        { op: "mouse_up", x: 300, y: 200, button: "left" },
        { op: "dblclick", x: 400, y: 250 },
        { op: "scroll", deltaY: 320 },
        { op: "fill", target: "#note-input", value: "chain-ok-v0343" },
        { op: "select", target: "#mode-select", value: "gamma" },
        { op: "verify", expect: { textIncludes: "MODE:gamma" } },
      ],
    });
    assertCond(res.ok, `B07 failed: ${res.note ?? res.code}`);
    assertCond(res.verified?.satisfied === true, `verify did not pass: ${JSON.stringify(res.verified)}`);
    const st = await readArena();
    assertCond(st.mouseDowns >= 1 && st.mouseUps >= 1, "mouse down/up missing");
    assertCond(st.dblclicks >= 1, "dblclick missing");
    assertCond(st.wheels >= 1 || st.scrollY > 0, "scroll missing");
    assertCond(st.inputVal === "chain-ok-v0343", `unexpected input value: ${st.inputVal}`);
    assertCond(st.selectVal === "gamma", `unexpected select value: ${st.selectVal}`);
    return `steps=${res.batchResults.length} dblclicks=${st.dblclicks} scrollY=${st.scrollY} input=${st.inputVal} select=${st.selectVal}`;
  });
} finally {
  try {
    await Promise.resolve(engine.shutdown());
  } catch {
    // ignore cleanup errors
  }
  await new Promise((resolve) => server.close(() => resolve(undefined)));
  try {
    rmSync(tempProfileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Chrome may still flush lockfiles briefly on macOS shutdown; OS temp dir cleans up.
  }
}

console.log("\n=== AI Browser Action Chain & Game Input Benchmark (Real Chromium) ===");
for (const r of results) {
  const icon = r.pass ? "PASS" : "FAIL";
  console.log(`[${icon}] ${r.id} | ${r.title} | ${r.ms}ms | ${r.detail}`);
}

if (b02Metrics) {
  console.log("\n=== B02 Head-to-Head: 1-Action-per-RPC vs 1-Shot Batch (+screenshotAfter) ===");
  console.log("| Mode | RPCs | Wall-Clock (ms) | Non-Input Overhead (ms) | Screenshot Included |");
  console.log("|---|---:|---:|---:|---|");
  console.log(
    `| Individual RPCs (8 actions + screenshot) | ${b02Metrics.singleRpcCount} | ${b02Metrics.singleWallMs} | ${b02Metrics.singleOverheadMs} | Separate RPC |`,
  );
  console.log(
    `| Single-RPC Batch (screenshotAfter: true) | ${b02Metrics.batchRpcCount} | ${b02Metrics.batchWallMs} | ${b02Metrics.batchOverheadMs} | Same RPC (${b02Metrics.jpegChars}ch JPEG) |`,
  );
  console.log(
    `Speedup: ${b02Metrics.speedup}x wall-clock | RPC reduction: ${b02Metrics.singleRpcCount} -> ${b02Metrics.batchRpcCount} (-${Math.round(((b02Metrics.singleRpcCount - b02Metrics.batchRpcCount) / b02Metrics.singleRpcCount) * 100)}%) | Overhead reduction: -${b02Metrics.overheadReductionPct}%\n`,
  );
}

const passed = results.filter((r) => r.pass).length;
console.log(`Summary: ${passed}/${results.length} passed`);
if (passed !== results.length) {
  process.exit(1);
}
