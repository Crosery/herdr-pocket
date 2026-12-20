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
  captureComposerSelectionSnapshot,
  computeCaretAfterTokenRemoval,
  extractClipboardDataFiles,
  isEditablePasteTarget,
  isScopedPanePasteEligible,
  refreshComposerSelectionSnapshot,
  resolveDeferredInsertionSelection,
  shouldRecoverResetCaret,
  shouldRestoreComposerFocus,
  tryHandleAssistantNativeClipboardPaste,
} from "../src/lib/chatPasteBridge.ts";
import {
  insertAttachmentPlaceholders,
  removeAttachmentPlaceholder,
} from "../src/lib/chatImages.ts";
import {
  MIN_TEXTAREA_PX,
  resizeComposerTextarea,
} from "../src/lib/composerKeys.ts";
import { shouldProbeNativeClipboardForPaste } from "../src/lib/finderDrop.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");
const STYLES_DIR = path.resolve(DESKTOP_ROOT, "src/styles");

/** Bounded startup / DOM readiness timeouts for headless Chromium CDP verification. */
const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 15_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;

/** Deterministic PRNG for seeded property-based testing (Mulberry32). */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to resolve ephemeral loopback port")));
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
  const pwCacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ].filter((p): p is string => Boolean(p));

  for (const root of pwCacheRoots) {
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
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(details?.exception?.description || details?.text || "Uncaught page exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params.args)
          ? (msg.params.args as Array<{ value?: unknown; description?: string }>)
              .map((a) => String(a.value ?? a.description ?? ""))
              .join(" ")
          : "console.error";
        // Open-source headless Chromium on Linux CI lacks proprietary H.264 codecs; avatar <video>
        // intentionally falls back to animated WebP on error. Keep all other console errors fatal.
        if (args.trim() !== "[app.resource] failed to load <video>") {
          this.consoleErrors.push(args);
        }
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-paste-focus-cdp-"));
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
          () => finish(new Error(`Timed out waiting for headless Chrome DevTools port (${stderr.slice(0, 300)})`)),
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
        proc.on("exit", (code) => {
          finish(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 400)}`));
        });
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
          // wait for DevTools HTTP endpoint
        }
        await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
      }
      assert.ok(pageWs, "no CDP page target available");

      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        const wsTimer = setTimeout(() => reject(new Error("CDP WebSocket open timed out")), CDP_STEP_TIMEOUT_MS);
        ws.addEventListener("open", () => {
          clearTimeout(wsTimer);
          resolve();
        }, { once: true });
        ws.addEventListener("error", () => {
          clearTimeout(wsTimer);
          reject(new Error("CDP WebSocket open failed"));
        }, { once: true });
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
        fs.rmSync(userDataDir, { recursive: true, force: true });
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
  }

  async setHtml(html: string): Promise<void> {
    const tree = (await this.send("Page.getFrameTree")) as { frameTree: { frame: { id: string } } };
    await this.send("Page.setDocumentContent", {
      frameId: tree.frameTree.frame.id,
      html,
    });
    await this.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  }

  async navigate(url: string, initScript?: string): Promise<void> {
    let scriptId: string | null = null;
    if (initScript) {
      const added = (await this.send("Page.addScriptToEvaluateOnNewDocument", {
        source: initScript,
      })) as { identifier?: string };
      scriptId = added.identifier ?? null;
    }
    try {
      await this.send("Page.navigate", { url });
      await this.waitUntil("document.readyState === 'complete'", "page readyState complete");
    } finally {
      if (scriptId) {
        await this.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }).catch(() => {});
      }
    }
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
        textareas: document.querySelectorAll("textarea").length,
        agents: document.querySelectorAll(".v3-row.v3-agent").length,
        bodyText: (document.body?.innerText || "").slice(0, 400)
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
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

describe("Hotfix 2: Composer image-paste focus, caret preservation & CSS mirror alignment", () => {
  test("resizeComposerTextarea measures from minPx (never 0px) and preserves active selection", () => {
    const heightWrites: string[] = [];
    let currentHeight = `${MIN_TEXTAREA_PX}px`;
    let selStart = 12;
    let selEnd = 16;
    let selDir: "forward" | "backward" | "none" = "forward";
    let setSelectionCalls = 0;

    const fakeEl = {
      value: "hello [图片 #1] world\nsecond line",
      clientWidth: 480,
      clientHeight: MIN_TEXTAREA_PX,
      scrollHeight: 68,
      scrollTop: 0,
      scrollLeft: 0,
      get selectionStart() {
        return selStart;
      },
      get selectionEnd() {
        return selEnd;
      },
      get selectionDirection() {
        return selDir;
      },
      setSelectionRange(start: number, end: number, dir?: "forward" | "backward" | "none") {
        setSelectionCalls += 1;
        selStart = start;
        selEnd = end;
        if (dir) selDir = dir;
      },
      style: {
        overflowY: "hidden",
        get height() {
          return currentHeight;
        },
        set height(next: string) {
          heightWrites.push(next);
          currentHeight = next;
          // Simulate a WebKit layout glitch that resets selection to 0 during height reflow.
          if (next === `${MIN_TEXTAREA_PX}px`) {
            selStart = 0;
            selEnd = 0;
          }
        },
      },
    } as unknown as HTMLTextAreaElement;

    const prevDocument = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = { activeElement: fakeEl };
    try {
      resizeComposerTextarea(fakeEl, false, { forceMeasure: true });
      assert.equal(heightWrites.includes("0px"), false, "resizeComposerTextarea must never collapse height to 0px");
      assert.equal(heightWrites[0], `${MIN_TEXTAREA_PX}px`, "measurement must reset to minPx");
      assert.equal(currentHeight, "68px");
      assert.equal(selStart, 12, "focused textarea selectionStart must be restored after reflow");
      assert.equal(selEnd, 16, "focused textarea selectionEnd must be restored after reflow");
      assert.equal(selDir, "forward", "focused textarea selectionDirection must be preserved");
      assert.equal(setSelectionCalls, 1);

      // When unfocused, resizeComposerTextarea must NOT touch setSelectionRange.
      const prevCalls = setSelectionCalls;
      (globalThis as Record<string, unknown>).document = { activeElement: {} };
      fakeEl.value = "hello [图片 #1] world\nsecond line\nthird line";
      resizeComposerTextarea(fakeEl, false, { forceMeasure: true });
      assert.equal(setSelectionCalls, prevCalls, "unfocused textarea must not call setSelectionRange");
    } finally {
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDocument;
    }
  });

  test("shouldRestoreComposerFocus & shouldRecoverResetCaret guard against focus stealing and caret yanking", () => {
    const ta = { tagName: "TEXTAREA" } as unknown as HTMLTextAreaElement;
    const body = { tagName: "BODY" } as unknown as Element;
    const docEl = { tagName: "HTML" } as unknown as Element;
    const otherInput = { tagName: "INPUT" } as unknown as Element;
    const modalBtn = { tagName: "BUTTON" } as unknown as Element;

    assert.equal(shouldRestoreComposerFocus(ta, ta, false, body, docEl), true);
    assert.equal(shouldRestoreComposerFocus(ta, body, true, body, docEl), true);
    assert.equal(shouldRestoreComposerFocus(ta, docEl, true, body, docEl), true);
    assert.equal(shouldRestoreComposerFocus(ta, null, true, body, docEl), true);

    // Must NEVER steal focus when user explicitly moved focus to another input/modal/button
    assert.equal(shouldRestoreComposerFocus(ta, otherInput, true, body, docEl), false);
    assert.equal(shouldRestoreComposerFocus(ta, modalBtn, true, body, docEl), false);
    assert.equal(shouldRestoreComposerFocus(ta, body, false, body, docEl), false);
    assert.equal(shouldRestoreComposerFocus(null, body, true, body, docEl), false);

    // rAF caret recovery triggers ONLY on silent reset to (0,0) when expectedCaret > 0 and user didn't navigate
    assert.equal(
      shouldRecoverResetCaret({
        isFocused: true,
        currentValue: "[图片 #1] ",
        expectedValue: "[图片 #1] ",
        selectionStart: 0,
        selectionEnd: 0,
        expectedCaret: 8,
        selectionEpoch: 4,
        expectedSelectionEpoch: 4,
      }),
      true,
    );
    // Intentional user arrow-key or click move to index 3 -> NEVER yank back
    assert.equal(
      shouldRecoverResetCaret({
        isFocused: true,
        currentValue: "hello [图片 #1] ",
        expectedValue: "hello [图片 #1] ",
        selectionStart: 3,
        selectionEnd: 3,
        expectedCaret: 14,
        selectionEpoch: 4,
        expectedSelectionEpoch: 4,
      }),
      false,
    );
    // Intentional Home / click to index 0 (epoch advanced) -> NEVER yank back
    assert.equal(
      shouldRecoverResetCaret({
        isFocused: true,
        currentValue: "hello [图片 #1] ",
        expectedValue: "hello [图片 #1] ",
        selectionStart: 0,
        selectionEnd: 0,
        expectedCaret: 14,
        selectionEpoch: 5,
        expectedSelectionEpoch: 4,
      }),
      false,
    );
    // User typed more characters before rAF -> NEVER yank back
    assert.equal(
      shouldRecoverResetCaret({
        isFocused: true,
        currentValue: "[图片 #1] abc",
        expectedValue: "[图片 #1] ",
        selectionStart: 0,
        selectionEnd: 0,
        expectedCaret: 8,
        selectionEpoch: 4,
        expectedSelectionEpoch: 4,
      }),
      false,
    );
    // Unfocused -> NEVER restore selection
    assert.equal(
      shouldRecoverResetCaret({
        isFocused: false,
        currentValue: "[图片 #1] ",
        expectedValue: "[图片 #1] ",
        selectionStart: 0,
        selectionEnd: 0,
        expectedCaret: 8,
        selectionEpoch: 4,
        expectedSelectionEpoch: 4,
      }),
      false,
    );
  });

  test("PBT (200 runs): resolveDeferredInsertionSelection & computeCaretAfterTokenRemoval keep caret monotonic and in-bounds", () => {
    const rng = createSeededRng(0x345b2_002);
    const words = ["hello", "世界", "debug", "stack", "分析图片", "123", "foo/bar"];

    for (let run = 0; run < 200; run += 1) {
      const baseParts = Array.from({ length: 1 + Math.floor(rng() * 5) }, () => words[Math.floor(rng() * words.length)]!);
      const base = baseParts.join(" ");
      const snapStart = Math.floor(rng() * (base.length + 1));
      const snapEnd = snapStart + Math.floor(rng() * (base.length - snapStart + 1));

      // Case 1: exact snapshot match
      const exact = resolveDeferredInsertionSelection({
        curInput: base,
        insertRange: { start: snapStart, end: snapEnd, snapshotValue: base, hadFocus: true },
        isFocused: true,
        selectionStart: 0,
        selectionEnd: 0,
        lastCaret: 0,
      });
      assert.deepEqual(exact, { start: snapStart, end: snapEnd });

      // Case 2: user typed during async paste while focused
      const typed = `${base} extra`;
      const liveCaret = Math.floor(rng() * (typed.length + 1));
      const interleaved = resolveDeferredInsertionSelection({
        curInput: typed,
        insertRange: { start: snapStart, end: snapEnd, snapshotValue: base, hadFocus: true },
        isFocused: true,
        selectionStart: liveCaret,
        selectionEnd: liveCaret,
        lastCaret: 0,
      });
      assert.deepEqual(interleaved, { start: liveCaret, end: liveCaret });

      // Case 3: rapid back-to-back paste with momentary focus loss to body -> uses lastCaret (never 0 when lastCaret > 0)
      const firstInsert = insertAttachmentPlaceholders(base, snapStart, snapEnd, ["[图片 #1]"]);
      const secondSel = resolveDeferredInsertionSelection({
        curInput: firstInsert.text,
        insertRange: { start: snapStart, end: snapEnd, snapshotValue: base, hadFocus: true },
        isFocused: false,
        selectionStart: 0,
        selectionEnd: 0,
        lastCaret: firstInsert.caret,
      });
      assert.deepEqual(secondSel, { start: firstInsert.caret, end: firstInsert.caret });
      assert.ok(secondSel.start >= 0 && secondSel.end <= firstInsert.text.length);

      // Case 4: removing the inserted token maps any caret/selection cleanly in-bounds
      const removedText = removeAttachmentPlaceholder(firstInsert.text, "[图片 #1]");
      const beforeCaret = Math.floor(rng() * (firstInsert.text.length + 1));
      const beforeEnd = beforeCaret + Math.floor(rng() * (firstInsert.text.length - beforeCaret + 1));
      const mapped = computeCaretAfterTokenRemoval(
        firstInsert.text,
        removedText,
        "[图片 #1]",
        beforeCaret,
        beforeEnd,
      );
      assert.ok(mapped.start >= 0 && mapped.start <= mapped.end && mapped.end <= removedText.length);
      const tokIdx = firstInsert.text.indexOf("[图片 #1]");
      if (tokIdx >= 0 && beforeCaret <= tokIdx) {
        assert.equal(mapped.start, Math.min(beforeCaret, removedText.length));
      }
    }
  });

  test("Assistant selection snapshot, scoped paste eligibility & native clipboard fallback behave deterministically", async () => {
    const body = { tagName: "BODY" } as unknown as Element;
    const docEl = { tagName: "HTML" } as unknown as Element;
    const otherInput = { tagName: "INPUT" } as unknown as HTMLElement;
    const stripBtn = { tagName: "BUTTON" } as unknown as HTMLElement;
    const attStrip = {
      contains: (node: Node | null) => node === (stripBtn as unknown as Node),
    } as unknown as Element;
    const paneBtn = { tagName: "BUTTON", nodeType: 1 } as unknown as HTMLElement;
    const ta = {
      tagName: "TEXTAREA",
      nodeType: 1,
      value: "请看这张截图",
      selectionStart: 3,
      selectionEnd: 5,
      selectionDirection: "forward",
    } as unknown as HTMLTextAreaElement;
    const paneRoot = {
      contains: (node: Node | null) =>
        node === (paneBtn as unknown as Node) || node === (ta as unknown as Node),
    } as unknown as HTMLElement;

    // Capturing snapshot while focused on textarea or unmounting remove button preserves exact range
    const snapDirect = captureComposerSelectionSnapshot(ta, ta, 2, attStrip);
    assert.deepEqual(snapDirect, {
      value: "请看这张截图",
      start: 3,
      end: 5,
      direction: "forward",
      hadFocus: true,
      selectionEpoch: 2,
    });
    const snapFromStripBtn = captureComposerSelectionSnapshot(ta, stripBtn, 2, attStrip);
    assert.equal(snapFromStripBtn?.hadFocus, true);

    // Moving focus to another input while awaiting returns null (never steals focus)
    assert.equal(
      refreshComposerSelectionSnapshot(ta, snapDirect, 2, otherInput, body, docEl),
      null,
    );
    // Staying untouched preserves original selection even if browser drifted textarea.selectionStart
    (ta as unknown as { selectionStart: number; selectionEnd: number }).selectionStart = 0;
    (ta as unknown as { selectionStart: number; selectionEnd: number }).selectionEnd = 0;
    const preserved = refreshComposerSelectionSnapshot(ta, snapDirect, 2, ta, body, docEl);
    assert.equal(preserved?.start, 3);
    assert.equal(preserved?.end, 5);

    // Typing during async paste updates snapshot to the live caret
    (ta as unknown as { value: string; selectionStart: number; selectionEnd: number }).value = "请看这张截图补充";
    (ta as unknown as { selectionStart: number; selectionEnd: number }).selectionStart = 8;
    (ta as unknown as { selectionEnd: number }).selectionEnd = 8;
    const refreshed = refreshComposerSelectionSnapshot(ta, snapDirect, 3, ta, body, docEl);
    assert.equal(refreshed?.value, "请看这张截图补充");
    assert.equal(refreshed?.start, 8);
    assert.equal(refreshed?.end, 8);

    // Scoped paste eligibility
    assert.equal(isEditablePasteTarget(otherInput), true);
    assert.equal(isEditablePasteTarget(paneBtn), false);
    assert.equal(
      isScopedPanePasteEligible({
        paneRoot,
        composerTextarea: ta,
        eventTarget: paneBtn,
        activeElement: paneBtn,
        body,
        documentElement: docEl,
      }),
      true,
      "paste on non-editable element inside assistant pane must be accepted",
    );
    assert.equal(
      isScopedPanePasteEligible({
        paneRoot,
        composerTextarea: ta,
        eventTarget: ta,
        activeElement: ta,
        body,
        documentElement: docEl,
      }),
      false,
      "textarea direct paste must not double-trigger scoped pane fallback",
    );
    assert.equal(
      isScopedPanePasteEligible({
        paneRoot,
        composerTextarea: ta,
        eventTarget: otherInput,
        activeElement: otherInput,
        body,
        documentElement: docEl,
      }),
      false,
      "other input paste must never be intercepted",
    );
    assert.equal(
      isScopedPanePasteEligible({
        paneRoot,
        composerTextarea: ta,
        eventTarget: body,
        activeElement: body,
        allowBodyFallback: false,
        body,
        documentElement: docEl,
      }),
      false,
      "side-panel mode must not intercept body paste belonging to another pane",
    );
    assert.equal(
      isScopedPanePasteEligible({
        paneRoot,
        composerTextarea: ta,
        eventTarget: body,
        activeElement: body,
        allowBodyFallback: true,
        body,
        documentElement: docEl,
      }),
      true,
      "full-stage mode allows body paste fallback when no editable/modal is active",
    );

    // extractClipboardDataFiles handles both dt.files AND dt.items
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
    assert.equal(
      extractClipboardDataFiles({ files: [pngFile], items: [] } as unknown as DataTransfer).length,
      1,
    );
    assert.equal(
      extractClipboardDataFiles({
        files: [],
        items: [{ kind: "file", getAsFile: () => pngFile }],
      } as unknown as DataTransfer).length,
      1,
    );

    // tryHandleAssistantNativeClipboardPaste probes Linux native clipboard and falls back cleanly
    const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    let receivedPaths: string[] = [];
    let settled!: Promise<void>;
    const claimed = tryHandleAssistantNativeClipboardPaste(
      {
        clipboardData: { files: [], items: [], types: ["image/png"], getData: () => "" },
        preventDefault: () => {},
        maxFiles: 8,
        onNativeItems: (items) => {
          receivedPaths = items.map((i) => i.path);
        },
        probe: (data) => shouldProbeNativeClipboardForPaste(data, { platform: "linux", tauri: true }),
        nativeAvailable: () => true,
        readNativeClipboard: async (includeBase64) => {
          assert.equal(includeBase64, true);
          return [
            {
              path: "/workspace/demo/clipboard-shot.png",
              name: "clipboard-shot.png",
              isDir: false,
              size: 8,
              mime: "image/png",
              base64: pngB64,
            },
          ];
        },
      },
      (p) => {
        settled = p;
      },
    );
    assert.equal(claimed, true);
    await settled;
    assert.deepEqual(receivedPaths, ["/workspace/demo/clipboard-shot.png"]);
  });

  test("Headless Chrome (Light + Dark): textarea and .composer-att-backdrop have 0px metric & geometry drift across normal, compact (<=215px), narrow (<=640px), slash-indent & reversed CSS orders", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    const tokensCss = fs.readFileSync(path.join(STYLES_DIR, "tokens.css"), "utf8");
    const appCss = fs.readFileSync(path.join(STYLES_DIR, "app.css"), "utf8");
    const shellCss = fs.readFileSync(path.join(STYLES_DIR, "shell.css"), "utf8");
    const btwSlashCss = fs.readFileSync(path.join(STYLES_DIR, "btw-slash.css"), "utf8");

    const browser = await HeadlessCdpSession.launch(chromeBin);
    try {
      const sampleText =
        "请分析 [图片 #1] 和 [文件 #2] 里的布局异常：longtokenwithoutspaces_abcdefghijklmnopqrstuvwxyz_0123456789 换行后对齐检查\n第二行继续验证 [图片 #1] 尾随文本";

      const cssOrders: Array<{ name: string; css: string }> = [
        { name: "app-shell-btw", css: `${tokensCss}\n${appCss}\n${shellCss}\n${btwSlashCss}` },
        { name: "btw-app-shell", css: `${tokensCss}\n${btwSlashCss}\n${appCss}\n${shellCss}` },
      ];

      for (const theme of ["light", "dark"] as const) {
        for (const order of cssOrders) {
          for (const viewport of [
            { label: "desktop", w: 1280, h: 800 },
            { label: "narrow-640", w: 540, h: 720 },
          ]) {
            await browser.setViewport(viewport.w, viewport.h);
            const html = `<!doctype html>
<html lang="zh-CN" data-theme="${theme}">
<head>
  <meta charset="utf-8" />
  <style>${order.css}</style>
  <style>
    body { margin: 0; padding: 12px; overflow: auto; }
    .test-pane {
      container-type: size;
      container-name: pane-body;
      border: 1px solid var(--divider);
      margin-bottom: 12px;
      display: flex;
      flex-direction: column;
      justify-content: flex-end;
    }
    .test-pane.normal { width: 460px; height: 420px; }
    .test-pane.compact { width: 460px; height: 200px; }
  </style>
</head>
<body>
  ${["normal", "compact", "normal-slash"]
    .map((kind) => {
      const paneCls = kind === "compact" ? "compact" : "normal";
      const indentStyle = kind === "normal-slash" ? ' style="--slash-chip-indent: 92px"' : "";
      const wrapCls = kind === "normal-slash" ? "composer-input-wrap has-slash-inline" : "composer-input-wrap";
      return `
  <div class="test-pane ${paneCls}" data-case="${kind}">
    <div class="chat-pane-layer">
      <div class="t3-composer-shell">
        <div class="composer-card">
          <div class="${wrapCls}"${indentStyle}>
            <div class="composer-textarea-stage has-att-highlights">
              <textarea rows="1"></textarea>
              <div class="composer-att-backdrop" aria-hidden="true"></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>`;
    })
    .join("\n")}
</body>
</html>`;

            await browser.setHtml(html);

            const results = await browser.eval<
              Array<{
                kind: string;
                taStyle: Record<string, string>;
                bdStyle: Record<string, string>;
                taClientW: number;
                bdClientW: number;
                taScrollH: number;
                bdScrollH: number;
                topDelta: number;
                leftDelta: number;
              }>
            >(`(() => {
              const text = ${JSON.stringify(sampleText)};
              const props = [
                "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
                "lineHeight", "fontSize", "fontFamily", "fontWeight",
                "overflowWrap", "wordBreak", "whiteSpace", "textIndent", "boxSizing"
              ];
              const renderMirror = (bd, val) => {
                bd.textContent = "";
                const re = /\\[(图片|视频|文件) #(\\d+)\\]/g;
                let cur = 0;
                for (const m of val.matchAll(re)) {
                  const idx = m.index ?? 0;
                  if (idx > cur) {
                    const s = document.createElement("span");
                    s.textContent = val.slice(cur, idx);
                    bd.appendChild(s);
                  }
                  const mark = document.createElement("span");
                  mark.className = "composer-att-mark";
                  const parts = [
                    ["composer-att-br", "["],
                    ["composer-att-label", m[1]],
                    ["", " "],
                    ["composer-att-hash", "#"],
                    ["composer-att-num", m[2]],
                    ["composer-att-br", "]"],
                  ];
                  for (const [cls, txt] of parts) {
                    const p = document.createElement("span");
                    if (cls) p.className = cls;
                    p.textContent = txt;
                    mark.appendChild(p);
                  }
                  bd.appendChild(mark);
                  cur = idx + m[0].length;
                }
                if (cur < val.length) {
                  const s = document.createElement("span");
                  s.textContent = val.slice(cur);
                  bd.appendChild(s);
                }
              };

              const out = [];
              for (const pane of document.querySelectorAll(".test-pane")) {
                const kind = pane.getAttribute("data-case");
                const ta = pane.querySelector("textarea");
                const bd = pane.querySelector(".composer-att-backdrop");
                ta.value = text;
                renderMirror(bd, text);

                // Match resizeComposerTextarea + syncComposerMirrorGeometry
                const csTa0 = getComputedStyle(ta);
                const minPx = Math.min(parseFloat(csTa0.minHeight) || 36, 36);
                const maxPx = Math.min(parseFloat(csTa0.maxHeight) || 200, 200);
                ta.style.height = minPx + "px";
                const sh = ta.scrollHeight;
                ta.style.height = Math.min(Math.max(sh, minPx), maxPx) + "px";
                ta.style.overflowY = sh > maxPx ? "auto" : "hidden";
                bd.style.width = ta.clientWidth + "px";
                bd.scrollTop = ta.scrollTop;

                const csTa = getComputedStyle(ta);
                const csBd = getComputedStyle(bd);
                const taStyle = {};
                const bdStyle = {};
                for (const p of props) {
                  taStyle[p] = csTa[p];
                  bdStyle[p] = csBd[p];
                }
                const taRect = ta.getBoundingClientRect();
                const bdRect = bd.getBoundingClientRect();
                out.push({
                  kind,
                  taStyle,
                  bdStyle,
                  taClientW: ta.clientWidth,
                  bdClientW: bd.clientWidth,
                  taScrollH: ta.scrollHeight,
                  bdScrollH: bd.scrollHeight,
                  topDelta: Math.abs(taRect.top - bdRect.top),
                  leftDelta: Math.abs(taRect.left - bdRect.left),
                });
              }
              return out;
            })()`);

            for (const row of results) {
              const ctx = `theme=${theme} order=${order.name} vp=${viewport.label} case=${row.kind}`;
              for (const [prop, taVal] of Object.entries(row.taStyle)) {
                assert.equal(
                  row.bdStyle[prop],
                  taVal,
                  `${ctx}: computed ${prop} mismatch (textarea=${taVal}, backdrop=${row.bdStyle[prop]})`,
                );
              }
              if (row.kind === "compact") {
                assert.equal(row.taStyle.paddingTop, "2px", `${ctx}: compact pane paddingTop must be 2px`);
                assert.equal(row.taStyle.lineHeight, "20px", `${ctx}: compact pane lineHeight must be 20px`);
              } else {
                assert.equal(row.taStyle.paddingTop, "4px", `${ctx}: normal pane paddingTop must be 4px`);
                assert.equal(row.taStyle.lineHeight, "22px", `${ctx}: normal pane lineHeight must be 22px`);
              }
              assert.equal(
                Math.abs(row.taClientW - row.bdClientW),
                0,
                `${ctx}: clientWidth drift (ta=${row.taClientW}, bd=${row.bdClientW})`,
              );
              assert.equal(
                Math.abs(row.taScrollH - row.bdScrollH),
                0,
                `${ctx}: scrollHeight drift (ta=${row.taScrollH}, bd=${row.bdScrollH})`,
              );
              assert.equal(row.topDelta, 0, `${ctx}: bounding rect top drift=${row.topDelta}`);
              assert.equal(row.leftDelta, 0, `${ctx}: bounding rect left drift=${row.leftDelta}`);
            }
          }
        }
      }
      assert.deepEqual(browser.pageErrors, [], "Zero uncaught page errors during CSS mirror matrix check");
    } finally {
      await browser.close();
    }
  });

  test("Headless Chrome (Light + Dark) Live React E2E: Agent ChatUI & Assistant keep focus and exact caret across single paste, rapid multi-paste, typing-during-async-paste, non-stealing, and attachment removal", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    let vite: ViteDevServer | null = null;
    let browser: HeadlessCdpSession | null = null;
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-paste-cache-"));

    try {
      const ephemeralPort = await reserveLoopbackPort();
      vite = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir: viteCacheDir,
        server: { host: "127.0.0.1", port: ephemeralPort, strictPort: true },
        logLevel: "silent",
      });
      await vite.listen();
      const addr = vite.httpServer?.address();
      assert.ok(addr && typeof addr === "object", "Vite server failed to bind ephemeral loopback port");
      const baseUrl = `http://127.0.0.1:${addr.port}/`;

      browser = await HeadlessCdpSession.launch(chromeBin);
      await browser.setViewport(1360, 860);

      for (const theme of ["light", "dark"] as const) {
        // ------------------------------------------------------------------
        // PART A: Agent ChatUI (`AgentsView.tsx`)
        // ------------------------------------------------------------------
        const demoInitScript = `
          localStorage.clear();
          sessionStorage.clear();
          localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
            server: "demo://local",
            lastServer: "demo://local",
            deviceName: "Paste Focus QA",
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
        await browser.navigate(baseUrl, demoInitScript);

        // Wait for an active, visible Agent ChatUI composer textarea (switching to Chat mode if currently in Terminal mode).
        await browser.waitUntil<boolean>(
          `(() => {
            const visibleTa = [...document.querySelectorAll(".composer-textarea-stage > textarea")].find((el) => el.getClientRects().length > 0);
            if (visibleTa) return true;
            const chatModeBtn = [
              ...document.querySelectorAll('button[aria-label="对话模式"], button[aria-label="切换到对话视图"], .segmented button'),
            ].find(
              (b) =>
                b.getClientRects().length > 0 &&
                !b.classList.contains("active") &&
                !b.classList.contains("on") &&
                (b.getAttribute("aria-label")?.includes("对话") || b.textContent?.trim() === "对话"),
            );
            if (chatModeBtn instanceof HTMLElement) {
              chatModeBtn.click();
              return false;
            }
            const agentRow = document.querySelector(".v3-row.v3-agent:not(.is-dormant)") || document.querySelector(".v3-row.v3-agent");
            if (agentRow instanceof HTMLElement) agentRow.click();
            return false;
          })()`,
          `[${theme}] Agent ChatUI composer textarea visible`,
        );

        const agentReport = await browser.eval<{
          themeAttr: string | null;
          singleValue: string;
          singleFocused: boolean;
          singleSelStart: number;
          singleSelEnd: number;
          mirrorDrift: {
            padTopDelta: number;
            lineHeightDelta: number;
            widthDelta: number;
            scrollHeightDelta: number;
            overflowWrapMatch: boolean;
          };
          multiValue: string;
          multiFocused: boolean;
          multiSelStart: number;
          multiSelEnd: number;
          interleavedValue: string;
          interleavedFocused: boolean;
          interleavedSelStart: number;
          arrowMoveKeptAt: number;
          nonStealActiveId: string | null;
          afterRemoveValue: string;
          afterRemoveFocused: boolean;
          afterRemoveSelStart: number;
          afterRemoveSelEnd: number;
        }>(`(async () => {
          const waitFrames = (n = 3) => new Promise((resolve) => {
            const step = (k) => k <= 0 ? resolve() : requestAnimationFrame(() => step(k - 1));
            step(n);
          });
          const waitFor = async (pred, timeoutMs = 6000) => {
            const end = performance.now() + timeoutMs;
            while (performance.now() < end) {
              if (pred()) return true;
              await new Promise((r) => setTimeout(r, 15));
            }
            return false;
          };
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
          const makePng = (name, seedByte) => {
            const copy = new Uint8Array(pngBytes.length + 1);
            copy.set(pngBytes);
            copy[pngBytes.length] = seedByte;
            return new File([copy], name, { type: "image/png", lastModified: 1700000000000 + seedByte });
          };
          const dispatchPaste = (target, files) => {
            const dt = new DataTransfer();
            for (const f of files) dt.items.add(f);
            const ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
            target.dispatchEvent(ev);
          };
          const setNativeValue = (el, val, pos) => {
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
            setter.call(el, val);
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.setSelectionRange(pos, pos);
          };

          const ta = [...document.querySelectorAll(".composer-textarea-stage > textarea")].find(
            (el) => el.getClientRects().length > 0,
          );
          if (!ta) throw new Error("Visible Agent composer textarea not found");
          ta.focus();
          setNativeValue(ta, "hello world", 5);
          await waitFrames(2);

          // 1. Single image paste at index 5 ("hello| world")
          dispatchPaste(ta, [makePng("shot-a.png", 1)]);
          const ok1 = await waitFor(() => ta.value.includes("[图片 #1]"));
          if (!ok1) throw new Error("Single paste token [图片 #1] did not appear");
          await waitFrames(3);

          const singleValue = ta.value;
          const singleFocused = document.activeElement === ta;
          const singleSelStart = ta.selectionStart;
          const singleSelEnd = ta.selectionEnd;

          const bd = ta.parentElement.querySelector(".composer-att-backdrop");
          if (!bd) throw new Error("ComposerAttBackdrop did not mount");
          const csTa = getComputedStyle(ta);
          const csBd = getComputedStyle(bd);
          const mirrorDrift = {
            padTopDelta: Math.abs(parseFloat(csTa.paddingTop) - parseFloat(csBd.paddingTop)),
            lineHeightDelta: Math.abs(parseFloat(csTa.lineHeight) - parseFloat(csBd.lineHeight)),
            widthDelta: Math.abs(ta.clientWidth - bd.clientWidth),
            scrollHeightDelta: Math.abs(ta.scrollHeight - bd.scrollHeight),
            overflowWrapMatch: csTa.overflowWrap === csBd.overflowWrap,
          };

          // 2. Rapid back-to-back multi-paste (2 distinct PNGs in same tick)
          dispatchPaste(ta, [makePng("shot-b.png", 2)]);
          dispatchPaste(ta, [makePng("shot-c.png", 3)]);
          const okMulti = await waitFor(() => ta.value.includes("[图片 #2]") && ta.value.includes("[图片 #3]"));
          if (!okMulti) throw new Error("Rapid multi-paste tokens [图片 #2]/[图片 #3] did not appear: " + ta.value);
          await waitFrames(3);

          const multiValue = ta.value;
          const multiFocused = document.activeElement === ta;
          const multiSelStart = ta.selectionStart;
          const multiSelEnd = ta.selectionEnd;

          // 3. Typing interleaved during async paste
          dispatchPaste(ta, [makePng("shot-d.png", 4)]);
          // Immediately type synchronously before async FileReader/prepareDroppedFiles completes
          const insertAt = ta.selectionStart;
          const withTyped = ta.value.slice(0, insertAt) + " typing" + ta.value.slice(ta.selectionEnd);
          setNativeValue(ta, withTyped, insertAt + 7);
          const okInterleaved = await waitFor(() => ta.value.includes("[图片 #4]"));
          if (!okInterleaved) throw new Error("Interleaved paste token [图片 #4] did not appear: " + ta.value);
          await waitFrames(3);

          const interleavedValue = ta.value;
          const interleavedFocused = document.activeElement === ta;
          const interleavedSelStart = ta.selectionStart;

          // 4. Intentional ArrowLeft / click move must NOT be yanked back
          ta.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
          ta.setSelectionRange(2, 2);
          await waitFrames(3);
          const arrowMoveKeptAt = ta.selectionStart;

          // 5. Moving focus to another input during async paste must NEVER steal focus
          const extInput = document.createElement("input");
          extInput.id = "qa-external-input-agent";
          document.body.appendChild(extInput);
          ta.focus();
          dispatchPaste(ta, [makePng("shot-e.png", 5)]);
          extInput.focus();
          const okNoSteal = await waitFor(() => ta.value.includes("[图片 #5]"));
          if (!okNoSteal) throw new Error("Non-steal paste token [图片 #5] did not appear");
          await waitFrames(3);
          const nonStealActiveId = document.activeElement ? document.activeElement.id : null;
          extInput.remove();

          // 6. Attachment removal via DropRail remove button preserves textarea focus & exact mapped caret
          ta.focus();
          const endPos = ta.value.length;
          ta.setSelectionRange(endPos, endPos);
          await waitFrames(2);
          const composerCard = ta.closest(".composer-card");
          const removeBtn = composerCard ? composerCard.querySelector(".hp-drop-remove, .hp-drop-pill-x") : null;
          if (!removeBtn) throw new Error("DropRail remove button not found");
          const prevLen = ta.value.length;
          removeBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
          removeBtn.click();
          const okRemoved = await waitFor(() => ta.value.length < prevLen);
          if (!okRemoved) throw new Error("DropRail remove did not remove token");
          await waitFrames(3);

          return {
            themeAttr: document.documentElement.getAttribute("data-theme"),
            singleValue,
            singleFocused,
            singleSelStart,
            singleSelEnd,
            mirrorDrift,
            multiValue,
            multiFocused,
            multiSelStart,
            multiSelEnd,
            interleavedValue,
            interleavedFocused,
            interleavedSelStart,
            arrowMoveKeptAt,
            nonStealActiveId,
            afterRemoveValue: ta.value,
            afterRemoveFocused: document.activeElement === ta,
            afterRemoveSelStart: ta.selectionStart,
            afterRemoveSelEnd: ta.selectionEnd,
          };
        })()`);

        assert.equal(agentReport.themeAttr, theme);
        assert.equal(agentReport.singleFocused, true, `[${theme}] Agent single paste must keep textarea focused`);
        assert.equal(agentReport.singleValue, "hello [图片 #1] world");
        assert.equal(agentReport.singleSelStart, "hello [图片 #1]".length, `[${theme}] Agent single paste caret must sit right after [图片 #1]`);
        assert.equal(agentReport.singleSelEnd, agentReport.singleSelStart);
        assert.equal(agentReport.mirrorDrift.padTopDelta, 0, `[${theme}] Live Agent mirror paddingTop drift`);
        assert.equal(agentReport.mirrorDrift.lineHeightDelta, 0, `[${theme}] Live Agent mirror lineHeight drift`);
        assert.equal(agentReport.mirrorDrift.widthDelta, 0, `[${theme}] Live Agent mirror width drift`);
        assert.equal(agentReport.mirrorDrift.scrollHeightDelta, 0, `[${theme}] Live Agent mirror scrollHeight drift`);
        assert.equal(agentReport.mirrorDrift.overflowWrapMatch, true, `[${theme}] Live Agent mirror overflowWrap mismatch`);

        assert.equal(agentReport.multiFocused, true, `[${theme}] Agent rapid multi-paste must keep textarea focused`);
        assert.ok(agentReport.multiValue.includes("[图片 #1] [图片 #2] [图片 #3]"), `[${theme}] Rapid multi-paste tokens must stay sequential: ${agentReport.multiValue}`);
        assert.ok(agentReport.multiSelStart > 0 && agentReport.multiSelStart === agentReport.multiSelEnd, `[${theme}] Rapid multi-paste caret must not reset to 0`);

        assert.equal(agentReport.interleavedFocused, true, `[${theme}] Agent interleaved typing+paste must keep focus`);
        assert.ok(agentReport.interleavedValue.includes("typing"), `[${theme}] Interleaved typed text must be preserved: ${agentReport.interleavedValue}`);
        assert.ok(agentReport.interleavedValue.includes("[图片 #4]"), `[${theme}] Interleaved paste token must be inserted: ${agentReport.interleavedValue}`);
        assert.ok(agentReport.interleavedSelStart > 0, `[${theme}] Interleaved caret must not reset to 0`);

        assert.equal(agentReport.arrowMoveKeptAt, 2, `[${theme}] Intentional caret move must not be yanked back`);
        assert.equal(agentReport.nonStealActiveId, "qa-external-input-agent", `[${theme}] Async paste must NEVER steal focus from another input`);
        assert.equal(agentReport.afterRemoveFocused, true, `[${theme}] Agent DropRail remove must preserve textarea focus`);
        assert.equal(agentReport.afterRemoveSelStart, agentReport.afterRemoveValue.length, `[${theme}] Agent DropRail remove must preserve mapped caret at end`);
        assert.equal(agentReport.afterRemoveSelEnd, agentReport.afterRemoveSelStart);

        // ------------------------------------------------------------------
        // PART B: Personal Assistant (`AssistantView.tsx`)
        // ------------------------------------------------------------------
        await browser.waitUntil<boolean>(
          `(() => {
            const visibleTa = [...document.querySelectorAll(".assistant-pane-root .composer-input-wrap textarea")].find(
              (el) => el.getClientRects().length > 0,
            );
            if (visibleTa) return true;
            const switchBtn = document.querySelector('[data-testid="mode-switch-assistant"]');
            if (switchBtn instanceof HTMLElement && switchBtn.getClientRects().length > 0) switchBtn.click();
            return false;
          })()`,
          `[${theme}] Assistant composer textarea visible`,
        );

        const asstReport = await browser.eval<{
          themeAttr: string | null;
          singleCount: number;
          singleFocused: boolean;
          singleSelStart: number;
          singleSelEnd: number;
          multiCount: number;
          multiFocused: boolean;
          multiSelStart: number;
          multiSelEnd: number;
          interleavedValue: string;
          interleavedCount: number;
          interleavedFocused: boolean;
          interleavedSelStart: number;
          nonStealActiveId: string | null;
          scopedPasteCount: number;
          scopedPasteFocused: boolean;
          externalInputIgnoredCount: number;
          afterRemoveFocused: boolean;
          afterRemoveSelStart: number;
          afterRemoveSelEnd: number;
          afterRemoveStripGone: boolean;
        }>(`(async () => {
          const waitFrames = (n = 3) => new Promise((resolve) => {
            const step = (k) => k <= 0 ? resolve() : requestAnimationFrame(() => step(k - 1));
            step(n);
          });
          const waitFor = async (pred, timeoutMs = 6000) => {
            const end = performance.now() + timeoutMs;
            while (performance.now() < end) {
              if (pred()) return true;
              await new Promise((r) => setTimeout(r, 15));
            }
            return false;
          };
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
          const makePng = (name, seedByte) => {
            const copy = new Uint8Array(pngBytes.length + 1);
            copy.set(pngBytes);
            copy[pngBytes.length] = seedByte;
            return new File([copy], name, { type: "image/png", lastModified: 1700000000000 + seedByte });
          };
          const dispatchPaste = (target, files) => {
            const dt = new DataTransfer();
            for (const f of files) dt.items.add(f);
            const ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
            target.dispatchEvent(ev);
          };
          const setNativeValue = (el, val, start, end = start) => {
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
            setter.call(el, val);
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.setSelectionRange(start, end);
          };
          const ta = [...document.querySelectorAll(".assistant-pane-root .composer-input-wrap textarea")].find(
            (el) => el.getClientRects().length > 0,
          );
          if (!ta) throw new Error("Visible Assistant composer textarea not found");
          const paneRoot = ta.closest(".assistant-pane-root");
          const chipCount = () => (paneRoot ? paneRoot.querySelectorAll(".asst-att-strip .asst-att-chip").length : 0);
          ta.focus();
          setNativeValue(ta, "请帮我检查这张截图", 2, 5);
          await waitFrames(2);

          // 1. Single image paste preserves focus and exact range selection (2, 5) while .asst-att-strip mounts
          dispatchPaste(ta, [makePng("asst-1.png", 11)]);
          if (!(await waitFor(() => chipCount() === 1))) throw new Error("Assistant chip 1 did not mount");
          await waitFrames(3);

          const singleCount = chipCount();
          const singleFocused = document.activeElement === ta;
          const singleSelStart = ta.selectionStart;
          const singleSelEnd = ta.selectionEnd;

          // 2. Rapid multi-paste preserves focus and exact selection (2, 5)
          dispatchPaste(ta, [makePng("asst-2.png", 12)]);
          dispatchPaste(ta, [makePng("asst-3.png", 13)]);
          if (!(await waitFor(() => chipCount() === 3))) throw new Error("Assistant multi-paste chips did not mount");
          await waitFrames(3);

          const multiCount = chipCount();
          const multiFocused = document.activeElement === ta;
          const multiSelStart = ta.selectionStart;
          const multiSelEnd = ta.selectionEnd;

          // 3. Typing interleaved during async paste
          ta.setSelectionRange(ta.value.length, ta.value.length);
          dispatchPaste(ta, [makePng("asst-4.png", 14)]);
          setNativeValue(ta, ta.value + " 补充说明", ta.value.length + 5);
          if (!(await waitFor(() => chipCount() === 4))) throw new Error("Assistant interleaved chip 4 did not mount");
          await waitFrames(3);

          const interleavedValue = ta.value;
          const interleavedCount = chipCount();
          const interleavedFocused = document.activeElement === ta;
          const interleavedSelStart = ta.selectionStart;

          // 4. Moving focus to another input during async paste must NEVER steal focus
          const extInput = document.createElement("input");
          extInput.id = "qa-external-input-asst";
          document.body.appendChild(extInput);
          ta.focus();
          dispatchPaste(ta, [makePng("asst-5.png", 15)]);
          extInput.focus();
          if (!(await waitFor(() => chipCount() === 5))) throw new Error("Assistant chip 5 did not mount");
          await waitFrames(3);
          const nonStealActiveId = document.activeElement ? document.activeElement.id : null;

          // 5. External input paste must NOT be hijacked by scoped assistant pane fallback
          dispatchPaste(extInput, [makePng("asst-ext-ignore.png", 16)]);
          await waitFrames(3);
          const externalInputIgnoredCount = chipCount();
          extInput.remove();

          // 6. Scoped pane paste fallback when focus is on a non-editable button inside .assistant-pane-root
          const paneBtn = document.querySelector(".assistant-pane-root button:not(:disabled)");
          if (!paneBtn) throw new Error("No button inside assistant pane for scoped paste test");
          paneBtn.focus();
          dispatchPaste(paneBtn, [makePng("asst-scoped.png", 17)]);
          if (!(await waitFor(() => chipCount() === 6))) throw new Error("Assistant scoped pane paste did not attach chip 6");
          await waitFrames(3);
          const scopedPasteCount = chipCount();
          const scopedPasteFocused = document.activeElement === ta;

          // 7. Removing all attachments (including unmounting .asst-att-strip) preserves textarea focus & exact selection (3, 3)
          ta.focus();
          ta.setSelectionRange(3, 3);
          await waitFrames(2);
          while (chipCount() > 0) {
            const before = chipCount();
            const rm = document.querySelector(".asst-att-strip .asst-att-remove");
            if (!rm) throw new Error("Missing .asst-att-remove button");
            if (before % 2 === 0) {
              // Real pointer click flow (mousedown + click)
              rm.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
              rm.click();
            } else {
              // Keyboard/programmatic activation where remove button briefly receives focus before unmounting
              rm.focus();
              rm.click();
            }
            if (!(await waitFor(() => chipCount() === before - 1))) {
              throw new Error("Failed to remove assistant attachment chip");
            }
            await waitFrames(2);
          }
          await waitFrames(3);

          return {
            themeAttr: document.documentElement.getAttribute("data-theme"),
            singleCount,
            singleFocused,
            singleSelStart,
            singleSelEnd,
            multiCount,
            multiFocused,
            multiSelStart,
            multiSelEnd,
            interleavedValue,
            interleavedCount,
            interleavedFocused,
            interleavedSelStart,
            nonStealActiveId,
            scopedPasteCount,
            scopedPasteFocused,
            externalInputIgnoredCount,
            afterRemoveFocused: document.activeElement === ta,
            afterRemoveSelStart: ta.selectionStart,
            afterRemoveSelEnd: ta.selectionEnd,
            afterRemoveStripGone: !document.querySelector(".asst-att-strip"),
          };
        })()`);

        assert.equal(asstReport.themeAttr, theme);
        assert.equal(asstReport.singleCount, 1);
        assert.equal(asstReport.singleFocused, true, `[${theme}] Assistant single paste must keep textarea focused`);
        assert.equal(asstReport.singleSelStart, 2, `[${theme}] Assistant single paste must preserve selectionStart`);
        assert.equal(asstReport.singleSelEnd, 5, `[${theme}] Assistant single paste must preserve selectionEnd`);

        assert.equal(asstReport.multiCount, 3);
        assert.equal(asstReport.multiFocused, true, `[${theme}] Assistant rapid multi-paste must keep textarea focused`);
        assert.equal(asstReport.multiSelStart, 2, `[${theme}] Assistant multi-paste must preserve selectionStart`);
        assert.equal(asstReport.multiSelEnd, 5, `[${theme}] Assistant multi-paste must preserve selectionEnd`);

        assert.equal(asstReport.interleavedCount, 4);
        assert.equal(asstReport.interleavedFocused, true, `[${theme}] Assistant interleaved typing+paste must keep focus`);
        assert.ok(asstReport.interleavedValue.endsWith(" 补充说明"), `[${theme}] Assistant interleaved text must stay intact`);
        assert.equal(asstReport.interleavedSelStart, asstReport.interleavedValue.length, `[${theme}] Assistant interleaved caret must stay at end of typed text`);

        assert.equal(asstReport.nonStealActiveId, "qa-external-input-asst", `[${theme}] Assistant async paste must NEVER steal focus from another input`);
        assert.equal(asstReport.externalInputIgnoredCount, 5, `[${theme}] Scoped paste fallback must ignore pastes inside external inputs`);
        assert.equal(asstReport.scopedPasteCount, 6, `[${theme}] Scoped paste fallback inside assistant pane must attach image`);
        assert.equal(asstReport.scopedPasteFocused, true, `[${theme}] Scoped paste fallback must focus assistant textarea`);

        assert.equal(asstReport.afterRemoveStripGone, true, `[${theme}] .asst-att-strip must unmount when last attachment is removed`);
        assert.equal(asstReport.afterRemoveFocused, true, `[${theme}] Assistant attachment removal must preserve textarea focus`);
        assert.equal(asstReport.afterRemoveSelStart, 3, `[${theme}] Assistant attachment removal must preserve exact selectionStart`);
        assert.equal(asstReport.afterRemoveSelEnd, 3, `[${theme}] Assistant attachment removal must preserve exact selectionEnd`);
      }

      assert.deepEqual(browser.pageErrors, [], `Zero uncaught page errors expected, got: ${browser.pageErrors.join("; ")}`);
      assert.deepEqual(browser.consoleErrors, [], `Zero console errors expected, got: ${browser.consoleErrors.join("; ")}`);
    } finally {
      await browser?.close();
      await vite?.close();
      try {
        fs.rmSync(viteCacheDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  });
});
