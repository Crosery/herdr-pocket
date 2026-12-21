/**
 * Permanent P0 Regression & Real Headless Chrome Acceptance Suite (`v0.3.46-beta.2` Track 11):
 * Tea Circle Avatar Sync & Deduplication:
 * 1. Unit & security checks for `resolveTeaSelfAvatar` & `resolveSyncedTeaProtocolAvatarId`:
 *    - Built-in companions (all 6), custom uploaded PNG/WebP data URLs, Live2D DIY rigs & fallback
 *    - Strict rejection of XSS/unsafe URIs (`javascript:`, `data:text/html`, `data:image/svg+xml`, external URLs)
 *    - Demo init + live switching + `resetAndInitTeaHouse` follow assistant avatar without overwriting `displayName`
 *    - Peer avatars remain 100% backward-compatible
 * 2. Real Vite + Real Headless Chrome verification mounting real `<TeaHouseFullStage />`,
 *    `<TeaHouseSideCardPanel />`, `<TeaAccountEditor />`, and `<TeaHouseModals />`:
 *    - Tested across Light + Dark themes and Wide (`1280x800`) + Narrow (`640x760`) viewports
 *    - Verifies live avatar sync for built-in (`kuro-cat` -> `shiba-dev` -> `fox-architect`) & custom PNG data URL
 *    - Verifies ZERO redundant 6-animal radio grid in `<TeaAccountEditor />`
 *    - Verifies ZERO clipping, ZERO `elementFromPoint` occlusion, ZERO pink violations, ZERO console/page errors
 *    - Clean Chrome exit + `--mute-audio` + `maxRetries: 15` temp cleanup (zero `ENOTEMPTY` on back-to-back runs)
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import {
  TEA_DEFAULT_ACCOUNT_ID,
  TEA_PROFILE_AVATAR_IDS,
  computeTeaFingerprint,
  createDefaultLiveAvatarRig,
  deriveTeaIdentityId,
  generateTeaIdentityKeys,
  generateTeaVaultSyncKey,
  sealTeaDeviceVault,
  type LiveAvatarRigConfigV1,
} from "@herdr-pocket/protocol";
import { assistantStore, updateAssistantSettings } from "../src/lib/assistant.ts";
import {
  COMPANION_CHARACTER_IDS,
  DEFAULT_ASSISTANT_AVATAR_ID,
  addCustomAvatarImage,
  assistantAvatarStore,
  setAssistantAvatarId,
  setAssistantCustomName,
  setLiveAvatarDiyEnabled,
  setLiveAvatarRig,
} from "../src/lib/assistantAvatarStore.ts";
import { settingsStore } from "../src/lib/store.ts";
import {
  applyTeaVaultSyncKey,
  ensureTeaHouseStarted,
  resetAndInitTeaHouse,
  resolveSyncedTeaProtocolAvatarId,
  resolveTeaAnimatedAvatarSrc,
  resolveTeaAvatarSrc,
  resolveTeaSelfAvatar,
  stopTeaHouse,
  teaHouseStore,
  updateTeaProfile,
} from "../src/lib/teaHouse.ts";
import * as watchdog from "../../../scripts/verify/brand-hygiene-watchdog.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 25_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;
const TEMP_CLEANUP_MAX_RETRIES = 15;
const TEMP_CLEANUP_RETRY_DELAY_MS = 100;

/** Valid 1x1 solid PNG data URL so Chromium decodes a real bitmap (`naturalWidth === 1`). */
const VALID_CUSTOM_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const VIEWPORTS = [
  { label: "wide-1280x800", width: 1280, height: 800 },
  { label: "narrow-640x760", width: 640, height: 760 },
] as const;

const THEMES = ["light", "dark"] as const;

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to reserve ephemeral loopback port")));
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
          path.join(
            root,
            entry,
            "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
          ),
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

class HeadlessCdpSession {
  private proc: ChildProcess;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  public readonly pageErrors: string[] = [];
  public readonly consoleErrors: string[] = [];

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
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
        const details = msg.params?.exceptionDetails as
          | { text?: string; exception?: { description?: string } }
          | undefined;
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

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-tea-av-sync-cdp-"));
    const isHeadlessShell = path.basename(bin).includes("headless-shell");
    const proc = spawn(
      bin,
      [
        isHeadlessShell ? "--headless" : "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        "--mute-audio",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--disable-extensions",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    try {
      const port = await new Promise<number>((resolve, reject) => {
        let settled = false;
        let stderr = "";
        const finish = (err: Error | null, value?: number) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(poll);
          if (err) reject(err);
          else resolve(value!);
        };
        const timer = setTimeout(
          () => finish(new Error(`Timed out waiting for Chrome DevTools port (${stderr.slice(0, 300)})`)),
          CHROME_BOOT_TIMEOUT_MS,
        );
        const poll = setInterval(() => {
          const activePortFile = path.join(userDataDir, "DevToolsActivePort");
          if (!fs.existsSync(activePortFile)) return;
          const firstLine = fs.readFileSync(activePortFile, "utf8").split(/\r?\n/)[0]?.trim();
          const parsed = Number(firstLine);
          if (Number.isInteger(parsed) && parsed > 0) finish(null, parsed);
        }, CDP_POLL_INTERVAL_MS);
        proc.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
          if (m?.[1]) finish(null, Number(m[1]));
        });
        proc.on("error", (err) => finish(err));
        proc.on("exit", (code) => finish(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 400)}`)));
      });

      let pageWs: string | undefined;
      const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
      while (Date.now() < deadline) {
        try {
          const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, {
            signal: AbortSignal.timeout(CDP_STEP_TIMEOUT_MS),
          });
          const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
          if (pageTarget?.webSocketDebuggerUrl) {
            pageWs = pageTarget.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry until DevTools endpoint answers
        }
        await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
      }
      assert.ok(pageWs, "no CDP page target available");

      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        const wsTimer = setTimeout(() => reject(new Error("CDP WebSocket timeout")), CDP_STEP_TIMEOUT_MS);
        ws.addEventListener(
          "open",
          () => {
            clearTimeout(wsTimer);
            resolve();
          },
          { once: true },
        );
        ws.addEventListener(
          "error",
          () => {
            clearTimeout(wsTimer);
            reject(new Error("CDP WebSocket error"));
          },
          { once: true },
        );
      });

      const session = new HeadlessCdpSession(proc, ws, userDataDir);
      await session.send("Page.enable");
      await session.send("Runtime.enable");
      await session.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      return session;
    } catch (err) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      try {
        fs.rmSync(userDataDir, {
          recursive: true,
          force: true,
          maxRetries: TEMP_CLEANUP_MAX_RETRIES,
          retryDelay: TEMP_CLEANUP_RETRY_DELAY_MS,
        });
      } catch {
        // ignore
      }
      throw err;
    }
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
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
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await this.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  }

  async setColorScheme(scheme: "light" | "dark"): Promise<void> {
    await this.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: scheme }],
    });
  }

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await this.waitUntil("document.readyState === 'complete'", "document readyState complete");
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime.evaluate exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text || "unknown"}`,
      );
    }
    return res.result?.value as T;
  }

  async waitUntil<T>(expression: string, label: string): Promise<T> {
    const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const value = await this.eval<T>(expression);
      if (value) return value;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    const diag = await this.eval<string>(
      `JSON.stringify({
        href: location.href,
        theme: document.documentElement.getAttribute("data-theme"),
        bodyText: (document.body?.innerText || "").slice(0, 500)
      })`,
    ).catch(() => "diag-failed");
    throw new Error(
      `Timed out waiting for: ${label} | diag=${diag} | pageErrors=${JSON.stringify(this.pageErrors)} | consoleErrors=${JSON.stringify(this.consoleErrors)}`,
    );
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    try {
      this.proc.stderr?.removeAllListeners();
      this.proc.stderr?.destroy();
      this.proc.stdout?.removeAllListeners();
      this.proc.stdout?.destroy();
    } catch {
      // ignore
    }
    const exitP = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) {
        resolve();
        return;
      }
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      t.unref?.();
      this.proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    try {
      this.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    await exitP;
    if (this.proc.exitCode === null) {
      const killP = new Promise<void>((resolve) => {
        const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
        t.unref?.();
        this.proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      await killP;
    }
    try {
      this.proc.unref?.();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(this.userDataDir, {
        recursive: true,
        force: true,
        maxRetries: TEMP_CLEANUP_MAX_RETRIES,
        retryDelay: TEMP_CLEANUP_RETRY_DELAY_MS,
      });
    } catch {
      // ignore
    }
  }
}

interface LayoutAuditResult {
  checkedControls: number;
  clipped: string[];
  occluded: string[];
  pinkViolations: string[];
}

function buildLayoutAuditScript(rootSelector: string): string {
  return `(() => {
    const root = document.querySelector(${JSON.stringify(rootSelector)});
    if (!root) return { checkedControls: 0, clipped: ["MISSING_ROOT:" + ${JSON.stringify(rootSelector)}], occluded: [], pinkViolations: [] };
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const clipped = [];
    const occluded = [];
    const pinkViolations = [];

    const pinkRgbRe = /rgb\\(\\s*(?:219,\\s*39,\\s*119|244,\\s*63,\\s*94|244,\\s*114,\\s*182|253,\\s*242,\\s*248)\\s*\\)|rgba\\(\\s*(?:219,\\s*39,\\s*119|244,\\s*63,\\s*94|244,\\s*114,\\s*182)/i;
    for (const el of [root, ...root.querySelectorAll("*")]) {
      if (!(el instanceof HTMLElement)) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const bgImg = cs.backgroundImage || "";
      const bgCol = cs.backgroundColor || "";
      if (/linear-gradient|conic-gradient/i.test(bgImg)) {
        pinkViolations.push((el.dataset?.testid || el.className || el.tagName) + " bgImg=" + bgImg.slice(0, 60));
      }
      if (pinkRgbRe.test(bgCol) || pinkRgbRe.test(bgImg)) {
        pinkViolations.push((el.dataset?.testid || el.className || el.tagName) + " pinkColor=" + bgCol);
      }
    }

    const rootRect = root.getBoundingClientRect();
    let checkedControls = 0;
    for (const el of root.querySelectorAll("button, a[href], input")) {
      if (!(el instanceof HTMLElement)) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      const scrollHost = el.closest(".tea-roster-col, .tea-side-thread-msgs, .tea-roster-list, .tea-chat-body");
      if (scrollHost && scrollHost !== el && root.contains(scrollHost)) {
        const sr = scrollHost.getBoundingClientRect();
        if (r.top < sr.top - 1 || r.bottom > sr.bottom + 1) continue;
      } else if (r.bottom <= rootRect.top + 1 || r.top >= rootRect.bottom - 1) {
        continue;
      }
      checkedControls += 1;
      const label = el.dataset?.testid || el.id || (el.textContent || "").trim().slice(0, 24) || el.tagName;
      if (r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1) {
        clipped.push(label + " rect=" + JSON.stringify({ l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), vw, vh }));
        continue;
      }
      const cx = Math.min(vw - 1, Math.max(0, r.left + r.width / 2));
      const cy = Math.min(vh - 1, Math.max(0, r.top + r.height / 2));
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || (hit !== el && !el.contains(hit) && !hit.contains(el))) {
        occluded.push(label + " hit=" + (hit ? (hit.getAttribute("data-testid") || hit.className || hit.tagName) : "null"));
      }
    }
    return { checkedControls, clipped, occluded, pinkViolations };
  })()`;
}

function resetAvatarStoreToDefault(): void {
  assistantAvatarStore.set({
    avatarId: DEFAULT_ASSISTANT_AVATAR_ID,
    lastBuiltInAvatarId: DEFAULT_ASSISTANT_AVATAR_ID,
    customName: "",
    customMotionPacks: {},
    customAvatars: [],
    liveAvatarDiyEnabled: false,
    liveAvatarRig: null,
    liveAvatarSnapshotDataUrl: null,
    liveAvatarCustomSourceDataUrl: null,
  });
}

describe("P0 Track 11: Tea Circle Avatar Live Sync & Deduplication (Desktop)", () => {
  test("1. resolveTeaSelfAvatar & resolveSyncedTeaProtocolAvatarId follow built-in, custom PNG, and Live2D DIY rigs while rejecting XSS payloads", () => {
    resetAvatarStoreToDefault();

    // Every single built-in companion resolves to its own asset (never locked to xiaoyang-color)
    for (const id of COMPANION_CHARACTER_IDS) {
      setAssistantAvatarId(id);
      const staticRes = resolveTeaSelfAvatar(assistantAvatarStore.get(), { animated: false });
      const animatedRes = resolveTeaSelfAvatar(assistantAvatarStore.get(), { animated: true });
      assert.equal(staticRes.sourceKind, "official");
      assert.equal(staticRes.avatarId, id);
      assert.equal(resolveSyncedTeaProtocolAvatarId(), id);
      if (id === DEFAULT_ASSISTANT_AVATAR_ID) {
        assert.ok(staticRes.src.includes("color-xiaoyang/default.webp"));
        assert.ok(animatedRes.src.includes("color-xiaoyang/working.webp"));
      } else {
        assert.ok(staticRes.src.includes(`avatars/${id}.webp`), `expected ${id} portrait, got ${staticRes.src}`);
        assert.equal(animatedRes.src, staticRes.src);
      }
    }

    // Custom uploaded PNG data URL is preserved for both static and animated self slots
    setAssistantAvatarId("kuro-cat");
    const added = addCustomAvatarImage(VALID_CUSTOM_PNG_DATA_URL);
    assert.ok(added);
    const customStatic = resolveTeaSelfAvatar(assistantAvatarStore.get(), { animated: false });
    const customAnim = resolveTeaSelfAvatar(assistantAvatarStore.get(), { animated: true });
    assert.equal(customStatic.sourceKind, "custom");
    assert.equal(customStatic.src, VALID_CUSTOM_PNG_DATA_URL);
    assert.equal(customAnim.src, VALID_CUSTOM_PNG_DATA_URL);
    // Protocol fallback preserves lastBuiltInAvatarId ("kuro-cat"), never hardcoding xiaoyang-color
    assert.equal(resolveSyncedTeaProtocolAvatarId(), "kuro-cat");

    // Adversarial injection check: tampered customAvatars / liveAvatarSnapshotDataUrl MUST be rejected
    for (const malicious of [
      "javascript:alert(1)",
      "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
      "data:image/svg+xml;base64,PHN2Zy8+",
      "https://evil.example/hijack.png",
    ]) {
      assistantAvatarStore.set((prev) => ({
        ...prev,
        avatarId: "custom:poisoned",
        customAvatars: [{ id: "custom:poisoned", dataUrl: malicious, createdAt: 1 }],
      }));
      const safe = resolveTeaSelfAvatar(assistantAvatarStore.get(), { animated: false });
      assert.equal(safe.sourceKind, "official");
      assert.equal(safe.avatarId, "kuro-cat");
      assert.equal(safe.src.includes("javascript:"), false);
      assert.equal(safe.src.includes("data:text/html"), false);
      assert.equal(safe.src.includes("svg"), false);
      assert.equal(safe.src.includes("evil.example"), false);
    }

    // Live2D DIY rig support + clean fallback to lastBuiltInAvatarId when disabled
    setAssistantAvatarId("fox-architect");
    const rig = createDefaultLiveAvatarRig("snow-fox");
    setLiveAvatarDiyEnabled(true);
    setLiveAvatarRig(rig, { activate: true, snapshotDataUrl: VALID_CUSTOM_PNG_DATA_URL });
    const liveSnap = resolveTeaSelfAvatar(assistantAvatarStore.get(), { animated: true });
    assert.equal(liveSnap.sourceKind, "live-diy");
    assert.equal(liveSnap.src, VALID_CUSTOM_PNG_DATA_URL);

    // Without snapshot -> falls back to pure-white preset preview
    setLiveAvatarRig(rig, { activate: true, snapshotDataUrl: null });
    const livePreview = resolveTeaSelfAvatar(assistantAvatarStore.get(), { animated: true });
    assert.equal(livePreview.sourceKind, "live-diy");
    assert.ok(livePreview.src.includes("live-rigs/snow-fox/preview.webp"));

    // Turning Live2D DIY OFF restores preserved lastBuiltInAvatarId ("fox-architect")
    setLiveAvatarDiyEnabled(false);
    const restored = resolveTeaSelfAvatar(assistantAvatarStore.get(), { animated: false });
    assert.equal(restored.sourceKind, "official");
    assert.equal(restored.avatarId, "fox-architect");
    assert.ok(restored.src.includes("avatars/fox-architect.webp"));

    // [P1-1] Path-traversal defense: untrusted liveAvatarRig.presetId MUST fall back to allowlisted cloud-lamb
    for (const traversalPreset of ["../../evil/path", "../etc/passwd", "foo/bar", "__proto__"]) {
      const poisonedRig = {
        ...rig,
        presetId: traversalPreset,
      } as unknown as LiveAvatarRigConfigV1;
      const safeLive = resolveTeaSelfAvatar({
        ...assistantAvatarStore.get(),
        avatarId: rig.id,
        liveAvatarDiyEnabled: true,
        liveAvatarRig: poisonedRig,
        liveAvatarSnapshotDataUrl: null,
        liveAvatarCustomSourceDataUrl: null,
      });
      assert.equal(safeLive.sourceKind, "live-diy");
      assert.ok(safeLive.src.includes("live-rigs/cloud-lamb/preview.webp"), `Expected safe fallback, got ${safeLive.src}`);
      assert.equal(safeLive.src.includes(".."), false);
      assert.equal(safeLive.src.includes("evil"), false);
    }

    // [P1-2] Pure snapshot isolation: explicit snapshot MUST NEVER read global store's lastBuiltInAvatarId
    resetAvatarStoreToDefault();
    assert.equal(assistantAvatarStore.get().lastBuiltInAvatarId, "xiaoyang-color");
    const pureSnapshot = {
      ...assistantAvatarStore.get(),
      avatarId: "live-rig:snow-fox",
      liveAvatarDiyEnabled: false,
      liveAvatarRig: null,
      lastBuiltInAvatarId: "shiba-dev",
    };
    assert.equal(resolveSyncedTeaProtocolAvatarId(pureSnapshot), "shiba-dev");
    const pureSelf = resolveTeaSelfAvatar(pureSnapshot, { animated: false });
    assert.equal(pureSelf.sourceKind, "official");
    assert.equal(pureSelf.avatarId, "shiba-dev");
    assert.ok(pureSelf.src.includes("avatars/shiba-dev.webp"));

    // Peer avatar rendering remains 100% backward-compatible for all protocol IDs & never leaks local custom/live-rig avatars
    setLiveAvatarDiyEnabled(true);
    setLiveAvatarRig(rig, { activate: true, snapshotDataUrl: VALID_CUSTOM_PNG_DATA_URL });
    const addedSelfCustom = addCustomAvatarImage(VALID_CUSTOM_PNG_DATA_URL);
    assert.ok(addedSelfCustom);
    for (const pid of TEA_PROFILE_AVATAR_IDS) {
      const peerSrc = resolveTeaAvatarSrc(pid);
      assert.ok(peerSrc.endsWith(".webp"), `Peer avatar ${pid} must resolve to .webp`);
      const peerAnim = resolveTeaAnimatedAvatarSrc(pid);
      assert.ok(peerAnim.endsWith(".webp"), `Peer animated avatar ${pid} must resolve to .webp`);
    }
    for (const untrustedPeerAvatar of [
      rig.id,
      addedSelfCustom.id,
      "javascript:alert(1)",
      "https://evil.example/peer.png",
    ]) {
      const peerSafe = resolveTeaAvatarSrc(untrustedPeerAvatar);
      assert.ok(peerSafe.endsWith(".webp"), `Untrusted peer avatar ${untrustedPeerAvatar} must fall back to built-in .webp`);
      assert.equal(peerSafe, resolveTeaAvatarSrc(DEFAULT_ASSISTANT_AVATAR_ID));
    }

    resetAvatarStoreToDefault();
  });

  test("2. Demo init, live assistant avatar switch, and resetAndInitTeaHouse sync avatarId while preserving displayName", async () => {
    resetAvatarStoreToDefault();
    stopTeaHouse();
    settingsStore.set({ server: "demo://local", deviceId: "desktop-t11-sync" });
    setAssistantAvatarId("kuro-cat");

    await updateAssistantSettings({ teaHouseEnabled: true });
    const eng = await ensureTeaHouseStarted();
    assert.ok(eng);
    assert.equal(teaHouseStore.get().identity?.avatarId, "kuro-cat");

    await updateTeaProfile({ displayName: "自定义茶客名" });
    assert.equal(teaHouseStore.get().identity?.displayName, "自定义茶客名");

    // Switching built-in assistant avatar follows live in Tea House without touching displayName
    setAssistantAvatarId("shiba-dev");
    for (let i = 0; i < 40; i += 1) {
      if (teaHouseStore.get().identity?.avatarId === "shiba-dev") break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(teaHouseStore.get().identity?.avatarId, "shiba-dev");
    assert.equal(teaHouseStore.get().identity?.displayName, "自定义茶客名");

    // Changing assistant customName MUST NOT overwrite Tea House displayName
    setAssistantCustomName("新助理昵称");
    assert.equal(teaHouseStore.get().identity?.displayName, "自定义茶客名");

    // One-click reset & re-init inherits the active assistant avatar ("panda-ops"), not xiaoyang-color
    setAssistantAvatarId("panda-ops");
    const reinitIdentity = await resetAndInitTeaHouse();
    assert.equal(reinitIdentity.avatarId, "panda-ops");

    await updateAssistantSettings({ teaHouseEnabled: false });
    stopTeaHouse();
    resetAvatarStoreToDefault();
  });

  test("2b. Real Relay reconcile: pre-init assistant avatar & mid-init (!ready) switch sync to peers automatically while preserving explicit updateTeaProfile({ avatarId })", async () => {
    const origFetch = globalThis.fetch;
    const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
    const memStorage = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem: (k: string) => memStorage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          memStorage.set(k, v);
        },
        removeItem: (k: string) => {
          memStorage.delete(k);
        },
        clear: () => {
          memStorage.clear();
        },
      },
    });

    let storedIdentity: {
      identityId: string;
      accountId: string;
      displayName: string;
      avatarId?: string;
      signPublicKey: string;
      dhPublicKey: string;
      fingerprint: string;
      createdAt: number;
      updatedAt: number;
    } | null = null;
    let storedVault: Record<string, unknown> | null = null;
    const patchBodies: Array<Record<string, unknown>> = [];
    let holdIdentityRelease: (() => void) | null = null;
    let identityEnteredResolve: (() => void) | null = null;
    let failPatchWith500 = false;
    let ignorePatchAvatarMutation = false;
    let failResetWith500 = false;
    let resetRequestCount = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const jsonResp = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { "content-type": "application/json" },
        });

      if (url.includes("/v1/tea/vault") && method === "GET") {
        return jsonResp({
          vault: storedVault,
          identity: storedIdentity,
          hasSocialData: false,
          peerCount: 0,
          roomCount: 0,
          groupCount: 0,
          messageCount: 0,
          boundDeviceNames: storedIdentity ? ["QA Mac"] : [],
        });
      }
      if (url.includes("/v1/tea/vault") && method === "PUT") {
        storedVault = { ...body, updatedAt: Date.now() };
        return jsonResp({ vault: storedVault });
      }
      if (url.includes("/v1/tea/identity/reset") && method === "POST") {
        resetRequestCount += 1;
        if (failResetWith500) {
          return new Response(JSON.stringify({ error: { code: "internal", message: "reset failed" } }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        storedIdentity = null;
        storedVault = null;
        return jsonResp({ ok: true });
      }
      if (url.includes("/v1/tea/identity") && method === "POST") {
        if (identityEnteredResolve) {
          identityEnteredResolve();
          identityEnteredResolve = null;
        }
        if (holdIdentityRelease) {
          await new Promise<void>((resolve) => {
            const prevRelease = holdIdentityRelease;
            holdIdentityRelease = () => {
              prevRelease?.();
              resolve();
            };
          });
        }
        const signPublicKey = String(body.signPublicKey);
        const dhPublicKey = String(body.dhPublicKey);
        if (!storedIdentity) {
          // Simulate legacy Relay identity initially stuck on default `xiaoyang-color`
          storedIdentity = {
            identityId: deriveTeaIdentityId(signPublicKey, dhPublicKey),
            accountId: "default",
            displayName: "真中继茶友",
            avatarId: "xiaoyang-color",
            signPublicKey,
            dhPublicKey,
            fingerprint: computeTeaFingerprint(signPublicKey, dhPublicKey),
            createdAt: 1000,
            updatedAt: 1000,
          };
        }
        return jsonResp({ identity: storedIdentity, vault: storedVault });
      }
      if (url.includes("/v1/tea/identity") && method === "PATCH") {
        patchBodies.push(body);
        if (failPatchWith500) {
          return new Response(JSON.stringify({ error: { code: "internal", message: "boom" } }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        if (storedIdentity) {
          storedIdentity = {
            ...storedIdentity,
            ...(typeof body.displayName === "string" ? { displayName: body.displayName } : {}),
            ...(!ignorePatchAvatarMutation && typeof body.avatarId === "string"
              ? { avatarId: body.avatarId }
              : {}),
            updatedAt: Date.now(),
          };
        }
        return jsonResp({ identity: storedIdentity });
      }
      if (url.includes("/v1/tea/bootstrap") && method === "GET") {
        return jsonResp({ identity: storedIdentity, peers: [], rooms: [] });
      }
      return jsonResp({});
    }) as typeof fetch;

    try {
      // Case A: User switched assistant avatar to `fox-architect` BEFORE connecting to real Relay
      // whose stored identity still had legacy `xiaoyang-color` -> auto-syncs `fox-architect` once ready!
      resetAvatarStoreToDefault();
      stopTeaHouse();
      setAssistantAvatarId("fox-architect");
      settingsStore.set({
        server: "https://relay-avatar-reconcile.example.com",
        deviceId: "desktop-t11-reconcile-a",
        deviceName: "QA Mac",
      });
      assistantStore.set((prev) => ({
        ...prev,
        settings: { ...prev.settings, teaHouseEnabled: true },
      }));

      const engA = await ensureTeaHouseStarted();
      assert.ok(engA);
      for (let i = 0; i < 40; i += 1) {
        if (teaHouseStore.get().identity?.avatarId === "fox-architect") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(
        teaHouseStore.get().identity?.avatarId,
        "fox-architect",
        "Pre-init assistant avatar must reconcile to Relay upon becoming ready",
      );
      assert.equal(storedIdentity?.avatarId, "fox-architect");
      assert.ok(patchBodies.some((b) => b.avatarId === "fox-architect"));

      // Explicit updateTeaProfile({ avatarId }) stays protected from auto-overwrite even on re-entry/customName change
      const explicitRes = await updateTeaProfile({ avatarId: "panda-ops" });
      assert.equal(explicitRes.avatarId, "panda-ops");
      setAssistantCustomName("改名不影响显式覆盖");
      await ensureTeaHouseStarted();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(teaHouseStore.get().identity?.avatarId, "panda-ops");
      assert.equal(storedIdentity?.avatarId, "panda-ops");

      // Next active assistant avatar switch clears explicit override and syncs again
      setAssistantAvatarId("shiba-dev");
      for (let i = 0; i < 40; i += 1) {
        if (teaHouseStore.get().identity?.avatarId === "shiba-dev") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(teaHouseStore.get().identity?.avatarId, "shiba-dev");
      assert.equal(storedIdentity?.avatarId, "shiba-dev");

      // Case B: Switching assistant avatar to `kuro-cat` while `!ready` (mid-init) MUST catch up once ready!
      stopTeaHouse();
      storedIdentity = null;
      storedVault = null;
      patchBodies.length = 0;
      memStorage.clear();
      setAssistantAvatarId("xiaoyang-color");
      settingsStore.set({
        server: "https://relay-avatar-reconcile-b.example.com",
        deviceId: "desktop-t11-reconcile-b",
        deviceName: "QA Mac",
      });

      const identityEntered = new Promise<void>((resolve) => {
        identityEnteredResolve = resolve;
      });
      holdIdentityRelease = () => {};
      const initPromise = ensureTeaHouseStarted();
      await identityEntered;

      // Engine is strictly `!ready` mid-init before POST /v1/tea/identity resolves: switch assistant avatar to `kuro-cat`!
      assert.equal(teaHouseStore.get().ready, false, "Engine must still be !ready when switching mid-init");
      setAssistantAvatarId("kuro-cat");
      assert.equal(patchBodies.length, 0, "Must not dispatch PATCH while engine is !ready");
      holdIdentityRelease?.();
      holdIdentityRelease = null;
      await initPromise;

      for (let i = 0; i < 40; i += 1) {
        if (teaHouseStore.get().identity?.avatarId === "kuro-cat") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(
        teaHouseStore.get().identity?.avatarId,
        "kuro-cat",
        "Avatar switch during !ready must reconcile to Relay immediately after init completes",
      );
      assert.equal(storedIdentity?.avatarId, "kuro-cat");

      // Case C: `vaultLocked -> unlock` reconciles current assistant avatar (`shiba-dev`) once unlocked
      stopTeaHouse();
      patchBodies.length = 0;
      memStorage.clear();
      const lockedKeys = generateTeaIdentityKeys();
      const realSyncKey = generateTeaVaultSyncKey();
      const sealedVault = await sealTeaDeviceVault(realSyncKey, TEA_DEFAULT_ACCOUNT_ID, lockedKeys, 1);
      storedVault = {
        accountId: TEA_DEFAULT_ACCOUNT_ID,
        ...sealedVault,
        updatedAt: Date.now(),
      };
      storedIdentity = {
        identityId: lockedKeys.identityId,
        accountId: TEA_DEFAULT_ACCOUNT_ID,
        displayName: "原设备茶友",
        avatarId: "xiaoyang-color",
        signPublicKey: lockedKeys.signPublicKey,
        dhPublicKey: lockedKeys.dhPublicKey,
        fingerprint: lockedKeys.fingerprint,
        createdAt: 1000,
        updatedAt: 1000,
      };
      setAssistantAvatarId("shiba-dev");
      settingsStore.set({
        server: "https://relay-avatar-reconcile-c.example.com",
        deviceId: "desktop-t11-reconcile-c",
        deviceName: "QA Mac",
      });

      await assert.rejects(() => ensureTeaHouseStarted());
      assert.equal(teaHouseStore.get().vaultLocked, true);
      assert.equal(patchBodies.length, 0, "Locked vault must not dispatch PATCH before unlock");

      await applyTeaVaultSyncKey(realSyncKey);
      for (let i = 0; i < 40; i += 1) {
        if (teaHouseStore.get().identity?.avatarId === "shiba-dev") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(teaHouseStore.get().vaultLocked, false);
      assert.equal(teaHouseStore.get().identity?.avatarId, "shiba-dev");
      assert.equal(storedIdentity?.avatarId, "shiba-dev");

      // Case D: HTTP 500 on PATCH MUST NOT trigger an infinite retry loop; recovers on next avatar switch
      patchBodies.length = 0;
      failPatchWith500 = true;
      setAssistantAvatarId("fox-architect");
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        patchBodies.length,
        1,
        `Relay HTTP 500 must be bounded to exactly 1 PATCH attempt (zero retry storm), saw ${patchBodies.length}`,
      );

      failPatchWith500 = false;
      setAssistantAvatarId("panda-ops");
      for (let i = 0; i < 40; i += 1) {
        if (teaHouseStore.get().identity?.avatarId === "panda-ops") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(teaHouseStore.get().identity?.avatarId, "panda-ops");
      assert.equal(storedIdentity?.avatarId, "panda-ops");

      // Case E [P0-R2]: Legacy/stale Relay returns HTTP 200 on PATCH without updating avatarId ->
      // MUST send strictly 1 PATCH (zero infinite recursive PATCH storm, including on subsequent snapshots),
      // and MUST recover cleanly when user switches to a different built-in avatar.
      patchBodies.length = 0;
      ignorePatchAvatarMutation = true;
      setAssistantAvatarId("kuro-cat");
      await new Promise((r) => setTimeout(r, 120));
      const engAfterStale = await ensureTeaHouseStarted();
      assert.ok(engAfterStale);
      await engAfterStale.syncAll();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(
        patchBodies.length,
        1,
        `Stale HTTP 200 PATCH returning unchanged avatarId must be bounded to strictly 1 PATCH, saw ${patchBodies.length}`,
      );
      assert.equal(teaHouseStore.get().identity?.avatarId, "panda-ops");

      ignorePatchAvatarMutation = false;
      setAssistantAvatarId("shiba-dev");
      for (let i = 0; i < 40; i += 1) {
        if (teaHouseStore.get().identity?.avatarId === "shiba-dev") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(teaHouseStore.get().identity?.avatarId, "shiba-dev");
      assert.equal(storedIdentity?.avatarId, "shiba-dev");

      // Case F: Failed resetAndInitTeaHouse() MUST NOT prematurely clear explicitAvatarOverride
      const overridden = await updateTeaProfile({ avatarId: "fox-architect" });
      assert.equal(overridden.avatarId, "fox-architect");
      patchBodies.length = 0;
      resetRequestCount = 0;
      failResetWith500 = true;
      await assert.rejects(() => resetAndInitTeaHouse());
      failResetWith500 = false;
      assert.equal(resetRequestCount, 1, "POST /v1/tea/identity/reset must have been attempted once");
      await engAfterStale.syncAll();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(
        patchBodies.length,
        0,
        "Failed resetAndInitTeaHouse() must preserve explicitAvatarOverride without triggering auto-PATCH",
      );
      assert.equal(teaHouseStore.get().identity?.avatarId, "fox-architect");
      assert.equal(storedIdentity?.avatarId, "fox-architect");
    } finally {
      stopTeaHouse();
      assistantStore.set((prev) => ({
        ...prev,
        settings: { ...prev.settings, teaHouseEnabled: false },
      }));
      resetAvatarStoreToDefault();
      globalThis.fetch = origFetch;
      if (origLocalStorage === undefined) {
        delete (globalThis as Record<string, unknown>).localStorage;
      } else {
        Object.defineProperty(globalThis, "localStorage", {
          configurable: true,
          writable: true,
          value: origLocalStorage,
        });
      }
    }
  });

  test("3. Non-UI module & stylesheet guardrails: dead 6-grid CSS removed, zero :has(), zero emojis, zero brand leaks", () => {
    const libSrc = fs.readFileSync(path.join(DESKTOP_ROOT, "src/lib/teaHouse.ts"), "utf8");
    const cssSrc = fs.readFileSync(path.join(DESKTOP_ROOT, "src/styles/tea-house.css"), "utf8");

    // Dead 6-animal picker CSS rules removed, zero :has()
    assert.equal(cssSrc.includes(".tea-avatar-grid"), false);
    assert.equal(cssSrc.includes(".tea-avatar-pick"), false);
    assert.equal(cssSrc.includes(":has("), false);

    for (const [rel, src] of [
      ["apps/desktop/src/lib/teaHouse.ts", libSrc],
      ["apps/desktop/src/styles/tea-house.css", cssSrc],
    ] as const) {
      assert.deepEqual(watchdog.scanBrandText(rel, src), [], `Brand leak in ${rel}`);
      assert.equal(/\p{Extended_Pictographic}/u.test(src), false, `Forbidden emoji in ${rel}`);
    }
  });

  test("4. Real Vite + Headless Chrome: mounted <TeaHouseFullStage /> & <TeaHouseSideCardPanel /> & <TeaAccountEditor /> sync built-in + custom PNG avatars across Light/Dark & 1280x800/640x760 with 0 6-animal grid, 0 clip, 0 occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-tea-av-sync-"));
    const harnessHtmlPath = "/__p0_tea_avatar_sync_harness__.html";
    const harnessTsxPath = "/__p0_tea_avatar_sync_harness__.tsx";
    const harnessResolvedId = path.join(DESKTOP_ROOT, "__p0_tea_avatar_sync_harness__.tsx");

    const harnessTsxSource = `
      import React, { useEffect, useState } from "react";
      import { createRoot } from "react-dom/client";
      import "/src/styles/app.css";
      import "/src/styles/tea-house.css";
      import { ToastProvider } from "/src/components/PocketUI.tsx";
      import {
        TeaHouseFullStage,
        TeaHouseModals,
        TeaHouseSideCardPanel,
      } from "/src/components/TeaHouseSurface.tsx";
      import { updateAssistantSettings } from "/src/lib/assistant.ts";
      import {
        addCustomAvatarImage,
        assistantAvatarStore,
        setAssistantAvatarId,
        setLiveAvatarDiyEnabled,
        setLiveAvatarRig,
      } from "/src/lib/assistantAvatarStore.ts";
      import { settingsStore } from "/src/lib/store.ts";
      import {
        closeTeaInviteModal,
        dismissPendingTeaInvite,
        ensureTeaHouseStarted,
        openTeaInviteModal,
        selectTeaFullRoom,
        sendTeaMessage,
        teaHouseStore,
        triggerDemoIncomingTeaInvite,
      } from "/src/lib/teaHouse.ts";

      function HarnessApp() {
        const [surface, setSurface] = useState<"full" | "side">("full");
        const [booted, setBooted] = useState(false);

        useEffect(() => {
          let active = true;
          (async () => {
            settingsStore.set({
              server: "demo://local",
              deviceId: "qa-tea-avatar-sync",
              deviceName: "QA Mac",
            });
            setAssistantAvatarId("kuro-cat");
            await updateAssistantSettings({ teaHouseEnabled: true });
            await ensureTeaHouseStarted();
            if (active) setBooted(true);
          })();

          (window as unknown as Record<string, unknown>).__teaAvatarSyncQa = {
            setSurface: (next: "full" | "side") => setSurface(next),
            setTheme: (theme: "light" | "dark") => {
              document.documentElement.setAttribute("data-theme", theme);
            },
            setAssistantAvatarId,
            addCustomAvatarImage,
            setLiveAvatarDiyEnabled,
            setLiveAvatarRig,
            openTeaInviteModal,
            closeTeaInviteModal,
            triggerDemoIncomingTeaInvite,
            dismissPendingTeaInvite,
            sendSelfDemoMsg: async (text: string) => {
              const st = teaHouseStore.get();
              const room =
                st.rooms.find((r) => r.id === st.activeRoomId) ??
                st.rooms.find((r) => r.kind === "dm") ??
                st.rooms[0];
              if (!room) throw new Error("No Tea room available");
              selectTeaFullRoom(room.id);
              return sendTeaMessage(room.id, text);
            },
            getAvatarState: () => ({
              assistantAvatarId: assistantAvatarStore.get().avatarId,
              teaIdentityAvatarId: teaHouseStore.get().identity?.avatarId ?? null,
            }),
          };

          return () => {
            active = false;
          };
        }, []);

        if (!booted) {
          return <div data-testid="qa-harness-booting">booting</div>;
        }

        return (
          <ToastProvider>
            <div
              data-testid="qa-tea-host"
              style={{
                width: "100vw",
                height: "100vh",
                display: "flex",
                background: "var(--page)",
                overflow: "hidden",
              }}
            >
              {surface === "full" ? (
                <TeaHouseFullStage onShrinkToSideCard={() => setSurface("side")} />
              ) : (
                <div
                  style={{
                    flex: 1,
                    display: "flex",
                    justifyContent: "flex-end",
                    padding: 12,
                    minHeight: 0,
                  }}
                >
                  <div
                    id="assistant-profile"
                    className="v3-dot-card is-tea-side"
                    style={{ height: "100%", display: "flex", flexDirection: "column" }}
                  >
                    <TeaHouseSideCardPanel onExpandFull={() => setSurface("full")} />
                  </div>
                </div>
              )}
              <TeaHouseModals />
            </div>
          </ToastProvider>
        );
      }

      createRoot(document.getElementById("root")!).render(<HarnessApp />);
    `;

    let vite: ViteDevServer | null = null;
    let browser: HeadlessCdpSession | null = null;

    t.after(async () => {
      await browser?.close();
      await vite?.close();
      fs.rmSync(viteCacheDir, {
        recursive: true,
        force: true,
        maxRetries: TEMP_CLEANUP_MAX_RETRIES,
        retryDelay: TEMP_CLEANUP_RETRY_DELAY_MS,
      });
    });

    const port = await reserveLoopbackPort();
    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      server: { host: "127.0.0.1", port, strictPort: true },
      logLevel: "silent",
      plugins: [
        {
          name: "p0-tea-avatar-sync-harness",
          resolveId(id) {
            if (id === harnessTsxPath) return harnessResolvedId;
            return null;
          },
          load(id) {
            if (id === harnessResolvedId) return harnessTsxSource;
            return null;
          },
          configureServer(server) {
            server.middlewares.use((req, res, next) => {
              if (req.url === harnessHtmlPath) {
                const rawHtml = `<!doctype html><html data-theme="light"><head><meta charset="utf-8" /></head><body style="margin:0"><div id="root"></div><script type="module" src="${harnessTsxPath}"></script></body></html>`;
                server
                  .transformIndexHtml(req.url, rawHtml)
                  .then((transformed) => {
                    res.statusCode = 200;
                    res.setHeader("content-type", "text/html; charset=utf-8");
                    res.end(transformed);
                  })
                  .catch(next);
                return;
              }
              next();
            });
          },
        },
      ],
    });
    await vite.listen();

    browser = await HeadlessCdpSession.launch(chromeBin);
    await browser.setViewport(1280, 800);
    await browser.navigate(`http://127.0.0.1:${port}${harnessHtmlPath}`);

    await browser.waitUntil<boolean>(
      `Boolean(document.querySelector('[data-testid="tea-full-stage"] [data-testid="tea-full-self-avatar-btn"] img'))`,
      "Real Vite <TeaHouseFullStage /> mounted",
    );

    for (const theme of THEMES) {
      await browser.setColorScheme(theme);
      await browser.eval(`window.__teaAvatarSyncQa.setTheme(${JSON.stringify(theme)})`);

      for (const vp of VIEWPORTS) {
        const tag = `[${theme}][${vp.label}]`;
        await browser.setViewport(vp.width, vp.height);

        // 1. Built-in avatar kuro-cat (NOT hardcoded xiaoyang-color!)
        await browser.eval(`window.__teaAvatarSyncQa.setSurface("full"); window.__teaAvatarSyncQa.setAssistantAvatarId("kuro-cat");`);
        await browser.waitUntil<boolean>(
          `(() => {
            const img = document.querySelector('[data-testid="tea-full-self-avatar-btn"] img');
            return img instanceof HTMLImageElement && img.src.includes("kuro-cat.webp") && img.complete && img.naturalWidth > 0;
          })()`,
          `${tag} full-stage self avatar synced to kuro-cat`,
        );

        // 2. Open Profile Editor -> assert ZERO 6-animal radio grid, synced preview displays kuro-cat
        await browser.waitUntil<boolean>(
          `(() => {
            if (document.querySelector('[data-testid="tea-account-editor"]')) return true;
            const btn = document.querySelector('[data-testid="tea-full-edit-profile-btn"]');
            if (btn instanceof HTMLElement) btn.click();
            return Boolean(document.querySelector('[data-testid="tea-account-editor"]'));
          })()`,
          `${tag} open TeaAccountEditor in full stage`,
        );

        const editorDedup = await browser.eval<{
          legacyGridCount: number;
          radioCount: number;
          syncedRowPresent: boolean;
          syncedTitle: string;
          syncedImgSrc: string;
          syncedImgLoaded: boolean;
          syncedAvatarId: string;
        }>(`(() => {
          const editor = document.querySelector('[data-testid="tea-account-editor"]');
          const img = editor?.querySelector('[data-testid="tea-profile-avatar-synced-img"]');
          return {
            legacyGridCount: document.querySelectorAll('[data-testid="tea-profile-avatar-grid"], [data-testid^="tea-profile-avatar-xiaoyang"], [data-testid^="tea-profile-avatar-kuro"], [data-testid^="tea-profile-avatar-shiba"], [data-testid^="tea-profile-avatar-fox"], [data-testid^="tea-profile-avatar-panda"]').length,
            radioCount: editor ? editor.querySelectorAll('[role="radio"], [role="radiogroup"]').length : -1,
            syncedRowPresent: Boolean(editor?.querySelector('[data-testid="tea-profile-avatar-synced"]')),
            syncedTitle: editor?.querySelector('.tea-avatar-sync-title')?.textContent?.trim() || "",
            syncedImgSrc: img instanceof HTMLImageElement ? img.src : "",
            syncedImgLoaded: img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0,
            syncedAvatarId: img?.getAttribute("data-avatar-id") || "",
          };
        })()`);

        assert.equal(editorDedup.legacyGridCount, 0, `${tag} Must render ZERO redundant 6-animal avatar grid controls`);
        assert.equal(editorDedup.radioCount, 0, `${tag} Must render ZERO radio/radiogroup avatar re-pickers`);
        assert.equal(editorDedup.syncedRowPresent, true, `${tag} Must render synced assistant avatar row`);
        assert.equal(editorDedup.syncedTitle, "已自动同步你的私人助理头像");
        assert.ok(editorDedup.syncedImgSrc.includes("kuro-cat.webp"), `${tag} synced preview must show kuro-cat`);
        assert.equal(editorDedup.syncedImgLoaded, true, `${tag} synced preview img must decode cleanly`);
        assert.equal(editorDedup.syncedAvatarId, "kuro-cat");

        // Brand-hygiene & zero-emoji audit on REAL rendered DOM copy
        const fullRenderedText = await browser.eval<string>(
          `document.querySelector('[data-testid="tea-full-stage"]')?.innerText || ""`,
        );
        assert.equal(/\p{Extended_Pictographic}/u.test(fullRenderedText), false, `${tag} rendered full stage must contain zero emojis`);
        assert.deepEqual(
          watchdog.scanBrandText(`rendered-tea-full-stage-${theme}-${vp.label}`, fullRenderedText),
          [],
          `${tag} rendered full stage must contain zero forbidden brand mentions`,
        );

        // Layout + occlusion + monochrome audit while editor is open
        const fullWithEditorAudit = await browser.eval<LayoutAuditResult>(
          buildLayoutAuditScript('[data-testid="tea-full-stage"]'),
        );
        assert.ok(fullWithEditorAudit.checkedControls >= 5, `${tag} expected >= 5 visible interactive controls`);
        assert.deepEqual(fullWithEditorAudit.clipped, [], `${tag} full+editor clipped: ${JSON.stringify(fullWithEditorAudit.clipped)}`);
        assert.deepEqual(fullWithEditorAudit.occluded, [], `${tag} full+editor occluded: ${JSON.stringify(fullWithEditorAudit.occluded)}`);
        assert.deepEqual(fullWithEditorAudit.pinkViolations, [], `${tag} full+editor pink: ${JSON.stringify(fullWithEditorAudit.pinkViolations)}`);

        // 3. Switch to another built-in avatar (`shiba-dev`) -> both self-card AND editor preview update live
        await browser.eval(`window.__teaAvatarSyncQa.setAssistantAvatarId("shiba-dev")`);
        await browser.waitUntil<boolean>(
          `(() => {
            const cardImg = document.querySelector('[data-testid="tea-full-self-avatar-btn"] img');
            const editImg = document.querySelector('[data-testid="tea-profile-avatar-synced-img"]');
            return (
              cardImg instanceof HTMLImageElement && cardImg.src.includes("shiba-dev.webp") && cardImg.complete && cardImg.naturalWidth > 0 &&
              editImg instanceof HTMLImageElement && editImg.src.includes("shiba-dev.webp") && editImg.complete && editImg.naturalWidth > 0
            );
          })()`,
          `${tag} live switch to shiba-dev reflects in self-card & editor`,
        );

        // Close editor before opening modals
        await browser.eval(`document.querySelector('[data-testid="tea-full-edit-profile-btn"]').click()`);
        await browser.waitUntil<boolean>(
          `!document.querySelector('[data-testid="tea-account-editor"]')`,
          `${tag} editor collapsed cleanly`,
        );

        // 4. Invite Modal & Friend Confirm Card reflect synced shiba-dev (while peer keeps peer's own avatar)
        await browser.eval(`window.__teaAvatarSyncQa.openTeaInviteModal("dm")`);
        await browser.waitUntil<boolean>(
          `(() => {
            const img = document.querySelector('[data-testid="tea-invite-avatar-pulse-btn"] img');
            return img instanceof HTMLImageElement && img.src.includes("shiba-dev.webp") && img.complete && img.naturalWidth > 0;
          })()`,
          `${tag} invite modal hero avatar synced to shiba-dev`,
        );
        await browser.eval(`window.__teaAvatarSyncQa.closeTeaInviteModal()`);
        await browser.waitUntil<boolean>(
          `!document.querySelector('[data-testid="tea-invite-modal"]')`,
          `${tag} invite modal closed`,
        );

        await browser.eval(`window.__teaAvatarSyncQa.triggerDemoIncomingTeaInvite()`);
        await browser.waitUntil<boolean>(
          `(() => {
            const selfImg = document.querySelector('[data-testid="tea-confirm-invite-modal"] .tea-friend-av-ring.is-self img');
            const peerImg = document.querySelector('[data-testid="tea-confirm-invite-modal"] .tea-friend-av-ring:not(.is-self) img');
            return (
              selfImg instanceof HTMLImageElement && selfImg.src.includes("shiba-dev.webp") && selfImg.complete && selfImg.naturalWidth > 0 &&
              peerImg instanceof HTMLImageElement && !peerImg.src.includes("shiba-dev.webp") && peerImg.complete && peerImg.naturalWidth > 0
            );
          })()`,
          `${tag} friend confirm card keeps peer avatar intact while syncing self avatar`,
        );
        await browser.eval(`window.__teaAvatarSyncQa.dismissPendingTeaInvite()`);
        await browser.waitUntil<boolean>(
          `!document.querySelector('[data-testid="tea-confirm-invite-modal"]')`,
          `${tag} confirm modal dismissed`,
        );

        // 5. Switch to Custom Uploaded PNG -> self-card + editor + sent self message bubble all render custom PNG!
        await browser.eval(`window.__teaAvatarSyncQa.addCustomAvatarImage(${JSON.stringify(VALID_CUSTOM_PNG_DATA_URL)})`);
        await browser.waitUntil<boolean>(
          `(() => {
            const img = document.querySelector('[data-testid="tea-full-self-avatar-btn"] img');
            return (
              img instanceof HTMLImageElement &&
              img.src === ${JSON.stringify(VALID_CUSTOM_PNG_DATA_URL)} &&
              img.getAttribute("data-avatar-kind") === "custom" &&
              img.complete &&
              img.naturalWidth > 0
            );
          })()`,
          `${tag} custom PNG avatar synced immediately in full-stage self-card`,
        );

        await browser.eval(`window.__teaAvatarSyncQa.sendSelfDemoMsg(${JSON.stringify(`自定义头像验收-${theme}-${vp.label}`)})`);
        await browser.waitUntil<boolean>(
          `(() => {
            const imgs = [...document.querySelectorAll('[data-testid="tea-message-row"].is-self img.tea-msg-av')];
            const last = imgs[imgs.length - 1];
            return last instanceof HTMLImageElement && last.src === ${JSON.stringify(VALID_CUSTOM_PNG_DATA_URL)} && last.complete && last.naturalWidth > 0;
          })()`,
          `${tag} self message row uses live custom PNG avatar`,
        );

        // 6. Side Companion Panel (396px): verify custom PNG + switch to fox-architect + 0 6-animal grid + 0 clip/occlusion
        await browser.eval(`window.__teaAvatarSyncQa.setSurface("side")`);
        await browser.waitUntil<boolean>(
          `(() => {
            const img = document.querySelector('[data-testid="tea-self-avatar-pulse-btn"] img');
            return img instanceof HTMLImageElement && img.src === ${JSON.stringify(VALID_CUSTOM_PNG_DATA_URL)} && img.complete && img.naturalWidth > 0;
          })()`,
          `${tag} side panel self-bar shows custom PNG avatar`,
        );

        await browser.eval(`document.querySelector('[data-testid="tea-account-edit-btn"]').click()`);
        await browser.waitUntil<boolean>(
          `(() => {
            const img = document.querySelector('[data-testid="tea-side-panel"] [data-testid="tea-profile-avatar-synced-img"]');
            return img instanceof HTMLImageElement && img.src === ${JSON.stringify(VALID_CUSTOM_PNG_DATA_URL)} && img.complete && img.naturalWidth > 0;
          })()`,
          `${tag} side panel editor shows synced custom PNG avatar`,
        );

        const sideRadioCount = await browser.eval<number>(
          `document.querySelectorAll('[data-testid="tea-side-panel"] [data-testid="tea-profile-avatar-grid"], [data-testid="tea-side-panel"] [role="radio"], [data-testid="tea-side-panel"] [role="radiogroup"]').length`,
        );
        assert.equal(sideRadioCount, 0, `${tag} side panel editor must have ZERO 6-animal radio controls`);

        await browser.eval(`window.__teaAvatarSyncQa.setAssistantAvatarId("fox-architect")`);
        await browser.waitUntil<boolean>(
          `(() => {
            const selfImg = document.querySelector('[data-testid="tea-self-avatar-pulse-btn"] img');
            const editImg = document.querySelector('[data-testid="tea-side-panel"] [data-testid="tea-profile-avatar-synced-img"]');
            return (
              selfImg instanceof HTMLImageElement && selfImg.src.includes("fox-architect.webp") && selfImg.complete && selfImg.naturalWidth > 0 &&
              editImg instanceof HTMLImageElement && editImg.src.includes("fox-architect.webp") && editImg.complete && editImg.naturalWidth > 0
            );
          })()`,
          `${tag} side panel self-bar & editor follow live switch to fox-architect`,
        );

        const sideAudit = await browser.eval<LayoutAuditResult>(
          buildLayoutAuditScript('[data-testid="tea-side-panel"]'),
        );
        assert.ok(sideAudit.checkedControls >= 4, `${tag} expected >= 4 visible controls in side panel`);
        assert.deepEqual(sideAudit.clipped, [], `${tag} side panel clipped: ${JSON.stringify(sideAudit.clipped)}`);
        assert.deepEqual(sideAudit.occluded, [], `${tag} side panel occluded: ${JSON.stringify(sideAudit.occluded)}`);
        assert.deepEqual(sideAudit.pinkViolations, [], `${tag} side panel pink: ${JSON.stringify(sideAudit.pinkViolations)}`);
      }
    }

    assert.deepEqual(browser.pageErrors, [], `Zero uncaught page errors allowed: ${JSON.stringify(browser.pageErrors)}`);
    assert.deepEqual(browser.consoleErrors, [], `Zero console errors allowed: ${JSON.stringify(browser.consoleErrors)}`);
  });
});
