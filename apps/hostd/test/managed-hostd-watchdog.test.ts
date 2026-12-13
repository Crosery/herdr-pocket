import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { linkTarget, setLink } from "@herdr-pocket/update";
import { defaultUpdateHostd } from "../src/toolUpdate.ts";
import {
  armWatchdog,
  runWatchdog,
  readWatchdog,
  serviceIsOwner,
  serviceLaunch,
  healthy,
  type RuntimeHealth,
} from "../src/hostdWatchdog.ts";

const from = "1.0.0",
  to = "1.1.0";
const current = `releases/${from}`,
  next = `releases/${to}`;
const old: RuntimeHealth = {
  ok: true,
  version: from,
  release: current,
  deviceId: "d1",
  pid: 101,
  relayReady: true,
  busy: false,
};
const replacement = { ...old, pid: 202, version: to, release: next };
const plan = { current, next, from, to };

test("observed service ownership requires matching PID and current install on each platform", () => {
  const cli = "/managed/current/apps/hostd/src/cli.ts";
  const systemd = `MainPID=101\nRestart=always\nActiveState=active\nExecStart={ path=/bin/node ; argv[]=/bin/node --no-warnings ${cli} run ; }`;
  const launchd = `state = running\n\tpid = 101\n\targuments = {\n\t\t${cli}\n\t\trun\n\t}\n\tproperties = keepalive | runatload`;
  for (const [platform, text] of [
    ["linux", systemd],
    ["darwin", launchd],
  ] as const) {
    assert.ok(serviceIsOwner(platform, text, cli, 101));
    assert.equal(serviceIsOwner(platform, text, cli, 10), false);
    assert.equal(serviceIsOwner(platform, text, `/other${cli}`, 101), false);
    assert.equal(serviceIsOwner(platform, text.replace(cli, `/other${cli}`), cli, 101), false);
    assert.equal(serviceIsOwner(platform, text.replace("always", "no").replace("keepalive", "none"), cli, 101), false);
  }
  assert.ok(serviceIsOwner("win32", { ok: true, child: 101, pid: 100 }, cli, 101));
  assert.equal(serviceIsOwner("win32", { ok: true, child: 100, pid: 101 }, cli, 101), false);
  assert.equal(serviceIsOwner("freebsd", systemd, cli, 101), false);
  const args = ["/bin/node", "--no-warnings", "/guard path/worker.ts", "one"];
  assert.ok(serviceLaunch("linux", "one", args).includes("systemd-run"));
  assert.ok(serviceLaunch("darwin", "one", args).includes("launchctl"));
  assert.deepEqual(serviceLaunch("win32", "one", args), args);
});

test("only a new process of the right device and physical release with RPC and relay welcome can confirm", () => {
  const expected = { ...plan, ...{ oldPid: old.pid, deviceId: old.deviceId } };
  assert.ok(healthy(replacement, expected));
  for (const bad of [
    { ok: false },
    { pid: old.pid },
    { pid: 0 },
    { version: from },
    { deviceId: "wrong" },
    { relayReady: false },
    { release: `${next}+other` },
  ]) {
    assert.equal(healthy({ ...replacement, ...bad }, expected), false);
  }
});

test("unmanaged or unverifiable services do not run the updater or report a pending restart", async () => {
  let updates = 0;
  const result = await defaultUpdateHostd(undefined, {
    findLayout: () => ({ root: join(tmpdir(), "unmanaged-fixture") }),
    runUpdate: async () => {
      updates++;
      return { from, to, changed: true };
    },
  });
  assert.equal(updates, 0);
  assert.equal(result.status, "failed");
});

for (const scenario of [
  "healthy",
  "timeout",
  "rpc-errors",
  "superseded",
  "busy",
  "restart-failed",
  "rollback-failed",
] as const) {
  test(`guarded restart with a real pair of release links: ${scenario}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "hostd-guard-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const version of [from, to, "2.0.0"]) {
      const dir = join(root, "releases", version);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
    }
    setLink(root, "current", current);
    const ticket = await armWatchdog(root, plan, old, { launch: async (_id, ready) => ready() });
    assert.equal(readWatchdog(root)?.id, ticket.id);
    setLink(root, "previous", current);
    setLink(root, "current", next);
    let now = 0,
      restarts = 0,
      probes = 0;
    const status = await runWatchdog(root, ticket, {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      restart: async () => {
        restarts++;
        if (scenario === "restart-failed" && restarts === 1) throw new Error("manager refused");
      },
      owned: async () => true,
      probe: async () => {
        probes++;
        if (!restarts) return { ...old, busy: scenario === "busy" };
        if (scenario === "superseded") setLink(root, "current", "releases/2.0.0");
        if (scenario === "rollback-failed" || (scenario === "rpc-errors" && restarts === 1))
          throw new Error("peer unavailable");
        if (restarts > 1) return { ...old, pid: 303 };
        return { ...replacement, relayReady: scenario === "healthy" && probes >= 4 };
      },
    });
    if (scenario === "superseded") {
      assert.equal(status, "superseded");
      assert.equal(linkTarget(root, "current"), "releases/2.0.0");
      assert.equal(restarts, 1);
    } else if (scenario === "healthy") {
      assert.equal(status, "healthy");
      assert.equal(linkTarget(root, "current"), next);
      assert.equal(restarts, 1);
    } else {
      assert.equal(linkTarget(root, "current"), current);
      assert.equal(
        status,
        scenario === "busy" ? "deferred" : scenario === "rollback-failed" ? "failed" : "rolled_back",
      );
      assert.equal(restarts, scenario === "busy" ? 0 : 2);
    }
    assert.ok(probes < 256, "retry work has a hard bound");
    assert.ok(!readFileSync(join(root, ".hostd-watch.json"), "utf8").includes("peer unavailable"));
    if (status !== "superseded") assert.equal(readWatchdog(root)?.status, status);
  });
}

test("health is served by the actual host.info handler and only a welcome on this connection counts", async (t) => {
  const { Host, HOSTD_VERSION } = await import("../src/host.ts");
  const { WebSocketServer } = await import("ws");
  const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(relay, "listening");
  const address = relay.address();
  assert.ok(address && typeof address === "object");
  const host = new Host({
    config: { deviceId: "d1", token: "fixture", server: `http://127.0.0.1:${address.port}`, name: "host" },
    autoStartUniflo: false,
    directBootstrapPath: null,
    autoUpgrade: false,
    log() {},
  });
  t.after(() => {
    host.stop();
    for (const client of relay.clients) client.terminate();
    relay.close();
  });
  const connect = () => (host as unknown as { connect(): void }).connect();
  const client = () => (host as unknown as { ws: import("ws").WebSocket }).ws;
  const first = once(relay, "connection");
  connect();
  const [server] = await first;
  await once(client(), "open");
  assert.equal((await host.upgradeHealth()).relayReady, false);
  const welcome = once(client(), "message");
  server.send(JSON.stringify({ type: "welcome", device: { id: "d1", kind: "host" } }));
  await welcome;
  const state = await host.upgradeHealth();
  assert.equal(state.relayReady, true);
  assert.equal(state.version, HOSTD_VERSION);
  assert.equal(state.pid, process.pid);
  assert.equal(state.deviceId, "d1");
  assert.equal(state.busy, false);
  const closed = once(client(), "close");
  server.close();
  await closed;
  assert.equal((await host.upgradeHealth()).relayReady, false);
  host.callLocal = async () => {
    throw new Error("local RPC not ready");
  };
  await assert.rejects(host.upgradeHealth(), /local RPC not ready/);
});
