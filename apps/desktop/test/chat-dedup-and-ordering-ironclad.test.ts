import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { ChatRow } from "../src/lib/chatFold.ts";
import {
  interleaveOptimisticSends,
  reconcileOutgoingSends,
  stripMediaAndFilePaths,
  type OutgoingSendLike,
} from "../src/lib/chatQueueLogic.ts";

function makeUserRow(
  id: string,
  text: string,
  ts: number,
  extra?: { attachedLines?: string[]; attachedCount?: number; matchText?: string },
): Extract<ChatRow, { kind: "user" }> {
  return {
    kind: "user",
    id,
    text,
    ts,
    attachedCount: extra?.attachedCount ?? 0,
    attachedLines: extra?.attachedLines ?? [],
    ...(extra?.matchText ? { matchText: extra.matchText } : {}),
  };
}

function makeActivityRow(id: string, ts: number, running: boolean): Extract<ChatRow, { kind: "activity_group" }> {
  return {
    kind: "activity_group",
    id,
    ts,
    endTs: ts,
    running,
    steps: [],
    thoughts: ["analyzing"],
    notes: [],
  };
}

function makeAssistantRow(id: string, text: string, ts: number, partial = false): Extract<ChatRow, { kind: "assistant" }> {
  return {
    kind: "assistant",
    id,
    text,
    ts,
    partial,
  };
}

function makeSend(
  id: string,
  text: string,
  ts: number,
  opts?: Partial<OutgoingSendLike>,
): OutgoingSendLike {
  return {
    id,
    text,
    attachedCount: 0,
    ts,
    state: "sent",
    ...opts,
  };
}

function countRenderedUserBubbles(items: ReturnType<typeof interleaveOptimisticSends>): number {
  return items.filter((it) => (it.kind === "row" && it.row.kind === "user") || it.kind === "outgoing").length;
}

test("stripMediaAndFilePaths removes absolute paths, file:// URIs, image tags, and uploadedPaths while preserving caption", () => {
  const uploaded = [
    "/var/tmp/pocket-files/t1/shot-1.png",
    "/var/tmp/pocket-files/t1/shot-2.jpg",
  ];
  const raw =
    "请帮我看下这两张报错截图\n/var/tmp/pocket-files/t1/shot-1.png\nfile:///var/tmp/pocket-files/t1/shot-2.jpg\n[Image #1] ![alt](/tmp/a.webp)";
  assert.equal(stripMediaAndFilePaths(raw, uploaded), "请帮我看下这两张报错截图");

  const imgOnly = "/var/tmp/pocket-files/t1/shot-1.png [Image #1]";
  assert.equal(stripMediaAndFilePaths(imgOnly, uploaded), "");
});

test("Text + 2 attached images & image-only sends reconcile to EXACTLY 1 user bubble across all echo formats", () => {
  const now = 1_750_000_000_000;
  const uploaded = [
    "/var/tmp/hp-upload/img-alpha.png",
    "/var/tmp/hp-upload/img-beta.jpg",
  ];

  // Case 1: Text + 2 attached images where persisted Uniflo row appends paths & [Image] tags.
  const sendWith2Imgs = makeSend("s-2img", "看看这两张图哪里有问题", now, {
    attachedCount: 2,
    uploadedPaths: uploaded,
    baselineRowIds: [],
  });
  const persistedWithPaths = makeUserRow(
    "u-2img",
    `看看这两张图哪里有问题\n${uploaded[0]}\nfile://${uploaded[1]}\n[Image #1] [Image #2]`,
    now - 45_000, // 45s cross-Mac skew!
  );
  const rec1 = reconcileOutgoingSends([sendWith2Imgs], [persistedWithPaths], "working", now + 2_000);
  assert.deepEqual(rec1.matchedIds, ["s-2img"]);
  assert.equal(rec1.unmatched.length, 0);
  const tl1 = interleaveOptimisticSends([persistedWithPaths], rec1.unmatched);
  assert.equal(countRenderedUserBubbles(tl1), 1);

  // Case 2: Image-only send (empty caption, 2 images).
  const sendImgOnly = makeSend("s-imgonly", "", now, {
    attachedCount: 2,
    uploadedPaths: uploaded,
    baselineRowIds: ["u-2img"],
  });
  const persistedImgOnly = makeUserRow(
    "u-imgonly",
    `${uploaded[0]} ${uploaded[1]}`,
    now - 180_000, // -180s skew!
  );
  const rec2 = reconcileOutgoingSends([sendImgOnly], [persistedWithPaths, persistedImgOnly], "working", now + 2_000);
  assert.deepEqual(rec2.matchedIds, ["s-imgonly"]);
  assert.equal(rec2.unmatched.length, 0);
});

test("Cross-Mac clock skew sweep (-1 year, -24h, -600s to +600s, +24h, +1 year): ZERO magic time caps, 0 duplicate bubbles, live steps ALWAYS below user bubble", () => {
  const ONE_HOUR_MS = 60 * 60 * 1_000;
  const ONE_DAY_MS = 24 * ONE_HOUR_MS;
  const ONE_YEAR_MS = 365 * ONE_DAY_MS;
  const skewsMs = [
    -ONE_YEAR_MS,
    -ONE_DAY_MS,
    -600_000,
    -120_000,
    -30_000,
    -15_000,
    0,
    15_000,
    120_000,
    600_000,
    ONE_DAY_MS,
    ONE_YEAR_MS,
  ];
  const localNow = 1_760_000_000_000;

  for (const skew of skewsMs) {
    const prevUser = makeUserRow("u-prev", "上一轮问题", localNow + skew - 60_000);
    const prevReply = makeAssistantRow("a-prev", "上一轮回答", localNow + skew - 55_000);
    const baseline = [prevUser.id, prevReply.id];

    const pending = makeSend("s-cur", "修复交叉机器时差问题", localNow, {
      state: "sent",
      baselineRowIds: baseline,
    });

    // Phase A: Before user echo arrives, live running activity_group (even with ts=0 or -600s skew!)
    // and partial assistant thinking stream in. Pending user bubble MUST render ABOVE live work!
    const liveWorkSkewed = makeActivityRow("act-live", localNow + skew + 500, true);
    const liveWorkZeroTs = makeActivityRow("act-zero", 0, true);
    const rowsBeforeEcho: ChatRow[] = [prevUser, prevReply, liveWorkSkewed, liveWorkZeroTs];
    const recBefore = reconcileOutgoingSends([pending], rowsBeforeEcho, "working", localNow + 1_000);
    assert.equal(recBefore.unmatched.length, 1, `skew=${skew}: pending send must stay visible before echo`);

    const tlBefore = interleaveOptimisticSends(rowsBeforeEcho, recBefore.unmatched);
    const pendingIdx = tlBefore.findIndex((it) => it.kind === "outgoing" && it.send.id === "s-cur");
    const liveSkewIdx = tlBefore.findIndex((it) => it.kind === "row" && it.row.id === "act-live");
    const liveZeroIdx = tlBefore.findIndex((it) => it.kind === "row" && it.row.id === "act-zero");
    const prevReplyIdx = tlBefore.findIndex((it) => it.kind === "row" && it.row.id === "a-prev");

    assert.ok(prevReplyIdx < pendingIdx, `skew=${skew}: pending send must stay below prior turn`);
    assert.ok(pendingIdx < liveSkewIdx, `skew=${skew}: live skewed activity_group must render BELOW user bubble`);
    assert.ok(pendingIdx < liveZeroIdx, `skew=${skew}: live ts=0 activity_group must render BELOW user bubble`);

    // Phase B: Persisted user echo arrives with remote clock timestamp (`localNow + skew`) ->
    // MUST reconcile cleanly with ZERO duplicate bubbles!
    const echoedUser = makeUserRow("u-cur", "修复交叉机器时差问题", localNow + skew + 100);
    const rowsAfterEcho: ChatRow[] = [prevUser, prevReply, echoedUser, liveWorkSkewed];
    const recAfter = reconcileOutgoingSends([pending], rowsAfterEcho, "working", localNow + 2_000);
    assert.deepEqual(recAfter.matchedIds, ["s-cur"], `skew=${skew}: echo must reconcile cleanly`);
    assert.equal(recAfter.unmatched.length, 0, `skew=${skew}: zero leftover pending bubble`);

    // Phase C: Render-layer hard invariant — even if interleaveOptimisticSends is fed stale unmatched directly,
    // it MUST drop the duplicate pending send!
    const guardedTl = interleaveOptimisticSends(rowsAfterEcho, [pending]);
    assert.equal(
      guardedTl.filter((it) => it.kind === "outgoing").length,
      0,
      `skew=${skew}: render-layer hard invariant must prevent duplicate user bubble`,
    );
  }
});

test('Intentional duplicate sends ("继续" x2) preserve EXACTLY 2 bubbles at every stage', () => {
  const t0 = 1_760_000_000_000;
  const s1 = makeSend("s-1", "继续", t0, { baselineRowIds: [] });
  const u1 = makeUserRow("u-1", "继续", t0 - 300_000);
  const a1 = makeAssistantRow("a-1", "已完成第一步", t0 - 295_000);

  // After turn 1 persists, user intentionally sends "继续" a second time.
  const s2 = makeSend("s-2", "继续", t0 + 10_000, { baselineRowIds: ["u-1", "a-1"] });

  // Before u2 arrives: u1 is in s2.baselineRowIds so s2 MUST NOT match u1 -> 2 bubbles total (u1 + s2).
  const recMid = reconcileOutgoingSends([s2], [u1, a1], "working", t0 + 11_000);
  assert.equal(recMid.matchedIds.length, 0);
  assert.equal(recMid.unmatched.length, 1);
  const tlMid = interleaveOptimisticSends([u1, a1], recMid.unmatched);
  assert.equal(countRenderedUserBubbles(tlMid), 2, "must render u1 + pending s2 = 2 bubbles");

  // After u2 arrives: s2 matches u2 -> 2 persisted bubbles, 0 pending.
  const u2 = makeUserRow("u-2", "继续", t0 - 280_000);
  const recDone = reconcileOutgoingSends([s2], [u1, a1, u2], "working", t0 + 12_000);
  assert.deepEqual(recDone.matchedIds, ["s-2"]);
  assert.equal(recDone.unmatched.length, 0);
  const tlDone = interleaveOptimisticSends([u1, a1, u2], recDone.unmatched);
  assert.equal(countRenderedUserBubbles(tlDone), 2, "must render u1 + u2 = 2 bubbles");
});

test("1,000-step randomized adversarial fuzz: ZERO duplicate user bubbles and ZERO live-above-user inversions", () => {
  // Deterministic PRNG (mulberry32) so any regression is 100% reproducible.
  let seed = 0x517cc1b7;
  const rand = () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const randInt = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

  const captions = ["继续", "帮我修一下这个报错", "看下截图", "run tests now", "检查 PR 状态", ""];
  let now = 1_770_000_000_000;
  let rows: ChatRow[] = [];
  let pending: OutgoingSendLike[] = [];
  let pendingEchoQueue: Array<{ send: OutgoingSendLike; echoText: string; skew: number }> = [];
  let idSeq = 0;

  for (let step = 0; step < 1_000; step += 1) {
    now += randInt(200, 3_000);
    const skew = randInt(-600_000, 600_000);
    const action = rand();

    if (action < 0.38 || pending.length === 0) {
      // User sends a new message (possibly with 0..3 attachments or image-only).
      const attachCount = randInt(0, 3);
      let text = captions[randInt(0, captions.length - 1)]!;
      if (!text && attachCount === 0) text = `prompt-${step}`;
      const uploadedPaths = Array.from({ length: attachCount }, (_, idx) => `/tmp/up/step-${step}-img-${idx}.png`);
      const baselineRowIds = rows.map((r) => r.id);
      const seenUserRowIds = rows.filter((r) => r.kind === "user").map((r) => r.id);
      const send = makeSend(`send-${++idSeq}`, text, now, {
        attachedCount: attachCount,
        ...(uploadedPaths.length ? { uploadedPaths } : {}),
        seenUserRowIds,
        baselineRowIds,
        state: "sent",
      });
      pending.push(send);
      const echoParts = [text, ...uploadedPaths.map((p, idx) => (idx % 2 === 0 ? p : `file://${p}`))].filter(Boolean);
      pendingEchoQueue.push({ send, echoText: echoParts.join("\n"), skew });
    } else if (action < 0.68 && pendingEchoQueue.length > 0) {
      // Live running activity_group arrives BEFORE user echo (with arbitrary clock skew or ts=0).
      const actTs = rand() < 0.35 ? 0 : now + skew;
      rows.push(makeActivityRow(`act-${++idSeq}`, actTs, true));
    } else if (pendingEchoQueue.length > 0) {
      // Persisted user echo arrives for the oldest queued send (plus optional reply).
      const next = pendingEchoQueue.shift()!;
      rows.push(makeUserRow(`usr-${++idSeq}`, next.echoText, now + next.skew));
      if (rand() < 0.5) {
        rows.push(makeAssistantRow(`ast-${++idSeq}`, `reply-${step}`, now + next.skew + 100));
      }
    }

    const rec = reconcileOutgoingSends(pending, rows, "working", now);
    const matchedSet = new Set([...rec.matchedIds, ...rec.expiredIds]);
    const expiredSet = new Set(rec.expiredIds);
    if (expiredSet.size > 0) {
      pendingEchoQueue = pendingEchoQueue.filter((q) => !expiredSet.has(q.send.id));
    }
    const claimedIds = rec.claimedRowIds ?? [];
    pending = pending
      .filter((s) => !matchedSet.has(s.id))
      .map((s) =>
        claimedIds.length
          ? { ...s, seenUserRowIds: Array.from(new Set([...(s.seenUserRowIds ?? []), ...claimedIds])) }
          : s,
      );

    const timeline = interleaveOptimisticSends(rows, rec.unmatched, rec.claimedRowIds);

    // Invariant 1: Exact total user bubble count == persisted user rows + still-unpersisted queued echoes.
    // (Proves ZERO duplicate user bubbles AND ZERO swallowed intentional duplicate sends!)
    const persistedUserCount = rows.filter((r) => r.kind === "user").length;
    const expectedBubbles = persistedUserCount + pendingEchoQueue.length;
    assert.equal(
      countRenderedUserBubbles(timeline),
      expectedBubbles,
      `step ${step}: bubble count mismatch (rendered=${countRenderedUserBubbles(timeline)}, expected=${expectedBubbles})`,
    );

    // Invariant 2: Every live activity_group created after a pending send's baseline MUST render BELOW that pending send.
    for (const item of timeline) {
      if (item.kind !== "outgoing") continue;
      const sendIdx = timeline.indexOf(item);
      const baseSet = new Set(item.send.baselineRowIds ?? []);
      for (let i = 0; i < sendIdx; i += 1) {
        const earlier = timeline[i]!;
        if (earlier.kind === "row" && earlier.row.kind === "activity_group" && !baseSet.has(earlier.row.id)) {
          assert.fail(`step ${step}: post-baseline live activity_group ${earlier.row.id} rendered ABOVE pending send ${item.send.id}`);
        }
      }
    }

    // Periodically trim history to keep simulation fast & realistic across 1,000 steps.
    if (rows.length > 40 && pending.length === 0 && pendingEchoQueue.length === 0) {
      rows = rows.slice(-10);
    }
  }
});

test("Rule 6 guardrail: causal baseline dedup & interleaving paths contain ZERO inline magic-number time literals", () => {
  const logicPath = path.resolve(import.meta.dirname, "../src/lib/chatQueueLogic.ts");
  const src = fs.readFileSync(logicPath, "utf8");

  // Extract the positional baseline interleaving block and verify zero numeric time-window comparisons exist inside it.
  const baseStart = src.indexOf("if (allHaveBaselineRows)");
  const baseEnd = src.indexOf("const firstSendTs =", baseStart);
  assert.ok(baseStart > 0 && baseEnd > baseStart, "expected positional baseline interleaving block");
  const baselineInterleaveBlock = src.slice(baseStart, baseEnd);
  assert.equal(
    /\b\d[\d_]*000\b/.test(baselineInterleaveBlock),
    false,
    "positional baseline interleaving must contain zero hardcoded ms/second time literals",
  );

  // Extract the userHit causal match block and verify it never compares timestamps when `hasPositionalBaseline` is true.
  const matchStart = src.indexOf("const userHit = users.find(");
  const matchEnd = src.indexOf("if (userHit)", matchStart);
  assert.ok(matchStart > 0 && matchEnd > matchStart, "expected userHit causal match block");
  const userHitBlock = src.slice(matchStart, matchEnd);
  assert.ok(
    userHitBlock.includes("if (!hasPositionalBaseline)"),
    "timestamp fallback must be strictly gated behind !hasPositionalBaseline",
  );
  assert.equal(
    /\b\d[\d_]*000\b/.test(userHitBlock),
    false,
    "userHit match block must not contain inline magic-number time literals",
  );
});
