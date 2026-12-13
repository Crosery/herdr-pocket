import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { buildSwarmHiveOverview, type ConvEvent, type SubSession } from "@herdr-pocket/protocol";
import {
  AUTO_RESUME_BASE_DELAY_MS,
  AUTO_RESUME_MAX_DELAY_MS,
  AUTO_RESUME_MAX_RETRIES,
  computeAutoResumeDelayMs,
  detectAutoResumeCandidate,
  isRecoverableTransientErrorText,
} from "../src/lib/autoResume.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

describe("HRP PeerMessageRow deterministic focus-anchor math (zero jump, zero pinned_bottom_drift)", () => {
  test("exports synchronous toggle event name for AgentsView scroll release", async () => {
    const { POCKET_PEER_CARD_TOGGLE_EVENT } = await import("../src/components/PeerMessageRow.tsx");
    assert.equal(POCKET_PEER_CARD_TOGGLE_EVENT, "pocket:peer-card-toggle");
  });

  test("expanding a short card mid-viewport keeps exact top anchor with 0px shift", async () => {
    const { computePeerCardAnchorScrollTop } = await import("../src/components/PeerMessageRow.tsx");
    const nextTop = computePeerCardAnchorScrollTop({
      scrollTop: 1200,
      beforeOffsetInViewport: 140,
      afterOffsetInViewport: 140,
      cardHeightAfter: 240,
      viewportHeight: 600,
      expanding: true,
    });
    assert.equal(nextTop, 1200);
  });

  test("expanding a card near bottom gently scrolls only enough to reveal body while keeping header visible", async () => {
    const { computePeerCardAnchorScrollTop } = await import("../src/components/PeerMessageRow.tsx");
    // Card top at 520 inside 600px viewport; expands to 420px tall (bottom = 940, overflows 600-16=584 by 356px)
    // Header can move up at most 520 - 14 = 506px -> gentleDelta = min(356, 506) = 356px
    const nextTop = computePeerCardAnchorScrollTop({
      scrollTop: 1500,
      beforeOffsetInViewport: 520,
      afterOffsetInViewport: 520,
      cardHeightAfter: 420,
      viewportHeight: 600,
      expanding: true,
    });
    assert.equal(nextTop, 1856);
    const resultingHeaderTop = 520 - (nextTop - 1500);
    assert.ok(resultingHeaderTop >= 14, `header top (${resultingHeaderTop}) must stay >= 14px`);
  });

  test("expanding an ultra-tall card (> viewport height) anchors header at 14px instead of yanking to bottom", async () => {
    const { computePeerCardAnchorScrollTop } = await import("../src/components/PeerMessageRow.tsx");
    const nextTop = computePeerCardAnchorScrollTop({
      scrollTop: 800,
      beforeOffsetInViewport: 360,
      afterOffsetInViewport: 360,
      cardHeightAfter: 1800,
      viewportHeight: 600,
      expanding: true,
    });
    // maxDownKeepingHeader = 360 - 14 = 346
    assert.equal(nextTop, 1146);
    assert.equal(360 - (nextTop - 800), 14);
  });

  test("collapsing a card cancels upward/downward top-edge drift cleanly without jumping to bottom", async () => {
    const { computePeerCardAnchorScrollTop } = await import("../src/components/PeerMessageRow.tsx");
    const nextTop = computePeerCardAnchorScrollTop({
      scrollTop: 1400,
      beforeOffsetInViewport: 120,
      afterOffsetInViewport: 185,
      cardHeightAfter: 110,
      viewportHeight: 600,
      expanding: false,
    });
    assert.equal(nextTop, 1465);
  });

  test("PBT (300 randomized geometries): output is always finite >= 0 and expansion never scrolls header past top margin", async () => {
    const { computePeerCardAnchorScrollTop } = await import("../src/components/PeerMessageRow.tsx");
    let seed = 0x51a7c3;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let i = 0; i < 300; i += 1) {
      const scrollTop = Math.floor(rand() * 5000);
      const viewportHeight = 260 + Math.floor(rand() * 900);
      const beforeOffset = 20 + Math.floor(rand() * (viewportHeight - 40));
      const drift = Math.floor((rand() - 0.5) * 160);
      const afterOffset = beforeOffset + drift;
      const cardHeightAfter = 60 + Math.floor(rand() * 2400);
      const expanding = i % 2 === 0;

      const nextTop = computePeerCardAnchorScrollTop({
        scrollTop,
        beforeOffsetInViewport: beforeOffset,
        afterOffsetInViewport: afterOffset,
        cardHeightAfter,
        viewportHeight,
        expanding,
      });
      assert.equal(Number.isFinite(nextTop), true);
      assert.ok(nextTop >= 0, `trial ${i}: scrollTop must never be negative`);
      if (expanding && nextTop > 0) {
        const finalHeaderTop = afterOffset - (nextTop - scrollTop);
        assert.ok(
          finalHeaderTop >= Math.min(beforeOffset, 14) - 1,
          `trial ${i}: expansion pushed card header out of viewport (finalHeaderTop=${finalHeaderTop})`,
        );
      }
    }
  });
});

describe("Dynamic Auto-Resume transient-error engine (deterministic structural watermark)", () => {
  test("classifies transient network/rate-limit/5xx errors as recoverable and permanent auth/billing/cancel as non-recoverable", () => {
    const transientSamples = [
      "HTTP 429 Too Many Requests: rate_limit_exceeded",
      "502 Bad Gateway from upstream",
      "Anthropic overloaded_error: service temporarily unavailable",
      "fetch failed: ECONNRESET socket hang up",
      "stream disconnected unexpectedly",
      "请求超时，网络波动导致连接中断",
    ];
    for (const s of transientSamples) {
      assert.equal(isRecoverableTransientErrorText(s), true, `should recover: ${s}`);
    }

    const permanentSamples = [
      "401 Unauthorized: invalid_api_key",
      "403 Forbidden: permission_denied",
      "insufficient_quota: billing limit reached",
      "Request cancelled by user",
      "context_length_exceeded for model",
      "HTTP 401 unauthorized (even if text mentions timeout / 502)",
      "余额不足，请充值",
    ];
    for (const s of permanentSamples) {
      assert.equal(isRecoverableTransientErrorText(s), false, `must NOT recover: ${s}`);
    }
  });

  test("backoff follows exact exponential schedule capped cleanly at AUTO_RESUME_MAX_DELAY_MS", () => {
    assert.equal(computeAutoResumeDelayMs(0), AUTO_RESUME_BASE_DELAY_MS);
    assert.equal(computeAutoResumeDelayMs(1), AUTO_RESUME_BASE_DELAY_MS * 2);
    assert.equal(computeAutoResumeDelayMs(2), AUTO_RESUME_BASE_DELAY_MS * 4);
    assert.equal(computeAutoResumeDelayMs(10), AUTO_RESUME_MAX_DELAY_MS);
    assert.equal(AUTO_RESUME_MAX_RETRIES, 3);
  });

  test("detectAutoResumeCandidate uses structural event ID watermark and respects turn boundaries", () => {
    const events: ConvEvent[] = [
      { id: "u1", kind: "user_message", ts: 1000, text: "修一下这个 bug" },
      { id: "e1", kind: "system", ts: 1001, summary: "HTTP 503 Service Unavailable" },
    ];
    const first = detectAutoResumeCandidate(events, null);
    assert.equal(first?.errorId, "e1");
    // Same structural errorId must NEVER re-trigger regardless of wall-clock time
    assert.equal(detectAutoResumeCandidate(events, "e1"), null);

    // Substantive assistant reply AFTER an earlier transient system error MUST suppress auto-resume
    const recovered: ConvEvent[] = [
      ...events,
      { id: "a1", kind: "assistant_message", ts: 1002, text: "已通过重试完成全部修复并验证通过，详情如下……" },
    ];
    assert.equal(detectAutoResumeCandidate(recovered, null), null, "substantive reply after transient error must suppress auto-resume");

    const newTurn: ConvEvent[] = [
      ...recovered,
      { id: "u2", kind: "user_message", ts: 1003, text: "下一步" },
    ];
    assert.equal(detectAutoResumeCandidate(newTurn, null), null);
  });
});

describe("Redesigned List-Native Swarm Roster & Sidebar Tree + ui-component-rules.md guardrails", () => {
  test("SwarmHiveMapStrip renders calm grouped roster (topology collapsed by default) & SidebarSwarmTree renders inline workers", async () => {
    const { SidebarSwarmTree, SwarmHiveMapStrip } = await import("../src/components/harnesses/SwarmHiveVisuals.tsx");
    const subs: SubSession[] = [
      { key: "agy:w1", harness: "antigravity", role: "builder-breaker", title: "Fix core", status: "working", steps: 12, costUsd: 0.14 },
      { key: "agy:w2", harness: "antigravity", role: "watchdog-whip", title: "Patrol", status: "waiting" },
    ];
    const overview = buildSwarmHiveOverview("antigravity", subs, subs.length);
    const rosterHtml = renderToStaticMarkup(
      createElement(SwarmHiveMapStrip, {
        overview,
        items: subs,
        onSelectWorker: () => {},
      }),
    );
    assert.match(rosterHtml, /data-testid="swarm-hive-map"/);
    assert.match(rosterHtml, /data-testid="swarm-roster-topo-toggle"/);
    assert.doesNotMatch(rosterHtml, /data-testid="swarm-hive-graph"/, "SVG topology must stay collapsed by default");
    assert.match(rosterHtml, /作业中/);
    assert.match(rosterHtml, /待命 \/ 已完成/);

    const treeHtml = renderToStaticMarkup(
      createElement(SidebarSwarmTree, {
        overview,
        items: subs,
        loading: false,
        totalCount: 2,
        onSelectWorker: () => {},
        onOpenAll: () => {},
      }),
    );
    assert.match(treeHtml, /data-testid="sidebar-swarm-tree"/);
    assert.match(treeHtml, /@builder-breaker/);
    assert.match(treeHtml, /@watchdog-whip/);
  });

  test("all Wave A new & edited UI/CSS files strictly obey ui-component-rules.md (zero native controls, zero Emoji, zero :has())", () => {
    const uiFiles = [
      "../src/components/PeerMessageRow.tsx",
      "../src/components/harnesses/SwarmHiveVisuals.tsx",
      "../src/components/harnesses/swarmSubsStore.ts",
      "../src/components/SpendOverviewPanel.tsx",
      "../src/components/StatusRightTelemetry.tsx",
      "../src/components/AgentUsageCard.tsx",
      "../src/components/ModelSwitchDropdown.tsx",
      "../src/lib/autoResume.ts",
    ];
    for (const rel of uiFiles) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      assert.doesNotMatch(src, /<select[\s>]/, `${rel} must not use native <select>`);
      assert.doesNotMatch(src, /type=["']checkbox["']/, `${rel} must not use native checkbox`);
      assert.doesNotMatch(src, /\bwindow\.(?:confirm|alert|prompt)\s*\(/, `${rel} must not use native dialogs`);
      assert.doesNotMatch(src, EMOJI_RE, `${rel} must not contain Emoji`);
    }
    const fullCssFiles = [
      "../src/styles/subagent-composer.css",
      "../src/styles/chat-tools.css",
    ];
    for (const rel of fullCssFiles) {
      const css = readFileSync(new URL(rel, import.meta.url), "utf8");
      assert.doesNotMatch(css, /:has\(/, `${rel} must not use :has()`);
    }
    const shellCss = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
    const rtIdx = shellCss.indexOf(".v3-rt-strip");
    assert.ok(rtIdx >= 0, "shell.css must define .v3-rt-strip");
    assert.doesNotMatch(shellCss.slice(rtIdx), /:has\(/, "new bottom-right telemetry CSS must not use :has()");
    const appCss = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");
    const spendIdx = appCss.indexOf(".spend-panel");
    assert.ok(spendIdx >= 0, "app.css must define .spend-panel");
    assert.doesNotMatch(appCss.slice(spendIdx), /:has\(/, "new spend panel CSS must not use :has()");
  });
});
