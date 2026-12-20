import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { HostPortalCapabilities } from "@herdr-pocket/protocol";
import { bytesToBase64, decodeBase64ToBytes } from "../src/lib/filePreview.ts";
import {
  MOBILE_PORTAL_LINUX_WAYLAND_INSTALL_CMD as PORTAL_LINUX_WAYLAND_INSTALL_CMD,
  MOBILE_PORTAL_LINUX_X11_INSTALL_CMD as PORTAL_LINUX_X11_INSTALL_CMD,
  MOBILE_PORTAL_VIEW_ONLY_MISSING_INPUT_BADGE as PORTAL_VIEW_ONLY_MISSING_INPUT_BADGE,
  MOBILE_TRACKPAD_HINT_COPY,
  normalizeMobilePortalControlMode,
  resolveMobilePortalBannerState,
  resolveMobilePortalControlState,
  shouldShowMobileTrackpadHint,
} from "../src/lib/portalCapabilities.ts";
import {
  MOBILE_RELAY_MEDIA_AUTO_LOAD_MAX_BYTES,
  MOBILE_RELAY_MEDIA_CONCURRENCY,
  MOBILE_RELAY_MEDIA_MAX_BYTES,
  fetchMobileMediaViaRelayChunks,
  requestMobileRelayMediaStreamSession,
  resolveMobileMediaStreamSource,
  shouldAutoLoadMobileMediaViaRelay,
} from "../src/lib/videoAttachments.ts";

function readMobile(relPath: string): string {
  return readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
}

test("Mobile portal capabilities: Linux canInjectInput=false shows missing-component banner & copy command with ZERO macOS authorize button", () => {
  const linuxX11Missing: HostPortalCapabilities = {
    platform: "linux",
    sessionType: "x11",
    desktopEnv: "XFCE",
    canListWindows: true,
    canCaptureWindow: true,
    canCaptureScreen: true,
    canInjectInput: false,
    hasCdpBrowser: false,
    // Even if a stale/buggy payload ever carried inputPermissionNote on Linux, macOS authorize must NEVER show!
    inputPermissionNote: "should-be-ignored-on-linux",
    inputUnavailableReason: "Linux X11 缺少输入注入工具 xdotool，当前仅支持查看画面。请在宿主机安装：sudo apt install -y xdotool",
    inputInstallCommand: PORTAL_LINUX_X11_INSTALL_CMD,
    notes: ["安装 xdotool 后支持 X11 远控鼠标与键盘输入"],
  };

  const banner = resolveMobilePortalBannerState(linuxX11Missing, "window");
  assert.equal(banner.kind, "missing_input_component");
  assert.equal(banner.showAuthorizeButton, false);
  assert.equal(banner.viewOnlyBadge, true);
  assert.equal(banner.badgeLabel, PORTAL_VIEW_ONLY_MISSING_INPUT_BADGE);
  assert.equal(banner.installCommand, PORTAL_LINUX_X11_INSTALL_CMD);
  assert.match(banner.message, /xdotool/);

  const control = resolveMobilePortalControlState({
    caps: linuxX11Missing,
    activeKind: "window",
    preferredMode: "trackpad",
    readOnlySpace: false,
    cuOwnedByUser: true,
  });
  assert.equal(control.isMissingInputComponent, true);
  assert.equal(control.canInteract, false);
  assert.equal(control.effectiveMode, "view");
  assert.equal(control.statusBadgeLabel, PORTAL_VIEW_ONLY_MISSING_INPUT_BADGE);

  // Wayland missing ydotool infers ydotool install command cleanly
  const waylandMissing: HostPortalCapabilities = {
    platform: "linux",
    sessionType: "wayland-gnome",
    canListWindows: true,
    canCaptureWindow: true,
    canCaptureScreen: true,
    canInjectInput: false,
    hasCdpBrowser: false,
    notes: ["安装 ydotool (与 ydotoold) 后支持 GNOME Wayland 原生输入"],
  };
  const waylandBanner = resolveMobilePortalBannerState(waylandMissing, "window");
  assert.equal(waylandBanner.kind, "missing_input_component");
  assert.equal(waylandBanner.showAuthorizeButton, false);
  assert.equal(waylandBanner.installCommand, PORTAL_LINUX_WAYLAND_INSTALL_CMD);

  // Browser portals use CDP directly, so missing OS xdotool must NOT degrade browser interaction
  const browserBanner = resolveMobilePortalBannerState(linuxX11Missing, "browser");
  assert.equal(browserBanner.kind, "none");

  // macOS Accessibility prompt still preserves the authorize button
  const macNeedsAccess: HostPortalCapabilities = {
    platform: "darwin",
    sessionType: "macos",
    canListWindows: true,
    canCaptureWindow: true,
    canCaptureScreen: true,
    canInjectInput: true,
    hasCdpBrowser: true,
    inputPermissionNote: "需开启「辅助功能」权限以支持远程鼠标移动、点击、拖拽与键盘控制",
  };
  const macBanner = resolveMobilePortalBannerState(macNeedsAccess, "window");
  assert.equal(macBanner.kind, "macos_accessibility");
  assert.equal(macBanner.showAuthorizeButton, true);
  assert.match(macBanner.message, /辅助功能/);

  // Control mode persistence normalization & first-run trackpad hint gating
  assert.equal(normalizeMobilePortalControlMode("touch"), "touch");
  assert.equal(normalizeMobilePortalControlMode("view"), "view");
  assert.equal(normalizeMobilePortalControlMode("trackpad"), "trackpad");
  assert.equal(normalizeMobilePortalControlMode("unknown"), "trackpad");
  assert.match(MOBILE_TRACKPAD_HINT_COPY, /触控板模式/);

  assert.equal(
    shouldShowMobileTrackpadHint({
      visible: true,
      isRemoteStage: true,
      effectiveMode: "trackpad",
      hintSeen: false,
      isMissingInputComponent: false,
    }),
    true,
  );
  assert.equal(
    shouldShowMobileTrackpadHint({
      visible: true,
      isRemoteStage: true,
      effectiveMode: "trackpad",
      hintSeen: true,
      isMissingInputComponent: false,
    }),
    false,
  );
  assert.equal(
    shouldShowMobileTrackpadHint({
      visible: true,
      isRemoteStage: true,
      effectiveMode: "view",
      hintSeen: false,
      isMissingInputComponent: true,
    }),
    false,
  );

  // Verify MobilePortalModal wires capability banner, copy button, persisted mode, and first-run hint
  const modalSrc = readMobile("src/components/MobilePortalModal.tsx");
  assert.match(modalSrc, /resolveMobilePortalBannerState/);
  assert.match(modalSrc, /inputBanner\.kind === "macos_accessibility"/);
  assert.match(modalSrc, /inputBanner\.kind === "missing_input_component"/);
  assert.match(modalSrc, /复制安装命令/);
  assert.match(modalSrc, /portalControlMode/);
  assert.match(modalSrc, /MOBILE_TRACKPAD_HINT_COPY/);
});

test("Non-LAN videos (>16 MB and >128 MB) use Relay Range stream URL, hide Bearer token, and fall back cleanly on legacy Relay 404", async () => {
  const secretToken = "hp_viewer_secret_token_do_not_leak_999";
  const opaquePath = "/v1/portal-fs/stream/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG/big-clip.mp4";
  const calls: Array<{ url: string; method: string; auth?: string }> = [];

  // 1) >128 MB (200 MB) non-LAN video resolves to Relay Range stream URL
  const size200Mb = 200 * 1024 * 1024;
  assert.ok(size200Mb > MOBILE_RELAY_MEDIA_MAX_BYTES);
  assert.ok(size200Mb > MOBILE_RELAY_MEDIA_AUTO_LOAD_MAX_BYTES);

  const resolved200Mb = await resolveMobileMediaStreamSource({
    endpoint: null,
    ticket: { token: "t1", entryPath: "big-clip.mp4", port: null, addrs: [], size: size200Mb, mime: "video/mp4" },
    server: "https://pocket.example.com",
    token: secretToken,
    deviceId: "host-1",
    agent: "host-1/hc:1",
    path: "/workspace/demo/big-clip.mp4",
    fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(url), method: init?.method ?? "GET", auth: headers.Authorization });
      return new Response(
        JSON.stringify({
          streamUrl: opaquePath,
          size: size200Mb,
          mime: "video/mp4",
          name: "big-clip.mp4",
          expiresAt: Date.now() + 900_000,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch,
  });

  assert.equal(resolved200Mb.source, "relay-stream");
  assert.equal(resolved200Mb.streamUrl, `https://pocket.example.com${opaquePath}`);
  assert.equal(resolved200Mb.streamUrl!.includes(secretToken), false, "Bearer token must never appear in streamUrl");
  assert.equal(calls[0]?.auth, `Bearer ${secretToken}`);
  assert.equal(
    shouldAutoLoadMobileMediaViaRelay({
      streamUrl: resolved200Mb.streamUrl,
      isAudio: false,
      isVideo: true,
      size: size200Mb,
      hasNativeCache: true,
    }),
    false,
    "streaming URL must bypass full local cache download",
  );

  // 2) Legacy Relay returning 404/405/501 smoothly falls back to relay-cache
  for (const legacyStatus of [404, 405, 501]) {
    const legacy = await resolveMobileMediaStreamSource({
      endpoint: null,
      ticket: { token: "t2", entryPath: "clip.mp4", port: null, addrs: [], size: 20 * 1024 * 1024, mime: "video/mp4" },
      server: "https://pocket.example.com",
      token: secretToken,
      deviceId: "host-1",
      path: "/workspace/demo/clip.mp4",
      fetchFn: (async () => new Response(JSON.stringify({ error: { code: "not_found" } }), { status: legacyStatus })) as typeof fetch,
    });
    assert.equal(legacy.source, "relay-cache");
    assert.equal(legacy.streamUrl, null);
    assert.equal(legacy.fallbackReason, "legacy_relay");
  }

  // 3) Defense-in-depth: refuse any misbehaving response whose streamUrl embeds the Bearer token
  const leaked = await requestMobileRelayMediaStreamSession({
    server: "https://pocket.example.com",
    token: secretToken,
    deviceId: "host-1",
    path: "/workspace/demo/clip.mp4",
    fetchFn: (async () =>
      new Response(
        JSON.stringify({
          streamUrl: `/v1/portal-fs/stream/${secretToken}/clip.mp4`,
          size: 1024,
          mime: "video/mp4",
          name: "clip.mp4",
          expiresAt: Date.now() + 60_000,
        }),
        { status: 200 },
      )) as typeof fetch,
  });
  assert.equal(leaked.status, "error");

  // Verify MobileFileViewer uses resolveMobileMediaStreamSource
  const viewerSrc = readMobile("src/components/MobileFileViewer.tsx");
  assert.match(viewerSrc, /resolveMobileMediaStreamSource/);
  assert.match(viewerSrc, /streamSource === "relay-stream"/);
});

test("fetchMobileMediaViaRelayChunks downloads concurrently with transient retries, downgrade, Abort cancellation, and zero-hole verification", async () => {
  const totalSize = 2 * 1024 * 1024; // 2 MiB
  const source = new Uint8Array(totalSize);
  for (let i = 0; i < totalSize; i += 1) {
    source[i] = ((i * 53) ^ (i >>> 7)) & 0xff;
  }

  // Simulated random-access backing file
  const disk = new Uint8Array(totalSize);
  let truncateCount = 0;
  let committedSize = -1;
  let failedOnceOffset512k = false;
  let failedOnce403Offset1m = false;

  const result = await fetchMobileMediaViaRelayChunks({
    expectedSize: totalSize,
    chunkBytes: 256 * 1024,
    concurrency: MOBILE_RELAY_MEDIA_CONCURRENCY,
    maxRetriesPerChunk: 4,
    baseRetryDelayMs: 1,
    sleep: async () => {},
    readChunk: async ({ offset, length }) => {
      // Vary delay so chunks resolve out-of-order and exercise concurrent workers + serialized truncate!
      await new Promise((r) => setTimeout(r, offset === 0 ? 15 : 3));
      if (offset === 512 * 1024 && !failedOnceOffset512k) {
        failedOnceOffset512k = true;
        throw Object.assign(new Error("RPC timeout"), { code: "timeout" });
      }
      if (offset === 1024 * 1024 && length === 256 * 1024 && !failedOnce403Offset1m) {
        failedOnce403Offset1m = true;
        throw Object.assign(new Error("HTTP 403 chunk too large"), { status: 403 });
      }
      const slice = source.subarray(offset, Math.min(totalSize, offset + length));
      return {
        path: "clip.mp4",
        size: totalSize,
        mtime: 1_750_000_000_000,
        offset,
        bytes: slice.byteLength,
        eof: offset + slice.byteLength >= totalSize,
        mime: "video/mp4",
        base64: bytesToBase64(slice),
      };
    },
    writeChunk: async (offset, base64, truncate) => {
      if (truncate) {
        truncateCount += 1;
        disk.fill(0);
      }
      const bytes = decodeBase64ToBytes(base64);
      disk.set(bytes, offset);
    },
    commitFile: async (expectedSize) => {
      committedSize = expectedSize;
      return "cached_clip.mp4";
    },
  });

  assert.equal(result.cachedName, "cached_clip.mp4");
  assert.equal(result.size, totalSize);
  assert.equal(committedSize, totalSize);
  assert.equal(truncateCount, 1, "truncate=true must execute exactly ONCE on the first write even with out-of-order chunks");
  assert.ok(result.peakInFlight >= 2, `expected concurrent chunk workers, got peakInFlight=${result.peakInFlight}`);
  assert.ok(result.retries >= 2, `expected transient retries, got retries=${result.retries}`);
  assert.deepEqual(disk, source, "assembled file must match source byte-for-byte with zero corruption/holes");

  // AbortSignal cancellation stops downloads immediately and NEVER calls commitFile
  const abortCtrl = new AbortController();
  let abortedCommitCalled = false;
  await assert.rejects(
    () =>
      fetchMobileMediaViaRelayChunks({
        expectedSize: totalSize,
        chunkBytes: 256 * 1024,
        concurrency: 4,
        signal: abortCtrl.signal,
        readChunk: async ({ offset, length }) => {
          if (offset >= 256 * 1024) abortCtrl.abort();
          await new Promise((r) => setTimeout(r, 10));
          const slice = source.subarray(offset, Math.min(totalSize, offset + length));
          return {
            path: "clip.mp4",
            size: totalSize,
            mtime: 1_750_000_000_000,
            offset,
            bytes: slice.byteLength,
            eof: offset + slice.byteLength >= totalSize,
            mime: "video/mp4",
            base64: bytesToBase64(slice),
          };
        },
        writeChunk: async () => {},
        commitFile: async () => {
          abortedCommitCalled = true;
          return "should-never-commit";
        },
      }),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );
  assert.equal(abortedCommitCalled, false, "aborted download must never commit partial cache file");

  // Zero-hole integrity check: premature EOF leaving uncovered bytes must fail and NEVER commit
  let holeyCommitCalled = false;
  await assert.rejects(
    () =>
      fetchMobileMediaViaRelayChunks({
        expectedSize: 512 * 1024,
        chunkBytes: 256 * 1024,
        concurrency: 2,
        readChunk: async ({ offset }) => ({
          path: "broken.mp4",
          size: 512 * 1024,
          mtime: 1_750_000_000_000,
          offset,
          // Deliberately return truncated slice with eof=true to simulate a hole
          bytes: 128 * 1024,
          eof: true,
          mime: "video/mp4",
          base64: bytesToBase64(new Uint8Array(128 * 1024).fill(1)),
        }),
        writeChunk: async () => {},
        commitFile: async () => {
          holeyCommitCalled = true;
          return "bad";
        },
      }),
    /完整性校验失败/,
  );
  assert.equal(holeyCommitCalled, false, "holey download must never commit");
});
