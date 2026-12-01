#!/usr/bin/env node
// Live check that an off-screen <select> dropdown (CEF PaintElementType::POPUP) reaches the shared
// memory frame: the page is solid green, so any non-green pixels under the closed <select> can only
// be the open dropdown. Run from the repository root after `cargo run --bin bundle-cef`.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const BIN = path.resolve(
  "plugins/pocket/ai-browser/cef/target/bundle/herdr-pocket-cef.app/Contents/MacOS/herdr-pocket-cef",
);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "cef-select-verify-"));
const CFG_DIR = path.join(TMP, "cfg");
const DATA_DIR = path.join(TMP, "data");
const BRIDGE = path.join(CFG_DIR, "cef-bridge.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Share of non-green pixels in the DIP rect (x, y, w, h) of the latest frame. */
function nonGreenShare(shmPath, x, y, w, h) {
  const buf = fs.readFileSync(shmPath);
  const pw = buf.readUInt32LE(20);
  const ph = buf.readUInt32LE(24);
  const dpr = buf.readUInt32LE(28) / 100;
  const stride = buf.readUInt32LE(32);
  const cap = buf.readUInt32LE(36);
  const slot = buf.readUInt32LE(16);
  const base = 64 + slot * cap;
  let other = 0;
  let total = 0;
  for (let py = Math.round(y * dpr); py < Math.min(ph, Math.round((y + h) * dpr)); py += 2) {
    for (let px = Math.round(x * dpr); px < Math.min(pw, Math.round((x + w) * dpr)); px += 2) {
      const o = base + py * stride + px * 4;
      const [b, g, r] = [buf[o], buf[o + 1], buf[o + 2]];
      total += 1;
      if (!(g > 200 && r < 60 && b < 60)) other += 1;
    }
  }
  return total ? other / total : 0;
}

const server = http.createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  const opts = Array.from({ length: 12 }, (_, i) => `<option>Option ${i + 1}</option>`).join("");
  res.end(`<!doctype html><html><head><title>Select QA</title><style>
    html, body { margin: 0; background: #00ff00; }
    #s { position: absolute; left: 40px; top: 40px; width: 220px; height: 32px; font-size: 16px; }
  </style></head><body><select id="s">${opts}</select></body></html>`);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

const proc = spawn(BIN, ["--config-dir", CFG_DIR, "--data-dir", DATA_DIR], { stdio: ["ignore", "pipe", "pipe"] });
let failed = false;
let bridge = null;
try {
  for (let i = 0; i < 120 && !bridge; i++) {
    try {
      const b = JSON.parse(fs.readFileSync(BRIDGE, "utf8"));
      if (b.controlPort && b.token) bridge = b;
    } catch {}
    if (!bridge) await sleep(150);
  }
  if (!bridge) throw new Error("engine did not write cef-bridge.json");
  const api = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${bridge.controlPort}${p}`, {
      method,
      headers: { Authorization: `Bearer ${bridge.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    const txt = await res.text();
    if (!res.ok) throw new Error(`${method} ${p} HTTP ${res.status}: ${txt}`);
    return JSON.parse(txt);
  };
  const created = await api("POST", "/v1/tabs/create", {
    tabId: "sel",
    spaceId: "space-sel",
    url: `${baseUrl}/`,
    width: 800,
    height: 600,
    dpr: 2.0,
  });
  const shm = created.tab.shmPath;
  await sleep(1500);
  // Under the closed <select>, where its list will open.
  const area = [50, 90, 180, 150];
  const closed = nonGreenShare(shm, ...area);
  console.log(`closed: ${(closed * 100).toFixed(1)}% non-green under the select`);

  const click = async (x, y) => {
    await api("POST", "/v1/tabs/sel/input", { type: "mouseClick", x, y, button: "left", up: false });
    await api("POST", "/v1/tabs/sel/input", { type: "mouseClick", x, y, button: "left", up: true });
  };
  await click(150, 56);
  await sleep(1200);
  const open = nonGreenShare(shm, ...area);
  console.log(`open:   ${(open * 100).toFixed(1)}% non-green under the select`);

  // Click the page far from the list: the dropdown closes and the page comes back.
  await click(700, 550);
  await sleep(1200);
  const reclosed = nonGreenShare(shm, ...area);
  console.log(`closed again: ${(reclosed * 100).toFixed(1)}% non-green under the select`);

  if (closed > 0.02) throw new Error("page under the closed select is not plain green");
  if (open < 0.5) throw new Error("FAIL: the open <select> dropdown is not in the frame");
  if (reclosed > 0.02) throw new Error("FAIL: the dropdown stayed in the frame after closing");
  console.log("PASS: <select> dropdown is drawn while open and removed when closed");
} catch (e) {
  failed = true;
  console.error(String(e?.message ?? e));
} finally {
  if (bridge) await fetch(`http://127.0.0.1:${bridge.controlPort}/v1/shutdown`, { method: "POST", headers: { Authorization: `Bearer ${bridge.token}` } }).catch(() => {});
  await sleep(800);
  if (proc.exitCode === null) proc.kill("SIGTERM");
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exitCode = failed ? 1 : 0;
}
