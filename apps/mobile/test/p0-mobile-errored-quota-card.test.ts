import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import { classifyAgentErrorCategory, isStaleWorkingAfterTurnEnd } from "../../../packages/protocol/src/index.ts";

const QUEUE_URL = new URL("../src/lib/chatQueue.ts", import.meta.url);
const DETAIL_URL = new URL("../src/components/detail.tsx", import.meta.url);

describe("P0 Bug A4 (Mobile): errored agents exit thinking immediately and render quota/error recovery card", () => {
  test("protocol isStaleWorkingAfterTurnEnd + classifyAgentErrorCategory handle errored quota states deterministically", () => {
    assert.equal(
      isStaleWorkingAfterTurnEnd({
        status: "working",
        errored: true,
        statusSince: Date.now(),
        events: [],
        hasRecentOutgoing: true,
      }),
      true,
      "errored working agent must immediately be treated as non-working even without turn_end",
    );
    assert.equal(classifyAgentErrorCategory("Google AI Ultra 额度已耗尽 · 重置：Dec 25 at 11:25 AM"), "quota");
    assert.equal(classifyAgentErrorCategory("触发限流 (429) · 重置：2m"), "rate_limit");
    assert.equal(classifyAgentErrorCategory("Connection reset by peer"), "error");
  });

  test("mobile chatQueue.ts exits working on agent.errored and detail.tsx renders dedicated quota/error recovery card with 重试 / 切终端 / 看额度", () => {
    const queueSrc = readFileSync(QUEUE_URL, "utf8");
    const detailSrc = readFileSync(DETAIL_URL, "utf8");

    assert.match(queueSrc, /if\s*\(\s*agent\.errored\s*\)\s*return\s+false\s*;/, "isMobileAgentEffectivelyWorking must return false immediately on agent.errored");
    assert.ok(detailSrc.includes("Boolean(agent.errored)"), "showWaitingCard must activate on agent.errored");
    assert.ok(detailSrc.includes('testID="mobile-agent-error-card"'), "WaitingCard must render dedicated error card");
    assert.ok(detailSrc.includes("额度已耗尽"), "mobile error card must show quota exhausted heading");
    assert.ok(detailSrc.includes("重试") && detailSrc.includes("切终端") && detailSrc.includes("看额度"), "mobile error card must offer 重试 / 切终端 / 看额度");
    assert.ok(detailSrc.includes("onOpenQuotas={openUsageCard}"), "mobile error card must wire 看额度 to openUsageCard");
  });
});
