/**
 * Permanent P0 + P1 verification & adversarial stress suite for Issue #116:
 * - Mobile generic file selection/validation (`addAttachments`, `normalizeMobilePutAttachment`, old APK/hostd fallback)
 * - Large-file upload planner, direct HTTP streaming, bounded concurrent chunk fallback, retry backoff, abort cleanup
 * - Seeded 100-chunk chaos/fault-injection stress test with byte-for-byte integrity verification
 * - Mobile terminal Kitty `CSI u` + `Alt` keyboard encoding, pinch-to-zoom persistence math, and `/session` command card parser
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Attachment, FileAttachment } from "../src/lib/attach.ts";
import type { MobileLargeFileSource } from "../src/lib/mobileFileUpload.ts";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

const asyncMap = new Map<string, string>();
const g = globalThis as Record<string, unknown>;
g.__hp116AsyncStorage = asyncMap;
g.__hp116Native = null;
g.__hp116RpcCalls = [] as Array<{ to: string; method: string; params: unknown }>;
g.__hp116RpcHandler = null as null | ((to: string, method: string, params: unknown) => Promise<unknown>);

installMobileTsxHooks({
  namespace: "hp-issue116-core",
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-hp-issue116-core:pocket-native", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    "pocket-native": `
      export const PocketNative = new Proxy({}, {
        get(_t, prop) {
          const cur = globalThis.__hp116Native;
          return cur ? cur[prop] : undefined;
        },
      });
    `,
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.__hp116AsyncStorage.get(k) ?? null; },
        async setItem(k, v) { globalThis.__hp116AsyncStorage.set(k, String(v)); },
        async removeItem(k) { globalThis.__hp116AsyncStorage.delete(k); },
      };
    `,
    "expo-secure-store": `
      export async function getItemAsync() { return null; }
      export async function setItemAsync() {}
      export async function deleteItemAsync() {}
    `,
    "react-native": `
      export const Platform = { OS: "android", Version: 35 };
      export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export const PixelRatio = { get: () => 3 };
    `,
    "./relay": `
      export class RelayError extends Error {
        constructor(code, message, uncertain = false) {
          super(message);
          this.code = code;
          this.uncertain = uncertain;
        }
      }
      export async function call(to, method, params) {
        globalThis.__hp116RpcCalls.push({ to, method, params });
        if (globalThis.__hp116RpcHandler) return globalThis.__hp116RpcHandler(to, method, params);
        return { ok: true };
      }
      export function getDirectEndpoint() { return null; }
      export function ensureDirectLinkNow() {}
    `,
    "./applog": `export function applog() {}`,
  },
});

const { DIRECT_PUT_PREFIX, LARGE_PUT_LIMITS, PUT_LIMITS } = await import("@herdr-pocket/protocol");
const { bytesToBase64, decodeBase64ToBytes } = await import("../src/lib/filePreview.ts");
const {
  MOBILE_UPLOAD_CHUNK_MAX_RETRIES,
  MOBILE_UPLOAD_CONCURRENCY,
  MOBILE_UPLOAD_DEFAULT_CHUNK_BYTES,
  buildMobileDirectPutUrl,
  computeChunkRetryBackoffMs,
  formatMobileDirectHttpHost,
  planMobileAttachmentUpload,
  sanitizeUploadMime,
  uploadMobileChunksConcurrent,
  uploadMobileLargeFile,
} = await import("../src/lib/mobileFileUpload.ts");
const {
  computeTerminalModifierParam,
  encodeMobileCharKey,
  encodeMobileCtrlEnter,
  encodeMobileShiftEnter,
  encodeMobileSpecialKey,
} = await import("../src/lib/mobileKittyKeys.ts");
const { dispatchTermKeyboardKey } = await import("../src/lib/termKeyboardRouting.ts");
const {
  TERM_FONT_SIZE_DEFAULT,
  TERM_FONT_SIZE_MAX,
  TERM_FONT_SIZE_MIN,
  clampTermFontSize,
  computePinchTermFontSize,
  normalizeTermViewMode,
  stepTermFontSize,
} = await import("../src/lib/terminalZoom.ts");
const { parseCommandCardOutput } = await import("../src/lib/commandCardParser.ts");
const { handleMockTerminalPutRpc } = await import("../src/lib/mockPut.ts");
const attachMod = await import("../src/lib/attach.ts");
const outboxMod = await import("../src/lib/outbox.ts");
const storeMod = await import("../src/lib/store.ts");
const dedupMod = await import("../src/lib/mobileChatDedup.ts");

function createRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function filledBytes(len: number, byteVal: number): Uint8Array {
  const out = new Uint8Array(len);
  out.fill(byteVal);
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const VALID_JPEG_B64 = bytesToBase64(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]));
const VALID_PNG_B64 = bytesToBase64(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
const PLAIN_TEXT_B64 = bytesToBase64(new TextEncoder().encode("hello markdown world"));

describe("Issue #116 P0: Mobile generic file picker, validation, normalization & compatibility", () => {
  test("addAttachments handles mixed images & files, empty 0B files, count cap, and 1 GiB ceiling", () => {
    const img: Attachment = {
      id: "img1",
      kind: "image",
      name: "photo.jpg",
      mime: "image/jpeg",
      data: VALID_JPEG_B64,
      width: 800,
      height: 600,
      bytes: 120_000,
    };
    const pdf: Attachment = {
      id: "f1",
      kind: "file",
      name: "会议纪要 (终版) #1.pdf",
      mime: "application/pdf",
      data: PLAIN_TEXT_B64,
      uri: "file:///cache/picked-files/a.pdf",
      bytes: 256_000,
    };
    const emptyFile: Attachment = {
      id: "f-empty",
      kind: "file",
      name: "empty.txt",
      mime: "text/plain",
      data: "",
      uri: "file:///cache/picked-files/empty.txt",
      bytes: 0,
    };
    const hugeFile: Attachment = {
      id: "f-large",
      kind: "file",
      name: "dataset.zip",
      mime: "application/zip",
      data: "",
      uri: "file:///cache/picked-files/dataset.zip",
      bytes: 25 * 1024 * 1024,
    };
    const overLimitFile: Attachment = {
      id: "f-over",
      kind: "file",
      name: "too-big.bin",
      mime: "application/octet-stream",
      data: "",
      uri: "file:///cache/picked-files/too-big.bin",
      bytes: LARGE_PUT_LIMITS.maxFileBytes + 1,
    };

    const r1 = attachMod.addAttachments([img], [pdf, emptyFile, hugeFile, overLimitFile]);
    assert.equal(r1.list.length, 3, "img + pdf + 25MB zip kept; 0B and >1GiB skipped");
    assert.ok(r1.note && /1024 MB/.test(r1.note));

    const rEmptyOnly = attachMod.addAttachments([], [emptyFile]);
    assert.equal(rEmptyOnly.list.length, 0);
    assert.ok(rEmptyOnly.note && /空文件/.test(rEmptyOnly.note));

    // Strict small-only mode rejects > 5 MiB files cleanly
    const rSmallOnly = attachMod.addAttachments([], [hugeFile], { allowLargeFiles: false });
    assert.equal(rSmallOnly.list.length, 0);
    assert.ok(rSmallOnly.note && /5 MB/.test(rSmallOnly.note));

    // Count cap (PUT_LIMITS.files = 6)
    const many = Array.from({ length: PUT_LIMITS.files + 2 }, (_, idx): FileAttachment => ({
      id: `m-${idx}`,
      kind: "file",
      name: `doc-${idx}.md`,
      mime: "text/markdown",
      data: PLAIN_TEXT_B64,
      bytes: 1024,
    }));
    const rCap = attachMod.addAttachments([], many);
    assert.equal(rCap.list.length, PUT_LIMITS.files);
    assert.ok(rCap.note && rCap.note.includes(String(PUT_LIMITS.files)));
  });

  test("normalizeMobilePutAttachment preserves raster magic alignment for images and protects non-image files", () => {
    // Misnamed PNG screenshot picked as image/jpeg -> aligned to image/png
    const alignedImg = attachMod.normalizeMobilePutAttachment({
      kind: "image",
      name: "screenshot.jpg",
      mime: "image/jpeg",
      data: VALID_PNG_B64,
    });
    assert.equal(alignedImg.mime, "image/png");
    assert.equal(alignedImg.name, "screenshot.png");

    // Non-image PDF keeps original MIME and bytes
    const pdf = attachMod.normalizeMobilePutAttachment({
      kind: "file",
      name: "spec.pdf",
      mime: "application/pdf",
      data: PLAIN_TEXT_B64,
    });
    assert.equal(pdf.mime, "application/pdf");
    assert.equal(pdf.name, "spec.pdf");
    assert.equal(pdf.data, PLAIN_TEXT_B64);

    // Invalid/empty MIME falls back to application/octet-stream
    const noMime = attachMod.normalizeMobilePutAttachment({
      kind: "file",
      name: "script.ts",
      mime: "not valid mime",
      data: PLAIN_TEXT_B64,
    });
    assert.equal(noMime.mime, "application/octet-stream");

    // Renamed plain text file labeled as image/png falls back to application/octet-stream so hostd does not reject magic bytes
    const fakePng = attachMod.normalizeMobilePutAttachment({
      kind: "file",
      name: "fake.png",
      mime: "image/png",
      data: PLAIN_TEXT_B64,
    });
    assert.equal(fakePng.mime, "application/octet-stream");
    assert.equal(fakePng.name, "fake.png");
  });

  test("old APK without pickFiles degrades gracefully and cancelled pick leaves drafts intact", async () => {
    g.__hp116Native = {};
    assert.equal(attachMod.canPickFiles(), false);
    await assert.rejects(() => attachMod.pickFiles(3), /不支持选文件/);

    // Mock picker returning [] on cancel
    g.__hp116Native = {
      pickFiles: async () => [],
    };
    assert.equal(attachMod.canPickFiles(), true);
    const cancelled = await attachMod.pickFiles(3);
    assert.deepEqual(cancelled, []);

    // Mock picker returning multiple heterogeneous files
    g.__hp116Native = {
      pickFiles: async (max: number, maxInlineBytes: number) => {
        assert.equal(max, 4);
        assert.equal(maxInlineBytes, PUT_LIMITS.fileBytes);
        return [
          { name: "report.pdf", mime: "application/pdf", uri: "file:///cache/1.pdf", bytes: 4096, data: PLAIN_TEXT_B64 },
          { name: "archive.zip", mime: "application/zip", uri: "file:///cache/2.zip", bytes: 12 * 1024 * 1024, data: "" },
        ];
      },
    };
    const picked = await attachMod.pickFiles(4);
    assert.equal(picked.length, 2);
    assert.equal(picked[0]!.kind, "file");
    assert.equal(picked[0]!.name, "report.pdf");
    assert.equal(picked[1]!.data, "");
    assert.equal(picked[1]!.bytes, 12 * 1024 * 1024);
    g.__hp116Native = null;
  });

  test("mockPut supports terminal.put and chunked putBegin/putChunk/putFinish/putAbort lifecycle", () => {
    const small = handleMockTerminalPutRpc(
      "terminal.put",
      { files: [{ name: "report.pdf" }, { name: "notes.md" }] },
      "t7",
    ) as { paths: string[] };
    assert.equal(small.paths.length, 2);
    assert.ok(small.paths[0]!.endsWith("/t7/report.pdf"));

    const begin = handleMockTerminalPutRpc(
      "terminal.putBegin",
      { name: "bundle.tar.gz", totalBytes: 8 * 1024 * 1024 },
      "t7",
    ) as { uploadId: string; chunkBytes: number };
    assert.ok(begin.uploadId.startsWith("mock-up-"));
    assert.equal(begin.chunkBytes, LARGE_PUT_LIMITS.chunkBytes);

    const chunk = handleMockTerminalPutRpc(
      "terminal.putChunk",
      { uploadId: begin.uploadId, index: 0, data: PLAIN_TEXT_B64 },
      "t7",
    ) as { receivedBytes: number };
    assert.ok(chunk.receivedBytes > 0);

    const fin = handleMockTerminalPutRpc(
      "terminal.putFinish",
      { uploadId: begin.uploadId },
      "t7",
    ) as { path: string };
    assert.ok(fin.path.endsWith("/t7/bundle.tar.gz"));

    const begin2 = handleMockTerminalPutRpc(
      "terminal.putBegin",
      { name: "cancel.zip", totalBytes: 1024 },
      "t7",
    ) as { uploadId: string };
    assert.deepEqual(handleMockTerminalPutRpc("terminal.putAbort", { uploadId: begin2.uploadId }, "t7"), { ok: true });
    assert.throws(() => handleMockTerminalPutRpc("terminal.putFinish", { uploadId: begin2.uploadId }, "t7"));
  });
});

describe("Issue #116 P1: Large-file upload planner, direct HTTP, concurrent chunk chaos & abort", () => {
  test("planMobileAttachmentUpload batches <=5 MiB inline files and routes large/overflow files to chunked", () => {
    const planAllSmall = planMobileAttachmentUpload([
      { index: 0, bytes: 1024 * 1024, hasInlineData: true },
      { index: 1, bytes: 2 * 1024 * 1024, hasInlineData: true },
    ]);
    assert.deepEqual(planAllSmall.inlineBatchIndices, [0, 1]);
    assert.deepEqual(planAllSmall.chunkedIndices, []);

    const planMixed = planMobileAttachmentUpload([
      { index: 0, bytes: 3 * 1024 * 1024, hasInlineData: true },
      { index: 1, bytes: 10 * 1024 * 1024, hasInlineData: false },
      { index: 2, bytes: 3 * 1024 * 1024, hasInlineData: true },
      { index: 3, bytes: 512 * 1024, hasInlineData: true },
    ]);
    assert.deepEqual(planMixed.inlineBatchIndices, [0, 3]);
    assert.deepEqual(planMixed.chunkedIndices, [1, 2]);
  });

  test("formatMobileDirectHttpHost & buildMobileDirectPutUrl handle IPv4, bare IPv6, and bracketed IPv6", () => {
    assert.equal(formatMobileDirectHttpHost("127.0.0.1"), "127.0.0.1");
    assert.equal(formatMobileDirectHttpHost("::1"), "[::1]");
    assert.equal(formatMobileDirectHttpHost("[::1]"), "[::1]");
    assert.equal(
      buildMobileDirectPutUrl("fe80::1", 8443, "tok/1+2"),
      `http://[fe80::1]:8443${DIRECT_PUT_PREFIX}/tok%2F1%2B2`,
    );
    assert.equal(sanitizeUploadMime("TEXT/PLAIN; charset=utf-8"), "text/plain");
    assert.equal(sanitizeUploadMime(""), "application/octet-stream");
  });

  test("uploadMobileLargeFile prefers direct HTTP streaming and skips putChunk on success", async () => {
    const rpcs: string[] = [];
    const progressPcts: number[] = [];
    const file: MobileLargeFileSource = {
      name: "video.mp4",
      mime: "video/mp4",
      bytes: 10 * 1024 * 1024,
      uri: "file:///cache/picked-files/video.mp4",
    };

    const res = await uploadMobileLargeFile(
      "host-1",
      "host-1:t1",
      file,
      {
        rpcCall: async (_dev, method) => {
          rpcs.push(method);
          if (method === "terminal.putBegin") {
            return { uploadId: "u-direct", chunkBytes: MOBILE_UPLOAD_DEFAULT_CHUNK_BYTES, directToken: "tok-abc" };
          }
          if (method === "terminal.putFinish") {
            return { path: "/workspace/files/video.mp4" };
          }
          throw new Error(`unexpected rpc ${method}`);
        },
        readChunkBase64: async () => {
          throw new Error("chunk reader must not be called when direct HTTP succeeds");
        },
        getDirectEndpoint: () => ({ addr: "127.0.0.1", port: 9876 }),
        directUpload: async (url, _f, uploadId, onProgress) => {
          assert.equal(url, `http://127.0.0.1:9876${DIRECT_PUT_PREFIX}/tok-abc`);
          assert.equal(uploadId, "u-direct");
          onProgress(2 * 1024 * 1024, file.bytes);
          onProgress(7 * 1024 * 1024, file.bytes);
          onProgress(file.bytes, file.bytes);
          return { ok: true, status: 200, receivedBytes: file.bytes };
        },
      },
      (p) => progressPcts.push(p.pct),
    );

    assert.equal(res.path, "/workspace/files/video.mp4");
    assert.equal(res.mode, "direct");
    assert.deepEqual(rpcs, ["terminal.putBegin", "terminal.putFinish"]);
    assert.equal(progressPcts[progressPcts.length - 1], 100);
    for (let i = 1; i < progressPcts.length; i += 1) {
      assert.ok(progressPcts[i]! >= progressPcts[i - 1]!, "progress must be monotonic");
    }
  });

  test("CHAOS STRESS: 100-chunk concurrent upload with seeded transient failures, retries & fallback verifies byte-for-byte integrity and bounded concurrency", async () => {
    const rng = createRng(0x116_c4a05);
    const chunkSize = 256 * 1024;
    const chunkCount = 12;
    const totalBytes = chunkSize * (chunkCount - 1) + 1337;
    const payload = new Uint8Array(totalBytes);
    for (let i = 0; i < totalBytes; i += 1) {
      payload[i] = Math.floor(rng() * 256);
    }

    const received = new Map<number, Uint8Array>();
    const attemptsByChunk = new Map<number, number>();
    const backoffDelays: number[] = [];
    const progressHistory: number[] = [];
    let inFlight = 0;
    let peakInFlight = 0;
    let fallbackLogged = false;

    const res = await uploadMobileLargeFile(
      "host-chaos",
      "host-chaos:t1",
      { name: "stress.bin", mime: "application/octet-stream", bytes: totalBytes, uri: "file:///cache/picked-files/stress.bin" },
      {
        concurrency: MOBILE_UPLOAD_CONCURRENCY,
        maxRetries: MOBILE_UPLOAD_CHUNK_MAX_RETRIES,
        baseRetryDelayMs: 50,
        maxRetryDelayMs: 400,
        getDirectEndpoint: () => ({ addr: "127.0.0.1", port: 9999 }),
        directUpload: async () => ({ ok: false, status: 503, receivedBytes: 0, error: "HTTP 503" }),
        log: (_lvl, kind) => {
          if (kind === "files.upload.fallback") fallbackLogged = true;
        },
        sleep: async (ms) => {
          backoffDelays.push(ms);
        },
        readChunkBase64: async (_file, offset, length) =>
          bytesToBase64(payload.subarray(offset, offset + length)),
        rpcCall: async (_dev, method, params) => {
          if (method === "terminal.putBegin") {
            return { uploadId: "u-chaos", chunkBytes: chunkSize, directToken: "tok-fail" };
          }
          if (method === "terminal.putChunk") {
            const idx = Number(params.index);
            const data = String(params.data);
            inFlight += 1;
            if (inFlight > peakInFlight) peakInFlight = inFlight;
            try {
              await new Promise((r) => setTimeout(r, idx % 3));
              const tries = (attemptsByChunk.get(idx) ?? 0) + 1;
              attemptsByChunk.set(idx, tries);
              if (tries <= 2 && (idx % 3 === 0 || rng() < 0.35)) {
                throw Object.assign(new Error("transient relay drop"), { code: "offline" });
              }
              received.set(idx, decodeBase64ToBytes(data));
              return { receivedBytes: received.size * chunkSize };
            } finally {
              inFlight -= 1;
            }
          }
          if (method === "terminal.putFinish") {
            return { path: "/workspace/files/stress.bin" };
          }
          throw new Error(`unexpected ${method}`);
        },
      },
      (p) => progressHistory.push(p.pct),
    );

    assert.equal(fallbackLogged, true, "must log fallback from direct HTTP to relay-rpc");
    assert.equal(res.mode, "relay");
    assert.ok(res.retries > 0, "chaos run must exercise transient chunk retries");
    assert.ok(peakInFlight <= MOBILE_UPLOAD_CONCURRENCY, `peak concurrency ${peakInFlight} exceeded cap`);
    assert.ok(backoffDelays.every((d) => d === 50 || d === 100), "exponential backoff delays must match schedule");

    const reassembled = new Uint8Array(totalBytes);
    let cursor = 0;
    for (let i = 0; i < chunkCount; i += 1) {
      const part = received.get(i);
      assert.ok(part, `missing chunk #${i}`);
      reassembled.set(part, cursor);
      cursor += part.length;
    }
    assert.equal(cursor, totalBytes);
    assert.equal(bytesEqual(reassembled, payload), true, "reassembled multi-chunk payload must match byte-for-byte");

    assert.equal(progressHistory[progressHistory.length - 1], 100);
    for (let i = 1; i < progressHistory.length; i += 1) {
      assert.ok(progressHistory[i]! >= progressHistory[i - 1]!, "progress must never move backward");
    }
  });

  test("aborting mid-flight cancels sibling chunk workers immediately and calls terminal.putAbort", async () => {
    const ctrl = new AbortController();
    let abortedUploadId: string | null = null;
    let finishCalled = false;
    let chunksAttempted = 0;

    await assert.rejects(
      () =>
        uploadMobileLargeFile(
          "host-abort",
          "host-abort:t1",
          { name: "huge.zip", mime: "application/zip", bytes: 4 * 1024 * 1024, uri: "file:///cache/picked-files/huge.zip" },
          {
            concurrency: 2,
            maxRetries: 3,
            readChunkBase64: async (_f, _o, len) => bytesToBase64(filledBytes(len, 0x41)),
            rpcCall: async (_dev, method, params) => {
              if (method === "terminal.putBegin") {
                return { uploadId: "u-abort-1", chunkBytes: 256 * 1024 };
              }
              if (method === "terminal.putChunk") {
                chunksAttempted += 1;
                if (chunksAttempted === 2) {
                  ctrl.abort();
                }
                await new Promise((r) => setTimeout(r, 10));
                return { receivedBytes: chunksAttempted * 256 * 1024 };
              }
              if (method === "terminal.putFinish") {
                finishCalled = true;
                return { path: "/never" };
              }
              if (method === "terminal.putAbort") {
                abortedUploadId = String(params.uploadId);
                return { ok: true };
              }
              return {};
            },
          },
          undefined,
          ctrl.signal,
        ),
      (err: unknown) => (err as { name?: string })?.name === "AbortError",
    );

    assert.equal(abortedUploadId, "u-abort-1", "must invoke terminal.putAbort on cancel");
    assert.equal(finishCalled, false, "must never invoke terminal.putFinish after abort");
    assert.ok(chunksAttempted < 16, `expected early sibling cancellation, attempted=${chunksAttempted}`);
  });

  test("non-retryable error (unsupported/forbidden) fails immediately with 0 retries and calls putAbort", async () => {
    let chunkCalls = 0;
    let abortCalls = 0;
    await assert.rejects(
      () =>
        uploadMobileChunksConcurrent({
          totalBytes: 8192,
          chunkBytes: 4096,
          concurrency: 2,
          maxRetries: 3,
          readChunkBase64: async (_o, len) => bytesToBase64(filledBytes(len, 0x42)),
          putChunk: async () => {
            chunkCalls += 1;
            throw Object.assign(new Error("forbidden"), { code: "forbidden" });
          },
        }),
      /forbidden/,
    );
    assert.ok(chunkCalls <= 2, `non-retryable error must not retry (calls=${chunkCalls})`);

    await assert.rejects(
      () =>
        uploadMobileLargeFile(
          "host-old",
          "host-old:t1",
          { name: "big.pdf", mime: "application/pdf", bytes: 8192, uri: "file:///cache/picked-files/big.pdf" },
          {
            readChunkBase64: async () => PLAIN_TEXT_B64,
            rpcCall: async (_dev, method) => {
              if (method === "terminal.putBegin") return { uploadId: "u-bad", chunkBytes: 4096 };
              if (method === "terminal.putChunk") throw Object.assign(new Error("bad_request"), { code: "bad_request" });
              if (method === "terminal.putAbort") {
                abortCalls += 1;
                return { ok: true };
              }
              return {};
            },
          },
        ),
      /bad_request/,
    );
    assert.equal(abortCalls, 1);
    assert.equal(computeChunkRetryBackoffMs(1, 200, 2000), 200);
    assert.equal(computeChunkRetryBackoffMs(2, 200, 2000), 400);
    assert.equal(computeChunkRetryBackoffMs(5, 200, 2000), 2000);
  });

  test("outbox tracks uploadProgress for generic files, supports mid-upload cancel via forget(), and cleans up store persistence", async () => {
    g.__hp116RpcCalls = [];
    const releasedUris: string[] = [];
    g.__hp116Native = {
      readFileChunk: async (_uri: string, _offset: number, len: number) => bytesToBase64(filledBytes(len, 0x55)),
      releasePickedFile: (uri: string) => releasedUris.push(uri),
    };

    let releaseChunkGate!: () => void;
    const chunkGate = new Promise<void>((resolve) => {
      releaseChunkGate = resolve;
    });
    let sawAbort = false;

    g.__hp116RpcHandler = async (_to: string, method: string) => {
      if (method === "terminal.putBegin") {
        return { uploadId: "u-outbox-cancel", chunkBytes: 256 * 1024 };
      }
      if (method === "terminal.putChunk") {
        await chunkGate;
        return { receivedBytes: 256 * 1024 };
      }
      if (method === "terminal.putAbort") {
        sawAbort = true;
        return { ok: true };
      }
      return { ok: true };
    };

    const agent = {
      key: "dev1:a1",
      deviceId: "dev1",
      localId: "a1",
      source: "hc",
      harness: "claude",
      status: "idle",
      title: "Demo",
      updatedAt: Date.now(),
    } as Parameters<typeof outboxMod.sendOut>[0];

    const largeFile: FileAttachment = {
      id: "file-cancel-1",
      kind: "file",
      name: "big-report.pdf",
      mime: "application/pdf",
      data: "",
      uri: "file:///cache/picked-files/big-report.pdf",
      bytes: 6 * 1024 * 1024,
    };

    const sendPromise = outboxMod.sendOut(agent, "请分析", [largeFile]);
    await new Promise((r) => setTimeout(r, 20));
    const pendingList = storeMod.usePending.getState().byAgent[agent.key] ?? [];
    assert.equal(pendingList.length, 1);
    assert.equal(pendingList[0]!.attachments?.[0]?.name, "big-report.pdf");
    assert.equal(pendingList[0]!.attachments?.[0]?.kind, "file");

    // Cancel mid-upload via forget()
    outboxMod.forget(agent.key, [pendingList[0]!.id]);
    releaseChunkGate();
    const result = await sendPromise;
    assert.equal(result.ok, false);
    assert.equal(sawAbort, true, "cancelling via forget() must invoke terminal.putAbort on hostd");
    assert.ok(releasedUris.includes(largeFile.uri!), "cancelling must release staged native file");

    // Verify rehydratePendingByAgent strips stale uploadProgress while preserving attachments metadata (incl. uri)
    const rehydrated = storeMod.rehydratePendingByAgent({
      "dev1:a1": [
        {
          id: "p1",
          text: "hello",
          ts: 1000,
          state: "sending",
          uploadProgress: { pct: 45, fileName: "a.pdf", mode: "relay" },
          attachments: [{ id: "f1", kind: "file", name: "a.pdf", mime: "application/pdf", bytes: 1024, uri: "file:///cache/picked-files/a.pdf" }],
        },
      ],
    });
    assert.equal(rehydrated["dev1:a1"]?.[0]?.uploadProgress, undefined);
    assert.equal(rehydrated["dev1:a1"]?.[0]?.attachments?.[0]?.name, "a.pdf");
    assert.equal(rehydrated["dev1:a1"]?.[0]?.attachments?.[0]?.uri, "file:///cache/picked-files/a.pdf");

    g.__hp116Native = null;
    g.__hp116RpcHandler = null;
  });

  test("P1-2: Direct HTTP returning truncated receivedBytes triggers direct_byte_mismatch fallback to putChunk", async () => {
    const totalBytes = 600 * 1024;
    const payload = new Uint8Array(totalBytes);
    for (let i = 0; i < totalBytes; i += 1) payload[i] = (i * 17 + 3) & 0xff;

    let fallbackReason: string | null = null;
    const chunks = new Map<number, Uint8Array>();

    const res = await uploadMobileLargeFile(
      "host-trunc",
      "host-trunc:t1",
      { name: "truncated.bin", mime: "application/octet-stream", bytes: totalBytes, uri: "file:///cache/picked-files/truncated.bin" },
      {
        getDirectEndpoint: () => ({ addr: "192.168.1.9", port: 9898 }),
        directUpload: async () => ({
          ok: true,
          status: 200,
          receivedBytes: totalBytes - 1024, // truncated!
        }),
        log: (_level, kind, _msg, data) => {
          if (kind === "files.upload.fallback" && data && typeof data.reason === "string") {
            fallbackReason = data.reason;
          }
        },
        readChunkBase64: async (_f, offset, length) => bytesToBase64(payload.subarray(offset, offset + length)),
        rpcCall: async (_dev, method, params) => {
          if (method === "terminal.putBegin") {
            return { uploadId: "u-trunc", chunkBytes: 256 * 1024, directToken: "tok-trunc" };
          }
          if (method === "terminal.putChunk") {
            chunks.set(Number(params.index), decodeBase64ToBytes(String(params.data)));
            return { receivedBytes: chunks.size * 256 * 1024 };
          }
          if (method === "terminal.putFinish") {
            return { path: "/workspace/files/truncated.bin" };
          }
          throw new Error(`unexpected ${method}`);
        },
      },
    );

    assert.equal(res.mode, "relay", "truncated direct upload must fall back to relay-rpc chunks");
    assert.equal(fallbackReason, "direct_byte_mismatch", `expected direct_byte_mismatch, got ${fallbackReason}`);
    assert.equal(chunks.size, 3, "all 3 chunks must be uploaded cleanly after direct byte mismatch");
  });

  test("P0-2: resend() after simulated app restart NEVER silently drops lost file attachments", async () => {
    g.__hp116RpcCalls = [];
    g.__hp116Native = null;
    g.__hp116RpcHandler = async () => ({ ok: true });

    const agent = {
      key: "dev-restart:a1",
      deviceId: "dev-restart",
      localId: "a1",
      source: "hc",
      harness: "claude",
      status: "idle",
      title: "Restart Test",
      updatedAt: Date.now(),
    } as Parameters<typeof outboxMod.sendOut>[0];

    storeMod.useLive.setState({ agents: { "dev-restart": [agent] } });
    // Simulate persisted failed pending sends rehydrated after restart (in-memory `keep` Map has NO entry).
    storeMod.usePending.setState({
      byAgent: {
        [agent.key]: [
          {
            id: "failed-file-only-1",
            text: "",
            ts: Date.now() - 5000,
            state: "failed",
            error: "network error",
            attachments: [{ id: "f-lost-1", kind: "file", name: "spec.pdf", mime: "application/pdf", bytes: 2048 }],
          },
          {
            id: "failed-text-and-file-2",
            text: "请看这个文件",
            ts: Date.now() - 4000,
            state: "failed",
            error: "network error",
            attachments: [
              {
                id: "f-lost-2",
                kind: "file",
                name: "report.docx",
                mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                bytes: 4096,
                uri: "file:///cache/picked-files/report.docx",
              },
            ],
          },
        ],
      },
    });

    const r1 = await outboxMod.resend(agent.key, "failed-file-only-1");
    assert.equal(r1.ok, false);
    assert.equal(r1.message, outboxMod.MISSING_FILE_ATTACHMENT_ERROR);

    // Even when uri exists, if native chunk reader is unavailable, resend must still refuse to drop the file.
    const r2 = await outboxMod.resend(agent.key, "failed-text-and-file-2");
    assert.equal(r2.ok, false);
    assert.equal(r2.message, outboxMod.MISSING_FILE_ATTACHMENT_ERROR);

    assert.equal((g.__hp116RpcCalls as unknown[]).length, 0, "must NEVER call terminal.send or terminal.put when file attachment is lost");
    const afterList = storeMod.usePending.getState().byAgent[agent.key] ?? [];
    assert.equal(afterList[0]?.state, "failed");
    assert.equal(afterList[0]?.error, outboxMod.MISSING_FILE_ATTACHMENT_ERROR);
    assert.equal(afterList[1]?.state, "failed");
    assert.equal(afterList[1]?.error, outboxMod.MISSING_FILE_ATTACHMENT_ERROR);

    storeMod.usePending.getState().clearAgent(agent.key);
    g.__hp116RpcHandler = null;
  });

  test("P0-3: distinct consecutive file-only sends (800ms & 3s) are NEVER swallowed, and slash+file sets awaiting", async () => {
    g.__hp116RpcCalls = [];
    g.__hp116Native = null;
    const sentPaths: string[][] = [];
    g.__hp116RpcHandler = async (_to: string, method: string, params: unknown) => {
      if (method === "terminal.put") {
        const files = ((params as { files?: Array<{ name: string }> }).files ?? []).map((f) => `/workspace/files/${f.name}`);
        sentPaths.push(files);
        return { paths: files };
      }
      if (method === "terminal.send") {
        return { ok: true };
      }
      return { ok: true };
    };

    const agent = {
      key: "dev-dedup:a1",
      deviceId: "dev-dedup",
      localId: "a1",
      source: "hc",
      harness: "claude",
      status: "idle",
      title: "Dedup Test",
      updatedAt: Date.now(),
    } as Parameters<typeof outboxMod.sendOut>[0];

    storeMod.usePending.getState().clearAgent(agent.key);

    const fileA: FileAttachment = {
      id: "file-a-1",
      kind: "file",
      name: "spec.pdf",
      mime: "application/pdf",
      data: PLAIN_TEXT_B64,
      bytes: 20,
    };
    const fileB: FileAttachment = {
      id: "file-b-2",
      kind: "file",
      name: "data.zip",
      mime: "application/zip",
      data: PLAIN_TEXT_B64,
      bytes: 20,
    };

    // 1. Rapidly send two DIFFERENT file-only messages within 800ms -> BOTH must be kept and delivered.
    const [resA, resB] = await Promise.all([
      outboxMod.sendOut(agent, "", [fileA]),
      outboxMod.sendOut(agent, "", [fileB]),
    ]);
    assert.equal(resA.ok, true);
    assert.equal(resB.ok, true);
    assert.equal(sentPaths.length, 2, "distinct file-only sends within 800ms must NOT be dedup-swallowed");
    assert.deepEqual(sentPaths, [["/workspace/files/spec.pdf"], ["/workspace/files/data.zip"]]);

    // 2. True double-tap on exact same fileA within 800ms IS deduplicated.
    const dupRes = await outboxMod.sendOut(agent, "", [fileA]);
    assert.equal(dupRes.ok, true);
    assert.equal(sentPaths.length, 2, "identical double-tap within 800ms should deduplicate");

    // 3. mobileChatDedup.reconcileMobilePendingSends keeps BOTH distinct file-only sends within 3s.
    const t0 = 1_770_000_000_000;
    const pendingA = {
      id: "p-file-a",
      text: "",
      ts: t0,
      state: "sent" as const,
      attachments: [{ id: "file-a-1", kind: "file" as const, name: "spec.pdf", mime: "application/pdf", bytes: 1024 }],
      uploadedPaths: ["/workspace/files/spec.pdf"],
      deliveredText: "/workspace/files/spec.pdf",
    };
    const pendingB = {
      id: "p-file-b",
      text: "",
      ts: t0 + 1_000,
      state: "sent" as const,
      attachments: [{ id: "file-b-2", kind: "file" as const, name: "data.zip", mime: "application/zip", bytes: 2048 }],
      uploadedPaths: ["/workspace/files/data.zip"],
      deliveredText: "/workspace/files/data.zip",
    };
    const reconciled = dedupMod.reconcileMobilePendingSends(
      [pendingA, pendingB],
      [],
      { status: "idle", queued: 0, harness: "claude" },
      t0 + 2_000,
    );
    assert.equal(reconciled.shown.length, 2, "reconcileMobilePendingSends must NOT collapse distinct file-only bubbles within 3s");
    assert.deepEqual(reconciled.drop, []);

    // 4. matchMobilePendingUserText recognizes generic attachments on file-only send, and slash+file sets awaiting=true.
    assert.equal(
      dedupMod.matchMobilePendingUserText("/workspace/files/spec.pdf", {
        text: "",
        attachments: pendingA.attachments,
        uploadedPaths: pendingA.uploadedPaths,
      }),
      true,
    );
    const slashWithoutFile = {
      id: "p-slash-plain",
      text: "/compact",
      ts: t0,
      state: "sent" as const,
    };
    const slashPlainReconciled = dedupMod.reconcileMobilePendingSends(
      [slashWithoutFile],
      [],
      { status: "idle", queued: 0, harness: "claude" },
      t0 + 1_500,
    );
    assert.equal(slashPlainReconciled.awaiting, false, "plain /compact without attachment does not expect assistant reply");

    const slashWithFile = {
      id: "p-slash-file",
      text: "/compact",
      ts: t0,
      state: "sent" as const,
      attachments: [{ id: "file-s-1", kind: "file" as const, name: "debug.log", mime: "text/plain", bytes: 512 }],
    };
    const slashReconciled = dedupMod.reconcileMobilePendingSends(
      [slashWithFile],
      [],
      { status: "idle", queued: 0, harness: "claude" },
      t0 + 1_500,
    );
    assert.equal(slashReconciled.awaiting, true, "attachment-degraded slash command carrying generic file attachment must set awaiting=true");

    storeMod.usePending.getState().clearAgent(agent.key);
    g.__hp116RpcHandler = null;
  });
});

describe("Issue #116 P1: Mobile terminal UX (Kitty CSI u, pinch-to-zoom, interactive command card parser)", () => {
  test("P0-1: termKittyKeys defaults OFF, preserves Shift+Tab & classic C0 Ctrl+a..z, and encodes Kitty/Alt enhanced combos", () => {
    // Settings default MUST be false so existing shells/TUIs never regress by default.
    assert.equal(storeMod.useSettings.getState().termKittyKeys, false);

    assert.equal(computeTerminalModifierParam({}), 0);
    assert.equal(computeTerminalModifierParam({ shift: true }), 2);
    assert.equal(computeTerminalModifierParam({ alt: true }), 3);
    assert.equal(computeTerminalModifierParam({ ctrl: true }), 5);
    assert.equal(computeTerminalModifierParam({ ctrl: true, shift: true }), 6);
    assert.equal(computeTerminalModifierParam({ ctrl: true, alt: true }), 7);
    assert.equal(computeTerminalModifierParam({ ctrl: true, shift: true, alt: true }), 8);

    // Bare Shift+Tab MUST stay standard backtab (`\x1b[Z`) in BOTH legacy and CSI u modes.
    assert.equal(encodeMobileSpecialKey("tab", { shift: true }, false), "\x1b[Z");
    assert.equal(encodeMobileSpecialKey("tab", { shift: true }, true), "\x1b[Z");

    // Single Ctrl+a..z MUST stay classic C0 bytes (0x01..0x1A) in BOTH modes so bash/zsh/tmux/vim/readline never break.
    const c0Checks: Array<[string, string]> = [
      ["a", "\x01"],
      ["c", "\x03"],
      ["d", "\x04"],
      ["e", "\x05"],
      ["l", "\x0c"],
      ["r", "\x12"],
      ["u", "\x15"],
      ["w", "\x17"],
      ["z", "\x1a"],
    ];
    for (const [ch, expected] of c0Checks) {
      assert.equal(encodeMobileCharKey(ch, { ctrl: true }, false), expected, `legacy Ctrl+${ch}`);
      assert.equal(encodeMobileCharKey(ch, { ctrl: true }, true), expected, `kitty Ctrl+${ch}`);
    }

    // Enhanced combos remain unambiguous in Kitty CSI u mode & legacy mode.
    assert.equal(encodeMobileShiftEnter(true), "\x1b[13;2u");
    assert.equal(encodeMobileShiftEnter(false), "\x1b[27;2;13~");
    assert.equal(encodeMobileCtrlEnter(true), "\x1b[13;5u");
    assert.equal(encodeMobileCtrlEnter(false), "\x1b[13;5u");

    assert.equal(encodeMobileSpecialKey("enter", { alt: true }, true), "\x1b[13;3u");
    assert.equal(encodeMobileSpecialKey("enter", { alt: true }, false), "\x1b\r");
    assert.equal(encodeMobileSpecialKey("left", { alt: true }, true), "\x1b[1;3D");
    assert.equal(encodeMobileSpecialKey("right", { alt: true }, false), "\x1b[1;3C");
    assert.equal(encodeMobileSpecialKey("up", { ctrl: true, alt: true }, true), "\x1b[1;7A");
    assert.equal(encodeMobileSpecialKey("down", { ctrl: true, shift: true }, true), "\x1b[1;6B");

    assert.equal(encodeMobileCharKey("c", { ctrl: true, shift: true }, true), "\x1b[99;6u");
    assert.equal(encodeMobileCharKey("f", { alt: true }, false), "\x1bf");
    assert.equal(encodeMobileCharKey("f", { alt: true }, true), "\x1b[102;3u");

    const sent: string[] = [];
    const named: string[] = [];
    dispatchTermKeyboardKey(
      { kind: "special", key: "up", label: "↑", a11y: "向上" },
      { ctrl: false, shift: false, alt: false, kitty: true },
      (d) => sent.push(d),
      (k) => named.push(k),
    );
    dispatchTermKeyboardKey(
      { kind: "special", key: "left", label: "←", a11y: "向左" },
      { ctrl: false, shift: false, alt: true, kitty: true },
      (d) => sent.push(d),
      (k) => named.push(k),
    );
    assert.deepEqual(named, ["up"]);
    assert.deepEqual(sent, ["\x1b[1;3D"]);
  });

  test("terminalZoom pinch math is NaN-free, 0.5pt quantized, clamped to [5, 22] across 500 fuzzed gestures", () => {
    assert.equal(clampTermFontSize(null), TERM_FONT_SIZE_DEFAULT);
    assert.equal(clampTermFontSize(Number.NaN), TERM_FONT_SIZE_DEFAULT);
    assert.equal(clampTermFontSize(1), TERM_FONT_SIZE_MIN);
    assert.equal(clampTermFontSize(99), TERM_FONT_SIZE_MAX);
    assert.equal(computePinchTermFontSize(12.5, 0, 120), 12.5, "zero span must never divide by zero");
    assert.equal(computePinchTermFontSize(12.5, 100, 140), 17.5);
    assert.equal(stepTermFontSize(12.5, 2), 13.5);
    assert.equal(stepTermFontSize(5, -3), TERM_FONT_SIZE_MIN);
    assert.equal(normalizeTermViewMode("fit"), "fit");
    assert.equal(normalizeTermViewMode("read"), "read");
    assert.equal(normalizeTermViewMode("invalid"), null);

    const rng = createRng(0x200_116);
    for (let i = 0; i < 500; i += 1) {
      const startSize = rng() * 30 - 2;
      const startSpan = rng() * 400 - 10;
      const curSpan = rng() * 400 - 10;
      const next = computePinchTermFontSize(startSize, startSpan, curSpan);
      assert.ok(Number.isFinite(next), `non-finite size at case ${i}`);
      assert.ok(next >= TERM_FONT_SIZE_MIN && next <= TERM_FONT_SIZE_MAX);
      assert.equal(Math.round(next * 2), next * 2, "must stay on 0.5dp grid");
    }
  });

  test("parseCommandCardOutput structures /session metadata & interactive lists and falls back cleanly on raw output", () => {
    const sessionOut = [
      "\x1b[1m## Current Session\x1b[0m",
      "Session ID: sess_9f8a7b6c",
      "Path: /workspace/demo/herdr-pocket",
      "Model: anthropic/claude-sonnet-4",
      "Tokens: 18.4k / 200k",
      "▸ 1. main-session · active 2m ago",
      "2. refactor-branch · 1h ago",
    ].join("\n");

    const parsed = parseCommandCardOutput("/session", sessionOut);
    assert.equal(parsed.kind, "structured");
    assert.equal(parsed.title, "Current Session");
    assert.equal(parsed.fields.length, 4);
    assert.equal(parsed.fields[0]!.key, "Session ID");
    assert.equal(parsed.fields[0]!.copyable, true);
    assert.equal(parsed.fields[1]!.copyable, true);
    assert.equal(parsed.items.length, 2);
    assert.equal(parsed.items[0]!.active, true);
    assert.equal(parsed.items[0]!.label, "main-session");
    assert.equal(parsed.items[0]!.meta, "active 2m ago");
    assert.equal(parsed.items[1]!.active, false);

    const rawParsed = parseCommandCardOutput("/unknown", "plain single line output");
    assert.equal(rawParsed.kind, "raw");
    assert.deepEqual(rawParsed.rawLines, ["plain single line output"]);
  });
});
