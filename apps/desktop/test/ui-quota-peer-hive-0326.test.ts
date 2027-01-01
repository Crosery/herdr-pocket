/**
 * Desktop UI regression & guardrail suite for v0.3.26:
 * - Multi-window StatusQuotaStrip (dual 5h + 周, weekly-only 周, 5h-only compact contract)
 * - Redesigned left PeerMessageRow (calm header, full display up to 480 chars/8 lines, footer fold,
 *   Markdown `renderBody` passthrough)
 * - DeepSeek Harness-inspired ChatTurnRail
 * - Antigravity Swarm Hive visuals (`SwarmHexIcon`, `SwarmHiveMapStrip`)
 * - Formal Machines settings (default-on automatic collaboration, no duplicate in Experimental)
 * - Strict `docs/design/ui-component-rules.md` static guardrails (no native controls, no emoji, no `:has(`)
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { PeerRow, SubSession } from "@herdr-pocket/protocol";
import { buildSwarmHiveOverview } from "@herdr-pocket/protocol";
import type { ChatRow } from "../src/lib/chatFold.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export default '';", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

describe("StatusQuotaStrip multi-window rendering", () => {
  test("AGY with 5h + 7d renders BOTH '5h' and '周' inside a single status-quota-chip button", async () => {
    const { StatusQuotaStrip } = await import("../src/components/StatusQuotaStrip.tsx");
    const { setHostQuotasSnapshot } = await import("../src/lib/hostQuotasStore.ts");
    const hostId = "host-dual";
    setHostQuotasSnapshot(hostId, {
      quotas: [
        { provider: "google", source: "agy", label: "5h · Gemini", usedPct: 11, windowMinutes: 300 },
        { provider: "google", source: "agy", label: "7d · Gemini", usedPct: 3, windowMinutes: 10080 },
      ],
      accounts: [],
      updatedAt: 1,
      sources: ["agy"],
    });
    const html = renderToStaticMarkup(createElement(StatusQuotaStrip, { hostId, focusedAgent: { harness: "antigravity" } }));
    assert.equal(html.match(/<button\b/g)?.length, 1);
    assert.match(html, /AGY/);
    assert.match(html, /5h/);
    assert.match(html, /89%/);
    assert.match(html, /周/);
    assert.match(html, /97%/);
    const ringCount = html.match(/v3-quota-micro-ring/g)?.length ?? 0;
    assert.equal(ringCount, 2, "dual-window chip should draw 2 independent QuotaMicroRing SVGs");
  });

  test("weekly-only Codex explicitly shows '周' label instead of bare ambiguous percentage", async () => {
    const { StatusQuotaStrip } = await import("../src/components/StatusQuotaStrip.tsx");
    const { setHostQuotasSnapshot } = await import("../src/lib/hostQuotasStore.ts");
    const hostId = "host-weekly";
    setHostQuotasSnapshot(hostId, {
      quotas: [
        { provider: "openai", source: "codex", label: "7 天周额度", usedPct: 93, windowMinutes: 10080 },
      ],
      accounts: [],
      updatedAt: 1,
      sources: ["codex"],
    });
    const html = renderToStaticMarkup(createElement(StatusQuotaStrip, { hostId, focusedAgent: { harness: "codex" } }));
    assert.equal(html.match(/<button\b/g)?.length, 1);
    assert.match(html, /Codex/);
    assert.match(html, /周/);
    assert.match(html, /7%/);
    assert.doesNotMatch(html, />5h</);
  });
});

describe("PeerMessageRow redesigned left collaboration bubble", () => {
  test("displays medium multi-line HRP messages completely by default, supports renderBody Markdown, and keeps header calm (no '展开' in header)", async () => {
    const { PeerMessageRow } = await import("../src/components/PeerMessageRow.tsx");
    const mediumText = "核心验证已完成：\n1. 多窗口 5h + 周额度完整展示\n2. 左侧协作气泡支持 Markdown 渲染\n3. 无任何过早截断";
    const row: PeerRow = {
      id: "e-peer-1",
      session: "agy:demo",
      ts: 1_700_000_000_000,
      peer: {
        id: "m-1",
        alias: "QA Reviewer",
        sender: { agent: "dev-mac/hc:t4gw", sessionKey: "codex:t4gw" },
      },
      messages: [{ id: "m-1", text: mediumText }],
    };

    const html = renderToStaticMarkup(
      createElement(PeerMessageRow, {
        row,
        origin: "dev-mac/hc:t4jm",
        renderBody: (txt: string) => createElement("div", { className: "md-peer-test" }, txt),
      }),
    );

    const headChunk = html.slice(html.indexOf('class="peer-head"'), html.indexOf('class="peer-body'));
    assert.doesNotMatch(headChunk, /展开/);
    assert.match(html, /md-peer-test/);
    assert.doesNotMatch(html, /peer-body is-short/, "medium messages <= 480 chars must stay expanded by default");
    assert.match(html, /无任何过早截断/);
  });

  test("long HRP message places subtle fold toggle in footer (.peer-foot) instead of header", async () => {
    const { PeerMessageRow } = await import("../src/components/PeerMessageRow.tsx");
    const longText = Array.from({ length: 14 }, (_, i) => `第 ${i + 1} 行：详细跨会话同步记录与构建校验输出`).join("\n");
    const row: PeerRow = {
      id: "e-peer-long",
      session: "agy:demo",
      ts: 1_700_000_000_000,
      peer: {
        id: "m-long",
        alias: "QA Reviewer",
        sender: { agent: "dev-mac/hc:t4gw", sessionKey: "codex:t4gw" },
      },
      messages: [{ id: "m-long", text: longText }],
    };

    const html = renderToStaticMarkup(
      createElement(PeerMessageRow, {
        row,
        origin: "dev-mac/hc:t4jm",
      }),
    );
    assert.match(html, /class="peer-foot"/);
    assert.match(html, /peer-fold/);
  });
});

describe("ChatTurnRail & Antigravity SwarmHiveVisuals", () => {
  test("ChatTurnRail renders DeepSeek Harness-inspired left ticks for >= 2 turns and hides for < 2", async () => {
    const { ChatTurnRail } = await import("../src/components/ChatTurnRail.tsx");
    const singleRow: ChatRow[] = [
      { kind: "user", id: "u1", ts: 1, text: "only one" },
    ];
    const emptyHtml = renderToStaticMarkup(
      createElement(ChatTurnRail, {
        rows: singleRow,
        scrollRef: { current: null },
      }),
    );
    assert.equal(emptyHtml, "");

    const rows: ChatRow[] = [
      { kind: "user", id: "u1", ts: 1, text: "优化左下角额度条" },
      {
        kind: "peer",
        id: "p2",
        ts: 2,
        session: "agy:demo",
        peer: { id: "m2", alias: "QA", sender: { agent: "dev-mac/hc:t4gw", sessionKey: "codex:t4gw" } },
        messages: [{ id: "m2", text: "055e9957 回归全绿" }],
      },
      { kind: "user", id: "u3", ts: 3, text: "参考 DeepSeek Harness 左侧导航" },
    ];
    const html = renderToStaticMarkup(
      createElement(ChatTurnRail, {
        rows,
        scrollRef: { current: null },
      }),
    );
    assert.match(html, /data-testid="chat-turn-rail"/);
    assert.equal(html.match(/class="chat-turn-tick/g)?.length, 3);
    assert.match(html, /kind-peer/);
  });

  test("SwarmHiveMapStrip renders geometric hex SVG, coordinator node, and clickable worker hex cards", async () => {
    const { SwarmHiveMapStrip } = await import("../src/components/harnesses/SwarmHiveVisuals.tsx");
    const subs: SubSession[] = [
      { key: "agy:w1", harness: "antigravity", role: "ui-craft", title: "Quota strip polish", status: "working" },
      { key: "agy:w2", harness: "antigravity", role: "watchdog", title: "Swarm patrol", status: "idle" },
    ];
    const overview = buildSwarmHiveOverview("antigravity", subs);
    const html = renderToStaticMarkup(
      createElement(SwarmHiveMapStrip, {
        overview,
        items: subs,
        activeSubKey: "agy:w1",
        onSelectWorker: () => {},
      }),
    );
    assert.match(html, /data-testid="swarm-hive-map"/);
    assert.match(html, /<polygon/);
    assert.match(html, /蜂王 · Coordinator/);
    assert.match(html, /ui-craft/);
    assert.match(html, /watchdog/);
    assert.match(html, /巡检/);
  });
});

describe("ExperimentalPane & ui-component-rules.md guardrails", () => {
  test("ExperimentalPane renders default-on HRP Auto-Collab switch and special-mode harness cards", async () => {
    const { ExperimentalPane } = await import("../src/views/settings/ExperimentalPane.tsx");
    const html = renderToStaticMarkup(createElement(ExperimentalPane));
    assert.match(html, /data-testid="experimental-settings-pane"/);
    assert.doesNotMatch(html, /跨会话协作|工蜂群|DeepSeek Harness|exp-graduated/);
    const { MachinesPane } = await import("../src/views/settings/FramePanes.tsx");
    const unused = () => assert.fail("Rendering preferences must not start pairing or connection");
    const machines = renderToStaticMarkup(createElement(MachinesPane, {
      onConnectRelay: unused, onPairPhone: unused, onAddComputer: unused,
    }));
    assert.match(machines, /Atma 自动跨会话协作/);
    assert.match(machines, /Antigravity 工蜂群/);
    assert.match(machines, /DeepSeek Harness/);
    const buttons = machines.match(/<button\b[^>]+>/g) ?? [];
    for (const id of ["machines-hrp-auto-collab-switch", "machines-swarm-hive-switch", "machines-dsh-tui-switch"]) {
      const button = buttons.find(tag => tag.includes(`data-testid="${id}"`));
      assert.ok(button, id);
      assert.match(button, /role="switch"/);
      assert.match(button, /aria-checked="true"/);
      assert.doesNotMatch(button, /\sdisabled\b/);
    }
  });

  test("all new & edited UI files strictly obey ui-component-rules.md (zero native controls, zero emoji, zero :has())", () => {
    const uiFiles = [
      "../src/components/StatusQuotaStrip.tsx",
      "../src/components/PeerMessageRow.tsx",
      "../src/components/ChatTurnRail.tsx",
      "../src/components/SubagentNav.tsx",
      "../src/components/harnesses/SwarmHiveVisuals.tsx",
      "../src/views/settings/ExperimentalPane.tsx",
      "../src/mobile/MobileSettingsTab.tsx",
    ];
    for (const rel of uiFiles) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      assert.doesNotMatch(src, /<select[\s>]/, `${rel} must not use native <select>`);
      assert.doesNotMatch(src, /type=["']checkbox["']/, `${rel} must not use native checkbox`);
      assert.doesNotMatch(src, /\bwindow\.(?:confirm|alert|prompt)\s*\(/, `${rel} must not use native modal dialogs`);
      assert.doesNotMatch(src, EMOJI_RE, `${rel} must not contain Emoji characters`);
    }

    const cssFiles = [
      "../src/styles/chat-tools.css",
      "../src/styles/subagent-composer.css",
    ];
    for (const rel of cssFiles) {
      const css = readFileSync(new URL(rel, import.meta.url), "utf8");
      assert.doesNotMatch(css, /:has\(/, `${rel} must not use :has() selector`);
      assert.doesNotMatch(css, EMOJI_RE, `${rel} must not contain Emoji characters`);
    }
    const shellCss = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
    const quotaCssChunk = shellCss.slice(shellCss.indexOf(".v3-quota-strip"), shellCss.indexOf(".v3-quota-strip") + 9000);
    assert.doesNotMatch(quotaCssChunk, /:has\(/, "shell.css quota styles must not use :has() selector");
    assert.doesNotMatch(quotaCssChunk, EMOJI_RE, "shell.css quota styles must not contain Emoji characters");
  });
});
