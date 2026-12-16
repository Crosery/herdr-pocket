import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const appCss = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");
const callCss = readFileSync(new URL("../src/styles/assistant-call.css", import.meta.url), "utf8");

function evalClampPaddingRight(stageWidthPx: number, thresholdPx: number, maxRailPx: number): number {
  return Math.max(0, Math.min(maxRailPx, thresholdPx - stageWidthPx));
}

describe("assistant stage wide-viewport rail collision clearance", () => {
  it("uses collision-aware container-width clamp so clicking the top avatar never shifts the chat column when ample right margin exists", () => {
    const cardMatch = appCss.match(
      /\.is-centered-dot \.v3-asst-body\.is-centered:not\(\.is-exclusive\)\[data-rail="card"\]\s*\{[^}]*padding-right:\s*clamp\(0px,\s*calc\((\d+)px\s*-\s*100cqi\),\s*(\d+)px\)/,
    );
    const drawerMatch = appCss.match(
      /\.is-centered-dot \.v3-asst-body\.is-centered:not\(\.is-exclusive\)\[data-rail="drawer"\]\s*\{[^}]*padding-right:\s*clamp\(0px,\s*calc\((\d+)px\s*-\s*100cqi\),\s*(\d+)px\)/,
    );
    assert.ok(cardMatch, "expected collision-aware clamp on [data-rail='card'] padding-right");
    assert.ok(drawerMatch, "expected collision-aware clamp on [data-rail='drawer'] padding-right");

    const cardThreshold = Number(cardMatch[1]);
    const cardRail = Number(cardMatch[2]);
    const drawerThreshold = Number(drawerMatch[1]);
    const drawerRail = Number(drawerMatch[2]);

    assert.equal(cardRail, 292);
    assert.equal(drawerRail, 516);

    const chatColMax = Number(callCss.match(/\.asst-chat-column\s*\{[^}]*max-width:\s*(\d+)px/)?.[1] ?? 0);
    assert.equal(chatColMax, 740);

    // Wide desktop displays (e.g. 2573px window -> ~2330px stage, or 1600px stage) MUST have 0px shift.
    for (const wideStage of [1400, 1600, 1920, 2330]) {
      const cardPad = evalClampPaddingRight(wideStage, cardThreshold, cardRail);
      assert.equal(cardPad, 0, `expected 0px card shift at stage width ${wideStage}px, got ${cardPad}px`);
      const chatRight = wideStage / 2 + chatColMax / 2;
      const cardLeft = wideStage - cardRail;
      assert.ok(cardLeft - chatRight >= 16, `card overlaps chat column at ${wideStage}px`);
    }

    // Ultra-wide desktop (2330px stage) also keeps 0px shift when opening the 500px drawer.
    assert.equal(evalClampPaddingRight(2330, drawerThreshold, drawerRail), 0);

    // Medium / compact split stages reserve just enough clearance so card/drawer never overlaps the 740px column.
    for (const mediumStage of [960, 1080, 1200, 1320]) {
      const cardPad = evalClampPaddingRight(mediumStage, cardThreshold, cardRail);
      const centeredWidth = mediumStage - cardPad;
      const chatRight = centeredWidth / 2 + Math.min(chatColMax, centeredWidth - 36) / 2;
      const cardLeft = mediumStage - cardRail;
      assert.ok(
        cardLeft - chatRight >= 16,
        `card collided with chat column at stage ${mediumStage}px: chatRight=${chatRight}, cardLeft=${cardLeft}`,
      );
    }

    for (const drawerStage of [1180, 1360, 1600, 1920]) {
      const drawerPad = evalClampPaddingRight(drawerStage, drawerThreshold, drawerRail);
      const centeredWidth = drawerStage - drawerPad;
      const chatRight = centeredWidth / 2 + Math.min(chatColMax, centeredWidth - 36) / 2;
      const drawerLeft = drawerStage - drawerRail;
      assert.ok(
        drawerLeft - chatRight >= 16,
        `drawer collided with chat column at stage ${drawerStage}px: chatRight=${chatRight}, drawerLeft=${drawerLeft}`,
      );
    }
  });

  it("wires Feishu live status, manual App Secret + pairing code UI, and memory utilization controls cleanly", () => {
    const inlineSrc = readFileSync(new URL("../src/components/AssistantInlineWorkspace.tsx", import.meta.url), "utf8");
    const memPaneSrc = readFileSync(new URL("../src/views/settings/AssistantMemoryPane.tsx", import.meta.url), "utf8");

    assert.match(inlineSrc, /长连接在线/);
    assert.match(inlineSrc, /待发配对码/);
    assert.match(inlineSrc, /需补全密钥/);
    assert.match(inlineSrc, /data-testid="social-feishu-pairing-box"/);
    assert.match(inlineSrc, /data-testid="social-feishu-appid-input"/);
    assert.match(inlineSrc, /data-testid="social-feishu-secret-input"/);
    assert.match(inlineSrc, /data-testid="social-feishu-connect-btn"/);
    assert.doesNotMatch(inlineSrc, /\/v1\//);

    assert.match(memPaneSrc, /data-testid="memory-utilization-bar"/);
    assert.match(memPaneSrc, /data-testid="memory-prune-stale-btn"/);
    assert.match(memPaneSrc, /长期沉淀/);
    assert.match(memPaneSrc, /临时动态/);
    assert.match(memPaneSrc, /曾被召回/);
  });
});
