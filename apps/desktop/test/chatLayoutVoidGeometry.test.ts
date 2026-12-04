import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { foldConvEvents, type ChatRow } from "../src/lib/chatFold.ts";
import {
  computeSessionReplacePagination,
  createChatLayoutGapReporter,
  evaluateChatLayoutGap,
  shouldAutoFillOlderHistory,
} from "../src/lib/chatLayoutTelemetry.ts";
import {
  clearSessionEventsCache,
  getCachedSessionEvents,
  MAX_CACHED_EVENTS_PER_SESSION,
  setCachedSessionEvents,
} from "../src/lib/sessionEventsCache.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");

function mkToolTurnEvents(turnCount: number, session = "antigravity:geom-session"): ConvEvent[] {
  const out: ConvEvent[] = [];
  let seq = 9000;
  for (let t = 0; t < turnCount; t += 1) {
    const basePos = 19_000_000 + t * 5000;
    const baseTs = 1_796_366_000_000 + t * 10_000;
    out.push({
      id: `s${seq}:r`,
      session,
      ts: baseTs,
      pos: String(basePos),
      kind: "reasoning",
      text: `Step ${t}: inspecting storage mount handling and verifying fallback integrity across routes.`,
    });
    const toolsInTurn = t % 2 === 0 ? 3 : 2;
    for (let k = 0; k < toolsInTurn; k += 1) {
      const cid = `s${seq}:${k}`;
      out.push({
        id: `s${seq}:c${k}`,
        session,
        ts: baseTs + k * 200,
        pos: String(basePos + 100 + k * 200),
        kind: "tool_call",
        call_id: cid,
        name: k === 0 ? "read_file" : "run_command",
        input: k === 0 ? { path: "/Users/demo/work/storage_cmd.py" } : { command: "pytest -q tests/storage" },
      });
      out.push({
        id: `s${seq}:res${k}`,
        session,
        ts: baseTs + k * 200 + 100,
        pos: String(basePos + 200 + k * 200),
        kind: "tool_result",
        call_id: cid,
        name: k === 0 ? "read_file" : "run_command",
        output: "ok",
        is_error: false,
      });
    }
    if (t % 7 === 6) {
      out.push({
        id: `s${seq}:u`,
        session,
        ts: baseTs + 2000,
        pos: String(basePos + 2000),
        kind: "user_message",
        text: `Follow-up check #${t}: verify all mount regressions stay green.`,
      });
      out.push({
        id: `s${seq}:a`,
        session,
        ts: baseTs + 3000,
        pos: String(basePos + 3000),
        kind: "assistant_message",
        text: `Verified turn ${t}.\n\n- Storage slot checks pass\n- Zero silent fallback`,
      });
    }
    seq += 1;
  }
  return out;
}

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [];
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
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  );
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

class MinimalCdpBrowser {
  private proc: ChildProcess;
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(proc: ChildProcess, ws: WebSocket) {
    this.proc = proc;
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (slot) {
          this.pending.delete(msg.id);
          if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
          else slot.resolve(msg.result);
        }
      }
    });
  }

  static async launch(bin: string): Promise<MinimalCdpBrowser> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-chat-geom-"));
    const proc = spawn(
      bin,
      [
        "--headless",
        "--disable-gpu",
        "--no-sandbox",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const wsUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for headless Chrome DevTools URL")), 10_000);
      let stderr = "";
      const onData = (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (m?.[1]) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      };
      proc.stderr?.on("data", onData);
      proc.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 400)}`));
      });
    });

    const portMatch = /ws:\/\/127\.0\.0\.1:(\d+)/.exec(wsUrl);
    assert.ok(portMatch?.[1], `failed to extract DevTools port from ${wsUrl}`);
    const listRes = await fetch(`http://127.0.0.1:${portMatch[1]}/json/list`);
    const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
    assert.ok(pageTarget?.webSocketDebuggerUrl, "no CDP page target available");

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket open failed")), { once: true });
    });

    const browser = new MinimalCdpBrowser(proc, ws);
    await browser.send("Page.enable");
    await browser.send("Runtime.enable");
    (browser as unknown as { _userDataDir: string })._userDataDir = userDataDir;
    return browser;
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

  async setContent(html: string): Promise<void> {
    const { frameTree } = (await this.send("Page.getFrameTree")) as { frameTree: { frame: { id: string } } };
    await this.send("Page.setDocumentContent", { frameId: frameTree.frame.id, html });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "CDP eval failed");
    }
    return res.result?.value as T;
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
    const exitP = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) {
        resolve();
        return;
      }
      const t = setTimeout(resolve, 1500);
      t.unref?.();
      this.proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    try {
      this.proc.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    this.proc.stdout?.destroy();
    this.proc.stderr?.destroy();
    this.proc.unref();
    await exitP;
    const dir = (this as unknown as { _userDataDir?: string })._userDataDir;
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

describe("ChatUI layout gap telemetry, session_replace pagination & SWR cursor continuity", () => {
  test("computeSessionReplacePagination preserves olderCursor on rewind/rotate and requests backfill for legacy hostd", () => {
    const smallEvents = mkToolTurnEvents(5).slice(-20);

    // New hostd with explicit more=true + nextBefore
    const withMore = computeSessionReplacePagination({
      reason: "rewind",
      events: smallEvents,
      more: true,
      nextBefore: "19015000",
    });
    assert.equal(withMore.olderCursor, "19015000");
    assert.equal(withMore.shouldBackfill, false);

    // New hostd with explicit more=false (short session)
    const noMore = computeSessionReplacePagination({
      reason: "rewind",
      events: smallEvents,
      more: false,
      nextBefore: null,
    });
    assert.equal(noMore.olderCursor, null);
    assert.equal(noMore.shouldBackfill, false);

    // Legacy hostd omitting `more` on a 20-event replace: MUST set fallback cursor AND request backfill!
    const legacy = computeSessionReplacePagination({
      reason: "rotate",
      events: smallEvents,
    });
    assert.equal(legacy.olderCursor, smallEvents[0]!.pos);
    assert.equal(legacy.shouldBackfill, true);

    // Clear/reset must always clear cursor and never backfill
    const cleared = computeSessionReplacePagination({
      reason: "clear",
      events: [],
      more: false,
      nextBefore: null,
    });
    assert.equal(cleared.olderCursor, null);
    assert.equal(cleared.shouldBackfill, false);
  });

  test("setCachedSessionEvents updates olderCursor to clamped[0].pos when truncating >160 events", () => {
    clearSessionEventsCache();
    const events: ConvEvent[] = Array.from({ length: MAX_CACHED_EVENTS_PER_SESSION + 60 }, (_, i) => ({
      id: `e-${i}`,
      session: "antigravity:cache-test",
      ts: 1_700_000_000_000 + i * 1000,
      pos: String(100_000 + i * 100),
      kind: "assistant_message",
      text: `msg ${i}`,
    }));

    // Even if olderCursor was null (full 220-event session had reached beginning), clamping to 160
    // drops events 0..59 and MUST set olderCursor to event #60's pos so they remain reloadable!
    setCachedSessionEvents("h1/hc:a1", "antigravity:cache-test", events, null);
    const hit = getCachedSessionEvents("h1/hc:a1", "antigravity:cache-test");
    assert.ok(hit);
    assert.equal(hit.events.length, MAX_CACHED_EVENTS_PER_SESSION);
    assert.equal(hit.events[0]!.id, "e-60");
    assert.equal(hit.olderCursor, "106000");
  });

  test("evaluateChatLayoutGap catches bottom void & drift while staying silent on genuinely short chats", () => {
    // 1. v0.2.87 exact bug shape: 458px content inside 1160px viewport with more=true -> underfilled_with_more!
    const underfilled = evaluateChatLayoutGap({
      clientHeight: 1160,
      scrollHeight: 458,
      scrollTop: 0,
      viewportBottom: 1240,
      contentBottom: 538,
      hasMore: true,
      loadingOlder: false,
      stickToBottom: true,
      rowCount: 11,
      eventCount: 30,
    });
    assert.ok(underfilled);
    assert.equal(underfilled.anomaly, "underfilled_with_more");
    assert.equal(underfilled.bottomGapPx, 702);

    // 2. Overscroll bottom void: scrolled down (scrollTop=400) yet contentBottom sits 500px above viewportBottom
    const overscroll = evaluateChatLayoutGap({
      clientHeight: 1160,
      scrollHeight: 2000,
      scrollTop: 840,
      viewportBottom: 1240,
      contentBottom: 740,
      hasMore: false,
      loadingOlder: false,
      stickToBottom: true,
      rowCount: 40,
      eventCount: 160,
    });
    assert.ok(overscroll);
    assert.equal(overscroll.anomaly, "overscroll_bottom_void");

    // 3. Pinned-bottom drift: stickToBottom=true yet scrollTop sits 400px above real bottom
    const drifted = evaluateChatLayoutGap({
      clientHeight: 1160,
      scrollHeight: 2400,
      scrollTop: 840,
      viewportBottom: 1240,
      contentBottom: 1640,
      hasMore: true,
      loadingOlder: false,
      stickToBottom: true,
      rowCount: 55,
      eventCount: 200,
    });
    assert.ok(drifted);
    assert.equal(drifted.anomaly, "pinned_bottom_drift");
    assert.equal(drifted.scrollDistanceFromBottom, 400);

    // 4. Genuinely short 2-message session (hasMore=false, scrollTop=0): MUST return null (zero false alarms!)
    const shortChat = evaluateChatLayoutGap({
      clientHeight: 1160,
      scrollHeight: 180,
      scrollTop: 0,
      viewportBottom: 1240,
      contentBottom: 260,
      hasMore: false,
      loadingOlder: false,
      stickToBottom: true,
      rowCount: 2,
      eventCount: 2,
    });
    assert.equal(shortChat, null);

    // 5. Reporter rate-limits duplicate anomalies within cooldown
    const emitted: Array<{ msg: string; data: Record<string, unknown> }> = [];
    const reporter = createChatLayoutGapReporter((msg, data) => emitted.push({ msg, data }), 5000);
    reporter.report(
      { agentKey: "a1", sessionKey: "s1" },
      {
        clientHeight: 1160,
        scrollHeight: 458,
        scrollTop: 0,
        viewportBottom: 1240,
        contentBottom: 538,
        hasMore: true,
        loadingOlder: false,
        stickToBottom: true,
        rowCount: 11,
        eventCount: 30,
      },
      10_000,
    );
    reporter.report(
      { agentKey: "a1", sessionKey: "s1" },
      {
        clientHeight: 1160,
        scrollHeight: 458,
        scrollTop: 0,
        viewportBottom: 1240,
        contentBottom: 538,
        hasMore: true,
        loadingOlder: false,
        stickToBottom: true,
        rowCount: 11,
        eventCount: 30,
      },
      11_000,
    );
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]!.data.anomaly, "underfilled_with_more");
  });

  test("shouldAutoFillOlderHistory guards zero-height hidden viewports and triggers on taller resize", () => {
    assert.equal(
      shouldAutoFillOlderHistory({
        visible: true,
        activeMode: "chat",
        hasActiveSub: false,
        isPlainShellChat: false,
        initialPositioned: true,
        olderCursor: "19602734",
        loadingOlder: false,
        loadOlderError: false,
        clientHeight: 0,
        scrollHeight: 0,
        autoFillCount: 0,
      }),
      false,
    );
    assert.equal(
      shouldAutoFillOlderHistory({
        visible: true,
        activeMode: "chat",
        hasActiveSub: false,
        isPlainShellChat: false,
        initialPositioned: true,
        olderCursor: "19602734",
        loadingOlder: false,
        loadOlderError: false,
        clientHeight: 1220,
        scrollHeight: 780,
        autoFillCount: 1,
      }),
      true,
    );
  });
});

describe("Real headless Chromium DOM/CSS geometry verification (getBoundingClientRect)", () => {
  const chromeBin = findHeadlessChromeBinary();

  test("measures actual rendered ChatTimeline pixel geometry across 1440p void, autoFill, pane toggle, tool expand/collapse, and short chats", async (t) => {
    if (!chromeBin) {
      t.skip("No local Chromium binary found for headless DOM geometry check");
      return;
    }

    const tokensCss = fs.readFileSync(path.join(desktopRoot, "src/styles/tokens.css"), "utf8");
    const appCss = fs.readFileSync(path.join(desktopRoot, "src/styles/app.css"), "utf8");
    const chatToolsCss = fs.readFileSync(path.join(desktopRoot, "src/styles/chat-tools.css"), "utf8");

    const escapeHtml = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

    const renderChatRowsHtml = (rows: ChatRow[]): string =>
      rows
        .map((row) => {
          switch (row.kind) {
            case "user":
              return `<div class="bubble-row user"><div class="bubble user"><div class="user-msg-body">${escapeHtml(row.text)}</div></div><div class="bubble-time-meta"><span>14:36</span></div></div>`;
            case "assistant":
              return `<div class="bubble-row assistant t3-assistant-row"><div class="t3-assistant-body"><div class="md-root"><div class="md-p">${escapeHtml(row.text)}</div></div></div><div class="bubble-time-meta t3-hover-meta assistant"><span>14:36</span></div></div>`;
            case "thinking":
              return `<div class="t3-work-block"><button type="button" class="t3-work-row"><span class="t3-work-ic thinking"></span><span class="t3-work-title">思考过程</span><span class="t3-work-preview truncate">${escapeHtml(row.text.slice(0, 80))}</span></button></div>`;
            case "tool":
              return `<div class="t3-work-block"><div class="t3-work-row-wrap"><button type="button" class="t3-work-row"><span class="t3-work-ic ${row.step.category}"></span><span class="t3-step-name">${escapeHtml(row.step.name)}</span><span class="t3-work-preview mono truncate">${escapeHtml(row.step.summary)}</span></button></div></div>`;
            case "activity_group":
              return `<div class="t3-work-block${row.running ? " running" : ""}"><div class="t3-work-row-wrap"><button type="button" class="t3-work-row"><span class="t3-work-ic"></span><span class="t3-work-title">${escapeHtml(row.headline)}</span><span class="t3-work-summary truncate">${escapeHtml(row.detailLine)}</span></button></div>${row.running ? `<div class="t3-work-live"><span class="t3-live-shine truncate">${escapeHtml(row.detailLine)}</span></div>` : ""}</div>`;
            case "system":
              return `<details class="t3-inline-thought"><summary><span>${escapeHtml(row.summary)}</span></summary><div class="t3-thought-detail">${escapeHtml(row.text)}</div></details>`;
            case "command_result":
              return `<div class="chat-cmd-card"><div class="chat-cmd-head"><span class="chat-cmd-badge mono">${escapeHtml(row.command)}</span></div><pre class="chat-cmd-body mono">${escapeHtml(row.text)}</pre></div>`;
            default:
              return "";
          }
        })
        .join("\n");

    const buildDoc = (events: ConvEvent[], opts?: { working?: boolean; viewportHeightPx?: number }) => {
      const rows = foldConvEvents(events, "standard");
      const rowsHtml = renderChatRowsHtml(rows);
      const workingHtml = opts?.working
        ? `<div class="t3-working-row"><span>正在执行 run_command · pytest</span><span>12m 18s</span></div>`
        : "";
      const vh = opts?.viewportHeightPx ?? 1160;
      return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
${tokensCss}
${appCss}
${chatToolsCss}
html, body { margin: 0; padding: 0; height: ${vh}px; overflow: hidden; background: var(--surface, #fff); }
#shell { display: flex; flex-direction: column; height: ${vh}px; min-height: 0; position: relative; }
</style>
</head>
<body>
<div id="shell">
  <div id="pane" class="chat-pane-layer is-active">
    <div class="chat-scroll-wrap">
      <div id="scroll" class="chat-scroll agent-chat">
        <div id="col" class="t3-chat-column">
          ${rowsHtml}
          ${workingHtml}
        </div>
      </div>
    </div>
  </div>
</div>
</body>
</html>`;
    };

    const browser = await MinimalCdpBrowser.launch(chromeBin);
    try {
      await browser.setViewport(1800, 1220);

      // ------------------------------------------------------------------
      // 1. Reproduce v0.2.87 30-event false-rewind slice (5 turns = 10 rows + working row):
      //    prove real Chromium reproduces the exact ~677px bottom void!
      // ------------------------------------------------------------------
      const short30Slice = mkToolTurnEvents(5);
      await browser.setContent(buildDoc(short30Slice, { working: true, viewportHeightPx: 1160 }));
      const buggyGeom = await browser.evaluate<{
        clientHeight: number;
        scrollHeight: number;
        scrollTop: number;
        viewportBottom: number;
        contentBottom: number;
        childCount: number;
      }>(`(() => {
        const s = document.getElementById("scroll");
        const c = document.getElementById("col");
        s.scrollTop = s.scrollHeight;
        const sr = s.getBoundingClientRect();
        const cr = c.getBoundingClientRect();
        return {
          clientHeight: s.clientHeight,
          scrollHeight: s.scrollHeight,
          scrollTop: s.scrollTop,
          viewportBottom: sr.bottom,
          contentBottom: cr.bottom,
          childCount: c.children.length,
        };
      })()`);

      assert.ok(buggyGeom.childCount >= 10 && buggyGeom.childCount <= 12, `expected ~11 rows, got ${buggyGeom.childCount}`);
      assert.ok(
        buggyGeom.viewportBottom - buggyGeom.contentBottom > 550,
        `30-event slice must reproduce >550px blank void in 1160px viewport, got ${buggyGeom.viewportBottom - buggyGeom.contentBottom}px`,
      );
      const buggyGap = evaluateChatLayoutGap({
        ...buggyGeom,
        hasMore: true,
        loadingOlder: false,
        stickToBottom: true,
        rowCount: buggyGeom.childCount,
        eventCount: short30Slice.length,
      });
      assert.equal(buggyGap?.anomaly, "underfilled_with_more");

      // ------------------------------------------------------------------
      // 2. Fixed full 200-event page (~32 turns -> 65+ rows) in 1440p tall viewport (1220px):
      //    ZERO bottom blank void + NO visible row has content-visibility: auto!
      // ------------------------------------------------------------------
      const fullEvents = mkToolTurnEvents(35);
      await browser.setContent(buildDoc(fullEvents, { working: true, viewportHeightPx: 1220 }));
      const fixedGeom = await browser.evaluate<{
        clientHeight: number;
        scrollHeight: number;
        scrollTop: number;
        viewportBottom: number;
        contentBottom: number;
        lastChildBottom: number;
        childCount: number;
        visibleAutoCount: number;
        offscreenAutoCount: number;
      }>(`(() => {
        const s = document.getElementById("scroll");
        const c = document.getElementById("col");
        s.scrollTop = s.scrollHeight;
        const sr = s.getBoundingClientRect();
        const cr = c.getBoundingClientRect();
        const children = Array.from(c.children);
        const last = children[children.length - 1];
        let visibleAutoCount = 0;
        let offscreenAutoCount = 0;
        for (const el of children) {
          const cv = getComputedStyle(el).contentVisibility;
          const r = el.getBoundingClientRect();
          const inView = r.bottom >= sr.top && r.top <= sr.bottom;
          if (cv === "auto") {
            if (inView) visibleAutoCount += 1;
            else offscreenAutoCount += 1;
          }
        }
        return {
          clientHeight: s.clientHeight,
          scrollHeight: s.scrollHeight,
          scrollTop: s.scrollTop,
          viewportBottom: sr.bottom,
          contentBottom: cr.bottom,
          lastChildBottom: last ? last.getBoundingClientRect().bottom : 0,
          childCount: children.length,
          visibleAutoCount,
          offscreenAutoCount,
        };
      })()`);

      const fixedBottomGap = Math.max(0, Math.round(fixedGeom.viewportBottom - fixedGeom.lastChildBottom));
      assert.ok(fixedGeom.scrollHeight > fixedGeom.clientHeight, "full page must fill and exceed 1220px 1440p viewport");
      assert.ok(fixedGeom.scrollTop > 0, "pinned bottom view must have positive scrollTop");
      assert.ok(
        fixedBottomGap <= 24,
        `fixed 1440p ChatUI must have <=24px padding at bottom (ZERO blank void), got ${fixedBottomGap}px`,
      );
      assert.equal(
        fixedGeom.visibleAutoCount,
        0,
        `ZERO visible rows inside 1220px 1440p viewport may use content-visibility:auto, found ${fixedGeom.visibleAutoCount}`,
      );
      assert.ok(
        fixedGeom.offscreenAutoCount > 0,
        "off-screen historical bubbles above tail exclusion must retain content-visibility:auto for fast switching",
      );
      assert.equal(
        evaluateChatLayoutGap({
          ...fixedGeom,
          hasMore: true,
          loadingOlder: false,
          stickToBottom: true,
          rowCount: fixedGeom.childCount,
          eventCount: fullEvents.length,
        }),
        null,
      );

      // ------------------------------------------------------------------
      // 3. Terminal <-> Chat (.chat-pane-layer.is-hidden -> .is-active) +
      //    dynamic bottom card expand/collapse: ZERO phantom void after re-pin!
      // ------------------------------------------------------------------
      const afterToggleGeom = await browser.evaluate<{
        clientHeight: number;
        scrollHeight: number;
        scrollTop: number;
        viewportBottom: number;
        contentBottom: number;
        lastChildBottom: number;
      }>(`(async () => {
        const pane = document.getElementById("pane");
        const s = document.getElementById("scroll");
        const c = document.getElementById("col");
        // Hide pane (content-visibility: hidden) then reveal
        pane.className = "chat-pane-layer is-hidden";
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        pane.className = "chat-pane-layer is-active";
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        // Expand a fake detail block (+360px) then collapse it (-360px), simulating live tool card collapse
        const extra = document.createElement("div");
        extra.style.height = "360px";
        c.appendChild(extra);
        s.scrollTop = s.scrollHeight;
        await new Promise(r => requestAnimationFrame(r));
        c.removeChild(extra);
        s.scrollTop = s.scrollHeight;
        await new Promise(r => requestAnimationFrame(r));
        const sr = s.getBoundingClientRect();
        const cr = c.getBoundingClientRect();
        const last = c.children[c.children.length - 1];
        return {
          clientHeight: s.clientHeight,
          scrollHeight: s.scrollHeight,
          scrollTop: s.scrollTop,
          viewportBottom: sr.bottom,
          contentBottom: cr.bottom,
          lastChildBottom: last ? last.getBoundingClientRect().bottom : 0,
        };
      })()`);

      const toggleGap = Math.max(0, Math.round(afterToggleGeom.viewportBottom - afterToggleGeom.lastChildBottom));
      assert.ok(toggleGap <= 24, `pane hide/show + card collapse left ${toggleGap}px bottom void`);
      assert.equal(
        evaluateChatLayoutGap({
          ...afterToggleGeom,
          hasMore: true,
          loadingOlder: false,
          stickToBottom: true,
          rowCount: fixedGeom.childCount,
          eventCount: fullEvents.length,
        }),
        null,
      );

      // ------------------------------------------------------------------
      // 4. Genuinely short 2-message session (hasMore=false): starts cleanly at top, zero telemetry false alarm
      // ------------------------------------------------------------------
      const shortTwoMsgs: ConvEvent[] = [
        { id: "u1", session: "s-short", ts: 1000, pos: "100", kind: "user_message", text: "你好" },
        { id: "a1", session: "s-short", ts: 2000, pos: "200", kind: "assistant_message", text: "你好，有什么我可以帮你的？" },
      ];
      await browser.setContent(buildDoc(shortTwoMsgs, { working: false, viewportHeightPx: 1160 }));
      const shortGeom = await browser.evaluate<{
        clientHeight: number;
        scrollHeight: number;
        scrollTop: number;
        viewportBottom: number;
        contentBottom: number;
        childCount: number;
      }>(`(() => {
        const s = document.getElementById("scroll");
        const c = document.getElementById("col");
        s.scrollTop = s.scrollHeight;
        const sr = s.getBoundingClientRect();
        const cr = c.getBoundingClientRect();
        return {
          clientHeight: s.clientHeight,
          scrollHeight: s.scrollHeight,
          scrollTop: s.scrollTop,
          viewportBottom: sr.bottom,
          contentBottom: cr.bottom,
          childCount: c.children.length,
        };
      })()`);
      assert.equal(shortGeom.childCount, 2);
      assert.equal(shortGeom.scrollTop, 0);
      assert.equal(
        evaluateChatLayoutGap({
          ...shortGeom,
          hasMore: false,
          loadingOlder: false,
          stickToBottom: true,
          rowCount: shortGeom.childCount,
          eventCount: shortTwoMsgs.length,
        }),
        null,
      );

      // ------------------------------------------------------------------
      // 5. Window resize taller (700px -> 1250px) + multi-page autoFill loop (3 pages):
      //    proves page 2 does NOT prematurely stop autoFill and final bottom gap is <= 24px!
      // ------------------------------------------------------------------
      await browser.setViewport(1800, 700);
      const page1Events = mkToolTurnEvents(8); // ~18 rows (~740px > 700px)
      await browser.setContent(buildDoc(page1Events, { working: true, viewportHeightPx: 700 }));
      const beforeResize = await browser.evaluate<{ clientHeight: number; scrollHeight: number; viewportBottom: number; lastBottom: number }>(`(() => {
        const s = document.getElementById("scroll");
        const c = document.getElementById("col");
        s.scrollTop = s.scrollHeight;
        const last = c.children[c.children.length - 1];
        return {
          clientHeight: s.clientHeight,
          scrollHeight: s.scrollHeight,
          viewportBottom: s.getBoundingClientRect().bottom,
          lastBottom: last ? last.getBoundingClientRect().bottom : 0,
        };
      })()`);
      assert.ok(beforeResize.scrollHeight > beforeResize.clientHeight, "page 1 fills 700px viewport");
      assert.ok(beforeResize.viewportBottom - beforeResize.lastBottom <= 24);

      // Maximize window to 1250px -> now underfilled!
      await browser.setViewport(1800, 1250);
      const afterResize = await browser.evaluate<{ clientHeight: number; scrollHeight: number; scrollTop: number; viewportBottom: number; contentBottom: number; childCount: number }>(`(() => {
        document.documentElement.style.height = "1250px";
        document.body.style.height = "1250px";
        document.getElementById("shell").style.height = "1250px";
        const s = document.getElementById("scroll");
        const c = document.getElementById("col");
        s.scrollTop = s.scrollHeight;
        return {
          clientHeight: s.clientHeight,
          scrollHeight: s.scrollHeight,
          scrollTop: s.scrollTop,
          viewportBottom: s.getBoundingClientRect().bottom,
          contentBottom: c.getBoundingClientRect().bottom,
          childCount: c.children.length,
        };
      })()`);
      assert.ok(
        shouldAutoFillOlderHistory({
          visible: true,
          activeMode: "chat",
          hasActiveSub: false,
          isPlainShellChat: false,
          initialPositioned: true,
          olderCursor: "19000000",
          loadingOlder: false,
          loadOlderError: false,
          clientHeight: afterResize.clientHeight,
          scrollHeight: afterResize.scrollHeight,
          autoFillCount: 0,
        }),
        "window maximize exposing empty space must re-trigger autoFill",
      );
      assert.equal(
        evaluateChatLayoutGap({
          ...afterResize,
          hasMore: true,
          loadingOlder: false,
          stickToBottom: true,
          rowCount: afterResize.childCount,
          eventCount: page1Events.length,
        })?.anomaly,
        "underfilled_with_more",
      );

      // Page 2 autoFill adds 4 more turns -> STILL < 1250px, MUST continue to Page 3!
      const page1Plus2 = mkToolTurnEvents(12);
      await browser.setContent(buildDoc(page1Plus2, { working: true, viewportHeightPx: 1250 }));
      const afterPage2 = await browser.evaluate<{ clientHeight: number; scrollHeight: number }>(`(() => {
        const s = document.getElementById("scroll");
        s.scrollTop = s.scrollHeight;
        return { clientHeight: s.clientHeight, scrollHeight: s.scrollHeight };
      })()`);
      assert.ok(afterPage2.scrollHeight <= afterPage2.clientHeight + 96, "after page 2 still needs page 3");
      assert.equal(
        shouldAutoFillOlderHistory({
          visible: true,
          activeMode: "chat",
          hasActiveSub: false,
          isPlainShellChat: false,
          initialPositioned: true,
          olderCursor: "18900000",
          loadingOlder: false,
          loadOlderError: false,
          clientHeight: afterPage2.clientHeight,
          scrollHeight: afterPage2.scrollHeight,
          autoFillCount: 1,
        }),
        true,
        "autoFill must NOT stop after page 2 when viewport is still underfilled",
      );

      // Page 3 autoFill fills > 1250px (dark theme too!) -> ZERO bottom void!
      const page1To3 = mkToolTurnEvents(24);
      await browser.setContent(buildDoc(page1To3, { working: true, viewportHeightPx: 1250 }));
      const afterPage3 = await browser.evaluate<{
        clientHeight: number;
        scrollHeight: number;
        scrollTop: number;
        viewportBottom: number;
        contentBottom: number;
        lastBottom: number;
        childCount: number;
      }>(`(() => {
        document.documentElement.setAttribute("data-theme", "dark");
        const s = document.getElementById("scroll");
        const c = document.getElementById("col");
        s.scrollTop = s.scrollHeight;
        const last = c.children[c.children.length - 1];
        return {
          clientHeight: s.clientHeight,
          scrollHeight: s.scrollHeight,
          scrollTop: s.scrollTop,
          viewportBottom: s.getBoundingClientRect().bottom,
          contentBottom: c.getBoundingClientRect().bottom,
          lastBottom: last ? last.getBoundingClientRect().bottom : 0,
          childCount: c.children.length,
        };
      })()`);
      assert.ok(afterPage3.scrollHeight > afterPage3.clientHeight);
      assert.ok(afterPage3.viewportBottom - afterPage3.lastBottom <= 24);
      assert.equal(
        evaluateChatLayoutGap({
          ...afterPage3,
          hasMore: true,
          loadingOlder: false,
          stickToBottom: true,
          rowCount: afterPage3.childCount,
          eventCount: page1To3.length,
        }),
        null,
      );
    } finally {
      await browser.close();
    }
  });
});
