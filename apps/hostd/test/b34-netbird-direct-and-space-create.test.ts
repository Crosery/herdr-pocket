/**
 * Permanent deterministic regression suite for v0.3.46-beta.34:
 * 1. Hostd NetBird macOS `.app` bundle / Windows CLI path discovery + faster CGNAT warmup retry.
 * 2. `spaces.list` SWR fast-path never stalls behind a saturated `sharedHeavyProbeGate`.
 * 3. `portal.open` (`kind: "browser"`) uses `fastOpen: true` and runs initial screenshot capture
 *    asynchronously so clicking a remote host URL never blocks 4-8s on full page load + capture.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { PortalFramePayload, PortalStreamEvent } from "@herdr-pocket/protocol";
import { DIRECT_PORT } from "../src/direct.ts";
import { HerdrApp } from "../src/create.ts";
import { Host } from "../src/host.ts";
import {
  NETBIRD_STATUS_CGNAT_WARMUP_RETRY_MS,
  NETBIRD_STATUS_NEGATIVE_TTL_MS,
  NetBirdStatusProbe,
  hasActiveCgnatMeshInterface,
  resolveDefaultNetBirdBins,
} from "../src/netbirdMesh.ts";
import { PortalManager } from "../src/portal/index.ts";
import { HEAVY_PROBE_MAX_CONCURRENT, sharedHeavyProbeGate } from "../src/rpcProbeIsolation.ts";
import { HERDR_APP_SPACES_SWR_BUDGET_MS } from "../src/spaceFastPath.ts";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("B34-Hostd: NetBird discovery, non-blocking spaces.list SWR, and fast browser portal.open", () => {
  test("resolveDefaultNetBirdBins covers macOS NetBird.app bundle & Windows Program Files, and probe retries fast when CGNAT iface exists", async () => {
    const macBins = resolveDefaultNetBirdBins("darwin");
    assert.ok(macBins.includes("/Applications/NetBird.app/Contents/MacOS/netbird"));
    assert.ok(macBins.includes("/usr/local/bin/netbird"));

    const winBins = resolveDefaultNetBirdBins("win32");
    assert.ok(winBins.includes("C:\\Program Files\\NetBird\\netbird.exe"));

    assert.equal(
      hasActiveCgnatMeshInterface({
        utun100: [{ address: "100.77.43.217", family: "IPv4", internal: false }],
      }),
      true,
    );
    assert.equal(
      hasActiveCgnatMeshInterface({
        en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
      }),
      false,
    );

    let now = 10_000;
    let calls = 0;
    const probe = new NetBirdStatusProbe({
      enabled: true,
      now: () => now,
      bins: ["/Applications/NetBird.app/Contents/MacOS/netbird"],
      hasCgnatIface: () => true,
      runCmd: async () => {
        calls += 1;
        if (calls === 1) return null;
        return JSON.stringify({
          netbirdIp: "100.77.12.34/16",
          management: { connected: true },
          signal: { connected: true },
          peers: { total: 2, connected: 2, details: [{ connectionType: "P2P" }] },
        });
      },
    });
    try {
      assert.equal(await probe.refresh(), null);
      assert.equal(calls, 1);

      // Still within the 10s CGNAT warmup retry window -> does not re-spawn yet.
      now += NETBIRD_STATUS_CGNAT_WARMUP_RETRY_MS - 1_000;
      probe.getCachedSnapshot();
      assert.equal(calls, 1);

      // Past 10s (well before the 60s negative TTL) -> automatically re-probes and discovers NetBird IP.
      assert.ok(NETBIRD_STATUS_CGNAT_WARMUP_RETRY_MS < NETBIRD_STATUS_NEGATIVE_TTL_MS);
      now += 1_500;
      probe.getCachedSnapshot();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(calls, 2);
      assert.equal(probe.getCachedSnapshot()?.ipv4, "100.77.12.34");
    } finally {
      probe.dispose();
    }
  });

  test("spaces.list serves SWR docs snapshot fast even while sharedHeavyProbeGate is 100% saturated", async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b34-spaces-gate-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const docsPath = join(dir, "docs.json");
    const sharedPath = join(dir, "shared.json");
    writeFileSync(sharedPath, JSON.stringify({ "space.colors": {} }), "utf8");
    writeFileSync(
      docsPath,
      JSON.stringify({
        "herdr-app": {
          version: 1,
          value: {
            spaces: [{ id: "sp-netbird", name: "瞬时空间", folder: "/workspace/demo", tabs: [] }],
          },
        },
      }),
      "utf8",
    );

    const h = new Host({
      config: { server: "https://pocket.example.com", token: "t", deviceId: "d", name: "test" },
      log: () => {},
    });
    t.after(() => h.stop());
    h.sources = ["hc"];
    h.app = new HerdrApp("herdr-app", { sharedJsonPath: sharedPath, docsJsonPath: docsPath });
    h.hc.terminals.set("t1", { address: "t1", cwd: "/workspace/demo", labels: { "herdr.space": "sp-netbird" } });
    (h as unknown as { launchersCache: { at: number; list: Promise<unknown> } }).launchersCache = {
      at: Date.now(),
      list: Promise.resolve([{ id: "shell", label: "终端", takesTask: false }]),
    };

    // Saturate every slot of `sharedHeavyProbeGate` with long-running probes.
    const blockers = Array.from({ length: HEAVY_PROBE_MAX_CONCURRENT }, () => createDeferred<void>());
    const blockerJobs = blockers.map((d) => sharedHeavyProbeGate.run(() => d.promise, "high"));
    t.after(async () => {
      for (const b of blockers) b.resolve();
      await Promise.allSettled(blockerJobs);
    });

    let lsEntered = false;
    h.app.ls = async () => {
      lsEntered = true;
      return { spaces: [{ id: "sp-netbird", name: "瞬时空间", folder: "/workspace/demo", tabs: [] }] };
    };

    const handlers = (h as unknown as {
      handlers: { "spaces.list": (p: unknown, from: string) => Promise<{ spaces: Array<{ id: string; name: string }> }> };
    }).handlers;

    const t0 = Date.now();
    const res = await handlers["spaces.list"]({}, "desktop");
    const elapsedMs = Date.now() - t0;

    assert.deepEqual(res.spaces.map((s) => ({ id: s.id, name: s.name })), [{ id: "sp-netbird", name: "瞬时空间" }]);
    assert.ok(
      elapsedMs < HERDR_APP_SPACES_SWR_BUDGET_MS + 600,
      `spaces.list must not stall behind saturated sharedHeavyProbeGate (got ${elapsedMs}ms)`,
    );
    assert.equal(lsEntered, false, "ls() stays politely queued on sharedHeavyProbeGate while SWR serves immediately");

    for (const b of blockers) b.resolve();
    await Promise.allSettled(blockerJobs);
  });

  test("portal.open(browser) passes fastOpen: true and emits initial screenshot asynchronously without blocking RPC", async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b34-fast-portal-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const emittedFrames: PortalFramePayload[] = [];
    const mgr = new PortalManager({
      hostId: () => "host-remote",
      getAgents: () => [],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({}),
      getDirectInfo: () => ({ port: DIRECT_PORT, addrs: ["100.64.77.21"], connectedCount: 1 }),
      hasRemoteViewers: () => true,
      onPortalEvent: (ev: PortalStreamEvent) => {
        if (ev.kind === "portal_frame") emittedFrames.push(ev);
      },
      stateDir: dir,
    });
    t.after(() => mgr.stop());

    const openCalls: Array<{ portalId: string; url: string; fastOpen?: boolean }> = [];
    const deferredCapture = createDeferred<PortalFramePayload | null>();
    const fakeSession = {
      targetId: "tgt-1",
      docGeneration: 1,
      url: "https://pocket.example.com/ops",
      title: "Ops Dashboard",
      closed: false,
      isAuthBlackout: () => false,
      getLatestFrame: () => null,
      captureOnce: () => deferredCapture.promise,
      setScreencastConfig: () => {},
      subscribe: () => () => {},
      onCdpEvent: () => () => {},
    };

    const fakePool = {
      open: async (portalId: string, url: string, opts?: { fastOpen?: boolean }) => {
        openCalls.push({ portalId, url, fastOpen: opts?.fastOpen });
        return { url, title: "Ops Dashboard", targetId: "tgt-1" };
      },
      get: () => fakeSession,
      isExclusiveAudioTarget: () => false,
      close: () => {},
      closeAll: () => {},
      stop: () => {},
    };
    (mgr as unknown as { browser: unknown }).browser = fakePool;

    // `captureOnce()` has NOT resolved yet — `openPortal` must still return immediately!
    const opened = await mgr.openPortal({
      kind: "browser",
      agentKey: "host-remote/hc:t1",
      url: "https://pocket.example.com/ops",
    });

    assert.equal(openCalls.length, 1);
    assert.equal(openCalls[0]?.fastOpen, true, "portal.open(browser) must pass fastOpen: true to avoid 4s load wait");
    assert.equal(opened.item.kind, "browser");
    assert.equal(opened.item.canInteract, true);
    assert.equal(emittedFrames.length, 0);

    // Resolving background captureOnce streams the first frame asynchronously.
    deferredCapture.resolve({
      portalId: opened.item.id,
      seq: 1,
      mime: "image/jpeg",
      data: "AQID",
      width: 1280,
      height: 800,
      at: Date.now(),
    });
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(emittedFrames.length, 1);
    assert.equal(emittedFrames[0]?.portalId, opened.item.id);
  });
});
