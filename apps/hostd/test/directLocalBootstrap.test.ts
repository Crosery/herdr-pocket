import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { DIRECT_FROM_PHONE, DIRECT_PATH, DirectCipher } from "@herdr-pocket/protocol";
import { WebSocket } from "ws";
import { DirectServer, isLoopbackAddress, localDirectKey, localDirectProof, nodeAead } from "../src/direct.ts";

function server(path: string | null) {
  return new DirectServer({
    port: 0,
    hostId: () => "host-local",
    onFrame: () => {},
    onClose: () => {},
    localBootstrapPath: path,
  });
}

function dialLocal(port: number, token: string, opts: { nonce?: string; proof?: string; device?: string } = {}) {
  const nonce = opts.nonce ?? randomBytes(16).toString("hex");
  const proof = opts.proof ?? localDirectProof(token, nonce);
  const device = opts.device ?? "desktop-1";
  const url = `ws://127.0.0.1:${port}${DIRECT_PATH}?local=1&device=${encodeURIComponent(device)}&nonce=${nonce}&proof=${proof}`;
  const ws = new WebSocket(url);
  const cipher = new DirectCipher(nodeAead, new Uint8Array(localDirectKey(token, nonce)), DIRECT_FROM_PHONE);
  return new Promise<{ ok: true; welcome: string; ws: WebSocket } | { ok: false; status: number }>((resolve) => {
    ws.on("error", () => {});
    ws.on("unexpected-response", (_q, res) => resolve({ ok: false, status: res.statusCode ?? 0 }));
    ws.on("message", (d) => {
      const text = cipher.open(new Uint8Array(d as Buffer));
      resolve({ ok: true, welcome: text ?? "UNREADABLE", ws });
    });
  });
}

test("isLoopbackAddress accepts only loopback peers", () => {
  for (const a of ["127.0.0.1", "127.8.9.1", "::1", "::ffff:127.0.0.1"]) assert.equal(isLoopbackAddress(a), true, a);
  for (const a of ["192.168.1.5", "10.0.0.1", "100.64.0.1", "::ffff:192.168.1.5", "fe80::1", "0.0.0.0", "", undefined, null, "127.0.0.1.evil"]) {
    assert.equal(isLoopbackAddress(a as string), false, String(a));
  }
});

test("hostd publishes a 0600 bootstrap file atomically and removes it on a clean stop", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hp-direct-local-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "hostd-direct.json");
  const s = server(path);
  await s.start();
  const file = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  assert.equal(file.hostId, "host-local");
  assert.equal(file.port, s.port);
  assert.match(String(file.token), /^[0-9a-f]{64}$/);
  assert.equal(file.pid, process.pid);
  assert.equal(typeof file.updatedAt, "number");
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(
    (await import("node:fs")).readdirSync(dir).filter((n) => n.endsWith(".tmp")),
    [],
    "no temp file left behind",
  );
  s.stop();
  assert.equal(existsSync(path), false);
});

test("a loopback client with a valid HMAC proof opens a sealed link without any relay ticket", async (t) => {
  const s = server(null);
  await s.start();
  t.after(() => s.stop());
  const token = s.localBootstrapToken!;
  const r = await dialLocal(s.port!, token);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(JSON.parse(r.welcome).device, "host-local");
    assert.deepEqual(s.connected(), ["desktop-1"]);
    r.ws.close();
  }
});

test("wrong proof, wrong token, reused nonce or bad device id is refused before the socket opens", async (t) => {
  const s = server(null);
  await s.start();
  t.after(() => s.stop());
  const token = s.localBootstrapToken!;
  const other = randomBytes(32).toString("hex");
  assert.deepEqual(await dialLocal(s.port!, other), { ok: false, status: 401 }, "proof from another token");
  assert.deepEqual(await dialLocal(s.port!, token, { proof: "0".repeat(64) }), { ok: false, status: 401 });
  assert.deepEqual(await dialLocal(s.port!, token, { device: "bad device/.." }), { ok: false, status: 401 });
  const nonce = randomBytes(16).toString("hex");
  const first = await dialLocal(s.port!, token, { nonce });
  assert.equal(first.ok, true);
  if (first.ok) first.ws.close();
  assert.deepEqual(await dialLocal(s.port!, token, { nonce }), { ok: false, status: 401 }, "a nonce is single use");
});

test("the local token is never accepted from a non-loopback peer", async (t) => {
  const s = server(null);
  await s.start();
  t.after(() => s.stop());
  const token = s.localBootstrapToken!;
  const verify = (s as unknown as { verifyLocal: (u: URL, a?: string) => unknown }).verifyLocal.bind(s);
  const mk = () => {
    const nonce = randomBytes(16).toString("hex");
    return new URL(`ws://x${DIRECT_PATH}?local=1&device=d1&nonce=${nonce}&proof=${localDirectProof(token, nonce)}`);
  };
  for (const remote of ["192.168.1.20", "10.1.2.3", "100.100.1.1", "::ffff:10.0.0.2", "fe80::1", undefined]) {
    assert.equal(verify(mk(), remote), null, `remote ${String(remote)} must need a relay ticket`);
  }
  assert.notEqual(verify(mk(), "::ffff:127.0.0.1"), null);
  assert.notEqual(verify(mk(), "::1"), null);
});
