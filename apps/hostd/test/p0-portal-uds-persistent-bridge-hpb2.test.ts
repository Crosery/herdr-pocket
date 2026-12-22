/**
 * Permanent P0 Regression Suite (Wave 1 Round-2):
 * 1. QA P0-1: `PersistBridgeSocket` persistent Unix Domain Socket keep-alive bridge (`HPB2` binary + JSON `keepAlive`)
 *    - Verifies 5 consecutive `HPB2` requests + 1 JSON `keepAlive` follow-up reuse 1 single UDS connection in < 50ms
 *      (eliminating stale Request #1 closure timeouts that dropped frame rate to ~0.2fps).
 *    - Verifies fragmented / partial-chunk UDS framing reassembly.
 * 2. QA P2 + Watchdog P2: `PortalManager` `pendingKeyframe` (PLI) integrity
 *    - Verifies `forceKeyframe: true` is NEVER cleared on `unchanged: true`, non-keyframe (`keyframe: false`),
 *      or transient `null` capture failures, and is ONLY cleared after a real frame with `keyframe: true` is emitted.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import type { PortalStreamEvent } from "@herdr-pocket/protocol";
import { PortalManager } from "../src/portal/index.ts";
import { PersistBridgeSocket, type CaptureWindowOptions } from "../src/portal/osCapture.ts";

/** Encodes a native 34-byte `HPB2` zero-Base64 bridge response frame matching `portal_bridge.rs`. */
function encodeHpb2Response(opts: {
  code: number;
  codec: number;
  flags: number;
  width: number;
  height: number;
  seq: number;
  tsUs: bigint;
  stderr: string;
  stdout: Buffer;
}): Buffer {
  const metaBuf = Buffer.from(opts.stderr, "utf8");
  const outBuf = Buffer.alloc(34 + metaBuf.length + opts.stdout.length);
  outBuf.write("HPB2", 0, 4, "ascii");
  outBuf.writeInt32BE(opts.code, 4);
  outBuf.writeUInt8(opts.codec & 0xff, 8);
  outBuf.writeUInt8(opts.flags & 0xff, 9);
  outBuf.writeUInt16BE(opts.width & 0xffff, 10);
  outBuf.writeUInt16BE(opts.height & 0xffff, 12);
  outBuf.writeUInt32BE(opts.seq >>> 0, 14);
  outBuf.writeBigUInt64BE(opts.tsUs, 18);
  outBuf.writeUInt32BE(metaBuf.length >>> 0, 26);
  outBuf.writeUInt32BE(opts.stdout.length >>> 0, 30);
  metaBuf.copy(outBuf, 34);
  opts.stdout.copy(outBuf, 34 + metaBuf.length);
  return outBuf;
}

describe("P0 Wave 1 Hostd: Persistent UDS `HPB2` Bridge & `pendingKeyframe` Integrity", () => {
  test("QA P0-1: PersistBridgeSocket sends 5 consecutive HPB2 requests + 1 JSON request over 1 single UDS connection in < 50ms", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-uds-"));
    const sockPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\hp-uds-${process.pid}-${Date.now()}`
        : path.join(tmpDir, "b.sock");

    let serverConns = 0;
    let serverReqs = 0;
    const serverSockets = new Set<net.Socket>();

    const server = net.createServer((sock) => {
      serverConns += 1;
      serverSockets.add(sock);
      sock.on("close", () => serverSockets.delete(sock));

      let lineBuf = "";
      sock.on("data", (chunk) => {
        lineBuf += chunk.toString("utf8");
        let nl = lineBuf.indexOf("\n");
        while (nl >= 0) {
          const raw = lineBuf.slice(0, nl).trim();
          lineBuf = lineBuf.slice(nl + 1);
          if (raw) {
            serverReqs += 1;
            const reqNo = serverReqs;
            const parsed = JSON.parse(raw) as { args?: string[]; binaryResponse?: boolean };
            if (parsed.binaryResponse) {
              const payload = Buffer.from(`h264-au-frame-${reqNo}-payload-${"x".repeat(reqNo * 7)}`, "utf8");
              const meta = `PORTAL_FRAME_META {"width":1920,"height":1080,"codec":"h264","keyframe":${reqNo === 1},"seq":${reqNo}}\n`;
              const frame = encodeHpb2Response({
                code: 0,
                codec: 3, // H.264
                flags: reqNo === 1 ? 5 : 4, // keyframe|srgb or srgb
                width: 1920,
                height: 1080,
                seq: reqNo,
                tsUs: BigInt(1_760_000_000_000_000 + reqNo * 8_333),
                stderr: meta,
                stdout: payload,
              });
              // On request #3, split write across 3 tiny chunks (including mid-header) to prove partial-chunk reassembly!
              if (reqNo === 3) {
                sock.write(frame.subarray(0, 12));
                setImmediate(() => {
                  if (!sock.destroyed) sock.write(frame.subarray(12, 34 + 10));
                  setImmediate(() => {
                    if (!sock.destroyed) sock.write(frame.subarray(34 + 10));
                  });
                });
              } else {
                sock.write(frame);
              }
            } else {
              const jsonPayload = Buffer.from(`json-keepalive-${reqNo}`, "utf8").toString("base64");
              sock.write(
                `${JSON.stringify({
                  code: 0,
                  stdoutBase64: jsonPayload,
                  stderr: `JSON_META_${reqNo}`,
                  keepAlive: true,
                })}\n`,
              );
            }
          }
          nl = lineBuf.indexOf("\n");
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, () => resolve());
    });

    const bridge = new PersistBridgeSocket();
    try {
      const t0 = performance.now();
      for (let i = 1; i <= 5; i++) {
        const res = await bridge.request(sockPath, ["capture", String(i)], 4_800, true);
        assert.ok(res, `HPB2 request #${i} must succeed without timing out`);
        assert.equal(res.code, 0);
        const expectedPayload = `h264-au-frame-${i}-payload-${"x".repeat(i * 7)}`;
        assert.equal(res.stdout.toString("utf8"), expectedPayload, `HPB2 request #${i} payload must match`);
        assert.ok(res.stderr.includes(`"seq":${i}`), `HPB2 request #${i} stderr metadata must match`);
      }
      const elapsedHpb2Ms = performance.now() - t0;

      // Also verify JSON keepAlive follow-up reuses the exact same socket!
      const jsonRes = await bridge.request(sockPath, ["list-windows"], 4_800, false);
      assert.ok(jsonRes, "JSON keepAlive follow-up must succeed on same persistent connection");
      assert.equal(jsonRes.code, 0);
      assert.equal(jsonRes.stdout.toString("utf8"), "json-keepalive-6");
      assert.equal(jsonRes.stderr, "JSON_META_6");

      assert.equal(serverConns, 1, `expected 1 persistent UDS connection, got ${serverConns}`);
      assert.equal(serverReqs, 6, `expected 6 requests (5 HPB2 + 1 JSON), got ${serverReqs}`);
      const hpb2BudgetMs = process.env.CI ? 500 : 50;
      assert.ok(
        elapsedHpb2Ms < hpb2BudgetMs,
        `5 consecutive HPB2 requests over persistent UDS took ${elapsedHpb2Ms.toFixed(1)}ms (budget < ${hpb2BudgetMs}ms)`,
      );
    } finally {
      bridge.dispose();
      for (const s of serverSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("QA P2 + Watchdog P2: PortalManager preserves pendingKeyframe across unchanged, non-keyframe, and null captures until an actual keyframe is emitted", async () => {
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), "hp-portal-pli-"));
    const events: PortalStreamEvent[] = [];
    const manager = new PortalManager({
      hostId: () => "host-test",
      getAgents: () => [],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({ extraRoots: [tmpState] }),
      getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
      hasRemoteViewers: () => true,
      onPortalEvent: () => {},
      stateDir: tmpState,
    });

    const recordedForceFlags: boolean[] = [];
    let streamStarted = false;
    let callIdx = 0;
    const fakeIdr = Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x2a, 0, 0, 0, 1, 0x65, 0x88, 0x99]);
    const fakeP = Buffer.from([0, 0, 0, 1, 0x41, 0x9a, 0x22, 0x33, 0x44]);

    // Override OS capture driver cleanly for deterministic sequence testing:
    // Call 1 (after subscribe): initial IDR -> clears initial pendingKeyframe
    // Call 2: normal P-frame (forceKeyframe MUST be false) -> test then sends PLI config `{ keyframe: true }`
    // Call 3 (after PLI): returns `unchanged: true` -> pendingKeyframe MUST stay true!
    // Call 4: returns non-keyframe `keyframe: false` -> pendingKeyframe MUST stay true!
    // Call 5: returns `null` (capture error) -> pendingKeyframe MUST stay true!
    // Call 6: returns actual `keyframe: true` IDR -> pendingKeyframe clears ONLY NOW!
    // Call 7: normal P-frame -> forceKeyframe MUST be false!
    let pliTriggered = false;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });

    (manager.capture as unknown as {
      listWindows: () => Promise<unknown[]>;
      checkPermissionNote: () => Promise<string | null>;
      captureWindow: (winId: string, opts?: CaptureWindowOptions) => Promise<unknown>;
    }).listWindows = async () => [
      { id: "win-42", appName: "DemoApp", title: "Demo Window", bounds: { x: 0, y: 0, width: 1280, height: 720 } },
    ];
    (manager.capture as unknown as { checkPermissionNote: () => Promise<string | null> }).checkPermissionNote =
      async () => null;

    let portalId = "";
    const viewerId = "viewer-pli-1";

    (manager.capture as unknown as {
      captureWindow: (winId: string, opts?: CaptureWindowOptions) => Promise<unknown>;
    }).captureWindow = async (_winId: string, opts?: CaptureWindowOptions) => {
      if (!streamStarted) {
        // Initial openPortal thumbnail probe (pre-subscription)
        return {
          mime: "image/jpeg",
          rawBytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
          data: "",
          width: 1280,
          height: 720,
          nativeSeq: "0",
        };
      }
      callIdx += 1;
      recordedForceFlags.push(Boolean(opts?.forceKeyframe));

      if (callIdx === 1) {
        return {
          mime: "video/h264",
          codec: "h264",
          keyframe: true,
          rawBytes: Buffer.concat([fakeIdr, Buffer.from([1])]),
          data: "",
          width: 1280,
          height: 720,
          nativeSeq: "1",
        };
      }
      if (callIdx === 2) {
        return {
          mime: "video/h264",
          codec: "h264",
          keyframe: false,
          rawBytes: Buffer.concat([fakeP, Buffer.from([2])]),
          data: "",
          width: 1280,
          height: 720,
          nativeSeq: "2",
        };
      }
      if (callIdx === 3) {
        return {
          mime: "video/h264",
          data: "",
          width: 1280,
          height: 720,
          unchanged: true,
          nativeSeq: "2",
        };
      }
      if (callIdx === 4) {
        return {
          mime: "video/h264",
          codec: "h264",
          keyframe: false,
          rawBytes: Buffer.concat([fakeP, Buffer.from([4])]),
          data: "",
          width: 1280,
          height: 720,
          nativeSeq: "4",
        };
      }
      if (callIdx === 5) {
        // Transient capture failure (null): error cooldown is handled by clearing error or waiting.
        return null;
      }
      if (callIdx === 6) {
        return {
          mime: "video/h264",
          codec: "h264",
          keyframe: true,
          rawBytes: Buffer.concat([fakeIdr, Buffer.from([6])]),
          data: "",
          width: 1280,
          height: 720,
          nativeSeq: "6",
        };
      }
      if (callIdx === 7) {
        setImmediate(() => resolveDone());
        return {
          mime: "video/h264",
          codec: "h264",
          keyframe: false,
          rawBytes: Buffer.concat([fakeP, Buffer.from([7])]),
          data: "",
          width: 1280,
          height: 720,
          nativeSeq: "7",
        };
      }
      return { mime: "video/h264", data: "", width: 1280, height: 720, unchanged: true, nativeSeq: "7" };
    };

    let unsub: (() => void) | null = null;
    try {
      const opened = await manager.openPortal({
        kind: "window",
        windowId: "win-42",
        title: "Demo Window",
      });
      portalId = opened.item.id;
      streamStarted = true;

      unsub = manager.subscribe(
        "stream-pli-test",
        {
          portalId,
          fps: 120,
          maxWidth: 1280,
          quality: 80,
          binaryFrames: true,
          videoCodecs: ["h264"],
        },
        (ev) => {
          events.push(ev);
          // Trigger explicit PLI right after Call #2 emits a normal P-frame!
          if (ev.kind === "portal_frame" && callIdx === 2 && !pliTriggered) {
            pliTriggered = true;
            void manager.sendInput(portalId, { type: "config", keyframe: true }, viewerId).catch(() => {});
          }
        },
        viewerId,
      );

      await Promise.race([
        donePromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Timed out waiting for PLI sequence (callIdx=${callIdx})`)), 6_000),
        ),
      ]);

      // Exact expected forceKeyframe sequence across all 7 captures:
      // 1: true  (initial IDR -> emitted keyframe=true -> clears)
      // 2: false (normal P-frame -> PLI config arrives right after)
      // 3: true  (PLI active -> unchanged:true MUST NOT clear pendingKeyframe!)
      // 4: true  (PLI STILL active -> keyframe:false MUST NOT clear pendingKeyframe!)
      // 5: true  (PLI STILL active -> null failure MUST NOT clear pendingKeyframe!)
      // 6: true  (PLI STILL active after recovery -> emits actual keyframe=true -> clears!)
      // 7: false (normal P-frame after keyframe delivered)
      assert.deepEqual(
        recordedForceFlags.slice(0, 7),
        [true, false, true, true, true, true, false],
        `forceKeyframe sequence must preserve pendingKeyframe across unchanged/non-keyframe/null: got ${JSON.stringify(recordedForceFlags.slice(0, 7))}`,
      );
      const emittedFrames = events.filter((e) => e.kind === "portal_frame");
      assert.ok(emittedFrames.length >= 4, "must emit real portal frames across recovery sequence");
    } finally {
      unsub?.();
      if (portalId) manager.closePortal(portalId);
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  });
});
