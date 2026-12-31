/**
 * Permanent deterministic regression tests for mobile ChatUI sticky optimistic
 * handover parity (zero premature 8s vanish on slash skills/prompts and active turns).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

installMobileTsxHooks({
  namespace: "hp-b32-mobile-chat-send-sticky",
  transpileTs: false,
});

test("mobileChatDedup: slash prompt turns (/lead, /swarm, file paths) stay visible past 8s & converge 1:1 on echo", async () => {
  const { reconcileMobilePendingSends } = await import("../src/lib/mobileChatDedup.ts");

  const t0 = 1_796_600_000_000;
  const historyRows = [
    { type: "user" as const, id: "u-0", text: "初始化检查", ts: t0 - 60_000 },
    { type: "assistant" as const, id: "a-1", text: "已完成初始化", ts: t0 - 50_000 },
  ];

  const slashPrompt = "/lead 请对本次变更执行完整审查并确认发送态不会在慢轮询期间消失";
  const pendingSlashPrompt = {
    id: "mp-lead-1",
    text: slashPrompt,
    ts: t0,
    sentAt: t0 + 150,
    state: "sent" as const,
    baselineIds: ["u-0", "a-1"],
  };

  // Across 5 consecutive non-echoing polls (2s, 6s, 9.5s, 20s, 120s), slash prompt MUST stay visible.
  for (const dt of [2_000, 6_000, 9_500, 20_000, 120_000]) {
    const res = reconcileMobilePendingSends(
      [pendingSlashPrompt],
      historyRows,
      { status: "idle", queued: 0, harness: "claude" },
      t0 + dt,
    );
    assert.equal(res.shown.length, 1, `slash prompt vanished on mobile at +${dt}ms`);
    assert.deepEqual(res.drop, [], `slash prompt dropped on mobile at +${dt}ms`);
  }

  // Once host echoes the real user row, converges 1:1.
  const echoed = reconcileMobilePendingSends(
    [pendingSlashPrompt],
    [...historyRows, { type: "user" as const, id: "u-2", text: slashPrompt, ts: t0 + 25_000 }],
    { status: "working", queued: 0, harness: "claude" },
    t0 + 26_000,
  );
  assert.equal(echoed.shown.length, 0);
  assert.equal(echoed.echoes.get("u-2")?.id, "mp-lead-1");
});

test("mobileChatDedup: pure control slash (/cost) still expires after 8s post-sentAt, while working sent stays sticky past 3m", async () => {
  const { reconcileMobilePendingSends } = await import("../src/lib/mobileChatDedup.ts");

  const t0 = 1_796_700_000_000;
  const controlSlash = {
    id: "mp-cost-1",
    text: "/cost",
    ts: t0,
    sentAt: t0 + 8_100, // slow 8.1s RPC before delivery
    state: "sent" as const,
    baselineIds: ["u-0"],
  };

  // Right after slow RPC delivery (now - ts = 8.2s, now - sentAt = 100ms): MUST NOT expire.
  const rightAfterDelivery = reconcileMobilePendingSends(
    [controlSlash],
    [{ type: "user" as const, id: "u-0", text: "hi", ts: t0 - 10_000 }],
    { status: "idle", queued: 0, harness: "claude" },
    t0 + 8_200,
  );
  assert.equal(rightAfterDelivery.shown.length, 1);
  assert.deepEqual(rightAfterDelivery.drop, []);

  // After 8.5s past sentAt: pure control slash expires cleanly.
  const afterControlTtl = reconcileMobilePendingSends(
    [controlSlash],
    [{ type: "user" as const, id: "u-0", text: "hi", ts: t0 - 10_000 }],
    { status: "idle", queued: 0, harness: "claude" },
    t0 + 8_100 + 8_500,
  );
  assert.equal(afterControlTtl.shown.length, 0);
  assert.deepEqual(afterControlTtl.drop, ["mp-cost-1"]);

  // Active working prompt survives 20 minutes without vanishing.
  const activePrompt = {
    id: "mp-work-1",
    text: "请跑完所有长耗时回归验证",
    ts: t0,
    sentAt: t0 + 200,
    state: "sent" as const,
    baselineIds: ["u-0"],
  };
  const twentyMinLater = reconcileMobilePendingSends(
    [activePrompt],
    [{ type: "user" as const, id: "u-0", text: "hi", ts: t0 - 10_000 }],
    { status: "working", queued: 0, harness: "claude" },
    t0 + 20 * 60_000,
  );
  assert.equal(twentyMinLater.shown.length, 1);
  assert.deepEqual(twentyMinLater.drop, []);
});
