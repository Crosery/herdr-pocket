/**
 * Permanent P0 Regression Suite (v0.3.46-beta.13 Track 3 — TICK-B13-PROSE-NO-FOLD-NO-CLUTTER):
 * - Pure contract + 100-case seeded PBT for `resolveReadableAnchorLabel` (runtime whole-word
 *   recovery of persisted clipped handles up to 18 ASCII chars) and `selectUsefulInlineDetails`
 *   (deduplicating against main summary, dropping empty filler, capping at 3 concise rows).
 * - Real Vite + Real Headless Chrome Light & Dark x Wide (1280px) & Narrow (360px) verification:
 *   0 `条参考` fold toggles, 0 `已收起.*展开查看` bars, 0 `已收到，后续提醒已停止` green clutter,
 *   direct inline deduped details (<= 3 rows), reactive whole-word recovery of `Assistan`/`Colleagu`/
 *   `First Pr`/`Uniflo F`/`Analyz`, ack failure rollback + retry, 0 clip/occlusion/overflow/emoji.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  MAX_INLINE_DETAIL_ROWS,
  READABLE_ANCHOR_MAX_ASCII_CHARS,
  resolveReadableAnchorLabel,
  selectUsefulInlineDetails,
  stripLeadingDuplicateAnchorPrefixFromCandidates,
  type AssistantCollapsibleDetail,
} from "@herdr-pocket/protocol";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 20_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;
const RM_OPTS = { recursive: true, force: true, maxRetries: 12, retryDelay: 80 } as const;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const HARNESS_HTML_PATH = "/__p0_zero_fold_zero_clutter_harness.html";
const HARNESS_ENTRY_URL = "/src/__p0_zero_fold_zero_clutter_harness.tsx";
const HARNESS_VIRTUAL_FILE = path.join(DESKTOP_ROOT, "src", "__p0_zero_fold_zero_clutter_harness.tsx");

const WIDE_VP = { width: 1280, height: 860, containerWidthPx: 720, label: "wide-1280" } as const;
const NARROW_VP = { width: 360, height: 800, containerWidthPx: 360, label: "narrow-360" } as const;

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>Zero Fold Zero Acked Clutter</title></head>
<body style="margin:0;"><div id="root"></div><script type="module" src="${HARNESS_ENTRY_URL}"></script></body></html>`;

const HARNESS_TSX = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import type { Agent, Notice } from "@herdr-pocket/protocol";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/assistant-call.css";
import { AssistantInlineExtras, AssistantInlineProseNotice } from "./components/AssistantInlineProseNotice";
import { liveStore } from "./lib/store";

const BASE_TS = Date.parse("2026-12-23T21:10:00+08:00");

function makeLiveAgent(localId: string, title: string): Agent {
  return { key: "mac-studio/hc:" + localId, deviceId: "mac-studio", deviceName: "Studio-Mac", localId, title, harness: "claude-code", status: "working", isShell: false, updatedAt: BASE_TS, cwd: "/workspace/demo", source: "hc" } as Agent;
}

function seedLiveAgents(includeDelayedFirstPrinciples: boolean): void {
  const list: Agent[] = [
    makeLiveAgent("asst1", "Assistant"),
    makeLiveAgent("col1", "Colleague Communication"),
    makeLiveAgent("uni1", "Uniflo Fix Verification"),
    makeLiveAgent("ana1", "Analyze Build Logs"),
  ];
  if (includeDelayedFirstPrinciples) list.push(makeLiveAgent("fp1", "First Principles"));
  liveStore.set((prev) => ({ ...prev, agents: { "mac-studio": list }, rev: prev.rev + 1 }));
}

function makeInitialNotices(): Notice[] {
  return [
    {
      id: "b13-acked-urgent",
      ts: BASE_TS,
      kind: "blocked",
      title: "Assistan · 等待确认",
      body: "Assistan 已经整理好今晚切流方案，确认后即可进入发布。",
      verdict: "decide",
      agent: "mac-studio/hc:asst1",
      presentation: "inline_prose",
      triageTier: 2,
      urgent: true,
      incidentKey: "incident:b13-pre-acked",
      acknowledged: true,
      anchors: [{ id: "anc-asst", label: "Assistan", channel: "terminal", targetKind: "agent", targetId: "mac-studio/hc:asst1", status: "urgent" }],
      actions: [{ id: "act-pre-ack", label: "知道了", kind: "ack", targetId: "incident:b13-pre-acked", primary: true }],
    },
    {
      id: "b13-dedup-details",
      ts: BASE_TS + 60_000,
      kind: "blocked",
      title: "Colleagu · 核验结果",
      body: "Colleague Communication 完成了联调接口核验，只差你确认是否立刻放量。",
      verdict: "decide",
      agent: "mac-studio/hc:col1",
      presentation: "inline_prose",
      triageTier: 1,
      urgent: false,
      incidentKey: "incident:b13-retry-ack",
      acknowledged: false,
      anchors: [{ id: "anc-col", label: "Colleagu", channel: "terminal", targetKind: "agent", targetId: "mac-studio/hc:col1", status: "waiting" }],
      collapsibleDetails: [
        { id: "dup-repeat", label: "细节 1", summary: "Colleague Communication 完成了联调接口核验，只差你确认是否立刻放量。", status: "waiting" },
        { id: "dup-filler", label: "状态", summary: "还在跑", status: "running" },
        { id: "useful-1", label: "细节 2", summary: "延迟指标：P99 响应稳定在 38ms 以内", status: "done", targetKind: "agent", targetId: "mac-studio/hc:col1" },
        { id: "useful-2", label: "细节 3", summary: "灰度开关支持 10 秒内一键切回旧版", status: "done" },
        { id: "useful-3", label: "要点 2", summary: "已通知值班同学准备观察首批流量", status: "waiting" },
        { id: "useful-4-capped", label: "额外日志", summary: "第四条应被上限截断不撑高信息流", status: "info" },
      ],
      actions: [{ id: "act-retry-ack", label: "知道了", kind: "ack", targetId: "incident:b13-retry-ack", primary: true }],
    },
    {
      id: "b13-filler-only",
      ts: BASE_TS + 120_000,
      kind: "done",
      title: "First Pr · 巡检",
      body: "First Pr 刚做完依赖树复核，核心链路未发现异常。",
      verdict: "ok",
      agent: "mac-studio/hc:fp1",
      presentation: "inline_prose",
      triageTier: 0,
      anchors: [{ id: "anc-fp", label: "First Pr", channel: "terminal", targetKind: "agent", targetId: "mac-studio/hc:fp1", status: "done" }],
      collapsibleDetails: [
        { id: "f-only-1", label: "进展", summary: "First Pr 刚做完依赖树复核，核心链路未发现异常。", status: "done" },
        { id: "f-only-2", label: "详情", summary: "一切正常", status: "done" },
      ],
    },
    {
      id: "b13-q2",
      ts: BASE_TS + 180_000,
      kind: "done",
      title: "Uniflo F · 巡检",
      body: "Uniflo F 已完成会话增量采样，等待下一轮汇总。",
      verdict: "progress",
      agent: "mac-studio/hc:uni1",
      presentation: "inline_prose",
      triageTier: 0,
      anchors: [{ id: "anc-uni", label: "Uniflo F", channel: "terminal", targetKind: "agent", targetId: "mac-studio/hc:uni1", status: "running" }],
    },
    {
      id: "b13-q3",
      ts: BASE_TS + 240_000,
      kind: "done",
      title: "Analyz · 日志采样",
      body: "Analyze Build 日志分析完成本轮采样，错误率为零。",
      verdict: "ok",
      agent: "mac-studio/hc:ana1",
      presentation: "inline_prose",
      triageTier: 0,
      anchors: [{ id: "anc-ana", label: "Analyz", channel: "terminal", targetKind: "agent", targetId: "mac-studio/hc:ana1", status: "done" }],
      collapsibleDetails: [
        { id: "jump-a", label: "网关 A", summary: "正常", status: "done", targetKind: "agent", targetId: "mac-studio/hc:asst1" },
        { id: "jump-b", label: "网关 B", summary: "正常", status: "done", targetKind: "agent", targetId: "mac-studio/hc:col1" },
        { id: "jump-c", label: "任务 C", summary: "正常", status: "done", targetKind: "task", targetId: "task-c" },
      ],
    },
    {
      id: "b13-q4",
      ts: BASE_TS + 300_000,
      kind: "done",
      title: "Monitor · 巡检",
      body: "Monitor 常规健康检查完成，当前所有节点响应正常。",
      verdict: "ok",
      agent: "mac-studio/hc:mon-offline",
      presentation: "inline_prose",
      triageTier: 0,
      anchors: [{ id: "anc-mon", label: "Monitor", channel: "terminal", targetKind: "agent", targetId: "mac-studio/hc:mon-offline", status: "done" }],
    },
  ];
}

function HarnessApp() {
  const [epoch, setEpoch] = useState(0);
  const [containerWidth, setContainerWidth] = useState(720);
  const [notices, setNotices] = useState<Notice[]>(() => {
    seedLiveAgents(false);
    return makeInitialNotices();
  });
  const [extrasAcked, setExtrasAcked] = useState(false);
  const [failNextAck, setFailNextAck] = useState(true);
  const ackLogRef = React.useRef<Array<{ key: string; ok: boolean }>>([]);

  const handleAck = async (key: string) => {
    if (key === "incident:b13-retry-ack" && failNextAck) {
      setFailNextAck(false);
      ackLogRef.current.push({ key, ok: false });
      return { ok: false, error: "确认请求超时，请点击重试" };
    }
    ackLogRef.current.push({ key, ok: true });
    if (key === "incident:b13-extras") {
      setExtrasAcked(true);
      return { ok: true };
    }
    setNotices((prev) => prev.map((n) => (n.incidentKey === key ? { ...n, acknowledged: true } : n)));
    return { ok: true };
  };

  (window as unknown as Record<string, unknown>).__B13_HARNESS__ = {
    reset: (widthPx = 720) => {
      ackLogRef.current = [];
      seedLiveAgents(false);
      setContainerWidth(widthPx);
      setNotices(makeInitialNotices());
      setExtrasAcked(false);
      setFailNextAck(true);
      setEpoch((n) => n + 1);
    },
    pushFirstPrinciplesAgent: () => seedLiveAgents(true),
    getAckLog: () => ackLogRef.current,
  };

  return (
    <div key={epoch} className="assistant-pane-root" data-testid="b13-pane-root" style={{ width: containerWidth + "px", maxWidth: "100vw", minHeight: "100vh", background: "var(--page)", color: "var(--ink)", padding: containerWidth <= 380 ? "12px" : "18px 24px", boxSizing: "border-box" }}>
      <div className="chat-scroll asst-chat-scroll" style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
        {notices.map((notice) => (
          <AssistantInlineProseNotice key={notice.id} notice={notice} onOpenAgent={() => {}} onOpenTask={() => {}} onAckIncident={handleAck} />
        ))}
        <div data-testid="b13-extras-host">
          <AssistantInlineExtras
            summaryText="已把发布说明与校验摘要同步给你。"
            anchors={[{ id: "ex-uni", label: "Uniflo F", channel: "terminal", targetKind: "agent", targetId: "mac-studio/hc:uni1", status: "done" }]}
            collapsibleDetails={[
              { id: "ex-dup", label: "重复", summary: "已把发布说明与校验摘要同步给你。", status: "info" },
              { id: "ex-keep", label: "校验指纹", summary: "SHA-256 与构建清单完全一致", status: "done" },
            ]}
            actions={[{ id: "ex-ack", label: "知道了", kind: "ack", targetId: "incident:b13-extras" }]}
            incidentKey="incident:b13-extras" acknowledged={extrasAcked}
            onOpenAgent={() => {}} onOpenTask={() => {}} onAckIncident={handleAck}
          />
        </div>
      </div>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<HarnessApp />);
`;

function harnessPlugin(): Plugin {
  return {
    name: "p0-b13-zero-fold-harness",
    enforce: "pre",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url !== HARNESS_HTML_PATH) return next();
        server.transformIndexHtml(HARNESS_HTML_PATH, HARNESS_HTML)
          .then((html) => { res.statusCode = 200; res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(html); })
          .catch(next);
      });
    },
    resolveId: (id) => (id === HARNESS_ENTRY_URL || id === HARNESS_VIRTUAL_FILE ? HARNESS_VIRTUAL_FILE : null),
    load: (id) => (id === HARNESS_VIRTUAL_FILE ? HARNESS_TSX : null),
  };
}

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [
    ...(process.env.CHROME_PATH ? [process.env.CHROME_PATH] : []),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ];
  const home = os.homedir();
  for (const root of [process.env.PLAYWRIGHT_BROWSERS_PATH, path.join(home, "Library/Caches/ms-playwright"), path.join(home, ".cache/ms-playwright")]) {
    if (!root || !fs.existsSync(root)) continue;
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
  candidates.push("/Applications/Chromium.app/Contents/MacOS/Chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") return srv.close(() => reject(new Error("Failed to bind ephemeral port")));
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

class CleanCdpSession {
  readonly proc: ChildProcess;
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
      if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params.args) ? msg.params.args : [];
        const text = args.map((a) => (a && typeof a === "object" && "value" in a ? String((a as { value: unknown }).value) : "")).join(" ");
        this.consoleErrors.push(text || "console.error");
      } else if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(details?.exception?.description ?? details?.text ?? "uncaught exception");
      }
    });
  }

  static async launch(bin: string): Promise<CleanCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-b13-zero-fold-cdp-"));
    const proc = spawn(
      bin,
      [
        path.basename(bin).includes("headless-shell") ? "--headless" : "--headless=new",
        "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run",
        "--no-default-browser-check", "--disable-background-networking", "--disable-component-update",
        "--disable-sync", "--disable-extensions", "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`, "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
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
        const timer = setTimeout(() => finish(new Error(`Timed out waiting for Chrome DevTools port (${stderr.slice(0, 300)})`)), CHROME_BOOT_TIMEOUT_MS);
        const poll = setInterval(() => {
          const activePortFile = path.join(userDataDir, "DevToolsActivePort");
          if (!fs.existsSync(activePortFile)) return;
          const parsed = Number(fs.readFileSync(activePortFile, "utf8").split(/\r?\n/)[0]?.trim());
          if (Number.isInteger(parsed) && parsed > 0) finish(null, parsed);
        }, CDP_POLL_INTERVAL_MS);
        proc.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
          if (m?.[1]) finish(null, Number(m[1]));
        });
        proc.on("error", (err) => finish(err));
        proc.on("exit", (code) => finish(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 300)}`)));
      });

      let pageWs: string | undefined;
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline && !pageWs) {
        try {
          const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) });
          const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          pageWs = (targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0])?.webSocketDebuggerUrl;
        } catch {
          // retry until DevTools endpoint listens
        }
        if (!pageWs) await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
      }
      assert.ok(pageWs, "no CDP page target available");

      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        const wsTimer = setTimeout(() => reject(new Error("CDP WebSocket open timed out")), 5_000);
        ws.addEventListener("open", () => { clearTimeout(wsTimer); resolve(); }, { once: true });
        ws.addEventListener("error", () => { clearTimeout(wsTimer); reject(new Error("CDP WebSocket open failed")); }, { once: true });
      });

      const session = new CleanCdpSession(proc, ws, userDataDir);
      await session.send("Page.enable");
      await session.send("Runtime.enable");
      return session;
    } catch (err) {
      try { proc.stdout?.removeAllListeners(); proc.stdout?.destroy(); } catch { /* ignore */ }
      try { proc.stderr?.removeAllListeners(); proc.stderr?.destroy(); } catch { /* ignore */ }
      try { proc.kill("SIGKILL"); proc.unref?.(); } catch { /* ignore */ }
      try { fs.rmSync(userDataDir, RM_OPTS); } catch { /* ignore */ }
      throw err;
    }
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  }

  async setColorScheme(scheme: "light" | "dark"): Promise<void> {
    await this.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
    await this.eval(`document.documentElement.dataset.theme = ${JSON.stringify(scheme)};`);
    await this.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  }

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await this.waitUntil("document.readyState === 'complete'", "readyState complete");
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) {
      throw new Error(`Runtime.evaluate exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text || "unknown"}`);
    }
    return res.result?.value as T;
  }

  async waitUntil<T>(expression: string, label: string): Promise<T> {
    const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const val = await this.eval<T>(expression);
      if (val) return val;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    throw new Error(`Timed out waiting for: ${label} (pageErrors=${JSON.stringify(this.pageErrors)} consoleErrors=${JSON.stringify(this.consoleErrors)})`);
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    try {
      this.proc.stdout?.removeAllListeners();
      this.proc.stdout?.destroy();
      this.proc.stderr?.removeAllListeners();
      this.proc.stderr?.destroy();
    } catch { /* ignore */ }
    const waitExit = () =>
      new Promise<void>((resolve) => {
        if (this.proc.exitCode !== null || this.proc.killed) return resolve();
        const timer = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
        timer.unref?.();
        this.proc.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await waitExit();
    if (this.proc.exitCode === null) {
      try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
      await waitExit();
    }
    try { this.proc.unref?.(); } catch { /* ignore */ }
    try { fs.rmSync(this.userDataDir, RM_OPTS); } catch { /* ignore */ }
  }
}

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("P0 Track 3 Desktop: Zero Fold, Zero Acked Green Clutter, Direct Deduped Details & Runtime Clipped Handle Recovery", () => {
  test("resolveReadableAnchorLabel & selectUsefulInlineDetails satisfy deterministic & 100-case seeded PBT invariants", () => {
    assert.equal(READABLE_ANCHOR_MAX_ASCII_CHARS, 18);
    assert.equal(MAX_INLINE_DETAIL_ROWS, 3);

    assert.equal(resolveReadableAnchorLabel("Assistan", "Assistant"), "Assistant");
    assert.equal(resolveReadableAnchorLabel("Assistan", "Assistant Chat Flow"), "Assistant Chat");
    assert.equal(resolveReadableAnchorLabel("Colleagu", "Colleague Communication"), "Colleague");
    assert.equal(resolveReadableAnchorLabel("First Pr", "First Principles"), "First Principles");
    assert.equal(resolveReadableAnchorLabel("First Pr", "First Principles Deep Audit"), "First Principles");
    assert.equal(resolveReadableAnchorLabel("Uniflo F", "Uniflo Fix Verification"), "Uniflo Fix");
    assert.equal(resolveReadableAnchorLabel("Uniflo F", "Uniflo FrameworkArchitecture"), "Uniflo");
    assert.equal(resolveReadableAnchorLabel("Analyz", "Analyze Build Logs"), "Analyze Build Logs");
    assert.equal(resolveReadableAnchorLabel("AI Real-", "AI Real-time Voice Sync"), "AI Real-time Voice");
    assert.equal(resolveReadableAnchorLabel("博客平台 评审", "同一个标题的两个任务甲"), "博客平台 评审");
    assert.equal(resolveReadableAnchorLabel("Colleagu", undefined), "Colleagu");

    const rng = createMulberry32(0x0346_b130);
    const words = ["Assistant", "Colleague", "First", "Principles", "Uniflo", "Fix", "Analyze", "Monitor", "Relay", "Voice"];
    for (let i = 0; i < 100; i += 1) {
      const fullTitle = `${words[Math.floor(rng() * words.length)]!} ${words[Math.floor(rng() * words.length)]!} ${words[Math.floor(rng() * words.length)]!}`;
      const out = resolveReadableAnchorLabel(fullTitle.slice(0, 8), fullTitle);
      assert.ok(Array.from(out).length <= READABLE_ANCHOR_MAX_ASCII_CHARS, `recovered "${out}" exceeded 18 chars`);
      assert.ok(!/[-_/·:,]$/.test(out), `recovered "${out}" must not end with dangling punctuation`);
      assert.ok(!/\s[A-Za-z]$/.test(out), `recovered "${out}" must not leave trailing single-letter orphan`);
    }

    const detailInputs: AssistantCollapsibleDetail[] = [
      { id: "1", label: "重复", summary: "CI 构建刚完成全部验证，准备发布。" },
      { id: "2", label: "近似重复", summary: "CI 构建刚完成全部验证，目前准备发布" },
      { id: "3", label: "空套话", summary: "仍在运行" },
      { id: "4", label: "空", summary: "   " },
      { id: "5", label: "耗时", summary: "构建总耗时 42 秒" },
      { id: "6", label: "重复行", summary: "构建总耗时 42 秒" },
      { id: "7", label: "产物", summary: "已生成签名包" },
      { id: "8", label: "校验", summary: "SHA-256 核对一致" },
      { id: "9", label: "超上限", summary: "第四条有效细节应截断" },
    ];
    assert.deepEqual(
      selectUsefulInlineDetails(detailInputs, "CI 构建刚完成全部验证，准备发布。").map((d) => d.id),
      ["5", "7", "8"],
    );

    // P1-1: mechanical historical labels (细节 N / 要点 N) normalize cleanly & re-index post-filter
    const mechOut = selectUsefulInlineDetails(
      [
        { id: "m1", label: "细节 1", summary: "主正文已经说过这句话。" },
        { id: "m2", label: "细节 2", summary: "构建阶段：完成签名校验" },
        { id: "m3", label: "细节 3", summary: "无额外报错记录" },
        { id: "m4", label: "要点 2", summary: "日志归档已完成" },
      ],
      "主正文已经说过这句话。",
    );
    assert.deepEqual(
      mechOut.map((d) => ({ id: d.id, label: d.label, summary: d.summary })),
      [
        { id: "m2", label: "构建阶段", summary: "完成签名校验" },
        { id: "m3", label: "详情", summary: "无额外报错记录" },
        { id: "m4", label: "补充", summary: "日志归档已完成" },
      ],
    );
    for (const row of mechOut) assert.doesNotMatch(row.label, /^(?:细节|要点)\s*\d+$/);

    // QA P1-1: multi-candidate longest-first prefix stripping leaves 0 dangling fragments
    assert.equal(
      stripLeadingDuplicateAnchorPrefixFromCandidates("AI Real-time 在等你确认是否切流", ["AI Real-time Voice Sync", "AI Real-time Voice", "AI Real-"]),
      "在等你确认是否切流",
    );
    assert.equal(
      stripLeadingDuplicateAnchorPrefixFromCandidates("Uniflo F 已修完等待复测", ["Uniflo FrameworkArchitecture", "Uniflo", "Uniflo F"]),
      "已修完等待复测",
    );
    assert.equal(
      stripLeadingDuplicateAnchorPrefixFromCandidates("Analyze Build 完成本轮采样", ["Analyze Build Logs", "Analyze Build Logs", "Analyz"]),
      "完成本轮采样",
    );
    assert.equal(
      stripLeadingDuplicateAnchorPrefixFromCandidates("Colleague Communication 继续只读监听", ["Colleague Communication", "Colleague", "Colleagu"]),
      "继续只读监听",
    );

    // QA P1-2: jumpable agent/task rows with distinct targetId keep identical "正常" status & avoid filler drop
    const multiTargetOut = selectUsefulInlineDetails(
      [
        { id: "j1", label: "节点 A", summary: "正常", targetKind: "agent", targetId: "mac/hc:a1" },
        { id: "j1-dup", label: "节点 A", summary: "正常", targetKind: "agent", targetId: "mac/hc:a1" },
        { id: "j2", label: "节点 B", summary: "正常", targetKind: "agent", targetId: "mac/hc:a2" },
        { id: "j3", label: "任务 C", summary: "正常", targetKind: "task", targetId: "task-c" },
      ],
      "全部节点检查完毕。",
    );
    assert.deepEqual(multiTargetOut.map((d) => d.id), ["j1", "j2", "j3"]);
  });

  test("Real Vite + Headless Chrome (Light & Dark x Wide & Narrow): 0 fold toggles, 0 acked clutter, direct deduped details & reactive handle recovery", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser acceptance");

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-b13-zero-fold-vite-"));
    const vitePort = await reserveLoopbackPort();
    const vite: ViteDevServer = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      plugins: [harnessPlugin()],
    });
    await vite.listen();

    const browser = await CleanCdpSession.launch(chromeBin);
    t.after(async () => {
      await browser.close();
      try {
        browser.proc.stdout?.removeAllListeners();
        browser.proc.stdout?.destroy();
        browser.proc.stderr?.removeAllListeners();
        browser.proc.stderr?.destroy();
        browser.proc.unref?.();
      } catch { /* ignore */ }
      (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
      await vite.close();
      try { fs.rmSync(cacheDir, RM_OPTS); } catch { /* ignore */ }
    });

    await browser.setViewport(WIDE_VP.width, WIDE_VP.height);
    await browser.navigate(`http://127.0.0.1:${vitePort}${HARNESS_HTML_PATH}`);
    await browser.waitUntil(`document.querySelectorAll('[data-testid="assistant-inline-prose-item"]').length === 6`, "b13 harness mounted");

    const themeBgs: Record<string, string> = {};

    for (const scheme of ["light", "dark"] as const) {
      await browser.setColorScheme(scheme);

      for (const vp of [WIDE_VP, NARROW_VP] as const) {
        await browser.setViewport(vp.width, vp.height);
        await browser.eval(`window.__B13_HARNESS__.reset(${vp.containerWidthPx})`);
        await browser.waitUntil(`document.querySelectorAll('[data-testid="assistant-inline-prose-item"]').length === 6`, `${scheme}@${vp.label} reset`);

        const tag = `${scheme}@${vp.label}`;

        const initial = await browser.eval<{
          pageBg: string;
          noticeCount: number;
          foldToggleCount: number;
          quietGroupCount: number;
          ackedTagCount: number;
          preAckedMetaText: string;
          dedupRows: string[];
          jumpRowsCount: number;
          fillerOnlyDetailLists: number;
          extrasRows: string[];
          anchors: Record<string, string>;
          asstBodyText: string;
          colBodyText: string;
          anaBodyText: string;
          fullText: string;
          paneOverflowX: boolean;
          controls: Array<{ label: string; clipped: boolean; hitSelf: boolean; hitTag: string }>;
        }>(`(() => {
          const root = document.querySelector('[data-testid="b13-pane-root"]');
          const notices = Array.from(document.querySelectorAll('[data-testid="assistant-inline-prose-item"]'));
          const preAcked = notices[0];
          const dedupNotice = notices[1];
          const fillerOnly = notices[2];
          const extrasHost = document.querySelector('[data-testid="b13-extras-host"]');
          const paneRect = root.getBoundingClientRect();

          const anchors = {};
          for (const el of Array.from(root.querySelectorAll('[data-testid="inline-prose-anchor"]'))) {
            anchors[el.getAttribute('data-anchor-id') || ''] = (el.querySelector('.asst-inline-anchor-label')?.textContent || '').trim();
          }

          const controls = Array.from(root.querySelectorAll('button')).map((btn) => {
            btn.scrollIntoView({ block: 'center', inline: 'nearest' });
            const r = btn.getBoundingClientRect();
            const clipped = r.left < paneRect.left - 0.5 || r.right > paneRect.right + 0.5 || r.left < -0.5 || r.top < -0.5 || r.right > window.innerWidth + 0.5 || r.bottom > window.innerHeight + 0.5 || r.width <= 0 || r.height <= 0;
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return { label: (btn.textContent || '').trim(), clipped, hitSelf: Boolean(hit && (hit === btn || btn.contains(hit))), hitTag: hit ? hit.tagName + '.' + String(hit.className || '') : 'null' };
          });

          return {
            pageBg: getComputedStyle(root).backgroundColor,
            noticeCount: notices.length,
            foldToggleCount: document.querySelectorAll('[data-testid="inline-prose-fold-toggle"]').length,
            quietGroupCount: document.querySelectorAll('[data-testid="quiet-background-notice-group"]').length,
            ackedTagCount: document.querySelectorAll('[data-testid="inline-prose-acked-tag"]').length,
            preAckedMetaText: (preAcked.querySelector('.asst-inline-meta')?.textContent || '').trim(),
            dedupRows: Array.from(dedupNotice.querySelectorAll('[data-testid="inline-prose-detail-list"] .asst-inline-peek-row')).map((r) => (r.textContent || '').trim()),
            jumpRowsCount: notices[4].querySelectorAll('[data-testid="inline-prose-detail-list"] .asst-inline-peek-row').length,
            fillerOnlyDetailLists: fillerOnly.querySelectorAll('[data-testid="inline-prose-detail-list"]').length,
            extrasRows: Array.from(extrasHost.querySelectorAll('[data-testid="inline-prose-detail-list"] .asst-inline-peek-row')).map((r) => (r.textContent || '').trim()),
            anchors,
            asstBodyText: (preAcked.querySelector('.asst-inline-prose-text')?.textContent || '').trim(),
            colBodyText: (dedupNotice.querySelector('.asst-inline-prose-text')?.textContent || '').trim(),
            anaBodyText: (notices[4].querySelector('.asst-inline-prose-text')?.textContent || '').trim(),
            fullText: document.body.innerText || '',
            paneOverflowX: root.scrollWidth > root.clientWidth + 1,
            controls,
          };
        })()`);

        themeBgs[scheme] = initial.pageBg;

        // 1. Zero forced expanders & zero right-side acked green clutter
        assert.equal(initial.noticeCount, 6, `[${tag}] all 6 notices (including 4 consecutive Tier-0) render directly`);
        assert.equal(initial.foldToggleCount, 0, `[${tag}] zero inline-prose-fold-toggle buttons`);
        assert.equal(initial.quietGroupCount, 0, `[${tag}] zero quiet-background-notice-group bars`);
        assert.equal(initial.ackedTagCount, 0, `[${tag}] zero inline-prose-acked-tag green clutter`);
        assert.match(initial.preAckedMetaText, /^\d{2}:\d{2}$/, `[${tag}] pre-acknowledged notice meta must be quiet timestamp-only`);
        assert.equal(initial.fullText.includes("条参考"), false, `[${tag}] zero '条参考' text`);
        assert.equal(initial.fullText.includes("展开查看"), false, `[${tag}] zero '展开查看' text`);
        assert.equal(initial.fullText.includes("已收到，后续提醒已停止"), false, `[${tag}] zero '已收到，后续提醒已停止' text`);

        // 2. Direct inline deduplicated details (capped at 3, filler & summary repeats dropped, 0 mechanical 细节 N / 要点 N, multi-target jump preserved)
        assert.equal(initial.dedupRows.length, 3, `[${tag}] dedup notice must render top 3 useful rows directly inline`);
        assert.ok(initial.dedupRows[0]?.includes("延迟指标") && initial.dedupRows[0]?.includes("P99 响应稳定在 38ms 以内"));
        assert.ok(initial.dedupRows[1]?.includes("详情") && initial.dedupRows[1]?.includes("灰度开关支持 10 秒内一键切回旧版"));
        assert.ok(initial.dedupRows[2]?.includes("补充") && initial.dedupRows[2]?.includes("已通知值班同学准备观察首批流量"));
        assert.equal(/(?:细节|要点)\s*\d+/.test(initial.fullText), false, `[${tag}] zero mechanical '细节 N' / '要点 N' labels in DOM`);
        assert.equal(initial.jumpRowsCount, 3, `[${tag}] 3 distinct-targetId jumpable rows with identical '正常' summary must all survive`);
        assert.equal(initial.dedupRows.some((r) => r.includes("还在跑")), false, `[${tag}] empty filler must be dropped`);
        assert.equal(initial.dedupRows.some((r) => r.includes("第四条应被上限截断")), false, `[${tag}] 4th useful row must respect 3-row cap`);
        assert.equal(initial.fillerOnlyDetailLists, 0, `[${tag}] duplicate/filler-only details must render 0 detail list`);
        assert.equal(initial.extrasRows.length, 1, `[${tag}] AssistantInlineExtras must dedupe repeated summary and render 1 useful row`);
        assert.ok(initial.extrasRows[0]?.includes("SHA-256"));

        // 3. Runtime recovery of historically persisted clipped handles from liveStore (and zero stutter / zero dangling words)
        assert.equal(initial.anchors["anc-asst"], "Assistant", `[${tag}] 'Assistan' must recover to 'Assistant'`);
        assert.equal(initial.anchors["anc-col"], "Colleague", `[${tag}] 'Colleagu' must recover to 'Colleague'`);
        assert.equal(initial.anchors["anc-uni"], "Uniflo Fix", `[${tag}] 'Uniflo F' must recover to 'Uniflo Fix'`);
        assert.equal(initial.anchors["anc-ana"], "Analyze Build Logs", `[${tag}] 'Analyz' must recover to 'Analyze Build Logs'`);
        assert.equal(initial.anchors["ex-uni"], "Uniflo Fix", `[${tag}] AssistantInlineExtras 'Uniflo F' must recover to 'Uniflo Fix'`);
        assert.equal(initial.anchors["anc-fp"], "First Pr", `[${tag}] before live snapshot arrives, 'First Pr' stays safe fallback`);
        assert.equal(initial.asstBodyText.includes("Assistan"), false, `[${tag}] legacy 'Assistan' stutter must be stripped`);
        assert.equal(initial.colBodyText.includes("Communication"), false, `[${tag}] full liveTitle 'Colleague Communication' must strip cleanly with 0 leftover 'Communication'`);
        assert.equal(initial.anaBodyText.includes("Build"), false, `[${tag}] multi-word 'Analyze Build' must strip cleanly with 0 leftover 'Build'`);
        assert.match(initial.asstBodyText, /^已经整理好今晚切流方案/);
        assert.match(initial.colBodyText, /^完成了联调接口核验/);
        assert.match(initial.anaBodyText, /^日志分析完成本轮采样/);

        // 4. Reactive liveStore update: when First Principles arrives later, 'First Pr' upgrades live!
        await browser.eval(`window.__B13_HARNESS__.pushFirstPrinciplesAgent()`);
        await browser.waitUntil(
          `(document.querySelector('[data-anchor-id="anc-fp"] .asst-inline-anchor-label')?.textContent || '').trim() === 'First Principles'`,
          `${tag} First Pr reactively recovered to First Principles`,
        );

        // 5. Interactive ack failure rollback -> retry success -> quiet timestamp, 0 green clutter
        await browser.eval(`document.querySelectorAll('[data-testid="assistant-inline-prose-item"]')[1].querySelector('[data-testid="inline-action-ack"]').click()`);
        await browser.waitUntil(
          `document.querySelectorAll('[data-testid="assistant-inline-prose-item"]')[1].querySelector('[data-testid="inline-prose-ack-error"]') !== null`,
          `${tag} ack error rendered on failure`,
        );
        await browser.eval(`document.querySelectorAll('[data-testid="assistant-inline-prose-item"]')[1].querySelector('[data-testid="inline-action-ack"]').click()`);
        await browser.waitUntil(
          `document.querySelectorAll('[data-testid="assistant-inline-prose-item"]')[1].getAttribute('data-acked') === '1'`,
          `${tag} ack retry succeeded`,
        );
        await browser.eval(`document.querySelector('[data-testid="b13-extras-host"] [data-testid="inline-action-ack"]').click()`);
        await browser.waitUntil(
          `document.querySelector('[data-testid="b13-extras-host"] [data-testid="inline-action-ack"]') === null`,
          `${tag} extras ack succeeded quietly`,
        );

        const postAck = await browser.eval<{ notice2Meta: string; ackedTagCount: number; hasGreenClutter: boolean }>(`(() => ({
          notice2Meta: (document.querySelectorAll('[data-testid="assistant-inline-prose-item"]')[1].querySelector('.asst-inline-meta')?.textContent || '').trim(),
          ackedTagCount: document.querySelectorAll('[data-testid="inline-prose-acked-tag"]').length,
          hasGreenClutter: (document.body.innerText || '').includes('已收到，后续提醒已停止'),
        }))()`);
        assert.match(postAck.notice2Meta, /^\d{2}:\d{2}$/, `[${tag}] newly acknowledged notice meta must stay quiet timestamp-only`);
        assert.equal(postAck.ackedTagCount, 0);
        assert.equal(postAck.hasGreenClutter, false);

        // 6. Zero overflow, zero emojis, zero clipping, zero occlusion
        assert.equal(initial.paneOverflowX, false, `[${tag}] zero horizontal overflow`);
        assert.equal(EMOJI_RE.test(initial.fullText), false, `[${tag}] zero emojis`);
        for (const ctrl of initial.controls) {
          assert.equal(ctrl.clipped, false, `[${tag}] control "${ctrl.label}" clipped`);
          assert.equal(ctrl.hitSelf, true, `[${tag}] control "${ctrl.label}" occluded by ${ctrl.hitTag}`);
        }
      }
    }

    assert.notEqual(themeBgs.light, themeBgs.dark, `Light and Dark backgrounds must differ (${JSON.stringify(themeBgs)})`);
    assert.deepEqual(browser.pageErrors, [], `unexpected page errors: ${browser.pageErrors.join(" | ")}`);
    assert.deepEqual(browser.consoleErrors, [], `unexpected console errors: ${browser.consoleErrors.join(" | ")}`);
  });
});
