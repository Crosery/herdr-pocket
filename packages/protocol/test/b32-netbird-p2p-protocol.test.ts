/**
 * Permanent P0 Protocol Regression Suite (`b32-netbird-p2p-protocol`):
 * - NetBird interface recognition (`wt*`, `nb*`, `netbird*`, Windows `"NetBird Tunnel"`)
 * - Backward-compatible `DirectEndpoint.meshProvider` & `priority` sanitization & quota protection
 * - NetBird IPv6 ULA preservation when tagged `kind: "vpn"` (still rejecting link-local / Fake-IP)
 * - First-batch Happy-Eyeballs race ordering (`netbird` strictly ahead of generic VPN at t=0ms)
 * - Provider-aware labels (`NetBird P2P 直连 · Xms`) preserving legacy 1-arg `formatDirectRouteLabel`
 * - Priority-aware `DirectDialPool` (active/high-priority switches jump ahead of cold sweeps + AbortSignal)
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DIRECT_BACKGROUND_UPGRADE_COOLDOWN_MS,
  DIRECT_BACKGROUND_UPGRADE_INTERVAL_MS,
  DIRECT_MULTI_HOST_CONCURRENCY,
  DIRECT_NETBIRD_SOFT_RETRY_STEPS_MS,
  DIRECT_OVERFLOW_DIAL_STAGGER_MS,
  DIRECT_SILENT_UPGRADE_GENERIC_BACKOFF_MS,
  DIRECT_SILENT_UPGRADE_NETBIRD_BACKOFF_MS,
  DIRECT_VPN_KEEPALIVE_MS,
  DIRECT_VPN_PONG_WAIT_MS,
  DirectDialPool,
  compareDirectMeshProviderPriority,
  computeSilentUpgradeBackoffMs,
  formatDirectMeshRouteLabel,
  formatDirectRouteLabel,
  formatDirectRouteStatusPill,
  isIpv6UlaDirectHost,
  isNetBirdInterfaceName,
  isPermanentDirectUnsupportedError,
  isTailscaleInterfaceName,
  planFirstBatchDirectRace,
  sanitizeDirectEndpoints,
  withDirectDialSlot,
  type DirectEndpoint,
} from "../src/index.ts";

describe("b32 Protocol: NetBird P2P Mesh Metadata, Priority Racing & Dial Pool", () => {
  test("exports named NetBird P2P keepalive, concurrency, stagger, and soft-retry constants", () => {
    assert.equal(DIRECT_VPN_KEEPALIVE_MS, 12_000);
    assert.equal(DIRECT_VPN_PONG_WAIT_MS, 6_000);
    assert.ok(DIRECT_VPN_PONG_WAIT_MS < DIRECT_VPN_KEEPALIVE_MS);
    assert.equal(DIRECT_MULTI_HOST_CONCURRENCY, 8);
    assert.equal(DIRECT_OVERFLOW_DIAL_STAGGER_MS, 50);
    assert.equal(DIRECT_BACKGROUND_UPGRADE_INTERVAL_MS, 30_000);
    assert.equal(DIRECT_BACKGROUND_UPGRADE_COOLDOWN_MS, 15_000);
    assert.deepEqual([...DIRECT_NETBIRD_SOFT_RETRY_STEPS_MS], [2_000, 4_000, 8_000, 15_000, 30_000, 60_000]);
  });

  test("recognizes NetBird adapters across Linux/macOS/Windows without false positives on physical NICs", () => {
    for (const name of ["wt0", "wt1", "nb0", "nb12", "netbird0", "NetBird", "NetBird Tunnel", "netbird-mesh"]) {
      assert.equal(isNetBirdInterfaceName(name), true, `expected ${name} to match NetBird`);
    }
    for (const nonNb of ["en0", "eth0", "wlan0", "tailscale0", "utun100", "bridge100", "wg0"]) {
      assert.equal(isNetBirdInterfaceName(nonNb), false, `expected ${nonNb} NOT to match NetBird by name alone`);
    }
    assert.equal(isTailscaleInterfaceName("tailscale0"), true);
    assert.equal(isTailscaleInterfaceName("ts0"), true);
    assert.equal(isTailscaleInterfaceName("wt0"), false);
    assert.equal(isIpv6UlaDirectHost("fdc6:2000:1234::1"), true);
    assert.equal(isIpv6UlaDirectHost("fc00::1"), true);
    assert.equal(isIpv6UlaDirectHost("fe80::1"), false);
    assert.equal(isIpv6UlaDirectHost("2001:db8::1"), false);
  });

  test("sanitizeDirectEndpoints preserves NetBird meshProvider, prioritizes NetBird over generic VPN, and allows tagged VPN IPv6 ULA", () => {
    const raw: DirectEndpoint[] = [
      ...Array.from({ length: 8 }, (_, i): DirectEndpoint => ({ host: `192.168.10.${i + 1}`, port: 7421, kind: "lan" })),
      { host: "10.8.0.2", port: 7421, kind: "vpn", meshProvider: "vpn", priority: 5 },
      { host: "10.9.0.2", port: 7421, kind: "vpn", meshProvider: "wireguard", priority: 4 },
      { host: "100.64.99.8", port: 7421, kind: "vpn", meshProvider: "netbird", priority: 2 },
      { host: "fdc6:1000:2000::9", port: 7421, kind: "vpn", meshProvider: "netbird", priority: 6 },
      { host: "fe80::1", port: 7421, kind: "vpn", meshProvider: "netbird" }, // link-local -> dropped
      { host: "198.18.0.1", port: 7421, kind: "vpn", meshProvider: "netbird" }, // Fake-IP -> dropped
    ];
    const out = sanitizeDirectEndpoints(raw, undefined, undefined, 8);
    assert.equal(out.length, 8);
    const vpnOut = out.filter((e) => e.kind === "vpn");
    assert.ok(vpnOut.length >= 2);
    assert.equal(vpnOut[0]?.host, "100.64.99.8");
    assert.equal(vpnOut[0]?.meshProvider, "netbird");
    assert.equal(vpnOut[1]?.host, "fdc6:1000:2000::9");
    assert.equal(vpnOut[1]?.meshProvider, "netbird");
    assert.ok(out.every((e) => e.host !== "fe80::1" && e.host !== "198.18.0.1"));

    // Provider priority ordering: netbird < tailscale < wireguard < zerotier < vpn < undefined
    assert.ok(compareDirectMeshProviderPriority("netbird", "tailscale") < 0);
    assert.ok(compareDirectMeshProviderPriority("tailscale", "wireguard") < 0);
    assert.ok(compareDirectMeshProviderPriority("wireguard", "vpn") < 0);
    assert.ok(compareDirectMeshProviderPriority("vpn", undefined) < 0);

    // planFirstBatchDirectRace puts NetBird ahead of generic VPN at t=0ms alongside LAN.
    const race = planFirstBatchDirectRace(
      [
        { host: "192.168.1.10", port: 7421, kind: "lan" },
        { host: "192.168.1.11", port: 7421, kind: "lan" },
        { host: "10.8.0.5", port: 7421, kind: "vpn", meshProvider: "vpn" },
        { host: "100.64.10.5", port: 7421, kind: "vpn", meshProvider: "tailscale" },
        { host: "100.64.20.5", port: 7421, kind: "vpn", meshProvider: "netbird" },
      ],
      { preference: "auto", maxFirstBatch: 4 },
    );
    const firstVpn = race.firstBatch.filter((e) => e.kind === "vpn");
    assert.equal(firstVpn[0]?.meshProvider, "netbird");
    assert.equal(firstVpn[1]?.meshProvider, "tailscale");
  });

  test("formatDirectMeshRouteLabel & formatDirectRouteStatusPill display NetBird P2P 直连 · Xms without breaking legacy labels", () => {
    assert.deepEqual(formatDirectMeshRouteLabel("vpn-p2p", "netbird"), { label: "NetBird P2P 直连", shortLabel: "NetBird" });
    assert.deepEqual(formatDirectMeshRouteLabel("vpn-p2p", "tailscale"), { label: "Tailscale 直连", shortLabel: "Tailscale" });
    assert.deepEqual(formatDirectMeshRouteLabel("vpn-p2p"), { label: "VPN 直连", shortLabel: "VPN" });
    assert.deepEqual(formatDirectRouteLabel("vpn-p2p"), { label: "VPN 直连", shortLabel: "VPN" });
    assert.equal(
      formatDirectRouteStatusPill({ kind: "vpn-p2p", meshProvider: "netbird", rttMs: 11.6 }),
      "NetBird P2P 直连 · 12ms",
    );
    assert.equal(
      formatDirectRouteStatusPill({ kind: "vpn-p2p", meshProvider: "netbird", rttMs: null }),
      "NetBird P2P 直连",
    );
  });

  test("DirectDialPool prioritizes high-priority active device switches ahead of background sweeps and honors AbortSignal", async () => {
    const pool = new DirectDialPool(1, 2);
    const releaseFirst = await pool.acquire("normal");
    assert.ok(releaseFirst);
    assert.equal(pool.activeCount, 1);

    const order: string[] = [];
    const normal1 = pool.acquire("normal").then((rel) => {
      if (rel) { order.push("normal-1"); rel(); }
      return Boolean(rel);
    });
    const abortedCtl = new AbortController();
    const abortedWait = pool.acquire({ priority: "normal", signal: abortedCtl.signal });
    abortedCtl.abort();
    assert.equal(await abortedWait, null);

    // High-priority caller jumps strictly ahead of queued normal-1.
    const high1 = pool.acquire("high").then((rel) => {
      if (rel) { order.push("high-1"); rel(); }
      return Boolean(rel);
    });

    releaseFirst();
    assert.deepEqual(await Promise.all([high1, normal1]), [true, true]);
    assert.deepEqual(order, ["high-1", "normal-1"]);
    assert.equal(pool.activeCount, 0);
    assert.equal(pool.pendingCount, 0);
  });

  test("withDirectDialSlot guarantees zero slot leaks across early returns, throws, and aborts + backoff ladders", async () => {
    const pool = new DirectDialPool(2, 4);
    for (let i = 0; i < 20; i++) {
      const early = await withDirectDialSlot(pool, "normal", async () => null);
      assert.equal(early, null);
      await assert.rejects(
        () => withDirectDialSlot(pool, "high", async () => { throw new Error("disconnect"); }),
        /disconnect/,
      );
    }
    assert.equal(pool.activeCount, 0);
    assert.equal(pool.pendingCount, 0);

    // Abort while queued never leaks or invokes callback.
    const hold1 = await pool.acquire("normal");
    const hold2 = await pool.acquire("normal");
    assert.ok(hold1 && hold2);
    const ac = new AbortController();
    let called = false;
    const queued = withDirectDialSlot(pool, { priority: "normal", signal: ac.signal }, async () => {
      called = true;
      return "ok";
    });
    ac.abort();
    assert.equal(await queued, null);
    assert.equal(called, false);
    hold1();
    hold2();
    assert.equal(pool.activeCount, 0);
    assert.equal(pool.pendingCount, 0);

    // Silent upgrade backoff ladders + permanent unsupported error classification.
    assert.deepEqual([...DIRECT_SILENT_UPGRADE_NETBIRD_BACKOFF_MS], [30_000, 45_000, 60_000]);
    assert.deepEqual([...DIRECT_SILENT_UPGRADE_GENERIC_BACKOFF_MS], [30_000, 60_000, 120_000, 300_000, 900_000]);
    assert.equal(computeSilentUpgradeBackoffMs(1, true), 30_000);
    assert.equal(computeSilentUpgradeBackoffMs(2, true), 45_000);
    assert.equal(computeSilentUpgradeBackoffMs(9, true), 60_000);
    assert.equal(computeSilentUpgradeBackoffMs(1, false), 30_000);
    assert.equal(computeSilentUpgradeBackoffMs(2, false), 60_000);
    assert.equal(computeSilentUpgradeBackoffMs(3, false), 120_000);
    assert.equal(computeSilentUpgradeBackoffMs(4, false), 300_000);
    assert.equal(computeSilentUpgradeBackoffMs(10, false), 900_000);
    assert.equal(isPermanentDirectUnsupportedError({ code: "unsupported" }), true);
    assert.equal(isPermanentDirectUnsupportedError({ code: "forbidden" }), true);
    assert.equal(isPermanentDirectUnsupportedError({ code: "offline" }), false);
    assert.equal(isPermanentDirectUnsupportedError(null), false);
  });
});
