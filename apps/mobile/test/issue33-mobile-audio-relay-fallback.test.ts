import assert from "node:assert/strict";
import test from "node:test";
import {
  MOBILE_AUDIO_EXT_RE,
  MOBILE_RELAY_MEDIA_AUTO_LOAD_MAX_BYTES,
  MOBILE_RELAY_MEDIA_MAX_BYTES,
  buildMobileMediaCacheKey,
  classifyMobileAttachmentLines,
  collectMobileDirectCandidateAddrs,
  extractMobileAudioAttachment,
  fetchMobileMediaViaRelayChunks,
  inferMobileMediaMime,
  isMobileAudioPath,
  isMobileStreamableMediaPath,
  resolveMobileDirectMediaStreamUrl,
  shouldAutoLoadMobileMediaViaRelay,
} from "../src/lib/videoAttachments.ts";

async function readText(relFromTestDir: string): Promise<string> {
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const fs = (await import(fsSpec)) as { readFileSync: (p: string, enc: string) => string };
  const url = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  return fs.readFileSync(url.fileURLToPath(new URL(relFromTestDir, import.meta.url)), "utf8");
}

test("Issue #33: MOBILE_AUDIO_EXT_RE, isMobileAudioPath, and isMobileStreamableMediaPath recognize all supported audio & video formats", () => {
  const audioExts = ["mp3", "wav", "m4a", "aac", "flac", "ogg", "oga", "opus", "wma"];
  for (const ext of audioExts) {
    assert.equal(MOBILE_AUDIO_EXT_RE.test(`track.${ext}`), true, `expected .${ext} to match`);
    assert.equal(MOBILE_AUDIO_EXT_RE.test(`TRACK.${ext.toUpperCase()}`), true, `expected .${ext.toUpperCase()} to match`);
    assert.equal(isMobileAudioPath(`/tmp/audio/sample.${ext}`), true);
    assert.equal(isMobileStreamableMediaPath(`/tmp/audio/sample.${ext}`), true);
  }

  assert.equal(isMobileAudioPath('"[音频 #1] /Users/demo/Voice Memo.M4A"'), true);
  assert.equal(isMobileAudioPath("file:///tmp/mix%20down.flac?download=1"), true);
  assert.equal(isMobileAudioPath("/tmp/recording.mp4"), false);
  assert.equal(isMobileAudioPath("/tmp/photo.png"), false);
  assert.equal(isMobileAudioPath("/tmp/*.mp3"), false);

  assert.equal(isMobileStreamableMediaPath("/tmp/recording.mp4"), true);
  assert.equal(isMobileStreamableMediaPath("/tmp/notes.md"), false);

  assert.deepEqual(extractMobileAudioAttachment("[Audio #2] /tmp/podcast/ep01.opus"), {
    raw: "[Audio #2] /tmp/podcast/ep01.opus",
    path: "/tmp/podcast/ep01.opus",
    name: "ep01.opus",
    ext: "OPUS",
  });
});

test("Issue #33: classifyMobileAttachmentLines classifies audio paths as playable media rather than others and deduplicates placeholders", () => {
  const res = classifyMobileAttachmentLines([
    "[音频 #1]",
    "[视频 #1]",
    "/tmp/voice.mp3",
    "/tmp/voice.mp3",
    "/tmp/lossless.flac",
    "/tmp/clip.mp4",
    "/tmp/shot.png",
    "/tmp/notes.md",
  ]);

  assert.equal(res.audios.length, 2);
  assert.deepEqual(
    res.audios.map((a) => ({ path: a.path, ext: a.ext })),
    [
      { path: "/tmp/voice.mp3", ext: "MP3" },
      { path: "/tmp/lossless.flac", ext: "FLAC" },
    ],
  );
  assert.equal(res.videos.length, 1);
  assert.equal(res.videos[0]!.path, "/tmp/clip.mp4");
  assert.deepEqual(res.images, ["/tmp/shot.png"]);
  assert.deepEqual(res.others, ["/tmp/notes.md"]);
});

test("Issue #33: concurrent ticket.addrs probe recovers instant streamUrl when getDirectEndpoint is null and invokes ensureDirectLinkNow", async () => {
  let triggeredReconnect = 0;
  const seenUrls: string[] = [];
  const seenMethods: string[] = [];
  const abortedSignals: string[] = [];

  const streamUrl = await resolveMobileDirectMediaStreamUrl({
    endpoint: null,
    ticket: {
      token: "tok_lan",
      entryPath: "audio/demo track.mp3",
      port: 51234,
      addrs: ["fe80::1", "webrtc:peer", "100.64.0.9", "192.168.1.42"],
      isDir: false,
    },
    timeoutMs: 800,
    onMissingEndpoint: () => {
      triggeredReconnect += 1;
    },
    fetchFn: ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seenUrls.push(url);
      seenMethods.push(init?.method ?? "GET");
      if (url.includes("192.168.1.42")) {
        // First LAN IP unreachable -> fail fast
        return Promise.reject(new Error("EHOSTUNREACH"));
      }
      if (url.includes("100.64.0.9")) {
        // Second candidate (Tailscale) responds 200 OK
        return Promise.resolve({ ok: true, status: 200 } as Response);
      }
      // Slower link-local probe should be aborted once 100.64.0.9 succeeds
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          abortedSignals.push(url);
          reject(new Error("Aborted"));
        });
      });
    }) as typeof fetch,
  });

  assert.equal(triggeredReconnect, 1);
  assert.equal(streamUrl, "http://100.64.0.9:51234/v1/portal-fs/tok_lan/audio/demo%20track.mp3");
  assert.ok(seenMethods.every((m) => m === "HEAD"));
  assert.equal(seenUrls.some((u) => u.includes("webrtc:")), false);
  assert.equal(abortedSignals.length, 1);
  assert.ok(abortedSignals[0]!.includes("[fe80::1]"));
});

test("Issue #33: resolveMobileDirectMediaStreamUrl prioritizes LAN over Tailscale/fe80 and returns null cleanly on non-LAN timeout", async () => {
  const ordered = collectMobileDirectCandidateAddrs(null, {
    port: 51234,
    addrs: ["fe80::1", "100.64.0.5", "192.168.1.8", "127.0.0.1"],
  });
  assert.deepEqual(
    ordered.map((c) => c.addr),
    ["192.168.1.8", "100.64.0.5", "127.0.0.1", "fe80::1"],
  );

  // Stale endpoint on cellular/5G (hanging blackhole): timeout returns null cleanly -> triggers Relay fallback
  const timedOut = await resolveMobileDirectMediaStreamUrl({
    endpoint: { addr: "192.168.1.8", port: 51234 },
    ticket: {
      token: "tok_5g",
      entryPath: "clip.mp4",
      port: 51234,
      addrs: ["192.168.1.8"],
      isDir: false,
    },
    timeoutMs: 30,
    fetchFn: ((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("Aborted")));
      })) as typeof fetch,
  });
  assert.equal(timedOut, null);
});

test("Issue #33: shouldAutoLoadMobileMediaViaRelay, inferMobileMediaMime, and buildMobileMediaCacheKey enforce thresholds & cache invariants", () => {
  assert.equal(
    shouldAutoLoadMobileMediaViaRelay({
      streamUrl: "http://192.168.1.8:51234/v1/portal-fs/t/a.mp3",
      isAudio: true,
      isVideo: false,
      size: 1024,
      hasNativeCache: true,
    }),
    false,
  );
  assert.equal(
    shouldAutoLoadMobileMediaViaRelay({
      streamUrl: null,
      isAudio: true,
      isVideo: false,
      size: 4 * 1024 * 1024,
      hasNativeCache: true,
    }),
    true,
  );
  assert.equal(
    shouldAutoLoadMobileMediaViaRelay({
      streamUrl: null,
      isAudio: false,
      isVideo: true,
      size: MOBILE_RELAY_MEDIA_AUTO_LOAD_MAX_BYTES,
      hasNativeCache: true,
    }),
    true,
  );
  assert.equal(
    shouldAutoLoadMobileMediaViaRelay({
      streamUrl: null,
      isAudio: false,
      isVideo: true,
      size: MOBILE_RELAY_MEDIA_AUTO_LOAD_MAX_BYTES + 1,
      hasNativeCache: true,
    }),
    false,
  );
  assert.equal(
    shouldAutoLoadMobileMediaViaRelay({
      streamUrl: null,
      isAudio: true,
      isVideo: false,
      size: 1024,
      hasNativeCache: false,
    }),
    false,
  );

  assert.equal(inferMobileMediaMime("/tmp/song.mp3", "application/octet-stream"), "audio/mpeg");
  assert.equal(inferMobileMediaMime("/tmp/voice.flac", null), "audio/flac");
  assert.equal(inferMobileMediaMime("/tmp/clip.mp4", "video/mp4; codecs=avc1"), "video/mp4");
  assert.equal(buildMobileMediaCacheKey("dev-1", "/tmp/a.mp3", 1234.9), "dev-1\u0000/tmp/a.mp3\u00001234");
});

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

async function assertRejectsWith(fn: () => Promise<unknown>, check: RegExp | ((err: Error) => boolean)): Promise<void> {
  let caught: unknown = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error, "expected promise to reject with an Error");
  if (check instanceof RegExp) {
    assert.ok(check.test(caught.message), `expected "${caught.message}" to match ${check}`);
  } else {
    assert.ok(check(caught), `rejection check failed for ${caught.name}: ${caught.message}`);
  }
}

test("Issue #33: fetchMobileMediaViaRelayChunks streams multi-chunk base64 into cache atomically with progress and aborts/bounds safely", async () => {
  const payload = new TextEncoder().encode("ID3-MOCK-AUDIO-PAYLOAD-0123456789ABCDEF-END");
  const chunkSize = 15;
  const writtenChunks: { offset: number; data: Uint8Array; truncate: boolean }[] = [];
  const progressEvents: { loadedBytes: number; totalBytes: number; chunksLoaded: number }[] = [];
  let committedSize: number | null = null;

  const res = await fetchMobileMediaViaRelayChunks({
    expectedSize: payload.length,
    chunkBytes: 64 * 1024,
    readChunk: async ({ offset }) => {
      const slice = payload.subarray(offset, Math.min(payload.length, offset + chunkSize));
      const nextOffset = offset + slice.length;
      return {
        path: "audio/song.mp3",
        size: payload.length,
        mtime: 1700000000000,
        offset,
        bytes: slice.length,
        eof: nextOffset >= payload.length,
        mime: "audio/mpeg",
        base64: bytesToBase64(slice),
      };
    },
    writeChunk: async (offset, base64, truncate) => {
      writtenChunks.push({ offset, data: base64ToBytes(base64), truncate });
    },
    commitFile: async (expectedSize) => {
      committedSize = expectedSize;
      return "abc123_song.mp3";
    },
    onProgress: (p) => progressEvents.push(p),
  });

  assert.equal(res.cachedName, "abc123_song.mp3");
  assert.equal(res.size, payload.length);
  assert.equal(res.mime, "audio/mpeg");
  assert.equal(committedSize, payload.length);
  assert.equal(writtenChunks.length, 3);
  assert.deepEqual(
    writtenChunks.map((c) => c.truncate),
    [true, false, false],
  );
  const merged = new Uint8Array(writtenChunks.reduce((acc, c) => acc + c.data.length, 0));
  let pos = 0;
  for (const ch of writtenChunks) {
    merged.set(ch.data, pos);
    pos += ch.data.length;
  }
  assert.deepEqual(Array.from(merged), Array.from(payload));
  assert.deepEqual(progressEvents, [
    { loadedBytes: 15, totalBytes: payload.length, chunksLoaded: 1 },
    { loadedBytes: 30, totalBytes: payload.length, chunksLoaded: 2 },
    { loadedBytes: payload.length, totalBytes: payload.length, chunksLoaded: 3 },
  ]);

  // Rejects files exceeding maxBytes ceiling before committing
  await assertRejectsWith(
    () =>
      fetchMobileMediaViaRelayChunks({
        expectedSize: MOBILE_RELAY_MEDIA_MAX_BYTES + 1,
        readChunk: async () => {
          throw new Error("should not be called");
        },
        writeChunk: async () => {},
        commitFile: async () => {
          throw new Error("should not commit");
        },
      }),
    /中继缓存上限/,
  );

  // Aborts cleanly mid-flight without committing
  const ctrl = new AbortController();
  let committedOnAbort = false;
  await assertRejectsWith(
    () =>
      fetchMobileMediaViaRelayChunks({
        expectedSize: 100,
        signal: ctrl.signal,
        readChunk: async ({ offset }) => {
          if (offset > 0) ctrl.abort();
          return {
            path: "a.mp3",
            size: 100,
            mtime: 1,
            offset,
            bytes: 10,
            eof: false,
            mime: "audio/mpeg",
            base64: bytesToBase64(new Uint8Array(10).fill(65)),
          };
        },
        writeChunk: async () => {},
        commitFile: async () => {
          committedOnAbort = true;
          return "bad";
        },
      }),
    (err: Error) => err.name === "AbortError",
  );
  assert.equal(committedOnAbort, false);
});

test("Issue #33: MobileFileViewer, chat.tsx, and PocketNative enforce audio UI, FileProvider content:// URI, and zero raw file:// on Android", async () => {
  const viewerSrc = await readText("../src/components/MobileFileViewer.tsx");
  const chatSrc = await readText("../src/components/chat.tsx");
  const mediaCacheKt = await readText("../modules/pocket-native/android/src/main/java/dev/crosery/pocket/MediaCache.kt");
  const updatePathsXml = await readText("../modules/pocket-native/android/src/main/res/xml/pocket_update_paths.xml");
  const mediaCacheSwift = await readText("../modules/pocket-native/ios/MediaCache.swift");
  const podspecSrc = await readText("../modules/pocket-native/ios/PocketNative.podspec");

  assert.ok(/isMobileStreamableMediaPath/.test(viewerSrc));
  assert.ok(/isMobileAudioPath/.test(viewerSrc));
  assert.ok(/resolveMobileDirectMediaStreamUrl/.test(viewerSrc));
  assert.ok(/ensureDirectLinkNow\(agent\.deviceId\)/.test(viewerSrc));
  assert.ok(/"files\.readChunk"/.test(viewerSrc));
  assert.ok(/通过中继加载并播放/.test(viewerSrc));
  assert.ok(/音频文件/.test(viewerSrc));
  assert.ok(/播放音频/.test(viewerSrc));
  assert.ok(/播放视频/.test(viewerSrc));
  assert.ok(/openCachedMediaFile/.test(viewerSrc));
  assert.equal(/Linking\.openURL\([^)]*file:\/\//i.test(viewerSrc), false, "must never pass file:// to Linking.openURL");

  assert.ok(/classified\.audios/.test(chatSrc));
  assert.ok(/点按播放音频/.test(chatSrc));
  assert.ok(/music-note-outline/.test(chatSrc));

  const ktNoComments = mediaCacheKt.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.ok(/media-cache\//.test(updatePathsXml));
  assert.ok(/FileProvider\.getUriForFile/.test(ktNoComments));
  assert.ok(/Intent\.ACTION_VIEW/.test(ktNoComments));
  assert.ok(/Intent\.FLAG_GRANT_READ_URI_PERMISSION/.test(ktNoComments));
  assert.equal(/Uri\.fromFile|file:\/\//i.test(ktNoComments), false, "Android MediaCache must never construct raw file:// URIs");

  assert.ok(/QLPreviewController/.test(mediaCacheSwift));
  assert.ok(/UIDocumentInteractionController/.test(mediaCacheSwift));
  assert.ok(/QuickLook/.test(podspecSrc));
});
