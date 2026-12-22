/**
 * Permanent real-Chrome regression test for Part 5:
 * `.peer-return` bar lifecycle & compact craft:
 * 1. Jumping from Agent A -> Agent B mounts a compact centered `.peer-return` bar
 *    (width <= 460px even on 1920px wide pane, `×` sitting right next to label within <= 40px,
 *    0 overlap with chat stream below).
 * 2. Switching `shellStore` active tab away to Agent C (or TaskBoard) and switching manually BACK
 *    to Agent B MUST permanently clear `navigation.jump` so `.peer-return` NEVER resurrects as a zombie bar.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import {
  findHeadlessChromeBinary,
  HeadlessCdpSession,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");

test("PeerReturn renders compact centered strip on 1920px pane and auto-clears permanently when user switches tabs away", async (t) => {
  const chromeBin = findHeadlessChromeBinary();
  if (!chromeBin) {
    t.skip("Headless Chromium binary unavailable in this environment");
    return;
  }

  const harnessEntry = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import "./src/styles/tokens.css";
    import "./src/styles/app.css";
    import "./src/styles/chat-tools.css";
    import { ToastProvider } from "./src/components/PocketUI";
    import { PeerMessageRow, PeerNavigator, PeerReturn } from "./src/components/PeerMessageRow";
    import { liveStore } from "./src/lib/store";
    import { openAgentTab, openTasksTab, setWorkbenchMode, shellStore } from "./src/shell/shellStore";
    import type { Agent, PeerRow } from "@herdr-pocket/protocol";

    const AGENT_A: Agent = {
      key: "dev1/hc:a1",
      deviceId: "dev1",
      id: "hc:a1",
      name: "release-coordinator",
      harness: "claude",
      model: "claude-opus-4-6",
      status: "working",
      cwd: "/workspace/herdr-pocket",
      sessionKey: "sess-a1",
      programPid: 1001,
    };
    const AGENT_B: Agent = {
      key: "dev1/hc:b2",
      deviceId: "dev1",
      id: "hc:b2",
      name: "qa-auditor",
      harness: "codex",
      model: "gpt-5.3-codex",
      status: "working",
      cwd: "/workspace/herdr-pocket",
      sessionKey: "sess-b2",
      programPid: 1002,
    };
    const AGENT_C: Agent = {
      key: "dev1/hc:c3",
      deviceId: "dev1",
      id: "hc:c3",
      name: "docs-writer",
      harness: "gemini",
      model: "gemini-2.5-pro",
      status: "idle",
      cwd: "/workspace/herdr-pocket",
      sessionKey: "sess-c3",
      programPid: 1003,
    };

    liveStore.set({
      agents: { dev1: [AGENT_A, AGENT_B, AGENT_C] },
    });
    openAgentTab(AGENT_A.key, "chat");

    const SAMPLE_ROW: PeerRow = {
      kind: "peer",
      id: "peer-row-1",
      pos: 1,
      peer: {
        id: "msg-1",
        sender: {
          agent: AGENT_B.key,
          sessionKey: AGENT_B.sessionKey,
          programPid: AGENT_B.programPid,
        },
        isReply: false,
      },
      messages: [{ id: "m1", text: "已完成对抗复审，请查看详情。" }],
    };

    function Harness() {
      const activeId = shellStore.use((s) => s.active);
      const workbenchMode = shellStore.use((s) => s.workbenchMode);
      const tabs = shellStore.use((s) => s.tabs);
      const activeTab = tabs.find((tab) => tab.id === activeId);
      const activeAgentKey = activeTab?.kind === "agent" ? activeTab.agentKey : null;
      const [mobileMode, setMobileMode] = React.useState(false);
      const [mobileAgent, setMobileAgent] = React.useState(AGENT_A.key);

      if (mobileMode) {
        return (
          <ToastProvider>
            <PeerNavigator.Provider value={(k) => setMobileAgent(k)}>
              <div style={{ padding: 12 }}>
                <button type="button" data-testid="trigger-unrelated-shell" onClick={() => openTasksTab()}>unrelated shell</button>
                {mobileAgent === AGENT_A.key ? (
                  <PeerMessageRow row={SAMPLE_ROW} origin={AGENT_A.key} />
                ) : (
                  <div data-testid="mobile-agent-b">
                    <PeerReturn agentKey={AGENT_B.key} />
                  </div>
                )}
              </div>
            </PeerNavigator.Provider>
          </ToastProvider>
        );
      }

      return (
        <ToastProvider>
          <div style={{ width: "100vw", height: "100vh", display: "flex", flexDirection: "column", background: "var(--page)" }}>
            <div style={{ display: "flex", gap: 8, padding: 8, borderBottom: "1px solid var(--divider)" }}>
              <button type="button" data-testid="tab-a" onClick={() => openAgentTab(AGENT_A.key, "chat")}>Agent A</button>
              <button type="button" data-testid="tab-b" onClick={() => openAgentTab(AGENT_B.key, "chat")}>Agent B</button>
              <button type="button" data-testid="tab-c" onClick={() => openAgentTab(AGENT_C.key, "chat")}>Agent C</button>
              <button type="button" data-testid="tab-tasks" onClick={() => openTasksTab()}>Tasks</button>
              <button type="button" data-testid="mode-asst" onClick={() => setWorkbenchMode("assistant")}>Assistant Mode</button>
              <button type="button" data-testid="mode-work" onClick={() => setWorkbenchMode("work")}>Work Mode</button>
              <button type="button" data-testid="enter-mobile" onClick={() => { setMobileAgent(AGENT_A.key); setMobileMode(true); }}>Mobile Nav</button>
            </div>
            {workbenchMode === "assistant" ? (
              <div data-testid="assistant-mode-view" style={{ flex: 1, padding: 16 }}>Assistant Mode</div>
            ) : activeAgentKey === AGENT_A.key ? (
              <div className="chat-scroll" style={{ flex: 1, overflowY: "auto", padding: 16 }}>
                <PeerMessageRow row={SAMPLE_ROW} origin={AGENT_A.key} />
              </div>
            ) : activeAgentKey === AGENT_B.key ? (
              <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
                <PeerReturn agentKey={AGENT_B.key} />
                <div data-testid="chat-stream-b" style={{ flex: 1, padding: 16 }}>Agent B 聊天内容</div>
              </div>
            ) : (
              <div data-testid="other-view" style={{ flex: 1, padding: 16 }}>Other view: {activeId}</div>
            )}
          </div>
        </ToastProvider>
      );
    }

    createRoot(document.getElementById("root")!).render(<Harness />);
    (window as unknown as Record<string, unknown>).__PEER_RETURN_READY__ = true;
  `;

  const virtualFile = path.join(DESKTOP_ROOT, "__p0_peer_return_harness.tsx");
  const virtualPlugin: Plugin = {
    name: "hp-peer-return-harness",
    resolveId(id) {
      if (id === "/__p0_peer_return_harness.tsx" || id === virtualFile) return virtualFile;
      return null;
    },
    load(id) {
      if (id === virtualFile) return harnessEntry;
      return null;
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === "/__p0_peer_return_harness.html") {
          const rawHtml =
            '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__p0_peer_return_harness.tsx"></script></body></html>';
          void server
            .transformIndexHtml("/__p0_peer_return_harness.html", rawHtml)
            .then((html) => {
              res.setHeader("content-type", "text/html; charset=utf-8");
              res.end(html);
            })
            .catch((err) => {
              res.statusCode = 500;
              res.end(String(err));
            });
          return;
        }
        next();
      });
    },
  };

  const port = await reserveLoopbackPort();
  const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-peer-return-"));
  let vite: ViteDevServer | null = null;
  let cdp: HeadlessCdpSession | null = null;

  try {
    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      configFile: false,
      plugins: [react(), virtualPlugin],
      resolve: {
        dedupe: ["react", "react-dom"],
        alias: {
          "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts"),
        },
      },
      server: { host: "127.0.0.1", port, strictPort: true },
      logLevel: "silent",
    });
    await vite.listen();

    cdp = await HeadlessCdpSession.launch(chromeBin);
    await cdp.setViewport(1920, 900);
    await cdp.goto(`http://127.0.0.1:${port}/__p0_peer_return_harness.html`);
    await cdp.waitFor("window.__PEER_RETURN_READY__ === true && Boolean(document.querySelector('.peer-sender'))");

    // 1. Click peer sender on Agent A -> jumps to Agent B and mounts compact centered `.peer-return`.
    await cdp.evalJson(`document.querySelector('.peer-sender')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"peer-return-bar\"]'))");

    const geom = await cdp.evalJson<{
      barWidth: number;
      barBottom: number;
      streamTop: number;
      closeGapPx: number;
      centeredDeltaPx: number;
    }>(`(() => {
      const bar = document.querySelector('[data-testid="peer-return-bar"]');
      const labelBtn = bar.querySelector('.pk-btn');
      const closeBtn = bar.querySelector('[aria-label="关闭返回提示"]');
      const stream = document.querySelector('[data-testid="chat-stream-b"]');
      const br = bar.getBoundingClientRect();
      const lr = labelBtn.getBoundingClientRect();
      const cr = closeBtn.getBoundingClientRect();
      const sr = stream.getBoundingClientRect();
      const centerBar = br.left + br.width / 2;
      const centerViewport = window.innerWidth / 2;
      return {
        barWidth: Math.round(br.width),
        barBottom: Math.round(br.bottom),
        streamTop: Math.round(sr.top),
        closeGapPx: Math.round(cr.left - lr.right),
        centeredDeltaPx: Math.round(Math.abs(centerBar - centerViewport)),
      };
    })()`);

    assert.ok(
      geom.barWidth <= 460,
      `Expected compact .peer-return width <= 460px on 1920px pane, got ${geom.barWidth}px`,
    );
    assert.ok(
      geom.closeGapPx >= 0 && geom.closeGapPx <= 40,
      `Expected close button right next to label (<= 40px), got ${geom.closeGapPx}px`,
    );
    assert.ok(
      geom.centeredDeltaPx <= 6,
      `Expected .peer-return centered horizontally (delta <= 6px), got ${geom.centeredDeltaPx}px`,
    );
    assert.ok(
      geom.barBottom <= geom.streamTop + 1,
      `Expected zero overlap with chat stream below: barBottom=${geom.barBottom}, streamTop=${geom.streamTop}`,
    );

    // 2. Switch manually to Agent C -> then manually back to Agent B -> .peer-return MUST NOT resurrect!
    await cdp.evalJson(`document.querySelector('[data-testid="tab-c"]')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"other-view\"]'))");
    await cdp.evalJson(`document.querySelector('[data-testid="tab-b"]')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"chat-stream-b\"]'))");

    const afterManualReturn = await cdp.evalJson<boolean>(
      `Boolean(document.querySelector('[data-testid="peer-return-bar"]'))`,
    );
    assert.equal(afterManualReturn, false, "Zombie .peer-return bar must NEVER resurrect after switching tabs away");

    // 3. Re-jump A -> B, then switch to TaskBoard, then back to B -> also cleared!
    await cdp.evalJson(`document.querySelector('[data-testid="tab-a"]')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('.peer-sender'))");
    await cdp.evalJson(`document.querySelector('.peer-sender')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"peer-return-bar\"]'))");
    await cdp.evalJson(`document.querySelector('[data-testid="tab-tasks"]')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"other-view\"]'))");
    await cdp.evalJson(`document.querySelector('[data-testid="tab-b"]')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"chat-stream-b\"]'))");

    const afterTasksReturn = await cdp.evalJson<boolean>(
      `Boolean(document.querySelector('[data-testid="peer-return-bar"]'))`,
    );
    assert.equal(afterTasksReturn, false, "Zombie .peer-return bar must clear when opening TaskBoard");

    // 4. Re-jump A -> B, switch to Assistant workbenchMode -> back to Work mode -> MUST clear!
    await cdp.evalJson(`document.querySelector('[data-testid="tab-a"]')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('.peer-sender'))");
    await cdp.evalJson(`document.querySelector('.peer-sender')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"peer-return-bar\"]'))");
    await cdp.evalJson(`document.querySelector('[data-testid="mode-asst"]')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"assistant-mode-view\"]'))");
    await cdp.evalJson(`document.querySelector('[data-testid="mode-work"]')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"chat-stream-b\"]'))");
    const afterAssistantModeReturn = await cdp.evalJson<boolean>(
      `Boolean(document.querySelector('[data-testid="peer-return-bar"]'))`,
    );
    assert.equal(afterAssistantModeReturn, false, "Switching to Assistant mode must permanently clear .peer-return");

    // 5. Mobile PeerNavigator jump MUST NOT be wiped by unrelated desktop shellStore mutations!
    await cdp.evalJson(`document.querySelector('[data-testid="enter-mobile"]')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('.peer-sender'))");
    await cdp.evalJson(`document.querySelector('.peer-sender')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"mobile-agent-b\"] [data-testid=\"peer-return-bar\"]'))");
    await cdp.evalJson(`document.querySelector('[data-testid="trigger-unrelated-shell"]')?.click()`);
    await new Promise((r) => setTimeout(r, 40));
    const mobileBarIntact = await cdp.evalJson<boolean>(
      `Boolean(document.querySelector('[data-testid="mobile-agent-b"] [data-testid="peer-return-bar"]'))`,
    );
    assert.equal(mobileBarIntact, true, "Unrelated desktop shellStore updates must NEVER clear Mobile PeerNavigator return bar");

    assert.deepEqual(cdp.pageErrors, []);
    assert.deepEqual(cdp.consoleErrors, []);
  } finally {
    if (cdp) await cdp.close();
    if (vite) await vite.close();
    fs.rmSync(viteCacheDir, { recursive: true, force: true });
  }
});
