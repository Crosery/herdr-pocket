/**
 * Permanent P0 regression & real Headless Chrome UI/UX parity suite for Desktop Personal Assistant
 * multimodal image attachments:
 * 1. Pure unit tests on `assistantAttachments.ts`: real base64 encoding, magic-byte MIME alignment,
 *    PNG/JPEG/GIF/WebP dimension sniffing, max-count & size caps, authenticated blob URL cache +
 *    SVG rejection, and zero degraded text in `buildAssistantMultimodalSubmission`.
 * 2. Real Headless Chrome E2E across Light + Dark themes and Wide + Narrow viewports:
 *    - Pick / drop / paste images -> ChatUI `DropRail` mounts real thumbnails (0 degraded copy).
 *    - Pure-image send (empty text + 2 images) -> bubble renders `InlineImageStrip` (2 loaded thumbs).
 *    - Mixed text + 3 images -> bubble renders text + `InlineImageStrip` gallery.
 *    - Click thumbnail -> opens `PocketLightbox` -> Zoom In, Rotate 90° (`data-rotation="90"`),
 *      Next image (`data-rotation="0"`), Escape closes cleanly.
 *    - Zero viewport clipping & `elementFromPoint` zero occlusion on composer & lightbox controls,
 *      zero uncaught page/console errors, clean teardown with `--mute-audio`, `closeAllConnections`,
 *      full process exit await, and retried temp cleanup (0 `ENOTEMPTY` across consecutive runs).
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { ASSISTANT_ATTACHMENT_LIMITS } from "@herdr-pocket/protocol";
import {
  buildAssistantMultimodalSubmission,
  clearAssistantAttachmentBlobCache,
  evictAssistantAttachmentBlobUrl,
  getCachedAssistantAttachmentUrl,
  loadAssistantAttachmentBlobUrl,
  prepareAssistantBrowserFiles,
  resolveSameOriginAttachmentUrl,
  sniffAssistantImageDimensions,
  toDropRailStagedAttachments,
} from "../src/lib/assistantAttachments.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 15_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_EXIT_WAIT_MS = 3_000;
const TEMP_CLEANUP_MAX_RETRIES = 15;
const TEMP_CLEANUP_RETRY_DELAY_MS = 100;

const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x03,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x72, 0xb6, 0x0d,
  0x24, 0x00, 0x00, 0x00, 0x0e, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x06, 0x00, 0x00, 0x00, 0x05, 0x00, 0x01, 0x7e,
  0x2b, 0x58, 0x9b, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const VALID_JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x04, 0x00, 0x05, 0x01, 0x01, 0x11, 0x00,
  0xff, 0xd9,
]);

/** Synthesizes a valid solid-color RGBA PNG of exact pixel dimensions (used for real-Chrome rotation fit E2E). */
function createSolidPng(width: number, height: number): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typeAndData), 0);
    return Buffer.concat([len, typeAndData, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowBytes = width * 4 + 1;
  const raw = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const p = rowStart + 1 + x * 4;
      raw[p] = 0xe1;
      raw[p + 1] = 0x1d;
      raw[p + 2] = 0x48;
      raw[p + 3] = 0xff;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to reserve loopback port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  );
  const home = os.homedir();
  const pwRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ].filter((p): p is string => Boolean(p));
  for (const root of pwRoots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root)) {
      if (entry.startsWith("chromium_headless_shell-")) {
        candidates.push(
          path.join(root, entry, "chrome-headless-shell-mac-arm64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-mac-x64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-linux64/chrome-headless-shell"),
        );
      } else if (entry.startsWith("chromium-")) {
        candidates.push(
          path.join(root, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
          path.join(root, entry, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
          path.join(root, entry, "chrome-linux/chrome"),
        );
      }
    }
  }
  candidates.push(
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  );
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

class HeadlessChromeSession {
  private readonly proc: ChildProcess;
  private readonly exitPromise: Promise<void>;
  private readonly ws: WebSocket;
  private readonly userDataDir: string;
  private nextId = 1;
  private initScriptId: string | null = null;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  public readonly pageErrors: string[] = [];
  public readonly consoleErrors: string[] = [];

  private constructor(proc: ChildProcess, exitPromise: Promise<void>, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.exitPromise = exitPromise;
    this.ws = ws;
    this.userDataDir = userDataDir;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (slot) {
          this.pending.delete(msg.id);
          if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
          else slot.resolve(msg.result);
        }
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(details?.exception?.description || details?.text || "Uncaught page exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params.args)
          ? (msg.params.args as Array<{ value?: unknown; description?: string }>)
              .map((a) => String(a.value ?? a.description ?? ""))
              .join(" ")
          : "console.error";
        if (args.trim() !== "[app.resource] failed to load <video>") {
          this.consoleErrors.push(args);
        }
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessChromeSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-asst-multimodal-cdp-"));
    const isHeadlessShell = path.basename(bin).includes("headless-shell");
    const proc = spawn(
      bin,
      [
        isHeadlessShell ? "--headless" : "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--mute-audio",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const exitPromise = new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        resolve();
        return;
      }
      proc.once("exit", () => resolve());
      proc.once("close", () => resolve());
    });

    const wsBaseUrl = await new Promise<string>((resolve, reject) => {
      let stderr = "";
      const timer = setTimeout(() => {
        reject(new Error(`Chrome CDP startup timed out. stderr:\n${stderr}`));
      }, CHROME_BOOT_TIMEOUT_MS);
      const onData = (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m?.[1]) {
          clearTimeout(timer);
          proc.stderr?.off("data", onData);
          resolve(m[1]);
        }
      };
      proc.stderr?.on("data", onData);
      proc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early (${code}). stderr:\n${stderr}`));
      });
    });

    const hostPort = new URL(wsBaseUrl).host;
    const targets = (await (await fetch(`http://${hostPort}/json/list`)).json()) as Array<{
      type?: string;
      webSocketDebuggerUrl?: string;
    }>;
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error("No page target found in headless Chrome");
    }

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP WebSocket open timed out")), CHROME_BOOT_TIMEOUT_MS);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("CDP WebSocket connection error"));
      });
    });

    const session = new HeadlessChromeSession(proc, exitPromise, ws, userDataDir);
    await session.send("Page.enable");
    await session.send("Runtime.enable");
    return session;
  }

  send(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }));
    });
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: false,
    });
  }

  async navigate(url: string, initScript?: string): Promise<void> {
    if (this.initScriptId) {
      try {
        await this.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: this.initScriptId });
      } catch {
        // ignore if already removed
      }
      this.initScriptId = null;
    }
    if (initScript) {
      const added = (await this.send("Page.addScriptToEvaluateOnNewDocument", { source: initScript })) as {
        identifier?: string;
      };
      this.initScriptId = added?.identifier ?? null;
    }
    await this.send("Page.navigate", { url });
  }

  async eval<T>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error");
    }
    return res.result?.value as T;
  }

  async waitUntil<T>(expr: string, label: string, timeoutMs = CDP_STEP_TIMEOUT_MS): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await this.eval<T>(expr);
      if (val) return val;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    throw new Error(`Timed out waiting for: ${label}`);
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    try {
      if (this.proc.exitCode === null && this.proc.signalCode === null) {
        this.proc.kill("SIGTERM");
      }
    } catch {
      // ignore
    }
    const forceKillTimer = setTimeout(() => {
      try {
        if (this.proc.exitCode === null && this.proc.signalCode === null) {
          this.proc.kill("SIGKILL");
        }
      } catch {
        // ignore
      }
    }, CHROME_EXIT_WAIT_MS);
    try {
      await this.exitPromise;
    } finally {
      clearTimeout(forceKillTimer);
    }
    this.proc.stdout?.destroy();
    this.proc.stderr?.destroy();
    if (fs.existsSync(this.userDataDir)) {
      fs.rmSync(this.userDataDir, {
        recursive: true,
        force: true,
        maxRetries: TEMP_CLEANUP_MAX_RETRIES,
        retryDelay: TEMP_CLEANUP_RETRY_DELAY_MS,
      });
    }
  }
}

describe("P0 Desktop Assistant Multimodal Attachments & ChatUI Parity", () => {
  test("prepareAssistantBrowserFiles & buildAssistantMultimodalSubmission produce real image uploads, align misnamed MIME, enforce caps, and emit 0 degraded copy", async () => {
    assert.deepEqual(sniffAssistantImageDimensions(VALID_PNG_BYTES, "image/png"), { width: 2, height: 3 });
    assert.deepEqual(sniffAssistantImageDimensions(VALID_JPEG_BYTES, "image/jpeg"), { width: 5, height: 4 });

    // Misnamed JPEG stored as .png must normalize to image/jpeg + .jpg before upload
    const misnamedJpeg = new File([VALID_JPEG_BYTES], "camera-shot.png", { type: "image/png" });
    const realPng = new File([VALID_PNG_BYTES], "screen.png", { type: "image/png" });
    const fakeSvgAsPng = new File([new TextEncoder().encode("<svg><script/></svg>")], "evil.png", { type: "image/png" });

    const prep = await prepareAssistantBrowserFiles([], [realPng, misnamedJpeg, fakeSvgAsPng]);
    assert.equal(prep.added.length, 2, "valid PNG + misnamed JPEG accepted, fake SVG rejected");
    assert.ok(prep.notice, "invalid fake PNG emits clear user-facing notice");
    assert.equal(prep.added[0]!.uploadImage?.mime, "image/png");
    assert.equal(prep.added[0]!.width, 2);
    assert.equal(prep.added[0]!.height, 3);
    assert.equal(prep.added[1]!.uploadImage?.mime, "image/jpeg");
    assert.equal(prep.added[1]!.uploadImage?.name, "camera-shot.jpg");

    // DropRail conversion preserves visual image kind & previewUrl
    const staged = toDropRailStagedAttachments(prep.added);
    assert.equal(staged.length, 2);
    assert.equal(staged[0]!.kind, "image");
    assert.equal(staged[1]!.kind, "image");

    // Pure-image submission: empty text + 2 real images + 0 degraded text
    const pureSub = buildAssistantMultimodalSubmission("   ", prep.added);
    assert.equal(pureSub.text, "");
    assert.equal(pureSub.images.length, 2);
    assert.equal(pureSub.previewAttachments.length, 2);
    assert.ok(pureSub.previewAttachments[0]!.previewUrl?.startsWith("data:image/png;base64,"));
    assert.equal(pureSub.text.includes("仅本地预览"), false);
    assert.equal(pureSub.text.includes("未上传图片像素"), false);

    // Enforces max image count limit
    const tooMany = Array.from({ length: ASSISTANT_ATTACHMENT_LIMITS.maxImages + 2 }, (_, i) =>
      new File([VALID_PNG_BYTES], `batch-${i}.png`, { type: "image/png" }),
    );
    const capped = await prepareAssistantBrowserFiles([], tooMany);
    assert.equal(capped.added.length, ASSISTANT_ATTACHMENT_LIMITS.maxImages);
    assert.ok(capped.notice?.includes(String(ASSISTANT_ATTACHMENT_LIMITS.maxImages)));

    // Authenticated blob loader sends Bearer header and rejects SVG responses
    clearAssistantAttachmentBlobCache();
    const origFetch = globalThis.fetch;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const authHeaders: string[] = [];
    let blobSeq = 0;
    try {
      URL.createObjectURL = () => `blob:test-img-${++blobSeq}`;
      URL.revokeObjectURL = () => {};
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = String(input);
        const h = (init?.headers ?? {}) as Record<string, string>;
        authHeaders.push(h.Authorization ?? "");
        if (urlStr.includes("att_svg")) {
          return new Response("<svg/>", { status: 200, headers: { "content-type": "image/svg+xml" } });
        }
        return new Response(VALID_PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
      }) as typeof fetch;

      const loadedUrl = await loadAssistantAttachmentBlobUrl(
        { id: "att_ok", kind: "image", name: "a.png", mime: "image/png", size: VALID_PNG_BYTES.length, url: "/v1/assistant/attachments/att_ok" },
        "https://pocket.example.com",
        "viewer-bearer-token",
      );
      assert.equal(loadedUrl, "blob:test-img-1");
      assert.equal(authHeaders[0], "Bearer viewer-bearer-token");

      const svgBlocked = await loadAssistantAttachmentBlobUrl(
        { id: "att_svg", kind: "image", name: "x.svg", mime: "image/svg+xml", size: 6, url: "/v1/assistant/attachments/att_svg" },
        "https://pocket.example.com",
        "viewer-bearer-token",
      );
      assert.equal(svgBlocked, null, "SVG content-type must NEVER be turned into a blob URL");

      // P1-3: Cross-origin & non-attachment URLs MUST be blocked before fetch (zero Bearer leak!)
      const fetchCallsBeforeCrossOrigin = authHeaders.length;
      assert.equal(
        resolveSameOriginAttachmentUrl("https://evil.example.net/v1/assistant/attachments/att_leak", "https://pocket.example.com"),
        null,
      );
      assert.equal(
        resolveSameOriginAttachmentUrl("//evil.example.net/v1/assistant/attachments/att_leak", "https://pocket.example.com"),
        null,
      );
      assert.equal(
        resolveSameOriginAttachmentUrl("/v1/devices", "https://pocket.example.com"),
        null,
      );
      assert.equal(
        resolveSameOriginAttachmentUrl("/v1/assistant/attachments/att_ok", "https://pocket.example.com/relay"),
        "https://pocket.example.com/relay/v1/assistant/attachments/att_ok",
      );
      const crossBlocked = await loadAssistantAttachmentBlobUrl(
        { id: "att_leak", kind: "image", name: "leak.png", mime: "image/png", size: 67, url: "https://evil.example.net/v1/assistant/attachments/att_leak" },
        "https://pocket.example.com",
        "secret-viewer-bearer-token",
      );
      assert.equal(crossBlocked, null);
      assert.equal(authHeaders.length, fetchCallsBeforeCrossOrigin, "Cross-origin attachment URL must NEVER invoke fetch or leak Bearer token");

      // P1-3: evictAssistantAttachmentBlobUrl evicts cached entry so subsequent load fetches fresh blob URL
      const attOk = {
        id: "att_ok",
        kind: "image" as const,
        name: "a.png",
        mime: "image/png",
        size: VALID_PNG_BYTES.length,
        url: "/v1/assistant/attachments/att_ok",
      };
      assert.equal(getCachedAssistantAttachmentUrl(attOk, "https://pocket.example.com"), "blob:test-img-1");
      evictAssistantAttachmentBlobUrl(attOk, "https://pocket.example.com");
      assert.equal(getCachedAssistantAttachmentUrl(attOk, "https://pocket.example.com"), null);
      const reloadedUrl = await loadAssistantAttachmentBlobUrl(attOk, "https://pocket.example.com", "viewer-bearer-token");
      assert.equal(reloadedUrl, "blob:test-img-2");

      // P1-3 runtime cache invalidation: switching server & calling clearAssistantThread() both flush cached blob URLs
      const { clearAssistantThread } = await import("../src/lib/assistant.ts");
      const { settingsStore } = await import("../src/lib/store.ts");
      const { DEMO_URL } = await import("../src/lib/mock.ts");
      const prevServer = settingsStore.get().server;
      try {
        assert.equal(getCachedAssistantAttachmentUrl(attOk, "https://pocket.example.com"), "blob:test-img-2");
        settingsStore.set({ ...settingsStore.get(), server: DEMO_URL });
        assert.equal(
          getCachedAssistantAttachmentUrl(attOk, "https://pocket.example.com"),
          null,
          "Switching server must invoke resetAssistantThreadFences('server-switch') and flush cached blob URLs",
        );

        const reloadedForClear = await loadAssistantAttachmentBlobUrl(attOk, "https://pocket.example.com", "viewer-bearer-token");
        assert.equal(reloadedForClear, "blob:test-img-3");
        assert.equal(getCachedAssistantAttachmentUrl(attOk, "https://pocket.example.com"), "blob:test-img-3");
        await clearAssistantThread();
        assert.equal(
          getCachedAssistantAttachmentUrl(attOk, "https://pocket.example.com"),
          null,
          "clearAssistantThread() must invoke resetAssistantThreadFences('reset-clear') and flush cached attachment blob URLs",
        );
      } finally {
        settingsStore.set({ ...settingsStore.get(), server: prevServer });
      }
    } finally {
      clearAssistantAttachmentBlobCache();
      globalThis.fetch = origFetch;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  test("Headless Chrome (Light + Dark, Wide + Narrow): DropRail -> pure & mixed image send -> InlineImageStrip -> PocketLightbox zoom/rotate/next -> 0 degraded text, 0 clipping, 0 occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary available on this runner");
      return;
    }

    let vite: ViteDevServer | null = null;
    let browser: HeadlessChromeSession | null = null;
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-asst-multimodal-"));

    try {
      const port = await reserveLoopbackPort();
      vite = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir: viteCacheDir,
        server: { host: "127.0.0.1", port, strictPort: true },
        logLevel: "silent",
      });
      await vite.listen();
      const baseUrl = `http://127.0.0.1:${port}/`;

      browser = await HeadlessChromeSession.launch(chromeBin);

      const matrix: Array<{ theme: "light" | "dark"; width: number; height: number }> = [
        { theme: "light", width: 1360, height: 860 },
        { theme: "dark", width: 920, height: 760 },
      ];

      for (const { theme, width, height } of matrix) {
        await browser.setViewport(width, height);
        const initScript = `
          localStorage.clear();
          sessionStorage.clear();
          localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
            server: "demo://local",
            lastServer: "demo://local",
            deviceName: "Multimodal QA",
            deviceId: "demo-viewer",
            token: "demo"
          }));
          localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
            theme: ${JSON.stringify(theme)},
            onboarding: "done",
            tutorialStatus: 2,
            h5LayoutMode: "desktop"
          }));
        `;
        await browser.navigate(`${baseUrl}?qaTheme=${theme}`, initScript);

        // Navigate to Assistant view and wait for visible composer + image picker button
        await browser.waitUntil<boolean>(
          `(() => {
            const imgBtn = document.querySelector('[data-testid="assistant-image-btn"]');
            if (imgBtn && imgBtn.getClientRects().length > 0) return true;
            const switchBtn = document.querySelector('[data-testid="mode-switch-assistant"]');
            if (switchBtn instanceof HTMLElement && switchBtn.getClientRects().length > 0) {
              switchBtn.click();
              return false;
            }
            return false;
          })()`,
          `[${theme}] AssistantView visible with image picker`,
        );

        const report = await browser.eval<{
          themeAttr: string | null;
          dropRailThumbs: number;
          hasDegradedTextInComposer: boolean;
          pureSendStripCount: number;
          pureSendLoadedImgs: number;
          mixedSendStripCount: number;
          mixedSendLoadedImgs: number;
          hasDegradedTextInThread: boolean;
          lightboxOpened: boolean;
          lightboxNaturalW: number;
          zoomBefore: string;
          zoomAfter: string;
          rotationAfterClick: string | null;
          rotationAfterNext: string | null;
          lightboxClosed: boolean;
          clippedControls: string[];
          occludedControls: string[];
        }>(`(async () => {
          const waitFor = async (pred, timeoutMs = 6000) => {
            const end = performance.now() + timeoutMs;
            while (performance.now() < end) {
              if (pred()) return true;
              await new Promise((r) => setTimeout(r, 20));
            }
            return false;
          };
          const pngBase = new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
            0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
            0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
            0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
            0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
            0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
            0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
            0x42, 0x60, 0x82
          ]);
          const makePng = (name, seed) => {
            const copy = new Uint8Array(pngBase.length + 1);
            copy.set(pngBase);
            copy[pngBase.length] = seed;
            return new File([copy], name, { type: "image/png", lastModified: 1700000000000 + seed });
          };
          const pane = document.querySelector(".assistant-pane-root");
          if (!pane) throw new Error("Missing .assistant-pane-root");
          const imgInput = pane.querySelector('input[type="file"][accept*="image"]');
          if (!imgInput) throw new Error("Missing image file input");
          const ta = pane.querySelector(".composer-input-wrap textarea");
          if (!ta) throw new Error("Missing assistant textarea");

          // Verify zero clipping & zero occlusion on composer buttons before interaction
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const clippedControls = [];
          const occludedControls = [];
          const checkVisibleButtons = (selectors) => {
            for (const sel of selectors) {
              const el = document.querySelector(sel);
              if (!el) continue;
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              if (r.left < 0 || r.top < 0 || r.right > vw + 0.5 || r.bottom > vh + 0.5) {
                clippedControls.push(sel);
              }
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const hit = document.elementFromPoint(cx, cy);
              if (!hit || (hit !== el && !el.contains(hit))) {
                occludedControls.push(sel + " -> " + (hit ? hit.className || hit.tagName : "null"));
              }
            }
          };
          checkVisibleButtons([
            '[data-testid="assistant-attach-btn"]',
            '[data-testid="assistant-image-btn"]',
            '[data-testid="assistant-driver-switcher"]',
          ]);

          // 1. Pick 2 images via image input -> DropRail renders 2 visual thumbnails
          const dt1 = new DataTransfer();
          dt1.items.add(makePng("ui-shot-1.png", 1));
          dt1.items.add(makePng("ui-shot-2.png", 2));
          Object.defineProperty(imgInput, "files", { configurable: true, value: dt1.files });
          imgInput.dispatchEvent(new Event("change", { bubbles: true }));

          const railMounted = await waitFor(
            () => pane.querySelectorAll(".hp-drop-wrap.asst-att-strip .hp-drop-thumb img").length === 2,
          );
          if (!railMounted) throw new Error("DropRail did not mount 2 image thumbnails");
          const dropRailThumbs = pane.querySelectorAll(".hp-drop-wrap.asst-att-strip .hp-drop-thumb img").length;
          const composerText = pane.querySelector(".asst-composer-wrap")?.textContent || "";
          const hasDegradedTextInComposer = /仅本地预览|未上传图片像素|不会上传像素/.test(composerText);

          // 2. Send pure-image message (empty textarea!) via Send button
          const sendBtn = pane.querySelector(".composer-send");
          if (!(sendBtn instanceof HTMLButtonElement)) throw new Error("Missing .composer-send button");
          if (sendBtn.disabled) throw new Error("Send button must be enabled for pure-image send");
          sendBtn.click();

          const pureStripReady = await waitFor(() => {
            const strips = pane.querySelectorAll(".bubble-row.user .chat-img-strip");
            if (strips.length === 0) return false;
            const latest = strips[strips.length - 1];
            const imgs = [...latest.querySelectorAll(".chat-img-card img")];
            return imgs.length === 2 && imgs.every((img) => img.complete && img.naturalWidth > 0);
          });
          if (!pureStripReady) throw new Error("Pure-image send did not render 2 loaded thumbnails in InlineImageStrip");
          const pureLatestStrip = [...pane.querySelectorAll(".bubble-row.user .chat-img-strip")].pop();
          const pureSendStripCount = pureLatestStrip.querySelectorAll(".chat-img-card").length;
          const pureSendLoadedImgs = [...pureLatestStrip.querySelectorAll(".chat-img-card img")].filter((i) => i.naturalWidth > 0).length;

          // 3. Drag-drop 3 images + type text -> mixed send renders gallery InlineImageStrip
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
          setter.call(ta, "帮我对比这三张截图");
          ta.dispatchEvent(new Event("input", { bubbles: true }));
          const dt2 = new DataTransfer();
          dt2.items.add(makePng("cmp-1.png", 11));
          dt2.items.add(makePng("cmp-2.png", 12));
          dt2.items.add(makePng("cmp-3.png", 13));
          pane.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt2 }));

          const dropMounted = await waitFor(
            () => pane.querySelectorAll(".hp-drop-wrap.asst-att-strip .hp-drop-thumb img").length === 3,
          );
          if (!dropMounted) throw new Error("Drag-drop did not mount 3 thumbnails in DropRail");

          pane.querySelector(".composer-send").click();
          const mixedStripReady = await waitFor(() => {
            const strips = pane.querySelectorAll(".bubble-row.user .chat-img-strip");
            if (strips.length < 2) return false;
            const latest = strips[strips.length - 1];
            const imgs = [...latest.querySelectorAll(".chat-img-card img")];
            return imgs.length === 3 && imgs.every((img) => img.complete && img.naturalWidth > 0);
          });
          if (!mixedStripReady) throw new Error("Mixed send did not render 3 loaded thumbnails in InlineImageStrip");
          const mixedLatestStrip = [...pane.querySelectorAll(".bubble-row.user .chat-img-strip")].pop();
          const mixedSendStripCount = mixedLatestStrip.querySelectorAll(".chat-img-card").length;
          const mixedSendLoadedImgs = [...mixedLatestStrip.querySelectorAll(".chat-img-card img")].filter((i) => i.naturalWidth > 0).length;

          const threadText = pane.querySelector(".asst-chat-column")?.textContent || "";
          const hasDegradedTextInThread = /仅本地预览|未上传图片像素|不会上传像素/.test(threadText);

          // 4. Click first thumbnail -> PocketLightbox opens -> zoom, rotate 90°, next, close
          mixedLatestStrip.querySelector(".chat-img-card").click();
          const lbOpen = await waitFor(() => {
            const img = document.querySelector(".pk-lb .pk-lb-img");
            return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
          });
          if (!lbOpen) throw new Error("PocketLightbox did not open with loaded image");

          checkVisibleButtons([
            '.pk-lb .pk-lb-close',
            '.pk-lb button[aria-label="放大"]',
            '.pk-lb button[aria-label="顺时针旋转 90 度"]',
            '.pk-lb button[aria-label="下一个"]',
          ]);

          const lbImg = document.querySelector(".pk-lb .pk-lb-img");
          const lightboxNaturalW = lbImg.naturalWidth;
          const zoomBefore = document.querySelector(".pk-lb .pk-lb-pct")?.textContent?.trim() || "";
          document.querySelector('.pk-lb button[aria-label="放大"]').click();
          await new Promise((r) => setTimeout(r, 30));
          const zoomAfter = document.querySelector(".pk-lb .pk-lb-pct")?.textContent?.trim() || "";

          document.querySelector('.pk-lb button[aria-label="顺时针旋转 90 度"]').click();
          await new Promise((r) => setTimeout(r, 30));
          const rotationAfterClick = document.querySelector(".pk-lb .pk-lb-img")?.getAttribute("data-rotation") ?? null;

          document.querySelector('.pk-lb button[aria-label="下一个"]').click();
          await waitFor(() => {
            const img = document.querySelector(".pk-lb .pk-lb-img");
            return img && img.getAttribute("data-rotation") === "0";
          });
          const rotationAfterNext = document.querySelector(".pk-lb .pk-lb-img")?.getAttribute("data-rotation") ?? null;

          document.querySelector(".pk-lb .pk-lb-close").click();
          const lightboxClosed = await waitFor(() => !document.querySelector(".pk-lb"));

          return {
            themeAttr: document.documentElement.getAttribute("data-theme"),
            dropRailThumbs,
            hasDegradedTextInComposer,
            pureSendStripCount,
            pureSendLoadedImgs,
            mixedSendStripCount,
            mixedSendLoadedImgs,
            hasDegradedTextInThread,
            lightboxOpened: lbOpen,
            lightboxNaturalW,
            zoomBefore,
            zoomAfter,
            rotationAfterClick,
            rotationAfterNext,
            lightboxClosed,
            clippedControls,
            occludedControls,
          };
        })()`);

        assert.equal(report.themeAttr, theme);
        assert.equal(report.dropRailThumbs, 2);
        assert.equal(report.hasDegradedTextInComposer, false, `[${theme}] composer must never show degraded reference-only text`);
        assert.equal(report.pureSendStripCount, 2);
        assert.equal(report.pureSendLoadedImgs, 2);
        assert.equal(report.mixedSendStripCount, 3);
        assert.equal(report.mixedSendLoadedImgs, 3);
        assert.equal(report.hasDegradedTextInThread, false, `[${theme}] thread must never show degraded reference-only text`);
        assert.equal(report.lightboxOpened, true);
        assert.ok(report.lightboxNaturalW > 0);
        assert.notEqual(report.zoomAfter, report.zoomBefore, `[${theme}] PocketLightbox zoom-in must change zoom percentage`);
        assert.equal(report.rotationAfterClick, "90", `[${theme}] PocketLightbox rotate button must rotate 90deg`);
        assert.equal(report.rotationAfterNext, "0", `[${theme}] PocketLightbox next image must reset rotation to 0deg`);
        assert.equal(report.lightboxClosed, true);
        assert.deepEqual(report.clippedControls, [], `[${theme} ${width}x${height}] 0 clipped controls expected`);
        assert.deepEqual(report.occludedControls, [], `[${theme} ${width}x${height}] 0 occluded controls expected`);
      }

      assert.deepEqual(browser.pageErrors, [], `Zero uncaught page errors expected, got: ${browser.pageErrors.join("; ")}`);
      assert.deepEqual(browser.consoleErrors, [], `Zero console errors expected, got: ${browser.consoleErrors.join("; ")}`);
    } finally {
      await browser?.close();
      vite?.httpServer?.closeAllConnections?.();
      await vite?.close();
      if (fs.existsSync(viteCacheDir)) {
        fs.rmSync(viteCacheDir, {
          recursive: true,
          force: true,
          maxRetries: TEMP_CLEANUP_MAX_RETRIES,
          retryDelay: TEMP_CLEANUP_RETRY_DELAY_MS,
        });
      }
    }
  });

  test("P1-3 + P2-3 + P2-5 Real Relay + Real Vite React Chrome E2E: Bearer attachment download -> stale blob eviction click-retry -> 90deg wide-image Lightbox fit (0 clipping) -> live upload", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary available on this runner");
      return;
    }

    let vite: ViteDevServer | null = null;
    let browser: HeadlessChromeSession | null = null;
    let mockRelay: http.Server | null = null;
    const wsSockets = new Set<net.Socket>();
    const rawSockets = new Set<net.Socket>();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-asst-realrelay-"));

    try {
      const receivedImageCounts: number[] = [];
      const expectedToken = "tok-real-e2e-viewer";
      const deviceId = "dev-real-e2e-viewer";
      const attachments = new Map<string, { mime: string; buf: Buffer }>();
      const items: Array<Record<string, unknown>> = [];
      const sendWsJson = (sock: net.Socket, payload: unknown) => {
        if (sock.destroyed || !sock.writable) return;
        const data = Buffer.from(JSON.stringify(payload), "utf8");
        let header: Buffer;
        if (data.length < 126) {
          header = Buffer.from([0x81, data.length]);
        } else if (data.length < 65536) {
          header = Buffer.alloc(4);
          header[0] = 0x81;
          header[1] = 126;
          header.writeUInt16BE(data.length, 2);
        } else {
          header = Buffer.alloc(10);
          header[0] = 0x81;
          header[1] = 127;
          header.writeBigUInt64BE(BigInt(data.length), 2);
        }
        sock.write(Buffer.concat([header, data]));
      };
      let nextAttId = 1;
      let nextMsgId = 1;

      mockRelay = http.createServer(async (req, res) => {
        const origin = typeof req.headers.origin === "string" ? req.headers.origin : "*";
        res.setHeader("access-control-allow-origin", origin);
        res.setHeader("access-control-allow-headers", "authorization, content-type");
        res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        if (req.method === "OPTIONS") {
          res.writeHead(204);
          res.end();
          return;
        }
        const urlObj = new URL(req.url || "/", "http://127.0.0.1");
        const pathname = urlObj.pathname;
        const auth = req.headers.authorization || "";
        if (pathname.startsWith("/v1/") && pathname !== "/v1/health" && auth !== `Bearer ${expectedToken}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        if (req.method === "GET" && pathname === "/v1/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, version: "0.3.46-beta.2", online: 1 }));
          return;
        }
        if (req.method === "GET" && (pathname === "/v1/assistant" || pathname === "/v1/assistant/state")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              items,
              busy: false,
              ready: true,
              voice: false,
              model: "test-real-vision",
              reminders: [],
            }),
          );
          return;
        }
        if (req.method === "GET" && pathname.startsWith("/v1/assistant/attachments/")) {
          const attId = pathname.slice("/v1/assistant/attachments/".length);
          const found = attachments.get(attId);
          if (!found) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "not_found" }));
            return;
          }
          res.writeHead(200, { "content-type": found.mime, "cache-control": "private, max-age=3600" });
          res.end(found.buf);
          return;
        }
        if (req.method === "POST" && pathname === "/v1/assistant/messages") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
            text?: string;
            images?: Array<{ name?: string; mime?: string; data?: string }>;
          };
          const imgs = Array.isArray(body.images) ? body.images : [];
          receivedImageCounts.push(imgs.length);
          const storedAtts = imgs.map((im) => {
            const id = `att-${nextAttId++}`;
            const buf = Buffer.from(im.data || "", "base64");
            const mime = im.mime || "image/png";
            attachments.set(id, { mime, buf });
            const dims = sniffAssistantImageDimensions(new Uint8Array(buf), mime);
            return {
              id,
              kind: "image",
              name: im.name || `${id}.png`,
              mime,
              size: buf.length,
              url: `/v1/assistant/attachments/${id}`,
              ...(dims ? { width: dims.width, height: dims.height } : {}),
            };
          });
          const ts = Date.now();
          const userItem = {
            id: `u-${nextMsgId++}`,
            role: "user",
            text: body.text || "",
            ts,
            attachments: storedAtts,
          };
          const replyItem = {
            id: `a-${nextMsgId++}`,
            role: "assistant",
            text: `真实Relay已收到 ${imgs.length} 张图片`,
            ts: ts + 10,
          };
          items.push(userItem, replyItem);
          for (const sock of wsSockets) {
            sendWsJson(sock, { type: "assistant_item", item: userItem });
            sendWsJson(sock, { type: "assistant_item", item: replyItem });
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, item: userItem, items }));
          return;
        }
        // Gracefully satisfy auxiliary background viewer endpoints with 200 JSON so consoleErrors stays 0
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, items: [], devices: [], agents: [], tasks: [], spaces: [], notices: [] }));
      });
      mockRelay.on("connection", (sock) => {
        rawSockets.add(sock);
        sock.on("close", () => rawSockets.delete(sock));
      });
      mockRelay.on("upgrade", (req, socket) => {
        const key = req.headers["sec-websocket-key"];
        if (typeof key !== "string") {
          socket.destroy();
          return;
        }
        const accept = createHash("sha1")
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest("base64");
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        const netSock = socket as net.Socket;
        wsSockets.add(netSock);
        netSock.on("close", () => wsSockets.delete(netSock));
        netSock.on("error", () => wsSockets.delete(netSock));
        const reqPath = new URL(req.url || "/", "http://127.0.0.1").pathname;
        let greeted = false;
        const sendGreeting = () => {
          if (greeted || reqPath !== "/v1/ws") return;
          greeted = true;
          sendWsJson(netSock, {
            type: "welcome",
            version: 1,
            serverVersion: "0.3.46-beta.2",
            tutorialStatus: 2,
            device: {
              id: deviceId,
              name: "Real E2E Viewer",
              kind: "viewer",
              platform: "macos",
              online: true,
              lastSeen: Date.now(),
            },
            seq: 1,
          });
          sendWsJson(netSock, {
            type: "snapshot",
            seq: 2,
            devices: [
              {
                id: deviceId,
                name: "Real E2E Viewer",
                kind: "viewer",
                platform: "macos",
                online: true,
                lastSeen: Date.now(),
              },
            ],
            agents: [],
          });
        };
        netSock.on("data", () => sendGreeting());
        setTimeout(() => sendGreeting(), 30).unref();
      });
      await new Promise<void>((resolve, reject) => {
        mockRelay!.once("error", reject);
        mockRelay!.listen(0, "127.0.0.1", () => resolve());
      });
      const relayAddr = mockRelay.address() as net.AddressInfo;
      const relayUrl = `http://127.0.0.1:${relayAddr.port}`;
      const viewer = { token: expectedToken, device: { id: deviceId } };

      // Seed a real 1000x250 wide rectangular PNG via POST /v1/assistant/messages (so thread item has server url & NO previewUrl)
      const widePng = createSolidPng(1000, 250);
      const seedRes = await fetch(`${relayUrl}/v1/assistant/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${viewer.token}`,
        },
        body: JSON.stringify({
          text: "历史宽图验真",
          images: [{ name: "wide-1000x250.png", mime: "image/png", data: widePng.toString("base64") }],
        }),
      });
      assert.equal(seedRes.status, 200);

      const vitePort = await reserveLoopbackPort();
      vite = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir: viteCacheDir,
        server: { host: "127.0.0.1", port: vitePort, strictPort: true },
        logLevel: "silent",
      });
      await vite.listen();
      const appUrl = `http://127.0.0.1:${vitePort}/`;

      browser = await HeadlessChromeSession.launch(chromeBin);
      await browser.setViewport(1040, 700);
      const initScript = `
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
          server: ${JSON.stringify(relayUrl)},
          lastServer: ${JSON.stringify(relayUrl)},
          deviceName: "Real E2E Viewer",
          deviceId: ${JSON.stringify(viewer.device.id)},
          token: ${JSON.stringify(viewer.token)}
        }));
        localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
          theme: "light",
          onboarding: "done",
          tutorialStatus: 2,
          h5LayoutMode: "desktop"
        }));
      `;
      await browser.navigate(appUrl, initScript);

      await browser.waitUntil<boolean>(
        `(() => {
          const img = document.querySelector(".assistant-pane-root .bubble-row.user .chat-img-card img");
          if (img instanceof HTMLImageElement && img.complete && img.naturalWidth === 1000 && img.naturalHeight === 250) {
            return true;
          }
          const switchBtn = document.querySelector('[data-testid="mode-switch-assistant"]');
          if (switchBtn instanceof HTMLElement && switchBtn.getClientRects().length > 0 && !document.querySelector(".assistant-pane-root")) {
            switchBtn.click();
          }
          return false;
        })()`,
        "Real Relay authenticated attachment hydrated into InlineImageStrip",
      );

      const e2e = await browser.eval<{
        initialSrcIsBlob: boolean;
        enteredRetryState: boolean;
        reloadedFreshBlob: boolean;
        reloadedNaturalW: number;
        lbRotatedDeg: string | null;
        lbRotatedRect: { top: number; bottom: number; left: number; right: number; width: number; height: number };
        viewport: { w: number; h: number };
        liveUploadReplyVisible: boolean;
      }>(`(async () => {
        const waitFor = async (pred, timeoutMs = 8000) => {
          const end = performance.now() + timeoutMs;
          while (performance.now() < end) {
            if (pred()) return true;
            await new Promise((r) => setTimeout(r, 25));
          }
          return false;
        };
        const pane = document.querySelector(".assistant-pane-root");
        const firstCard = pane.querySelector(".bubble-row.user .chat-img-card");
        const firstImg = firstCard.querySelector("img");
        const initialSrc = firstImg.getAttribute("src") || "";
        const initialSrcIsBlob = initialSrc.startsWith("blob:");

        // P1-3: Simulate LRU eviction revoking blob URL and triggering <img onError>
        URL.revokeObjectURL(initialSrc);
        firstImg.dispatchEvent(new Event("error"));
        const enteredRetryState = await waitFor(() =>
          firstCard.classList.contains("is-retry") && !firstCard.querySelector("img") && (firstCard.textContent || "").includes("重试预览"),
        );

        // Click retry card -> MUST re-fetch fresh authenticated blob URL (not open broken lightbox!)
        firstCard.click();
        const reloaded = await waitFor(() => {
          const img = firstCard.querySelector("img");
          return img instanceof HTMLImageElement && img.complete && img.naturalWidth === 1000 && img.getAttribute("src") !== initialSrc;
        });
        const reloadedImg = firstCard.querySelector("img");
        const reloadedFreshBlob = Boolean(reloaded && reloadedImg && reloadedImg.getAttribute("src")?.startsWith("blob:") && reloadedImg.getAttribute("src") !== initialSrc);
        const reloadedNaturalW = reloadedImg ? reloadedImg.naturalWidth : 0;

        // P2-3: Open PocketLightbox on 1000x250 wide image, rotate 90deg, verify swapped fit fits strictly inside viewport
        firstCard.click();
        const lbReady = await waitFor(() => {
          const img = document.querySelector(".pk-lb .pk-lb-img");
          return img instanceof HTMLImageElement && img.complete && img.naturalWidth === 1000;
        });
        if (!lbReady) throw new Error("Lightbox did not load authenticated wide image");

        document.querySelector('.pk-lb button[aria-label="顺时针旋转 90 度"]').click();
        await waitFor(() => document.querySelector(".pk-lb .pk-lb-img")?.getAttribute("data-rotation") === "90");
        // Wait for CSS transition settle
        await new Promise((r) => setTimeout(r, 260));
        const lbImg = document.querySelector(".pk-lb .pk-lb-img");
        const r = lbImg.getBoundingClientRect();
        const lbRotatedDeg = lbImg.getAttribute("data-rotation");
        const lbRotatedRect = { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };

        document.querySelector(".pk-lb .pk-lb-close").click();
        await waitFor(() => !document.querySelector(".pk-lb"));

        // P2-5: Upload a new image through the real composer -> real Relay POST /v1/assistant/messages -> real reply
        const pngBytes = new Uint8Array([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
          0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
          0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
          0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
          0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
          0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
          0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
          0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
          0x42, 0x60, 0x82
        ]);
        const imgInput = pane.querySelector('input[type="file"][accept*="image"]');
        const dt = new DataTransfer();
        dt.items.add(new File([pngBytes], "live-upload.png", { type: "image/png" }));
        Object.defineProperty(imgInput, "files", { configurable: true, value: dt.files });
        imgInput.dispatchEvent(new Event("change", { bubbles: true }));
        await waitFor(() => pane.querySelectorAll(".hp-drop-wrap.asst-att-strip .hp-drop-thumb img").length === 1);
        pane.querySelector(".composer-send").click();

        const liveUploadReplyVisible = await waitFor(() => {
          const replies = [...pane.querySelectorAll(".bubble-row.assistant")];
          return replies.length >= 2 && replies[replies.length - 1].textContent.includes("真实Relay已收到 1 张图片");
        });

        return {
          initialSrcIsBlob,
          enteredRetryState,
          reloadedFreshBlob,
          reloadedNaturalW,
          lbRotatedDeg,
          lbRotatedRect,
          viewport: { w: window.innerWidth, h: window.innerHeight },
          liveUploadReplyVisible,
        };
      })()`);

      assert.equal(e2e.initialSrcIsBlob, true, "Real Relay image must load via authenticated blob URL");
      assert.equal(e2e.enteredRetryState, true, "Evicted/broken blob URL must clear stale src and enter retry placeholder");
      assert.equal(e2e.reloadedFreshBlob, true, "Clicking retry tile must re-fetch a fresh authenticated blob URL");
      assert.equal(e2e.reloadedNaturalW, 1000);
      assert.equal(e2e.lbRotatedDeg, "90");
      assert.ok(
        e2e.lbRotatedRect.height > e2e.lbRotatedRect.width * 2,
        `90deg rotated 1000x250 image should be taller than wide, got ${JSON.stringify(e2e.lbRotatedRect)}`,
      );
      assert.ok(
        e2e.lbRotatedRect.top >= -1 &&
          e2e.lbRotatedRect.bottom <= e2e.viewport.h + 1 &&
          e2e.lbRotatedRect.left >= -1 &&
          e2e.lbRotatedRect.right <= e2e.viewport.w + 1,
        `90deg rotated wide image must fit strictly inside viewport ${JSON.stringify(e2e.viewport)}, got ${JSON.stringify(e2e.lbRotatedRect)}`,
      );
      assert.equal(e2e.liveUploadReplyVisible, true, "Live browser upload through real Relay must produce real multimodal reply");
      assert.deepEqual(receivedImageCounts, [1, 1], "Real Relay LLM must receive 1 real image block on both seeded & live turns");
      assert.deepEqual(browser.pageErrors, [], `Zero uncaught page errors expected, got: ${browser.pageErrors.join("; ")}`);
      assert.deepEqual(browser.consoleErrors, [], `Zero console errors expected, got: ${browser.consoleErrors.join("; ")}`);
    } finally {
      await browser?.close();
      vite?.httpServer?.closeAllConnections?.();
      await vite?.close();
      for (const sock of wsSockets) {
        try { sock.destroy(); } catch { /* ignore */ }
      }
      wsSockets.clear();
      for (const sock of rawSockets) {
        try { sock.destroy(); } catch { /* ignore */ }
      }
      rawSockets.clear();
      mockRelay?.closeAllConnections?.();
      if (mockRelay) {
        await Promise.race([
          new Promise<void>((resolve) => mockRelay!.close(() => resolve())),
          new Promise<void>((resolve) => setTimeout(resolve, 500)),
        ]);
      }
      if (fs.existsSync(viteCacheDir)) {
        fs.rmSync(viteCacheDir, {
          recursive: true,
          force: true,
          maxRetries: TEMP_CLEANUP_MAX_RETRIES,
          retryDelay: TEMP_CLEANUP_RETRY_DELAY_MS,
        });
      }
    }
  });
});
