/**
 * L2 Hermetic Safety-Net Suite: Transport, Direct/WebRTC/Relay Resilience & Identity.
 *
 * Covers: rpcCoalesce, direct, relay pure helpers, sessionStore, networkMeta,
 * deviceRole, and h5Identity using 4-quadrant boundaries and seeded PBT laws.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import type { Agent, Device } from "@herdr-pocket/protocol";

// Allow running in bare worktrees without node_modules while deferring to real react when installed.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND" && specifier === "react") {
        return { url: "herdr-test-stub:react", shortCircuit: true };
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url === "herdr-test-stub:react") {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }",
          "export function useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; }",
          "export function useEffect() {}",
          "export function useRef(init) { return { current: init }; }",
          "export function useCallback(fn) { return fn; }",
          "export function useMemo(fn) { return fn(); }",
          "export default { useSyncExternalStore, useState, useEffect, useRef, useCallback, useMemo };",
        ].join("\n"),
      };
    }
    return nextLoad(url, context);
  },
});

const { COALESCED_READ_METHODS, createReadCoalescer } = await import("../src/lib/rpcCoalesce.ts");
const {
  classifyDirectLinkKind,
  splitWebRtcRpcPayload,
  mergeWebRtcCandidates,
  deriveLocalDirectAuth,
  localDirectQuery,
  chooseRpcRoute,
  directFailureLogLevel,
  shouldCloseDirectOnRelayHostOffline,
} = await import("../src/lib/direct.ts");
const {
  shallowEqualAgent,
  agentSpaceTopologySig,
  agentsFromDirectList,
  countsAsDeliveredStreamEvent,
  normalizeServer,
  wsUrlFor,
  pongDeadlineVerdict,
} = await import("../src/lib/relay.ts");
const { desktopSessionStore } = await import("../src/lib/sessionStore.ts");
const {
  describeHostTransport,
  classifyLatency,
  summarizeDirectError,
  isOlderVersion,
} = await import("../src/lib/networkMeta.ts");
const { isDesktopPlatform, partitionDevices } = await import("../src/lib/deviceRole.ts");
const {
  extractScannedPair,
  inferRelayUrlFromLocation,
  recognizeWebDevice,
} = await import("../src/lib/h5Identity.ts");

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "host-a/hc:1",
    deviceId: "host-a",
    source: "hc",
    localId: "1",
    name: "worker-alpha",
    title: "worker-alpha",
    status: "idle",
    cwd: "/workspace/demo",
    where: "dev",
    ...overrides,
  };
}

function makeDevice(overrides: Partial<Device> = {}): Device {
  return {
    id: "dev-1",
    name: "Workstation",
    kind: "host",
    platform: "darwin",
    online: true,
    ...overrides,
  };
}

describe("rpcCoalesce: single-flight & exponential host backoff", () => {
  test("deduplicates concurrent identical coalesced reads regardless of key order", async () => {
    let clock = 1_000;
    const coalescer = createReadCoalescer(() => clock);
    let calls = 0;
    let resolveRpc!: (v: { ok: boolean }) => void;

    const runOne = () =>
      new Promise<{ ok: boolean }>((resolve) => {
        calls += 1;
        resolveRpc = resolve;
      });

    const p1 = coalescer.run("host-1", "session.children", { b: 2, a: 1, nested: { y: true, x: false } }, runOne);
    const p2 = coalescer.run("host-1", "session.children", { nested: { x: false, y: true }, a: 1, b: 2 }, runOne);
    assert.equal(calls, 1);
    assert.equal(coalescer.inflightCount(), 1);

    resolveRpc({ ok: true });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1, { ok: true });
    assert.deepEqual(r2, { ok: true });
    assert.equal(coalescer.inflightCount(), 0);

    // Subsequent call after settlement executes fresh.
    const p3 = coalescer.run("host-1", "session.children", { a: 1, b: 2, nested: { x: false, y: true } }, async () => {
      calls += 1;
      return { ok: true };
    });
    assert.deepEqual(await p3, { ok: true });
    assert.equal(calls, 2);
  });

  test("never coalesces write methods and bypasses cooldown for non-coalesced methods", async () => {
    let clock = 10_000;
    const coalescer = createReadCoalescer(() => clock);
    assert.equal(COALESCED_READ_METHODS.has("terminal.input"), false);
    assert.equal(COALESCED_READ_METHODS.has("spaces.list"), true);
    assert.equal(COALESCED_READ_METHODS.has("herdr.doc.get"), true);

    // Put (host-1, spaces.list, {}) into backoff cooldown via timeout.
    const timeoutErr = Object.assign(new Error("timed out"), { code: "timeout" });
    await assert.rejects(
      () => coalescer.run("host-1", "spaces.list", {}, () => Promise.reject(timeoutErr)),
      /timed out/,
    );

    // Same key fails fast during 1000ms cooldown without invoking exec.
    let readCalls = 0;
    await assert.rejects(
      () =>
        coalescer.run("host-1", "spaces.list", {}, async () => {
          readCalls += 1;
          return "should-not-run";
        }),
      (err: unknown) => (err as { code?: string }).code === "timeout",
    );
    assert.equal(readCalls, 0);

    // Interactive write bypasses coalescer completely and runs concurrently.
    let writeCalls = 0;
    const [w1, w2] = await Promise.all([
      coalescer.run("host-1", "terminal.input", { text: "hi" }, async () => ++writeCalls),
      coalescer.run("host-1", "terminal.input", { text: "hi" }, async () => ++writeCalls),
    ]);
    assert.equal(writeCalls, 2);
    assert.deepEqual([w1, w2], [1, 2]);
  });

  test("exponential backoff doubles 1s->2s->4s->8s->15s cap and resets on success or resetHost", async () => {
    let clock = 100_000;
    const coalescer = createReadCoalescer(() => clock);
    const offlineErr = Object.assign(new Error("host offline"), { code: "offline" });

    const expectedDelays = [1_000, 2_000, 4_000, 8_000, 15_000, 15_000];
    for (const delay of expectedDelays) {
      await assert.rejects(
        () => coalescer.run("host-a", "spaces.list", {}, () => Promise.reject(offlineErr)),
        /host offline/,
      );
      clock += delay - 1;
      let ranEarly = false;
      await assert.rejects(() =>
        coalescer.run("host-a", "spaces.list", {}, async () => {
          ranEarly = true;
          return [];
        }),
      );
      assert.equal(ranEarly, false);
      clock += 1;
    }

    // Other hosts are isolated from host-a's cooldown.
    assert.deepEqual(
      await coalescer.run("host-b", "spaces.list", {}, async () => ["ok"]),
      ["ok"],
    );

    // Non-backoff errors (e.g., forbidden) do not enter cooldown.
    const forbiddenErr = Object.assign(new Error("denied"), { code: "forbidden" });
    await assert.rejects(
      () => coalescer.run("host-b", "spaces.list", {}, () => Promise.reject(forbiddenErr)),
      /denied/,
    );
    assert.deepEqual(
      await coalescer.run("host-b", "spaces.list", {}, async () => ["still-open"]),
      ["still-open"],
    );

    // resetHost clears only the targeted host; reset clears all.
    await assert.rejects(
      () => coalescer.run("host-a", "spaces.list", {}, () => Promise.reject(offlineErr)),
      /host offline/,
    );
    await assert.rejects(
      () => coalescer.run("host-c", "spaces.list", {}, () => Promise.reject(offlineErr)),
      /host offline/,
    );
    coalescer.resetHost("host-a");
    assert.equal(await coalescer.run("host-a", "spaces.list", {}, async () => "recovered"), "recovered");
    await assert.rejects(() => coalescer.run("host-c", "spaces.list", {}, async () => "blocked"));
    coalescer.reset();
    assert.equal(await coalescer.run("host-c", "spaces.list", {}, async () => "unblocked"), "unblocked");
  });

  test("handles circular params safely without crashing key canonicalization", async () => {
    const coalescer = createReadCoalescer(() => 1_000);
    const circular: Record<string, unknown> = { id: "x" };
    circular.self = circular;
    const out = await coalescer.run("host-1", "agent.models", circular, async () => "ok");
    assert.equal(out, "ok");
  });
});

describe("direct: link classification, payload splitting, SDP candidate merge & auth", () => {
  test("classifyDirectLinkKind covers loopback, LAN, CGNAT/Tailscale VPN, bracketed IPv6 and WebRTC", () => {
    assert.equal(classifyDirectLinkKind("webrtc:p2p", "webrtc"), "webrtc-p2p");
    assert.equal(classifyDirectLinkKind("127.0.0.1", "webrtc"), "webrtc-p2p");
    assert.equal(classifyDirectLinkKind("127.0.0.1", "ws"), "local");
    assert.equal(classifyDirectLinkKind("localhost", "ws"), "local");
    assert.equal(classifyDirectLinkKind("::1", "ws"), "local");
    assert.equal(classifyDirectLinkKind("[::1]", "ws"), "local");
    assert.equal(classifyDirectLinkKind("100.64.0.1", "ws"), "vpn-p2p");
    assert.equal(classifyDirectLinkKind("100.127.255.254", "ws"), "vpn-p2p");
    assert.equal(classifyDirectLinkKind("100.63.255.255", "ws"), "lan-p2p");
    assert.equal(classifyDirectLinkKind("100.128.0.1", "ws"), "lan-p2p");
    assert.equal(classifyDirectLinkKind("[fd7a:115c:a1e0::1]", "ws"), "vpn-p2p");
    assert.equal(classifyDirectLinkKind("192.0.2.42", "ws"), "lan-p2p");
    assert.equal(classifyDirectLinkKind("198.51.100.8", "ws"), "lan-p2p");
  });

  test("splitWebRtcRpcPayload preserves concatenation, UTF-8 byte ceiling, and surrogate pairs (seeded PBT)", () => {
    const rng = mulberry32(0x1234abcd);
    const encoder = new TextEncoder();
    const alphabet = ["a", "Z", "0", '"', "\\", "\n", "中", "界", "🚀", "🧪"];

    for (let trial = 0; trial < 40; trial += 1) {
      const len = 100 + Math.floor(rng() * 14_000);
      let s = "";
      for (let i = 0; i < len; i += 1) {
        s += alphabet[Math.floor(rng() * alphabet.length)]!;
      }
      const maxChars = 4096;
      const maxBytes = 8192;
      const chunks = splitWebRtcRpcPayload(s, maxChars, maxBytes);

      assert.equal(chunks.join(""), s);
      for (const part of chunks) {
        assert.ok(part.length > 0, "no empty chunks");
        assert.ok(part.length <= maxChars, `chunk chars ${part.length} <= ${maxChars}`);
        assert.ok(encoder.encode(part).byteLength <= maxBytes, `chunk UTF-8 bytes <= ${maxBytes}`);
        const lastCode = part.charCodeAt(part.length - 1);
        assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false);
      }
    }

    assert.deepEqual(splitWebRtcRpcPayload(""), [""]);
    assert.deepEqual(splitWebRtcRpcPayload('{"ok":true}'), ['{"ok":true}']);
  });

  test("mergeWebRtcCandidates filters virtual/TUN IPs, deduplicates, preserves EOL and end-of-candidates", () => {
    const baseSdp = [
      "v=0",
      "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
      "a=candidate:1 1 udp 2122260223 198.18.0.1 50000 typ host",
      "a=candidate:2 1 udp 2122260223 169.254.1.9 50001 typ host",
      "a=candidate:3 1 udp 2122260223 192.0.2.10 50002 typ host",
      "a=end-of-candidates",
      "",
    ].join("\r\n");

    const gathered = [
      "candidate:3 1 udp 2122260223 192.0.2.10 50002 typ host",
      "a=candidate:4 1 udp 1686052607 198.19.0.2 50003 typ srflx",
      "candidate:5 1 udp 1686052607 198.51.100.7 50004 typ srflx",
      "   ",
      "a=candidate:5 1 udp 1686052607 198.51.100.7 50004 typ srflx",
    ];

    const merged = mergeWebRtcCandidates(baseSdp, gathered);
    assert.ok(merged.includes("\r\n"), "preserves CRLF");
    assert.equal(merged.includes("198.18.0.1"), false);
    assert.equal(merged.includes("198.19.0.2"), false);
    assert.equal(merged.includes("169.254.1.9"), false);
    assert.ok(merged.includes("a=candidate:3 1 udp 2122260223 192.0.2.10 50002 typ host"));
    assert.ok(merged.includes("a=candidate:5 1 udp 1686052607 198.51.100.7 50004 typ srflx"));
    assert.equal(merged.indexOf("198.51.100.7") < merged.indexOf("a=end-of-candidates"), true);

    // LF-only SDP stays LF-only and appends gathered candidates when no end-of-candidates exists.
    const lfMerged = mergeWebRtcCandidates("v=0\nm=application 9 DTLS/SCTP 5000", [
      "candidate:9 1 udp 100 203.0.113.5 6000 typ host",
    ]);
    assert.equal(lfMerged.includes("\r\n"), false);
    assert.ok(lfMerged.endsWith("\na=candidate:9 1 udp 100 203.0.113.5 6000 typ host"));
    // Preserves trailing newline if original SDP ended with one.
    const lfTrailing = mergeWebRtcCandidates("v=0\nm=application 9 DTLS/SCTP 5000\n", [
      "candidate:9 1 udp 100 203.0.113.5 6000 typ host",
    ]);
    assert.ok(lfTrailing.endsWith("a=candidate:9 1 udp 100 203.0.113.5 6000 typ host\n"));
  });

  test("deriveLocalDirectAuth & localDirectQuery: deterministic HMAC and invalid token rejection", async () => {
    const tokenHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const nonceHex = "fedcba9876543210fedcba9876543210";

    const a = await deriveLocalDirectAuth(tokenHex, nonceHex);
    const b = await deriveLocalDirectAuth(tokenHex.toUpperCase(), nonceHex);
    assert.ok(a && b);
    assert.equal(a.nonce, nonceHex);
    assert.equal(a.proof, b.proof);
    assert.equal(a.proof.length, 64);
    assert.equal(a.key.byteLength, 32);
    assert.deepEqual(a.key, b.key);

    // Different nonce yields distinct key and proof.
    const c = await deriveLocalDirectAuth(tokenHex, "00000000000000000000000000000000");
    assert.ok(c);
    assert.notEqual(c.proof, a.proof);
    assert.notDeepEqual(c.key, a.key);

    // Invalid hex tokens rejected cleanly (must be 64 hex chars).
    assert.equal(await deriveLocalDirectAuth("not-hex!"), null);
    assert.equal(await deriveLocalDirectAuth("0123456789abcdef"), null);
    assert.equal(await deriveLocalDirectAuth(""), null);

    // Query encoding escapes deviceId and never includes raw token.
    const qs = localDirectQuery("dev/a b&c", a);
    assert.equal(qs.includes(tokenHex), false);
    const params = new URLSearchParams(qs);
    assert.equal(params.get("local"), "1");
    assert.equal(params.get("nonce"), nonceHex);
    assert.equal(params.get("proof"), a.proof);
    assert.equal(params.get("device"), "dev/a b&c");
  });

  test("chooseRpcRoute, directFailureLogLevel, and shouldCloseDirectOnRelayHostOffline truth tables", () => {
    assert.equal(chooseRpcRoute({ linkOpen: false, relayReady: true, signalingMethod: false, preferRelay: false }), "relay");
    assert.equal(chooseRpcRoute({ linkOpen: true, relayReady: true, signalingMethod: false, preferRelay: false }), "direct");
    assert.equal(chooseRpcRoute({ linkOpen: true, relayReady: true, signalingMethod: true, preferRelay: false }), "relay");
    assert.equal(chooseRpcRoute({ linkOpen: true, relayReady: false, signalingMethod: true, preferRelay: false }), "relay");
    assert.equal(chooseRpcRoute({ linkOpen: true, relayReady: true, signalingMethod: false, preferRelay: true }), "relay");
    assert.equal(chooseRpcRoute({ linkOpen: true, relayReady: false, signalingMethod: false, preferRelay: true }), "direct");

    // directFailureLogLevel: first failure warns; identical repeat ignoring ms jitter debugs.
    assert.equal(directFailureLogLevel(1, "dial timed out after 3012ms", null), "warn");
    assert.equal(directFailureLogLevel(2, "dial timed out after 3099ms", "dial timed out after 3012ms"), "debug");
    assert.equal(directFailureLogLevel(2, "connection refused", "dial timed out after 3012ms"), "warn");

    // shouldCloseDirectOnRelayHostOffline: keep open local loopback alive; close all remote or closed links.
    assert.equal(shouldCloseDirectOnRelayHostOffline(null), false);
    assert.equal(shouldCloseDirectOnRelayHostOffline(undefined), false);
    assert.equal(shouldCloseDirectOnRelayHostOffline({ open: true, linkKind: "local" }), false);
    assert.equal(shouldCloseDirectOnRelayHostOffline({ open: false, linkKind: "local" }), true);
    assert.equal(shouldCloseDirectOnRelayHostOffline({ open: true, linkKind: "lan-p2p" }), true);
    assert.equal(shouldCloseDirectOnRelayHostOffline({ open: true, linkKind: "vpn-p2p" }), true);
    assert.equal(shouldCloseDirectOnRelayHostOffline({ open: true, linkKind: "webrtc-p2p" }), true);
  });
});

describe("relay pure helpers: reconciliation, URLs, and pong watchdog", () => {
  test("shallowEqualAgent detects changes across core fields, interaction, queuedItems, and listeningPorts", () => {
    const base = makeAgent({
      model: "alpha",
      thinkingLevel: "high",
      interaction: {
        kind: "choice",
        prompt: "Proceed?",
        choices: [{ key: "1", label: "Yes", selected: true }],
      },
      queuedItems: ["next task"],
      listeningPorts: [{ port: 3000, protocol: "http", pid: 123, title: "dev", url: "http://127.0.0.1:3000" }],
    });
    assert.equal(shallowEqualAgent(base, { ...base }), true);
    assert.equal(shallowEqualAgent(base, { ...base, status: "working" }), false);
    assert.equal(shallowEqualAgent(base, { ...base, model: "beta" }), false);
    assert.equal(
      shallowEqualAgent(base, {
        ...base,
        interaction: { kind: "choice", prompt: "Proceed?", choices: [{ key: "2", label: "No", selected: false }] },
      }),
      false,
    );
    assert.equal(shallowEqualAgent(base, { ...base, queuedItems: ["changed task"] }), false);
    assert.equal(
      shallowEqualAgent(base, {
        ...base,
        listeningPorts: [{ port: 3001, protocol: "http", pid: 123, title: "dev", url: "http://127.0.0.1:3001" }],
      }),
      false,
    );
  });

  test("agentSpaceTopologySig ignores status/cost churn and detects space/cwd/order changes", () => {
    const a1 = makeAgent({ key: "k1", where: "alpha", cwd: "/a", status: "idle", costUsd: 0.1 });
    const a2 = makeAgent({ key: "k2", where: "beta", cwd: "/b", status: "working", costUsd: 1.5 });
    // Churn in status/cost/turn does not change topology signature.
    assert.equal(
      agentSpaceTopologySig([a1, a2]),
      agentSpaceTopologySig([{ ...a1, status: "working", costUsd: 9.9 }, { ...a2, status: "idle" }]),
    );
    // Moving space or cwd changes topology signature.
    assert.notEqual(
      agentSpaceTopologySig([a1, a2]),
      agentSpaceTopologySig([{ ...a1, where: "gamma" }, a2]),
    );
    assert.notEqual(
      agentSpaceTopologySig([a1, a2]),
      agentSpaceTopologySig([{ ...a1, cwd: "/other" }, a2]),
    );
    assert.equal(agentSpaceTopologySig([]), "");
  });

  test("agentsFromDirectList rewrites deviceId & canonical key and filters malformed entries", () => {
    assert.equal(agentsFromDirectList("host-1", null), null);
    assert.equal(agentsFromDirectList("host-1", { agents: "bad" }), null);

    const parsed = agentsFromDirectList("host-real", {
      agents: [
        { key: "spoofed/hc:1", deviceId: "spoofed-host", source: "hc", localId: "1", name: "n1", status: "idle" },
        { source: "hc", name: "missing-localId" },
        { localId: "2", name: "missing-source" },
        null,
        { key: "other/uniflo:9", deviceId: "other", source: "uniflo", localId: "9", name: "n2", status: "working" },
      ],
    });
    assert.ok(parsed);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]!.deviceId, "host-real");
    assert.equal(parsed[0]!.key, "host-real/hc:1");
    assert.equal(parsed[1]!.deviceId, "host-real");
    assert.equal(parsed[1]!.key, "host-real/uniflo:9");
  });

  test("countsAsDeliveredStreamEvent distinguishes live terminal payload frames from control/meta frames", () => {
    assert.equal(countsAsDeliveredStreamEvent("terminal", { kind: "terminal_data", data: "hi" }), true);
    assert.equal(countsAsDeliveredStreamEvent("terminal", { kind: "terminal", text: "screen" }), true);
    assert.equal(countsAsDeliveredStreamEvent("terminal", { kind: "terminal_rows", rows: [] }), true);
    assert.equal(countsAsDeliveredStreamEvent("terminal", { kind: "stale" }), false);
    assert.equal(countsAsDeliveredStreamEvent("terminal", { kind: "alive" }), false);
    assert.equal(countsAsDeliveredStreamEvent("terminal", null), false);
    assert.equal(countsAsDeliveredStreamEvent("conversation", { kind: "events", events: [] }), true);
  });

  test("normalizeServer & wsUrlFor handle whitespace, trailing slashes, and query params", () => {
    assert.equal(normalizeServer("  "), "");
    assert.equal(normalizeServer("pocket.example.com///"), "https://pocket.example.com");
    assert.equal(normalizeServer("http://127.0.0.1:7310/"), "http://127.0.0.1:7310");
    assert.equal(normalizeServer("https://pocket.example.com/relay/"), "https://pocket.example.com/relay");

    assert.equal(
      wsUrlFor("https://pocket.example.com/", "/v1/ws", "tok+1/2"),
      "wss://pocket.example.com/v1/ws?token=tok%2B1%2F2",
    );
    assert.equal(
      wsUrlFor("http://127.0.0.1:7310/", "/v1/ws?role=viewer", "abc"),
      "ws://127.0.0.1:7310/v1/ws?role=viewer&token=abc",
    );
  });

  test("pongDeadlineVerdict exact boundaries around TIMER_GAP_MS (15000ms)", () => {
    const base = {
      sentAt: 10_000,
      lastSeen: 9_999,
      dueAt: 18_000,
      firedAt: 18_000,
    };
    // Exact boundary: frame at or after sentAt marks socket alive.
    assert.equal(pongDeadlineVerdict({ ...base, lastSeen: 10_000 }), "alive");
    assert.equal(pongDeadlineVerdict({ ...base, lastSeen: 17_500 }), "alive");
    // Exact boundary around TIMER_GAP_MS = 15_000ms.
    assert.equal(pongDeadlineVerdict({ ...base, firedAt: 18_000 + 14_999 }), "reconnect");
    assert.equal(pongDeadlineVerdict({ ...base, firedAt: 18_000 + 15_000 }), "reconnect");
    assert.equal(pongDeadlineVerdict({ ...base, firedAt: 18_000 + 15_001 }), "recheck");
  });
});

describe("sessionStore: persistence, legacy migration & write-failure resilience", () => {
  test("migrates valid legacy localStorage session once and removes legacy copy", async () => {
    let file: { server: string; token: string } | null = null;
    let legacy: string | null = JSON.stringify({ server: "https://pocket.example.com", token: "secret-tok" });
    const logs: string[] = [];

    const store = desktopSessionStore({
      load: async () => file,
      save: async (s) => {
        file = s;
      },
      clear: async () => {
        file = null;
      },
      legacyGet: () => legacy,
      legacyRemove: () => {
        legacy = null;
      },
      warn: (msg, data) => logs.push(`warn:${msg}:${JSON.stringify(data ?? {})}`),
      info: (msg, data) => logs.push(`info:${msg}:${JSON.stringify(data ?? {})}`),
    });

    const loaded = await store.load();
    assert.deepEqual(loaded, { server: "https://pocket.example.com", token: "secret-tok" });
    assert.deepEqual(file, { server: "https://pocket.example.com", token: "secret-tok" });
    assert.equal(legacy, null);
    assert.equal(logs.some((l) => l.includes("secret-tok")), false);
  });

  test("falls back to in-memory session when disk save fails, and clear() wipes both", async () => {
    let legacy: string | null = JSON.stringify({ server: "https://old.example.com", token: "old-tok" });
    const warns: string[] = [];
    const store = desktopSessionStore({
      load: async () => {
        throw new Error("EACCES");
      },
      save: async () => {
        throw new Error("EROFS");
      },
      clear: async () => {
        throw new Error("EIO");
      },
      legacyGet: () => legacy,
      legacyRemove: () => {
        legacy = null;
      },
      warn: (msg) => warns.push(msg),
      info: () => {},
    });

    await store.save({ server: "https://pocket.example.com", token: "mem-tok" });
    assert.equal(legacy, null);
    assert.deepEqual(await store.load(), { server: "https://pocket.example.com", token: "mem-tok" });

    await store.clear();
    assert.equal(await store.load(), null);
    assert.ok(warns.length >= 2);
  });

  test("drops corrupt or incomplete legacy payloads cleanly", async () => {
    let removed = 0;
    const store = desktopSessionStore({
      load: async () => null,
      save: async () => {},
      clear: async () => {},
      legacyGet: () => "{corrupt-json",
      legacyRemove: () => {
        removed += 1;
      },
      warn: () => {},
      info: () => {},
    });
    assert.equal(await store.load(), null);
    assert.equal(removed, 1);
  });
});

describe("networkMeta, deviceRole & h5Identity", () => {
  test("classifyLatency exact thresholds (0/1/80/81/220/221/NaN/Infinity)", () => {
    assert.equal(classifyLatency(null).level, "unknown");
    assert.equal(classifyLatency(undefined).level, "unknown");
    assert.equal(classifyLatency(NaN).level, "unknown");
    assert.equal(classifyLatency(Infinity).level, "unknown");
    assert.equal(classifyLatency(-1).level, "unknown");
    assert.equal(classifyLatency(0).level, "unknown");
    assert.equal(classifyLatency(1).level, "good");
    assert.equal(classifyLatency(80).level, "good");
    assert.equal(classifyLatency(81).level, "warn");
    assert.equal(classifyLatency(220).level, "warn");
    assert.equal(classifyLatency(221).level, "high");
  });

  test("describeHostTransport, summarizeDirectError, and isOlderVersion", () => {
    assert.equal(describeHostTransport(undefined, undefined).via, "relay");
    assert.equal(describeHostTransport("127.0.0.1", undefined).shortLabel, "本地");
    assert.equal(
      describeHostTransport("192.0.2.5", {
        addr: "192.0.2.5",
        linkKind: "lan-p2p",
        rttMs: 5,
        connectedAt: 1,
        lastError: null,
        lastAttemptAt: 1,
      }).shortLabel,
      "局域网",
    );
    assert.equal(
      describeHostTransport("100.64.0.9", {
        addr: "100.64.0.9",
        linkKind: "vpn-p2p",
        rttMs: 25,
        connectedAt: 1,
        lastError: null,
        lastAttemptAt: 1,
      }).shortLabel,
      "VPN",
    );
    assert.equal(describeHostTransport("webrtc:p2p", undefined).tone, "lav");

    assert.equal(summarizeDirectError("   "), null);
    assert.ok(summarizeDirectError("dial timed out")?.includes("直连通道暂不可达"));
    assert.ok(summarizeDirectError("WebRTC DataChannel failed")?.includes("WebRTC"));
    const longErr = "x".repeat(80);
    const shortErr = summarizeDirectError(longErr);
    assert.ok(shortErr && shortErr.length === 56 && shortErr.endsWith("…"));

    assert.equal(isOlderVersion("0.2.72", "0.2.73"), true);
    assert.equal(isOlderVersion("v0.2.73", "0.2.73"), false);
    assert.equal(isOlderVersion("0.2.74", "0.2.73"), false);
    assert.equal(isOlderVersion("0.2.72-rc1", "0.2.73"), true);
    assert.equal(isOlderVersion("bad", "0.2.73"), false);
    assert.equal(isOlderVersion(undefined, "0.2.73"), false);
  });

  test("deviceRole merges local host with own desktop viewer and sorts by priority", () => {
    assert.equal(isDesktopPlatform("darwin"), true);
    assert.equal(isDesktopPlatform("Windows 11"), true);
    assert.equal(isDesktopPlatform("Linux"), true);
    assert.equal(isDesktopPlatform("ios"), false);
    assert.equal(isDesktopPlatform(null), false);

    const partitioned = partitionDevices(
      {
        "host-local": makeDevice({ id: "host-local", name: "MainMac", kind: "host", platform: "darwin", online: false }),
        "viewer-me": makeDevice({ id: "viewer-me", name: "MainMac", kind: "viewer", platform: "darwin", online: true }),
        "host-remote": makeDevice({ id: "host-remote", name: "RemoteBox", kind: "host", platform: "linux", online: true }),
        "viewer-desk": makeDevice({ id: "viewer-desk", name: "OfficePC", kind: "viewer", platform: "windows", online: false }),
        "viewer-phone": makeDevice({ id: "viewer-phone", name: "PhoneA", kind: "viewer", platform: "ios", online: true }),
      },
      { myId: "viewer-me", localHostId: "host-local" },
    );

    assert.equal(partitioned.desktop.length, 3);
    assert.equal(partitioned.desktop[0]!.device.id, "host-local");
    assert.equal(partitioned.desktop[0]!.isCurrentDevice, true);
    assert.equal(partitioned.desktop[0]!.mergedViewer?.id, "viewer-me");
    // Local host is offline without a direct link -> only host-remote is reachable; directMap promotes local host to online.
    assert.equal(partitioned.desktopOnlineCount, 1);
    const withDirect = partitionDevices(
      {
        "host-local": makeDevice({ id: "host-local", name: "MainMac", kind: "host", platform: "darwin", online: false }),
        "viewer-me": makeDevice({ id: "viewer-me", name: "MainMac", kind: "viewer", platform: "darwin", online: true }),
        "host-remote": makeDevice({ id: "host-remote", name: "RemoteBox", kind: "host", platform: "linux", online: true }),
      },
      { myId: "viewer-me", localHostId: "host-local", directMap: { "host-local": "http://127.0.0.1:4100" } },
    );
    assert.equal(withDirect.desktopOnlineCount, 2);
    assert.equal(partitioned.desktop[1]!.device.id, "host-remote");
    assert.equal(partitioned.desktop[2]!.device.id, "viewer-desk");

    assert.equal(partitioned.mobile.length, 1);
    assert.equal(partitioned.mobile[0]!.device.id, "viewer-phone");
    assert.equal(partitioned.mobileOnlineCount, 1);
  });

  test("h5Identity parses scanned pairs, reverse-proxy subpaths, and OS/browser/form-factor UAs", () => {
    assert.equal(inferRelayUrlFromLocation(null), "");
    assert.equal(inferRelayUrlFromLocation({ origin: "null", pathname: "/app/" }), "");
    assert.equal(
      inferRelayUrlFromLocation({ origin: "https://pocket.example.com", pathname: "/pocket/app/settings" }),
      "https://pocket.example.com/pocket",
    );
    assert.equal(
      inferRelayUrlFromLocation({ origin: "https://pocket.example.com", pathname: "/h5/" }),
      "https://pocket.example.com",
    );

    assert.deepEqual(extractScannedPair("https://pocket.example.com/sub/app/?pair=fox-1234"), {
      server: "https://pocket.example.com/sub",
      code: "FOX-1234",
    });
    assert.deepEqual(extractScannedPair("/app/?code=mint9999", "https://pocket.example.com/"), {
      server: "https://pocket.example.com",
      code: "MINT-9999",
    });
    assert.equal(extractScannedPair("not-a-code"), null);

    const ipad = recognizeWebDevice({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
      platform: "MacIntel",
      maxTouchPoints: 5,
    });
    assert.equal(ipad.platform, "h5-ipados");
    assert.equal(ipad.formFactor, "tablet");
    assert.equal(ipad.browserLabel, "Safari");

    const harmonyTablet = recognizeWebDevice(
      { userAgent: "Mozilla/5.0 (OpenHarmony; ArkWeb) Chrome/114.0" },
      { screen: { width: 800, height: 1200 } },
    );
    assert.equal(harmonyTablet.platform, "h5-harmony");
    assert.equal(harmonyTablet.formFactor, "tablet");

    const wechatPhone = recognizeWebDevice({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) MicroMessenger/8.0",
    });
    assert.equal(wechatPhone.platform, "h5-ios");
    assert.equal(wechatPhone.browserLabel, "微信");
    assert.equal(wechatPhone.formFactor, "mobile");

    const androidTablet = recognizeWebDevice({
      userAgent: "Mozilla/5.0 (Linux; Android 14; Pad) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
    });
    assert.equal(androidTablet.platform, "h5-android");
    assert.equal(androidTablet.formFactor, "tablet");
  });
});
