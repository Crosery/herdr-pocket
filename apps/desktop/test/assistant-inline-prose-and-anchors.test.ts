import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION,
  type Agent,
  type AssistantItem,
  type AssistantState,
  type Device,
  type Notice,
} from "@herdr-pocket/protocol";
import {
  formatDeliveredChannelsLabel,
  formatOriginSourceBadge,
  isInlineProseNotice,
  parseInlineMarkdownRuns,
  splitProseWithAnchors,
} from "../src/lib/assistantInlineProse.ts";
import {
  formatMobileDeliveredChannels,
  formatMobileOriginBadge,
  isMobileInlineProseNotice,
  parseMobileInlineMarkdownRuns,
  resolveMobileDotColorKey,
  resolveMobileNoticeAnchorStatus,
  splitMobileProseWithAnchors,
} from "../../mobile/src/lib/assistantInlineProse.ts";

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MOBILE_ROOT = path.resolve(DESKTOP_ROOT, "../mobile");
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const WIDE_VIEWPORT = { width: 1280, height: 860 } as const;
const NARROW_VIEWPORT = { width: 430, height: 844 } as const;

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ];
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

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  if (len < 126) {
    const header = Buffer.from([0x81, len]);
    return Buffer.concat([header, payload]);
  }
  if (len < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

function decodeMaskedClientTextFrames(buf: Buffer): string[] {
  const messages: string[] = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset]! & 0x0f;
    const masked = (buf[offset + 1]! & 0x80) !== 0;
    let payloadLen = buf[offset + 1]! & 0x7f;
    let cursor = offset + 2;
    if (payloadLen === 126) {
      if (cursor + 2 > buf.length) break;
      payloadLen = buf.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buf.length) break;
      payloadLen = Number(buf.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buf.length) break;
    const mask = masked ? buf.subarray(cursor, cursor + 4) : null;
    cursor += maskLen;
    const data = Buffer.from(buf.subarray(cursor, cursor + payloadLen));
    if (mask) {
      for (let i = 0; i < data.length; i += 1) {
        data[i] = data[i]! ^ mask[i % 4]!;
      }
    }
    if (opcode === 0x01) {
      messages.push(data.toString("utf8"));
    }
    offset = cursor + payloadLen;
  }
  return messages;
}

async function allocateEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to resolve ephemeral loopback port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

class MinimalCdpBrowser {
  private proc: ChildProcess;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly consoleErrors: string[] = [];
  readonly pageExceptions: string[] = [];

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
      if (msg.method === "Runtime.consoleAPICalled") {
        const type = msg.params?.type;
        if (type === "error") {
          const args = Array.isArray(msg.params?.args) ? msg.params.args : [];
          const text = args
            .map((a) => (a && typeof a === "object" && "value" in a ? String((a as { value: unknown }).value) : ""))
            .join(" ");
          // Filter ONLY codec-less Linux Chromium <video> fallback log; keep every other console error fatal.
          if (text.trim() !== "[app.resource] failed to load <video>") {
            this.consoleErrors.push(text || "console.error");
          }
        }
      } else if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageExceptions.push(details?.exception?.description ?? details?.text ?? "uncaught exception");
      }
    });
  }

  static async launch(bin: string): Promise<MinimalCdpBrowser> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-inline-prose-cdp-"));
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
          () => finish(new Error(`Timed out waiting for Chrome DevTools port (${stderr.slice(0, 300)})`)),
          20_000,
        );
        const poll = setInterval(() => {
          const activePortFile = path.join(userDataDir, "DevToolsActivePort");
          if (!fs.existsSync(activePortFile)) return;
          const firstLine = fs.readFileSync(activePortFile, "utf8").split(/\r?\n/)[0]?.trim();
          const parsed = Number(firstLine);
          if (Number.isInteger(parsed) && parsed > 0) finish(null, parsed);
        }, 40);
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
      const listDeadline = Date.now() + 8_000;
      while (Date.now() < listDeadline) {
        try {
          const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, {
            signal: AbortSignal.timeout(2_000),
          });
          const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
          if (pageTarget?.webSocketDebuggerUrl) {
            pageWs = pageTarget.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry until DevTools HTTP endpoint accepts connections
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(pageWs, "no CDP page target available");

      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        const wsTimer = setTimeout(() => reject(new Error("CDP WebSocket open timed out")), 5_000);
        ws.addEventListener("open", () => {
          clearTimeout(wsTimer);
          resolve();
        }, { once: true });
        ws.addEventListener("error", () => {
          clearTimeout(wsTimer);
          reject(new Error("CDP WebSocket open failed"));
        }, { once: true });
      });

      const browser = new MinimalCdpBrowser(proc, ws, userDataDir);
      await browser.send("Page.enable");
      await browser.send("Runtime.enable");
      return browser;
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
      this.pending.set(id, { resolve, reject });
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

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime.evaluate exception: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "unknown"}`,
      );
    }
    return res.result?.value as T;
  }

  async waitFor(expression: string, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.eval<boolean>(`Boolean(${expression})`).catch(() => false);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 70));
    }
    const diag = await this.eval<string>(
      `JSON.stringify({ href: location.href, readyState: document.readyState, notices: document.querySelectorAll('[data-testid="assistant-inline-prose-notice"]').length, text: (document.body?.innerText || "").slice(0, 320) })`,
    ).catch((e) => String(e));
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for: ${expression}\nDIAG: ${diag}\nCONSOLE_ERRORS: ${JSON.stringify(this.consoleErrors)}\nPAGE_EXCEPTIONS: ${JSON.stringify(this.pageExceptions)}`,
    );
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    try {
      this.proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function buildWave2AssistantFixtures(now: number): {
  devices: Device[];
  agents: Agent[];
  state: AssistantState;
} {
  const hostDevice: Device = {
    id: "mac-studio",
    name: "Studio-Mac",
    kind: "host",
    online: true,
    lastSeen: now,
  };
  const barAgent: Agent = {
    key: "mac-studio/hc:bar01",
    deviceId: "mac-studio",
    deviceName: "Studio-Mac",
    localId: "bar01",
    sessionKey: "claude:bar_gateway_01",
    title: "酒馆出酒网关",
    harness: "claude-code",
    workspace: "/workspace/demo-bar",
    status: "waiting",
    statusSince: now - 30_000,
    startedAt: now - 600_000,
    lastLine: "gateway heartbeat timeout on dispenser #1",
    hasTerminal: true,
  };

  const urgentNotice: Notice = {
    id: "n-urgent-wechat-1",
    ts: now - 25_000,
    kind: "blocked",
    title: "酒馆店长微信急找",
    body: "酒馆店长刚在 [[anchor:anc-wx-1]] 急找你，说 1 号吧台出酒机离线打不出酒；我先查了 [[anchor:anc-agent-1]] 的 **网络心跳超时** 日志（节点 `node-bar-01`）[[anchor:ghost_unknown]]，确认是网关掉线。现在只需你拍板是立刻重启网关，还是先切 2 号备用酒头。",
    verdict: "decide",
    agent: barAgent.key,
    presentation: "inline_prose",
    triageTier: 2,
    urgent: true,
    incidentKey: "incident:chrome-bar-offline",
    dedupKey: "incident:chrome-bar-offline",
    acknowledged: false,
    deliveredChannels: ["phone_push", "desktop_notify", "feishu"],
    origin: {
      channel: "wechat",
      chatType: "dm",
      sender: "酒馆店长",
      threadId: "wx_bar_mgr",
      direction: "outbound_reachout",
      deliveredChannels: ["phone_push", "desktop_notify", "feishu"],
    },
    anchors: [
      {
        id: "anc-wx-1",
        label: "微信 · 酒馆店长",
        channel: "wechat",
        targetKind: "channel_thread",
        targetId: "wx_bar_mgr",
        status: "urgent",
        detail: "原会话：微信私聊 · 酒馆店长（已同步手机与飞书兜底）",
      },
      {
        id: "anc-agent-1",
        label: "终端 · 酒馆出酒网关",
        channel: "terminal",
        targetKind: "agent",
        targetId: barAgent.key,
        status: "urgent",
        detail: "一键直达实时终端",
      },
    ],
    collapsibleDetails: [
      {
        id: "d-1",
        label: "1 号吧台出酒机",
        summary: "心跳连续超时 3 次（19:12 起失联）",
        status: "urgent",
        targetKind: "agent",
        targetId: barAgent.key,
      },
      {
        id: "d-2",
        label: "2 号备用酒头",
        summary: "在线可用，随时可切换顶上",
        status: "done",
      },
    ],
    actions: [
      {
        id: "act-ack-1",
        label: "知道了",
        kind: "ack",
        targetId: "incident:chrome-bar-offline",
        primary: true,
      },
      {
        id: "act-open-1",
        label: "打开终端",
        kind: "open_agent",
        targetId: barAgent.key,
      },
    ],
  };

  const waitingNotice: Notice = {
    id: "n-waiting-confirm-2",
    ts: now - 15_000,
    kind: "blocked",
    title: "等待你确认发布窗口",
    body: "刚才在 [[anchor:anc-agent-2]] 跑完了全套检查，发版前只差你确认是否立刻切流。",
    verdict: "decide",
    agent: barAgent.key,
    presentation: "inline_prose",
    triageTier: 1,
    urgent: false,
    anchors: [
      {
        id: "anc-agent-2",
        label: "终端 · 酒馆出酒网关",
        channel: "terminal",
        targetKind: "agent",
        targetId: barAgent.key,
        status: "waiting",
      },
    ],
    actions: [
      {
        id: "act-open-2",
        label: "查看详情",
        kind: "open_agent",
        targetId: barAgent.key,
      },
    ],
  };

  const autonomousSummaryNotice: Notice = {
    id: "n-auto-done-3",
    ts: now - 8_000,
    kind: "done",
    title: "夜间常规维护已自行收尾",
    body: "刚顺手把 3 项日常巡检都跑通收尾了，一切正常不用你操心。",
    verdict: "ok",
    presentation: "inline_prose",
    triageTier: 1,
    urgent: false,
    anchors: [
      {
        id: "anc-auto-1",
        label: "日常巡检汇总",
        channel: "system",
        targetKind: "none",
        status: "done",
      },
    ],
    collapsibleDetails: [
      { id: "auto-d1", label: "日志归档", summary: "已压缩释放 1.2GB", status: "done" },
      { id: "auto-d2", label: "依赖漏洞扫描", summary: "0 高危项", status: "done" },
      { id: "auto-d3", label: "备份校验", summary: "SHA-256 全部一致", status: "done" },
    ],
    // Human-only action button discipline: autonomous done summaries emit ZERO action buttons
  };

  const items: AssistantItem[] = [
    {
      id: "u-wx-mirror-1",
      ts: now - 30_000,
      role: "user",
      text: "[微信] 1 号吧台出酒机离线打不出酒，急找老板！",
      via: "text",
      triageTier: 2,
      origin: {
        channel: "wechat",
        chatType: "dm",
        sender: "酒馆店长",
        threadId: "wx_bar_mgr",
        direction: "inbound",
      },
    },
    {
      id: "a-notice-1",
      ts: urgentNotice.ts,
      role: "assistant",
      text: urgentNotice.body,
      notice: urgentNotice,
      origin: urgentNotice.origin,
      triageTier: 2,
      anchors: urgentNotice.anchors,
    },
    {
      id: "a-notice-2",
      ts: waitingNotice.ts,
      role: "assistant",
      text: waitingNotice.body,
      notice: waitingNotice,
      triageTier: 1,
      anchors: waitingNotice.anchors,
    },
    {
      id: "a-notice-3",
      ts: autonomousSummaryNotice.ts,
      role: "assistant",
      text: autonomousSummaryNotice.body,
      notice: autonomousSummaryNotice,
      triageTier: 1,
      anchors: autonomousSummaryNotice.anchors,
    },
    {
      id: "a-feishu-mirror-4",
      ts: now - 4_000,
      role: "assistant",
      text: "已同步给飞书值班通道，随时等你拍板。",
      via: "text",
      triageTier: 1,
      incidentKey: "incident:ordinary-extra-ack",
      acknowledged: false,
      origin: {
        channel: "feishu",
        chatType: "dm",
        sender: "值班飞书",
        direction: "outbound_reply",
        deliveredChannels: ["feishu"],
      },
      actions: [
        {
          id: "act-extra-ack",
          label: "确认同步",
          kind: "ack",
          targetId: "incident:ordinary-extra-ack",
        },
      ],
    },
  ];

  return {
    devices: [hostDevice],
    agents: [barAgent],
    state: {
      items,
      busy: false,
      ready: true,
      voice: false,
      reminders: [],
      settings: { confirm: "never" },
    },
  };
}

describe("Wave 2 Module #2: Inline Natural Prose + Semantic Status Dots + Clickable Anchors (Desktop & Mobile)", () => {
  test("Desktop & Mobile inline-prose helpers preserve legacy card compatibility and monochrome parity", () => {
    const legacyNotice: Notice = {
      id: "leg-1",
      kind: "done",
      title: "构建完成",
      body: "测试已通过",
      details: "all green",
      agent: "dev/hc:1",
      verdict: "ok",
      ts: 1_700_000_000_000,
    };
    assert.equal(isInlineProseNotice(legacyNotice), false, "legacy Notice without Wave 2 metadata must stay on legacy card fallback");
    assert.equal(isMobileInlineProseNotice(legacyNotice), false, "Mobile parity: legacy Notice stays on legacy card fallback");

    const wave2Notice: Notice = {
      ...legacyNotice,
      id: "w2-1",
      presentation: "inline_prose",
      triageTier: 2,
      urgent: true,
      origin: { channel: "wechat", chatType: "dm", sender: "酒馆店长" },
      anchors: [
        { id: "a1", label: "微信 · 酒馆店长", channel: "wechat", targetKind: "channel_thread", status: "urgent" },
        { id: "a2", label: "终端 · 酒馆网关", channel: "terminal", targetKind: "agent", targetId: "dev/hc:1", status: "urgent" },
      ],
      actions: [
        { id: "act1", label: "知道了", kind: "ack", targetId: "inc:1", primary: true },
      ],
      deliveredChannels: ["phone_push", "feishu", "qq"],
    };
    assert.equal(isInlineProseNotice(wave2Notice), true);
    assert.equal(isMobileInlineProseNotice(wave2Notice), true);
    assert.equal(resolveMobileNoticeAnchorStatus(wave2Notice), "urgent");
    assert.equal(resolveMobileDotColorKey("urgent"), "error");
    assert.equal(resolveMobileDotColorKey("waiting"), "warn");
    assert.equal(resolveMobileDotColorKey("done"), "mint");

    const { segments, unreferencedAnchors } = splitProseWithAnchors(
      "刚才 [[anchor:a1]] 急找你，已定位 **关键故障** [[anchor:ghost_unknown]] 并查过 `node-01`。",
      wave2Notice.anchors ?? [],
    );
    assert.equal(segments.filter((s) => s.kind === "anchor").length, 1, "matched token embeds inline inside prose");
    assert.equal(unreferencedAnchors.length, 1, "unreferenced anchor collects cleanly without dropping");
    assert.equal(unreferencedAnchors[0]?.id, "a2");
    const joinedText = segments.filter((s) => s.kind === "text").map((s) => s.text).join("");
    assert.equal(joinedText.includes("[[anchor:"), false, "P1-6: unknown [[anchor:ghost_unknown]] placeholder must be cleanly stripped");

    const mdRuns = parseInlineMarkdownRuns("定位 **关键故障** 节点 `node-01` 和 *细节*");
    assert.ok(mdRuns.some((r) => r.kind === "bold" && r.text === "关键故障"));
    assert.ok(mdRuns.some((r) => r.kind === "code" && r.text === "node-01"));
    assert.ok(mdRuns.some((r) => r.kind === "italic" && r.text === "细节"));

    const mobileSplit = splitMobileProseWithAnchors(
      "刚才 [[anchor:a1]] 急找你 [[anchor:ghost_unknown]]，我已排查完成。",
      wave2Notice.anchors ?? [],
    );
    assert.equal(mobileSplit.segments.filter((s) => s.kind === "anchor").length, 1);
    assert.equal(mobileSplit.unreferencedAnchors.length, 1);
    assert.equal(
      mobileSplit.segments.filter((s) => s.kind === "text").map((s) => s.text).join("").includes("[[anchor:"),
      false,
      "P1-6 Mobile parity: unknown [[anchor:...]] placeholder must be cleanly stripped",
    );
    const mobileMdRuns = parseMobileInlineMarkdownRuns("定位 **关键故障** `node-01`");
    assert.ok(mobileMdRuns.some((r) => r.kind === "bold" && r.text === "关键故障"));
    assert.ok(mobileMdRuns.some((r) => r.kind === "code" && r.text === "node-01"));

    assert.equal(formatOriginSourceBadge(wave2Notice.origin), "来自 微信 · 酒馆店长");
    assert.equal(formatMobileOriginBadge(wave2Notice.origin), "来自 微信 · 酒馆店长");
    assert.equal(formatDeliveredChannelsLabel(wave2Notice.deliveredChannels), "已同步 手机推送 · 飞书 · QQ");
    assert.equal(formatMobileDeliveredChannels(wave2Notice.deliveredChannels), "已同步 手机推送 · 飞书 · QQ");

    // Static purity + P0-4 / P1-5 / P2-4 wiring contract checks
    const desktopCompSrc = fs.readFileSync(path.join(DESKTOP_ROOT, "src/components/AssistantInlineProseNotice.tsx"), "utf8");
    const desktopCssSrc = fs.readFileSync(path.join(DESKTOP_ROOT, "src/styles/assistant-call.css"), "utf8");
    const mobileNoticeSrc = fs.readFileSync(path.join(MOBILE_ROOT, "src/components/notice.tsx"), "utf8");
    const mobileTabSrc = fs.readFileSync(path.join(MOBILE_ROOT, "src/app/(tabs)/index.tsx"), "utf8");
    const mobileAsstLibSrc = fs.readFileSync(path.join(MOBILE_ROOT, "src/lib/assistant.ts"), "utf8");

    assert.equal(EMOJI_RE.test(desktopCompSrc), false, "Desktop inline prose component must contain 0 emojis");
    assert.equal(EMOJI_RE.test(desktopCssSrc), false, "assistant-call.css must contain 0 emojis");
    assert.equal(EMOJI_RE.test(mobileNoticeSrc), false, "Mobile notice.tsx must contain 0 emojis");
    assert.equal(EMOJI_RE.test(mobileTabSrc), false, "Mobile (tabs)/index.tsx must contain 0 emojis");
    assert.equal(/#(?:fff|ffffff|000|000000)\b/i.test(desktopCssSrc), false, "assistant-call.css must use tokens only (0 raw #fff/#000)");
    assert.equal(/position\s*:\s*["']?(?:sticky|absolute)/i.test(mobileNoticeSrc), false, "Mobile notice.tsx must have 0 sticky/absolute positioning");
    // P2-4: soft .is-acked CSS styling
    assert.match(desktopCssSrc, /\.bubble-row\.assistant\.is-inline-prose\.is-acked/, "P2-4: .is-acked must dim urgent red dot glow");
    // P0-4 & P1-5: Mobile rollback + MobileInlineExtras + all action kinds wired (0 dead buttons)
    assert.match(mobileAsstLibSrc, /priorById/, "P0-4 Mobile: ackIncident must snapshot & roll back on HTTP failure");
    assert.match(mobileNoticeSrc, /export const MobileInlineExtras/, "P1-5 Mobile: MobileInlineExtras must render ordinary bubble extras");
    assert.match(mobileNoticeSrc, /notice\.taskId/, "P1-5 Mobile: taskId anchor fallback must exist");
    assert.match(mobileNoticeSrc, /isMobileActionExecutable/, "P1-5 Mobile: guard against dead un-handled action buttons");
    assert.match(mobileTabSrc, /<MobileInlineExtras/, "P1-5 Mobile: (tabs)/index.tsx must mount MobileInlineExtras");
    assert.match(mobileTabSrc, /onOpenTask=\{\(\) => setSegment\("routines"\)\}/, "P1-5 Mobile: open_task wired to routines segment");
  });

  test("Real Headless Chrome (Light + Dark × Wide 1280px + Narrow 430px): inline prose, semantic dots, clickable anchors, fold & Ack-Stop", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real-browser acceptance");

    const now = Date.now();
    const fixture = buildWave2AssistantFixtures(now);
    const receivedAcks: Array<{ incidentKey: string; channel: string; status: number }> = [];
    let failNextUrgentAckWith500 = false;
    const wsClients = new Set<net.Socket>();

    // Pure-Node loopback mock Relay (HTTP + RFC 6455 WebSocket, zero external deps)
    const relayPort = await allocateEphemeralPort();
    const relayServer = http.createServer((req, res) => {
      const originHeader = req.headers.origin ?? "*";
      res.setHeader("Access-Control-Allow-Origin", originHeader);
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      const urlObj = new URL(req.url ?? "/", `http://127.0.0.1:${relayPort}`);
      const pathname = urlObj.pathname;
      const sendJson = (code: number, data: unknown) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };

      if (pathname === "/v1/assistant" && req.method === "GET") {
        sendJson(200, fixture.state);
        return;
      }
      if (pathname === "/v1/assistant/incidents/ack" && req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk.toString("utf8");
        });
        req.on("end", () => {
          const parsed = JSON.parse(body || "{}") as { incidentKey?: string; channel?: string };
          const key = String(parsed.incidentKey ?? "");
          const ch = String(parsed.channel ?? "desktop");
          if (failNextUrgentAckWith500 && key === "incident:chrome-bar-offline") {
            failNextUrgentAckWith500 = false;
            receivedAcks.push({ incidentKey: key, channel: ch, status: 500 });
            sendJson(500, { error: "simulated_relay_ack_500" });
            return;
          }
          receivedAcks.push({ incidentKey: key, channel: ch, status: 200 });
          for (const item of fixture.state.items) {
            if (item.notice?.incidentKey === key) {
              item.notice = {
                ...item.notice,
                acknowledged: true,
                acknowledgedAt: Date.now(),
                acknowledgedBy: "桌面端",
              };
            }
            if (!item.notice && item.incidentKey === key) {
              item.acknowledged = true;
              item.acknowledgedAt = Date.now();
              item.acknowledgedBy = "桌面端";
            }
          }
          sendJson(200, { ok: true, acknowledged: true, stoppedTimers: 1, incidentKey: key });
        });
        return;
      }
      if (pathname === "/v1/assistant/config") {
        sendJson(200, {
          ready: true,
          provider: "anthropic",
          model: "claude-sonnet",
          executionMode: "api",
          connectors: [],
          voice: { enabled: false },
        });
        return;
      }
      if (pathname === "/v1/assistant/settings") {
        sendJson(200, { confirm: "never", wake: true, language: "zh" });
        return;
      }
      if (pathname === "/v1/lifecycle") {
        sendJson(200, { lifecycle: { onboardingCompleted: true, onboardingCompletedAt: now } });
        return;
      }
      if (pathname === "/v1/ui-state") {
        sendJson(200, { uiState: null });
        return;
      }
      if (pathname === "/v1/devices") {
        sendJson(200, { devices: fixture.devices });
        return;
      }
      sendJson(200, { ok: true, items: [], memories: [], prompts: [], tasks: [] });
    });

    relayServer.on("upgrade", (req, socket) => {
      const secKey = req.headers["sec-websocket-key"];
      if (typeof secKey !== "string") {
        socket.destroy();
        return;
      }
      const accept = crypto.createHash("sha1").update(secKey + WS_GUID).digest("base64");
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "\r\n",
        ].join("\r\n"),
      );
      wsClients.add(socket);
      socket.on("close", () => wsClients.delete(socket));
      socket.on("error", () => wsClients.delete(socket));
      socket.on("data", (chunk) => {
        for (const msg of decodeMaskedClientTextFrames(chunk)) {
          try {
            const parsed = JSON.parse(msg) as { type?: string };
            if (parsed.type === "hello") {
              socket.write(
                encodeWsTextFrame(
                  JSON.stringify({
                    type: "welcome",
                    version: PROTOCOL_VERSION,
                    device: {
                      id: "qa-viewer",
                      name: "QA Desktop",
                      kind: "viewer",
                      online: true,
                      lastSeen: Date.now(),
                    },
                    tutorialStatus: 2,
                    lifecycle: { onboardingCompleted: true, onboardingCompletedAt: now },
                  }),
                ),
              );
              socket.write(
                encodeWsTextFrame(
                  JSON.stringify({
                    type: "snapshot",
                    devices: fixture.devices,
                    agents: fixture.agents,
                  }),
                ),
              );
            } else if (parsed.type === "ping") {
              socket.write(encodeWsTextFrame(JSON.stringify({ type: "pong" })));
            }
          } catch {
            // ignore non-JSON control frames
          }
        }
      });
    });

    await new Promise<void>((resolve) => relayServer.listen(relayPort, "127.0.0.1", resolve));
    const relayBaseUrl = `http://127.0.0.1:${relayPort}`;

    const vitePort = await allocateEphemeralPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-inline-prose-cache-"));
    const { createServer } = await import("vite");
    const harnessTsx = `
      import React, { useEffect, useState } from "react";
      import { createRoot } from "react-dom/client";
      import * as Tooltip from "@radix-ui/react-tooltip";
      import "/src/styles/tokens.css";
      import "/src/styles/shell.css";
      import "/src/styles/app.css";
      import "/src/styles/assistant-call.css";
      import { ToastProvider } from "/src/components/PocketUI.tsx";
      import { AssistantBubble } from "/src/views/AssistantView.tsx";
      import { assistantStore, loadAssistant } from "/src/lib/assistant.ts";
      import { settingsStore } from "/src/lib/store.ts";

      function InlineProseHarness() {
        const items = assistantStore.use((s) => s.items);
        const [openedAgent, setOpenedAgent] = useState<string | null>(null);
        useEffect(() => {
          const params = new URLSearchParams(location.search);
          const theme = params.get("qa-theme") || "light";
          document.documentElement.dataset.theme = theme;
          settingsStore.set({ server: ${JSON.stringify(relayBaseUrl)}, token: "qa-inline-prose-token", deviceId: "qa-viewer", theme: theme as "light" | "dark" });
          void loadAssistant();
        }, []);
        return (
          <Tooltip.Provider>
            <ToastProvider>
              <div className="v3" style={{ minHeight: "100vh", background: "var(--bg)" }}>
                {openedAgent ? (
                  <div style={{ padding: 24 }}>酒馆出酒网关</div>
                ) : (
                  <div className="assistant-pane-root is-full-stage" style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
                    <div className="chat-scroll asst-chat-scroll" style={{ flex: 1, overflowY: "auto", padding: 16 }}>
                      <div className="asst-chat-column">
                        {items.map((item) => (
                          <AssistantBubble key={item.id} item={item} onOpenAgent={(k) => setOpenedAgent(k)} />
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </ToastProvider>
          </Tooltip.Provider>
        );
      }
      createRoot(document.getElementById("root")!).render(<InlineProseHarness />);
    `;
    const vite = await createServer({
      root: DESKTOP_ROOT,
      configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
      cacheDir: viteCacheDir,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      plugins: [
        {
          name: "inline-prose-harness",
          resolveId(id) {
            return id === "/__inline_prose_harness__.tsx" ? id : null;
          },
          load(id) {
            return id === "/__inline_prose_harness__.tsx" ? harnessTsx : null;
          },
          configureServer(srv) {
            srv.middlewares.use(async (req, res, next) => {
              if (req.url?.startsWith("/__inline_prose_harness__.html")) {
                const rawHtml = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /></head><body style="margin:0"><div id="root"></div><script type="module" src="/__inline_prose_harness__.tsx"></script></body></html>';
                const html = await srv.transformIndexHtml(req.url, rawHtml);
                res.statusCode = 200;
                res.setHeader("content-type", "text/html; charset=utf-8");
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
    const appUrl = `${vite.resolvedUrls?.local?.[0]}__inline_prose_harness__.html`;
    assert.ok(appUrl, "Vite server must expose a local URL");

    const browser = await MinimalCdpBrowser.launch(chromeBin);
    t.after(async () => {
      await browser.close();
      for (const s of wsClients) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
      relayServer.close();
      (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
      await vite.close();
      try {
        fs.rmSync(viteCacheDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    });

    const themeBgSamples: Record<string, string> = {};

    for (const theme of ["light", "dark"] as const) {
      for (const vp of [WIDE_VIEWPORT, NARROW_VIEWPORT] as const) {
        // Reset notice & ordinary item ack state before each theme/viewport pass
        const n1 = fixture.state.items.find((i) => i.notice?.id === "n-urgent-wechat-1")?.notice;
        if (n1) {
          n1.acknowledged = false;
          delete n1.acknowledgedAt;
          delete n1.acknowledgedBy;
        }
        const extraItem = fixture.state.items.find((i) => i.id === "a-feishu-mirror-4");
        if (extraItem) {
          extraItem.acknowledged = false;
          delete extraItem.acknowledgedAt;
          delete extraItem.acknowledgedBy;
        }
        failNextUrgentAckWith500 = true;
        const ackCountBeforePass = receivedAcks.length;

        browser.consoleErrors.length = 0;
        browser.pageExceptions.length = 0;
        await browser.setViewport(vp.width, vp.height);
        await browser.navigate("about:blank");

        const added = (await browser.send("Page.addScriptToEvaluateOnNewDocument", {
          source: `
            if (location.protocol !== "about:") {
              try {
                localStorage.clear();
                sessionStorage.clear();
                localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
                  server: ${JSON.stringify(relayBaseUrl)},
                  token: "qa-inline-prose-token",
                  deviceId: "qa-viewer",
                  deviceName: "QA Desktop",
                }));
                localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
                  theme: ${JSON.stringify(theme)},
                  onboarding: "done",
                  tutorialStatus: 2,
                  lastServer: ${JSON.stringify(relayBaseUrl)},
                }));
                localStorage.setItem("herdr-pocket.demo-lifecycle-v1", JSON.stringify({
                  onboardingCompleted: true,
                  onboardingCompletedAt: Date.now(),
                  assistantStageMode: "assistant",
                }));
                localStorage.setItem("herdr.assistantOnboardingDismissedByServer.v1", JSON.stringify({
                  ${JSON.stringify(relayBaseUrl)}: { status: "completed", version: 99, updatedAt: Date.now() },
                }));
              } catch {}
            }
          `,
        })) as { identifier?: string };

        try {
          await browser.navigate(`${appUrl}?qa-theme=${theme}`);
          await browser.waitFor(`document.readyState === "complete" && document.querySelector("#root")`, 15_000);
        } finally {
          if (added?.identifier) {
            await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: added.identifier }).catch(() => {});
          }
        }

        // Ensure we are on the Personal Assistant view
        await browser.waitFor(
          `document.querySelectorAll('[data-testid="assistant-inline-prose-item"]').length >= 3 || Array.from(document.querySelectorAll("button")).some((b) => (b.textContent || "").trim() === "助理")`,
          15_000,
        );
        await browser.eval(`(() => {
          if (document.querySelectorAll('[data-testid="assistant-inline-prose-item"]').length < 3) {
            const btn = Array.from(document.querySelectorAll("button")).find((b) => (b.textContent || "").trim() === "助理");
            if (btn) btn.click();
          }
        })()`);
        await browser.waitFor(`document.querySelectorAll('[data-testid="assistant-inline-prose-item"]').length === 3`, 15_000);
        await browser.eval(`document.documentElement.dataset.theme = ${JSON.stringify(theme)};`);

        const passTag = `${theme}@${vp.width}x${vp.height}`;

        // 1. Structural & visual checks: 3 inline-prose notices, 0 legacy pk-card wrappers, 0 emojis, origin chips present, autonomous summary has 0 action buttons
        const audit = await browser.eval<{
          noticeCount: number;
          wrappedInPkCard: number;
          dotStatuses: string[];
          originChipCount: number;
          autoDoneActionCount: number;
          renderedText: string;
          bodyBg: string;
          controlsCheck: Array<{
            label: string;
            clipped: boolean;
            hitSelf: boolean;
            hitSummary: string;
            rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
          }>;
        }>(`(() => {
          const notices = Array.from(document.querySelectorAll('[data-testid="assistant-inline-prose-item"]'));
          const wrappedInPkCard = notices.filter((el) => Boolean(el.closest('.pk-card'))).length;
          const dotStatuses = notices.map((el) => el.getAttribute('data-anchor-status') || '');
          const originChipCount = document.querySelectorAll('[data-testid="assistant-origin-tag"]').length;
          const autoDone = notices.find((el) => el.textContent && el.textContent.includes('日常巡检'));
          const autoDoneActionCount = autoDone ? autoDone.querySelectorAll('[data-testid="inline-prose-actions"] button').length : -1;
          const renderedText = notices.map((el) => el.textContent || '').join('\\n');
          const bodyBg = getComputedStyle(document.body).backgroundColor;

          const controls = Array.from(
            document.querySelectorAll('[data-testid="assistant-inline-prose-item"] button'),
          );
          const controlsCheck = controls.map((btn) => {
            btn.scrollIntoView({ block: 'center', inline: 'nearest' });
            const r = btn.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            const clipped = r.left < -0.5 || r.top < -0.5 || r.right > window.innerWidth + 0.5 || r.bottom > window.innerHeight + 0.5 || r.width <= 0 || r.height <= 0;
            return {
              label: (btn.textContent || '').trim(),
              clipped,
              hitSelf: Boolean(hit && (hit === btn || btn.contains(hit))),
              hitSummary: hit ? hit.tagName + '.' + String(hit.className || '') : 'null',
              rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
            };
          });
          return {
            noticeCount: notices.length,
            wrappedInPkCard,
            dotStatuses,
            originChipCount,
            autoDoneActionCount,
            renderedText,
            bodyBg,
            controlsCheck,
          };
        })()`);

        themeBgSamples[theme] = audit.bodyBg;
        assert.equal(audit.noticeCount, 3, `[${passTag}] expected 3 inline-prose notices`);
        assert.equal(audit.wrappedInPkCard, 0, `[${passTag}] inline-prose notices must NEVER wrap in bulky .pk-card`);
        assert.deepEqual(audit.dotStatuses, ["urgent", "waiting", "done"], `[${passTag}] semantic status dots must be red/yellow/green`);
        assert.ok(audit.originChipCount >= 2, `[${passTag}] mirrored cross-channel bubbles must display origin chips`);
        assert.equal(audit.autoDoneActionCount, 0, `[${passTag}] autonomous multi-task done summary must render 0 redundant action buttons`);
        assert.equal(EMOJI_RE.test(audit.renderedText), false, `[${passTag}] rendered inline-prose notices must have 0 emojis`);

        for (const ctrl of audit.controlsCheck) {
          assert.equal(ctrl.clipped, false, `[${passTag}] control "${ctrl.label}" clipped: ${JSON.stringify(ctrl.rect)}`);
          assert.equal(ctrl.hitSelf, true, `[${passTag}] control "${ctrl.label}" occluded by ${ctrl.hitSummary}`);
        }

        // 1b. P1-6 & P2-3 real DOM verification: inline Markdown rendered, unknown [[anchor:ghost_unknown]] stripped, no duplicate adjacent dot on anchor-first notice
        const mdAndDotCheck = await browser.eval<{
          strongTexts: string[];
          codeTexts: string[];
          hasRawAnchorToken: boolean;
          hasRawAsterisks: boolean;
          autoDoneLeadDots: number;
        }>(`(() => {
          const notices = Array.from(document.querySelectorAll('[data-testid="assistant-inline-prose-item"]'));
          const urgent = notices[0];
          const autoDone = notices.find((el) => el.textContent && el.textContent.includes('日常巡检'));
          return {
            strongTexts: Array.from(urgent.querySelectorAll('strong')).map((el) => el.textContent || ''),
            codeTexts: Array.from(urgent.querySelectorAll('code')).map((el) => el.textContent || ''),
            hasRawAnchorToken: notices.some((el) => (el.textContent || '').includes('[[anchor:')),
            hasRawAsterisks: (urgent.textContent || '').includes('**'),
            autoDoneLeadDots: autoDone ? autoDone.querySelectorAll('.asst-inline-lead-dot').length : -1,
          };
        })()`);
        assert.ok(mdAndDotCheck.strongTexts.includes("网络心跳超时"), `[${passTag}] P1-6: inline **bold** must render as <strong>`);
        assert.ok(mdAndDotCheck.codeTexts.includes("node-bar-01"), `[${passTag}] P1-6: inline \`code\` must render as <code>`);
        assert.equal(mdAndDotCheck.hasRawAnchorToken, false, `[${passTag}] P1-6: unknown [[anchor:ghost_unknown]] must NEVER leak to DOM`);
        assert.equal(mdAndDotCheck.hasRawAsterisks, false, `[${passTag}] P1-6: raw ** markdown delimiters must NEVER leak to DOM`);
        assert.equal(mdAndDotCheck.autoDoneLeadDots, 0, `[${passTag}] P2-3: anchor-leading notice must omit duplicate lead dot`);

        // 2. Zero forced fold toggle: autoDone's 3 useful details render directly inline without clicking expand
        const directDetailsCheck = await browser.eval<{
          foldToggleCount: number;
          autoDoneRowCount: number;
        }>(`(() => {
          const notices = Array.from(document.querySelectorAll('[data-testid="assistant-inline-prose-item"]'));
          const autoDone = notices.find((el) => el.textContent && el.textContent.includes('日常巡检'));
          return {
            foldToggleCount: document.querySelectorAll('[data-testid="inline-prose-fold-toggle"]').length,
            autoDoneRowCount: autoDone ? autoDone.querySelectorAll('[data-testid="inline-prose-detail-list"] .asst-inline-peek-row').length : -1,
          };
        })()`);
        assert.equal(directDetailsCheck.foldToggleCount, 0, `[${passTag}] zero forced fold toggle buttons may render`);
        assert.equal(directDetailsCheck.autoDoneRowCount, 3, `[${passTag}] all 3 useful non-duplicate detail rows must render directly inline`);

        // 3. Real interactive click #2 (bidirectional): clickable WeChat channel anchor opens & closes source peek
        await browser.eval(`(() => {
          const btn = document.querySelector('[data-testid="inline-prose-anchor"][data-anchor-id="anc-wx-1"]');
          btn.scrollIntoView({ block: 'center' });
          btn.click();
        })()`);
        await browser.waitFor(`document.querySelector('[data-testid="inline-prose-anchor-peek"]') !== null`, 5_000);
        const peekText = await browser.eval<string>(`document.querySelector('[data-testid="inline-prose-anchor-peek"]').innerText`);
        assert.match(peekText, /微信 · 酒馆店长/, `[${passTag}] channel anchor peek must show source label`);
        await browser.eval(`document.querySelector('[data-testid="inline-prose-anchor"][data-anchor-id="anc-wx-1"]').click()`);
        await browser.waitFor(`document.querySelector('[data-testid="inline-prose-anchor-peek"]') === null`, 5_000);

        // 4a. P0-4 Real interactive click #3a (HTTP 500 rollback): first Ack-Stop returns 500 -> rolls back cleanly, keeps button clickable, shows retry error
        await browser.eval(`(() => {
          const n = document.querySelector('[data-testid="assistant-inline-prose-item"][data-anchor-status="urgent"]');
          const btn = n.querySelector('[data-testid="inline-action-ack"]');
          btn.scrollIntoView({ block: 'center' });
          btn.click();
        })()`);
        await browser.waitFor(`document.querySelector('[data-testid="inline-prose-ack-error"]') !== null`, 5_000);
        const rollbackCheck = await browser.eval<{
          ackedAttr: string | null;
          ackBtnPresent: boolean;
          hasFalseSuccessCopy: boolean;
          errText: string;
        }>(`(() => {
          const n = document.querySelector('[data-testid="assistant-inline-prose-item"][data-anchor-status="urgent"]');
          return {
            ackedAttr: n.getAttribute('data-acked'),
            ackBtnPresent: n.querySelector('[data-testid="inline-action-ack"]') !== null,
            hasFalseSuccessCopy: (n.innerText || '').includes('已收到，后续提醒已停止'),
            errText: n.querySelector('[data-testid="inline-prose-ack-error"]')?.textContent || '',
          };
        })()`);
        assert.equal(rollbackCheck.ackedAttr, "0", `[${passTag}] P0-4: HTTP 500 MUST roll back data-acked to 0`);
        assert.equal(rollbackCheck.ackBtnPresent, true, `[${passTag}] P0-4: HTTP 500 MUST keep 知道了 button visible for retry`);
        assert.equal(rollbackCheck.hasFalseSuccessCopy, false, `[${passTag}] P0-4: HTTP 500 MUST NOT show fake 已停止 confirmation`);
        assert.ok(rollbackCheck.errText.length > 0, `[${passTag}] P0-4: HTTP 500 MUST show clear failure/retry hint`);

        // 4b. Real interactive click #3b (HTTP 200 retry): second click succeeds -> flips data-acked="1", clears error, hides button
        await browser.eval(`(() => {
          const n = document.querySelector('[data-testid="assistant-inline-prose-item"][data-anchor-status="urgent"]');
          const btn = n.querySelector('[data-testid="inline-action-ack"]');
          btn.scrollIntoView({ block: 'center' });
          btn.click();
        })()`);
        await browser.waitFor(
          `document.querySelector('[data-testid="assistant-inline-prose-item"][data-acked="1"]') !== null`,
          5_000,
        );
        const ackState = await browser.eval<{
          ackBtnGone: boolean;
          errGone: boolean;
          ackedTagCount: number;
          ackedText: string;
        }>(`(() => {
          const n = document.querySelector('[data-testid="assistant-inline-prose-item"][data-acked="1"]');
          return {
            ackBtnGone: n.querySelector('[data-testid="inline-action-ack"]') === null,
            errGone: n.querySelector('[data-testid="inline-prose-ack-error"]') === null,
            ackedTagCount: document.querySelectorAll('[data-testid="inline-prose-acked-tag"]').length,
            ackedText: n.innerText,
          };
        })()`);
        assert.equal(ackState.ackBtnGone, true, `[${passTag}] Ack-Stop button must disappear after 200 retry`);
        assert.equal(ackState.errGone, true, `[${passTag}] retry error hint must clear after 200 success`);
        assert.equal(ackState.ackedTagCount, 0, `[${passTag}] acknowledged state must render 0 right-side acked-tag clutter`);
        assert.equal(ackState.ackedText.includes("已收到，后续提醒已停止"), false, `[${passTag}] acknowledged state must remain quiet with 0 green acked clutter`);
        assert.equal(receivedAcks.length, ackCountBeforePass + 2, `[${passTag}] expected 1st 500 attempt + 2nd 200 retry`);
        assert.equal(receivedAcks.at(-2)?.status, 500);
        assert.equal(receivedAcks.at(-1)?.status, 200);
        assert.equal(receivedAcks.at(-1)?.incidentKey, "incident:chrome-bar-offline");

        // 4c. P1-7 Real interactive click on ordinary assistant item's AssistantInlineExtras ack button
        await browser.eval(`(() => {
          const btn = document.querySelector('.asst-inline-extras [data-testid="inline-action-ack"]');
          btn.scrollIntoView({ block: 'center' });
          btn.click();
        })()`);
        await browser.waitFor(
          `document.querySelector('.asst-inline-extras [data-testid="inline-action-ack"]') === null`,
          5_000,
        );
        assert.equal(receivedAcks.at(-1)?.incidentKey, "incident:ordinary-extra-ack");
        assert.equal(
          await browser.eval<boolean>(`(document.body.innerText || '').includes('已收到，后续提醒已停止')`),
          false,
          `[${passTag}] AssistantInlineExtras ack must stay quietly silent without 已收到，后续提醒已停止`,
        );

        // 5. Real interactive click #4: clickable Agent anchor jumps directly to the linked Agent view cleanly
        await browser.eval(`(() => {
          const btn = document.querySelector('[data-testid="inline-prose-anchor"][data-anchor-id="anc-agent-2"]');
          btn.scrollIntoView({ block: 'center' });
          btn.click();
        })()`);
        await browser.waitFor(
          `document.body.innerText.includes('酒馆出酒网关') && document.querySelectorAll('[data-testid="assistant-inline-prose-item"]').length === 0`,
          5_000,
        );

        assert.deepEqual(browser.pageExceptions, [], `[${passTag}] zero uncaught page exceptions`);
        assert.deepEqual(browser.consoleErrors, [], `[${passTag}] zero console errors`);
      }
    }

    assert.notEqual(
      themeBgSamples.light,
      themeBgSamples.dark,
      `Light and Dark themes must render distinct surface colors (got ${JSON.stringify(themeBgSamples)})`,
    );
  });
});
