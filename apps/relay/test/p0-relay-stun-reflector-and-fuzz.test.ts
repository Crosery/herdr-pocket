/**
 * Permanent P0 Regression & Adversarial Fuzz Suite (Track 1 `TICK-B13-ANTI-TUN-P2P`):
 * - Reliable CN STUN pool ordering & `selectWebRtcStunUrls({ relayStunUrls })` backward compatibility
 * - RFC 5389 IPv4 & IPv6 XOR-MAPPED-ADDRESS encode/decode + Transaction ID integrity
 * - Live local UDP IPv4/IPv6 round-trip on `StunReflector`
 * - 200 deterministic malformed/truncated/oversized/bad-cookie/bad-TLV UDP fuzz packets (0 replies, 0 crashes, 0 amplification)
 * - Per-source-IP token-bucket rate limiting + bounded IP map OOM defense
 * - Relay server `stunPort` / `stunPublicUrls` lifecycle (`welcome`, notify `hello`, `/v1/health`, clean shutdown)
 */
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { describe, test } from "node:test";
import { WebSocket } from "ws";
import {
  STUN_URL_MAX_LENGTH,
  STUN_URL_MAX_LIST_SIZE,
  WEBRTC_STUN_URLS_CN,
  WEBRTC_STUN_URLS_GLOBAL,
  normalizeStunUrl,
  normalizeStunUrlList,
  selectWebRtcStunUrls,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import {
  STUN_BINDING_REQUEST,
  STUN_BINDING_SUCCESS,
  STUN_HEADER_BYTES,
  STUN_IPV4_RESPONSE_BYTES,
  STUN_IPV6_RESPONSE_BYTES,
  STUN_MAGIC_COOKIE,
  STUN_MAX_REQUEST_BYTES,
  StunIpRateLimiter,
  StunReflector,
  buildStunBindingRequest,
  buildStunBindingSuccessResponse,
  decodeStunXorMappedAddress,
  parseStunPortEnv,
  parseStunPublicUrlsEnv,
  resolveRelayAdvertisedStunUrls,
  validateStunBindingRequest,
} from "../src/stunReflector.ts";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function udpRoundTrip(
  family: "udp4" | "udp6",
  host: string,
  port: number,
  payload: Buffer,
  timeoutMs = 1_500,
): Promise<{ reply: Buffer; clientPort: number }> {
  const client = createSocket(family === "udp6" ? { type: "udp6", ipv6Only: true } : { type: "udp4" });
  try {
    await new Promise<void>((resolve, reject) => {
      client.once("error", reject);
      client.bind(0, host, () => resolve());
    });
    const clientPort = client.address().port;
    const reply = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`UDP STUN timeout after ${timeoutMs}ms`)), timeoutMs);
      client.once("message", (msg) => {
        clearTimeout(timer);
        resolve(Buffer.from(msg));
      });
      client.send(payload, port, host, (err) => {
        if (err) {
          clearTimeout(timer);
          reject(err);
        }
      });
    });
    return { reply, clientPort };
  } finally {
    await new Promise<void>((resolve) => {
      try { client.close(() => resolve()); } catch { resolve(); }
    });
  }
}

async function readFirstWsJson(url: string, token: string): Promise<Record<string, unknown>> {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
  try {
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS frame timeout")), 4_000);
      ws.once("error", (err) => { clearTimeout(timer); reject(err); });
      ws.on("message", (raw) => {
        clearTimeout(timer);
        resolve(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
      });
    });
  } finally {
    ws.terminate();
  }
}

describe("P0 Track 1: Reliable CN STUN Pool + Built-in RFC 5389 UDP STUN Reflector & Fuzzing", () => {
  test("WEBRTC_STUN_URLS_CN ranks reliable CN STUNs ahead of miwifi and selectWebRtcStunUrls prepends relayStunUrls safely", () => {
    const idxDouyu = WEBRTC_STUN_URLS_CN.indexOf("stun:stun.douyucdn.cn:18000");
    const idxBili = WEBRTC_STUN_URLS_CN.indexOf("stun:stun.chat.bilibili.com:3478");
    const idxQq = WEBRTC_STUN_URLS_CN.indexOf("stun:stun.qq.com:3478");
    const idxMiwifi = WEBRTC_STUN_URLS_CN.indexOf("stun:stun.miwifi.com:3478");
    assert.ok(idxDouyu >= 0 && idxBili >= 0 && idxQq >= 0 && idxMiwifi >= 0, "all CN STUN URLs must be present");
    assert.ok(idxDouyu < idxMiwifi && idxBili < idxMiwifi && idxQq < idxMiwifi, "reliable CN STUNs must precede miwifi");

    // Exact reference identity preserved when relayStunUrls is omitted or invalid (mobileRtc compatibility).
    assert.equal(selectWebRtcStunUrls({ pool: "cn" }), WEBRTC_STUN_URLS_CN);
    assert.equal(selectWebRtcStunUrls({ pool: "global" }), WEBRTC_STUN_URLS_GLOBAL);
    assert.equal(selectWebRtcStunUrls({ pool: "cn", relayStunUrls: ["", "http://bad.example.com"] }), WEBRTC_STUN_URLS_CN);

    const custom = selectWebRtcStunUrls({
      pool: "cn",
      relayStunUrls: ["  STUN:RELAY.EXAMPLE.COM:3478 ", "stun:relay.example.com:3478", "https://ignored.example.com"],
    });
    assert.equal(custom[0], "stun:relay.example.com:3478");
    assert.deepEqual(custom.slice(1), [...WEBRTC_STUN_URLS_CN]);

    // Strict RFC 7064 URI normalization, negative rejections, and list capping (<= 8).
    assert.equal(normalizeStunUrl("STUN:STUN.EXAMPLE.COM:3478"), "stun:stun.example.com:3478");
    assert.equal(normalizeStunUrl("STUN:[2001:DB8::1]:3478"), "stun:[2001:db8::1]:3478");
    assert.equal(normalizeStunUrl("STUN:STUN.EXAMPLE.COM"), "stun:stun.example.com");
    const badStunUrls = [
      "stun:host/path",
      "stun:host?x=1",
      "stun:host#frag",
      "stun:user@host:3478",
      "stun:host\\foo",
      "stun:host:0",
      "stun:host:65536",
      "stun:host:0x10",
      "stun:host:1e3",
      "stun:host:03478",
      "stun:999.1.1.1:3478",
      `stun:${"a".repeat(STUN_URL_MAX_LENGTH)}.example.com`,
      "stun:bad host:3478",
      "stun:host\r\n:3478",
      "turn:turn.example.com:3478",
    ];
    for (const bad of badStunUrls) {
      assert.equal(normalizeStunUrl(bad), null, `expected strict RFC 7064 rejection for ${JSON.stringify(bad)}`);
    }
    const twelveUrls = Array.from({ length: 12 }, (_, i) => `STUN:s${i}.example.com:3478`);
    const capped = normalizeStunUrlList(twelveUrls);
    assert.equal(capped.length, STUN_URL_MAX_LIST_SIZE);
    assert.equal(capped[0], "stun:s0.example.com:3478");
    assert.equal(capped[STUN_URL_MAX_LIST_SIZE - 1], `stun:s${STUN_URL_MAX_LIST_SIZE - 1}.example.com:3478`);
  });

  test("RFC 5389 IPv4, IPv4-mapped IPv6, and IPv6 XOR-MAPPED-ADDRESS encode/decode preserve exact Transaction IDs", () => {
    const fixedTx = Buffer.from([0x10, 0x21, 0x32, 0x43, 0x54, 0x65, 0x76, 0x87, 0x98, 0xa9, 0xba, 0xcb]);
    const { packet: req } = buildStunBindingRequest(fixedTx);

    // IPv4 (RFC 5737 TEST-NET-2)
    const v4Resp = buildStunBindingSuccessResponse(req, "198.51.100.42", 54321);
    assert.ok(v4Resp, "IPv4 response should build");
    assert.equal(v4Resp.length, STUN_IPV4_RESPONSE_BYTES);
    assert.equal(v4Resp.readUInt16BE(0), STUN_BINDING_SUCCESS);
    assert.equal(v4Resp.readUInt32BE(4), STUN_MAGIC_COOKIE);
    const decV4 = decodeStunXorMappedAddress(v4Resp, fixedTx);
    assert.deepEqual(decV4 && { family: decV4.family, address: decV4.address, port: decV4.port }, {
      family: 4,
      address: "198.51.100.42",
      port: 54321,
    });
    assert.equal(Buffer.compare(decV4!.txId, fixedTx), 0);

    // Wrong expected Transaction ID must be rejected
    const wrongTx = Buffer.from(fixedTx);
    wrongTx[0] = (wrongTx[0] ?? 0) ^ 0xff;
    assert.equal(decodeStunXorMappedAddress(v4Resp, wrongTx), null);

    // IPv4-mapped IPv6 normalizes to compact 32B IPv4 XOR-MAPPED-ADDRESS
    const mappedResp = buildStunBindingSuccessResponse(req, "::ffff:203.0.113.10", 41234);
    assert.ok(mappedResp);
    assert.equal(mappedResp.length, STUN_IPV4_RESPONSE_BYTES);
    const decMapped = decodeStunXorMappedAddress(mappedResp, fixedTx);
    assert.equal(decMapped?.family, 4);
    assert.equal(decMapped?.address, "203.0.113.10");
    assert.equal(decMapped?.port, 41234);

    // Pure IPv6 (RFC 3849 documentation prefix)
    const v6Resp = buildStunBindingSuccessResponse(req, "2001:db8:85a3::8a2e:370:7334", 45678);
    assert.ok(v6Resp, "IPv6 response should build");
    assert.equal(v6Resp.length, STUN_IPV6_RESPONSE_BYTES);
    const decV6 = decodeStunXorMappedAddress(v6Resp, fixedTx);
    assert.deepEqual(decV6 && { family: decV6.family, address: decV6.address, port: decV6.port }, {
      family: 6,
      address: "2001:db8:85a3::8a2e:370:7334",
      port: 45678,
    });

    // Valid Binding Request with 4-byte padded attribute succeeds
    const withAttr = Buffer.alloc(STUN_HEADER_BYTES + 12);
    req.copy(withAttr, 0);
    withAttr.writeUInt16BE(12, 2);
    withAttr.writeUInt16BE(0x8022, STUN_HEADER_BYTES); // SOFTWARE
    withAttr.writeUInt16BE(5, STUN_HEADER_BYTES + 2); // 5 bytes -> padded to 8
    Buffer.from("probe").copy(withAttr, STUN_HEADER_BYTES + 4);
    assert.ok(validateStunBindingRequest(withAttr));
    assert.equal(buildStunBindingSuccessResponse(withAttr, "192.0.2.99", 3478)?.length, STUN_IPV4_RESPONSE_BYTES);
  });

  test("live local UDP STUN reflector handles IPv4 and IPv6 round-trips and closes cleanly", async () => {
    const v4 = new StunReflector({ port: 0, host: "127.0.0.1" });
    try {
      const port = await v4.start();
      assert.ok(port > 0);
      const { packet, txId } = buildStunBindingRequest();
      const { reply, clientPort } = await udpRoundTrip("udp4", "127.0.0.1", port, packet);
      assert.equal(reply.length, STUN_IPV4_RESPONSE_BYTES);
      const decoded = decodeStunXorMappedAddress(reply, txId);
      assert.deepEqual(decoded && { family: decoded.family, address: decoded.address, port: decoded.port }, {
        family: 4,
        address: "127.0.0.1",
        port: clientPort,
      });
      assert.equal(v4.stats().replied, 1);
    } finally {
      await v4.close();
      await v4.close(); // idempotent close
    }
    assert.equal(v4.port, null);

    const v6 = new StunReflector({ port: 0, host: "::1", ipv6: true });
    let v6Port: number | null = null;
    try {
      v6Port = await v6.start();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT") return;
      throw err;
    }
    try {
      const { packet, txId } = buildStunBindingRequest();
      const { reply, clientPort } = await udpRoundTrip("udp6", "::1", v6Port, packet);
      assert.equal(reply.length, STUN_IPV6_RESPONSE_BYTES);
      const decoded = decodeStunXorMappedAddress(reply, txId);
      assert.deepEqual(decoded && { family: decoded.family, address: decoded.address, port: decoded.port }, {
        family: 6,
        address: "::1",
        port: clientPort,
      });
    } finally {
      await v6.close();
    }
  });

  test("200 deterministic malformed/truncated/oversized/bad-cookie UDP fuzz packets produce 0 replies and 0 crashes", async () => {
    const reflector = new StunReflector({ port: 0, host: "127.0.0.1", maxPpsPerIp: 500, burstPerIp: 500 });
    const fuzzClient = createSocket("udp4");
    const rand = mulberry32(0x5700b13);
    let unexpectedReplies = 0;

    try {
      const port = await reflector.start();
      await new Promise<void>((resolve) => fuzzClient.bind(0, "127.0.0.1", resolve));
      fuzzClient.on("message", () => { unexpectedReplies += 1; });

      const fuzzPackets: Buffer[] = [];
      for (let i = 0; i < 200; i++) {
        const kind = i % 8;
        if (kind === 0) {
          // Empty or truncated header (0..19 bytes)
          const len = Math.floor(rand() * STUN_HEADER_BYTES);
          const buf = Buffer.alloc(len);
          for (let j = 0; j < len; j++) buf[j] = Math.floor(rand() * 256);
          fuzzPackets.push(buf);
        } else if (kind === 1) {
          // Wrong magic cookie
          const { packet } = buildStunBindingRequest();
          packet.writeUInt32BE((STUN_MAGIC_COOKIE ^ (1 + (i % 255))) >>> 0, 4);
          fuzzPackets.push(packet);
        } else if (kind === 2) {
          // Non-zero RFC 5389 top two bits or non-binding message type
          const { packet } = buildStunBindingRequest();
          const badTypes = [0x4001, 0x8001, 0xc001, STUN_BINDING_SUCCESS, 0x0111, 0x0003];
          packet.writeUInt16BE(badTypes[i % badTypes.length]!, 0);
          fuzzPackets.push(packet);
        } else if (kind === 3) {
          // Unaligned or mismatched attribute length
          const extra = 4 * (1 + (i % 4));
          const buf = Buffer.alloc(STUN_HEADER_BYTES + extra);
          buf.writeUInt16BE(STUN_BINDING_REQUEST, 0);
          buf.writeUInt16BE(i % 2 === 0 ? extra + 1 : extra + 4, 2);
          buf.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
          fuzzPackets.push(buf);
        } else if (kind === 4) {
          // Oversized datagram (> STUN_MAX_REQUEST_BYTES)
          const attrLen = STUN_MAX_REQUEST_BYTES - STUN_HEADER_BYTES + 4 * (1 + (i % 8));
          const buf = Buffer.alloc(STUN_HEADER_BYTES + attrLen);
          buf.writeUInt16BE(STUN_BINDING_REQUEST, 0);
          buf.writeUInt16BE(attrLen, 2);
          buf.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
          fuzzPackets.push(buf);
        } else if (kind === 5) {
          // Truncated inner attribute TLV declaring more bytes than remain
          const buf = Buffer.alloc(STUN_HEADER_BYTES + 8);
          buf.writeUInt16BE(STUN_BINDING_REQUEST, 0);
          buf.writeUInt16BE(8, 2);
          buf.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
          buf.writeUInt16BE(0x8022, STUN_HEADER_BYTES);
          buf.writeUInt16BE(64, STUN_HEADER_BYTES + 2);
          fuzzPackets.push(buf);
        } else if (kind === 6) {
          // Non-STUN protocol junk (HTTP / DNS / TLS-like bytes)
          fuzzPackets.push(Buffer.from(`GET /stun-fuzz-${i} HTTP/1.1\r\nHost: pocket.example.com\r\n\r\n`));
        } else {
          // Random binary payload (20..96 bytes)
          const len = STUN_HEADER_BYTES + Math.floor(rand() * 76);
          const buf = Buffer.alloc(len);
          for (let j = 0; j < len; j++) buf[j] = Math.floor(rand() * 256);
          buf[0] = (buf[0] ?? 0) | 0x80; // guarantee invalid STUN top bits
          fuzzPackets.push(buf);
        }
      }

      for (const pkt of fuzzPackets) {
        await new Promise<void>((resolve, reject) => fuzzClient.send(pkt, port, "127.0.0.1", (err) => (err ? reject(err) : resolve())));
      }
      // Wait for loopback delivery of all 200 datagrams.
      const deadline = Date.now() + 2_000;
      while (reflector.stats().received < 200 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setTimeout(r, 60));

      const s = reflector.stats();
      assert.equal(unexpectedReplies, 0, "malformed fuzz packets must elicit 0 UDP replies (zero amplification)");
      assert.equal(s.received, 200);
      assert.equal(s.droppedMalformed, 200);
      assert.equal(s.replied, 0);
      assert.equal(s.trackedIps, 0, "malformed flood must never pollute per-IP rate-limit map");

      // Reflector remains completely healthy immediately after the 200-packet fuzz storm.
      const { packet, txId } = buildStunBindingRequest();
      const { reply } = await udpRoundTrip("udp4", "127.0.0.1", port, packet);
      assert.equal(decodeStunXorMappedAddress(reply, txId)?.address, "127.0.0.1");
    } finally {
      await new Promise<void>((resolve) => fuzzClient.close(() => resolve()));
      await reflector.close();
    }
  });

  test("per-IP token bucket enforces rate limits and O(1) LRU bounds IP table under 50,000 spoofed source IPs", async () => {
    let clockMs = 1_000_000;
    const limiter = new StunIpRateLimiter({
      maxPpsPerIp: 5,
      burstPerIp: 5,
      maxTrackedIps: 32,
      now: () => clockMs,
    });

    // Exact burst allowance = 5, excess dropped deterministically.
    const burstResults = Array.from({ length: 10 }, () => limiter.allow("198.51.100.10"));
    assert.deepEqual(burstResults, [true, true, true, true, true, false, false, false, false, false]);

    // Advance 400ms at 5 pps => exact 2 refilled tokens.
    clockMs += 400;
    assert.equal(limiter.allow("198.51.100.10"), true);
    assert.equal(limiter.allow("198.51.100.10"), true);
    assert.equal(limiter.allow("198.51.100.10"), false);

    // 50,000 distinct spoofed source IPs flood against default 4096 cap -> strictly bounded O(1) LRU (no O(N) CPU spike).
    const floodLimiter = new StunIpRateLimiter({ maxPpsPerIp: 30, burstPerIp: 30, maxTrackedIps: 4096, now: () => clockMs });
    const t0 = performance.now();
    for (let i = 0; i < 50_000; i++) {
      floodLimiter.allow(`198.51.${(i >> 8) & 0xff}.${i & 0xff}`);
      if ((i & 4095) === 0) assert.ok(floodLimiter.size <= 4096);
    }
    const floodElapsedMs = performance.now() - t0;
    assert.equal(floodLimiter.size, 4096);
    assert.ok(floodElapsedMs < 1_000, `50k spoofed IP O(1) LRU flood must stay fast (<1000ms), took ${Math.round(floodElapsedMs)}ms`);

    // Live UDP rate limit test on StunReflector.
    const reflector = new StunReflector({ port: 0, host: "127.0.0.1", maxPpsPerIp: 3, burstPerIp: 3 });
    const client = createSocket("udp4");
    let replies = 0;
    try {
      const port = await reflector.start();
      await new Promise<void>((resolve) => client.bind(0, "127.0.0.1", resolve));
      client.on("message", () => { replies += 1; });
      for (let i = 0; i < 12; i++) {
        const { packet } = buildStunBindingRequest();
        await new Promise<void>((resolve, reject) => client.send(packet, port, "127.0.0.1", (err) => (err ? reject(err) : resolve())));
      }
      const deadline = Date.now() + 2_000;
      while (reflector.stats().received < 12 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(replies >= 1 && replies <= 3, `expected 1..3 replies under burst=3, got ${replies}`);
      assert.ok(reflector.stats().droppedRateLimited >= 9, `expected >= 9 rate-limited drops, got ${reflector.stats().droppedRateLimited}`);
    } finally {
      await new Promise<void>((resolve) => client.close(() => resolve()));
      await reflector.close();
    }
  });

  test("Relay starts/closes optional UDP STUN reflector, binds 0.0.0.0 by default behind 127.0.0.1 HTTP, and advertises relayStunUrls", async () => {
    assert.equal(parseStunPortEnv(undefined), undefined);
    for (const badPort of ["not-a-port", "70000", "-1", "0x10", "1e3", "3478abc", "3478.0", "+3478"]) {
      assert.equal(parseStunPortEnv(badPort), undefined, `parseStunPortEnv must reject ${JSON.stringify(badPort)}`);
    }
    assert.equal(parseStunPortEnv("0"), 0);
    assert.equal(parseStunPortEnv("3478"), 3478);
    assert.deepEqual(parseStunPublicUrlsEnv("STUN:A.EXAMPLE.COM:3478, http://bad, stun:bad/path, stun:b.example.com:3478"), [
      "stun:a.example.com:3478",
      "stun:b.example.com:3478",
    ]);
    assert.deepEqual(resolveRelayAdvertisedStunUrls({ publicUrl: "https://pocket.example.com:7420", boundPort: 3478 }), [
      "stun:pocket.example.com:3478",
    ]);

    // 1. Default Relay keeps STUN disabled.
    const defaultRelay = new Relay({ dbPath: ":memory:", releasePollIntervalMs: 0, stunPort: null, log: () => {} });
    try {
      const httpPort = await defaultRelay.listen(0, "127.0.0.1");
      assert.equal(defaultRelay.stunPort, null);
      assert.equal(defaultRelay.stunHost, null);
      assert.deepEqual(defaultRelay.relayStunUrls(), []);
      const viewer = defaultRelay.store.createDevice({ kind: "viewer", name: "v-default" });
      const welcome = await readFirstWsJson(`ws://127.0.0.1:${httpPort}/v1/ws`, viewer.token);
      assert.equal(welcome.type, "welcome");
      assert.equal(welcome.relayStunUrls, undefined);
    } finally {
      await defaultRelay.close();
    }

    // 1b. Behind reverse proxy (HTTP host=127.0.0.1) with stunPort set and stunHost omitted => STUN MUST default to 0.0.0.0!
    const reverseProxyRelay = new Relay({
      dbPath: ":memory:",
      releasePollIntervalMs: 0,
      publicUrl: "https://pocket.example.com",
      stunPort: 0,
      log: () => {},
    });
    try {
      await reverseProxyRelay.listen(0, "127.0.0.1");
      assert.ok(reverseProxyRelay.stunPort !== null && reverseProxyRelay.stunPort > 0);
      assert.equal(reverseProxyRelay.stunHost, "0.0.0.0", "STUN reflector must default to 0.0.0.0 even when HTTP binds 127.0.0.1");
    } finally {
      await reverseProxyRelay.close();
    }
    assert.equal(reverseProxyRelay.stunHost, null);

    // 2. Enabled Relay binds ephemeral UDP STUN reflector, reflects UDP bindings, and advertises URLs.
    const stunRelay = new Relay({
      dbPath: ":memory:",
      releasePollIntervalMs: 0,
      publicUrl: "https://pocket.example.com",
      stunPort: 0,
      stunHost: "127.0.0.1",
      log: () => {},
    });
    try {
      const httpPort = await stunRelay.listen(0, "127.0.0.1");
      const boundStunPort = stunRelay.stunPort;
      assert.ok(boundStunPort !== null && boundStunPort > 0, "expected Relay STUN reflector bound port");
      const expectedStunUrl = `stun:pocket.example.com:${boundStunPort}`;
      assert.deepEqual(stunRelay.relayStunUrls(), [expectedStunUrl]);

      // Live UDP binding round-trip against Relay's built-in reflector
      const { packet, txId } = buildStunBindingRequest();
      const { reply, clientPort } = await udpRoundTrip("udp4", "127.0.0.1", boundStunPort, packet);
      const decoded = decodeStunXorMappedAddress(reply, txId);
      assert.equal(decoded?.address, "127.0.0.1");
      assert.equal(decoded?.port, clientPort);

      // /v1/ws welcome frame + /v1/notify hello frame + /v1/health advertise relayStunUrls
      const viewer = stunRelay.store.createDevice({ kind: "viewer", name: "v-stun" });
      const welcome = await readFirstWsJson(`ws://127.0.0.1:${httpPort}/v1/ws`, viewer.token);
      assert.equal(welcome.type, "welcome");
      assert.deepEqual(welcome.relayStunUrls, [expectedStunUrl]);

      const notifyHello = await readFirstWsJson(`ws://127.0.0.1:${httpPort}/v1/notify`, viewer.token);
      assert.equal(notifyHello.type, "hello");
      assert.deepEqual(notifyHello.relayStunUrls, [expectedStunUrl]);

      const health = (await (await fetch(`http://127.0.0.1:${httpPort}/v1/health`)).json()) as { relayStunUrls?: string[] };
      assert.deepEqual(health.relayStunUrls, [expectedStunUrl]);
    } finally {
      await stunRelay.close();
    }
    assert.equal(stunRelay.stunPort, null);
  });
});
