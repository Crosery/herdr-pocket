/**
 * Permanent zero-recurrence regression & adversarial chaos suite for v0.3.10:
 *   1. Mobile ChatUI duplicate user bubbles (3-bubble clock-skew scenario, dupClaimed, merged turns, superseded sent cleanup)
 *   2. Mobile ChatUI live-steps-above-user inversion (baseline-fence interleaving, groupTools thinking ts, queued retention)
 *   3. 300-step randomized multi-message rapid-send + out-of-order SSE + clock skew + busy-queue + reconnect chaos fuzz
 *   4. Exhaustive iOS (SE / 15 Pro / 16 Pro / 16 Pro Max) & Android (14 adjustResize + 15/16 edge-to-edge, 3-button & gesture) IME geometry proofs
 *   5. iOS interactive drag-cancel `hiding` recovery + Android `showSeq` anti-lockout state machine
 *   6. Classic & V3 Mobile ChatUI source wiring audit
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/v0310-mobile-chat-dedup-and-ime-occlusion-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ConvEvent } from "@herdr-pocket/protocol";

const REPO_ROOT = new URL("../../", import.meta.url);
const PROTOCOL_ENTRY = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTOCOL_ENTRY, context);
    }
    if (specifier === "react-native" || specifier === "zustand" || specifier === "zustand/middleware") {
      return { shortCircuit: true, url: `virtual:stub:${specifier}` };
    }
    if (specifier === "./attach" || specifier === "./relay" || specifier === "./store" || specifier === "./sessionReset") {
      if (context.parentURL?.includes("/apps/mobile/src/lib/outbox.ts")) {
        return { shortCircuit: true, url: `virtual:stub:outbox:${specifier}` };
      }
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL &&
      !context.parentURL.startsWith("virtual:")
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const candidate = new URL(base.href + suffix);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual:stub:react-native") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export const Platform = { OS: 'ios', constants: {} }; export const AppState = { currentState: 'active', addEventListener: () => ({ remove() {} }) };",
      };
    }
    if (url === "virtual:stub:zustand") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function create(fn) {
            let state = {};
            const set = (p) => { state = { ...state, ...(typeof p === 'function' ? p(state) : p) }; };
            const get = () => state;
            state = fn(set, get);
            const hook = (sel) => (sel ? sel(state) : state);
            hook.getState = get;
            hook.setState = set;
            return hook;
          }
        `,
      };
    }
    if (url === "virtual:stub:zustand/middleware") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export const persist = (fn) => fn; export const createJSONStorage = () => undefined;",
      };
    }
    if (url === "virtual:stub:outbox:./attach") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import { sameMessage, textWithFiles } from "@herdr-pocket/protocol";
          export { sameMessage };
          export class SendCancelledError extends Error {}
          export async function sendWithPictures(_agent, text, _pictures = []) {
            return { accepted: { ok: true, queueId: "q-1" }, sent: textWithFiles(text, []), paths: [] };
          }
        `,
      };
    }
    if (url === "virtual:stub:outbox:./relay") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export class RelayError extends Error { constructor(code, msg, uncertain = false) { super(msg); this.code = code; this.uncertain = uncertain; } }",
      };
    }
    if (url === "virtual:stub:outbox:./sessionReset") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export function getMobileSessionEvents() { return []; } export function registerMobileSessionResetCleanup() {} export function triggerMobileSessionReset() {}",
      };
    }
    if (url === "virtual:stub:outbox:./store") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          let seq = 0;
          const pending = {
            byAgent: {},
            add(agentKey, text, pictures, baselineIds) {
              const id = "m-" + (++seq);
              const item = { id, text, ts: Date.now(), pictures, state: "sending", ...(baselineIds !== undefined ? { baselineIds } : {}) };
              pending.byAgent[agentKey] = [...(pending.byAgent[agentKey] || []), item];
              return id;
            },
            update(agentKey, id, patch) {
              const list = pending.byAgent[agentKey] || [];
              pending.byAgent[agentKey] = list.map((x) => (x.id === id ? { ...x, ...patch } : x));
            },
            drop(agentKey, ids) {
              const set = new Set(ids);
              pending.byAgent[agentKey] = (pending.byAgent[agentKey] || []).filter((x) => !set.has(x.id));
            },
            clearAgent(agentKey) { delete pending.byAgent[agentKey]; },
          };
          export const usePending = { getState: () => pending };
          export function findAgent(key) { return { key, deviceId: "dev-1", harness: "antigravity", status: "idle" }; }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const mobileChatFold = (await import(
  new URL("../../apps/mobile/src/lib/chatFold.ts", import.meta.url).href
)) as Record<string, any>;
const mobileOutbox = (await import(
  new URL("../../apps/mobile/src/lib/outbox.ts", import.meta.url).href
)) as Record<string, any>;
const mobileChatDedup = (await import(
  new URL("../../apps/mobile/src/lib/mobileChatDedup.ts", import.meta.url).href
)) as Record<string, any>;
const keyboardMetrics = (await import(
  new URL("../../apps/mobile/src/lib/keyboardMetrics.ts", import.meta.url).href
)) as Record<string, any>;
const mobileKeyboardLayout = (await import(
  new URL("../../apps/mobile/src/lib/mobileKeyboardLayout.ts", import.meta.url).href
)) as Record<string, any>;

function readRepo(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, REPO_ROOT)), "utf8");
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function toConvForFollow(folded: any[]): any[] {
  return folded.map((r) => ({
    type: r.type,
    id: r.id,
    ts: "ts" in r ? r.ts : undefined,
    text: "text" in r ? r.text : undefined,
    summary: r.type === "system" || r.type === "compact_notice" ? r.summary : r.type === "command_result" ? r.command : undefined,
    label: r.type === "model_switch" ? r.label : undefined,
    notes: r.type === "tools" ? r.notes : undefined,
    memberIds:
      r.type === "tools"
        ? [
            ...r.items.map((t: any) => t.id),
            ...(r.entries?.map((en: any) => (en.kind === "tool" ? en.item.id : en.id)) ?? []),
          ]
        : undefined,
  }));
}

// ---------------------------------------------------------------------------
// 1. 3-bubble duplicate burst scenario + clock skew & merged/superseded
// ---------------------------------------------------------------------------

describe("V0310-MOB-DEDUP-01: Eliminate all Mobile ChatUI duplicate user bubbles (3-bubble burst & clock-skew scenarios)", () => {
  test("3-bubble burst scenario (real persisted user_message + earlier sent + duplicate sent under 45s host clock skew) produces ZERO duplicates", () => {
    const phoneT = 1_796_552_460_000; // 18:21:00 phone clock
    const hostSkewMs = 45_000; // Host clock is 45s behind phone clock!

    const msgA = "请直接继续自动执行验证步骤，把所有回归用例跑通后整理结果，确认本次改动不会影响其他模块吧？";
    const msgB = "请把这条自动回归检查流程补充到项目文档里面，确保每次提交前都会运行，避免后续同类问题再次出现";

    const events: ConvEvent[] = [
      { id: "u-0", kind: "user_message", text: "开始检查", ts: phoneT - 120_000 - hostSkewMs, pos: "10" },
      { id: "a-0", kind: "assistant_message", text: "好的，开始检查。", ts: phoneT - 115_000 - hostSkewMs, pos: "11", partial: false },
      { id: "u-A", kind: "user_message", text: msgA, ts: phoneT + 5_000 - hostSkewMs, pos: "12" },
      { id: "c-1", kind: "tool_call", call_id: "call-1", name: "run_tests", input: { suite: "unit" }, ts: phoneT + 7_000 - hostSkewMs, pos: "13" },
      { id: "r-1", kind: "tool_result", call_id: "call-1", name: "run_tests", output: "ok", is_error: false, ts: phoneT + 8_000 - hostSkewMs, pos: "14" },
      { id: "c-2", kind: "tool_call", call_id: "call-2", name: "check_status", input: { mode: "summary" }, ts: phoneT + 9_000 - hostSkewMs, pos: "15" },
      { id: "r-2", kind: "tool_result", call_id: "call-2", name: "check_status", output: "ok", is_error: false, ts: phoneT + 10_000 - hostSkewMs, pos: "16" },
      { id: "th-1", kind: "reasoning", text: "Checking test outputs and module wiring...", ts: phoneT + 11_000 - hostSkewMs, pos: "17" },
      { id: "u-B", kind: "user_message", text: msgB, ts: phoneT + 20_000 - hostSkewMs, pos: "18" },
    ];

    const folded = mobileChatFold.foldEvents(events, "standard");
    const conv = toConvForFollow(folded);

    // Case 1: With baselineIds recorded before each send (real production path)
    const sendsWithBaseline = [
      { id: "p-A", text: msgA, ts: phoneT + 5_000, sentAt: phoneT + 5_100, state: "sent", baselineIds: ["u-0", "a-0"] },
      {
        id: "p-B-1",
        text: msgB,
        ts: phoneT + 20_000,
        sentAt: phoneT + 20_100,
        state: "sent",
        baselineIds: ["u-0", "a-0", "u-A", "c-1", "c-2", "th-1"],
      },
      // Duplicate optimistic copy in "sending" / "uncertain" state!
      {
        id: "p-B-2",
        text: msgB,
        ts: phoneT + 21_500,
        state: "sending",
        baselineIds: ["u-0", "a-0", "u-A", "c-1", "c-2", "th-1"],
      },
    ];

    const followed = mobileOutbox.followSends(
      sendsWithBaseline,
      conv,
      { status: "working", queued: 0, harness: "antigravity" },
      phoneT + 30_000,
    );
    assert.equal(followed.shown.length, 0, `Expected 0 stranded pending bubbles, got: ${JSON.stringify(followed.shown)}`);
    assert.equal(followed.echoes.get("u-A")?.id, "p-A");
    assert.equal(followed.echoes.get("u-B")?.id, "p-B-1");

    const inverted = mobileChatFold.interleaveMobileRows({
      folded,
      sends: followed,
      agentKey: "dev-host/hc:a1",
    });
    const chrono = [...inverted].reverse();
    const msgABubbles = chrono.filter((r: any) => (r.type === "user" || r.type === "pending") && r.text === msgA);
    const msgBBubbles = chrono.filter((r: any) => (r.type === "user" || r.type === "pending") && r.text === msgB);
    assert.equal(msgABubbles.length, 1, "msgA must appear EXACTLY ONCE");
    assert.equal(msgBBubbles.length, 1, "msgB must appear EXACTLY ONCE (ZERO duplicate bubble)");
    assert.equal(chrono.filter((r: any) => r.type === "pending").length, 0, "ZERO ✓ pending ghosts left behind");

    // Case 2: Even WITHOUT baselineIds (e.g., legacy persisted sends), trailing u-B under 45s skew still reconciles cleanly!
    const unanchoredSends = [
      { id: "p-B-unanch-1", text: msgB, ts: phoneT + 20_000, sentAt: phoneT + 20_100, state: "sent" },
      { id: "p-B-unanch-2", text: msgB, ts: phoneT + 22_000, state: "uncertain" },
    ];
    const followedUnanch = mobileOutbox.followSends(
      unanchoredSends,
      conv,
      { status: "working", queued: 0, harness: "antigravity" },
      phoneT + 30_000,
    );
    assert.equal(followedUnanch.shown.length, 0, "Unanchored trailing msgB & uncertain dup must reconcile even at 45s host skew");
  });

  test("fixes 1.1s-10s laterTs clock-skew trap without breaking CLI-P1-02 historical protection", () => {
    const t0 = 1_796_552_460_000;
    // Host clock lags phone by 4s: send at t0, host writes user at t0-4s and assistant reply at t0-2.5s!
    const rows = [
      { type: "user", id: "u-skew", text: "部署新版本", ts: t0 - 4_000 },
      { type: "assistant", id: "a-skew", text: "收到，正在部署。", ts: t0 - 2_500 },
    ];
    const send = { id: "p-skew", text: "部署新版本", ts: t0, sentAt: t0, state: "sent" };
    const res = mobileOutbox.followSends([send], rows, { status: "idle", queued: 0, harness: "claude" }, t0 + 2_000);
    assert.equal(res.shown.length, 0, "4s host-behind-phone clock skew must NOT trigger 1s laterTs rejection");
    assert.equal(res.echoes.get("u-skew")?.id, "p-skew");

    // Still preserves CLI-P1-02: identical prompt sent 25s AFTER a completed turn with no baseline must NOT false-match!
    const oldRows = [
      { type: "user", id: "u-old", text: "继续", ts: t0 },
      { type: "assistant", id: "a-old", text: "已继续", ts: t0 + 2_000 },
    ];
    const laterSend = { id: "p-later", text: "继续", ts: t0 + 25_000, sentAt: t0 + 25_000, state: "sent" };
    const resOld = mobileOutbox.followSends([laterSend], oldRows, { status: "idle", queued: 0 }, t0 + 26_000);
    assert.equal(resOld.shown.length, 1, "CLI-P1-02: repeated prompt 25s later must stay visible and NOT false-match historical turn");
  });

  test("reconciles harness-merged multi-message user_message, non-adjacent system-separated duplicates, and retires superseded stale sent bubbles", () => {
    const t0 = 1_796_552_460_000;

    // 1. Harness concatenated two queued prompts into one persisted user_message
    const mergedRows = [
      { type: "user", id: "u-0", text: "旧问题", ts: t0 - 10_000 },
      { type: "user", id: "u-merged", text: "第一条补充说明请一定处理\n\n第二条补充说明也一起看", ts: t0 + 500 },
    ];
    const sendsMerged = [
      { id: "pm-1", text: "第一条补充说明请一定处理", ts: t0, sentAt: t0, state: "sent", baselineIds: ["u-0"] },
      { id: "pm-2", text: "第二条补充说明也一起看", ts: t0 + 200, sentAt: t0 + 200, state: "sent", baselineIds: ["u-0"] },
    ];
    const resMerged = mobileOutbox.followSends(sendsMerged, mergedRows, { status: "working", queued: 0 }, t0 + 3_000);
    assert.equal(resMerged.shown.length, 0, "Both sends merged into one persisted user_message must reconcile cleanly");

    // 2. Superseded older un-echoed non-queued `sent` bubble retires cleanly once a newer turn completes (>15s)
    const rowsAfterNewer = [
      { type: "user", id: "u-base", text: "开始", ts: t0 - 5_000 },
      { type: "user", id: "u-newer", text: "最新任务指令", ts: t0 + 5_000 },
      { type: "assistant", id: "a-newer", text: "已完成最新任务。", ts: t0 + 8_000 },
      { type: "turn_end", id: "te-newer", ts: t0 + 8_500 },
    ];
    const staleOld = { id: "p-old-lost", text: "被终端吞掉的旧消息", ts: t0, sentAt: t0, state: "sent", baselineIds: ["u-base"] };
    const newerSend = { id: "p-newer", text: "最新任务指令", ts: t0 + 4_900, sentAt: t0 + 5_000, state: "sent", baselineIds: ["u-base"] };
    const resRetire = mobileOutbox.followSends(
      [staleOld, newerSend],
      rowsAfterNewer,
      { status: "idle", queued: 0 },
      t0 + 20_000,
    );
    assert.equal(resRetire.shown.length, 0, "Superseded stale sent send must retire once a newer turn completed");
    assert.ok(resRetire.drop.includes("p-old-lost"), "Superseded stale sent send must be queued for store drop");

    // 3. Non-adjacent dual-ID user_message echoes separated by a stray system note within 15s coalesce to 1
    const dupWithSys = mobileChatFold.foldEvents(
      [
        { id: "u-1a", kind: "user_message", text: "检查移动端键盘遮挡", ts: t0, pos: "1" },
        { id: "sys-1", kind: "system", text: "常规提示信息", summary: "系统提示", ts: t0 + 200, pos: "2" },
        { id: "u-1b", kind: "user_message", text: "检查移动端键盘遮挡 ", ts: t0 + 1_200, pos: "3" },
      ],
      "expanded",
    );
    assert.equal(
      dupWithSys.filter((r: any) => r.type === "user").length,
      1,
      "Dual-ID duplicate user_message separated by stray system note within 15s must coalesce to 1",
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Live steps/thinking ABOVE user message inversion (#212 / #215 RC-2..RC-4)
// ---------------------------------------------------------------------------

describe("V0310-MOB-ORDER-01: Eliminate live steps/thinking updating ABOVE user messages (#212 / #215)", () => {
  test("RC-2: host clock lagging phone by 3s, 15s, or 90s still renders triggering PendingSend ABOVE live tools/thinking/assistant", () => {
    for (const lagMs of [3_000, 15_000, 90_000]) {
      const phoneT = 1_796_553_000_000;
      const hostT = phoneT - lagMs;
      const events: ConvEvent[] = [
        { id: "u0", kind: "user_message", text: "第一轮", ts: hostT - 20_000, pos: "1" },
        { id: "a0", kind: "assistant_message", text: "第一轮结束", ts: hostT - 15_000, pos: "2", partial: false },
        { id: "te0", kind: "turn_end", ts: hostT - 14_000, pos: "3" },
        // Post-send live events arrived BEFORE user_message echo landed, carrying lagged host timestamps!
        { id: "c1", kind: "tool_call", call_id: "tc1", name: "read_board", input: { since: 210 }, ts: hostT + 400, pos: "5" },
        { id: "r1", kind: "tool_result", call_id: "tc1", name: "read_board", output: "ok", is_error: false, ts: hostT + 800, pos: "6" },
        { id: "c2", kind: "tool_call", call_id: "tc2", name: "swarm", input: { action: "status" }, ts: hostT + 1_000, pos: "7" },
        { id: "th1", kind: "reasoning", text: "Checking live test output...", ts: hostT + 1_200, pos: "8", partial: true },
        { id: "a1", kind: "assistant_message", text: "正在分析中", ts: hostT + 1_600, pos: "9", partial: true },
      ];

      const folded = mobileChatFold.foldEvents(events, "standard");
      const send = {
        id: "p-trigger",
        text: "请马上修好键盘遮挡",
        ts: phoneT,
        sentAt: phoneT + 50,
        state: "sent",
        baselineIds: ["u0", "a0", "te0"],
      };
      const followed = mobileOutbox.followSends([send], toConvForFollow(folded), { status: "working", queued: 0 }, phoneT + 2_000);
      const inverted = mobileChatFold.interleaveMobileRows({
        folded,
        sends: followed,
        agentKey: "dev-host/hc:a1",
      });
      const chrono = [...inverted].reverse();

      const pIdx = chrono.findIndex((r: any) => r.id === "p-trigger");
      const toolsIdx = chrono.findIndex((r: any) => r.type === "tools");
      const thinkIdx = chrono.findIndex((r: any) => r.type === "thinking");
      const asstIdx = chrono.findIndex((r: any) => r.id === "a1");

      assert.ok(pIdx >= 0 && toolsIdx >= 0 && thinkIdx >= 0 && asstIdx >= 0, `lag=${lagMs}: all rows must exist`);
      assert.ok(
        pIdx < toolsIdx && toolsIdx < thinkIdx && thinkIdx < asstIdx,
        `lag=${lagMs}ms: user bubble (${pIdx}) MUST render ABOVE live tools (${toolsIdx}), thinking (${thinkIdx}), and assistant (${asstIdx})! Order=${JSON.stringify(chrono.map((r: any) => [r.type, r.id]))}`,
      );
    }
  });

  test("RC-3: compact-mode groupTools preserves thinking timestamp (never drops to ts===0) and renders BELOW triggering send", () => {
    const t0 = 1_796_553_100_000;
    const events: ConvEvent[] = [
      { id: "u0", kind: "user_message", text: "上一轮", ts: t0 - 10_000, pos: "1" },
      { id: "a0", kind: "assistant_message", text: "完成", ts: t0 - 8_000, pos: "2", partial: false },
      { id: "te0", kind: "turn_end", ts: t0 - 7_500, pos: "3" },
      // Two thinking blocks in compact mode fold into a thinking-only `tools` group!
      { id: "th-a", kind: "reasoning", text: "分析第一步", ts: t0 + 300, pos: "4" },
      { id: "th-b", kind: "reasoning", text: "分析第二步", ts: t0 + 900, pos: "5", partial: true },
    ];
    const folded = mobileChatFold.foldEvents(events, "compact");
    const toolsGroup = folded.find((r: any) => r.type === "tools");
    assert.ok(toolsGroup, "compact mode must fold consecutive thinking rows into tools group");
    assert.equal(toolsGroup.ts, t0 + 900, "groupTools must preserve thinking timestamp instead of undefined/0");

    // Works both WITH and WITHOUT baselineIds
    for (const baselineIds of [["u0", "a0", "te0"], undefined]) {
      const send = {
        id: "p-compact",
        text: "给我详细步骤",
        ts: t0,
        sentAt: t0,
        state: "sent",
        ...(baselineIds ? { baselineIds } : {}),
      };
      const followed = mobileOutbox.followSends([send], toConvForFollow(folded), { status: "working", queued: 0 }, t0 + 1_500);
      const inverted = mobileChatFold.interleaveMobileRows({ folded, sends: followed, agentKey: "dev-host/hc:a1" });
      const chrono = [...inverted].reverse();
      const pIdx = chrono.findIndex((r: any) => r.id === "p-compact");
      const gIdx = chrono.findIndex((r: any) => r.type === "tools");
      assert.ok(pIdx >= 0 && gIdx >= 0 && pIdx < gIdx, `baseline=${Boolean(baselineIds)}: pending (${pIdx}) must sit ABOVE compact thinking group (${gIdx})`);
    }
  });

  test("RC-4: mid-turn queued send stays labeled queued (never stripped to bare sent ✓) while agent.status === 'working'", () => {
    const t0 = 1_796_553_200_000;
    const rows = [
      { type: "user", id: "u1", text: "当前任务", ts: t0 - 20_000 },
      { type: "tools", id: "g-c1", ts: t0 - 5_000, memberIds: ["c1", "c2"] },
    ];
    const queuedSend = {
      id: "p-mid-q",
      text: "下一轮再做这个",
      ts: t0,
      sentAt: t0,
      waiting: true,
      state: "queued",
      baselineIds: ["u1", "c1", "c2"],
    };

    // 25s later (> WAIT_GRACE_MS = 10s), host waiting.ts dropped `agent.queued = 0`, but agent is STILL working!
    const whileWorking = mobileOutbox.followSends(
      [queuedSend],
      rows,
      { status: "working", queued: 0, harness: "antigravity" },
      t0 + 25_000,
    );
    assert.equal(whileWorking.shown.length, 1);
    assert.equal(whileWorking.shown[0].state, "queued", "Must stay 'queued' while agent is still working on prior turn");
    assert.equal(whileWorking.patches.length, 0, "Must NOT patch queued -> sent while working");

    // Once the prior turn ends (`status: "idle"`), it cleanly transitions to `sent` if still un-echoed
    const afterIdle = mobileOutbox.followSends(
      [queuedSend],
      rows,
      { status: "idle", queued: 0, harness: "antigravity" },
      t0 + 25_000,
    );
    assert.equal(afterIdle.shown[0]?.state, "sent");
    assert.equal(afterIdle.patches[0]?.patch.state, "sent");
  });
});

// ---------------------------------------------------------------------------
// 3. 300-step randomized rapid-send + out-of-order SSE + clock skew + busy-queue + reconnect chaos fuzz
// ---------------------------------------------------------------------------

describe("V0310-MOB-CHAOS-01: 300-step randomized rapid-send, out-of-order SSE, clock skew & reconnect chaos fuzz", () => {
  test("300 randomized multi-turn bursts prove ZERO duplicate user bubbles, ZERO dropped sends, and ZERO causal inversions", () => {
    const rand = mulberry32(0x0310_cafe);

    for (let step = 0; step < 300; step += 1) {
      const basePhoneTs = 1_796_600_000_000 + step * 500_000;
      // Random host-vs-phone clock skew from -120s (host behind phone) to +60s (host ahead of phone)!
      const hostOffsetMs = Math.floor((rand() * 180 - 120) * 1000);
      const turns = 2 + Math.floor(rand() * 4);
      const events: ConvEvent[] = [];
      let pos = 10;

      // Build prior completed turns
      for (let t = 0; t < turns - 1; t += 1) {
        const uTs = basePhoneTs + t * 12_000 + hostOffsetMs;
        events.push({ id: `u-${step}-${t}`, kind: "user_message", text: `历史消息-${step}-${t}`, ts: uTs, pos: `${pos++}` });
        if (rand() < 0.35) {
          events.push({ id: `sys-${step}-${t}`, kind: "system", text: "提示", summary: "提示", ts: uTs + 100, pos: `${pos++}` });
          events.push({ id: `u-${step}-${t}-dup`, kind: "user_message", text: `历史消息-${step}-${t} `, ts: uTs + 600, pos: `${pos++}` });
        }
        events.push({ id: `a-${step}-${t}`, kind: "assistant_message", text: `历史回复-${step}-${t}`, ts: uTs + 3_000, pos: `${pos++}`, partial: false });
        events.push({ id: `te-${step}-${t}`, kind: "turn_end", ts: uTs + 3_500, pos: `${pos++}` });
      }

      const baselineIds = events
        .filter((e) => e.kind === "user_message" || e.kind === "assistant_message" || e.kind === "turn_end" || e.kind === "system")
        .map((e) => e.id)
        .slice(-64);

      // Burst of 1..3 rapid sends in the active turn (with optional accidental duplicate copy)
      const burstCount = 1 + Math.floor(rand() * 3);
      const burstTexts = Array.from({ length: burstCount }, (_, b) => `并发消息-${step}-B${b}-请立即执行校验`);
      const sendStartPhoneTs = basePhoneTs + turns * 12_000;
      const pendingSends: any[] = [];
      for (let b = 0; b < burstCount; b += 1) {
        const sendTs = sendStartPhoneTs + b * 400;
        pendingSends.push({
          id: `p-${step}-${b}`,
          text: burstTexts[b],
          ts: sendTs,
          sentAt: sendTs + 20,
          state: b > 0 && rand() < 0.4 ? "queued" : "sent",
          waiting: b > 0 && rand() < 0.4,
          baselineIds,
        });
        // 45% chance of an accidental duplicate pending copy in sending/sent/uncertain state
        if (rand() < 0.45) {
          const dupStates = ["sending", "sent", "uncertain"];
          pendingSends.push({
            id: `p-${step}-${b}-dup`,
            text: burstTexts[b],
            ts: sendTs + 150,
            sentAt: sendTs + 160,
            state: dupStates[Math.floor(rand() * dupStates.length)],
            baselineIds,
          });
        }
      }

      // Decide how many burst messages have landed in Uniflo (possibly out-of-order!)
      const landedFlags = burstTexts.map(() => rand() < 0.65);
      const landedOrder = burstTexts
        .map((_, idx) => idx)
        .filter((idx) => landedFlags[idx]);
      if (landedOrder.length > 1 && rand() < 0.5) {
        landedOrder.reverse(); // Out-of-order SSE/Uniflo arrival!
      }
      for (const b of landedOrder) {
        const hostTs = sendStartPhoneTs + b * 400 + hostOffsetMs + 300;
        events.push({
          id: `u-live-${step}-${b}`,
          kind: "user_message",
          text: burstTexts[b]!,
          ts: hostTs,
          pos: `${pos++}`,
        });
        if (rand() < 0.35) {
          events.push({
            id: `u-live-${step}-${b}-echo2`,
            kind: "user_message",
            text: `${burstTexts[b]} `,
            ts: hostTs + 400,
            pos: `${pos++}`,
          });
        }
      }

      // Live streaming tool_call + reasoning + partial assistant after baseline (under host skew!)
      const liveHostTs = sendStartPhoneTs + 1_500 + hostOffsetMs;
      const liveToolId = `tc-live-${step}`;
      const liveThinkId = `th-live-${step}`;
      const liveAsstId = `asst-live-${step}`;
      events.push({ id: liveToolId, kind: "tool_call", call_id: liveToolId, name: "read_file", input: { path: "a.ts" }, ts: liveHostTs, pos: `${pos++}` });
      events.push({ id: liveThinkId, kind: "reasoning", text: "正在实时思考…", ts: liveHostTs + 200, pos: `${pos++}`, partial: true });
      if (rand() < 0.7) {
        events.push({ id: liveAsstId, kind: "assistant_message", text: "实时回复流", ts: liveHostTs + 500, pos: `${pos++}`, partial: true });
      }

      // Reconnect resync + shuffle
      const shuffled = [...events].sort(() => rand() - 0.5);
      const merged = mobileChatFold.mergeEvents([], shuffled);
      const folded = mobileChatFold.foldEvents(merged, rand() < 0.5 ? "standard" : "compact");
      const followed = mobileOutbox.followSends(
        pendingSends,
        toConvForFollow(folded),
        { status: "working", queued: 0, harness: "antigravity" },
        sendStartPhoneTs + 5_000,
      );
      const filteredTermQ = mobileChatFold.filterMobileTerminalQueuedItems(
        burstTexts,
        followed.shown,
        [],
        folded,
      );
      const inverted = mobileChatFold.interleaveMobileRows({
        folded,
        sends: followed,
        agentKey: `dev-host/hc:a-${step}`,
        terminalQueuedItems: filteredTermQ,
      });
      const chrono = [...inverted].reverse();

      // Invariant 1: ZERO duplicate row IDs
      const seenIds = new Set<string>();
      for (const r of chrono) {
        assert.equal(seenIds.has(r.id), false, `step ${step}: duplicate FlashList key ${r.id}`);
        seenIds.add(r.id);
      }

      // Invariant 2: Every burst message appears EXACTLY ONCE (ZERO duplicates, ZERO drops!)
      for (let b = 0; b < burstCount; b += 1) {
        const text = burstTexts[b]!;
        const matches = chrono.filter(
          (r: any) =>
            (r.type === "user" || r.type === "pending" || r.type === "terminal_queued") &&
            String(r.text ?? "").trim() === text,
        );
        assert.equal(
          matches.length,
          1,
          `step ${step} (skew=${hostOffsetMs}ms) burst #${b}: expected EXACTLY 1 bubble for "${text}", got ${matches.length} (${JSON.stringify(matches.map((m: any) => [m.type, m.id]))})`,
        );
      }

      // Invariant 3: When burst #0 is still active pending (not yet landed, not queued), live tool/thinking MUST appear AFTER burst #0!
      if (!landedFlags[0]) {
        const p0Idx = chrono.findIndex((r: any) => r.type === "pending" && r.text === burstTexts[0]);
        const liveIdx = chrono.findIndex(
          (r: any) =>
            r.id === liveToolId ||
            r.id === liveThinkId ||
            r.id === liveAsstId ||
            (r.type === "tools" && r.items?.some((t: any) => t.id === liveToolId)),
        );
        if (p0Idx >= 0 && liveIdx >= 0) {
          assert.ok(
            p0Idx < liveIdx,
            `step ${step} (skew=${hostOffsetMs}ms): active pending (${p0Idx}) MUST appear ABOVE live streaming row (${liveIdx})`,
          );
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Exhaustive iOS & Android Soft Keyboard Geometry Proof (ZERO Occlusion!)
// ---------------------------------------------------------------------------

describe("V0310-MOB-IME-01: Exhaustive iOS & Android soft-keyboard layout geometry proofs (ZERO occlusion & ZERO dead gap)", () => {
  test("iOS (iPhone SE / 15 Pro / 16 Pro / 16 Pro Max, Dynamic Island + Home Indicator, keyboard 260-346pt) has 0px occlusion & 0px dead gap", () => {
    const iosDevices = [
      { name: "iPhone SE (3rd gen)", screenHeight: 667, headerOffset: 72, bottomInset: 0 },
      { name: "iPhone 15 Pro", screenHeight: 852, headerOffset: 111, bottomInset: 34 },
      { name: "iPhone 16 Pro", screenHeight: 874, headerOffset: 114, bottomInset: 34 },
      { name: "iPhone 16 Pro Max", screenHeight: 956, headerOffset: 114, bottomInset: 34 },
    ];

    let checked = 0;
    for (const dev of iosDevices) {
      for (let kbH = 260; kbH <= 346; kbH += 2) {
        for (const composerH of [96, 118, 148]) {
          const layout = mobileKeyboardLayout.computeMobileComposerKeyboardLayout({
            platform: "ios",
            keyboardHeight: kbH,
            bottomInset: dev.bottomInset,
            headerOffset: dev.headerOffset,
            composerHeight: composerH,
            screenHeight: dev.screenHeight,
          });
          assert.equal(layout.keyboardOpen, true, `${dev.name} kb=${kbH}: keyboard must be detected open`);
          assert.equal(layout.composerBottomInset, 0, `${dev.name} kb=${kbH}: Home Indicator inset must collapse while IME is open`);
          assert.ok(
            layout.composerBottom <= layout.visibleViewportBottom,
            `${dev.name} kb=${kbH} comp=${composerH}: OCCLUDED! composerBottom=${layout.composerBottom} > viewportBottom=${layout.visibleViewportBottom}`,
          );
          assert.equal(layout.occludedPx, 0, `${dev.name} kb=${kbH}: occludedPx must be 0`);
          assert.equal(layout.deadGapPx, 0, `${dev.name} kb=${kbH}: deadGapPx must be 0`);
          assert.ok(
            layout.composerTop >= dev.headerOffset,
            `${dev.name} kb=${kbH}: composerTop=${layout.composerTop} collided with headerOffset=${dev.headerOffset}`,
          );
          assert.ok(
            layout.slashPopupMaxHeight >= 80 && layout.composerTop - layout.slashPopupMaxHeight >= dev.headerOffset,
            `${dev.name} kb=${kbH}: slash popup (${layout.slashPopupMaxHeight}) must fit above composer (${layout.composerTop}) and below header (${dev.headerOffset})`,
          );
          checked += 1;
        }
      }
    }
    assert.ok(checked >= 500, `Expected exhaustive iOS sweep (>=500 configs), checked ${checked}`);
  });

  test("Android (1080x2400 @ 420dpi: Android 15/16 edge-to-edge + 3-button 48dp / gesture 24dp + Android 14 adjustResize, keyboard 280-380dp) has 0px occlusion & 0px double-gap", () => {
    const androidCases = [
      { name: "Android 15 edge-to-edge 3-button (48dp)", screenHeight: 914, headerOffset: 88, bottomInset: 48, androidEdgeToEdge: true, androidWindowResized: false },
      { name: "Android 15 edge-to-edge gesture (24dp)", screenHeight: 914, headerOffset: 88, bottomInset: 24, androidEdgeToEdge: true, androidWindowResized: false },
      { name: "Android 16 edge-to-edge 1080x2340 3-button (48dp)", screenHeight: 891, headerOffset: 88, bottomInset: 48, androidEdgeToEdge: true, androidWindowResized: false },
      { name: "Android 14 adjustResize 3-button (48dp)", screenHeight: 914, headerOffset: 88, bottomInset: 48, androidEdgeToEdge: false, androidWindowResized: true },
      { name: "Android 14 adjustResize gesture (24dp)", screenHeight: 914, headerOffset: 88, bottomInset: 24, androidEdgeToEdge: false, androidWindowResized: true },
    ];

    let checked = 0;
    for (const cfg of androidCases) {
      for (let totalImeH = 280; totalImeH <= 380; totalImeH += 5) {
        for (const composerH of [96, 118, 148]) {
          // Under Android 15/16 edge-to-edge, RN ReactRootView reports `height = totalImeH - bottomInset`
          // while `screenY = screenHeight - totalImeH`!
          const reportedKbH = cfg.androidEdgeToEdge ? totalImeH - cfg.bottomInset : totalImeH;
          const reportedScreenY = cfg.screenHeight - totalImeH;
          const layout = mobileKeyboardLayout.computeMobileComposerKeyboardLayout({
            platform: "android",
            keyboardHeight: reportedKbH,
            keyboardScreenY: reportedScreenY,
            bottomInset: cfg.bottomInset,
            headerOffset: cfg.headerOffset,
            composerHeight: composerH,
            screenHeight: cfg.screenHeight,
            androidEdgeToEdge: cfg.androidEdgeToEdge,
            androidWindowResized: cfg.androidWindowResized,
          });
          assert.equal(layout.keyboardOpen, true, `${cfg.name} ime=${totalImeH}: keyboard MUST be detected open (no false hidden!)`);
          assert.equal(layout.composerBottomInset, 0, `${cfg.name} ime=${totalImeH}: nav bar bottomInset must collapse while IME is open`);
          if (cfg.androidWindowResized) {
            assert.equal(layout.avoidingPaddingBottom, 0, `${cfg.name} ime=${totalImeH}: adjustResize must NOT double-pad!`);
          } else {
            assert.equal(layout.avoidingPaddingBottom, totalImeH, `${cfg.name} ime=${totalImeH}: edge-to-edge MUST lift full ${totalImeH}dp (including ${cfg.bottomInset}dp nav bar!), not ${reportedKbH}dp`);
          }
          assert.ok(
            layout.composerBottom <= layout.visibleViewportBottom,
            `${cfg.name} ime=${totalImeH}: OCCLUDED! composerBottom=${layout.composerBottom} > keyboardTop=${layout.visibleViewportBottom}`,
          );
          assert.equal(layout.occludedPx, 0, `${cfg.name} ime=${totalImeH}: occludedPx must be 0`);
          assert.equal(layout.deadGapPx, 0, `${cfg.name} ime=${totalImeH}: deadGapPx must be 0`);
          assert.ok(layout.composerTop >= cfg.headerOffset, `${cfg.name} ime=${totalImeH}: composerTop collided with header`);
          assert.ok(
            layout.slashPopupMaxHeight >= 80 && layout.composerTop - layout.slashPopupMaxHeight >= cfg.headerOffset,
            `${cfg.name} ime=${totalImeH}: slash popup must fit cleanly above composer`,
          );
          checked += 1;
        }
      }
    }
    assert.ok(checked >= 300, `Expected exhaustive Android sweep (>=300 configs), checked ${checked}`);

    // Direct regression check for Android 14 `adjustResize` screenY === windowHeight with screenHeight > windowHeight
    const android14Parsed = keyboardMetrics.sanitizeKeyboardCoordinates(
      { screenX: 0, screenY: 560, width: 411, height: 310 },
      411,
      560,
      "android",
      914,
    );
    assert.deepEqual(android14Parsed, { kind: "shown", screenY: 560, height: 310 });
  });
});

// ---------------------------------------------------------------------------
// 5. iOS Interactive Drag-Cancel Recovery & Android showSeq Anti-Lockout
// ---------------------------------------------------------------------------

describe("V0310-MOB-IME-02: iOS interactive drag-cancel hiding recovery & Android showSeq anti-lockout", () => {
  test("iOS keyboardDismissMode='interactive' drag-cancel recovers cleanly without deadlocking hiding=true while still suppressing downward mid-dismiss frames", () => {
    const t0 = 10_000;
    const hidingState = { hiding: true, hidingSince: t0 };

    // 1. Genuine mid-dismiss intermediate frame moving DOWNWARD (screenY 503 -> 700) is IGNORED (no dismiss bounce!)
    const downward = mobileKeyboardLayout.resolveKeyboardFrameTransition({
      eventName: "keyboardWillChangeFrame",
      platform: "ios",
      now: t0 + 80,
      startCoordinates: { screenX: 0, screenY: 503, width: 402, height: 371 },
      endCoordinates: { screenX: 0, screenY: 700, width: 402, height: 174 },
      parsed: { kind: "shown", screenY: 700, height: 174 },
      anyInputFocused: false,
      keyboardVisible: true,
      prev: hidingState,
    });
    assert.equal(downward.ignore, true, "Downward mid-dismiss frame must stay ignored");
    assert.equal(downward.next.hiding, true);

    // 2. Cancelled interactive drag: keyboard springs UPWARD (screenY 680 -> 503) via keyboardWillChangeFrame -> MUST recover!
    const springBack = mobileKeyboardLayout.resolveKeyboardFrameTransition({
      eventName: "keyboardWillChangeFrame",
      platform: "ios",
      now: t0 + 120,
      startCoordinates: { screenX: 0, screenY: 680, width: 402, height: 194 },
      endCoordinates: { screenX: 0, screenY: 503, width: 402, height: 371 },
      parsed: { kind: "shown", screenY: 503, height: 371 },
      anyInputFocused: true,
      keyboardVisible: true,
      prev: hidingState,
    });
    assert.equal(springBack.ignore, false, "Upward drag-cancel spring-back MUST NOT be ignored");
    assert.equal(springBack.next.hiding, false, "hiding guard MUST clear on spring-back");

    // 3. Settled keyboardDidChangeFrame reporting visible docked keyboard while focused -> MUST recover even without startCoordinates!
    const settled = mobileKeyboardLayout.resolveKeyboardFrameTransition({
      eventName: "keyboardDidChangeFrame",
      platform: "ios",
      now: t0 + 250,
      endCoordinates: { screenX: 0, screenY: 503, width: 402, height: 371 },
      parsed: { kind: "shown", screenY: 503, height: 371 },
      anyInputFocused: true,
      keyboardVisible: true,
      prev: hidingState,
    });
    assert.equal(settled.ignore, false, "Settled visible keyboardDidChangeFrame MUST recover composer padding");
    assert.equal(settled.next.hiding, false);
  });

  test("Android keyboardDidShow advances showSeq so stepKeyboardFocusGuard never permanently deadlocks after Search -> Agent navigation", () => {
    // Screen mounts while search keyboard was still open (showSeq = 3)
    const guard0 = keyboardMetrics.initialKeyboardFocusGuard({
      active: true,
      skipStaleGuard: false,
      keyboardOpen: true,
      showSeq: 3,
    });
    const stepLocked = keyboardMetrics.stepKeyboardFocusGuard(guard0, {
      active: true,
      skipStaleGuard: false,
      keyboardOpen: true,
      showSeq: 3,
    });
    assert.equal(stepLocked.allowPadding, false, "Stale showSeq=3 initially suppressed");

    // User focuses Chat Composer on Android -> keyboardDidShow fires after >80ms -> MUST advance showSeq to 4!
    const nextSeq = mobileKeyboardLayout.resolveNextKeyboardShowSeq({
      eventName: "keyboardDidShow",
      platform: "android",
      keyboardOpen: true,
      currentSeq: 3,
      lastBumpAt: 1000,
      now: 1200,
    });
    assert.equal(nextSeq.showSeq, 4, "Android keyboardDidShow must bump showSeq from 3 to 4");

    const stepUnlocked = keyboardMetrics.stepKeyboardFocusGuard(stepLocked.next, {
      active: true,
      skipStaleGuard: false,
      keyboardOpen: true,
      showSeq: nextSeq.showSeq,
    });
    assert.equal(stepUnlocked.allowPadding, true, "Focus guard MUST unlock immediately when Android keyboardDidShow bumps showSeq");
  });
});

// ---------------------------------------------------------------------------
// 6. Source Wiring Audit across BOTH Classic and V3 Mobile ChatUI
// ---------------------------------------------------------------------------

describe("V0310-MOB-WIRING-01: Classic & V3 Mobile ChatUI dedup and IME wiring audit", () => {
  test("all Classic and V3 Mobile screens & libs wire dedup, baseline-fence ordering, measureInWindow IME avoidance, and auto-scroll", () => {
    const outboxSrc = readRepo("apps/mobile/src/lib/outbox.ts");
    const chatFoldSrc = readRepo("apps/mobile/src/lib/chatFold.ts");
    const chatSrc = readRepo("apps/mobile/src/components/chat.tsx");
    const kbStateSrc = readRepo("apps/mobile/src/lib/useKeyboardState.ts");
    const kavSrc = readRepo("apps/mobile/src/components/PocketKeyboardAvoidingView.tsx");
    const agentKeySrc = readRepo("apps/mobile/src/app/agent/[key].tsx");
    const detailSrc = readRepo("apps/mobile/src/components/detail.tsx");
    const indexSrc = readRepo("apps/mobile/src/app/(tabs)/index.tsx");
    const v3HubSrc = readRepo("apps/mobile/src/components/AgentsHubV3.tsx");
    const classicAgentsSrc = readRepo("apps/mobile/src/components/agents.tsx");

    // Dedup & causal ordering wiring
    assert.match(outboxSrc, /reconcileMobilePendingSends/, "outbox.ts must delegate to reconcileMobilePendingSends");
    assert.match(outboxSrc, /e\.kind === "assistant_message"[\s\S]*?e\.kind === "tool_call"/, "snapshotBaselineEventIds must include assistant/reasoning/tool_call/turn_end");
    assert.match(chatFoldSrc, /interleaveMobilePendingSends/, "chatFold.ts must delegate to interleaveMobilePendingSends");
    assert.match(chatFoldSrc, /item\.type === "thinking"\s*\?\s*item\.ts/, "groupTools must preserve thinking timestamps");
    assert.match(chatSrc, /recordMobileSessionEvents\(agent\.key,\s*events\)/, "chat.tsx must record full combined events for baseline snapshots");
    assert.match(chatSrc, /memberIds:/, "chat.tsx must pass tools memberIds into followSends");

    // IME avoidance wiring (Classic + V3 + SubDetail + Assistant + Modals)
    assert.match(kbStateSrc, /resolveKeyboardFrameTransition/, "useKeyboardState.ts must use resolveKeyboardFrameTransition for iOS drag-cancel recovery");
    assert.match(kbStateSrc, /resolveNextKeyboardShowSeq/, "useKeyboardState.ts must use resolveNextKeyboardShowSeq for Android showSeq bumps");
    assert.match(kbStateSrc, /export function bumpKeyboardShowSeq/, "useKeyboardState.ts must export bumpKeyboardShowSeq");
    assert.match(kbStateSrc, /Dimensions\.get\(["']screen["']\)/, "useKeyboardState.ts must read screenHeight for Android adjustResize/edge-to-edge");
    assert.match(kavSrc, /measureInWindow/, "PocketKeyboardAvoidingView must measure window-space frame");
    assert.match(kavSrc, /bottomInset:\s*Platform\.OS === ["']android["'] \? insets\.bottom : 0/, "PocketKeyboardAvoidingView must pass Android bottomInset for edge-to-edge lift");
    assert.match(agentKeySrc, /Math\.max\(headerHeight,\s*insets\.top \+ 52\)/, "agent/[key].tsx must account for PocketStackHeader minHeight (insets.top + 52)");
    assert.match(agentKeySrc, /paddingBottom:\s*\(keyboardOpen \? 0 : insets\.bottom\) \+ space\.sm/, "SubDetail must collapse insets.bottom when keyboardOpen");
    assert.match(detailSrc, /onFocus=\{bumpKeyboardShowSeq\}/, "Composer TextInput must call bumpKeyboardShowSeq onFocus");
    assert.match(detailSrc, /androidAlreadyResized/, "Composer must avoid double-subtracting keyboardHeight on Android adjustResize");
    assert.match(indexSrc, /onFocus=\{bumpKeyboardShowSeq\}/, "Assistant Composer (Classic + V3) must call bumpKeyboardShowSeq onFocus");
    assert.match(indexSrc, /scrollToOffset\(\{\s*offset:\s*0,\s*animated:\s*false\s*\}\)/, "Assistant FlatList must auto-scroll when keyboard opens");
    assert.match(chatSrc, /useKeyboardState/, "ChatView must observe keyboardOpen for auto-scroll");
    assert.match(chatSrc, /keyboardDismissMode=\{Platform\.OS === ["']ios["'] \? ["']interactive["'] : ["']on-drag["']\}/, "ChatView FlashList/ScrollView must support Android on-drag and iOS interactive dismiss");
    assert.match(v3HubSrc, /Keyboard\.dismiss\(\)/, "AgentsHubV3 must dismiss search keyboard before navigating to Agent detail");
    assert.match(classicAgentsSrc, /Keyboard\.dismiss\(\)/, "Classic openAgent must dismiss search keyboard before navigating to Agent detail");
  });
});

// ---------------------------------------------------------------------------
// 7. P0-A: Agents screen has ZERO redundant horizontal device filter pill strip
// ---------------------------------------------------------------------------

describe("V0310-MOB-AGENTS-01: Remove redundant horizontal host filter pill strip in Agents list", () => {
  test("agents.tsx and AgentsHubV3.tsx contain ZERO horizontal host filter chip bar in screen body", () => {
    const agentsScreenSrc = readRepo("apps/mobile/src/app/(tabs)/agents.tsx");
    const v3HubSrc = readRepo("apps/mobile/src/components/AgentsHubV3.tsx");

    assert.doesNotMatch(
      agentsScreenSrc,
      /<ScrollView\s+horizontal[\s\S]{0,600}全部电脑/,
      "agents.tsx must NOT render a horizontal host filter pill strip with 全部电脑",
    );
    assert.doesNotMatch(
      agentsScreenSrc,
      /\{hosts\.length\s*>\s*1\s*\?\s*\(\s*<ScrollView\s+horizontal/,
      "agents.tsx must NOT render the old multi-host horizontal ScrollView filter strip",
    );
    assert.match(agentsScreenSrc, /hostFilter,/, "agents.tsx Sidebar host switcher must stay intact");
    assert.doesNotMatch(
      v3HubSrc,
      /<ScrollView\s+horizontal[\s\S]{0,600}全部电脑/,
      "AgentsHubV3.tsx must NOT render a horizontal host filter pill strip",
    );
  });
});

// ---------------------------------------------------------------------------
// 8. P0-B: Classic bottom composer toolbar ZERO overlap across 320-430pt
// ---------------------------------------------------------------------------

describe("V0310-MOB-TOOLBAR-01: Bottom composer toolbar guarantees zero pill overlap at 320-430pt", () => {
  test("computeComposerToolbarLayout proves zero overlap & readable pill widths at 320, 360, 375, 390, 393, 430pt", () => {
    const widths = [320, 360, 375, 390, 393, 430];
    const scales = [0.85, 1, 1.15, 1.3];
    const modes: Array<"send" | "stop" | "stop_and_send"> = ["send", "stop", "stop_and_send"];

    for (const windowWidth of widths) {
      for (const textScale of scales) {
        for (const actionMode of modes) {
          const layout = mobileKeyboardLayout.computeComposerToolbarLayout({
            windowWidth,
            textScale,
            hasModelPill: true,
            hasThinkingPill: true,
            hasUsagePill: true,
            hasCacheHit: true,
            modelLabel: "claude-opus-4-6-high",
            thinkingLabel: "xhigh",
            actionMode,
          });
          assert.equal(layout.hasZoneOverlap, false, `zone overlap at w=${windowWidth} ts=${textScale} mode=${actionMode}`);
          assert.equal(layout.hasAnyChipOverlap, false, `chip overlap at w=${windowWidth} ts=${textScale} mode=${actionMode}`);
          assert.equal(layout.middleClipsCleanly, true, `middle ScrollView viewport must be > 0 at w=${windowWidth}`);
          assert.equal(layout.chips.length, 3);
          assert.ok(layout.chips[0]!.width >= 82, `model pill must stay readable (>=82px), got ${layout.chips[0]!.width}`);
          assert.ok(layout.chips[1]!.width >= 58, `thinking pill must stay readable (>=58px), got ${layout.chips[1]!.width}`);
          for (let i = 1; i < layout.chips.length; i += 1) {
            assert.ok(
              layout.chips[i - 1]!.right <= layout.chips[i]!.left,
              `chip ${i - 1} right (${layout.chips[i - 1]!.right}) overlapped chip ${i} left (${layout.chips[i]!.left})`,
            );
          }
        }
      }
    }

    // Source wiring check on detail.tsx Classic toolbar (strictly budgeted flex row — zero clipping behind Send)
    const detailSrc = readRepo("apps/mobile/src/components/detail.tsx");
    assert.match(detailSrc, /computeAgentComposerRowFit\(/, "detail.tsx must budget toolbar widths via computeAgentComposerRowFit");
    const stripMarker = detailSrc.indexOf("Strictly budgeted middle metadata strip");
    assert.ok(stripMarker > 0, "detail.tsx Classic composer must include the strictly budgeted middle metadata strip");
    const stripSlice = detailSrc.slice(stripMarker, stripMarker + 6500);
    assert.match(stripSlice, /flex:\s*1,[\s\S]{0,80}minWidth:\s*0/, "middle metadata strip must flex/shrink cleanly without clipping");
    assert.match(stripSlice, /切换模型/, "middle metadata strip must contain model pill");
    assert.match(stripSlice, /切换思考等级/, "middle metadata strip must contain thinking pill");
    assert.match(stripSlice, /查看上下文窗口与用量/, "middle metadata strip must contain usage/cache pill");
  });
});

// ---------------------------------------------------------------------------
// 9. P0-C: Ironclad attached-image + ±600s clock skew dedup + 1,000-step fuzz
// ---------------------------------------------------------------------------

describe("V0310-MOB-DEDUP-02: Ironclad attached-image & ±600s cross-device clock-skew dedup", () => {
  test("strips appended media paths & markers and reconciles text+2 images and image-only sends across -600s to +600s skew", () => {
    const basePhoneT = 1_796_555_000_000;
    const skewsMs = [-600_000, -120_000, -60_000, -25_000, 0, 25_000, 60_000, 600_000];
    const caption = "请帮我看看这两张界面截图里的排版问题";

    for (const skewMs of skewsMs) {
      const hostTs = basePhoneT - skewMs;

      // Case A: Text + 2 appended uploaded image paths, with anchored baseline
      const persistedWithPaths = `${caption}\n/tmp/uploads/photo-1.jpg\n/tmp/uploads/photo-2.png`;
      const rows = [
        { type: "user", id: "u-prev", text: "上一轮问题", ts: hostTs - 120_000 },
        { type: "assistant", id: "a-prev", text: "已处理。", ts: hostTs - 110_000 },
        { type: "user", id: "u-img", text: persistedWithPaths, ts: hostTs },
      ];
      const pending = [
        {
          id: "p-img",
          text: caption,
          pictures: ["data:image/jpeg;base64,AAAA", "data:image/png;base64,BBBB"],
          ts: basePhoneT,
          sentAt: basePhoneT + 150,
          state: "sent" as const,
          baselineIds: ["u-prev", "a-prev"],
        },
      ];
      const resAnchored = mobileChatDedup.reconcileMobilePendingSends(
        pending,
        rows,
        { status: "working", queued: 0, harness: "claude-code" },
        basePhoneT + 15_000,
      );
      assert.equal(resAnchored.shown.length, 0, `anchored text+2 images duplicated at skew=${skewMs}ms`);
      assert.equal(resAnchored.echoes.get("u-img")?.id, "p-img");

      // Case B: Scrolled-off baselineIds (lastBaselineIdx === -1) + file:// and [Image #N] markers
      const persistedWithMarkers = `${caption} [Image #1]\nfile:///var/tmp/photo-2.webp`;
      const rowsScrolled = [{ type: "user", id: "u-img-2", text: persistedWithMarkers, ts: hostTs }];
      const pendingScrolled = [
        {
          id: "p-img-2",
          text: caption,
          pictures: ["data:image/webp;base64,CCCC"],
          ts: basePhoneT,
          sentAt: basePhoneT + 120,
          state: "sent" as const,
          baselineIds: ["u-very-old-1", "a-very-old-1"],
        },
      ];
      const resScrolled = mobileChatDedup.reconcileMobilePendingSends(
        pendingScrolled,
        rowsScrolled,
        { status: "idle", queued: 0, harness: "antigravity" },
        basePhoneT + 15_000,
      );
      assert.equal(resScrolled.shown.length, 0, `scrolled-off baseline text+images duplicated at skew=${skewMs}ms`);

      // Case C: Image-only send (empty caption + pictures)
      const rowsImgOnly = [
        { type: "user", id: "u-prev", text: "你好", ts: hostTs - 50_000 },
        { type: "user", id: "u-only", text: "/tmp/uploads/snap-1.heic\n/tmp/uploads/snap-2.jpg", ts: hostTs },
      ];
      const pendingImgOnly = [
        {
          id: "p-only",
          text: "",
          pictures: ["data:image/jpeg;base64,DDDD", "data:image/jpeg;base64,EEEE"],
          ts: basePhoneT,
          sentAt: basePhoneT + 100,
          state: "sent" as const,
          baselineIds: ["u-prev"],
        },
      ];
      const resImgOnly = mobileChatDedup.reconcileMobilePendingSends(
        pendingImgOnly,
        rowsImgOnly,
        { status: "working", queued: 0, harness: "codex" },
        basePhoneT + 10_000,
      );
      assert.equal(resImgOnly.shown.length, 0, `image-only send duplicated at skew=${skewMs}ms`);

      // Case D: Final render-layer hard invariant suppresses any stray pending even if caller passes stale shown
      const rendered = mobileChatDedup.interleaveMobilePendingSends({
        interleaved: rows,
        shown: pending,
        echoes: new Map(),
        rowTimestamp: (r: { ts?: number }) => r.ts ?? 0,
        toPendingRow: (s: { id: string; text: string; ts: number }) => ({ type: "pending", id: s.id, text: s.text, ts: s.ts }),
      });
      const userOrPending = rendered.filter((r: { type: string }) => r.type === "user" || r.type === "pending");
      assert.equal(userOrPending.length, 2, `final render invariant failed at skew=${skewMs}ms`);
    }

    // Intentional duplicate sends ("继续" x2 where 1 landed and 1 is queued) -> MUST keep 2 bubbles!
    const rowsRepeat = [
      { type: "user", id: "u-0", text: "开始", ts: basePhoneT - 20_000 },
      { type: "user", id: "u-1", text: "继续", ts: basePhoneT + 1_000 },
    ];
    const sendsRepeat = [
      { id: "p-1", text: "继续", ts: basePhoneT + 1_000, sentAt: basePhoneT + 1_050, state: "sent" as const, baselineIds: ["u-0"] },
      { id: "p-2", text: "继续", ts: basePhoneT + 5_000, sentAt: basePhoneT + 5_050, state: "queued" as const, baselineIds: ["u-0", "u-1"] },
    ];
    const repeatRes = mobileChatDedup.reconcileMobilePendingSends(
      sendsRepeat,
      rowsRepeat,
      { status: "working", queued: 1, harness: "claude-code" },
      basePhoneT + 8_000,
    );
    assert.equal(repeatRes.shown.length, 1);
    assert.equal(repeatRes.shown[0]!.id, "p-2");
    const repeatRendered = mobileChatDedup.interleaveMobilePendingSends({
      interleaved: rowsRepeat,
      shown: repeatRes.shown,
      echoes: repeatRes.echoes,
      rowTimestamp: (r: { ts?: number }) => r.ts ?? 0,
      toPendingRow: (s: { id: string; text: string; ts: number }) => ({ type: "pending", id: s.id, text: s.text, ts: s.ts }),
    });
    assert.equal(repeatRendered.filter((r: { text?: string }) => r.text === "继续").length, 2);
  });

  test("1,000-step randomized adversarial fuzz across ±600s skew, attached images, image-only sends & queue bursts proves ZERO duplicates", () => {
    const rng = mulberry32(0x2026_1206);
    const totalSteps = 1000;

    for (let step = 0; step < totalSteps; step += 1) {
      const basePhoneT = 1_796_560_000_000 + step * 500_000;
      const skewMs = Math.round((rng() * 2 - 1) * 600_000); // [-600s, +600s]
      const hostBaseT = basePhoneT - skewMs;

      const rows: Array<{ type: string; id: string; text?: string; ts: number }> = [
        { type: "user", id: `u-init-${step}`, text: "初始化检查", ts: hostBaseT - 120_000 },
        { type: "assistant", id: `a-init-${step}`, text: "就绪。", ts: hostBaseT - 110_000 },
      ];
      const baselineIds = rows.map((r) => r.id);

      const isImageOnly = rng() < 0.25;
      const hasImages = isImageOnly || rng() < 0.65;
      const caption = isImageOnly ? "" : `排查第 ${step} 组多机同步状态与界面布局`;
      const imgCount = hasImages ? 1 + Math.floor(rng() * 3) : 0;
      const pictures = Array.from({ length: imgCount }, (_, k) => `data:image/jpeg;base64,IMG${step}_${k}`);

      const persistedSuffix = hasImages
        ? Array.from({ length: imgCount }, (_, k) =>
            k % 2 === 0 ? `/tmp/media/cap-${step}-${k}.jpg` : `[Image #${k + 1}]`,
          ).join("\n")
        : "";
      const persistedText = [caption, persistedSuffix].filter(Boolean).join("\n");

      const landed = rng() < 0.85;
      if (landed) {
        rows.push({
          type: "user",
          id: `u-sent-${step}`,
          text: persistedText,
          ts: hostBaseT + 2_000,
        });
        if (rng() < 0.5) {
          rows.push({
            type: "assistant",
            id: `a-reply-${step}`,
            text: "收到，正在核对。",
            ts: hostBaseT + 4_000,
          });
        }
      }

      const pending = [
        {
          id: `p-main-${step}`,
          text: caption,
          pictures: pictures.length ? pictures : undefined,
          ts: basePhoneT + 2_000,
          sentAt: basePhoneT + 2_100,
          state: "sent" as const,
          baselineIds: rng() < 0.2 ? [`u-scrolled-${step}`] : baselineIds,
        },
        ...(rng() < 0.35
          ? [
              {
                id: `p-dup-${step}`,
                text: caption,
                pictures: pictures.length ? pictures : undefined,
                ts: basePhoneT + 2_900,
                state: "sending" as const,
                baselineIds,
              },
            ]
          : []),
      ];

      const res = mobileChatDedup.reconcileMobilePendingSends(
        pending,
        rows,
        { status: landed ? "working" : "idle", queued: 0, harness: "antigravity" },
        basePhoneT + 10_000,
      );
      const rendered = mobileChatDedup.interleaveMobilePendingSends({
        interleaved: rows,
        shown: res.shown,
        echoes: res.echoes,
        rowTimestamp: (r: { ts?: number }) => r.ts ?? 0,
        toPendingRow: (s: { id: string; text: string; ts: number }) => ({ type: "pending", id: s.id, text: s.text, ts: s.ts }),
      });

      const currentTurnBubbles = rendered.filter(
        (r: { type: string; id: string }) =>
          (r.type === "user" && r.id === `u-sent-${step}`) || r.type === "pending",
      );
      assert.equal(
        currentTurnBubbles.length,
        1,
        `step=${step} skew=${skewMs}ms landed=${landed} isImageOnly=${isImageOnly} expected 1 user bubble, got ${currentTurnBubbles.length}`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 10. V3 Experimental ChatUI + Floating Tab Bar Clearance (#231)
// ---------------------------------------------------------------------------

describe("V0310-MOB-V3-CHAT-01: V3 Experimental ChatUI (Orca header + pill composer) & tab-bar clearance", () => {
  test("agent/[key].tsx, detail.tsx, settings.tsx, and devices.tsx wire V3 ChatUI & bottom tab-bar clearance", () => {
    const agentKeySrc = readRepo("apps/mobile/src/app/agent/[key].tsx");
    const detailSrc = readRepo("apps/mobile/src/components/detail.tsx");
    const settingsSrc = readRepo("apps/mobile/src/app/(tabs)/settings.tsx");
    const devicesSrc = readRepo("apps/mobile/src/app/(tabs)/devices.tsx");

    // V3 minimal 1-row Orca header + menu + quick agent switcher in agent/[key].tsx
    assert.match(agentKeySrc, /useSettings\(\(s\)\s*=>\s*s\.mobileUiV3\)/, "agent/[key].tsx must subscribe to mobileUiV3");
    assert.match(agentKeySrc, /headerShown:\s*!mobileUiV3/, "agent/[key].tsx must hide default stack header in V3 mode");
    assert.match(agentKeySrc, /name="dots-horizontal"/, "V3 header must render circular [...] menu button");
    assert.match(agentKeySrc, /switcherAgents\.length/, "V3 header must render [N] agent count badge");
    assert.match(agentKeySrc, /返回对话/, "V3 non-chat tabs must show crisp 返回对话 pill");
    assert.match(agentKeySrc, /composerCommand=\{composerCommand\}/, "V3 [...] menu must bridge model/thinking/usage commands into Composer");

    // V3 minimal 1-row floating pill composer in detail.tsx
    assert.match(detailSrc, /useSettings\(\(x\)\s*=>\s*x\.mobileUiV3\)/, "detail.tsx Composer must subscribe to mobileUiV3");
    assert.match(detailSrc, /mobileUiV3 && mode === "chat"/, "detail.tsx must render dedicated V3 pill composer when mobileUiV3 is enabled");
    assert.match(detailSrc, /placeholder=\{!online \? "这台电脑离线了" : agent\.status === "working" \? "正在忙，随心输入排队…" : "随心输入"\}/, "V3 pill composer must use clean 随心输入 placeholder");
    assert.match(detailSrc, /v3PlusOpen/, "V3 pill composer must wire [+] action sheet for image/keys/model/thinking/usage/slash");

    // V3 floating tab bar bottom clearance in settings.tsx & devices.tsx
    assert.match(settingsSrc, /computeV3TabBarMetrics\(insets\.bottom\)/, "settings.tsx must use computeV3TabBarMetrics for V3 bottom clearance");
    assert.match(settingsSrc, /scrollIndicatorInsets/, "settings.tsx must set scrollIndicatorInsets for V3 tab bar");
    assert.match(devicesSrc, /computeV3TabBarMetrics\(insets\.bottom\)\.scrollBottomPadding \+ space\.lg/, "devices.tsx must apply V3 bottom clearance");
  });
});

// ---------------------------------------------------------------------------
// 11. Rule 6: Zero Magic Time-Window Caps (±24h & ±1y Skew + Static Guardrail)
// ---------------------------------------------------------------------------

describe("V0310-MOB-RULE6-01: Causal-only dedup & ordering hold across ±24h and ±1y skew with zero inline magic time literals", () => {
  test("±24 HOURS and ±1 YEAR cross-device clock skew produce ZERO duplicate bubbles and ZERO causal inversions", () => {
    const ONE_DAY_MS = 24 * 60 * 60 * 1000;
    const ONE_YEAR_MS = 365 * ONE_DAY_MS;
    const extremeSkews = [-ONE_YEAR_MS, -ONE_DAY_MS, ONE_DAY_MS, ONE_YEAR_MS];
    const phoneT = 1_796_560_000_000;
    const caption = "请检查这份长周期同步日志并确认两张附图";

    for (const skewMs of extremeSkews) {
      const hostT = phoneT - skewMs;

      // 1. Causal dedup with attached images under ±24h / ±1y skew (anchored + scrolled-off baseline)
      const rows = [
        { type: "user", id: "u-base", text: "初始消息", ts: hostT - 5_000 },
        { type: "assistant", id: "a-base", text: "好的。", ts: hostT - 3_000 },
        { type: "user", id: "u-new", text: `${caption}\n/tmp/img-a.jpg\n[Image #2]`, ts: hostT + 500 },
      ];
      const pending = [
        {
          id: "p-extreme",
          text: caption,
          pictures: ["data:image/jpeg;base64,X1", "data:image/jpeg;base64,X2"],
          ts: phoneT,
          sentAt: phoneT + 100,
          state: "sent" as const,
          baselineIds: ["u-base", "a-base"],
        },
        {
          id: "p-extreme-dup",
          text: caption,
          pictures: ["data:image/jpeg;base64,X1", "data:image/jpeg;base64,X2"],
          ts: phoneT + 1_200,
          state: "sending" as const,
          baselineIds: ["u-base", "a-base"],
        },
      ];
      const res = mobileChatDedup.reconcileMobilePendingSends(
        pending,
        rows,
        { status: "working", queued: 0, harness: "antigravity" },
        phoneT + 5_000,
      );
      assert.equal(res.shown.length, 0, `dedup failed under extreme skew=${skewMs}ms`);
      assert.equal(res.echoes.get("u-new")?.id, "p-extreme");

      // Also verify scrolled-off baseline under ±24h / ±1y skew
      const resScrolled = mobileChatDedup.reconcileMobilePendingSends(
        [{ ...pending[0]!, baselineIds: ["u-scrolled-off"] }],
        [rows[2]!],
        { status: "idle", queued: 0, harness: "claude-code" },
        phoneT + 5_000,
      );
      assert.equal(resScrolled.shown.length, 0, `scrolled-off baseline dedup failed under extreme skew=${skewMs}ms`);

      // 2. Causal ordering: live tools/thinking/assistant MUST render BELOW triggering PendingSend under ±24h / ±1y skew
      const liveRows = [
        { type: "user", id: "u-base", text: "旧问题", ts: hostT - 5_000 },
        { type: "turn_end", id: "te-base", ts: hostT - 4_000 },
        { type: "tools", id: "g-live", ts: hostT + 500, items: [{ id: "tc-live" }] },
        { type: "thinking", id: "th-live", text: "正在分析", ts: hostT + 800 },
        { type: "assistant", id: "a-live", text: "分析完成", ts: hostT + 1_200 },
      ];
      const triggerSend = {
        id: "p-trigger",
        text: "开始新一轮分析",
        ts: phoneT,
        sentAt: phoneT + 80,
        state: "sent" as const,
        baselineIds: ["u-base", "te-base"],
      };
      const ordered = mobileChatDedup.interleaveMobilePendingSends({
        interleaved: liveRows,
        shown: [triggerSend],
        echoes: new Map(),
        rowTimestamp: (r: { ts?: number }) => r.ts ?? 0,
        toPendingRow: (s: { id: string; text: string; ts: number }) => ({ type: "pending", id: s.id, text: s.text, ts: s.ts }),
      });
      const sendIdx = ordered.findIndex((r: { id: string }) => r.id === "p-trigger");
      const toolIdx = ordered.findIndex((r: { id: string }) => r.id === "g-live");
      const thinkIdx = ordered.findIndex((r: { id: string }) => r.id === "th-live");
      const asstIdx = ordered.findIndex((r: { id: string }) => r.id === "a-live");
      assert.ok(
        sendIdx > 1 && sendIdx < toolIdx && toolIdx < thinkIdx && thinkIdx < asstIdx,
        `causal ordering inverted under extreme skew=${skewMs}ms: send=${sendIdx} tool=${toolIdx} think=${thinkIdx} asst=${asstIdx}`,
      );
    }
  });

  test("static Rule 6 guardrail: mobileChatDedup.ts function bodies contain ZERO raw inline magic time-window literals", () => {
    const src = readRepo("apps/mobile/src/lib/mobileChatDedup.ts");
    const firstFnIdx = src.indexOf("export function ");
    assert.ok(firstFnIdx > 0, "expected exported functions in mobileChatDedup.ts");
    const fnBodies = src.slice(firstFnIdx);
    const forbiddenInlineTimeLiterals = /\b(?:1_000|3_000|5_000|8_000|10_000|15_000|30_000|60_000|180_000|300_000|600_000)\b/g;
    const matches = fnBodies.match(forbiddenInlineTimeLiterals) ?? [];
    assert.deepEqual(
      matches,
      [],
      `Found forbidden inline magic time literals inside mobileChatDedup.ts function bodies: ${matches.join(", ")}`,
    );
  });
});
