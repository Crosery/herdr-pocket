/**
 * Permanent pure-offline regression suite for `video-gen` delivery resilience:
 * - Real decodable H.264+AAC MP4 & VP9 WebM positive controls + strict container/track validation
 * - Truncated MP4, ftyp-only MP4, audio-only M4A, audio-only WebM rejection (zero bad clips delivered)
 * - Deterministic Idempotency-Key, same-turn dedup, timeout blind-retry blocking, explicit re-gen allowance,
 *   and completed-job asset/attachment reuse
 * - AbortSignal cancellation during submit & download with zero late persistence + late jobId tracking
 * - Task-layer nested failure precedence, completed-without-artifact rejection, thumbnail-first files filtering
 * - Pre-flight keyframe image MIME/mode checks & no silent lastFrame drop on OpenAI /videos fallback
 * - Real in-memory Relay HTTP media delivery & Range 206 streaming (zero network, zero real keys, zero cost)
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { describe, test } from "node:test";
import { setImmediate as immediate } from "node:timers/promises";
import { ASSISTANT_MEDIA_ASSET_ID_RE } from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { AssistantAttachmentStore } from "../src/assistant/attachments.ts";
import { AssistantPluginRuntime, type PluginRuntimeConfigSlice } from "../src/assistant/pluginRuntime.ts";
import { isPluginToolOutputFailure } from "../src/assistant/pluginExecControl.ts";
import { DEFAULT_PLUGINS, executePluginTool } from "../src/assistant/plugins.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

// Synthetic 32x32 0.2s real decodable clips (solid color + silent audio) generated locally via ffmpeg.
const REAL_H264_AAC_MP4 = Buffer.from(
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAWObW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAA+gAAADIAAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwAAAlh0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAADIAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAACAAAAAgAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAyAAAAAAAABAAAAAAHQbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAACABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABe21pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAATtzdGJsAAAAt3N0c2QAAAAAAAAAAQAAAKdhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAACAAIABIAAAASAAAAAAAAAABFExhdmM2My4xLjEwMiBsaWJ4MjY0AAAAAAAAAAAAAAAAGP//AAAALWF2Y0MBQsAK/+EAFWdCwArZCWwEQAAAAwBAAAAFA8SJkgEABWjLg8sgAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAZ+gAAAAAAAAAGHN0dHMAAAAAAAAAAQAAAAIAAAQAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEAAAABAAAAHHN0c3oAAAAAAAAAAAAAAAIAAAKPAAAACgAAABhzdGNvAAAAAAAAAAIAAAXRAAAIaAAAAmF0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAACAAAAAAAADIAAAAAAAAAAAAAAAAEBAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAyAAAAEAAABAAAAAAHZbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAA+gAAAEIBVxAAAAAAALWhkbHIAAAAAAAAAAHNvdW4AAAAAAAAAAAAAAABTb3VuZEhhbmRsZXIAAAABhG1pbmYAAAAQc21oZAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAABSHN0YmwAAAB+c3RzZAAAAAAAAAABAAAAbm1wNGEAAAAAAAAAAQAAAAAAAAAAAAEAEAAAAAA+gAAAAAAANmVzZHMAAAAAA4CAgCUAAgAEgICAF0AVAAAAAAA+gAAABCQFgICABRQIVuUABoCAgAECAAAAFGJ0cnQAAAAAAAA+gAAABCQAAAAgc3R0cwAAAAAAAAACAAAABAAABAAAAAABAAAAgAAAAChzdHNjAAAAAAAAAAIAAAABAAAAAQAAAAEAAAACAAAAAgAAAAEAAAAoc3RzegAAAAAAAAAAAAAABQAAABMAAAAEAAAABAAAAAQAAAAEAAAAHHN0Y28AAAAAAAAAAwAABb4AAAhgAAAIcgAAABpzZ3BkAQAAAHJvbGwAAAACAAAAAf//AAAAHHNiZ3AAAAAAcm9sbAAAAAEAAAAFAAAAAQAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRvbwAAABxkYXRhAAAAAQAAAABMYXZmNjMuMS4xMDIAAAAIZnJlZQAAAsRtZGF03ABMYXZjNjMuMS4xMDIAAjBADgAAAnEGBf//bdxF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNjUgcjMyMjIgYjM1NjA1YSAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0wIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDE6MHgxMTEgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTAgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0xIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MCB3ZWlnaHRwPTAga2V5aW50PTI1MCBrZXlpbnRfbWluPTEwIHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAFmWIhA7xGKAAJL8cAAQto4AAkyyddeABGCAHARggBwAAAAZBmjgb5YABGCAHARggBw==",
  "base64",
);
const REAL_VP9_WEBM = Buffer.from(
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAIWEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEyTbuMU6uEHFO7a1OsggIA7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjMuMS4xMDJXQYxMYXZmNjMuMS4xMDJEiYhAaQAAAAAAABZUrmvXrgEAAAAAAABO14EBc8WIpaq0oOiI3m6cgQAitZyDdW5kiIEAhoVWX1ZQOYOBASPjg4QF9eEA4JCwgSC6gSCagQJVsIRVuYEBVe6BAOwBAAAAAAAAAgAAElTDZ/5zc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYzLjEuMTAyc3PZY8CLY8WIpaq0oOiI3m5nyKRFo4dFTkNPREVSRIeXTGF2YzYzLjEuMTAyIGxpYnZweC12cDlnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAwLjIwMDAwMDAwMAAfQ7Z1xueBAKOsgQAAgIJJg0IAAfAB9gA4JBwYQgAAMGAAAHD5//+v4z//1gg///7VplgwwACjk4EAZACGAECSnABJQAADIAAAQ0AcU7trkbuPs4EAt4r3gQHxggG18IED",
  "base64",
);
const REAL_AUDIO_ONLY_M4A = Buffer.from(
  "AAAAHGZ0eXBNNEEgAAACAE00QSBpc29taXNvMgAAAAhmcmVlAAAAK21kYXTcAExhdmM2My4xLjEwMgACMEAOARggBwEYIAcBGCAHARggBwAAAw5tb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAD6AAAAMgAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAACOXRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAMgAAAAAAAAAAAAAAAAQEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAADIAAAAQAAAEAAAAAAbFtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAD6AAAAQgFXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAAFcbWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAEgc3RibAAAAGpzdHNkAAAAAAAAAAEAAABabXA0YQAAAAAAAAABAAAAAAAAAAAAAQAQAAAAAD6AAAAAAAA2ZXNkcwAAAAADgICAJQABAASAgIAXQBUAAAAAAD6AAAAEJAWAgIAFFAhW5QAGgICAAQIAAAAgc3R0cwAAAAAAAAACAAAABAAABAAAAAABAAAAgAAAABxzdHNjAAAAAAAAAAEAAAABAAAABQAAAAEAAAAoc3RzegAAAAAAAAAAAAAABQAAABMAAAAEAAAABAAAAAQAAAAEAAAAFHN0Y28AAAAAAAAAAQAAACwAAAAac2dwZAEAAAByb2xsAAAAAgAAAAH//wAAABxzYmdwAAAAAHJvbGwAAAABAAAABQAAAAEAAABhdWR0YQAAAFltZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAACxpbHN0AAAAJKl0b28AAAAcZGF0YQAAAAEAAAAATGF2ZjYzLjEuMTAy",
  "base64",
);
const REAL_AUDIO_ONLY_WEBM = Buffer.from(
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQRChYECGFOAZwEAAAAAAAKSEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggFMTbuMU6uEHFO7a1OsggJ87AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjMuMS4xMDJXQYxMYXZmNjMuMS4xMDJEiYhAagAAAAAAABZUrmvxrgEAAAAAAABo14EBc8WIcVogsYdlGJicgQAitZyDdW5kiIEAhoZBX09QVVNWqoNjLqBWu4QExLQAg4ECI+ODhAExLQDhkZ+BAbWIQM9AAAAAAABiZIEQVe6BAGOik09wdXNIZWFkAQE4AYA+AAAAAAASVMNn+3Nzn2PAgGfImUWjh0VOQ09ERVJEh4xMYXZmNjMuMS4xMDJzc9ZjwItjxYhxWiCxh2UYmGfIoUWjh0VOQ09ERVJEh5RMYXZjNjMuMS4xMDIgbGlib3B1c2fIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDAuMjA4MDAwMDAwAB9DtnVAqueBAKOMgQAAgEgL5ME27MWAo42BABWASAfJcifhROpQo4yBACmASAfJecjJV8CjjIEAPYBIB8l5yMlXwKOMgQBRgEgHyXnIyVfAo4yBAGWASAfJecjJV8CjjIEAeYBIB8l5yMlXwKOMgQCNgEgHyXnIyVfAo4yBAKGASAfJecjJV8CjjIEAtYBIB8l5yMlXwKCYoYyBAMkASAfJecjJV8CbgQd1ooQAzf5gHFO7a5G7j7OBALeK94EB8YIBzPCBAw==",
  "base64",
);
const TRUNCATED_MP4 = REAL_H264_AAC_MP4.subarray(0, 48);
const FTYP_ONLY_MP4 = REAL_H264_AAC_MP4.subarray(0, 32);
const REAL_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const ORIGIN = "https://pocket.example.com";
const EMPTY_CONFIG: PluginRuntimeConfigSlice = { values: {}, secrets: {} };

function makeRuntime(
  fetchImpl: typeof fetch,
  opts: { provider?: "openai_compat" | "async_http" } = {},
): { store: Store; runtime: AssistantPluginRuntime } {
  const store = new Store(":memory:");
  const runtime = new AssistantPluginRuntime({
    store,
    dbPath: ":memory:",
    allowTestLoopbackOrigins: new Set([ORIGIN]),
    getPluginConfig: (id): PluginRuntimeConfigSlice =>
      id === "video-gen"
        ? {
            values: {
              provider: opts.provider ?? "openai_compat",
              baseUrl: opts.provider === "async_http" ? `${ORIGIN}/api` : `${ORIGIN}/v1`,
              model: "stub-video-model",
            },
            secrets: { apiKey: "synthetic-video-key-resilience" },
          }
        : EMPTY_CONFIG,
    fetchImpl,
  });
  return { store, runtime };
}

describe("T-077 video-gen delivery resilience & strict validation suite", () => {
  test("strict playable video validation accepts real H.264 MP4 & VP9 WebM and rejects truncated, ftyp-only, and audio-only containers", async () => {
    let payloadBuf: Buffer = REAL_H264_AAC_MP4;
    const { store, runtime } = makeRuntime(async () =>
      Response.json({ id: "vid_media_check", status: "completed", video_base64: payloadBuf.toString("base64") }),
    );
    try {
      const okMp4 = await runtime.executeTool(
        "video_generate",
        { prompt: "海浪拍打礁石" },
        { "video-gen": true },
        undefined,
        { turnId: "t-mp4", strictMediaDelivery: true },
      );
      assert.equal(okMp4?.media?.[0]?.mimeType, "video/mp4");
      assert.deepEqual(Buffer.from(runtime.mediaStore.readForDownload(okMp4!.media![0]!.assetId)!.bytes), REAL_H264_AAC_MP4);

      payloadBuf = REAL_VP9_WEBM;
      const okWebm = await runtime.executeTool(
        "video_generate",
        { prompt: "林间薄雾" },
        { "video-gen": true },
        undefined,
        { turnId: "t-webm", strictMediaDelivery: true },
      );
      assert.equal(okWebm?.media?.[0]?.mimeType, "video/webm");
      assert.deepEqual(Buffer.from(runtime.mediaStore.readForDownload(okWebm!.media![0]!.assetId)!.bytes), REAL_VP9_WEBM);

      const assetsBeforeBad = runtime.mediaStore.list().length;
      for (const [label, badBytes] of [
        ["truncated-mp4", TRUNCATED_MP4],
        ["ftyp-only-mp4", FTYP_ONLY_MP4],
        ["audio-only-m4a", REAL_AUDIO_ONLY_M4A],
        ["audio-only-webm", REAL_AUDIO_ONLY_WEBM],
        ["html-error", Buffer.from("<html><body>bad gateway</body></html>")],
      ] as const) {
        payloadBuf = badBytes;
        await assert.rejects(
          () =>
            runtime.executeTool(
              "video_generate",
              { prompt: `坏样本-${label}` },
              { "video-gen": true },
              undefined,
              { turnId: `t-bad-${label}`, strictMediaDelivery: true },
            ),
          /MP4|WebM|视频/,
          `expected ${label} to be rejected`,
        );
      }
      assert.equal(runtime.mediaStore.list().length, assetsBeforeBad, "rejected clips must never enter mediaStore");
    } finally {
      runtime.close();
      store.close();
    }
  });

  test("idempotency deduplicates same-turn submits, blocks blind post-timeout retry, permits new-turn/regenerate, and reuses completed job assets", async () => {
    const seen: Array<{ method: string; path: string; idempotencyKey: string | null }> = [];
    let failFirstSubmitWithTimeout = false;
    let submitSeq = 0;

    const { store, runtime } = makeRuntime(async (url, init) => {
      const u = new URL(String(url));
      const headers = new Headers(init?.headers);
      const method = init?.method ?? "GET";
      seen.push({ method, path: u.pathname, idempotencyKey: headers.get("idempotency-key") });
      if (method === "POST") {
        submitSeq += 1;
        if (failFirstSubmitWithTimeout && submitSeq === 1) {
          throw new DOMException("upstream timed out", "TimeoutError");
        }
        return Response.json({ jobId: `vid_job_${submitSeq}`, status: "queued" });
      }
      return Response.json({
        jobId: u.pathname.split("/").pop(),
        status: "completed",
        video_base64: REAL_H264_AAC_MP4.toString("base64"),
      });
    });

    try {
      // 1. Same-turn concurrent + subsequent identical calls -> single POST with Idempotency-Key
      const [r1, r2] = await Promise.all([
        runtime.executeTool("video_generate", { prompt: "白帆远去" }, { "video-gen": true }, undefined, { turnId: "turn-1", strictMediaDelivery: true }),
        runtime.executeTool("video_generate", { prompt: "白帆远去" }, { "video-gen": true }, undefined, { turnId: "turn-1", strictMediaDelivery: true }),
      ]);
      const r3 = await runtime.executeTool("video_generate", { prompt: "白帆远去" }, { "video-gen": true }, undefined, { turnId: "turn-1", strictMediaDelivery: true });
      assert.equal(seen.filter((s) => s.method === "POST").length, 1);
      assert.ok(seen[0]!.idempotencyKey?.startsWith("atmamis-vid-"));
      assert.equal(r1?.data?.jobId, "vid_job_1");
      assert.equal(r2?.data?.jobId, "vid_job_1");
      assert.equal(r3?.data?.reused, true);

      // 2. Duplicate completed polls in the same turn save only 1 asset and emit media only once; new turn still attaches reused asset
      const poll1 = await runtime.executeTool("video_job_status", { jobId: "vid_job_1" }, { "video-gen": true }, undefined, { turnId: "turn-1", strictMediaDelivery: true });
      const poll2 = await runtime.executeTool("video_job_status", { jobId: "vid_job_1" }, { "video-gen": true }, undefined, { turnId: "turn-1", strictMediaDelivery: true });
      const pollNewTurn = await runtime.executeTool("video_job_status", { jobId: "vid_job_1" }, { "video-gen": true }, undefined, { turnId: "turn-2", strictMediaDelivery: true });
      assert.equal(seen.filter((s) => s.method === "GET").length, 1, "completed job poll should not hit upstream again");
      assert.equal(runtime.mediaStore.list({ kind: "video" }).length, 1, "completed job must not duplicate stored video");
      assert.equal(poll1?.media?.length, 1);
      assert.equal(poll2?.media, undefined, "same-turn duplicate poll must not duplicate final attachment");
      assert.equal(pollNewTurn?.media?.length, 1, "new turn requesting completed job should still receive the reused attachment");
      assert.equal(pollNewTurn?.media?.[0]?.assetId, poll1?.media?.[0]?.assetId);

      // 3. New turn with same prompt OR explicit regenerate=true in same turn both create fresh submissions
      const nextTurn = await runtime.executeTool("video_generate", { prompt: "白帆远去" }, { "video-gen": true }, undefined, { turnId: "turn-2", strictMediaDelivery: true });
      const regen = await runtime.executeTool("video_generate", { prompt: "白帆远去", regenerate: true }, { "video-gen": true }, undefined, { turnId: "turn-2", strictMediaDelivery: true });
      assert.equal(nextTurn?.data?.jobId, "vid_job_2");
      assert.equal(regen?.data?.jobId, "vid_job_3");
      assert.equal(seen.filter((s) => s.method === "POST").length, 3);
      assert.notEqual(seen[0]!.idempotencyKey, seen[2]!.idempotencyKey);

      // 4. Ambiguous TimeoutError blocks blind model retry in the same turn (0 second POST)
      submitSeq = 0;
      failFirstSubmitWithTimeout = true;
      const postsBeforeTimeout = seen.filter((s) => s.method === "POST").length;
      await assert.rejects(
        () => runtime.executeTool("video_generate", { prompt: "超时防重" }, { "video-gen": true }, undefined, { turnId: "turn-timeout", strictMediaDelivery: true }),
        /超时.*Idempotency-Key/,
      );
      await assert.rejects(
        () => runtime.executeTool("video_generate", { prompt: "超时防重" }, { "video-gen": true }, undefined, { turnId: "turn-timeout", strictMediaDelivery: true }),
        /已阻止本轮重复提交/,
      );
      assert.equal(seen.filter((s) => s.method === "POST").length, postsBeforeTimeout + 1);
    } finally {
      runtime.close();
      store.close();
    }
  });

  test("AbortSignal stops in-flight submit and download without persisting late media while tracking late jobId", async () => {
    const submitHit = deferred<AbortSignal | undefined>();
    const submitRelease = deferred<void>();
    const dlHit = deferred<AbortSignal | undefined>();
    const dlRelease = deferred<void>();

    const { store, runtime } = makeRuntime(async (url, init) => {
      const u = new URL(String(url));
      if (u.pathname === "/v1/videos/generations") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
        if (body.prompt === "stop-during-submit") {
          submitHit.resolve(init?.signal ?? undefined);
          await submitRelease.promise;
          return Response.json({ jobId: "vid_late_99", status: "queued" });
        }
        return Response.json({ jobId: "vid_dl_1", status: "completed", video_url: `${ORIGIN}/cdn/slow.mp4` });
      }
      dlHit.resolve(init?.signal ?? undefined);
      await dlRelease.promise;
      return new Response(REAL_H264_AAC_MP4, { headers: { "content-type": "video/mp4" } });
    });

    try {
      // 1. Stop during submit: signal aborts, rejects cancelled, late response records jobId with 0 media saved
      const ac1 = new AbortController();
      const observedLate: string[] = [];
      runtime.observedJobs.subscribeSignal(ac1.signal, (job) => observedLate.push(job.jobId));
      const p1 = executePluginTool("video_generate", { prompt: "stop-during-submit" }, {
        plugins: { ...DEFAULT_PLUGINS, "video-gen": true },
        webhooks: [],
        pluginRuntime: runtime,
        signal: ac1.signal,
        traceId: "trace-stop-submit",
        resolveDevice: () => "",
        deviceName: () => "",
        callHost: async () => { throw new Error("unused"); },
        requireConfirm: () => null,
      });
      const sig1 = await submitHit.promise;
      assert.ok(sig1);
      ac1.abort("user_stopped");
      assert.equal(sig1.aborted, true);
      await assert.rejects(() => p1, /cancelled/);
      submitRelease.resolve();
      await immediate();
      await immediate();
      assert.equal(runtime.mediaStore.list().length, 0);
      assert.deepEqual(observedLate, ["vid_late_99"]);
      assert.match(runtime.observedJobs.formatSignalNotice(ac1.signal) ?? "", /vid_late_99/);

      // 2. Stop during download: signal aborts, rejects cancelled, late MP4 response NEVER enters mediaStore
      const ac2 = new AbortController();
      const p2 = executePluginTool("video_generate", { prompt: "stop-during-download" }, {
        plugins: { ...DEFAULT_PLUGINS, "video-gen": true },
        webhooks: [],
        pluginRuntime: runtime,
        signal: ac2.signal,
        traceId: "trace-stop-download",
        resolveDevice: () => "",
        deviceName: () => "",
        callHost: async () => { throw new Error("unused"); },
        requireConfirm: () => null,
      });
      const sig2 = await dlHit.promise;
      assert.ok(sig2);
      ac2.abort("user_stopped");
      assert.equal(sig2.aborted, true);
      await assert.rejects(() => p2, /cancelled/);
      dlRelease.resolve();
      await immediate();
      assert.equal(runtime.mediaStore.list().length, 0);
    } finally {
      runtime.close();
      store.close();
    }
  });

  test("poll handles nested task failure, completed without artifact, thumbnail-first files, keyframe guards, and OpenAI /videos two-frame refusal", async () => {
    const requestedPaths: string[] = [];
    let pollMode: "nested_fail" | "missing_artifact" | "thumb_first" = "nested_fail";

    const asyncHarness = makeRuntime(async (url) => {
      const u = new URL(String(url));
      requestedPaths.push(u.pathname);
      if (u.pathname === "/api/jobs/vid_poll_test") {
        if (pollMode === "nested_fail") {
          return Response.json({ status: "success", data: { task_status: "FAILURE", fail_reason: "render_failed" } });
        }
        if (pollMode === "missing_artifact") {
          return Response.json({ status: "completed", id: "vid_poll_test" });
        }
        return Response.json({
          id: "vid_poll_test",
          status: "success",
          files: [
            { url: `${ORIGIN}/cover.png`, mime_type: "image/png", type: "thumbnail" },
            { url: `${ORIGIN}/clip.mp4`, mime_type: "video/mp4", type: "video" },
          ],
        });
      }
      if (u.pathname === "/clip.mp4") {
        return new Response(REAL_H264_AAC_MP4, { headers: { "content-type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    }, { provider: "async_http" });

    try {
      // Nested failure overrides outer envelope "success"
      const rNested = await asyncHarness.runtime.executeTool("video_job_status", { jobId: "vid_poll_test" }, { "video-gen": true }, undefined, { strictMediaDelivery: true });
      assert.equal(rNested?.data?.status, "failed");
      assert.equal(rNested?.data?.error, "render_failed");
      assert.equal(isPluginToolOutputFailure(rNested!.out), true);

      // Completed without any artifact never claims succeeded/100%
      pollMode = "missing_artifact";
      const rMissing = await asyncHarness.runtime.executeTool("video_job_status", { jobId: "vid_poll_test" }, { "video-gen": true }, undefined, { strictMediaDelivery: true });
      assert.equal(rMissing?.data?.status, "failed");
      assert.equal(rMissing?.data?.progress, 0);
      assert.equal(isPluginToolOutputFailure(rMissing!.out), true);

      // Thumbnail-first files skips /cover.png and downloads /clip.mp4 directly
      pollMode = "thumb_first";
      requestedPaths.length = 0;
      const rThumb = await asyncHarness.runtime.executeTool("video_job_status", { jobId: "vid_poll_test" }, { "video-gen": true }, undefined, { strictMediaDelivery: true });
      assert.equal(rThumb?.data?.status, "succeeded");
      assert.equal(rThumb?.media?.[0]?.mimeType, "video/mp4");
      assert.equal(requestedPaths.includes("/cover.png"), false);
      assert.equal(requestedPaths.includes("/clip.mp4"), true);
    } finally {
      asyncHarness.runtime.close();
      asyncHarness.store.close();
    }

    // Keyframe MIME/mode guards + no silent lastFrame drop on OpenAI /videos fallback
    const oaiPaths: string[] = [];
    const oaiHarness = makeRuntime(async (url) => {
      const u = new URL(String(url));
      oaiPaths.push(u.pathname);
      return Response.json({ error: "not found" }, { status: 404 });
    }, { provider: "openai_compat" });

    try {
      const badFrame = oaiHarness.runtime.mediaStore.save({ kind: "video", mimeType: "video/mp4", bytes: REAL_H264_AAC_MP4, label: "not-an-image" }, "video-gen");
      await assert.rejects(
        () => oaiHarness.runtime.executeTool("video_generate", { prompt: "视频当首帧", firstFrameAssetId: badFrame.assetId }, { "video-gen": true }),
        /图片资产/,
      );
      await assert.rejects(
        () => oaiHarness.runtime.executeTool("video_generate", { prompt: "缺首尾帧", mode: "keyframes" }, { "video-gen": true }),
        /firstFrameAssetId/,
      );
      await assert.rejects(
        () => oaiHarness.runtime.executeTool("video_generate", { prompt: "缺首帧", mode: "image2video" }, { "video-gen": true }),
        /firstFrameAssetId/,
      );
      assert.equal(oaiPaths.length, 0, "invalid keyframe inputs must be rejected before any POST");

      const firstImg = oaiHarness.runtime.mediaStore.save({ kind: "image", mimeType: "image/png", bytes: REAL_1X1_PNG, label: "first" }, "image-gen");
      const lastImg = oaiHarness.runtime.mediaStore.save({ kind: "image", mimeType: "image/png", bytes: REAL_1X1_PNG, label: "last" }, "image-gen");
      await assert.rejects(
        () =>
          oaiHarness.runtime.executeTool(
            "video_generate",
            { prompt: "双帧回退限制", firstFrameAssetId: firstImg.assetId, lastFrameAssetId: lastImg.assetId },
            { "video-gen": true },
          ),
        /不支持尾帧/,
      );
      assert.deepEqual(oaiPaths, ["/v1/videos/generations"], "must never silently POST /v1/videos without lastFrame");
    } finally {
      oaiHarness.runtime.close();
      oaiHarness.store.close();
    }
  });

  test("real in-memory Relay HTTP chat delivers byte-exact H.264 MP4 + Range 206 and blocks truncated clip", async () => {
    let servedClip: Buffer = REAL_H264_AAC_MP4;
    const relay: Relay = new Relay({
      dbPath: ":memory:",
      log: () => {},
      adminToken: randomUUID(),
      releasePollIntervalMs: 0,
      pluginModelSyncIntervalMs: 0,
      pluginTestTransport: {
        origins: new Set([ORIGIN]),
        fetchImpl: async () =>
          Response.json({ id: "vid_http_1", status: "completed", video_base64: servedClip.toString("base64") }),
      },
      pluginModelFetchImpl: async () => { throw new Error("offline"); },
      pluginModelLookup: async () => { throw new Error("offline"); },
      llm: async (req) => {
        const lastContent = req.messages?.at(-1)?.content;
        const hasToolResult = Array.isArray(lastContent) && lastContent.some((c) => c.type === "tool_result");
        if (!hasToolResult) {
          return {
            content: [{ type: "tool_use", id: "call_vid_http", name: "video_generate", input: { prompt: "日出剪影" } }],
            stopReason: "tool_use",
            model: "stub",
          };
        }
        return { content: [{ type: "text", text: "视频已处理完成。" }], stopReason: "end_turn", model: "stub" };
      },
    });

    try {
      relay.config.savePluginConfig("video-gen", {
        values: { provider: "openai_compat", baseUrl: `${ORIGIN}/v1`, model: "stub-vid" },
        secrets: { apiKey: randomUUID() },
      }, "test");
      relay.assistant.updateSettings({ plugins: { "video-gen": true } }, "test");
      const viewer = relay.store.createDevice({ kind: "viewer", name: "测试端" });

      const send = async (path: string, opts: { method?: string; body?: unknown; range?: string; ticket?: boolean } = {}) => {
        const raw = opts.body ? Buffer.from(JSON.stringify(opts.body)) : null;
        const req = Readable.from(raw ? [raw] : []) as unknown as import("node:http").IncomingMessage;
        req.url = path;
        req.method = opts.method ?? "GET";
        req.socket = { remoteAddress: "127.0.0.1" } as import("node:net").Socket;
        req.headers = {
          host: "localhost",
          ...(opts.ticket ? {} : { authorization: `Bearer ${viewer.token}` }),
          ...(opts.range ? { range: opts.range } : {}),
          ...(raw ? { "content-type": "application/json", "content-length": String(raw.length) } : {}),
        };
        const headers: Record<string, string> = {};
        let statusCode = 0;
        let data = Buffer.alloc(0);
        const emitter = new EventEmitter();
        const res = Object.assign(emitter, {
          get statusCode() { return statusCode; },
          set statusCode(code: number) { statusCode = code; },
          setHeader(k: string, v: string | number | readonly string[]) {
            headers[k.toLowerCase()] = String(v);
            return res;
          },
          writeHead(status: number, h: Record<string, string> = {}) {
            statusCode = status;
            for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = String(v);
            return res;
          },
          end(chunk?: Uint8Array | string) {
            data = Buffer.from(chunk ?? "");
            emitter.emit("finish");
            return res;
          },
        });
        await (relay as unknown as {
          handleHttp(r: import("node:http").IncomingMessage, s: import("node:http").ServerResponse): Promise<void>;
        }).handleHttp(req, res as unknown as import("node:http").ServerResponse);
        return { status: statusCode, bytes: data, json: () => JSON.parse(data.toString("utf8")) };
      };

      // Good H.264 MP4 delivers cleanly via HTTP + ticket + Range 206
      const post1 = await send("/v1/assistant/messages", { method: "POST", body: { text: "帮我生成一段视频" } });
      assert.equal(post1.status, 200);
      await (relay.assistant as unknown as { chain: Promise<unknown> }).chain;
      await immediate();
      const state1 = (await send("/v1/assistant")).json() as { items: Array<{ role: string; streaming?: boolean; attachments?: Array<{ id: string; kind: string; mime: string; url: string }> }> };
      const att1 = state1.items.findLast((it) => it.role === "assistant" && !it.streaming)?.attachments?.[0];
      assert.ok(att1);
      assert.match(att1.id, ASSISTANT_MEDIA_ASSET_ID_RE);
      assert.equal(att1.kind, "video");
      assert.equal(att1.mime, "video/mp4");
      const dl = await send(att1.url);
      assert.equal(dl.status, 200);
      assert.deepEqual(dl.bytes, REAL_H264_AAC_MP4);
      const ticket = await send(`${att1.url}/ticket`, { method: "POST", body: {} });
      assert.equal(ticket.status, 200);
      const range = await send(ticket.json().url, { ticket: true, range: "bytes=0-31" });
      assert.equal(range.status, 206);
      assert.deepEqual(range.bytes, REAL_H264_AAC_MP4.subarray(0, 32));

      // Truncated MP4 produces 0 attachments
      servedClip = TRUNCATED_MP4;
      const post2 = await send("/v1/assistant/messages", { method: "POST", body: { text: "再生成一段视频" } });
      assert.equal(post2.status, 200);
      await (relay.assistant as unknown as { chain: Promise<unknown> }).chain;
      await immediate();
      const state2 = (await send("/v1/assistant")).json() as { items: Array<{ role: string; streaming?: boolean; attachments?: unknown[] }> };
      const last2 = state2.items.findLast((it) => it.role === "assistant" && !it.streaming);
      assert.equal(last2?.attachments?.length ?? 0, 0, "truncated clip must never attach to assistant reply");
    } finally {
      await relay.close();
    }
  });

  test("user-uploaded att_* image works as video firstFrame/lastFrame end-to-end via HTTP while rejecting non-image att_* and traversal IDs", async () => {
    const wireBodies: Array<{ path: string; firstFrame?: string; lastFrame?: string; mode?: string }> = [];
    const store = new Store(":memory:");
    const attachments = new AssistantAttachmentStore({ store, dbPath: ":memory:" });
    let readerCalls = 0;

    const runtime = new AssistantPluginRuntime({
      store,
      dbPath: ":memory:",
      allowTestLoopbackOrigins: new Set([ORIGIN]),
      readUploadedAttachment: (id) => {
        readerCalls += 1;
        return attachments.readForDownload(id);
      },
      getPluginConfig: (id): PluginRuntimeConfigSlice =>
        id === "video-gen"
          ? {
              values: { provider: "openai_compat", baseUrl: `${ORIGIN}/v1`, model: "stub-vid" },
              secrets: { apiKey: "synthetic-video-key-att" },
            }
          : EMPTY_CONFIG,
      fetchImpl: async (url, init) => {
        const u = new URL(String(url));
        const body = JSON.parse(String(init?.body ?? "{}")) as { first_frame?: string; last_frame?: string; mode?: string };
        wireBodies.push({ path: u.pathname, firstFrame: body.first_frame, lastFrame: body.last_frame, mode: body.mode });
        return Response.json({ id: "vid_from_att", status: "completed", video_base64: REAL_H264_AAC_MP4.toString("base64") });
      },
    });

    try {
      // 1. Real AssistantAttachmentStore upload -> att_<32hex> -> video_generate firstFrame & lastFrame
      const [attFirst, attLast] = attachments.saveImageBatch([
        { name: "first.png", mime: "image/png", data: REAL_1X1_PNG.toString("base64") },
        { name: "last.png", mime: "image/png", data: REAL_1X1_PNG.toString("base64") },
      ]);
      assert.ok(attFirst);
      assert.ok(attLast);
      assert.ok(attFirst.id.startsWith("att_") && attLast.id.startsWith("att_"));

      const res = await runtime.executeTool(
        "video_generate",
        { prompt: "从首帧平滑过渡到尾帧", firstFrameAssetId: attFirst.id, lastFrameAssetId: attLast.id },
        { "video-gen": true },
        undefined,
        { turnId: "turn-att-kf", strictMediaDelivery: true },
      );
      assert.equal(res?.data?.mode, "keyframes");
      assert.equal(res?.media?.[0]?.mimeType, "video/mp4");
      assert.equal(wireBodies.length, 1);
      assert.ok(wireBodies[0]!.firstFrame?.startsWith("data:image/png;base64,"));
      assert.ok(wireBodies[0]!.lastFrame?.startsWith("data:image/png;base64,"));

      // 2. Traversal / malformed att_* ID never touches attachment reader or network (0 POST)
      const callsBeforeBad = readerCalls;
      const postsBeforeBad = wireBodies.length;
      await assert.rejects(
        () => runtime.executeTool("video_generate", { prompt: "路径穿越", firstFrameAssetId: "att_../../etc/passwd" }, { "video-gen": true }),
        /未找到首帧图片资产/,
      );
      assert.equal(readerCalls, callsBeforeBad, "malformed att_ ID must fail regex before calling attachment reader");
      assert.equal(wireBodies.length, postsBeforeBad);

      // 3. Non-image att_* (e.g. PDF / video) returned via execOpts.readUploadedAttachment is rejected with 0 POST
      const fakePdfId = "att_0123456789abcdef0123456789abcdef";
      const fakeMp4Id = "att_fedcba9876543210fedcba9876543210";
      for (const [id, kind, mime, bytes] of [
        [fakePdfId, "file", "application/pdf", Buffer.from("%PDF-1.7\nfake")],
        [fakeMp4Id, "video", "video/mp4", REAL_H264_AAC_MP4],
      ] as const) {
        await assert.rejects(
          () =>
            executePluginTool(
              "video_generate",
              { prompt: "非图片附件", firstFrameAssetId: id },
              {
                plugins: { ...DEFAULT_PLUGINS, "video-gen": true },
                webhooks: [],
                pluginRuntime: runtime,
                readUploadedAttachment: (attId) =>
                  attId === id ? { record: { id, kind, name: "doc", mime, size: bytes.length, createdAt: Date.now() }, bytes } : null,
                resolveDevice: () => "",
                deviceName: () => "",
                callHost: async () => { throw new Error("unused"); },
                requireConfirm: () => null,
              },
            ),
          /图片资产/,
        );
      }
      assert.equal(wireBodies.length, postsBeforeBad, "non-image att_* must be rejected before any POST");
    } finally {
      runtime.close();
      attachments.close();
      store.close();
    }

    // 4. End-to-end HTTP upload (POST /v1/assistant/messages with images) -> video_generate(att_*) -> HTTP 200 & Range 206
    const httpWire: string[] = [];
    const relay: Relay = new Relay({
      dbPath: ":memory:",
      log: () => {},
      adminToken: randomUUID(),
      releasePollIntervalMs: 0,
      pluginModelSyncIntervalMs: 0,
      pluginTestTransport: {
        origins: new Set([ORIGIN]),
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as { first_frame?: string };
          httpWire.push(body.first_frame?.split(";")[0] ?? "-");
          return Response.json({ id: "vid_http_att", status: "completed", video_base64: REAL_H264_AAC_MP4.toString("base64") });
        },
      },
      pluginModelFetchImpl: async () => { throw new Error("offline"); },
      pluginModelLookup: async () => { throw new Error("offline"); },
      llm: async (req) => {
        const lastContent = req.messages?.at(-1)?.content;
        const hasToolResult = Array.isArray(lastContent) && lastContent.some((c) => c.type === "tool_result");
        if (!hasToolResult) {
          const userAtts = relay.assistant.state().items.findLast((i) => i.role === "user")?.attachments ?? [];
          return {
            content: [{ type: "tool_use", id: "call_att_vid", name: "video_generate", input: { prompt: "让上传的图动起来", firstFrameAssetId: userAtts[0]?.id } }],
            stopReason: "tool_use",
            model: "stub",
          };
        }
        return { content: [{ type: "text", text: "已按上传首帧生成视频。" }], stopReason: "end_turn", model: "stub" };
      },
    });
    // Simulate the 1-line server.ts seam wiring `readUploadedAttachment` onto Relay's pluginRuntime.
    (relay.assistantPluginRuntime as unknown as { readUploadedAttachment?: (id: string) => unknown }).readUploadedAttachment =
      (id: string) => relay.assistantAttachments.readForDownload(id);

    try {
      relay.config.savePluginConfig("video-gen", {
        values: { provider: "openai_compat", baseUrl: `${ORIGIN}/v1`, model: "stub-vid" },
        secrets: { apiKey: randomUUID() },
      }, "test");
      relay.assistant.updateSettings({ plugins: { "video-gen": true } }, "test");
      const viewer = relay.store.createDevice({ kind: "viewer", name: "测试端" });
      const send = async (path: string, opts: { method?: string; body?: unknown; range?: string; ticket?: boolean } = {}) => {
        const raw = opts.body ? Buffer.from(JSON.stringify(opts.body)) : null;
        const req = Readable.from(raw ? [raw] : []) as unknown as import("node:http").IncomingMessage;
        req.url = path;
        req.method = opts.method ?? "GET";
        req.socket = { remoteAddress: "127.0.0.1" } as import("node:net").Socket;
        req.headers = {
          host: "localhost",
          ...(opts.ticket ? {} : { authorization: `Bearer ${viewer.token}` }),
          ...(opts.range ? { range: opts.range } : {}),
          ...(raw ? { "content-type": "application/json", "content-length": String(raw.length) } : {}),
        };
        const headers: Record<string, string> = {};
        let statusCode = 0;
        let data = Buffer.alloc(0);
        const emitter = new EventEmitter();
        const res = Object.assign(emitter, {
          get statusCode() { return statusCode; },
          set statusCode(code: number) { statusCode = code; },
          setHeader(k: string, v: string | number | readonly string[]) { headers[k.toLowerCase()] = String(v); return res; },
          writeHead(status: number, h: Record<string, string> = {}) { statusCode = status; for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = String(v); return res; },
          end(chunk?: Uint8Array | string) { data = Buffer.from(chunk ?? ""); emitter.emit("finish"); return res; },
        });
        await (relay as unknown as {
          handleHttp(r: import("node:http").IncomingMessage, s: import("node:http").ServerResponse): Promise<void>;
        }).handleHttp(req, res as unknown as import("node:http").ServerResponse);
        return { status: statusCode, bytes: data, json: () => JSON.parse(data.toString("utf8")) };
      };

      const post = await send("/v1/assistant/messages", {
        method: "POST",
        body: { text: "用这张图当首帧生成视频", images: [{ name: "first.png", mime: "image/png", data: REAL_1X1_PNG.toString("base64") }] },
      });
      assert.equal(post.status, 200);
      await (relay.assistant as unknown as { chain: Promise<unknown> }).chain;
      await immediate();
      const state = (await send("/v1/assistant")).json() as {
        items: Array<{ role: string; streaming?: boolean; attachments?: Array<{ id: string; kind: string; mime: string; url: string }> }>;
      };
      const att = state.items.findLast((i) => i.role === "assistant" && !i.streaming)?.attachments?.[0];
      assert.ok(att);
      assert.equal(att.kind, "video");
      assert.equal(att.mime, "video/mp4");
      assert.deepEqual(httpWire, ["data:image/png"]);
      const dl = await send(att.url);
      assert.equal(dl.status, 200);
      assert.deepEqual(dl.bytes, REAL_H264_AAC_MP4);
      const ticket = await send(`${att.url}/ticket`, { method: "POST", body: {} });
      assert.equal(ticket.status, 200);
      const range = await send(ticket.json().url, { ticket: true, range: "bytes=0-31" });
      assert.equal(range.status, 206);
      assert.deepEqual(range.bytes, REAL_H264_AAC_MP4.subarray(0, 32));
    } finally {
      await relay.close();
    }
  });

  test("Assistant chat turn cleanly reports OpenAI /videos two-frame refusal without crashing or silently dropping lastFrame", async () => {
    const seenPaths: string[] = [];
    const toolErrors: Array<{ isError: boolean; text: string }> = [];
    const store = new Store(":memory:");
    const attachments = new AssistantAttachmentStore({ store, dbPath: ":memory:" });
    const [att1, att2] = attachments.saveImageBatch([
      { name: "f1.png", mime: "image/png", data: REAL_1X1_PNG.toString("base64") },
      { name: "f2.png", mime: "image/png", data: REAL_1X1_PNG.toString("base64") },
    ]);
    const runtime = new AssistantPluginRuntime({
      store,
      dbPath: ":memory:",
      allowTestLoopbackOrigins: new Set([ORIGIN]),
      readUploadedAttachment: (id) => attachments.readForDownload(id),
      getPluginConfig: (id): PluginRuntimeConfigSlice =>
        id === "video-gen"
          ? { values: { provider: "openai_compat", baseUrl: `${ORIGIN}/v1`, model: "stub-vid" }, secrets: { apiKey: "synthetic-key-chat" } }
          : EMPTY_CONFIG,
      fetchImpl: async (url) => {
        seenPaths.push(new URL(String(url)).pathname);
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
    const assistant = new Assistant({
      store,
      promptEpoch: 0,
      attachments,
      pluginRuntime: runtime,
      host: { devices: () => [], agents: () => [], call: async () => { throw new Error("offline"); }, toViewers: () => {}, log: () => {} },
      llm: async (req) => {
        const latest = req.messages?.at(-1)?.content;
        if (Array.isArray(latest)) {
          for (const block of latest) {
            if (block.type === "tool_result") toolErrors.push({ isError: Boolean(block.is_error), text: String(block.content) });
          }
        }
        if (toolErrors.length === 0) {
          return {
            content: [{ type: "tool_use", id: "call_kf_404", name: "video_generate", input: { prompt: "首尾帧转场", firstFrameAssetId: att1!.id, lastFrameAssetId: att2!.id } }],
            stopReason: "tool_use",
            model: "stub",
          };
        }
        return { content: [{ type: "text", text: "当前接口不支持尾帧，未静默降级提交。" }], stopReason: "end_turn", model: "stub" };
      },
    });
    try {
      assistant.updateSettings({ plugins: { "video-gen": true } }, "test");
      assistant.say("请用这两张图做首尾帧视频");
      await (assistant as unknown as { chain: Promise<unknown> }).chain;
      await immediate();
      assert.deepEqual(seenPaths, ["/v1/videos/generations"], "must not fall back to /v1/videos when lastFrame is present");
      assert.equal(toolErrors.length, 1);
      assert.equal(toolErrors[0]!.isError, true);
      assert.match(toolErrors[0]!.text, /不支持尾帧/);
      const reply = assistant.state().items.findLast((i) => i.role === "assistant" && !i.streaming);
      assert.equal(reply?.attachments?.length ?? 0, 0);
    } finally {
      assistant.close();
      runtime.close();
      attachments.close();
      store.close();
    }
  });

  test("follow-up guards: 405 status attribution, same-turn tail-frame downgrade lock, auto-enabled policy message, photo-prompt-only binding, and reply notices without internal tool names", async () => {
    const store = new Store(":memory:");
    const attachments = new AssistantAttachmentStore({ store, dbPath: ":memory:" });
    const [attPhoto] = attachments.saveImageBatch([
      { name: "photo.png", mime: "image/png", data: REAL_1X1_PNG.toString("base64") },
    ]);
    assert.ok(attPhoto);

    const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
    let primaryStatus = 405;
    let imageConfigured = true;
    const runtime = new AssistantPluginRuntime({
      store,
      dbPath: ":memory:",
      allowTestLoopbackOrigins: new Set([ORIGIN]),
      readUploadedAttachment: (id) => attachments.readForDownload(id),
      getPluginConfig: (id): PluginRuntimeConfigSlice =>
        id === "video-gen"
          ? { values: { provider: "openai_compat", baseUrl: `${ORIGIN}/v1`, model: "stub-vid" }, secrets: { apiKey: "synthetic-vid-follow" } }
          : id === "image-gen" && imageConfigured
            ? { values: { provider: "openai_compat", baseUrl: `${ORIGIN}/v1`, model: "stub-img" }, secrets: { apiKey: "synthetic-img-follow" } }
            : EMPTY_CONFIG,
      fetchImpl: async (url, init) => {
        const u = new URL(String(url));
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if ((init?.method ?? "GET") === "POST") posts.push({ path: u.pathname, body });
        if (u.pathname === "/v1/videos/generations" && primaryStatus !== 200) {
          return Response.json({ error: "unsupported" }, { status: primaryStatus });
        }
        return Response.json({ id: "vid_follow_queued", status: "queued" });
      },
    });

    try {
      const f1 = runtime.mediaStore.save({ kind: "image", mimeType: "image/png", bytes: REAL_1X1_PNG, label: "f1" }, "image-gen");
      const f2 = runtime.mediaStore.save({ kind: "image", mimeType: "image/png", bytes: REAL_1X1_PNG, label: "f2" }, "image-gen");

      // 1. HTTP 405 attribution (never falsely says HTTP 404) + reply notice surfaces refusal cleanly
      const sig405 = new AbortController().signal;
      await assert.rejects(
        () =>
          runtime.executeTool(
            "video_generate",
            { prompt: "必须保留尾帧", firstFrameAssetId: f1.assetId, lastFrameAssetId: f2.assetId },
            { "video-gen": true },
            undefined,
            { turnId: "turn-405", signal: sig405, strictMediaDelivery: true },
          ),
        /HTTP 405.*不支持尾帧/,
      );
      const surfaced = runtime.appendTurnReplyNotices("我已收到。", sig405);
      assert.match(surfaced, /不支持尾帧.*停止提交/);
      assert.equal(runtime.appendTurnReplyNotices("当前服务不支持尾帧，已停止提交。", sig405), "当前服务不支持尾帧，已停止提交。");

      // 2. Same-turn tail-frame downgrade lock: dropping lastFrame in same turnId is blocked with 0 extra POSTs
      primaryStatus = 404;
      const postsBeforeLock = posts.length;
      await assert.rejects(
        () =>
          runtime.executeTool(
            "video_generate",
            { prompt: "同轮双帧拒发", firstFrameAssetId: f1.assetId, lastFrameAssetId: f2.assetId },
            { "video-gen": true },
            undefined,
            { turnId: "turn-lock", strictMediaDelivery: true },
          ),
        /HTTP 404.*不支持尾帧/,
      );
      await assert.rejects(
        () =>
          runtime.executeTool(
            "video_generate",
            { prompt: "同轮双帧拒发", firstFrameAssetId: f1.assetId },
            { "video-gen": true },
            undefined,
            { turnId: "turn-lock", strictMediaDelivery: true },
          ),
        /禁止同轮私自去掉尾帧/,
      );
      assert.equal(posts.length, postsBeforeLock + 1, "downgraded same-turn retry must send 0 extra POSTs");

      // 3. auto-enabled vs auto-disabled attribution
      await assert.rejects(
        () =>
          runtime.executeTool(
            "video_generate",
            { prompt: "自动首帧", autoGenerateFirstFrame: true },
            { "video-gen": true, "image-gen": false },
            undefined,
            { turnId: "turn-auto-on", strictMediaDelivery: true },
          ),
        (err: Error) => /单独让用户确认生成首帧/.test(err.message) && !/NEEDS_CONFIG|启用并配置/.test(err.message),
      );
      imageConfigured = false;
      await assert.rejects(
        () =>
          runtime.executeTool(
            "video_generate",
            { prompt: "自动首帧", autoGenerateFirstFrame: true },
            { "video-gen": true, "image-gen": false },
            undefined,
            { turnId: "turn-auto-off", strictMediaDelivery: true },
          ),
        /NEEDS_CONFIG.*启用并配置/,
      );

      // 4. photo-prompt-only binds current-turn single att_* when explicit photo intent is present,
      // while preserving explicit-mode rejection and no-upload text2video control
      primaryStatus = 200;
      const sigPhoto = new AbortController().signal;
      const photoRes = await runtime.executeTool(
        "video_generate",
        { prompt: "湖面微风" },
        { "video-gen": true },
        undefined,
        {
          turnId: "turn-photo-prompt",
          signal: sigPhoto,
          strictMediaDelivery: true,
          userQuery: "我拍了一张图片，按这幅图去做视频，第一帧就是我的原图。",
          currentTurnImageAttachmentIds: [attPhoto.id],
        },
      );
      assert.equal(photoRes?.data?.mode, "image2video");
      assert.ok(String(posts.at(-1)?.body.first_frame ?? "").startsWith("data:image/png;base64,"));

      // Queued turn notice includes jobId WITHOUT developer tool name `video_job_status`
      const queuedText = runtime.appendTurnReplyNotices("视频任务已提交，正在排队。", sigPhoto);
      assert.ok(queuedText.includes("vid_follow_queued"));
      assert.equal(queuedText.includes("video_job_status"), false);
      const stopNotice = runtime.observedJobs.formatSignalNotice(sigPhoto) ?? "";
      assert.ok(stopNotice.includes("vid_follow_queued"));
      assert.equal(stopNotice.includes("video_job_status"), false);
    } finally {
      runtime.close();
      attachments.close();
      store.close();
    }
  });
});
