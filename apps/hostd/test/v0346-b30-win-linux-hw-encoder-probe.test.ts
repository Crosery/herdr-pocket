/**
 * Permanent deterministic regression suite for R-02 Windows & Linux hardware video encoder
 * auto-probing (NVENC / QSV / AMF / VAAPI), priority selection, runtime failure demotion,
 * and clean fallback to existing JPEG capture path (`apps/hostd/src/portal/hwEncoderProbe.ts`
 * & `osCapture.ts`).
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  WinLinuxHwEncoderRegistry,
  buildHwCaptureFfmpegArgs,
  parseFfmpegVideoEncoders,
  probeWinLinuxHardwareEncoders,
  selectPreferredHardwareEncoder,
  tryCaptureWinLinuxHwVideoFrame,
} from "../src/portal/hwEncoderProbe.ts";
import { OsCaptureDriver } from "../src/portal/osCapture.ts";

const SAMPLE_FFMPEG_ENCODERS = [
  "Encoders:",
  " V..... = Video",
  " ------",
  " V....D libx264              libx264 H.264 / AVC",
  " V....D h264_nvenc           NVIDIA NVENC H.264 encoder (codec h264)",
  " V....D h264_qsv             H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (Intel Quick Sync Video acceleration)",
  " V....D h264_amf             AMD AMF H.264 Encoder (codec h264)",
  " V....D h264_vaapi           H.264/AVC (VAAPI) (codec h264)",
  " V....D hevc_nvenc           NVIDIA NVENC hevc encoder (codec hevc)",
  " V....D hevc_vaapi           H.265/HEVC (VAAPI) (codec hevc)",
  " V....D hevc_qsv             HEVC (Intel Quick Sync Video acceleration)",
  " V....D hevc_amf             AMD AMF HEVC encoder (codec hevc)",
  " A....D aac                  AAC (Advanced Audio Coding)",
].join("\n");

test("parseFfmpegVideoEncoders extracts compiled video encoders and ignores audio/headers", () => {
  const set = parseFfmpegVideoEncoders(SAMPLE_FFMPEG_ENCODERS);
  assert.equal(set.has("h264_nvenc"), true);
  assert.equal(set.has("h264_qsv"), true);
  assert.equal(set.has("h264_amf"), true);
  assert.equal(set.has("h264_vaapi"), true);
  assert.equal(set.has("hevc_nvenc"), true);
  assert.equal(set.has("aac"), false);
});

test("Windows probes NVENC -> QSV -> AMF in strict priority order and falls back when NVENC fails GPU smoke test", async () => {
  const smokeTried: string[] = [];
  const res = await probeWinLinuxHardwareEncoders({
    platform: "win32",
    env: {},
    hasCmd: (c) => c === "ffmpeg",
    pathExists: () => false,
    exec: async (_cmd, args) => {
      if (args.includes("-encoders")) {
        return { code: 0, stdout: Buffer.from(SAMPLE_FFMPEG_ENCODERS), stderr: "" };
      }
      const encIdx = args.indexOf("-c:v");
      const enc = encIdx >= 0 ? args[encIdx + 1]! : "";
      smokeTried.push(enc);
      // Simulate Intel GPU machine: NVENC fails smoke test, QSV succeeds, AMF fails
      return { code: enc.endsWith("_qsv") ? 0 : 1, stdout: Buffer.alloc(0), stderr: "" };
    },
  });

  assert.equal(selectPreferredHardwareEncoder(res, "h264")?.ffmpegEncoder, "h264_qsv");
  assert.equal(selectPreferredHardwareEncoder(res, "hevc")?.ffmpegEncoder, "hevc_qsv");
  assert.ok(smokeTried.indexOf("h264_nvenc") < smokeTried.indexOf("h264_qsv"));
  assert.ok(smokeTried.indexOf("h264_qsv") < smokeTried.indexOf("h264_amf"));
  assert.ok(res.failedEncoders.includes("h264_nvenc"));
});

test("Linux probes NVENC -> VAAPI -> QSV -> AMF, validates DRM render node, and builds valid capture args", async () => {
  const res = await probeWinLinuxHardwareEncoders({
    platform: "linux",
    env: {},
    hasCmd: (c) => c === "ffmpeg",
    pathExists: (p) => p === "/dev/dri/renderD128",
    exec: async (_cmd, args) => {
      if (args.includes("-encoders")) {
        return { code: 0, stdout: Buffer.from(SAMPLE_FFMPEG_ENCODERS), stderr: "" };
      }
      const encIdx = args.indexOf("-c:v");
      const enc = encIdx >= 0 ? args[encIdx + 1]! : "";
      return { code: enc.endsWith("_vaapi") ? 0 : 1, stdout: Buffer.alloc(0), stderr: "" };
    },
  });

  assert.equal(res.vaapiDevice, "/dev/dri/renderD128");
  const h264 = selectPreferredHardwareEncoder(res, "h264");
  assert.equal(h264?.ffmpegEncoder, "h264_vaapi");
  const captureArgs = buildHwCaptureFfmpegArgs({
    platform: "linux",
    candidate: h264!,
    vaapiDevice: res.vaapiDevice,
    windowId: "screen:0",
    display: ":0",
    maxWidth: 1280,
    showCursor: true,
  });
  assert.ok(captureArgs);
  assert.ok(captureArgs.includes("-vaapi_device"));
  assert.ok(captureArgs.includes("/dev/dri/renderD128"));
  assert.ok(captureArgs.includes("h264_vaapi"));

  // Without /dev/dri/renderD128, VAAPI is skipped cleanly and falls back to AMF when available
  const noDri = await probeWinLinuxHardwareEncoders({
    platform: "linux",
    env: {},
    hasCmd: (c) => c === "ffmpeg",
    pathExists: () => false,
    exec: async (_cmd, args) => {
      if (args.includes("-encoders")) {
        return { code: 0, stdout: Buffer.from(SAMPLE_FFMPEG_ENCODERS), stderr: "" };
      }
      const encIdx = args.indexOf("-c:v");
      const enc = encIdx >= 0 ? args[encIdx + 1]! : "";
      return { code: enc === "h264_amf" ? 0 : 1, stdout: Buffer.alloc(0), stderr: "" };
    },
  });
  assert.equal(noDri.vaapiDevice, null);
  assert.equal(selectPreferredHardwareEncoder(noDri, "h264")?.ffmpegEncoder, "h264_amf");
});

test("WinLinuxHwEncoderRegistry caches probes, demotes runtime-failing encoder, and falls back to secondary or JPEG", async () => {
  const registry = new WinLinuxHwEncoderRegistry();
  let encoderListCalls = 0;
  let failNvencRuntime = true;

  const deps = {
    platform: "linux" as NodeJS.Platform,
    env: { DISPLAY: ":0" },
    hasCmd: (c: string) => c === "ffmpeg",
    pathExists: (p: string) => p === "/dev/dri/renderD128",
    exec: async (_cmd: string, args: string[]) => {
      if (args.includes("-encoders")) {
        encoderListCalls += 1;
        return { code: 0, stdout: Buffer.from(SAMPLE_FFMPEG_ENCODERS), stderr: "" };
      }
      if (args.includes("null")) {
        // Both NVENC and VAAPI pass smoke test
        const enc = args[args.indexOf("-c:v") + 1]!;
        return { code: enc === "h264_nvenc" || enc === "h264_vaapi" ? 0 : 1, stdout: Buffer.alloc(0), stderr: "" };
      }
      const enc = args[args.indexOf("-c:v") + 1]!;
      if (enc === "h264_nvenc" && failNvencRuntime) {
        return { code: 1, stdout: Buffer.alloc(0), stderr: "nvenc session limit reached" };
      }
      return { code: 0, stdout: Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1e, 0xaa]), stderr: "" };
    },
  };

  // First runtime call tries NVENC -> fails -> returns null (caller falls back to JPEG) & demotes NVENC
  const first = await tryCaptureWinLinuxHwVideoFrame({
    registry,
    deps,
    windowId: "screen:0",
    display: ":0",
    maxWidth: 1280,
    showCursor: true,
    preferredVideoCodec: "h264",
    t0: Date.now(),
    captureUs: 1000,
  });
  assert.equal(first, null);
  assert.equal(encoderListCalls, 1);

  // Second call automatically promotes VAAPI without re-probing ffmpeg -encoders
  const second = await tryCaptureWinLinuxHwVideoFrame({
    registry,
    deps,
    windowId: "screen:0",
    display: ":0",
    maxWidth: 1280,
    showCursor: true,
    preferredVideoCodec: "h264",
    t0: Date.now(),
    captureUs: 2000,
  });
  assert.ok(second);
  assert.equal(second.mime, "video/h264");
  assert.equal(second.hwEncoder, "h264_vaapi");
  assert.equal(second.keyframe, true);
  assert.equal(encoderListCalls, 1, "TTL cache must avoid repeated ffmpeg -encoders spawns");
});

test("OsCaptureDriver cleanly falls back to existing Linux X11 JPEG path when no hardware encoder is usable", async () => {
  // Minimal valid JPEG SOI + SOF0 (16x16) + EOI bytes
  const fakeJpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);
  const driver = new OsCaptureDriver({
    platform: "linux",
    env: { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" },
    hasCmd: (c) => c === "ffmpeg" || c === "maim",
    pathExists: () => false,
    execBin: async (cmd, args) => {
      if (cmd === "ffmpeg" && args.includes("-encoders")) {
        return { code: 0, stdout: Buffer.from(" V....D libx264\n"), stderr: "" };
      }
      if (cmd === "maim") {
        return { code: 0, stdout: fakeJpeg, stderr: "" };
      }
      return { code: 1, stdout: Buffer.alloc(0), stderr: "" };
    },
  });

  const probe = await driver.probeHardwareEncoders();
  assert.equal(probe.available.length, 0);

  const frame = await driver.captureWindow("screen:0", {
    maxWidth: 1280,
    quality: 75,
    preferredVideoCodec: "h264",
    skipBase64: true,
  });
  assert.ok(frame, "must cleanly fall back to existing maim/JPEG capture when no HW encoder is present");
  assert.equal(frame.mime, "image/jpeg");
  assert.deepEqual(frame.rawBytes, fakeJpeg);
  driver.dispose();
});
