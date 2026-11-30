import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DIRECT_LOCAL_AUTH_LABEL, DIRECT_LOCAL_KEY_LABEL } from "@herdr-pocket/protocol";
import {
  chooseRpcRoute,
  deriveLocalDirectAuth,
  localDirectQuery,
  shouldCloseDirectOnRelayHostOffline,
} from "../src/lib/direct.ts";

test("loopback bootstrap auth matches hostd's HMAC derivation and never puts the token on the wire", async () => {
  const token = randomBytes(32).toString("hex");
  const nonce = randomBytes(16).toString("hex");
  const auth = await deriveLocalDirectAuth(token, nonce);
  assert.ok(auth);
  const tk = Buffer.from(token, "hex");
  assert.equal(auth.proof, createHmac("sha256", tk).update(`${DIRECT_LOCAL_AUTH_LABEL}${nonce}`).digest("hex"));
  assert.deepEqual(Buffer.from(auth.key), createHmac("sha256", tk).update(`${DIRECT_LOCAL_KEY_LABEL}${nonce}`).digest());
  assert.equal(auth.key.length, 32);
  const q = localDirectQuery("desk 1", auth);
  assert.match(q, /^local=1&device=desk%201&nonce=[0-9a-f]{32}&proof=[0-9a-f]{64}$/);
  assert.equal(q.includes(token), false);

  const fresh = await deriveLocalDirectAuth(token);
  assert.ok(fresh && /^[0-9a-f]{32}$/.test(fresh.nonce) && fresh.nonce !== nonce, "a fresh random nonce per dial");
  assert.equal(await deriveLocalDirectAuth("not-hex"), null);
});

test("an open direct link carries RPCs while the public relay is reconnecting", () => {
  // Relay down + healthy loopback link: never "当前未连上服务器".
  assert.equal(chooseRpcRoute({ linkOpen: true, relayReady: false, signalingMethod: false, preferRelay: false }), "direct");
  // Congested / degraded / bulk preference only applies when the relay is actually up.
  assert.equal(chooseRpcRoute({ linkOpen: true, relayReady: false, signalingMethod: false, preferRelay: true }), "direct");
  assert.equal(chooseRpcRoute({ linkOpen: true, relayReady: true, signalingMethod: false, preferRelay: true }), "relay");
  assert.equal(chooseRpcRoute({ linkOpen: true, relayReady: true, signalingMethod: false, preferRelay: false }), "direct");
  assert.equal(chooseRpcRoute({ linkOpen: false, relayReady: true, signalingMethod: false, preferRelay: false }), "relay");
  assert.equal(chooseRpcRoute({ linkOpen: true, relayReady: true, signalingMethod: true, preferRelay: false }), "relay");
});

test("a relay-side 'host offline' never tears down a healthy 127.0.0.1 loopback link", () => {
  assert.equal(shouldCloseDirectOnRelayHostOffline({ open: true, linkKind: "local" }), false);
  assert.equal(shouldCloseDirectOnRelayHostOffline({ open: false, linkKind: "local" }), true);
  assert.equal(shouldCloseDirectOnRelayHostOffline({ open: true, linkKind: "lan-p2p" }), true);
  assert.equal(shouldCloseDirectOnRelayHostOffline({ open: true, linkKind: "webrtc-p2p" }), true);
  assert.equal(shouldCloseDirectOnRelayHostOffline(null), false);
});

test("window-focus / wake pong grace: late timers and live frames never cause a false disconnect", async () => {
  const { pongDeadlineVerdict } = await import("../src/lib/relay.ts");
  // A frame arrived after the ping: alive, even if the pong itself is still queued.
  assert.equal(pongDeadlineVerdict({ sentAt: 1000, lastSeen: 1500, firedAt: 7000, dueAt: 7000 }), "alive");
  // The deadline timer ran 40 s late (App Nap): re-check instead of dropping.
  assert.equal(pongDeadlineVerdict({ sentAt: 1000, lastSeen: 900, firedAt: 47_000, dueAt: 7000 }), "recheck");
  // On time and silent: a real timeout.
  assert.equal(pongDeadlineVerdict({ sentAt: 1000, lastSeen: 900, firedAt: 7050, dueAt: 7000 }), "reconnect");

  const src = readFileSync(new URL("../src/lib/relay.ts", import.meta.url), "utf8");
  const grace = Number(/const WAKE_PONG_TIMEOUT_MS = ([\d_]+);/.exec(src)?.[1]?.replace(/_/g, ""));
  assert.ok(grace >= 5000, `wake pong grace must allow a full ~5 s round trip, got ${grace}`);
  assert.match(src, /this\.ping\(WAKE_PONG_TIMEOUT_MS, `\$\{cause\}: no pong`, true\)/, "wake restarts a stale pre-sleep deadline");
  assert.match(src, /setTimeout\(\(\) => this\.tryLocalDirect\(\), 0\)/, "a dropped relay socket re-dials the loopback link");
});
