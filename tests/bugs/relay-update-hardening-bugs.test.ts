/**
 * Executable failing-first regression tests for confirmed security, crash, race,
 * and performance bugs in `apps/relay/src/**` and `packages/update/src/**`.
 *
 * See paired catalog: `tests/bugs/relay-update-hardening-bugs.md`.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import type { WebSocket as WsType } from "ws";

import { ConfigError, ConfigStore, Sealer } from "../../apps/relay/src/assistant/configstore.ts";
import { ChallengeStore } from "../../apps/relay/src/identity.ts";
import { ReleaseCache } from "../../apps/relay/src/releases.ts";
import { Relay } from "../../apps/relay/src/server.ts";
import { Store } from "../../apps/relay/src/store.ts";
import { latestRelease, setLink, tarVersion, update } from "../../packages/update/src/index.ts";

const relayRequire = createRequire(new URL("../../apps/relay/package.json", import.meta.url));
const { WebSocket } = relayRequire("ws") as { WebSocket: typeof WsType };

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const ADMIN = "hardening-admin-token-0123456789";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeTarHeader(name: string, size: number): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100, "ascii");
  h.write("0000000\0", 108, "ascii");
  h.write("0000000\0", 116, "ascii");
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  h.write("00000000000\0", 136, "ascii");
  h.write("        ", 148, "ascii");
  h.write("0", 156, "ascii");
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i]!;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return h;
}

function buildTarGz(files: Array<{ name: string; content: string | Buffer }>): Buffer {
  const parts: Buffer[] = [];
  for (const f of files) {
    const data = Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content, "utf8");
    parts.push(makeTarHeader(f.name, data.length));
    if (data.length > 0) {
      const rem = data.length % 512;
      parts.push(rem === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - rem, 0)]));
    }
  }
  parts.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(parts));
}

class WsClient {
  ws: WsType;
  frames: any[] = [];
  private waiters: Array<{ pred: (f: any) => boolean; resolve: (f: any) => void }> = [];

  constructor(ws: WsType) {
    this.ws = ws;
    ws.on("message", (d) => {
      const f = JSON.parse(d.toString());
      const idx = this.waiters.findIndex((w) => w.pred(f));
      if (idx >= 0) {
        const w = this.waiters.splice(idx, 1)[0]!;
        w.resolve(f);
      } else {
        this.frames.push(f);
      }
    });
  }

  static async open(port: number, token: string): Promise<WsClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const client = new WsClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    await client.next((f) => f.type === "welcome");
    await client.next((f) => f.type === "snapshot");
    return client;
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  next(pred: (f: any) => boolean, ms = 2500): Promise<any> {
    const idx = this.frames.findIndex(pred);
    if (idx >= 0) return Promise.resolve(this.frames.splice(idx, 1)[0]!);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        const wi = this.waiters.indexOf(w);
        if (wi >= 0) this.waiters.splice(wi, 1);
        reject(new Error(`timeout waiting for WS frame (${ms}ms)`));
      }, ms);
      const w = {
        pred,
        resolve: (f: any) => {
          clearTimeout(t);
          resolve(f);
        },
      };
      this.waiters.push(w);
    });
  }

  close(): void {
    this.ws.terminate();
  }
}

describe("Confirmed Security, Crash & Concurrency Bugs: apps/relay & packages/update", () => {
  test("EB-03: Relay must reject malformed WebSocket upgrade URL with 400 and stay alive instead of crashing", () => {
    const serverModUrl = pathToFileURL(join(REPO_ROOT, "apps/relay/src/server.ts")).href;
    const script = `
      import { createConnection } from "node:net";
      import { Relay } from ${JSON.stringify(serverModUrl)};
      const relay = new Relay({ dbPath: ":memory:", adminToken: "adm", log: () => {} });
      const port = await relay.listen(0, "127.0.0.1");
      const sendRaw = (payload) => new Promise((resolve, reject) => {
        const sock = createConnection({ host: "127.0.0.1", port }, () => sock.write(payload));
        let out = "";
        const timer = setTimeout(() => { sock.destroy(); resolve(out); }, 1500);
        const done = () => { clearTimeout(timer); resolve(out); };
        sock.setEncoding("utf8");
        sock.on("data", (c) => { out += c; });
        sock.on("end", done);
        sock.on("close", done);
        sock.on("error", (err) => { clearTimeout(timer); reject(err); });
      });
      const rawReply = await sendRaw("GET http://[bad HTTP/1.1\\r\\nHost: relay\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n");
      const httpBad = await sendRaw("GET http://[bad HTTP/1.1\\r\\nHost: relay\\r\\nConnection: close\\r\\n\\r\\n");
      const health = await fetch(\`http://127.0.0.1:\${port}/v1/health\`);
      await relay.close();
      process.stdout.write(JSON.stringify({ upgrade: rawReply.split("\\r\\n")[0], http: httpBad.split("\\r\\n")[0], health: health.status }));
    `;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 6000,
    });
    assert.equal(res.status, 0, `Relay crashed on malformed upgrade URL: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout) as { upgrade: string; http: string; health: number };
    assert.match(parsed.upgrade, /400 Bad Request/, `expected 400 on malformed upgrade, got: ${parsed.upgrade}`);
    assert.match(parsed.http, /400 Bad Request/, `expected 400 on malformed HTTP URL, got: ${parsed.http}`);
    assert.equal(parsed.health, 200);
  });

  test("EB-06: Relay must not crash when host sends rpc_result with malformed error missing string message", () => {
    const serverModUrl = pathToFileURL(join(REPO_ROOT, "apps/relay/src/server.ts")).href;
    const relayPkgUrl = pathToFileURL(join(REPO_ROOT, "apps/relay/package.json")).href;
    const script = `
      import { createRequire } from "node:module";
      import { Relay } from ${JSON.stringify(serverModUrl)};
      const { WebSocket } = createRequire(${JSON.stringify(relayPkgUrl)})("ws");
      const relay = new Relay({ dbPath: ":memory:", adminToken: "adm", log: () => {} });
      const port = await relay.listen(0, "127.0.0.1");
      const host = relay.store.createDevice({ name: "h1", kind: "host" });
      const viewer = relay.store.createDevice({ name: "v1", kind: "viewer" });
      const open = (tok) => new Promise((res, rej) => {
        const ws = new WebSocket(\`ws://127.0.0.1:\${port}/v1/ws\`, { headers: { Authorization: \`Bearer \${tok}\` } });
        ws.once("open", () => res(ws));
        ws.once("error", rej);
      });
      const hws = await open(host.token);
      const vws = await open(viewer.token);
      const results = [];
      vws.on("message", (d) => {
        const f = JSON.parse(d.toString());
        if (f.type === "rpc_result") results.push(f);
      });
      let n = 0;
      hws.on("message", (d) => {
        const f = JSON.parse(d.toString());
        if (f.type === "rpc") {
          n += 1;
          const badErr = n === 1 ? { code: "internal" } : { code: "internal", message: 12345 };
          hws.send(JSON.stringify({ type: "rpc_result", id: f.id, error: badErr }));
        }
      });
      vws.send(JSON.stringify({ type: "rpc", id: "req-1", to: host.device.id, method: "host.info", params: {} }));
      vws.send(JSON.stringify({ type: "rpc", id: "req-2", to: host.device.id, method: "host.info", params: {} }));
      await new Promise((r) => setTimeout(r, 200));
      hws.close();
      vws.close();
      await relay.close();
      process.stdout.write(JSON.stringify({ results }));
    `;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 6000,
    });
    assert.equal(res.status, 0, `Relay crashed on malformed rpc_result.error: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout) as { results: Array<{ id: string; error?: { code?: string; message?: unknown } }> };
    assert.equal(parsed.results.length, 2);
    assert.equal(typeof parsed.results[0]?.error?.message, "string");
    assert.equal(typeof parsed.results[1]?.error?.message, "string");
  });

  test("EB-07 (Relay): MOSS-Live and OpenAI Realtime voice WebSockets must survive JSON null / primitive frames", () => {
    const serverModUrl = pathToFileURL(join(REPO_ROOT, "apps/relay/src/server.ts")).href;
    const relayPkgUrl = pathToFileURL(join(REPO_ROOT, "apps/relay/package.json")).href;
    const script = `
      import { createRequire } from "node:module";
      import { Relay } from ${JSON.stringify(serverModUrl)};
      const { WebSocket, WebSocketServer } = createRequire(${JSON.stringify(relayPkgUrl)})("ws");

      async function probeVoice(provider) {
        const up = new WebSocketServer({ port: 0, host: "127.0.0.1" });
        await new Promise((r) => up.once("listening", r));
        const upPort = up.address().port;
        up.on("connection", (sock) => {
          sock.send("null");
          sock.send("123");
          sock.send("[]");
        });
        const relay = new Relay({
          dbPath: ":memory:",
          adminToken: "adm",
          log: () => {},
          live: provider === "moss-live"
            ? { provider: "moss-live", url: \`ws://127.0.0.1:\${upPort}/ws\`, apiKey: "test-key", model: "moss-test" }
            : { provider: "openai-realtime", url: \`ws://127.0.0.1:\${upPort}/v1/realtime\`, apiKey: "test-key", model: "rt-test" },
        });
        const port = await relay.listen(0, "127.0.0.1");
        const viewer = relay.store.createDevice({ name: "phone", kind: "viewer" });
        const ws = new WebSocket(\`ws://127.0.0.1:\${port}/v1/assistant/live?token=\${encodeURIComponent(viewer.token)}\`);
        await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
        ws.send("null");
        ws.send("true");
        ws.send("[1,2,3]");
        await new Promise((r) => setTimeout(r, 120));
        const health = await fetch(\`http://127.0.0.1:\${port}/v1/health\`);
        ws.terminate();
        await relay.close();
        await new Promise((r) => up.close(r));
        return health.status;
      }

      const moss = await probeVoice("moss-live");
      const rt = await probeVoice("openai-realtime");
      process.stdout.write(JSON.stringify({ moss, rt }));
    `;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 8000,
    });
    assert.equal(res.status, 0, `Relay voice WS crashed on JSON null frame: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout) as { moss: number; rt: number };
    assert.equal(parsed.moss, 200);
    assert.equal(parsed.rt, 200);
  });

  test("EB-08: Updater must reject path-traversal version strings and never delete directories outside releases/", async () => {
    const base = makeTempDir("hp-eb08-");
    const victimDir = join(base, "victim");
    mkdirSync(victimDir, { recursive: true });
    writeFileSync(join(victimDir, "keep.txt"), "precious-data");

    const root = join(base, "install");
    mkdirSync(join(root, "releases", "1.0.0", "apps", "hostd", "src"), { recursive: true });
    writeFileSync(join(root, "releases", "1.0.0", "package.json"), JSON.stringify({ name: "herdr-pocket", version: "1.0.0" }));
    writeFileSync(join(root, "releases", "1.0.0", "apps", "hostd", "src", "cli.ts"), 'console.log("1.0.0");\n');
    setLink(root, "current", "releases/1.0.0");

    // 1. Crafted tarball whose package.json version traverses out of <root>/releases/ to ../victim.
    const maliciousVer = "../../victim";
    const stage = join(base, "stage");
    mkdirSync(join(stage, "pkg", "apps", "hostd", "src"), { recursive: true });
    writeFileSync(join(stage, "pkg", "package.json"), JSON.stringify({ name: "herdr-pocket", version: maliciousVer }));
    writeFileSync(join(stage, "pkg", "apps", "hostd", "src", "cli.ts"), `console.log(${JSON.stringify(maliciousVer)});\n`);
    const tarball = join(base, "crafted.tar.gz");
    execFileSync("tar", ["-czf", tarball, "-C", stage, "pkg"]);

    assert.throws(
      () => tarVersion(tarball),
      /invalid|unsafe/i,
      "tarVersion must reject traversal version strings",
    );

    await assert.rejects(
      () => update({ service: "host", from: tarball, restart: false, layout: { root }, log: () => {} }),
      /invalid|unsafe/i,
      "update() must reject tarball with path-traversal version",
    );
    assert.equal(existsSync(join(victimDir, "keep.txt")), true, "victim directory outside releases/ MUST NOT be deleted");

    // 2. Malicious GitHub/mirror API returning tag_name: "v../../victim"
    const apiSrv = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tag_name: "v../../victim", assets: [] }));
    });
    const apiPort = await new Promise<number>((r) => apiSrv.listen(0, "127.0.0.1", () => r((apiSrv.address() as AddressInfo).port)));
    const prevApi = process.env.HERDR_POCKET_API;
    process.env.HERDR_POCKET_API = `http://127.0.0.1:${apiPort}`;
    try {
      await assert.rejects(
        () => latestRelease(),
        /invalid|unsafe/i,
        "latestRelease() must reject API tag_name containing path traversal",
      );
    } finally {
      if (prevApi === undefined) delete process.env.HERDR_POCKET_API;
      else process.env.HERDR_POCKET_API = prevApi;
      await new Promise<void>((r) => apiSrv.close(() => r()));
    }
  });

  test("EB-13 (Relay): Relay stream relayId generation must never collide with an existing vsN:id stream", async () => {
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const host = relay.store.createDevice({ name: "h-eb13", kind: "host" });
    const vA = relay.store.createDevice({ name: "vA", kind: "viewer" });
    const vB = relay.store.createDevice({ name: "vB", kind: "viewer" });
    const vC = relay.store.createDevice({ name: "vC", kind: "viewer" });
    const hWs = await WsClient.open(port, host.token);
    const aWs = await WsClient.open(port, vA.token);
    const bWs = await WsClient.open(port, vB.token);
    const cWs = await WsClient.open(port, vC.token);

    try {
      // Viewer B first grabs literal "vs1:s1"
      bWs.send({ type: "stream_subscribe", id: "vs1:s1", to: host.device.id, stream: "terminal", params: { agent: "t1" } });
      const subB = await hWs.next((f) => f.type === "stream_subscribe");

      // Viewer A grabs "s1"
      aWs.send({ type: "stream_subscribe", id: "s1", to: host.device.id, stream: "terminal", params: { agent: "t1" } });
      const subA = await hWs.next((f) => f.type === "stream_subscribe");

      // Viewer C also requests "s1": must NOT collide with Viewer B's "vs1:s1"!
      cWs.send({ type: "stream_subscribe", id: "s1", to: host.device.id, stream: "terminal", params: { agent: "t1" } });
      const subC = await hWs.next((f) => f.type === "stream_subscribe");

      assert.equal(new Set([subA.id, subB.id, subC.id]).size, 3, `relayIds must be distinct, got ${[subA.id, subB.id, subC.id].join(", ")}`);
      assert.notEqual(subC.id, subB.id);

      // Verify Viewer B still receives its own stream events after Viewer C subscribed
      hWs.send({ type: "stream_event", id: subB.id, event: { kind: "terminal_data", text: "for-B" } });
      const evB = await bWs.next((f) => f.type === "stream_event");
      assert.equal(evB.id, "vs1:s1");
      assert.equal(evB.event.text, "for-B");

      // Verify Viewer C receives its own stream events remapped back to "s1"
      hWs.send({ type: "stream_event", id: subC.id, event: { kind: "terminal_data", text: "for-C" } });
      const evC = await cWs.next((f) => f.type === "stream_event");
      assert.equal(evC.id, "s1");
      assert.equal(evC.event.text, "for-C");
    } finally {
      hWs.close();
      aWs.close();
      bWs.close();
      cWs.close();
      await relay.close();
    }
  });

  test("EB-14: Host takeover immediately fails superseded in-flight RPCs and fences superseded host socket frames", async () => {
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, rpcTimeoutMs: 15_000, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const host = relay.store.createDevice({ name: "h-eb14", kind: "host" });
    const viewer = relay.store.createDevice({ name: "v-eb14", kind: "viewer" });
    const h1 = await WsClient.open(port, host.token);
    const v = await WsClient.open(port, viewer.token);

    try {
      // 1. Start in-flight viewer RPC and relay-internal callHost RPC on H1
      v.send({ type: "rpc", id: "inflight-1", to: host.device.id, method: "host.info", params: {} });
      const forwarded1 = await h1.next((f) => f.type === "rpc");
      assert.equal(forwarded1.method, "host.info");

      const internalCallErr = relay
        .callHost(host.device.id, "host.info", {}, 15_000)
        .then(
          () => null,
          (err: unknown) => err,
        );
      await h1.next((f) => f.type === "rpc");

      // 2. Host reconnects as H2 (takeover) while H1 RPCs are still pending
      const t0 = Date.now();
      const h2 = await WsClient.open(port, host.token);
      try {
        const failedViewerRpc = await v.next((f) => f.type === "rpc_result" && f.id === "inflight-1", 1500);
        assert.equal(failedViewerRpc.error?.code, "offline", "viewer RPC on superseded host must fail immediately");
        const callErr = await Promise.race([
          internalCallErr,
          new Promise<string>((r) => setTimeout(() => r("TIMEOUT"), 1500)),
        ]);
        assert.notEqual(callErr, "TIMEOUT", "relay callHost on superseded host must reject immediately");
        assert.ok(callErr instanceof Error, "relay callHost on superseded host must reject with Error");
        assert.match(callErr.message, /电脑端断开了连接|offline/i);
        assert.ok(Date.now() - t0 < 1500, "takeover must fail superseded RPCs promptly without waiting for timeout");

        // 3. H2 publishes authoritative agents
        h2.send({
          type: "agents",
          agents: [{ localId: "fresh-1", source: "hc", harness: "claude", status: "idle", isShell: false, updatedAt: 200 }],
        });
        const freshAgents = await v.next((f) => f.type === "agents" && f.deviceId === host.device.id);
        assert.equal(freshAgents.agents[0]?.localId, "fresh-1");

        // 4. Simulate late frames arriving on the superseded H1 socket handler
        const relayInternal = relay as unknown as {
          onFrame: (conn: unknown, frame: unknown) => void;
          agents: Map<string, Array<{ localId: string }>>;
        };
        const staleConn = { ws: h1.ws, device: { ...host.device }, missedPongs: 0 };
        relayInternal.onFrame(staleConn, {
          type: "agents",
          agents: [{ localId: "stale-zombie", source: "hc", harness: "claude", status: "working", isShell: false, updatedAt: 1 }],
        });

        assert.equal(
          relayInternal.agents.get(host.device.id)?.[0]?.localId,
          "fresh-1",
          "superseded host socket must never overwrite new host's agents snapshot",
        );

        // Also ensure superseded H1 cannot spoof rpc_result for an RPC dispatched to H2
        v.send({ type: "rpc", id: "rpc-h2", to: host.device.id, method: "host.info", params: {} });
        const fwd2 = await h2.next((f) => f.type === "rpc");
        relayInternal.onFrame(staleConn, { type: "rpc_result", id: fwd2.id, result: { spoofedByOldHost: true } });
        h2.send({ type: "rpc_result", id: fwd2.id, result: { fromNewHost: true } });
        const res2 = await v.next((f) => f.type === "rpc_result" && f.id === "rpc-h2");
        assert.deepEqual(res2.result, { fromNewHost: true });
      } finally {
        h2.close();
      }
    } finally {
      h1.close();
      v.close();
      await relay.close();
    }
  });

  test("EB-17: ReleaseCache must fail closed when SHA256SUMS fails, bound gunzipSync output, and protect active downloads from prune", async () => {
    // Part A: SHA-256 fail-closed & expectedShaOverride verification on cache hits
    const payload = Buffer.from("unsigned-binary-payload-data");
    const goodSha = sha256(payload);
    const assetName = "herdr-pocket-0.9.1-macos-arm64.dmg";
    let failSums = true;

    const upA = createServer((req, res) => {
      if (req.url === "/v0.9.1/SHA256SUMS") {
        if (failSums) {
          res.writeHead(502).end("upstream error");
          return;
        }
        const body = `${goodSha}  ${assetName}\n`;
        res.writeHead(200, { "Content-Length": Buffer.byteLength(body) }).end(body);
        return;
      }
      if (req.url === `/v0.9.1/${assetName}`) {
        res.writeHead(200, { "Content-Length": payload.length }).end(payload);
        return;
      }
      res.writeHead(404).end();
    });
    const upAPort = await new Promise<number>((r) => upA.listen(0, "127.0.0.1", () => r((upA.address() as AddressInfo).port)));
    const cacheDirA = makeTempDir("hp-eb17-a-");
    const cacheA = new ReleaseCache({
      dbPath: ":memory:",
      cacheDir: cacheDirA,
      upstreamBases: [`http://127.0.0.1:${upAPort}`],
      pollIntervalMs: 0,
      autoSyncUiBundles: false,
      log: () => {},
    });
    try {
      await assert.rejects(
        () => cacheA.ensureCached("v0.9.1", assetName),
        /SHA|校验|502|上游/i,
        "must fail closed when SHA256SUMS fails instead of caching unverified binary",
      );
      assert.equal(existsSync(join(cacheDirA, "v0.9.1", assetName)), false, "unverified binary must NOT be persisted in cache");

      // Poisoned file on disk must be caught when expectedShaOverride is supplied
      mkdirSync(join(cacheDirA, "v0.9.1"), { recursive: true });
      writeFileSync(join(cacheDirA, "v0.9.1", assetName), Buffer.from("corrupted-disk-bytes"));
      const wrongSha = "a".repeat(64);
      failSums = false;
      await assert.rejects(
        () => cacheA.ensureCached("v0.9.1", assetName, wrongSha),
        /SHA|校验/i,
        "cached file must be verified against expectedShaOverride",
      );
      // Matching override re-fetches and heals clean bytes
      const healed = await cacheA.ensureCached("v0.9.1", assetName, goodSha);
      assert.deepEqual(readFileSync(healed), payload);
    } finally {
      cacheA.close();
      await new Promise<void>((r) => upA.close(() => r()));
    }

    // Part B: Bounded gunzipSync in syncUiBundleForVersion (gzip bomb protection)
    // Build a 270 MiB uncompressed gzip payload using 270 concatenated 1 MiB zero gzip members (~278 KB total wire size!)
    const oneMbZeroGz = gzipSync(Buffer.alloc(1024 * 1024, 0));
    const bombGz = Buffer.concat(Array.from({ length: 270 }, () => oneMbZeroGz));
    const bombSha = sha256(bombGz);
    const bombAsset = "herdr-pocket-99.8.0.tar.gz";
    const upB = createServer((req, res) => {
      if (req.url === "/v99.8.0/SHA256SUMS") {
        const body = `${bombSha}  ${bombAsset}\n`;
        res.writeHead(200, { "Content-Length": Buffer.byteLength(body) }).end(body);
        return;
      }
      if (req.url === `/v99.8.0/${bombAsset}`) {
        res.writeHead(200, { "Content-Length": bombGz.length }).end(bombGz);
        return;
      }
      res.writeHead(404).end();
    });
    const upBPort = await new Promise<number>((r) => upB.listen(0, "127.0.0.1", () => r((upB.address() as AddressInfo).port)));
    const cacheDirB = makeTempDir("hp-eb17-b-");
    const cacheB = new ReleaseCache({
      dbPath: ":memory:",
      cacheDir: cacheDirB,
      upstreamBases: [`http://127.0.0.1:${upBPort}`],
      serverVersion: "0.1.0",
      pollIntervalMs: 0,
      autoSyncUiBundles: false,
      log: () => {},
    });
    try {
      await assert.rejects(
        () => cacheB.syncUiBundleForVersion("99.8.0", { tag: "v99.8.0", fileName: bombAsset, sha256: bombSha }),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          const code = (err as NodeJS.ErrnoException)?.code ?? "";
          return /maxOutputLength|too large|超出|limit|ERR_BUFFER_TOO_LARGE/i.test(`${code} ${msg}`);
        },
        "syncUiBundleForVersion must reject gzip bombs exceeding maxOutputLength",
      );
    } finally {
      cacheB.close();
      await new Promise<void>((r) => upB.close(() => r()));
    }

    // Part C: pruneOldVersions must NOT delete a tag actively being downloaded by handleDownload
    const verPayloads = new Map<string, Buffer>([
      ["0.9.10", Buffer.alloc(64 * 1024, 0x31)],
      ["0.9.11", Buffer.from("v11")],
      ["0.9.12", Buffer.from("v12")],
      ["0.9.13", Buffer.from("v13")],
    ]);
    const upC = createServer((req, res) => {
      const m = /^\/v(0\.9\.1\d)\/(SHA256SUMS|herdr-pocket-0\.9\.1\d-macos-arm64\.dmg)$/.exec(req.url ?? "");
      if (!m) {
        res.writeHead(404).end();
        return;
      }
      const [, ver, file] = m;
      const buf = verPayloads.get(ver!)!;
      if (file === "SHA256SUMS") {
        const body = `${sha256(buf)}  herdr-pocket-${ver}-macos-arm64.dmg\n`;
        res.writeHead(200, { "Content-Length": Buffer.byteLength(body) }).end(body);
        return;
      }
      res.writeHead(200, { "Content-Length": buf.length }).end(buf);
    });
    const upCPort = await new Promise<number>((r) => upC.listen(0, "127.0.0.1", () => r((upC.address() as AddressInfo).port)));
    const cacheDirC = makeTempDir("hp-eb17-c-");
    const relayC = new Relay({
      dbPath: join(makeTempDir("hp-eb17-c-db-"), "relay.db"),
      releaseCacheDir: cacheDirC,
      releaseUpstreamBases: [`http://127.0.0.1:${upCPort}`],
      log: () => {},
    });
    const portC = await relayC.listen(0, "127.0.0.1");
    try {
      // Pre-populate 3 cached versions (oldest: v0.9.10)
      for (const ver of ["0.9.10", "0.9.11", "0.9.12"]) {
        const r = await fetch(`http://127.0.0.1:${portC}/v1/releases/download/v${ver}/herdr-pocket-${ver}-macos-arm64.dmg`);
        assert.equal(r.status, 200);
        await r.arrayBuffer();
      }
      // Pause right after ensureCached("v0.9.10", ...) resolves while v0.9.13 downloads and triggers pruneOldVersions()
      const releasesObj = (relayC as unknown as { releases: ReleaseCache }).releases;
      const origEnsure = releasesObj.ensureCached.bind(releasesObj);
      let releasePause!: () => void;
      const paused = new Promise<void>((r) => {
        releasePause = r;
      });
      let hitV10Resolve!: () => void;
      const hitV10 = new Promise<void>((r) => {
        hitV10Resolve = r;
      });
      releasesObj.ensureCached = async (tag, asset, override) => {
        const p = await origEnsure(tag, asset, override);
        if (tag === "v0.9.10" && asset.endsWith(".dmg")) {
          hitV10Resolve();
          await paused;
        }
        return p;
      };

      const dl10 = fetch(`http://127.0.0.1:${portC}/v1/releases/download/v0.9.10/herdr-pocket-0.9.10-macos-arm64.dmg`);
      await hitV10;
      // Download 4th version while v0.9.10 handleDownload is in progress -> triggers pruneOldVersions()
      const dl13 = await fetch(`http://127.0.0.1:${portC}/v1/releases/download/v0.9.13/herdr-pocket-0.9.13-macos-arm64.dmg`);
      assert.equal(dl13.status, 200);
      await dl13.arrayBuffer();
      releasePause();

      const r10 = await dl10;
      assert.equal(r10.status, 200, "active download of older version must NOT fail with HTTP 500 when newer version prunes cache");
      const b10 = Buffer.from(await r10.arrayBuffer());
      assert.deepEqual(b10, verPayloads.get("0.9.10"));
    } finally {
      await relayC.close();
      await new Promise<void>((r) => upC.close(() => r()));
    }
  });

  test("EB-19 (Relay): ChallengeStore and /v1/identity/challenge must cap entries and rate-limit floods", async () => {
    // Unit check: ChallengeStore must cap total entries instead of growing unboundedly
    const store = new ChallengeStore();
    const now = 100_000;
    const issued: string[] = [];
    for (let i = 0; i < 2000; i++) {
      issued.push(store.issue("pocket.example.com", now).challenge);
    }
    const mapSize = ((store as unknown as { entries: Map<string, unknown> }).entries).size;
    assert.ok(mapSize <= 1024, `ChallengeStore must bound pending challenges (got ${mapSize})`);
    assert.equal(store.consume(issued[0]!, now), null, "oldest evicted challenge must no longer be accepted");
    assert.deepEqual(store.consume(issued[issued.length - 1]!, now), { rpId: "pocket.example.com" });

    // HTTP check: unauthenticated flood to POST /v1/identity/challenge must hit HTTP 429
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    try {
      let got429 = false;
      for (let i = 0; i < 60; i++) {
        const res = await fetch(`http://127.0.0.1:${port}/v1/identity/challenge`, { method: "POST" });
        if (res.status === 429) {
          got429 = true;
          break;
        }
        assert.equal(res.status, 200);
      }
      assert.equal(got429, true, "POST /v1/identity/challenge must enforce per-IP rate limiting (429)");
    } finally {
      await relay.close();
    }
  });

  test("EB-24: ConfigStore.apply and POST /v1/assistant/config must return 400 (not 500) on non-array providers", async () => {
    const store = new Store(":memory:");
    const cfg = new ConfigStore(store, new Sealer(null), { targets: [] });
    for (const bad of [{}, 123, "openai", null, true]) {
      assert.throws(
        () => cfg.apply({ rev: 0, providers: bad as never }, "phone"),
        (e: unknown) => e instanceof ConfigError && e.status === 400 && e.code === "bad_request",
        `expected ConfigError(400) for providers=${JSON.stringify(bad)}`,
      );
    }
    store.close();

    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/assistant/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${ADMIN}` },
        body: JSON.stringify({ rev: 0, providers: {} }),
      });
      assert.equal(res.status, 400, "POST /v1/assistant/config with non-array providers must return HTTP 400, not 500");
    } finally {
      await relay.close();
    }
  });

  test("PERF-R1: Relay does not echo agents broadcast back to publishing host and forwards stream_event cleanly", async () => {
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const hostA = relay.store.createDevice({ name: "hostA", kind: "host" });
    const hostB = relay.store.createDevice({ name: "hostB", kind: "host" });
    const viewer = relay.store.createDevice({ name: "viewer", kind: "viewer" });
    const hA = await WsClient.open(port, hostA.token);
    const hB = await WsClient.open(port, hostB.token);
    const v = await WsClient.open(port, viewer.token);

    try {
      hA.frames.length = 0;
      hA.send({
        type: "agents",
        agents: [{ localId: "a1", source: "hc", harness: "claude", status: "idle", isShell: false, updatedAt: 100 }],
      });
      const vSeen = await v.next((f) => f.type === "agents" && f.deviceId === hostA.device.id);
      const bSeen = await hB.next((f) => f.type === "agents" && f.deviceId === hostA.device.id);
      assert.equal(vSeen.agents.length, 1);
      assert.equal(bSeen.agents.length, 1);

      // Publishing hostA must NOT receive its own agents frame echoed back
      hA.send({ type: "ping", t: 42 });
      await hA.next((f) => f.type === "pong" && f.t === 42);
      const selfEcho = hA.frames.filter((f) => f.type === "agents" && f.deviceId === hostA.device.id);
      assert.equal(selfEcho.length, 0, "publishing host must not receive self-echo of its own agents broadcast");
    } finally {
      hA.close();
      hB.close();
      v.close();
      await relay.close();
    }
  });
});
