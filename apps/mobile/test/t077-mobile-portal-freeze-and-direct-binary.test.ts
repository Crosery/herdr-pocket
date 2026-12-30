import assert from "node:assert/strict";
import test, { describe } from "node:test";

const moduleName = "node:module";
const { registerHooks } = await import(moduleName);
const protocolUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
registerHooks({
  resolve(id: string, ctx: { parentURL?: string }, next: (id: string, ctx: object) => { url: string }) {
    if (id === "@herdr-pocket/protocol") return next(protocolUrl, ctx);
    if (
      (id.startsWith("./") || id.startsWith("../")) &&
      !id.endsWith(".ts") &&
      !id.endsWith(".js") &&
      ctx.parentURL?.includes("/mobile/src/lib/")
    ) {
      return next(`${id}.ts`, ctx);
    }
    return next(id, ctx);
  },
});

const protocol = await import("@herdr-pocket/protocol");
const {
  MobilePortalFreezeWatch,
  MOBILE_AWAITING_FIRST_FRAME_COPY,
  PORTAL_FREEZE_MAX_AUTO_REBUILDS,
} = await import("../src/lib/portalFreezeWatch.ts");
const { decodeMobileRelayBinaryPackets } = await import("../src/lib/mobileRelayBinaryPortal.ts");

describe("T-077 Mobile Portal Freeze Watch & Direct Binary Frames", () => {
  test("MobilePortalFreezeWatch distinguishes 0-frame awaitingFirstFrame, bounds auto-rebuilds, dedups same-tick logs, and keeps static idle healthy", () => {
    const rebuilds: number[] = [];
    const logs: Array<{ category: string; surfaceEpoch?: number }> = [];
    const start = 50_000;
    const fw = new MobilePortalFreezeWatch({
      portalId: "ptl-mob-zero",
      nowMs: start,
      callbacks: {
        onRebuildSurface: (epoch: number) => rebuilds.push(epoch),
        onViewerLog: (entry: { category: string; surfaceEpoch?: number }) =>
          logs.push({ category: entry.category, surfaceEpoch: entry.surfaceEpoch }),
      },
    });

    // Only pulse with encoderFrames=0 and 0 rendered frames -> awaitingFirstFrame (never "画面暂时静止")
    for (let sec = 1; sec <= 4; sec += 1) {
      const t = start + sec * protocol.PORTAL_PULSE_INTERVAL_MS;
      fw.recordPulse({ kind: "portal_pulse", portalId: "ptl-mob-zero", encoderFrames: 0, inputSeq: 0, mode: "sharp_hold", at: t }, t);
    }
    const quiet = fw.evaluate(start + protocol.PORTAL_FREEZE_QUIET_MS);
    assert.equal(quiet.cause, "quiet");
    assert.equal(quiet.banner?.awaitingFirstFrame, true);
    assert.equal(quiet.banner?.title, MOBILE_AWAITING_FIRST_FRAME_COPY.title);

    // First auto-rebuild emits only surface_rebuild log (no same-tick duplicate freeze log)
    const beforeLogs = logs.length;
    const reb1 = fw.evaluate(start + protocol.PORTAL_FREEZE_AUTO_RECOVER_MS);
    assert.equal(reb1.rebuilt, true);
    assert.equal(reb1.surfaceEpoch, 1);
    assert.equal(logs.slice(beforeLogs).length, 1);
    assert.equal(logs.slice(beforeLogs)[0]?.category, "surface_rebuild");

    // Bounded at PORTAL_FREEZE_MAX_AUTO_REBUILDS (fixes infinite mobile 6s rebuild loop!)
    let t = start + protocol.PORTAL_FREEZE_AUTO_RECOVER_MS;
    for (let i = 0; i < 10; i += 1) {
      t += 30_000;
      fw.evaluate(t);
    }
    assert.equal(rebuilds.length, PORTAL_FREEZE_MAX_AUTO_REBUILDS);
    assert.equal(fw.currentSurfaceEpoch, PORTAL_FREEZE_MAX_AUTO_REBUILDS);

    // Manual reconnect resets budget cleanly
    const manualEpoch = fw.recordManualReconnect(t + 1_000);
    assert.equal(manualEpoch, PORTAL_FREEZE_MAX_AUTO_REBUILDS + 1);
    fw.recordRenderedFrame(t + 1_100);
    for (let sec = 1; sec <= 15; sec += 1) {
      const now = t + 1_100 + sec * 1_000;
      fw.recordHeartbeat(now);
      fw.recordPulse({ kind: "portal_pulse", portalId: "ptl-mob-zero", encoderFrames: 1, inputSeq: 0, mode: "sharp_hold", at: now }, now);
      const r = fw.evaluate(now);
      assert.equal(r.cause, null);
      assert.equal(r.rebuilt, false);
    }
  });

  test("decodeMobileRelayBinaryPackets decodes PKF1 and PKB2 micro-batches cleanly for Direct WS & Relay", () => {
    const pkf1 = protocol.encodeBinaryPortalStreamFrame(
      "st-mob-1",
      { portalId: "ptl-mob-1", seq: 1, mime: "image/jpeg", width: 1280, height: 720, at: 1000, byteLength: 4 },
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    );
    const pkb2 = protocol.encodeBinaryPortalBatch([pkf1]);
    const fromSingle = decodeMobileRelayBinaryPackets(pkf1);
    const fromBatch = decodeMobileRelayBinaryPackets(pkb2);
    assert.equal(fromSingle.length, 1);
    assert.equal(fromSingle[0]?.event.portalId, "ptl-mob-1");
    assert.equal(fromBatch.length, 1);
    assert.equal(fromBatch[0]?.event.seq, 1);
  });
});
