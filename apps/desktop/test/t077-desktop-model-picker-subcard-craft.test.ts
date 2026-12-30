/**
 * Permanent regression & real headless Chrome acceptance suite for Track D4:
 * 1. Model/Effort Picker compact `默认` button geometry (28px height, 8px radius, inline centerline
 *    with `设置`, zero vertical stretching) and horizontal anchor stability across open, harness
 *    switch, model selection, and mode switching (Main Assistant, Collab Bot, Work Agent).
 * 2. `SubLinkCard` (`.act-sub-card`) calm native porcelain/obsidian surface harmonization (1px
 *    hairline rim, neutral elevated fill, calm semantic status dot, zero cobalt-blue block).
 * 3. Delete/Confirm Modal (`PocketModal` / `.cb-confirm-modal`) & Toast HUD (`.pk-toast-hud`)
 *    spacing, 1px rim, balanced button sizing, WCAG AA+ danger contrast in Light & Dark themes,
 *    and zero badge/control overlap.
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
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import {
  applyPortalStyles,
  boxesNearlyEqual,
  measureAnchoredPopoverBox,
  toAnchoredPopoverStyle,
} from "../src/lib/anchoredPopover.ts";
import { computeAnchoredPopoverBox } from "../src/lib/botRoomGuards.ts";
import { computeModelSwitchCoords } from "../src/lib/popoverLayout.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 25_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;
const RM_RETRY_COUNT = 15;
const RM_RETRY_DELAY_MS = 100;

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to bind ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function findChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
  );
  const home = os.homedir();
  for (const root of [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ]) {
    if (!root || !fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root).sort().reverse()) {
      if (entry.startsWith("chromium_headless_shell-")) {
        candidates.push(
          path.join(root, entry, "chrome-headless-shell-mac-arm64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-mac-x64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-linux64/chrome-headless-shell"),
        );
      } else if (entry.startsWith("chromium-")) {
        candidates.push(
          path.join(root, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
          path.join(root, entry, "chrome-linux/chrome"),
        );
      }
    }
  }
  return candidates.find((c) => c && fs.existsSync(c)) ?? null;
}

class SimpleCdp {
  private readonly proc: ChildProcess;
  private readonly ws: WebSocket;
  private readonly userDataDir: string;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
    this.ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(String(evt.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (!slot) return;
        this.pending.delete(msg.id);
        if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
        else slot.resolve(msg.result);
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(d?.exception?.description || d?.text || "Runtime.exceptionThrown");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        this.consoleErrors.push(JSON.stringify(msg.params.args ?? []));
      }
    });
  }

  static async launch(bin: string): Promise<SimpleCdp> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-d4-cdp-"));
    const isShell = path.basename(bin).includes("headless-shell");
    const proc = spawn(
      bin,
      [
        isShell ? "--headless" : "--headless=new",
        "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run",
        "--no-default-browser-check", "--mute-audio", "--disable-background-networking",
        "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`, "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    const port = await new Promise<number>((resolve, reject) => {
      let settled = false;
      let stderr = "";
      const finish = (err: Error | null, val?: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        clearInterval(p);
        if (err) reject(err);
        else resolve(val!);
      };
      const t = setTimeout(() => finish(new Error(`Chrome boot timeout: ${stderr.slice(0, 200)}`)), CHROME_BOOT_TIMEOUT_MS);
      const p = setInterval(() => {
        const f = path.join(userDataDir, "DevToolsActivePort");
        if (!fs.existsSync(f)) return;
        const n = Number(fs.readFileSync(f, "utf8").split(/\r?\n/)[0]?.trim());
        if (Number.isInteger(n) && n > 0) finish(null, n);
      }, CDP_POLL_INTERVAL_MS);
      proc.stderr?.on("data", (c: Buffer) => {
        stderr += c.toString("utf8");
        const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
        if (m?.[1]) finish(null, Number(m[1]));
      });
      proc.on("error", (e) => finish(e));
      proc.on("exit", (code) => finish(new Error(`Chrome exit ${code}`)));
    });
    let wsUrl: string | undefined;
    const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
    while (Date.now() < deadline && !wsUrl) {
      try {
        const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        wsUrl = (list.find((x) => x.type === "page") ?? list[0])?.webSocketDebuggerUrl;
      } catch { /* retry */ }
      if (!wsUrl) await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    assert.ok(wsUrl, "missing page WS url");
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.addEventListener("open", () => res(), { once: true });
      ws.addEventListener("error", () => rej(new Error("WS error")), { once: true });
    });
    const session = new SimpleCdp(proc, ws, userDataDir);
    await session.send("Page.enable");
    await session.send("Runtime.enable");
    return session;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })) as {
      result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "eval error");
    return res.result?.value as T;
  }

  async waitUntil<T>(expression: string, label: string): Promise<T> {
    const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const val = await this.eval<T>(expression);
      if (val) return val;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    const exitP = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) { resolve(); return; }
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      t.unref?.();
      this.proc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await exitP;
    try { fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: RM_RETRY_COUNT, retryDelay: RM_RETRY_DELAY_MS }); } catch { /* ignore */ }
  }
}

interface RgbaTuple {
  r: number;
  g: number;
  b: number;
  a: number;
}

function contrastRatio(fg: RgbaTuple, bg: RgbaTuple): number {
  const toLum = (c: RgbaTuple) => {
    const ch = [c.r, c.g, c.b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
  };
  const l1 = toLum(fg);
  const l2 = toLum(bg);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

describe("D4 pure layout & anchoring invariants", () => {
  test("computeModelSwitchCoords anchors synchronously without left=24 snap and resists 0x0 anchor jitter", () => {
    const anchored = computeModelSwitchCoords(
      { left: 412.5, top: 710, width: 132, height: 26 },
      { left: 300, top: 680, width: 520, height: 96 },
      340,
      { width: 1280, height: 800 },
    );
    assert.equal(anchored.left, 412.5);
    assert.equal(anchored.width, 340);

    // Degenerate 0x0 anchor falls back to valid fallbackRect instead of snapping to left=12
    const viaFallback = computeModelSwitchCoords(
      { left: 0, top: 0, width: 0, height: 0 },
      { left: 300, top: 680, width: 520, height: 96 },
      340,
      { width: 1280, height: 800 },
    );
    assert.equal(viaFallback.left, 300);

    // Transient 0x0 on both preserves previous horizontal coordinate instead of jumping to 24
    const preserved = computeModelSwitchCoords(
      { left: 0, top: 0, width: 0, height: 0 },
      null,
      364,
      { width: 1280, height: 800 },
      anchored,
    );
    assert.equal(preserved.left, 412.5);
    assert.equal(preserved.width, 364);
  });

  test("PBT: computeModelSwitchCoords stays within viewport bounds and preserves anchor.left whenever room exists", () => {
    const gen = makeGen((rng) => ({
      value: {
        vw: rng.int(320, 1920),
        vh: rng.int(420, 1200),
        anchorLeft: rng.int(0, 1600),
        anchorTop: rng.int(160, 1100),
        targetWidth: rng.pick([268, 340, 364]),
      },
      children: () => [],
    }));
    assertProperty(
      gen,
      ({ vw, vh, anchorLeft, anchorTop, targetWidth }) => {
        const clampedTop = Math.min(anchorTop, vh - 32);
        const coords = computeModelSwitchCoords(
          { left: anchorLeft, top: clampedTop, width: 120, height: 26 },
          null,
          targetWidth,
          { width: vw, height: vh },
        );
        assert.ok(coords.left >= 12, `left=${coords.left} < 12`);
        assert.ok(coords.left + coords.width <= vw - 12 + 0.01, `right overflow: ${coords.left + coords.width} > ${vw - 12}`);
        assert.ok(coords.bottom >= 12);
        assert.ok(coords.maxHeight >= 120);
        if (anchorLeft >= 12 && anchorLeft + coords.width <= vw - 12) {
          assert.equal(coords.left, anchorLeft);
        }
      },
      { name: "model-switch-coords-invariants", runs: 300 },
    );
  });

  test("toAnchoredPopoverStyle & applyPortalStyles keep --composer-portal-left, --asst-popover-width, and bottom-left origin in lockstep", () => {
    const box = measureAnchoredPopoverBox(
      { getBoundingClientRect: () => ({ left: 462.25, top: 720, bottom: 748, width: 124, height: 28, right: 586.25 }) },
      476,
      { width: 1280, height: 800 },
    );
    assert.ok(box);
    assert.equal(box.left, 462.25);
    assert.equal(boxesNearlyEqual(box, computeAnchoredPopoverBox({ left: 462.25, top: 720, bottom: 748, width: 124 }, 476, 1280, 800)), true);

    const reactStyle = toAnchoredPopoverStyle(box) as Record<string, unknown>;
    assert.equal(reactStyle.transformOrigin, "bottom left");
    assert.equal(reactStyle["--composer-portal-left"], "462.25px");
    assert.equal(reactStyle["--asst-popover-width"], "476px");

    const props = new Map<string, string>();
    const fakeEl = {
      style: {
        left: "",
        bottom: "",
        width: "",
        maxWidth: "",
        transformOrigin: "",
        setProperty(k: string, v: string) { props.set(k, v); },
      },
    } as unknown as HTMLElement;
    applyPortalStyles(fakeEl, box);
    assert.equal(fakeEl.style.transformOrigin, "bottom left");
    assert.equal(props.get("--composer-portal-left"), "462.25px");
    assert.equal(props.get("--asst-popover-width"), "476px");
  });
});

describe("D4 Real Headless Chrome Acceptance: Model/Effort Picker, SubLinkCard, Confirm Modal & Toast", () => {
  test("verifies rendered geometry, zero horizontal popover jump, porcelain/obsidian SubLinkCard, and WCAG AA confirm modal across Light & Dark + Wide & Narrow", async (t) => {
    const chromeBin = findChromeBinary();
    if (!chromeBin) {
      t.skip("Chrome binary not available");
      return;
    }

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-d4-"));
    const virtualUrl = "/__t077_d4_harness__.tsx";
    const resolvedId = path.join(DESKTOP_ROOT, "__t077_d4_harness__.tsx");
    const harnessCode = `
      import React, { StrictMode, useEffect, useRef, useState } from "react";
      import { createRoot } from "react-dom/client";
      import { createPortal } from "react-dom";
      import { ChevronRight, GitBranch, PanelRightOpen, Trash2 } from "lucide-react";
      import { botModelToChat, collabBotHeader } from "@herdr-pocket/protocol";
      import "/src/styles/tokens.css";
      import "/src/styles/app.css";
      import "/src/styles/ui-flagship-polish.css";
      import "/src/styles/shell.css";
      import "/src/styles/chat-tools.css";
      import "/src/styles/assistant-call.css";
      import "/src/styles/bot-collaboration.css";
      import "/src/styles/collab-bot-stage.css";
      import "/src/styles/collab-model-popover.css";
      import "/src/styles/models.css";
      import { ToastProvider, PocketModal, PocketButton, PocketInput, useToast } from "/src/components/PocketUI.tsx";
      import { AssistantUnifiedModelPopover } from "/src/components/AssistantUnifiedModelPopover.tsx";
      import { CollabBotModelControls } from "/src/components/CollabBotModelControls.tsx";
      import { ModelSwitchDropdown } from "/src/components/ModelSwitchDropdown.tsx";
      import { PocketComposerArrival } from "/src/components/PocketMotion.tsx";
      import { toAnchoredPopoverStyle, useAnchoredPopoverPosition } from "/src/lib/anchoredPopover.ts";
      import { DEMO_URL } from "/src/lib/mock.ts";
      import { liveStore, settingsStore } from "/src/lib/store.ts";

      const HARNESSES = [
        {
          id: "claude", label: "Claude Code", command: "claude", args: ["acp"], available: true, probeStatus: "installed",
          supportsModelSelect: true, supportsSessionResume: true, supportsEffort: true,
          models: [
            { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true, thinkingLevels: ["low", "medium", "high", "xhigh"] },
            { id: "claude-opus-4-6", label: "Claude Opus 4.6", thinkingLevels: ["low", "medium", "high", "xhigh"] },
          ],
        },
        {
          id: "codex", label: "Codex", command: "codex", args: ["acp"], available: true, probeStatus: "installed",
          supportsModelSelect: true, supportsSessionResume: true, supportsEffort: true,
          models: [
            { id: "gpt-5.4", label: "GPT-5.4", isDefault: true, thinkingLevels: ["low", "medium", "high", "xhigh"] },
          ],
        },
      ];

      const BASE_CFG = {
        rev: 3, name: "小羊",
        providers: [{ id: "gw", label: "主网关", protocol: "openai", baseUrl: "https://pocket.example.com/v1", key: { set: true, hint: "1234", from: "server" }, from: "server" }],
        models: [
          { provider: "gw", model: "gpt-5.4", effort: "high" },
          { provider: "gw", model: "gpt-5.4-mini", effort: "medium" },
        ],
        voice: { provider: null, key: { set: false, from: null }, from: "server" },
        executionMode: "acp", autoFailover: true,
        acp: { harness: "claude", model: "claude-sonnet-4-6", deviceId: "dev-mac", effort: "high", fallbackToModel: true, permissionMode: "auto", fallbacks: [] },
        subAssistant: { enabled: true, model: null, autoMemory: true, autoCalendar: true, autoWake: true },
        edited: true, warnings: [],
      };

      const WORK_AGENT = {
        key: "dev-mac/hc:demo-1", deviceId: "dev-mac", localId: "demo-1", title: "Demo Agent",
        harness: "codex", model: "gpt-5.4", status: "idle", isShell: false, updatedAt: 1,
      };

      function Stage() {
        const [cfg, setCfg] = useState(BASE_CFG);
        const [mainOpen, setMainOpen] = useState(false);
        const [workMode, setWorkMode] = useState(null);
        const [confirmOpen, setConfirmOpen] = useState(false);
        const [confirmInput, setConfirmInput] = useState("复核员");
        const [botModel, setBotModel] = useState(() => botModelToChat({ executionMode: "follow_main", thinkingEffort: "high", enabled: true }));
        const mainTriggerRef = useRef(null);
        const mainContainerRef = useRef(null);
        const mainPortalRef = useRef(null);
        const workTriggerRef = useRef(null);
        const composerRef = useRef(null);
        const toast = useToast();

        useEffect(() => {
          settingsStore.set({ server: DEMO_URL });
          liveStore.set((prev) => ({
            ...prev,
            devices: { "dev-mac": { id: "dev-mac", kind: "host", name: "主力 Mac", online: true, createdAt: 1, lastSeenAt: 1 } },
          }));
          const w = window as unknown as Record<string, unknown>;
          w.__setTheme = (theme: "light" | "dark") => {
            document.documentElement.setAttribute("data-theme", theme);
            document.documentElement.style.colorScheme = theme;
          };
          w.__setConfirm = (open: boolean) => setConfirmOpen(open);
          w.__fireToast = () => toast("已删除这条协作记录");
          w.__setWorkMode = (m: "model" | "thinking" | null) => setWorkMode(m);
        }, [toast]);

        const popoverBox = useAnchoredPopoverPosition({
          mode: mainOpen ? "model" : null,
          preferredWidth: 476,
          anchorRef: mainTriggerRef,
          containerRef: mainContainerRef,
          portalRef: mainPortalRef,
          onClose: () => setMainOpen(false),
        });

        const header = collabBotHeader({
          bot: { projectId: "reviewer", name: "复核员", ...botModel },
          chatModel: botModel,
          profile: { revision: "r-1", soul: "", memory: "", notes: "", routines: [] },
        });

        return (
          <div className="v3-root" style={{ padding: 20, background: "var(--page)", color: "var(--ink)", minHeight: "100vh", boxSizing: "border-box", display: "flex", flexDirection: "column", gap: 20 }}>
            <section className="assistant-pane-root" data-conversation="main" style={{ maxWidth: 760, width: "100%", marginInline: "auto", marginTop: 280 }}>
              <div ref={composerRef} className="composer-card" style={{ padding: 12, borderRadius: 16, border: "1px solid var(--divider)", background: "var(--surface)" }}>
                <div className="composer-tools" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <div className="asst-driver-picker-wrap" ref={mainContainerRef}>
                    <div className="composer-model-combo">
                      <button
                        ref={mainTriggerRef}
                        type="button"
                        className="composer-model-btn asst-driver-trigger"
                        data-testid="d4-main-model-trigger"
                        onClick={() => setMainOpen((v) => !v)}
                      >
                        <span className="composer-model-label truncate">{cfg.acp?.model || "Claude Sonnet 4.6"}</span>
                      </button>
                    </div>
                    {mainOpen && popoverBox ? createPortal(
                      <div
                        ref={mainPortalRef}
                        className="asst-popover-portal"
                        data-testid="d4-main-portal"
                        style={toAnchoredPopoverStyle(popoverBox)}
                      >
                        <PocketComposerArrival trigger={mainTriggerRef}>
                          <div className="asst-driver-popover is-unified" data-testid="d4-main-popover">
                            <AssistantUnifiedModelPopover
                              cfg={cfg}
                              harnesses={HARNESSES}
                              driverMode="model"
                              activeAgentKey={null}
                              onSelectAcp={(hId, mId, eff) => setCfg((prev) => ({ ...prev, executionMode: "acp", acp: { ...prev.acp, harness: hId, model: mId || "", effort: eff ?? prev.acp.effort } }))}
                              onSelectEffort={(eff) => setCfg((prev) => ({ ...prev, acp: { ...prev.acp, effort: eff || "" } }))}
                              onSelectHttpModel={(ref) => setCfg((prev) => ({ ...prev, executionMode: "model", models: ref ? [ref, ...prev.models.filter((x) => x.model !== ref.model)] : prev.models }))}
                              onSelectHttpEffort={(eff) => setCfg((prev) => ({ ...prev, models: prev.models.map((m, i) => (i === 0 ? { ...m, effort: eff } : m)) }))}
                              onOpenSettings={() => {}}
                              testId="d4-main-ump"
                            />
                          </div>
                        </PocketComposerArrival>
                      </div>,
                      document.body,
                    ) : null}
                  </div>

                  <CollabBotModelControls
                    settings={header}
                    disabled={false}
                    save={async (patch) => setBotModel((prev) => botModelToChat({ ...prev, ...patch }))}
                  />

                  <button
                    ref={workTriggerRef}
                    type="button"
                    className="composer-model-btn"
                    data-testid="d4-work-model-trigger"
                    onClick={() => setWorkMode((m) => (m ? null : "thinking"))}
                  >
                    <span className="truncate">GPT-5.4</span>
                  </button>
                  <ModelSwitchDropdown
                    open={workMode !== null}
                    mode={workMode ?? "model"}
                    onOpenChange={(v) => { if (!v) setWorkMode(null); }}
                    agent={WORK_AGENT}
                    anchorRef={workTriggerRef}
                    fallbackAnchorRef={composerRef}
                    currentModelHint="gpt-5.4"
                    currentThinkingHint="high"
                    onSelectModel={() => {}}
                    onSelectThinking={() => {}}
                  />
                </div>
              </div>
            </section>

            <section className="chat-scroll" style={{ maxWidth: 760, width: "100%", marginInline: "auto" }}>
              <div className="act-sub-card inset" data-testid="d4-subcard-done">
                <button type="button" className="act-sub-card-main" data-testid="d4-subcard-done-main">
                  <GitBranch size={13} className="act-sub-ic" />
                  <span className="act-sub-label truncate">子任务 · 核对协议与桌面样式</span>
                  <span className="act-sub-pill"><span className="sub-dot done" /><span>已完成</span></span>
                  <ChevronRight size={13} className="act-sub-chev" />
                </button>
                <button type="button" className="act-sub-aside-btn" data-testid="d4-subcard-done-aside" aria-label="在侧边栏打开">
                  <PanelRightOpen size={13} />
                </button>
              </div>
              <div className="act-sub-card inset" data-testid="d4-subcard-working">
                <button type="button" className="act-sub-card-main">
                  <GitBranch size={13} className="act-sub-ic" />
                  <span className="act-sub-label truncate">子任务 · 运行实机回归验证</span>
                  <span className="act-sub-pill working"><span className="sub-dot working" /><span>运行中</span></span>
                  <ChevronRight size={13} className="act-sub-chev" />
                </button>
                <button type="button" className="act-sub-aside-btn" aria-label="在侧边栏打开">
                  <PanelRightOpen size={13} />
                </button>
              </div>
            </section>

            {confirmOpen ? (
              <PocketModal
                open
                title="删除这位助理？"
                icon={<Trash2 size={18} />}
                tone="danger"
                width={440}
                className="cb-modal cb-confirm-modal"
                onOpenChange={setConfirmOpen}
              >
                <div className="cb-confirm-impact" role="note">
                  <strong>此操作不可撤销</strong>
                  <span>将永久删除全部话题、专属记忆、工作笔记、巡检与绑定。</span>
                </div>
                <label className="cb-field">
                  <span>请输入<code className="cb-confirm-token">复核员</code>确认删除</span>
                  <PocketInput
                    aria-label="确认助理名称"
                    value={confirmInput}
                    onChange={(e) => setConfirmInput(e.currentTarget.value)}
                  />
                </label>
                <div className="cb-actions cb-confirm-actions">
                  <PocketButton variant="ghost" onClick={() => setConfirmOpen(false)}>取消</PocketButton>
                  <PocketButton variant="danger" data-testid="d4-danger-confirm-btn" disabled={!confirmInput.trim()} onClick={() => setConfirmOpen(false)}>
                    确认删除
                  </PocketButton>
                </div>
              </PocketModal>
            ) : null}
          </div>
        );
      }

      document.documentElement.setAttribute("data-theme", "light");
      createRoot(document.getElementById("root")!).render(<StrictMode><ToastProvider><Stage /></ToastProvider></StrictMode>);
    `;

    const port = await reserveLoopbackPort();
    let vite: ViteDevServer | null = null;
    let cdp: SimpleCdp | null = null;

    try {
      vite = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir,
        logLevel: "error",
        server: { host: "127.0.0.1", port, strictPort: true },
        plugins: [
          {
            name: "t077-d4-harness",
            resolveId(id) { if (id === virtualUrl) return resolvedId; },
            load(id) { if (id === resolvedId) return harnessCode; },
            configureServer(srv) {
              srv.middlewares.use(async (req, res, next) => {
                if (req.url === "/__t077__.html") {
                  const raw = `<!doctype html><html><head><meta charset="utf-8"/></head><body><div id="root"></div><script type="module" src="${virtualUrl}"></script></body></html>`;
                  const html = await srv.transformIndexHtml(req.url, raw);
                  res.statusCode = 200;
                  res.setHeader("Content-Type", "text/html; charset=utf-8");
                  res.end(html);
                  return;
                }
                next();
              });
            },
          },
        ],
      });
      await vite.listen();
      cdp = await SimpleCdp.launch(chromeBin);
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/__t077__.html` });
      await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="d4-main-model-trigger"]'))`, "d4 harness mount");

      for (const theme of ["light", "dark"] as const) {
        await cdp.eval(`window.__setTheme("${theme}")`);

        // 1. Main Assistant Model/Effort Picker: compact 默认 button + zero horizontal jump on harness/effort clicks
        await cdp.eval(`document.querySelector('[data-testid="d4-main-model-trigger"]').click()`);
        await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="d4-main-ump"]'))`, `main picker (${theme})`);

        const mainOpenSnap = await cdp.eval<{
          trigLeft: number;
          popLeft: number;
          popRight: number;
          popWidth: number;
          origin: string;
          portalLeftVar: string;
          footAlign: string;
          defRect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
          defStyle: { height: string; minHeight: string; borderRadius: string; alignSelf: string; padding: string; whiteSpace: string };
          setRect: { top: number; bottom: number; height: number };
          defHitOk: boolean;
        }>(`(() => {
          const trig = document.querySelector('[data-testid="d4-main-model-trigger"]').getBoundingClientRect();
          const portal = document.querySelector('[data-testid="d4-main-portal"]');
          const pop = document.querySelector('[data-testid="d4-main-popover"]').getBoundingClientRect();
          const foot = document.querySelector('[data-testid="d4-main-ump"] .v3-ump-foot');
          const def = document.querySelector('[data-testid="d4-main-ump"] [data-testid="ump-default-thinking-btn"]');
          const setBtn = document.querySelector('[data-testid="d4-main-ump"] .v3-ump-settings-btn');
          const defR = def.getBoundingClientRect();
          const setR = setBtn.getBoundingClientRect();
          const cs = getComputedStyle(def);
          const hit = document.elementFromPoint(defR.left + defR.width / 2, defR.top + defR.height / 2);
          return {
            trigLeft: trig.left,
            popLeft: pop.left,
            popRight: pop.right,
            popWidth: pop.width,
            origin: getComputedStyle(portal).transformOrigin,
            portalLeftVar: portal.style.getPropertyValue("--composer-portal-left"),
            footAlign: getComputedStyle(foot).alignItems,
            defRect: { left: defR.left, top: defR.top, right: defR.right, bottom: defR.bottom, width: defR.width, height: defR.height },
            defStyle: { height: cs.height, minHeight: cs.minHeight, borderRadius: cs.borderRadius, alignSelf: cs.alignSelf, padding: cs.padding, whiteSpace: cs.whiteSpace },
            setRect: { top: setR.top, bottom: setR.bottom, height: setR.height },
            defHitOk: Boolean(hit && (hit === def || def.contains(hit))),
          };
        })()`);

        assert.ok(Math.abs(mainOpenSnap.popLeft - mainOpenSnap.trigLeft) <= 1, `(${theme}) popover must anchor to trigger left`);
        assert.ok(mainOpenSnap.popLeft >= 0 && mainOpenSnap.popRight <= 1280, `(${theme}) popover within viewport`);
        assert.ok(mainOpenSnap.origin.startsWith("0px "), `(${theme}) expected left transform-origin, got ${mainOpenSnap.origin}`);
        assert.ok(mainOpenSnap.portalLeftVar.endsWith("px"), `(${theme}) --composer-portal-left must be synced`);
        assert.equal(mainOpenSnap.footAlign, "center", `(${theme}) footer align-items must be center`);
        assert.equal(mainOpenSnap.defStyle.height, "28px");
        assert.equal(mainOpenSnap.defStyle.minHeight, "28px");
        assert.equal(mainOpenSnap.defStyle.borderRadius, "8px");
        assert.equal(mainOpenSnap.defStyle.alignSelf, "center");
        assert.equal(mainOpenSnap.defStyle.padding, "0px 10px");
        assert.equal(mainOpenSnap.defStyle.whiteSpace, "nowrap");
        assert.ok(mainOpenSnap.defRect.height >= 27 && mainOpenSnap.defRect.height <= 29, `(${theme}) 默认 height=${mainOpenSnap.defRect.height} must not stretch`);
        assert.ok(Math.abs(mainOpenSnap.defRect.height - mainOpenSnap.setRect.height) <= 1, `(${theme}) 默认 & 设置 height parity`);
        const defMidY = (mainOpenSnap.defRect.top + mainOpenSnap.defRect.bottom) / 2;
        const setMidY = (mainOpenSnap.setRect.top + mainOpenSnap.setRect.bottom) / 2;
        assert.ok(Math.abs(defMidY - setMidY) <= 1.5, `(${theme}) 默认 & 设置 centerline alignment`);
        assert.equal(mainOpenSnap.defHitOk, true, `(${theme}) 默认 button hit-test`);

        // Switch harnesses & click effort stops: ZERO horizontal popover jump
        for (const sel of [
          '[data-testid="d4-main-ump"] [data-testid="assistant-driver-acp-codex"]',
          '[data-testid="d4-main-ump"] [data-testid="assistant-driver-api-pane-btn"]',
          '[data-testid="d4-main-ump"] [data-testid="assistant-driver-acp-claude"]',
          '[data-testid="d4-main-ump"] [data-testid="ump-default-thinking-btn"]',
        ]) {
          await cdp.eval(`document.querySelector('${sel}').click()`);
          const nextRect = await cdp.eval<{ left: number; width: number }>(`(() => {
            const r = document.querySelector('[data-testid="d4-main-popover"]').getBoundingClientRect();
            return { left: r.left, width: r.width };
          })()`);
          assert.ok(Math.abs(nextRect.left - mainOpenSnap.popLeft) <= 0.5, `(${theme}) ${sel} caused horizontal jump: ${mainOpenSnap.popLeft} -> ${nextRect.left}`);
          assert.ok(Math.abs(nextRect.width - mainOpenSnap.popWidth) <= 0.5, `(${theme}) ${sel} caused width shift: ${mainOpenSnap.popWidth} -> ${nextRect.width}`);
        }

        // Close Main popover
        await cdp.eval(`document.querySelector('[data-testid="d4-main-model-trigger"]').click()`);
        await cdp.waitUntil(`!document.querySelector('[data-testid="d4-main-ump"]')`, "main picker closed");

        // 2. Collab Bot Model Picker: zero horizontal shift across harness switches + compact 默认 button
        await cdp.eval(`document.querySelector('[data-testid="collab-model-trigger"]').click()`);
        await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="collab-unified-model-popover"]'))`, `collab picker (${theme})`);
        const collabOpen = await cdp.eval<{ popLeft: number; popWidth: number; defH: number; defRadius: string }>(`(() => {
          const pop = document.querySelector('[data-testid="collab-unified-model-popover-shell"] .asst-driver-popover').getBoundingClientRect();
          const def = document.querySelector('[data-testid="collab-unified-model-popover"] [data-testid="ump-default-thinking-btn"]');
          const cs = getComputedStyle(def);
          return { popLeft: pop.left, popWidth: pop.width, defH: def.getBoundingClientRect().height, defRadius: cs.borderRadius };
        })()`);
        assert.ok(collabOpen.defH >= 27 && collabOpen.defH <= 29, `(${theme}) collab 默认 height=${collabOpen.defH}`);
        assert.equal(collabOpen.defRadius, "8px");
        await cdp.eval(`document.querySelector('[data-testid="collab-unified-model-popover"] [data-testid="assistant-driver-acp-codex"]').click()`);
        const collabAfter = await cdp.eval<{ popLeft: number; popWidth: number }>(`(() => {
          const pop = document.querySelector('[data-testid="collab-unified-model-popover-shell"] .asst-driver-popover').getBoundingClientRect();
          return { popLeft: pop.left, popWidth: pop.width };
        })()`);
        assert.ok(Math.abs(collabAfter.popLeft - collabOpen.popLeft) <= 1, `(${theme}) collab popover jumped horizontally`);
        assert.ok(Math.abs(collabAfter.popWidth - collabOpen.popWidth) <= 1, `(${theme}) collab popover width shifted`);
        await cdp.eval(`document.querySelector('[data-testid="collab-model-trigger"]').click()`);

        // 3. Work Mode ModelSwitchDropdown: anchors directly to trigger (never snaps to left=24) & stays anchored on mode toggle
        await cdp.eval(`document.querySelector('[data-testid="d4-work-model-trigger"]').click()`);
        await cdp.waitUntil(`Boolean(document.querySelector('.model-pop.is-effort-slider'))`, `work thinking pop (${theme})`);
        const workThinking = await cdp.eval<{ trigLeft: number; popLeft: number; popWidth: number }>(`(() => {
          const trig = document.querySelector('[data-testid="d4-work-model-trigger"]').getBoundingClientRect();
          const pop = document.querySelector('.model-pop.is-effort-slider').getBoundingClientRect();
          return { trigLeft: trig.left, popLeft: pop.left, popWidth: pop.width };
        })()`);
        assert.ok(Math.abs(workThinking.popLeft - workThinking.trigLeft) <= 1, `(${theme}) work thinking pop left=${workThinking.popLeft} != trigger=${workThinking.trigLeft}`);
        await cdp.eval(`document.querySelector('[data-testid="effort-slider-model-switch"]').click()`);
        await cdp.waitUntil(`Boolean(document.querySelector('.model-pop:not(.is-effort-slider)'))`, `work model pop (${theme})`);
        const workModel = await cdp.eval<{ popLeft: number; popRight: number }>(`(() => {
          const pop = document.querySelector('.model-pop:not(.is-effort-slider)').getBoundingClientRect();
          return { popLeft: pop.left, popRight: pop.right };
        })()`);
        assert.ok(Math.abs(workModel.popLeft - workThinking.trigLeft) <= 1, `(${theme}) work model switch jumped left`);
        assert.ok(workModel.popLeft >= 12 && workModel.popRight <= 1268);
        await cdp.eval(`window.__setWorkMode(null)`);

        // 4. SubLinkCard (.act-sub-card): calm porcelain/obsidian surface, 1px hairline border, ZERO cobalt blue
        const subSnap = await cdp.eval<{
          doneBg: RgbaTuple;
          doneBorderWidth: string;
          doneBorderColor: RgbaTuple;
          doneRadius: string;
          icColor: RgbaTuple;
          workingDotBg: RgbaTuple;
          doneHitOk: boolean;
          asideHitOk: boolean;
        }>(`(() => {
          const toRgba = (cssColor) => {
            const c = document.createElement('canvas');
            c.width = 1; c.height = 1;
            const ctx = c.getContext('2d');
            ctx.clearRect(0, 0, 1, 1);
            ctx.fillStyle = cssColor;
            ctx.fillRect(0, 0, 1, 1);
            const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
            return { r, g, b, a: a / 255 };
          };
          const card = document.querySelector('[data-testid="d4-subcard-done"]');
          const mainBtn = document.querySelector('[data-testid="d4-subcard-done-main"]');
          const asideBtn = document.querySelector('[data-testid="d4-subcard-done-aside"]');
          const cs = getComputedStyle(card);
          const mR = mainBtn.getBoundingClientRect();
          const aR = asideBtn.getBoundingClientRect();
          const mHit = document.elementFromPoint(mR.left + mR.width / 2, mR.top + mR.height / 2);
          const aHit = document.elementFromPoint(aR.left + aR.width / 2, aR.top + aR.height / 2);
          return {
            doneBg: toRgba(cs.backgroundColor),
            doneBorderWidth: cs.borderTopWidth,
            doneBorderColor: toRgba(cs.borderTopColor),
            doneRadius: cs.borderRadius,
            icColor: toRgba(getComputedStyle(card.querySelector('.act-sub-ic')).color),
            workingDotBg: toRgba(getComputedStyle(document.querySelector('[data-testid="d4-subcard-working"] .sub-dot.working')).backgroundColor),
            doneHitOk: Boolean(mHit && (mHit === mainBtn || mainBtn.contains(mHit))),
            asideHitOk: Boolean(aHit && (aHit === asideBtn || asideBtn.contains(aHit))),
          };
        })()`);
        assert.equal(subSnap.doneBorderWidth, "1px", `(${theme}) SubLinkCard requires crisp 1px hairline border`);
        assert.equal(subSnap.doneRadius, "10px");
        assert.ok(subSnap.doneBg.a > 0.9, `(${theme}) SubLinkCard must have an elevated neutral surface fill`);
        assert.ok(subSnap.doneBorderColor.a > 0.5, `(${theme}) SubLinkCard border must be visible`);
        assert.ok(subSnap.doneBg.b - subSnap.doneBg.r < 24, `(${theme}) SubLinkCard surface must not be cobalt blue: ${JSON.stringify(subSnap.doneBg)}`);
        assert.ok(subSnap.doneBorderColor.b - subSnap.doneBorderColor.r < 28, `(${theme}) SubLinkCard border must not be cobalt blue: ${JSON.stringify(subSnap.doneBorderColor)}`);
        assert.ok(subSnap.icColor.b - subSnap.icColor.r < 32, `(${theme}) SubLinkCard icon must not be cobalt blue: ${JSON.stringify(subSnap.icColor)}`);
        assert.ok(subSnap.workingDotBg.b - subSnap.workingDotBg.r < 32, `(${theme}) SubLinkCard working dot must not be cobalt blue: ${JSON.stringify(subSnap.workingDotBg)}`);
        assert.equal(subSnap.doneHitOk, true);
        assert.equal(subSnap.asideHitOk, true);

        // 5. Confirm/Delete Modal & Toast HUD: balanced sizing, 1px rim, WCAG AA+ danger contrast, zero overlap
        await cdp.eval(`window.__setConfirm(true);`);
        await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="d4-danger-confirm-btn"]'))`, `confirm (${theme})`);
        await cdp.eval(`window.__fireToast();`);
        await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="d4-danger-confirm-btn"]') && document.querySelector('.pk-toast-hud .toast-item'))`, `confirm+toast (${theme})`);
        const modalSnap = await cdp.eval<{
          dlgBorderW: string;
          closeW: number;
          closeH: number;
          dangerH: number;
          dangerFg: RgbaTuple;
          dangerBg: RgbaTuple;
          badgeRight: number;
          titleLeft: number;
          titleRight: number;
          closeLeft: number;
          toastZ: number;
          toastRect: { left: number; right: number; top: number; bottom: number };
        }>(`(() => {
          const toRgba = (cssColor) => {
            const c = document.createElement('canvas');
            c.width = 1; c.height = 1;
            const ctx = c.getContext('2d');
            ctx.clearRect(0, 0, 1, 1);
            ctx.fillStyle = cssColor;
            ctx.fillRect(0, 0, 1, 1);
            const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
            return { r, g, b, a: a / 255 };
          };
          const dlg = document.querySelector('.cb-confirm-modal');
          const closeBtn = dlg.querySelector('.pk-dialog-head .pk-icon-btn');
          const badge = dlg.querySelector('.pk-dialog-badge');
          const title = dlg.querySelector('.pk-dialog-title');
          const danger = document.querySelector('[data-testid="d4-danger-confirm-btn"]');
          const toastVp = document.querySelector('.pk-toast-hud');
          const toastItem = toastVp.querySelector('.toast-item');
          const cR = closeBtn.getBoundingClientRect();
          const bR = badge.getBoundingClientRect();
          const tR = title.getBoundingClientRect();
          const dR = danger.getBoundingClientRect();
          const tiR = toastItem.getBoundingClientRect();
          const dCs = getComputedStyle(danger);
          return {
            dlgBorderW: getComputedStyle(dlg).borderTopWidth,
            closeW: cR.width,
            closeH: cR.height,
            dangerH: dR.height,
            dangerFg: toRgba(dCs.color),
            dangerBg: toRgba(dCs.backgroundColor),
            badgeRight: bR.right,
            titleLeft: tR.left,
            titleRight: tR.right,
            closeLeft: cR.left,
            toastZ: Number(getComputedStyle(toastVp).zIndex) || 0,
            toastRect: { left: tiR.left, right: tiR.right, top: tiR.top, bottom: tiR.bottom },
          };
        })()`);
        assert.equal(modalSnap.dlgBorderW, "1px");
        assert.ok(modalSnap.closeW <= 34 && modalSnap.closeH <= 34, `(${theme}) close button must stay compact <=34px, got ${modalSnap.closeW}x${modalSnap.closeH}`);
        assert.ok(modalSnap.dangerH >= 34 && modalSnap.dangerH <= 38, `(${theme}) danger button height balanced ~36px, got ${modalSnap.dangerH}`);
        assert.ok(modalSnap.badgeRight <= modalSnap.titleLeft + 0.5, `(${theme}) badge must not collide with dialog title`);
        assert.ok(modalSnap.titleRight <= modalSnap.closeLeft + 0.5, `(${theme}) title must not collide with close button`);
        const ratio = contrastRatio(modalSnap.dangerFg, modalSnap.dangerBg);
        assert.ok(ratio >= 4.5, `(${theme}) danger button WCAG AA contrast >= 4.5, got ${ratio.toFixed(2)}`);
        assert.ok(modalSnap.toastZ >= 400, `(${theme}) toast HUD z-index must float cleanly above modal overlays`);
        assert.ok(modalSnap.toastRect.left >= 0 && modalSnap.toastRect.right <= 1280 && modalSnap.toastRect.top >= 0 && modalSnap.toastRect.bottom <= 800);
        await cdp.eval(`window.__setConfirm(false)`);
      }

      // Narrow viewport (480x760): zero horizontal clipping on model picker & compact 默认 button
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 480, height: 760, deviceScaleFactor: 1, mobile: false });
      await cdp.eval(`window.__setTheme("light"); document.querySelector('[data-testid="d4-main-model-trigger"]').click();`);
      await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="d4-main-ump"]'))`, "narrow picker");
      const narrowSnap = await cdp.eval<{ popLeft: number; popRight: number; defH: number }>(`(() => {
        const pop = document.querySelector('[data-testid="d4-main-popover"]').getBoundingClientRect();
        const def = document.querySelector('[data-testid="d4-main-ump"] [data-testid="ump-default-thinking-btn"]').getBoundingClientRect();
        return { popLeft: pop.left, popRight: pop.right, defH: def.height };
      })()`);
      assert.ok(narrowSnap.popLeft >= 0 && narrowSnap.popRight <= 480, `narrow popover clipped: [${narrowSnap.popLeft}, ${narrowSnap.popRight}]`);
      assert.ok(narrowSnap.defH >= 27 && narrowSnap.defH <= 29, `narrow 默认 height=${narrowSnap.defH}`);

      assert.deepEqual(cdp.pageErrors, [], `unexpected page errors: ${cdp.pageErrors.join("; ")}`);
      assert.deepEqual(cdp.consoleErrors, [], `unexpected console errors: ${cdp.consoleErrors.join("; ")}`);
    } finally {
      await cdp?.close();
      await vite?.close();
      try { fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: RM_RETRY_COUNT, retryDelay: RM_RETRY_DELAY_MS }); } catch { /* ignore */ }
    }
  });
});
