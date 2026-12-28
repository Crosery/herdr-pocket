/**
 * Permanent deterministic regression & real-Chromium verification suite for v0.3.46-beta.22:
 * - Beta.21 CI fixes: zero `:has()` in chat-tools.css, AssistantView scrollTop pin contract,
 *   H5 Sessions queue pill immediate-show + 24px hide hysteresis.
 * - T-045: zero horizontal line inside streaming thinking pill (`TraceShimmerText` / `compact-trace.css`)
 *   and `.asst-stage-lower` stacking isolation so top fade never cuts across `.v3-dot-drawer` (`能力`).
 * - T-044: Atmamis & `atma` user-facing brand/CLI scrub across Settings, ChatUI PeerMessageRow,
 *   Onboarding, TaskBoard, and Mobile UI while keeping `hrp` backward-compatibility intact.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  QUEUE_PILL_HIDE_HYSTERESIS_PX,
  QUEUE_PILL_SHOW_HYSTERESIS_PX,
  evaluateQueuePillVisibility,
} from "../src/mobile/mobileScrollHysteresis.ts";
import type { PeerRow } from "../src/lib/chatFold.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";
import * as watchdog from "../../../scripts/verify/brand-hygiene-watchdog.mjs";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { PeerMessageRow } = await import("../src/components/PeerMessageRow.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { BrowserPane } = await import("../src/views/settings/Panes.tsx");
const { HrpCliSection } = await import("../src/components/HrpCliSection.tsx");
const { MachinesGraduatedSection } = await import("../src/views/settings/MachinesGraduatedSection.tsx");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(DESKTOP_ROOT, "../..");
const readCss = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), "utf8");

describe("Beta.21 CI regression fixes (zero protected test edits)", () => {
  test("chat-tools.css removes :has() while preserving [data-chat-windowed='true'] content-visibility: visible", () => {
    const css = readCss("apps/desktop/src/styles/chat-tools.css");
    assert.equal(css.includes(":has("), false, "chat-tools.css must contain zero :has() selectors");
    assert.match(
      css,
      /\.t3-chat-column\[data-chat-windowed="true"\]\s*>\s*\.bubble-row[\s\S]*?content-visibility:\s*visible;/,
    );
  });

  test("evaluateQueuePillVisibility keeps default 16/24 hysteresis AND supports 0px show + 24px hide band", () => {
    assert.equal(QUEUE_PILL_SHOW_HYSTERESIS_PX, 16);
    assert.equal(QUEUE_PILL_HIDE_HYSTERESIS_PX, 24);
    assert.equal(evaluateQueuePillVisibility(false, 58, 58), false);
    assert.equal(evaluateQueuePillVisibility(false, 42, 58), true);
    let vis = false;
    assert.equal((vis = evaluateQueuePillVisibility(vis, 1, 0, 0)), false);
    assert.equal((vis = evaluateQueuePillVisibility(vis, 0, 0, 0)), true);
    for (const qb of [0, 8, 12, 23]) {
      assert.equal((vis = evaluateQueuePillVisibility(vis, qb, 0, 0)), true);
    }
    assert.equal((vis = evaluateQueuePillVisibility(vis, 24, 0, 0)), false);
  });
});

describe("T-045: Thinking pill has zero horizontal underline & .asst-stage-lower isolates top fade from .v3-dot-drawer", () => {
  test("compact-trace.css & assistant-call.css remove visible shimmer underline and isolate stage-lower stacking", () => {
    const traceCss = readCss("apps/desktop/src/styles/compact-trace.css");
    const decorBlock = traceCss.match(/^\.ctv-shimmer-decor\s*\{([^}]*)\}/m)?.[1] ?? "";
    const hiBlock = traceCss.match(/^\.ctv-shimmer-hi\s*\{([^}]*)\}/m)?.[1] ?? "";
    assert.match(decorBlock, /height:\s*0;/);
    assert.match(decorBlock, /opacity:\s*0;/);
    assert.match(hiBlock, /background:\s*transparent;/);

    const asstCss = readCss("apps/desktop/src/styles/assistant-call.css");
    assert.equal(asstCss.includes(":has("), false, "assistant-call.css must contain zero :has() selectors");
    assert.match(
      asstCss,
      /\.assistant-pane-root\[data-chatui-parity="1"\]\s+\.asst-stage-lower\[data-stage-layout="thread"\]\s*\{[^}]*isolation:\s*isolate;/s,
    );
  });

  test("Real Headless Chromium (Light & Dark): 0px thinking-pill underline across streaming updates and isolated drawer stacking", async (t) => {
    const entry = String.raw`
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { CompactTraceViewport } from "/src/components/CompactTraceViewport.tsx";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/compact-trace.css";
import "/src/styles/assistant-call.css";
import "/src/styles/plugin-media.css";

const h = React.createElement;
const root = createRoot(document.getElementById("test"));
const frame = () => new Promise((r) => requestAnimationFrame(r));

let setSnippetGlobal = null;
function StageHarness() {
  const [snippet, setSnippet] = useState("另外注意，用户此刻只是“你好啊”。我回一句“在，");
  setSnippetGlobal = setSnippet;
  const row = {
    id: "asst-trace-live",
    pos: 0,
    ts: Date.now() - 5000,
    endTs: 0,
    headline: "思考中…",
    tools: [],
    thoughts: [snippet],
    notes: [],
    failedCount: 0,
    runningCount: 1,
    hasFollowingAssistant: false,
    entries: [{ kind: "thinking", id: "th-1", text: snippet, ts: Date.now() - 5000, streaming: true }],
  };
  return h("div", { className: "v3-assistant-stage is-centered-dot", style: { width: "1100px", height: "620px", display: "flex", flexDirection: "column" } },
    h("div", { className: "v3-asst-body is-centered", "data-rail": "drawer", style: { flex: 1, position: "relative" } },
      h("div", { className: "v3-asst-center", style: { flex: 1 } },
        h("div", { className: "assistant-pane-root is-full-stage", "data-chatui-parity": "1", style: { display: "flex", flexDirection: "column", width: "100%" } },
          h("div", { style: { height: "80px", flex: "none" } }, "小羊 >"),
          h("div", { className: "asst-stage-lower", id: "probe-stage-lower", "data-stage-layout": "thread", style: { flex: 1, display: "flex", flexDirection: "column" } },
            h("div", { className: "asst-chat-scroll", style: { flex: 1, overflowY: "auto" } },
              h("div", { className: "asst-turn-progress-stack" },
                h("div", { className: "asst-exec-chain is-chatui is-running is-live" },
                  h(CompactTraceViewport, { mode: "deepseek", row, groupActive: true, turnWorking: true, headerBtnClassName: "asst-exec-head" })
                )
              )
            )
          )
        )
      ),
      h("aside", { className: "v3-dot-drawer", id: "probe-drawer", "data-motion": "open" },
        h("div", { className: "v3-dot-drawer-head" }, h("h2", null, "能力")),
        h("div", { className: "v3-dot-drawer-stage" },
          h("div", { className: "v3-asst-inline-page v3-asst-abilities" },
            h("section", { className: "v3-abilities-hero", id: "probe-abilities-hero" },
              h("div", { className: "v3-abilities-hero-head" }, h("span", { className: "v3-abilities-hero-title" }, "小羊插件工具包"))
            )
          )
        )
      )
    )
  );
}

window.run = async (theme) => {
  document.documentElement.dataset.theme = theme;
  flushSync(() => root.render(h(StageHarness, { key: theme })));
  await frame();
  await frame();
  const sweepBefore = document.querySelector(".ctv-ds-head-snippet .ctv-shimmer-sweep");
  for (let i = 0; i < 6; i += 1) {
    flushSync(() => setSnippetGlobal("另外注意，用户此刻只是“你好啊”。我回一句“在，马上看" + "。".repeat(i + 1)));
    await frame();
  }
  const sweepAfter = document.querySelector(".ctv-ds-head-snippet .ctv-shimmer-sweep");
  const decorEls = [...document.querySelectorAll(".ctv-shimmer-decor")];
  const hiEls = [...document.querySelectorAll(".ctv-shimmer-hi")];
  const maxDecorHeight = Math.max(0, ...decorEls.map((el) => el.getBoundingClientRect().height));
  const maxDecorOpacity = Math.max(0, ...decorEls.map((el) => Number(getComputedStyle(el).opacity)));
  const hiBgs = hiEls.map((el) => getComputedStyle(el).backgroundColor);

  const stageLower = document.getElementById("probe-stage-lower");
  const drawer = document.getElementById("probe-drawer");
  const hero = document.getElementById("probe-abilities-hero");
  const stageRect = stageLower.getBoundingClientRect();
  const heroRect = hero.getBoundingClientRect();
  // Point inside the drawer at the exact Y where .asst-stage-lower::before top fade sits
  const hitX = Math.round(heroRect.left + heroRect.width / 2);
  const hitY = Math.round(stageRect.top + 8);
  const topElAtOverlap = document.elementFromPoint(hitX, hitY);
  return {
    sameSweepNode: sweepBefore === sweepAfter && sweepBefore !== null,
    decorCount: decorEls.length,
    maxDecorHeight,
    maxDecorOpacity,
    allHiTransparent: hiBgs.length > 0 && hiBgs.every((bg) => bg === "rgba(0, 0, 0, 0)" || bg === "transparent"),
    stageIsolation: getComputedStyle(stageLower).isolation,
    drawerOwnsTopHit: Boolean(topElAtOverlap && drawer.contains(topElAtOverlap)),
  };
};
`;
    await runRendererProbe(
      t,
      { entry, entries: ["src/components/CompactTraceViewport.tsx"] },
      async (page) => {
        await page.send("Emulation.setDeviceMetricsOverride", {
          width: 1200,
          height: 700,
          deviceScaleFactor: 1,
          mobile: false,
        });
        for (const theme of ["light", "dark"] as const) {
          const res = await page.evalJson(`window.run(${JSON.stringify(theme)})`);
          assert.equal(res.sameSweepNode, true, `[${theme}] streaming tokens must not remount shimmer span`);
          assert.ok(res.decorCount >= 2, `[${theme}] shimmer containers stay mounted for guardrails`);
          assert.equal(res.maxDecorHeight, 0, `[${theme}] thinking pill shimmer decor must be 0px high (no gray line)`);
          assert.equal(res.maxDecorOpacity, 0, `[${theme}] thinking pill shimmer decor must be opacity 0`);
          assert.equal(res.allHiTransparent, true, `[${theme}] .ctv-shimmer-hi must have transparent background`);
          assert.equal(res.stageIsolation, "isolate", `[${theme}] .asst-stage-lower must isolate its ::before fade`);
          assert.equal(res.drawerOwnsTopHit, true, `[${theme}] .v3-dot-drawer must paint cleanly above .asst-stage-lower::before`);
        }
      },
    );
  });
});

describe("T-044: User-facing Atmamis & atma CLI copy scrub", () => {
  test("Rendered Settings Browser, CLI, and Machines components display atma commands and Atma labels", () => {
    const browserHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(BrowserPane)));
    assert.ok(browserHtml.includes("atma plugin browser"), "BrowserPane must render atma plugin browser");
    assert.equal(browserHtml.includes(">hrp plugin browser<"), false);
    assert.deepEqual(watchdog.scanBrandText("BrowserPane.render", browserHtml), []);
    assert.equal(/\p{Extended_Pictographic}/u.test(browserHtml), false);

    const cliHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(HrpCliSection)));
    assert.ok(cliHtml.includes("atma"), "HrpCliSection must render atma CLI name");
    assert.ok(cliHtml.includes("兼容 hrp"), "HrpCliSection must note hrp backward compatibility");
    assert.deepEqual(watchdog.scanBrandText("HrpCliSection.render", cliHtml), []);

    const machinesHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(MachinesGraduatedSection)),
    );
    assert.ok(machinesHtml.includes("Atma 自动跨会话协作"), "MachinesGraduatedSection must render Atma 自动跨会话协作");
    assert.equal(machinesHtml.includes("HRP 自动跨会话协作"), false);
    assert.deepEqual(watchdog.scanBrandText("MachinesGraduatedSection.render", machinesHtml), []);
  });

  test("PeerMessageRow renders Atma 协作 / Atma 协作回复 and upgrades legacy HRP labels while preserving Uniflo 协作", () => {
    const longText = "跨会话联调验收结果：\n".repeat(12);
    const makeRow = (peer: PeerRow["peer"]): PeerRow => ({
      id: "peer-brand-check",
      session: "agy:demo",
      ts: 1_700_000_000_000,
      peer,
      messages: [{ id: "m1", text: longText }],
    });

    const plainHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(PeerMessageRow, {
        row: makeRow({ id: "p1", sender: { agent: "mac/hc:t1", sessionKey: "codex:1" } }),
        origin: "mac/hc:t2",
      })),
    );
    assert.ok(plainHtml.includes("Atma 协作"), "default peer footer badge must display Atma 协作");
    assert.equal(plainHtml.includes("HRP 协作"), false);

    const legacyReplyHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(PeerMessageRow, {
        row: makeRow({ id: "p2", isReply: true, channelLabel: "HRP 协作回复", sender: { agent: "mac/hc:t1", sessionKey: "codex:1" } }),
        origin: "mac/hc:t2",
      })),
    );
    assert.ok(legacyReplyHtml.includes("Atma 协作回复"), "legacy HRP 协作回复 channelLabel must display as Atma 协作回复");
    assert.equal(legacyReplyHtml.includes("HRP 协作"), false);

    const unifloHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(PeerMessageRow, {
        row: makeRow({ id: "p3", channelLabel: "Uniflo 协作", sender: { agent: "mac/hc:t1", sessionKey: "codex:1" } }),
        origin: "mac/hc:t2",
      })),
    );
    assert.ok(unifloHtml.includes("Uniflo 协作"), "custom channelLabel like Uniflo 协作 must remain untouched");
  });
});
