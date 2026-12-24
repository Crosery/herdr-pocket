import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  FILE_DIRECT_FIRST_BYTE_TIMEOUT_MS,
  FILE_PREVIEW_STALL_WARN_MS,
  FILE_SIZE_BUCKET_16M_BYTES,
  FILE_SIZE_BUCKET_1M_BYTES,
  FILE_SIZE_BUCKET_64K_BYTES,
  FILE_SIZE_BUCKET_64M_BYTES,
  FILE_UPLOAD_STALL_WARN_MS,
  HOSTD_EVENT_LOOP_LAG_ERROR_MS,
  HOSTD_EVENT_LOOP_LAG_WARN_MS,
  HOSTD_EVENT_LOOP_SAMPLE_MS,
  JS_LAG_FREEZE_THRESHOLD_MS,
  JS_LAG_SAMPLE_INTERVAL_MS,
  WEBVIEW_FREEZE_WARN_MS,
  WEBVIEW_HEARTBEAT_INTERVAL_MS,
  buildFilePreviewErrorData,
  buildFilePreviewReadyData,
  buildFilePreviewStageData,
  buildFilePreviewStallData,
  buildFilePreviewStartData,
  buildFileUploadDoneData,
  buildFileUploadErrorData,
  buildFileUploadFallbackData,
  buildFileUploadStallData,
  buildFileUploadStartData,
  classifyFileSizeBucket,
  computeThroughputKbps,
  reduceFileTransferMachine,
  sanitizeFileExt,
  sanitizeTransferErrorCode,
  type FilePreviewStage,
  type FileTransferMachineState,
  type FileTransferRoute,
} from "../src/index.ts";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("p0-file-transfer-telemetry contract, privacy redaction & 100-trial PBT", () => {
  test("exports authoritative named thresholds with zero drift", () => {
    assert.equal(FILE_PREVIEW_STALL_WARN_MS, 4_000);
    assert.equal(FILE_UPLOAD_STALL_WARN_MS, 5_000);
    assert.equal(FILE_DIRECT_FIRST_BYTE_TIMEOUT_MS, 3_500);
    assert.equal(WEBVIEW_HEARTBEAT_INTERVAL_MS, 1_000);
    assert.equal(WEBVIEW_FREEZE_WARN_MS, 2_500);
    assert.equal(JS_LAG_SAMPLE_INTERVAL_MS, 250);
    assert.equal(JS_LAG_FREEZE_THRESHOLD_MS, 400);
    assert.equal(HOSTD_EVENT_LOOP_SAMPLE_MS, 500);
    assert.equal(HOSTD_EVENT_LOOP_LAG_WARN_MS, 400);
    assert.equal(HOSTD_EVENT_LOOP_LAG_ERROR_MS, 1_500);
  });

  test("strictly redacts paths, filenames, query tokens, and error secrets across all builders", () => {
    const fakeToken = `${"hp"}_placeholder_${"9876543210abcdef"}`;
    const fakeBearer = `Bearer ${"dummy_secret_jwt_payload_123456"}`;
    const secretUnixPath = `/Users/alice/private-vault/finance-2026/secret-plan.PNG?token=${fakeToken}`;
    const secretWinPath = `C:\\Users\\bob\\Confidential\\payroll\\report.pdf#sig=${fakeToken}`;
    const secretNoExt = "/Users/alice/private-vault/supersecretname";
    const secretDotfile = "/Users/alice/private-vault/.env";
    const leakyErr = new Error(
      `Failed reading ${secretUnixPath} with ${fakeBearer} HTTP 502 bad gateway`,
    );

    assert.equal(sanitizeFileExt(secretUnixPath), "png");
    assert.equal(sanitizeFileExt(secretWinPath), "pdf");
    assert.equal(sanitizeFileExt(secretNoExt), "none");
    assert.equal(sanitizeFileExt(secretDotfile), "none");
    assert.equal(sanitizeTransferErrorCode(leakyErr), "http_502");
    assert.equal(sanitizeTransferErrorCode(new Error("first_byte_timeout on direct")), "first_byte_timeout");
    assert.equal(sanitizeTransferErrorCode({ name: "AbortError", message: "ignored" }), "aborted");
    assert.equal(sanitizeTransferErrorCode({ code: "secret_token_leak_123" }), "unknown");
    const secretCodePrefixes = [
      `${"hp"}_placeholder_123456`,
      `${"sk"}-placeholder_123456`,
      `${"sk"}_live_placeholder_123`,
      `${"ghp"}_placeholder_123456`,
      `${"gho"}_placeholder_123456`,
      `${"github_pat"}_placeholder_123`,
      `${"xoxb"}-placeholder_123456`,
      `${"AIza"}PlaceholderKey1234567890`,
    ];
    for (const secretCode of secretCodePrefixes) {
      assert.equal(
        sanitizeTransferErrorCode({ code: secretCode }),
        "unknown",
        `secret-like err.code "${secretCode}" must never pass through raw`,
      );
    }

    const payloads = [
      buildFilePreviewStartData({
        traceId: `pv_1/${secretUnixPath}`,
        ext: secretUnixPath,
        bytes: FILE_SIZE_BUCKET_1M_BYTES + 123,
        isLocal: false,
        hasDirect: true,
        directKind: "lan-p2p",
      }),
      buildFilePreviewStageData({
        traceId: "pv_2",
        ext: secretWinPath,
        stage: "fallback",
        route: "http-p2p",
        ms: 3501,
        bytes: FILE_SIZE_BUCKET_64K_BYTES,
        reason: `first_byte_timeout ${secretUnixPath}`,
      }),
      buildFilePreviewReadyData({
        traceId: "pv_2",
        ext: secretUnixPath,
        route: "relay-stream",
        totalMs: 4200,
        firstByteMs: 3600,
        bytes: FILE_SIZE_BUCKET_16M_BYTES,
        fallbackCount: 1,
      }),
      buildFilePreviewStallData({
        traceId: "pv_3",
        ext: secretNoExt,
        route: "webrtc",
        stage: "fetch_start",
        ms: 4100,
        bytes: 0,
      }),
      buildFilePreviewErrorData({
        traceId: "pv_4",
        ext: secretUnixPath,
        route: "relay-rpc",
        stage: "fetch_start",
        ms: 5200,
        error: leakyErr,
        fallbackExhausted: true,
        bytes: FILE_SIZE_BUCKET_64M_BYTES + 1,
      }),
      buildFileUploadStartData({
        traceId: "up_1",
        ext: secretWinPath,
        bytes: 512_000,
        isLocal: false,
        hasDirect: true,
      }),
      buildFileUploadFallbackData({
        traceId: "up_1",
        ext: secretUnixPath,
        fromRoute: "webrtc",
        toRoute: "relay-rpc",
        ms: 2100,
        reason: leakyErr,
        bytes: 512_000,
      }),
      buildFileUploadStallData({
        traceId: "up_1",
        ext: secretUnixPath,
        route: "relay-rpc",
        ms: 5300,
        bytes: 128_000,
        totalBytes: 512_000,
      }),
      buildFileUploadDoneData({
        traceId: "up_1",
        ext: secretUnixPath,
        route: "http-p2p",
        bytes: 1_000_000,
        totalMs: 1_000,
        retries: 1,
      }),
      buildFileUploadErrorData({
        traceId: "up_2",
        ext: secretUnixPath,
        route: "relay-rpc",
        ms: 6100,
        error: leakyErr,
        bytes: 100_000,
        retries: 3,
      }),
    ];

    const serialized = JSON.stringify(payloads);
    const forbiddenSubstrings = [
      "/Users/",
      "C:\\\\Users",
      "alice",
      "bob",
      "private-vault",
      "finance-2026",
      "secret-plan",
      "supersecretname",
      "Confidential",
      "payroll",
      fakeToken,
      "dummy_secret_jwt_payload",
      "Bearer",
    ];
    for (const needle of forbiddenSubstrings) {
      assert.ok(
        !serialized.includes(needle),
        `telemetry payload leaked forbidden token/path "${needle}": ${serialized}`,
      );
    }

    assert.equal(classifyFileSizeBucket(0), "0");
    assert.equal(classifyFileSizeBucket(1024), "lt_64k");
    assert.equal(classifyFileSizeBucket(FILE_SIZE_BUCKET_64K_BYTES), "64k_1m");
    assert.equal(classifyFileSizeBucket(FILE_SIZE_BUCKET_1M_BYTES), "1m_16m");
    assert.equal(classifyFileSizeBucket(FILE_SIZE_BUCKET_16M_BYTES), "16m_64m");
    assert.equal(classifyFileSizeBucket(FILE_SIZE_BUCKET_64M_BYTES), "gt_64m");
    assert.equal(computeThroughputKbps(125_000, 1_000), 1_000);
    assert.equal(computeThroughputKbps(0, 1_000), 0);
  });

  test("100-trial seeded PBT over stall, first-byte fallback, and terminal absorbing invariants", () => {
    const rng = mulberry32(0xb15_2026);
    const routes: FileTransferRoute[] = ["local-http", "http-p2p", "webrtc", "relay-stream", "relay-rpc"];
    const stages: FilePreviewStage[] = ["ticket", "fetch_start", "first_byte", "decode", "render"];

    for (let trial = 0; trial < 100; trial += 1) {
      const startRoute = routes[Math.floor(rng() * routes.length)]!;
      let state: FileTransferMachineState = reduceFileTransferMachine(
        { status: "idle", route: "unknown", stage: "ticket", fallbackCount: 0, stallCount: 0, firstByteMs: null },
        { type: "start", route: startRoute },
      );
      assert.equal(state.status, "active");
      assert.equal(state.route, startRoute);

      let elapsed = 0;
      const steps = 12 + Math.floor(rng() * 15);
      for (let s = 0; s < steps; s += 1) {
        const prev = state;
        const roll = rng();
        elapsed += 300 + Math.floor(rng() * 1_600);

        if (roll < 0.35) {
          const nextStage = stages[Math.floor(rng() * stages.length)]!;
          state = reduceFileTransferMachine(state, {
            type: "stage",
            stage: nextStage,
            route: state.route,
            ms: elapsed,
          });
        } else if (roll < 0.65) {
          state = reduceFileTransferMachine(state, { type: "tick", elapsedMs: elapsed });
        } else if (roll < 0.8) {
          const toRoute = routes[Math.floor(rng() * routes.length)]!;
          state = reduceFileTransferMachine(state, { type: "fallback", toRoute });
        } else if (roll < 0.9) {
          state = reduceFileTransferMachine(state, { type: "ready" });
        } else if (roll < 0.95) {
          state = reduceFileTransferMachine(state, { type: "error" });
        } else {
          state = reduceFileTransferMachine(state, { type: "abort" });
        }

        // Invariant 1: terminal states are strictly absorbing.
        if (prev.status === "ready" || prev.status === "error" || prev.status === "aborted") {
          assert.deepEqual(state, prev, `trial=${trial} step=${s}: terminal state mutated`);
        }
        // Invariant 2: fallbackCount & stallCount are strictly monotonic non-decreasing.
        assert.ok(state.fallbackCount >= prev.fallbackCount);
        assert.ok(state.stallCount >= prev.stallCount);
        // Invariant 3: firstByteMs once recorded never changes and is >= 0.
        if (prev.firstByteMs !== null) {
          assert.equal(state.firstByteMs, prev.firstByteMs);
        }
        if (state.firstByteMs !== null) {
          assert.ok(state.firstByteMs >= 0);
        }
        // Invariant 4: direct P2P with 0 first byte past 3.5s NEVER stays stuck on direct route.
        if (
          prev.status === "active" &&
          (prev.route === "http-p2p" || prev.route === "webrtc") &&
          prev.firstByteMs === null &&
          roll >= 0.35 &&
          roll < 0.65 &&
          elapsed >= FILE_DIRECT_FIRST_BYTE_TIMEOUT_MS
        ) {
          assert.equal(state.route, "relay-stream");
          assert.equal(state.stage, "fallback");
          assert.equal(state.fallbackCount, prev.fallbackCount + 1);
        }
      }
    }
  });
});
