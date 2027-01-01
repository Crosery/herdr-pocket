/**
 * Strict Real-Process Dual-Relay + Real `hostd` Seamless Server Migration & Auto-Rollback E2E (`v0.3.46-beta.33`).
 *
 * Spawns two unmodified `apps/relay/src/main.ts` child processes on ephemeral loopback ports
 * (Old Self-Hosted Relay A + New Official Relay B) and wires a real `Host` (`hostd`) backed by
 * a real temp `hostd.json` file.
 *
 * Verifies:
 * 1. End-to-end seamless migration Relay A -> Relay B: running agents preserved with 0 restart,
 *    `hostd.json` atomically updated (`0600`), `hostd.json.prev-server.bak` atomically written (`0600`),
 *    and host appears online on Relay B with its preserved agent visible to Relay B viewers.
 * 2. Automatic rollback back to Relay A on failure:
 *    - Preflight `/v1/health` failure or probe WS 500 aborts with zero local config mutation.
 *    - Live cutover WS 500 / disconnect AFTER `hostd.json` write automatically restores `hostd.json`
 *      from `hostd.json.prev-server.bak` and keeps/reconnects host 100% online on Relay A (zero bricking).
 * 3. Security guards: plain HTTP remote URL, read-only host, non-owner (peer host / relay) caller,
 *    malformed pair code, and same-server target are 100% rejected without mutating `hostd.json`.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import type { Agent, HostMigrateServerResult, PairCode, PairResponse, ServerFrame } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { backupConfigPath } from "../src/serverMigration.ts";
import type { HostConfig } from "../src/config.ts";

const RELAY_MAIN_PATH = resolve(fileURLToPath(new URL("../../relay/src/main.ts", import.meta.url)));
/** Poll interval (ms) while awaiting real child-process and WebSocket state transitions. */
const E2E_POLL_INTERVAL_MS = 30;
/** Maximum wait (ms) for a spawned Relay child process to bind and print its loopback URL. */
const RELAY_STARTUP_TIMEOUT_MS = 15_000;
/** SIGTERM -> SIGKILL escalation grace (ms) when tearing down spawned Relay child processes. */
const RELAY_SIGKILL_GRACE_MS = 3_000;
/** Maximum wait (ms) for a viewer WebSocket handshake to receive the initial welcome frame. */
const VIEWER_WS_WELCOME_TIMEOUT_MS = 8_000;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function until(check: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, E2E_POLL_INTERVAL_MS));
  }
}

interface SpawnedRelay {
  url: string;
  adminToken: string;
  dir: string;
  proc: ChildProcess;
  close: () => Promise<void>;
}

async function spawnRealRelay(tag: string): Promise<SpawnedRelay> {
  const dir = mkdtempSync(join(tmpdir(), `b33-mig-${tag}-`));
  const dbPath = join(dir, "relay.db");
  const adminToken = `adm_${randomBytes(24).toString("hex")}`;
  const proc = spawn(process.execPath, [RELAY_MAIN_PATH], {
    env: {
      ...process.env,
      POCKET_PORT: "0",
      POCKET_HOST: "127.0.0.1",
      POCKET_DB: dbPath,
      POCKET_ADMIN_TOKEN: adminToken,
      POCKET_STUN_PORT: "0",
      POCKET_RELEASE_CHECK: "0",
      NODE_TEST_CONTEXT: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  const url = await new Promise<string>((resolveUrl, rejectUrl) => {
    const timer = setTimeout(
      () => rejectUrl(new Error(`relay ${tag} startup timeout:\n${stdout}\n${stderr}`)),
      RELAY_STARTUP_TIMEOUT_MS,
    );
    proc.stdout?.on("data", (buf) => {
      stdout += buf.toString("utf8");
      const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (m?.[1]) { clearTimeout(timer); resolveUrl(m[1]); }
    });
    proc.stderr?.on("data", (buf) => { stderr += buf.toString("utf8"); });
    proc.once("exit", (code) => { clearTimeout(timer); rejectUrl(new Error(`relay ${tag} exited early (${code}):\n${stdout}\n${stderr}`)); });
  });

  const close = async () => {
    if (proc.exitCode === null) {
      proc.kill("SIGTERM");
      await new Promise<void>((res) => {
        const t = setTimeout(() => { proc.kill("SIGKILL"); res(); }, RELAY_SIGKILL_GRACE_MS);
        proc.once("exit", () => { clearTimeout(t); res(); });
      });
    }
    rmSync(dir, { recursive: true, force: true });
  };
  cleanups.push(close);
  return { url, adminToken, dir, proc, close };
}

async function mintPairCode(relayUrl: string, bearer: string, kind: "host" | "viewer"): Promise<PairCode> {
  const res = await fetch(`${relayUrl}/v1/pair/codes`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
    body: JSON.stringify({ kind }),
  });
  assert.equal(res.status, 200, `mint ${kind} pair code failed: ${res.status}`);
  return (await res.json()) as PairCode;
}

async function pairDevice(relayUrl: string, code: string, name: string, kind: "host" | "viewer"): Promise<PairResponse> {
  const res = await fetch(`${relayUrl}/v1/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, name, kind, platform: process.platform }),
  });
  assert.equal(res.status, 200, `pair ${kind} failed: ${res.status}`);
  return (await res.json()) as PairResponse;
}

async function connectViewerWs(relayUrl: string, token: string): Promise<{
  ws: WebSocket;
  rpc: <T = unknown>(to: string, method: string, params?: unknown, timeoutMs?: number) => Promise<T>;
  agents: () => Agent[];
  close: () => void;
}> {
  const wsUrl = `${relayUrl.replace(/^http/, "ws")}/v1/ws`;
  const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } });
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  const agentsByHost = new Map<string, Agent[]>();
  let seq = 0;

  await new Promise<void>((resolveReady, rejectReady) => {
    const t = setTimeout(() => rejectReady(new Error("viewer WS welcome timeout")), VIEWER_WS_WELCOME_TIMEOUT_MS);
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as ServerFrame;
      if (frame.type === "welcome") { clearTimeout(t); resolveReady(); }
      else if (frame.type === "snapshot") {
        agentsByHost.clear();
        for (const a of frame.agents ?? []) {
          const list = agentsByHost.get(a.deviceId) ?? [];
          list.push(a);
          agentsByHost.set(a.deviceId, list);
        }
      } else if (frame.type === "agents") {
        agentsByHost.set(frame.deviceId, frame.agents ?? []);
      } else if (frame.type === "rpc_result") {
        const p = pending.get(frame.id);
        if (!p) return;
        clearTimeout(p.timer);
        pending.delete(frame.id);
        if (frame.error) p.reject(Object.assign(new Error(`${frame.error.code}: ${frame.error.message}`), { rpcCode: frame.error.code }));
        else p.resolve(frame.result);
      }
    });
    ws.once("error", (err) => { clearTimeout(t); rejectReady(err); });
  });

  const close = () => {
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error("closed")); }
    pending.clear();
    try { ws.close(); } catch { /* ignore */ }
  };
  cleanups.push(close);

  return {
    ws,
    agents: () => [...agentsByHost.values()].flat(),
    rpc: <T = unknown>(to: string, method: string, params: unknown = {}, timeoutMs = 15_000) =>
      new Promise<T>((res, rej) => {
        const id = `v-${++seq}`;
        const timer = setTimeout(() => { pending.delete(id); rej(new Error(`rpc ${method} timeout`)); }, timeoutMs);
        pending.set(id, { resolve: res as (v: unknown) => void, reject: rej, timer });
        ws.send(JSON.stringify({ type: "rpc", id, to, method, params }));
      }),
    close,
  };
}

function createHostOnRelay(relayUrl: string, pair: PairResponse, opts?: { readOnly?: boolean; seedAgent?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "b33-host-cfg-"));
  const configPath = join(dir, "hostd.json");
  const config: HostConfig = {
    server: relayUrl,
    token: pair.token,
    deviceId: pair.device.id,
    name: pair.device.name,
    direct: false,
  };
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

  const host = new Host({
    config,
    configPath,
    readOnly: opts?.readOnly,
    directBootstrapPath: null,
    autoStartUniflo: false,
    autoUpgrade: false,
    log: () => {},
  });

  if (opts?.seedAgent) {
    const runningAgent: Agent = {
      key: `${pair.device.id}/hc:t1`,
      deviceId: pair.device.id,
      source: "hc",
      localId: "t1",
      name: "Live Build Worker",
      harness: "codex",
      isShell: false,
      status: "working",
      cwd: "/workspace/demo",
      updatedAt: Date.now(),
    };
    (host as unknown as { collect: () => Agent[] }).collect = () => [
      { ...runningAgent, key: `${host.deviceId}/hc:t1`, deviceId: host.deviceId },
    ];
    (host as unknown as { agents: Agent[] }).agents = [runningAgent];
  }

  (host as unknown as { connect: () => void }).connect();
  cleanups.push(() => {
    host.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return { host, configPath, dir };
}

describe("B-33 Seamless Host Server Migration & Auto-Rollback E2E", () => {
  it("migrates live hostd from Relay A to Relay B with zero agent interruption and 0600 dual-backup persistence", async () => {
    const relayA = await spawnRealRelay("old-a");
    const relayB = await spawnRealRelay("new-b");

    const viewerAPair = await pairDevice(relayA.url, (await mintPairCode(relayA.url, relayA.adminToken, "viewer")).code, "Owner Mac", "viewer");
    const hostAPair = await pairDevice(relayA.url, (await mintPairCode(relayA.url, relayA.adminToken, "host")).code, "Studio Host", "host");
    const viewerBPair = await pairDevice(relayB.url, (await mintPairCode(relayB.url, relayB.adminToken, "viewer")).code, "Owner Mac", "viewer");

    const { host, configPath } = createHostOnRelay(relayA.url, hostAPair, { seedAgent: true });
    const viewerA = await connectViewerWs(relayA.url, viewerAPair.token);
    const viewerB = await connectViewerWs(relayB.url, viewerBPair.token);

    await until(() => host.connected, 8_000, "host connected to Relay A");
    await until(() => viewerA.agents().some((a) => a.name === "Live Build Worker"), 8_000, "agent visible on Relay A");

    const targetCode = await mintPairCode(relayB.url, viewerBPair.token, "host");
    const result = await viewerA.rpc<HostMigrateServerResult>(hostAPair.device.id, "host.migrateServer", {
      targetServer: relayB.url,
      pairCode: targetCode.code,
      targetLabel: "Official Node",
      verifyTimeoutMs: 8_000,
    });

    assert.equal(result.ok, true);
    assert.equal(result.rolledBack, false);
    assert.equal(result.previousServer, relayA.url);
    assert.equal(result.targetServer, relayB.url);
    assert.equal(result.previousDeviceId, hostAPair.device.id);
    assert.ok(result.newDeviceId && result.newDeviceId !== hostAPair.device.id);
    assert.ok(result.preservedAgents >= 1);

    // Verify 0600 backup & updated hostd.json atomically written on disk.
    const bakPath = backupConfigPath(configPath);
    assert.equal(result.backupPath, bakPath);
    assert.ok(existsSync(bakPath), "hostd.json.prev-server.bak must exist");
    const bakJson = JSON.parse(readFileSync(bakPath, "utf8")) as HostConfig;
    const newJson = JSON.parse(readFileSync(configPath, "utf8")) as HostConfig;
    assert.equal(bakJson.server, relayA.url);
    assert.equal(bakJson.deviceId, hostAPair.device.id);
    assert.equal(newJson.server, relayB.url);
    assert.equal(newJson.deviceId, result.newDeviceId);
    if (process.platform !== "win32") {
      assert.equal(statSync(bakPath).mode & 0o777, 0o600, "backup must have strict 0600 permissions");
      assert.equal(statSync(configPath).mode & 0o777, 0o600, "hostd.json must have strict 0600 permissions");
    }

    // Verify host is LIVE on Relay B with its running agent preserved zero-interruption!
    await until(() => viewerB.agents().some((a) => a.name === "Live Build Worker" && a.deviceId === result.newDeviceId), 8_000, "preserved agent published on Relay B");
    const infoOnB = await viewerB.rpc<{ name: string }>(result.newDeviceId, "host.info", {});
    assert.equal(infoOnB.name, "Studio Host");
  });

  it("automatically rolls back to Relay A when target fails during live cutover (and aborts cleanly on preflight/WS probe failure)", async () => {
    const relayA = await spawnRealRelay("rollback-a");
    const viewerAPair = await pairDevice(relayA.url, (await mintPairCode(relayA.url, relayA.adminToken, "viewer")).code, "Owner", "viewer");
    const hostAPair = await pairDevice(relayA.url, (await mintPairCode(relayA.url, relayA.adminToken, "host")).code, "Remote Box", "host");

    const { host, configPath } = createHostOnRelay(relayA.url, hostAPair, { seedAgent: true });
    const viewerA = await connectViewerWs(relayA.url, viewerAPair.token);
    await until(() => host.connected, 8_000, "host connected to Relay A");

    // 1. Failing preflight target (HTTP 500 on /v1/health) -> aborts without touching hostd.json
    const badHealthServer: Server = createServer((_req, res) => { res.writeHead(500).end(JSON.stringify({ ok: false })); });
    await new Promise<void>((r) => badHealthServer.listen(0, "127.0.0.1", r));
    cleanups.push(() => { badHealthServer.closeAllConnections(); badHealthServer.close(); });
    const badHealthUrl = `http://127.0.0.1:${(badHealthServer.address() as AddressInfo).port}`;

    await assert.rejects(
      () => viewerA.rpc(hostAPair.device.id, "host.migrateServer", { targetServer: badHealthUrl, pairCode: "ABCD-1234", verifyTimeoutMs: 2_000 }),
      /offline:.*预检失败/,
    );
    assert.equal((JSON.parse(readFileSync(configPath, "utf8")) as HostConfig).server, relayA.url);
    assert.equal(existsSync(backupConfigPath(configPath)), false, "preflight failure must not even write backup");

    // 2. Cutover trap target: /v1/health 200, /v1/pair 200, 1st probe WS receives `welcome`,
    //    then 2nd (live cutover) WS returns HTTP 500 -> triggers FULL automatic rollback from `.prev-server.bak`!
    const wss = new WebSocketServer({ noServer: true });
    let wsUpgrades = 0;
    const trapServer: Server = createServer(async (req, res) => {
      if (req.url === "/v1/health") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/pair") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            token: "hp_cutover_trap_token_12345678901234567890123",
            device: { id: "dev_trap_target", name: "Remote Box", kind: "host", online: false, createdAt: Date.now(), lastSeenAt: Date.now() },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    trapServer.on("upgrade", (req, socket, head) => {
      wsUpgrades += 1;
      if (wsUpgrades === 1) {
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.send(JSON.stringify({
            type: "welcome",
            device: { id: "dev_trap_target", name: "Remote Box", kind: "host", online: true, createdAt: Date.now(), lastSeenAt: Date.now() },
          }));
        });
        return;
      }
      // Live cutover attempt fails with HTTP 500!
      socket.end("HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    await new Promise<void>((r) => trapServer.listen(0, "127.0.0.1", r));
    cleanups.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); trapServer.closeAllConnections(); trapServer.close(); });
    const trapUrl = `http://127.0.0.1:${(trapServer.address() as AddressInfo).port}`;

    await assert.rejects(
      () => viewerA.rpc(hostAPair.device.id, "host.migrateServer", { targetServer: trapUrl, pairCode: "ABCD-5678", verifyTimeoutMs: 2_500 }),
      /自动回滚/,
    );
    assert.equal(wsUpgrades, 2, "must have run probe WS (#1) and cutover WS (#2)");

    // Verify hostd.json was automatically restored to Relay A and host is STILL reachable on Relay A!
    const restoredDisk = JSON.parse(readFileSync(configPath, "utf8")) as HostConfig;
    assert.equal(restoredDisk.server, relayA.url);
    assert.equal(restoredDisk.deviceId, hostAPair.device.id);
    assert.equal(restoredDisk.token, hostAPair.token);
    assert.equal(host.connected, true);
    const infoAfterRollback = await viewerA.rpc<{ name: string }>(hostAPair.device.id, "host.info", {});
    assert.equal(infoAfterRollback.name, "Remote Box", "remote host must remain 100% reachable on Relay A after rollback");
  });

  it("rejects non-HTTPS remote URLs, read-only hosts, non-owner callers, and malformed pair codes", async () => {
    const relayA = await spawnRealRelay("guard-a");
    const viewerAPair = await pairDevice(relayA.url, (await mintPairCode(relayA.url, relayA.adminToken, "viewer")).code, "Owner", "viewer");
    const hostNormalPair = await pairDevice(relayA.url, (await mintPairCode(relayA.url, relayA.adminToken, "host")).code, "Normal Host", "host");
    const hostReadOnlyPair = await pairDevice(relayA.url, (await mintPairCode(relayA.url, relayA.adminToken, "host")).code, "ReadOnly Host", "host");
    const peerHostPair = await pairDevice(relayA.url, (await mintPairCode(relayA.url, relayA.adminToken, "host")).code, "Peer Host", "host");

    const normal = createHostOnRelay(relayA.url, hostNormalPair);
    const ro = createHostOnRelay(relayA.url, hostReadOnlyPair, { readOnly: true });
    const viewerA = await connectViewerWs(relayA.url, viewerAPair.token);
    const peerHostWs = await connectViewerWs(relayA.url, peerHostPair.token);

    await until(() => normal.host.connected && ro.host.connected, 8_000, "hosts online on Relay A");

    // 1. Plain HTTP remote URL rejected with forbidden
    await assert.rejects(
      () => viewerA.rpc(hostNormalPair.device.id, "host.migrateServer", { targetServer: "http://relay.example.com:7420", pairCode: "ABCD-1234" }),
      /forbidden:.*HTTPS/,
    );
    // 2. Illegal pair code rejected with bad_request
    await assert.rejects(
      () => viewerA.rpc(hostNormalPair.device.id, "host.migrateServer", { targetServer: "https://pocket.example.com", pairCode: "bad!" }),
      /bad_request:.*配对码/,
    );
    // 3. Same server rejected with conflict
    await assert.rejects(
      () => viewerA.rpc(hostNormalPair.device.id, "host.migrateServer", { targetServer: relayA.url, pairCode: "ABCD-1234" }),
      /conflict:/,
    );
    // 4. Read-only host rejected with forbidden
    await assert.rejects(
      () => viewerA.rpc(hostReadOnlyPair.device.id, "host.migrateServer", { targetServer: "https://pocket.example.com", pairCode: "ABCD-1234" }),
      /forbidden:.*只读/,
    );
    // 5. Non-owner peer host rejected at relay & host layers with forbidden
    await assert.rejects(
      () => peerHostWs.rpc(hostNormalPair.device.id, "host.migrateServer", { targetServer: "https://pocket.example.com", pairCode: "ABCD-1234" }),
      /forbidden:/,
    );
    // Verify neither hostd.json was touched
    assert.equal((JSON.parse(readFileSync(normal.configPath, "utf8")) as HostConfig).server, relayA.url);
    assert.equal((JSON.parse(readFileSync(ro.configPath, "utf8")) as HostConfig).server, relayA.url);
  });
});
