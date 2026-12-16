import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import type { HostTools } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";

const deadline = 5000;
test("each authenticated connection refreshes the installed and upstream versions once and publishes them", { timeout: deadline }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "version-reconnect-"));
  const ws = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(ws, "listening");
  const server = `http://127.0.0.1:${(ws.address() as { port: number }).port}`;
  const cachePath = join(root, "upstream.json");
  let attempts = 0, connections = 0, installs = 0;
  const host = new Host({
    config: { server, token: "test", deviceId: "fixture", name: "fixture" },
    log() {}, autoStartUniflo: false, autoUpgrade: true, directBootstrapPath: null,
    reconnectProbe: {
      cachePath,
      hcDisk: async () => "1.2.0",
      appVersion: async () => { attempts++; return `1.${attempts}.0`; },
      fetchText: async () => JSON.stringify({ version: "1.3.0", generation: 1 }),
    },
  });
  t.after(async () => {
    host.stop();
    for (const c of ws.clients) c.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    rmSync(root, { force: true, recursive: true });
  });
  host.hc.version = "1.2.0";
  host.hc.hello = async () => ({ version: connections === 1 ? "1.0.0" : "1.2.0", generation: 1 });
  host.toolUpdater.scheduleAutomatic = async () => { installs++; };
  const notices: HostTools[] = [];
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  ws.on("connection", (c) => {
    const n = ++connections;
    for (let i = 0; i < 128; i++) c.send(JSON.stringify({ type: "welcome", device: { id: "fixture", kind: "host" } }));
    c.on("message", (data) => {
      const f = JSON.parse(data.toString());
      if (f.type !== "hello" || f.tools?.app !== `1.${n}.0` || !f.tools.latest?.checkedAt) return;
      notices.push(f.tools);
      if (n === 1) {
        assert.equal(host.toolUpdater.guardState().staged.hc, "1.2.0");
        c.close();
      } else finish();
    });
  });
  (host as unknown as { connect(): void }).connect();
  await finished;
  assert.equal(attempts, 2);
  assert.equal(installs, 0);
  assert.deepEqual(notices.map((n) => n.hc), ["1.0.0", "1.2.0"]);
  assert.ok(notices.every((n) => n.latest?.hc === "1.3.0" && n.latest.app === "1.3.0"));
  assert.deepEqual(host.toolUpdater.guardState().staged, {});
  assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).have.app, "1.2.0");
});

test("disabled automatic checks still report local changes without upstream traffic", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "version-local-"));
  const host = new Host({ config: { server: "http://127.0.0.1", token: "test", deviceId: "fixture", name: "fixture" }, log() {} });
  t.after(() => { host.stop(); rmSync(root, { recursive: true, force: true }); });
  const cachePath = join(root, "upstream.json");
  let requests = 0;
  const deps = { cachePath, appVersion: async () => "1.0.0", fetchText: async () => { requests++; return '{"version":"2.0.0"}'; } };
  await host.checkUpstream(deps);
  await host.checkUpstream({ ...deps, localOnly: true, appVersion: async () => "1.1.0" });
  assert.equal(requests, 1);
  assert.equal(host.tools().latest?.app, "2.0.0");
  assert.equal(host.tools().app, "1.1.0");
});
