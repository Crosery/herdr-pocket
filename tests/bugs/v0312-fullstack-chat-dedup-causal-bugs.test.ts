/**
 * Full-stack end-to-end regression & chaos test suite for causal ChatUI deduplication
 * and ordering across `packages/protocol` + `apps/hostd` + `apps/mobile` + `apps/desktop`.
 *
 * Replays the complete sequence diagram:
 *   Client tap Send -> Hostd `terminal.send` pre-injection watermark (`hostTs`, `baselineEventId`, `baselinePos`, `sessionKey`)
 *   -> Uniflo event append -> App background/disconnect -> Reconnect 46s later
 *   -> Mobile (`foldEvents` + `reconcileMobilePendingSends` + `interleaveMobileRows`)
 *   -> Desktop (`foldEvents` + `reconcileOutgoingSends` + `interleaveOptimisticSends`)
 *
 * Zero magic time caps: sweeps ±25s, ±60s, ±1h, ±24h, and ±1 year clock skews with BOTH
 * normal client baselines AND missing/cold-open baselines (`baselineIds === undefined`).
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Agent, ConvEvent, TerminalSendResult } from "@herdr-pocket/protocol";

const HOOK_KEY = "__hpV0312FullstackCausalDedupHooks";

function ensureResolveHooks(): void {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;
  const protoUrl = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

async function loadModules() {
  ensureResolveHooks();
  const [{ Host }, mobileFold, mobileDedup, desktopFold, desktopLogic] = await Promise.all([
    import("../../apps/hostd/src/host.ts"),
    import("../../apps/mobile/src/lib/chatFold.ts"),
    import("../../apps/mobile/src/lib/mobileChatDedup.ts"),
    import("../../apps/desktop/src/lib/chatFold.ts"),
    import("../../apps/desktop/src/lib/chatQueueLogic.ts"),
  ]);
  return { Host, mobileFold, mobileDedup, desktopFold, desktopLogic };
}

type HostRpcFn = (
  f: { type: "rpc"; id: string; from: string; method: string; params: unknown },
  reply: (frame: Record<string, unknown>) => void,
) => Promise<void>;

let rpcCallSeq = 0;

async function callHostTerminalSend(
  host: InstanceType<Awaited<ReturnType<typeof loadModules>>["Host"]>,
  agentKey: string,
  text: string,
): Promise<TerminalSendResult> {
  let replyFrame: Record<string, unknown> | null = null;
  const handleRpc = (host as unknown as { handleRpc: HostRpcFn }).handleRpc.bind(host);
  await handleRpc(
    {
      type: "rpc",
      id: `rpc-${++rpcCallSeq}`,
      from: "viewer-mobile",
      method: "terminal.send",
      params: { agent: agentKey, text, enter: true },
    },
    (f) => {
      replyFrame = f;
    },
  );
  assert.ok(replyFrame);
  const f = replyFrame as { error?: { code: string; message: string }; result?: TerminalSendResult };
  if (f.error) throw new Error(`${f.error.code}: ${f.error.message}`);
  return f.result!;
}

/** Projects mobile folded `Row[]` into `MobileConvRowLike[]` identically to `chat.tsx` `convForFollow`. */
function projectMobileRowsForFollow(folded: readonly import("../../apps/mobile/src/lib/chatFold.ts").Row[]) {
  return folded.map((r) => ({
    type: r.type,
    id: r.id,
    ts: "ts" in r ? r.ts : undefined,
    pos: "pos" in r ? r.pos : r.type === "tool" ? r.call.pos : undefined,
    endPos: r.type === "tools" ? r.endPos : undefined,
    text: "text" in r ? r.text : undefined,
    summary:
      r.type === "system" || r.type === "compact_notice"
        ? r.summary
        : r.type === "command_result"
          ? r.command
          : undefined,
    label: r.type === "model_switch" ? r.label : undefined,
    notes: r.type === "tools" ? r.notes : undefined,
    memberIds:
      r.type === "tools"
        ? [
            ...r.items.map((t) => t.id),
            ...(r.entries?.map((en) => (en.kind === "tool" ? en.item.id : en.id)) ?? []),
          ]
        : undefined,
  }));
}

function makeAgent(sessionKey: string): Agent {
  return {
    key: "host-1/hc:t1hp",
    deviceId: "host-1",
    source: "hc",
    localId: "t1hp",
    harness: "antigravity",
    title: "Worker Agent",
    status: "working",
    isShell: false,
    sessionKey,
    updatedAt: Date.now(),
  };
}

test("Full-stack sequence replay: cold open (NO client baselineIds) + 25s, 60s, 1h, ±24h, ±1 year skew -> EXACTLY 1 user bubble on Mobile & Desktop", async () => {
  const { Host, mobileFold, mobileDedup, desktopFold, desktopLogic } = await loadModules();
  const ONE_HOUR = 3_600_000;
  const ONE_DAY = 24 * ONE_HOUR;
  const ONE_YEAR = 365 * ONE_DAY;
  const skewsMs = [-ONE_YEAR, -ONE_DAY, -ONE_HOUR, -60_000, -25_000, 0, 25_000, 60_000, ONE_HOUR, ONE_DAY, ONE_YEAR];
  const promptText = "Verify the causal dedup pipeline end-to-end and report test results.";

  for (const skewMs of skewsMs) {
    const sessionKey = `antigravity:sess-cold-${skewMs}`;
    const agent = makeAgent(sessionKey);
    const host = new Host({
      config: { server: "http://127.0.0.1:9", token: "t", deviceId: "host-1", name: "Host" },
      autoStartUniflo: false,
      log: () => {},
    });
    host.agents = [agent];
    host.hc.send = async () => {};

    // Prior turn already recorded on host before client cold-opens.
    const hostBaseTime = Date.now();
    const priorEvents: ConvEvent[] = [
      { id: "s13470", session: sessionKey, kind: "user_message", text: "Earlier prompt", ts: hostBaseTime - 60_000, pos: "28638000" },
      { id: "s13471", session: sessionKey, kind: "assistant_message", text: "Earlier reply", ts: hostBaseTime - 55_000, pos: "28638500" },
      { id: "s13471:te", session: sessionKey, kind: "turn_end", ts: hostBaseTime - 54_000, pos: "28638600" },
    ];
    for (const ev of priorEvents) host.uniflo.recordSessionWatermark(sessionKey, ev);

    // Client sends COLD (baselineIds === undefined, baselineRowIds === undefined) with phone/desktop clock skewed by `skewMs`.
    const clientSendTs = hostBaseTime + skewMs;
    const sendRes = await callHostTerminalSend(host, agent.key, promptText);
    assert.equal(sendRes.baselineEventId, "s13471:te");
    assert.equal(sendRes.baselinePos, 28638600);
    assert.ok(typeof sendRes.hostTs === "number");

    // Host Uniflo writes post-send user echo + thinking + 6 tool steps + assistant reply (while client was backgrounded 46s!).
    const postEvents: ConvEvent[] = [
      { id: "s13472", session: sessionKey, kind: "user_message", text: promptText, ts: sendRes.hostTs! + 800, pos: "28639019" },
      { id: "s13473:r", session: sessionKey, kind: "reasoning", text: "Inspecting causal sequence...", ts: sendRes.hostTs! + 1_200, pos: "28639100" },
      ...Array.from({ length: 6 }, (_, idx): ConvEvent => ({
        id: `s13473:c${idx}`,
        session: sessionKey,
        kind: "tool_call",
        call_id: `call-${idx}`,
        name: "read_file",
        input: { path: `src/file-${idx}.ts` },
        ts: sendRes.hostTs! + 1_500 + idx * 100,
        pos: String(28639200 + idx * 20),
      })),
      ...Array.from({ length: 6 }, (_, idx): ConvEvent => ({
        id: `s13473:tr${idx}`,
        session: sessionKey,
        kind: "tool_result",
        call_id: `call-${idx}`,
        output: "ok",
        is_error: false,
        ts: sendRes.hostTs! + 2_200 + idx * 100,
        pos: String(28639400 + idx * 20),
      })),
      { id: "s13474", session: sessionKey, kind: "assistant_message", text: "All checks passed.", ts: sendRes.hostTs! + 5_000, pos: "28640000" },
      { id: "s13474:te", session: sessionKey, kind: "turn_end", ts: sendRes.hostTs! + 5_100, pos: "28640050" },
    ];

    const allEvents = [...priorEvents, ...postEvents];
    const clientReturnNow = clientSendTs + 46_000;

    // --- Mobile full pipeline ---
    const mobilePending = {
      id: "pending-cold-1",
      text: promptText,
      ts: clientSendTs,
      sentAt: clientSendTs + 50,
      state: "sent" as const,
      // Explicitly NO client baselineIds (cold open!)
      hostTs: sendRes.hostTs,
      baselineEventId: sendRes.baselineEventId,
      baselinePos: sendRes.baselinePos,
      sessionKey: sendRes.sessionKey,
    };
    const mFolded = mobileFold.foldEvents(allEvents, "standard");
    const mFollow = mobileDedup.reconcileMobilePendingSends(
      [mobilePending],
      projectMobileRowsForFollow(mFolded),
      { status: "idle", queued: 0, harness: "antigravity" },
      clientReturnNow,
    );
    assert.equal(mFollow.shown.length, 0, `Mobile cold skew=${skewMs}: shown must be 0 after echo`);
    assert.equal(mFollow.echoes.get("s13472")?.id, "pending-cold-1", `Mobile cold skew=${skewMs}: s13472 must claim pending-cold-1`);

    const mRendered = mobileFold.interleaveMobileRows({
      folded: mFolded,
      sends: mFollow,
      agentKey: agent.key,
    });
    const mUserRows = mRendered.filter((r) => r.type === "user" || r.type === "pending");
    assert.equal(mUserRows.length, 2, `Mobile cold skew=${skewMs}: exactly 2 user bubbles (1 prior + 1 current, 0 dupes)`);
    assert.equal(mRendered.filter((r) => r.type === "pending").length, 0);

    // Also test BEFORE s13472 arrives (only reasoning + tools arrived so far): pending user MUST sit ABOVE reasoning & tools!
    const preEchoEvents = [...priorEvents, ...postEvents.slice(1, 8)];
    const mFoldedPre = mobileFold.foldEvents(preEchoEvents, "standard");
    const mFollowPre = mobileDedup.reconcileMobilePendingSends(
      [mobilePending],
      projectMobileRowsForFollow(mFoldedPre),
      { status: "working", queued: 0, harness: "antigravity" },
      clientSendTs + 2_000,
    );
    const mRenderedPre = mobileFold
      .interleaveMobileRows({ folded: mFoldedPre, sends: mFollowPre, agentKey: agent.key })
      .slice()
      .reverse(); // chronological oldest -> newest
    const mPendingIdx = mRenderedPre.findIndex((r) => r.type === "pending");
    const mThinkIdx = mRenderedPre.findIndex((r) => r.type === "thinking");
    const mToolsIdx = mRenderedPre.findIndex((r) => r.type === "tools");
    assert.ok(mPendingIdx >= 0 && mThinkIdx > mPendingIdx && mToolsIdx > mPendingIdx, `Mobile cold skew=${skewMs}: thinking/tools must stay strictly BELOW user bubble`);

    // --- Desktop full pipeline ---
    const desktopOutgoing: import("../../apps/desktop/src/lib/chatQueueLogic.ts").OutgoingSendLike = {
      id: "out-cold-1",
      text: promptText,
      attachedCount: 0,
      ts: clientSendTs,
      state: "sent",
      // Explicitly NO client baselineRowIds / seenUserRowIds (cold open / auto-drain!)
      hostTs: sendRes.hostTs,
      baselineEventId: sendRes.baselineEventId,
      baselinePos: sendRes.baselinePos,
      sessionKey: sendRes.sessionKey,
    };
    const dFolded = desktopFold.foldConvEvents(allEvents, "standard");
    const dRec = desktopLogic.reconcileOutgoingSends([desktopOutgoing], dFolded, "idle", clientReturnNow);
    assert.deepEqual(dRec.matchedIds, ["out-cold-1"], `Desktop cold skew=${skewMs}: must match s13472`);
    assert.equal(dRec.unmatched.length, 0, `Desktop cold skew=${skewMs}: 0 unmatched pending bubbles`);
    const dTimeline = desktopLogic.interleaveOptimisticSends(dFolded, dRec.unmatched, dRec.claimedRowIds);
    assert.equal(
      dTimeline.filter((it) => it.kind === "outgoing" || (it.kind === "row" && it.row.kind === "user")).length,
      2,
      `Desktop cold skew=${skewMs}: exactly 2 user bubbles (1 prior + 1 current, 0 dupes)`,
    );

    // Desktop pre-echo ordering: pending user MUST sit ABOVE reasoning & activity_group!
    const dFoldedPre = desktopFold.foldConvEvents(preEchoEvents, "standard");
    const dRecPre = desktopLogic.reconcileOutgoingSends([desktopOutgoing], dFoldedPre, "working", clientSendTs + 2_000);
    const dTimelinePre = desktopLogic.interleaveOptimisticSends(dFoldedPre, dRecPre.unmatched, dRecPre.claimedRowIds);
    const dPendingIdx = dTimelinePre.findIndex((it) => it.kind === "outgoing" && it.send.id === "out-cold-1");
    const dThinkIdx = dTimelinePre.findIndex((it) => it.kind === "row" && it.row.kind === "thinking");
    const dActIdx = dTimelinePre.findIndex((it) => it.kind === "row" && it.row.kind === "activity_group");
    assert.ok(dPendingIdx >= 0 && dThinkIdx > dPendingIdx && dActIdx > dPendingIdx, `Desktop cold skew=${skewMs}: thinking/activity_group must stay strictly BELOW user bubble`);
  }
});

test("Exact interrupt + 340ms send + 46s background reconnect sequence (including legacy old hostd without watermark) -> 0 duplicates", async () => {
  const { mobileFold, mobileDedup, desktopFold, desktopLogic } = await loadModules();
  const hostT0 = 1_796_565_201_000; // 13:53:21 stream open
  const interruptT = hostT0 + 8_000; // 13:53:29 terminal.interrupt
  const sendHostT = interruptT + 340; // 340ms later: terminal.send
  const promptText = "Interrupt current task and run the verification checklist.";
  const sessionKey = "antigravity:sess-interrupt-seq";

  const streamEvents: ConvEvent[] = [
    { id: "s13470", session: sessionKey, kind: "user_message", text: "Previous task", ts: hostT0 - 20_000, pos: "28637000" },
    { id: "s13471:r", session: sessionKey, kind: "reasoning", text: "Working on previous task...", ts: hostT0 - 10_000, pos: "28638000" },
    // Interrupted, then 13:53:30 Uniflo writes s13472 + s13473:r + s13473:c0..c5
    { id: "s13472", session: sessionKey, kind: "user_message", text: promptText, ts: sendHostT + 660, pos: "28639019" },
    { id: "s13473:r", session: sessionKey, kind: "reasoning", text: "Switching to verification checklist...", ts: sendHostT + 1_100, pos: "28639120" },
    ...Array.from({ length: 6 }, (_, i): ConvEvent => ({
      id: `s13473:c${i}`,
      session: sessionKey,
      kind: "tool_call",
      call_id: `ic-${i}`,
      name: "run_command",
      input: { cmd: `step-${i}` },
      ts: sendHostT + 1_300 + i * 50,
      pos: String(28639200 + i * 10),
    })),
  ];

  // Test BOTH legacy old hostd (NO hostTs/baselinePos/baselineEventId AND NO baselineIds) at 25s & 60s skew,
  // AND legacy hostd with stream-estimated `hostClockOffsetMs` after 46s background reconnect!
  for (const skewMs of [25_000, 60_000]) {
    const clientSendTs = sendHostT + skewMs;
    const clientReturnNow = clientSendTs + 46_000;

    // 1. Legacy hostd + NO baselineIds + NO hostClockOffsetMs while turn is still active (`s13473:r` + `s13473:c0..c5`, status lagged to "idle"):
    const mFolded = mobileFold.foldEvents(streamEvents, "standard");
    const legacySend = {
      id: "p-legacy",
      text: promptText,
      ts: clientSendTs,
      sentAt: clientSendTs + 100,
      state: "sent" as const,
    };
    const mFollow = mobileDedup.reconcileMobilePendingSends(
      [legacySend],
      projectMobileRowsForFollow(mFolded),
      { status: "idle", queued: 0, harness: "antigravity" },
      clientReturnNow,
    );
    assert.equal(mFollow.shown.length, 0, `Legacy Mobile skew=${skewMs}: active turn with tools must reconcile to 0 pending`);
    assert.equal(mFollow.echoes.get("s13472")?.id, "p-legacy");

    const dFolded = desktopFold.foldConvEvents(streamEvents, "standard");
    const dRec = desktopLogic.reconcileOutgoingSends(
      [{ id: "d-legacy", text: promptText, attachedCount: 0, ts: clientSendTs, state: "sent" }],
      dFolded,
      "idle",
      clientReturnNow,
    );
    assert.deepEqual(dRec.matchedIds, ["d-legacy"], `Legacy Desktop skew=${skewMs}: active turn with activity_group must match`);
    assert.equal(dRec.unmatched.length, 0);

    // 2. Legacy hostd + 46s background return AFTER assistant completed + `hostClockOffsetMs` from stream `at`:
    const completedEvents: ConvEvent[] = [
      ...streamEvents,
      { id: "s13474", session: sessionKey, kind: "assistant_message", text: "Verification done.", ts: sendHostT + 15_000, pos: "28640000" },
      { id: "s13474:te", session: sessionKey, kind: "turn_end", ts: sendHostT + 15_100, pos: "28640050" },
    ];
    const mFoldedDone = mobileFold.foldEvents(completedEvents, "standard");
    const mFollowDone = mobileDedup.reconcileMobilePendingSends(
      [legacySend],
      projectMobileRowsForFollow(mFoldedDone),
      { status: "done", queued: 0, harness: "antigravity", hostClockOffsetMs: skewMs },
      clientReturnNow,
    );
    assert.equal(mFollowDone.shown.length, 0, `Legacy Mobile + hostClockOffsetMs skew=${skewMs}: completed turn after 46s must reconcile`);

    const dFoldedDone = desktopFold.foldConvEvents(completedEvents, "standard");
    const dRecDone = desktopLogic.reconcileOutgoingSends(
      [{ id: "d-legacy", text: promptText, attachedCount: 0, ts: clientSendTs, state: "sent" }],
      dFoldedDone,
      "done",
      clientReturnNow,
      false,
      skewMs,
    );
    assert.deepEqual(dRecDone.matchedIds, ["d-legacy"], `Legacy Desktop + hostClockOffsetMs skew=${skewMs}: completed turn after 46s must match`);
  }
});

test("Attached images, image-only sends, and intentional repeated identical prompts ('继续' x2) preserve exact bubble count", async () => {
  const { mobileFold, mobileDedup, desktopFold, desktopLogic } = await loadModules();
  const hostNow = 1_796_600_000_000;
  const skewMs = 86_400_000; // +24h client clock skew!
  const sessionKey = "claude:sess-img-repeat";

  // 1. Intentional repeated identical prompt ("继续" x2) with cold-open server baselinePos watermark.
  const turn1Events: ConvEvent[] = [
    { id: "u-1", session: sessionKey, kind: "user_message", text: "继续", ts: hostNow - 30_000, pos: "1000" },
    { id: "a-1", session: sessionKey, kind: "assistant_message", text: "Step 1 done.", ts: hostNow - 25_000, pos: "1200" },
    { id: "te-1", session: sessionKey, kind: "turn_end", ts: hostNow - 24_000, pos: "1250" },
  ];

  // User sends second "继续"; hostd stamps baselinePos = 1250, baselineEventId = "te-1", hostTs = hostNow.
  // Before u-2 arrives: MUST NOT match u-1 (pos 1000 <= 1250) -> EXACTLY 2 bubbles (u-1 + pending)!
  const mPending2 = {
    id: "p-cont-2",
    text: "继续",
    ts: hostNow + skewMs,
    sentAt: hostNow + skewMs + 20,
    state: "sent" as const,
    hostTs: hostNow,
    baselineEventId: "te-1",
    baselinePos: 1250,
    sessionKey,
  };
  const mFolded1 = mobileFold.foldEvents(turn1Events, "standard");
  const mMid = mobileDedup.reconcileMobilePendingSends(
    [mPending2],
    projectMobileRowsForFollow(mFolded1),
    { status: "working", queued: 0, harness: "claude-code" },
    hostNow + skewMs + 1_000,
  );
  assert.equal(mMid.shown.length, 1, "Mobile: second '继续' must NOT false-match historical '继续' with pos <= baselinePos");
  const mMidRendered = mobileFold.interleaveMobileRows({ folded: mFolded1, sends: mMid, agentKey: "h/hc:t1" });
  assert.equal(mMidRendered.filter((r) => r.type === "user" || r.type === "pending").length, 2);

  const dOutgoing2 = {
    id: "d-cont-2",
    text: "继续",
    attachedCount: 0,
    ts: hostNow + skewMs,
    state: "sent" as const,
    hostTs: hostNow,
    baselineEventId: "te-1",
    baselinePos: 1250,
    sessionKey,
  };
  const dFolded1 = desktopFold.foldConvEvents(turn1Events, "standard");
  const dMid = desktopLogic.reconcileOutgoingSends([dOutgoing2], dFolded1, "working", hostNow + skewMs + 1_000);
  assert.equal(dMid.matchedIds.length, 0, "Desktop: second '继续' must NOT false-match historical '继续' with pos <= baselinePos");
  const dMidTl = desktopLogic.interleaveOptimisticSends(dFolded1, dMid.unmatched, dMid.claimedRowIds);
  assert.equal(dMidTl.filter((it) => it.kind === "outgoing" || (it.kind === "row" && it.row.kind === "user")).length, 2);

  // Now u-2 arrives with pos 1400 (> 1250) -> reconciles to EXACTLY 2 persisted bubbles, 0 pending!
  const turn2Events: ConvEvent[] = [
    ...turn1Events,
    { id: "u-2", session: sessionKey, kind: "user_message", text: "继续", ts: hostNow + 500, pos: "1400" },
  ];
  const mFolded2 = mobileFold.foldEvents(turn2Events, "standard");
  const mDone = mobileDedup.reconcileMobilePendingSends(
    [mPending2],
    projectMobileRowsForFollow(mFolded2),
    { status: "working", queued: 0, harness: "claude-code" },
    hostNow + skewMs + 2_000,
  );
  assert.equal(mDone.shown.length, 0);
  assert.equal(mDone.echoes.get("u-2")?.id, "p-cont-2");
  const mDoneRendered = mobileFold.interleaveMobileRows({ folded: mFolded2, sends: mDone, agentKey: "h/hc:t1" });
  assert.equal(mDoneRendered.filter((r) => r.type === "user" || r.type === "pending").length, 2);

  const dFolded2 = desktopFold.foldConvEvents(turn2Events, "standard");
  const dDone = desktopLogic.reconcileOutgoingSends([dOutgoing2], dFolded2, "working", hostNow + skewMs + 2_000);
  assert.deepEqual(dDone.matchedIds, ["d-cont-2"]);
  const dDoneTl = desktopLogic.interleaveOptimisticSends(dFolded2, dDone.unmatched, dDone.claimedRowIds);
  assert.equal(dDoneTl.filter((it) => it.kind === "outgoing" || (it.kind === "row" && it.row.kind === "user")).length, 2);

  // 2. Image-only send & text + attached image with cold-open server watermark under +24h skew.
  const uploaded = ["/tmp/demo-uploads/t1/pic-01.png"];
  const imgOnlyEvents: ConvEvent[] = [
    ...turn2Events,
    { id: "u-img", session: sessionKey, kind: "user_message", text: `${uploaded[0]}\n[Image #1]`, ts: hostNow + 4_000, pos: "1600" },
  ];
  const mImgSend = {
    id: "p-img-1",
    text: "",
    pictures: ["data:image/png;base64,AAAA"],
    uploadedPaths: uploaded,
    ts: hostNow + skewMs + 4_000,
    state: "sent" as const,
    hostTs: hostNow + 3_500,
    baselinePos: 1400,
    baselineEventId: "u-2",
    sessionKey,
  };
  const mImgFolded = mobileFold.foldEvents(imgOnlyEvents, "standard");
  const mImgRes = mobileDedup.reconcileMobilePendingSends(
    [mImgSend],
    projectMobileRowsForFollow(mImgFolded),
    { status: "working", queued: 0, harness: "claude-code" },
    hostNow + skewMs + 5_000,
  );
  assert.equal(mImgRes.shown.length, 0);
  assert.equal(mImgRes.echoes.get("u-img")?.id, "p-img-1");

  const dImgSend = {
    id: "d-img-1",
    text: "",
    attachedCount: 1,
    uploadedPaths: uploaded,
    ts: hostNow + skewMs + 4_000,
    state: "sent" as const,
    hostTs: hostNow + 3_500,
    baselinePos: 1400,
    baselineEventId: "u-2",
    sessionKey,
  };
  const dImgFolded = desktopFold.foldConvEvents(imgOnlyEvents, "standard");
  const dImgRes = desktopLogic.reconcileOutgoingSends([dImgSend], dImgFolded, "working", hostNow + skewMs + 5_000);
  assert.deepEqual(dImgRes.matchedIds, ["d-img-1"]);
  assert.equal(dImgRes.unmatched.length, 0);
});

test("1,100-step randomized full-stack chaos fuzzer (Mobile + Desktop): 0 duplicates, 0 inversions across ±1 year skew & cold opens", async () => {
  const { mobileFold, mobileDedup, desktopFold, desktopLogic } = await loadModules();

  // Deterministic PRNG (mulberry32).
  let seed = 0x20261206;
  const rand = () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const randInt = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

  const ONE_YEAR = 365 * 24 * 3_600_000;
  const skewChoices = [-ONE_YEAR, -86_400_000, -3_600_000, -60_000, -25_000, 0, 25_000, 60_000, 3_600_000, 86_400_000, ONE_YEAR];
  const prompts = ["继续", "Check build errors", "Inspect timeline ordering", "Summarize diff", "Run all checks", ""];

  let totalSteps = 0;

  for (let epoch = 0; epoch < skewChoices.length; epoch += 1) {
    const skewMs = skewChoices[epoch]!;
    const sessionKey = `antigravity:sess-chaos-${epoch}`;
    let hostTime = 1_796_700_000_000 + epoch * 10_000_000;
    let posCounter = 10_000;
    let evSeq = 0;
    let sendSeq = 0;
    let expectedTotalUserTurns = 0;

    let events: ConvEvent[] = [];
    let mobileSends: Array<import("../../apps/mobile/src/lib/store.ts").PendingSend> = [];
    let desktopSends: Array<import("../../apps/desktop/src/lib/chatQueueLogic.ts").OutgoingSendLike> = [];

    interface InFlightEcho {
      text: string;
      echoText: string;
      mobileId: string;
      desktopId: string;
      deliverAtStep: number;
      emitPreEchoActivity: boolean;
      emittedPreActivity: boolean;
      preActivityId?: string;
    }
    const inFlight: InFlightEcho[] = [];

    for (let step = 0; step < 100; step += 1) {
      totalSteps += 1;
      hostTime += randInt(250, 4_000);
      const clientNow = hostTime + skewMs;

      // 1. Occasionally send a new prompt (with 50% cold-open missing client baselineIds!).
      if (inFlight.length < 2 && (rand() < 0.38 || (events.length === 0 && inFlight.length === 0))) {
        const hasImage = rand() < 0.25;
        let text = prompts[randInt(0, prompts.length - 1)]!;
        if (!text && !hasImage) text = `task-${epoch}-${step}`;
        // Avoid accidental double-tap identical text within 3s while an identical send is still un-echoed,
        // and avoid consecutive identical user_message without an intervening reply within 15s (dual-ID coalescing).
        const prevEvent = events[events.length - 1];
        const collidesInFlight = inFlight.some((f) => f.text === text);
        const collidesConsecutiveUser =
          prevEvent?.kind === "user_message" && prevEvent.text === text && hostTime - prevEvent.ts <= 16_000;
        if (collidesInFlight || collidesConsecutiveUser) {
          text = `task-${epoch}-${step}`;
        }
        const uploadedPaths = hasImage ? [`/tmp/chaos-up/e-${epoch}-s-${step}.png`] : undefined;
        const echoText = uploadedPaths
          ? text
            ? `${text}\n${uploadedPaths[0]}\n[Image #1]`
            : `${uploadedPaths[0]}\n[Image #1]`
          : text;

        // Capture host-authoritative watermark right before PTY injection.
        const tailEv = events[events.length - 1];
        const baselinePos = posCounter;
        const baselineEventId = tailEv?.id;
        const coldOpen = rand() < 0.5;
        const mBaselineIds = coldOpen ? undefined : events.slice(-64).map((e) => e.id);
        const dFoldedSnap = desktopFold.foldConvEvents(events, "standard");
        const dBaselineRowIds = coldOpen ? undefined : dFoldedSnap.map((r) => r.id);
        const dSeenUsers = coldOpen ? undefined : dFoldedSnap.filter((r) => r.kind === "user").map((r) => r.id);

        const sid = ++sendSeq;
        const mobileId = `mp-${epoch}-${sid}`;
        const desktopId = `dp-${epoch}-${sid}`;

        mobileSends.push({
          id: mobileId,
          text,
          ts: clientNow,
          sentAt: clientNow + 20,
          state: "sent",
          ...(hasImage ? { pictures: ["data:image/png;base64,AAAA"], uploadedPaths } : {}),
          ...(mBaselineIds !== undefined ? { baselineIds: mBaselineIds } : {}),
          hostTs: hostTime,
          baselinePos,
          ...(baselineEventId ? { baselineEventId } : {}),
          sessionKey,
        });

        desktopSends.push({
          id: desktopId,
          text,
          attachedCount: hasImage ? 1 : 0,
          ...(uploadedPaths ? { uploadedPaths } : {}),
          ts: clientNow,
          state: "sent",
          ...(dBaselineRowIds !== undefined ? { baselineRowIds: dBaselineRowIds } : {}),
          ...(dSeenUsers !== undefined ? { seenUserRowIds: dSeenUsers } : {}),
          hostTs: hostTime,
          baselinePos,
          ...(baselineEventId ? { baselineEventId } : {}),
          sessionKey,
        });

        expectedTotalUserTurns += 1;
        inFlight.push({
          text,
          echoText,
          mobileId,
          desktopId,
          deliverAtStep: step + randInt(1, 3),
          emitPreEchoActivity: inFlight.length === 0 && rand() < 0.4,
          emittedPreActivity: false,
        });
      }

      // 2. Emit pre-echo live thinking activity or flush due echoes in FIFO order.
      if (inFlight.length > 0) {
        const head = inFlight[0]!;
        if (head.deliverAtStep <= step) {
          inFlight.shift();
          posCounter += randInt(20, 200);
          events.push({
            id: `ev-${epoch}-${++evSeq}`,
            session: sessionKey,
            kind: "user_message",
            text: head.echoText,
            ts: hostTime + 100,
            pos: String(posCounter),
          });
          // Occasionally also emit a reply + turn_end right away (simulating 46s background reconnect!).
          if (rand() < 0.65) {
            posCounter += randInt(20, 120);
            events.push({
              id: `ev-${epoch}-${++evSeq}`,
              session: sessionKey,
              kind: "reasoning",
              text: `Reasoning for turn ${evSeq}`,
              ts: hostTime + 300,
              pos: String(posCounter),
            });
            posCounter += randInt(20, 120);
            events.push({
              id: `ev-${epoch}-${++evSeq}`,
              session: sessionKey,
              kind: "assistant_message",
              text: `Completed turn ${evSeq}`,
              ts: hostTime + 600,
              pos: String(posCounter),
            });
            posCounter += randInt(10, 40);
            events.push({
              id: `ev-${epoch}-${++evSeq}`,
              session: sessionKey,
              kind: "turn_end",
              ts: hostTime + 700,
              pos: String(posCounter),
            });
          }
        } else if (head.emitPreEchoActivity && !head.emittedPreActivity) {
          head.emittedPreActivity = true;
          posCounter += randInt(20, 100);
          const preId = `ev-${epoch}-${++evSeq}`;
          head.preActivityId = preId;
          events.push({
            id: preId,
            session: sessionKey,
            kind: "reasoning",
            text: `Pre-echo reasoning ${evSeq}`,
            ts: rand() < 0.3 ? 0 : hostTime + 100,
            pos: String(posCounter),
          });
        }
      }

      // Keep sliding window reasonable while preserving all un-echoed turns.
      if (events.length > 120 && inFlight.length === 0) {
        const droppedUsers = events.slice(0, 60).filter((e) => e.kind === "user_message").length;
        expectedTotalUserTurns -= droppedUsers;
        events = events.slice(60);
      }

      // 3. Reconcile & interleave on Mobile and assert exact bubble count + zero inversions.
      const mFolded = mobileFold.foldEvents(events, "standard");
      const mFollow = mobileDedup.reconcileMobilePendingSends(
        mobileSends,
        projectMobileRowsForFollow(mFolded),
        { status: inFlight.length ? "working" : "idle", queued: 0, harness: "antigravity" },
        clientNow,
      );
      const mPatchMap = new Map(mFollow.patches.map((p) => [p.id, p.patch]));
      const mDropSet = new Set(mFollow.drop);
      mobileSends = mobileSends
        .filter((s) => !mDropSet.has(s.id))
        .map((s) => (mPatchMap.has(s.id) ? { ...s, ...mPatchMap.get(s.id) } : s));

      const mChrono = mobileFold
        .interleaveMobileRows({ folded: mFolded, sends: mFollow, agentKey: "host-1/hc:t1hp" })
        .slice()
        .reverse();
      const mBubbles = mChrono.filter((r) => r.type === "user" || r.type === "pending").length;
      assert.equal(
        mBubbles,
        expectedTotalUserTurns,
        `epoch=${epoch} step=${step} skew=${skewMs}: Mobile user bubble count mismatch (got ${mBubbles}, expected ${expectedTotalUserTurns})`,
      );
      if (inFlight[0]?.preActivityId) {
        const pIdx = mChrono.findIndex((r) => r.id === inFlight[0]!.mobileId);
        const aIdx = mChrono.findIndex((r) => r.id === inFlight[0]!.preActivityId);
        assert.ok(
          pIdx >= 0 && aIdx > pIdx,
          `epoch=${epoch} step=${step} skew=${skewMs}: Mobile pre-echo reasoning rendered ABOVE user bubble`,
        );
      }

      // 4. Reconcile & interleave on Desktop and assert exact bubble count + zero inversions.
      const dFolded = desktopFold.foldConvEvents(events, "standard");
      const dRec = desktopLogic.reconcileOutgoingSends(
        desktopSends,
        dFolded,
        inFlight.length ? "working" : "idle",
        clientNow,
      );
      const dPrune = new Set([...dRec.matchedIds, ...dRec.expiredIds]);
      desktopSends = desktopSends.filter((s) => !dPrune.has(s.id));

      const dTl = desktopLogic.interleaveOptimisticSends(dFolded, dRec.unmatched, dRec.claimedRowIds);
      const dBubbles = dTl.filter((it) => it.kind === "outgoing" || (it.kind === "row" && it.row.kind === "user")).length;
      assert.equal(
        dBubbles,
        expectedTotalUserTurns,
        `epoch=${epoch} step=${step} skew=${skewMs}: Desktop user bubble count mismatch (got ${dBubbles}, expected ${expectedTotalUserTurns})`,
      );
      if (inFlight[0]?.preActivityId) {
        const pIdx = dTl.findIndex((it) => it.kind === "outgoing" && it.send.id === inFlight[0]!.desktopId);
        const aIdx = dTl.findIndex((it) => it.kind === "row" && it.row.id === inFlight[0]!.preActivityId);
        assert.ok(
          pIdx >= 0 && aIdx > pIdx,
          `epoch=${epoch} step=${step} skew=${skewMs}: Desktop pre-echo reasoning rendered ABOVE user bubble`,
        );
      }
    }
  }

  assert.equal(totalSteps, 1_100);
});
