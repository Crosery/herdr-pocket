import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import { Relay } from "../src/server.ts";
import type { Device, PairResponse, ServerFrame } from "@herdr-pocket/protocol";

async function service(t: TestContext) {
  const admin = randomBytes(24).toString("hex");
  const relay = new Relay({ dbPath: ":memory:", adminToken: admin, log() {} });
  const base = `http://127.0.0.1:${await relay.listen(0, "127.0.0.1")}`;
  const sockets: WebSocket[] = [];
  t.after(async () => { for (const s of sockets) s.terminate(); await relay.close(); });
  async function api(path: string, token?: string, body?: unknown) {
    const r = await fetch(base + path, {
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    return { status: r.status, json: await r.json() as Record<string, unknown> };
  }
  async function pair(kind: Device["kind"]) {
    const { code } = (await api("/v1/pair/codes", admin, { kind })).json;
    const r = await api("/v1/pair", undefined, { kind, code, name: kind });
    assert.equal(r.status, 200);
    return r.json as unknown as PairResponse;
  }
  const connect = (who: PairResponse) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/v1/ws`, { headers: { Authorization: `Bearer ${who.token}` } });
    sockets.push(ws);
    return ws;
  };
  return { api, pair, connect, admin };
}
function incoming(ws: WebSocket, accept: (frame: ServerFrame) => boolean) {
  return new Promise<ServerFrame>((resolve) => {
    const handle = (data: Buffer) => {
      const frame = JSON.parse(data.toString()) as ServerFrame;
      if (accept(frame)) { ws.off("message", handle); resolve(frame); }
    };
    ws.on("message", handle);
  });
}
test("host version summaries reach online viewers and late snapshots with a strict projection", { timeout: 5000 }, async (t) => {
  const { pair, connect } = await service(t);
  const computer = await pair("host"), phone = await pair("viewer");
  const viewer = connect(phone);
  await incoming(viewer, (f) => f.type === "snapshot");
  const host = connect(computer);
  await once(host, "open");
  const send = (who: WebSocket) => who.send(JSON.stringify({ type: "hello", version: 1, appVersion: "1.0.0",
    tools: { hc: "1.2.0", app: "invalid", other: "secret", latest: { hc: "1.3.0", checkedAt: 42, url: "private" } } }));
  const msg = incoming(viewer, (f) => f.type === "device" && f.device.id === computer.device.id && f.device.version === "1.0.0");
  send(host);
  const expected = { hc: "1.2.0", latest: { hc: "1.3.0", checkedAt: 42 } };
  const frame = await msg;
  assert.ok(frame.type === "device");
  assert.deepEqual(frame.device.tools, expected);
  const other = connect(await pair("viewer"));
  const snapshot = await incoming(other, (f) => f.type === "snapshot");
  assert.ok(snapshot.type === "snapshot");
  assert.deepEqual(snapshot.devices.find((d) => d.id === computer.device.id)?.tools, expected);
  const spoof = incoming(other, (f) => f.type === "device" && f.device.id === phone.device.id);
  send(viewer);
  const ignored = await spoof;
  assert.ok(ignored.type === "device");
  assert.equal(ignored.device.tools, undefined);
});

const config = "/v1/assistant/config";
const endpoint = "/v1/assistant/connectors/test";
const kinds = ["feishu", "wechat", "slack", "telegram", "qq", "discord", "email", "rss", "webhook"];
test("account and subscription details survive a real config update and a second authenticated read", async (t) => {
  const { api, pair, admin } = await service(t);
  const { token } = await pair("viewer");
  const connectors = kinds.map((kind, i) => ({
    kind, id: `c-${i}`, label: `Channel ${i}`, enabled: i % 2 === 0,
    role: i % 2 ? "subscription" : "im", accountHint: `hint ${i}`, lastTestedAt: i + 1, lastTestOk: i % 2 !== 0,
    lastTestMessage: `result ${i}`,
  }));
  const legacy = { id: "legacy", kind: "rss", enabled: false, label: "original" };
  const { rev } = (await api(config, token)).json;
  const r = await api(config, token, { rev, connectors: [...connectors, connectors[0],
    { ...legacy, role: "invalid", lastTestOk: "true", lastTestedAt: -1, accountHint: null, lastTestMessage: {} },
    { ...legacy, id: "bad", kind: "unknown" }] });
  assert.equal(r.status, 200);
  assert.deepEqual((await api(config, admin)).json.connectors, [...connectors, legacy]);
});

test("connector probes use the config access boundary, describe inbound readiness, and never save or send a message", async (t) => {
  const { api, pair, admin } = await service(t);
  const viewer = await pair("viewer"), host = await pair("host");
  const before = (await api(config, viewer.token)).json;
  for (const token of [undefined, "invalid", host.token]) {
    const tried = await api(endpoint, token, { kind: "webhook", label: "updates" });
    assert.equal(tried.status, 401);
    assert.equal(tried.status, (await api(config, token)).status);
  }
  for (const kind of kinds.filter((k) => k !== "rss")) {
    const input = { kind, label: "inbound" };
    const r = await api(endpoint, kind === "webhook" ? admin : viewer.token, kind === "webhook" ? input : { connector: input });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.match(String(r.json.message), /入站|回调/);
    assert.ok(Number.isSafeInteger(r.json.testedAt));
  }
  for (const item of [{}, { kind: "missing" }, { kind: "rss" }, { kind: "rss", endpoint: {} },
    { kind: "webhook", label: "x".repeat(65) }, { kind: "webhook", endpoint: "http://127.0.0.1/private?key=hidden" },
    { kind: "rss", endpoint: "https://name:hidden@pocket.example.com/feed" }, { kind: "email", endpoint: "bad address" }]) {
    const r = await api(endpoint, viewer.token, item);
    assert.equal(r.json.ok, false);
    assert.deepEqual(Object.keys(r.json).sort(), ["message", "ok", "testedAt"]);
    assert.doesNotMatch(JSON.stringify(r.json), /hidden|private/);
  }
  assert.deepEqual((await api(config, viewer.token)).json, before);
});

test("the public probe pins DNS, never follows a redirect, and never forwards credentials or a payload", async (t) => {
  const { ConnectorTester } = await import("../src/assistant/connectorTest.ts");
  const http = (await import("node:http")).default;
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.headers.host} ${req.url}`);
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    if (req.url === "/redirect") res.writeHead(302, { Location: "http://127.0.0.1/never" });
    else if (req.url === "/missing") res.writeHead(404);
    else if (req.url === "/timeout") return;
    else res.writeHead(200, { "Content-Type": "application/rss+xml" });
    res.flushHeaders();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as { port: number }).port;
  let resolutions = 0;
  const probe = new ConnectorTester({ lookup: async () => {
    resolutions++;
    return [{ address: "192.0.2.10", family: 4 }];
  }, timeoutMs: 350 });
  const native = http.request;
  const pinned: string[] = [];
  t.mock.method(http, "request", (opts: import("node:http").RequestOptions, cb: (res: import("node:http").IncomingMessage) => void) => {
    pinned.push(String(opts.hostname));
    return native({ ...opts, hostname: "127.0.0.1", port }, cb);
  });
  for (const [kind, path, ok] of [["rss", "/feed", true], ["webhook", "/inbox", true], ["rss", "/redirect", false],
    ["rss", "/missing", false], ["rss", "/timeout", false]] as const) {
    const result = await probe.check({ kind, label: "fixture", endpoint: `http://pocket.example.com${path}` });
    assert.equal(result.ok, ok, result.message);
    assert.doesNotMatch(result.message, /example|127\.0|feed|inbox|redirect|missing|timeout/);
  }
  assert.equal(resolutions, 5);
  assert.deepEqual(pinned, Array(5).fill("192.0.2.10"));
  assert.deepEqual(requests, ["GET pocket.example.com /feed", "HEAD pocket.example.com /inbox", "GET pocket.example.com /redirect",
    "GET pocket.example.com /missing", "GET pocket.example.com /timeout"]);
});

test("no socket for mixed answers, local aliases, hidden IPs, nonstandard ports or late DNS after a burst", async (t) => {
  const { ConnectorTester } = await import("../src/assistant/connectorTest.ts");
  let sockets = 0, calls = 0;
  for (const client of [(await import("node:https")).default, (await import("node:http")).default]) {
    t.mock.method(client, "request", () => { sockets++; throw new Error("unexpected socket"); });
  }
  const testUrl = "https://pocket.example.com/secret";
  const probe = new ConnectorTester({ lookup: async () => [
    { address: "192.0.2.1", family: 4 }, { address: "10.0.0.1", family: 4 },
  ] });
  for (const url of [testUrl, "file:///secret", "https://[::1]/", "http://[::ffff:127.0.0.1]/", "http://0x7f000001/",
    "http://169.254.169.254/", "https://localhost./", "http://192.0.2.1:8888", "http://[fc00::1]/"]) {
    const r = await probe.check({ kind: "rss", endpoint: url });
    assert.equal(r.ok, false);
    assert.doesNotMatch(r.message, /secret|example/);
  }
  let release!: () => void;
  const stalled = new Promise<void>((resolve) => { release = resolve; });
  const busy = new ConnectorTester({ timeoutMs: 50, lookup: async () => {
    calls++;
    await stalled;
    return [{ address: "192.0.2.1", family: 4 }];
  } });
  const results = await Promise.all(Array.from({ length: 1024 }, () => busy.check({ kind: "rss", endpoint: testUrl })));
  assert.ok(results.every((r) => !r.ok));
  assert.equal(calls, 8);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sockets, 0);
});
