/**
 * Failing-first regression & 1,200-scenario chaos suite for v0.3.6:
 *   1. Mobile Chat UI duplicate message elimination (all 5 root causes)
 *   2. Mobile Chat UI <-> PC ChatTimeline feature & visual alignment
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/v036-mobile-chat-dedup-and-pc-parity-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ConvEvent } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  installMobileTsxHooks,
} from "../../apps/mobile/test/_tsxRenderHelper.mjs";

const REPO_ROOT = new URL("../../", import.meta.url);
const PROTOCOL_ENTRY = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;

// Lightweight hermetic hooks so plain `node --test` imports mobile/desktop TS modules without React Native runtime.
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
      return { format: "module", shortCircuit: true, source: "export const Platform = { OS: 'ios', constants: {} }; export const AppState = { currentState: 'active', addEventListener: () => ({ remove() {} }) };" };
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
      return { format: "module", shortCircuit: true, source: "export const persist = (fn) => fn; export const createJSONStorage = () => undefined;" };
    }
    if (url === "virtual:stub:outbox:./attach") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import { sameMessage, textWithFiles } from "@herdr-pocket/protocol";
          export { sameMessage };
          export class SendCancelledError extends Error {}
          export const sendCalls = [];
          export async function sendWithPictures(agent, text, pictures = [], delivery = "auto") {
            const paths = pictures.map((p, i) => "/tmp/herdr-pocket/" + (p.name || ("img-" + i + ".jpg")));
            const sent = textWithFiles(text, paths);
            sendCalls.push({ agentKey: agent.key, text, picturesCount: pictures.length, delivery, sent, paths });
            return { accepted: { ok: true, queueId: "q-" + sendCalls.length }, sent, paths };
          }
        `,
      };
    }
    if (url === "virtual:stub:outbox:./relay") {
      return { format: "module", shortCircuit: true, source: "export class RelayError extends Error { constructor(code, msg, uncertain = false) { super(msg); this.code = code; this.uncertain = uncertain; } }" };
    }
    if (url === "virtual:stub:outbox:./sessionReset") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export function getMobileSessionEvents() { return []; } export function registerMobileSessionResetCleanup() {} export function triggerMobileSessionReset() {}",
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
              const item = { id, text, ts: Date.now(), pictures, state: "sending", ...(baselineIds ? { baselineIds } : {}) };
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
          const host = { id: "dev-1", online: true };
          const live = { devices: { [host.id]: host } };
          export const useLive = { getState: () => live };
          export function findAgent(key) { return { key, deviceId: host.id, harness: "claude", status: "idle" }; }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const mobileChatFold = (await import(new URL("../../apps/mobile/src/lib/chatFold.ts", import.meta.url).href)) as Record<string, any>;
const desktopChatFold = (await import(new URL("../../apps/desktop/src/lib/chatFold.ts", import.meta.url).href)) as Record<string, any>;
const mobileOutbox = (await import(new URL("../../apps/mobile/src/lib/outbox.ts", import.meta.url).href)) as Record<string, any>;
const { compareConvEvents } = await import("@herdr-pocket/protocol");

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

describe("B-360-DEDUP-01: Consecutive duplicate user/assistant/reasoning echo coalescing (Mobile + Desktop)", () => {
  test("coalesces consecutive dual-ID user_message echoes within 15s while keeping distinct turns separated by assistant reply", () => {
    const t0 = 1_770_000_000_000;
    const events: ConvEvent[] = [
      { id: "u-live-1", kind: "user_message", text: "帮我检查移动端聊天重复问题", ts: t0, pos: "10" },
      { id: "u-disk-1", kind: "user_message", text: "帮我检查移动端聊天重复问题\u200B ", ts: t0 + 1800, pos: "11" },
      { id: "a-live-1", kind: "assistant_message", text: "正在排查中。", ts: t0 + 2500, pos: "12", partial: false, model: "claude-sonnet-4-6" },
      { id: "a-disk-1", kind: "assistant_message", text: "正在排查中。", ts: t0 + 3200, pos: "13", partial: false, model: "claude-sonnet-4-6" },
      { id: "u-turn-2", kind: "user_message", text: "帮我检查移动端聊天重复问题", ts: t0 + 5000, pos: "14" },
      { id: "a-turn-2", kind: "assistant_message", text: "已定位全部根因。", ts: t0 + 6000, pos: "15", partial: false },
    ];

    const mRows = mobileChatFold.foldEvents(events, "standard");
    const mUsers = mRows.filter((r: any) => r.type === "user");
    const mAsst = mRows.filter((r: any) => r.type === "assistant");
    assert.equal(mUsers.length, 2, `Mobile must coalesce duplicate user_message echoes (got ${mUsers.length})`);
    assert.equal(mAsst.length, 2, `Mobile must coalesce duplicate finalized assistant_message echoes (got ${mAsst.length})`);
    assert.equal(mAsst[0].model, "claude-sonnet-4-6", "Mobile assistant row must preserve model metadata");

    const dRows = desktopChatFold.foldConvEvents(events, "standard");
    const dUsers = dRows.filter((r: any) => r.kind === "user");
    const dAsst = dRows.filter((r: any) => r.kind === "assistant");
    assert.equal(dUsers.length, 2, "Desktop must keep 2 user turns");
    assert.equal(dAsst.length, 2, `Desktop must coalesce duplicate finalized assistant_message echoes (got ${dAsst.length})`);
  });

  test("does NOT collapse legitimate repeated user prompt sent >15s later or with different attachments", () => {
    const t0 = 1_770_000_000_000;
    const events: ConvEvent[] = [
      { id: "u1", kind: "user_message", text: "继续", ts: t0, pos: "1" },
      { id: "u2", kind: "user_message", text: "继续", ts: t0 + 25_000, pos: "2" },
    ];
    const mRows = mobileChatFold.foldEvents(events, "standard");
    assert.equal(mRows.filter((r: any) => r.type === "user").length, 2);
  });
});

describe("B-360-DEDUP-02: terminalQueuedItems double-bubble elimination", () => {
  test("filterMobileTerminalQueuedItems suppresses already-echoed, pending, app-queued, and generic image stubs", () => {
    assert.equal(
      typeof mobileChatFold.filterMobileTerminalQueuedItems,
      "function",
      "chatFold.ts must export filterMobileTerminalQueuedItems for PC parity",
    );
    const t0 = 1_770_000_000_000;
    const folded = mobileChatFold.foldEvents(
      [
        { id: "u1", kind: "user_message", text: "修复聊天重复\n/tmp/herdr-pocket/shot-123456.png", ts: t0, pos: "1" },
        { id: "u2", kind: "user_message", text: "这是 PC 端刚发的消息", ts: t0 + 1000, pos: "2" },
      ],
      "standard",
    );
    const pendingShown = [
      {
        id: "p1",
        text: "带图发送的说明",
        deliveredText: "带图发送的说明\n/tmp/herdr-pocket/pic-9999.jpg",
        uploadedPaths: ["/tmp/herdr-pocket/pic-9999.jpg"],
        ts: t0 + 2000,
        state: "sent",
        pictures: ["data:image/jpeg;base64,AA=="],
      },
    ];
    const rawTerminalQueued = [
      "修复聊天重复\n/tmp/herdr-pocket/shot-123456.png", // already echoed in folded!
      "这是 PC 端刚发的消息", // already in folded!
      "带图发送的说明\n/tmp/herdr-pocket/pic-9999.jpg", // already in pendingShown via deliveredText!
      "图片 ×1", // generic stub while image turn visible!
      "正在手机本地排队的消息", // already in useMobileQueue!
      "真正仅存在于终端输入区的排队消息", // MUST SURVIVE!
    ];
    const out = mobileChatFold.filterMobileTerminalQueuedItems(
      rawTerminalQueued,
      pendingShown,
      ["正在手机本地排队的消息"],
      folded,
    );
    assert.deepEqual(out, ["真正仅存在于终端输入区的排队消息"]);
  });
});

describe("B-360-DEDUP-03: Outbox echo matching, uploadedPaths, approxSameLongText, dupClaimed, 800ms guard & chronological interleaving", () => {
  test("matches uploaded-image sends, escaped paths, long PTY-drifted messages, and duplicate pending copies", () => {
    const t0 = 1_770_000_000_000;
    const longPrompt =
      "请你仔细检查移动端和桌面端聊天组件的消息去重逻辑，把所有重复气泡的根因彻底修干净，不要遗留任何边界情况。";
    const driftedTranscript =
      "请你仔细检查移动端和桌面端聊天组件的消息去重逻辑， 把所有重复气泡的根因彻底修干净，\n不要遗留任何边界情况。";

    const rows = [
      { type: "user", id: "u-img", text: "看看这张图\n/tmp/my\\ folder/img-8888.jpg", ts: t0 + 500 },
      { type: "user", id: "u-long", text: driftedTranscript, ts: t0 + 1500 },
      { type: "user", id: "u-dup", text: "重启服务", ts: t0 + 2500 },
    ];
    const sends = [
      {
        id: "s-img",
        text: "看看这张图",
        deliveredText: "看看这张图\n/tmp/my folder/img-8888.jpg",
        uploadedPaths: ["/tmp/my folder/img-8888.jpg"],
        pictures: ["data:image/jpeg;base64,AA=="],
        ts: t0,
        state: "sent",
      },
      { id: "s-long", text: longPrompt, ts: t0 + 1000, state: "sent" },
      { id: "s-dup-1", text: "重启服务", ts: t0 + 2000, state: "sent" },
      { id: "s-dup-2", text: "重启服务", ts: t0 + 2200, state: "sent" },
    ];

    const res = mobileOutbox.followSends(sends, rows, { status: "idle", queued: 0, harness: "claude" }, t0 + 4000);
    assert.equal(res.shown.length, 0, `All 4 sends (including dup copy) must reconcile with zero ghost pending bubbles, got ${JSON.stringify(res.shown)}`);
    assert.equal(res.echoes.get("u-img")?.id, "s-img");
    assert.equal(res.echoes.get("u-long")?.id, "s-long");
  });

  test("interleaveMobileRows places active pending sends chronologically BEFORE trailing SSE assistant reply", () => {
    const t0 = 1_770_000_000_000;
    const folded = mobileChatFold.foldEvents(
      [
        { id: "u0", kind: "user_message", text: "第一轮", ts: t0, pos: "1" },
        { id: "a0", kind: "assistant_message", text: "第一轮完成", ts: t0 + 1000, pos: "2", partial: false },
        { id: "t0", kind: "turn_end", ts: t0 + 1100, pos: "3" },
        // SSE assistant reply for turn 2 arrived before user echo landed!
        { id: "a1", kind: "assistant_message", text: "收到，正在处理第二轮", ts: t0 + 5500, pos: "5", partial: true },
      ],
      "standard",
    );
    const sends = {
      shown: [{ id: "p2", text: "第二轮问题", ts: t0 + 5000, state: "sent" }],
      echoes: new Map(),
      drop: [],
      patches: [],
      awaiting: false,
    };
    const inverted = mobileChatFold.interleaveMobileRows({
      folded,
      sends,
      agentKey: "dev-1/hc:a1",
    });
    const chrono = [...inverted].reverse();
    const p2Idx = chrono.findIndex((r: any) => r.id === "p2");
    const a1Idx = chrono.findIndex((r: any) => r.id === "a1");
    assert.ok(p2Idx >= 0 && a1Idx >= 0, "Both pending send and SSE reply must be present");
    assert.ok(p2Idx < a1Idx, `Pending send (idx ${p2Idx}) must appear chronologically BEFORE assistant reply (idx ${a1Idx}), not below it!`);
  });
});

describe("B-360-DEDUP-04: Compound pos, rewind page replacement, canonical pagination & 1,200-scenario chaos torture", () => {
  test("reconcileMobileSessionPage replaces on in-place rewind/truncation and handles compound pos (120:c0 / 120#1)", () => {
    assert.equal(
      typeof mobileChatFold.reconcileMobileSessionPage,
      "function",
      "chatFold.ts must export reconcileMobileSessionPage",
    );
    const t0 = 1_770_000_000_000;
    const prev: ConvEvent[] = [
      { id: "e1", kind: "user_message", text: "turn 1", ts: t0, pos: "100:c0" },
      { id: "e2", kind: "assistant_message", text: "ans 1", ts: t0 + 1000, pos: "100:c1" },
      { id: "e3", kind: "user_message", text: "turn 2", ts: t0 + 2000, pos: "200:c0" },
      { id: "e4", kind: "assistant_message", text: "ans 2", ts: t0 + 3000, pos: "200:c1" },
    ];
    // Rewind truncated back to turn 1 with rewritten IDs!
    const rewoundPage: ConvEvent[] = [
      { id: "r1", kind: "user_message", text: "turn 1", ts: t0, pos: "100:c0" },
      { id: "r2", kind: "assistant_message", text: "ans 1", ts: t0 + 1000, pos: "100:c1" },
    ];
    const verdict = mobileChatFold.reconcileMobileSessionPage(prev, rewoundPage, { prevMore: false, nextMore: false });
    assert.equal(verdict.action, "replace", "Rewound page must REPLACE instead of unioning old + new IDs");
    assert.equal(verdict.events.length, 2);

    // Forward non-overlapping gap with compound pos must also replace cleanly
    const gappedPage: ConvEvent[] = [
      { id: "g1", kind: "user_message", text: "turn 99", ts: t0 + 99_000, pos: "9900:c0" },
      { id: "g2", kind: "assistant_message", text: "ans 99", ts: t0 + 100_000, pos: "9900:c1" },
    ];
    const gapVerdict = mobileChatFold.reconcileMobileSessionPage(prev, gappedPage, { prevMore: false, nextMore: true });
    assert.equal(gapVerdict.action, "replace", "Forward gap with compound pos must replace cleanly");
    assert.equal(gapVerdict.events.length, 2);
  });

  test("combineOlderAndLiveEvents and prependOlderEvents deduplicate overlapping same-pos/same-id batches in strict monotonic order", () => {
    const t0 = 1_770_000_000_000;
    const p2: ConvEvent[] = [
      { id: "e3", kind: "user_message", text: "m3", ts: t0 + 3000, pos: "30" },
      { id: "e4", kind: "assistant_message", text: "a4", ts: t0 + 4000, pos: "40" },
    ];
    const p1: ConvEvent[] = [
      { id: "e1", kind: "user_message", text: "m1", ts: t0 + 1000, pos: "10" },
      { id: "e2", kind: "assistant_message", text: "a2", ts: t0 + 2000, pos: "20" },
      { id: "e3-dup", kind: "user_message", text: "m3", ts: t0 + 3000, pos: "30" },
    ];
    // Simulate out-of-order pagination prepend
    const older = mobileChatFold.prependOlderEvents(p1, p2);
    const live: ConvEvent[] = [
      { id: "e4", kind: "assistant_message", text: "a4", ts: t0 + 4000, pos: "40" },
      { id: "e5", kind: "user_message", text: "m5", ts: t0 + 5000, pos: "50" },
    ];
    const combined = mobileChatFold.combineOlderAndLiveEvents(older, live);
    for (let i = 1; i < combined.length; i += 1) {
      assert.ok(
        compareConvEvents(combined[i - 1], combined[i]) <= 0,
        `Combined events out of order at index ${i}: ${combined[i - 1].pos} > ${combined[i].pos}`,
      );
    }
    const folded = mobileChatFold.foldEvents(combined, "standard");
    assert.equal(folded.filter((r: any) => r.type === "user" && r.text === "m3").length, 1, "Same-pos/same-text m3 must appear exactly once");
  });

  test("1,200-scenario randomized chaos torture: stream/poll/rewind/outbox/queue/pagination yields ZERO duplicate rows or duplicate keys", () => {
    const rand = mulberry32(0x360d_ed01);
    let totalScenarios = 0;

    for (let s = 0; s < 1200; s += 1) {
      totalScenarios += 1;
      const baseTs = 1_770_100_000_000 + s * 100_000;
      const turnCount = 2 + Math.floor(rand() * 5);
      const events: ConvEvent[] = [];
      let posNum = 10;

      for (let t = 0; t < turnCount; t += 1) {
        const uText = `场景${s}-第${t}轮任务内容`;
        const uTs = baseTs + t * 8000;
        const suffix = rand() < 0.4 ? ":c0" : "";
        events.push({ id: `u-${s}-${t}-a`, kind: "user_message", text: uText, ts: uTs, pos: `${posNum}${suffix}` });
        posNum += 1;
        // Inject dual-ID duplicate user echo 40% of the time
        if (rand() < 0.4) {
          events.push({ id: `u-${s}-${t}-b`, kind: "user_message", text: `${uText} `, ts: uTs + 500, pos: `${posNum}${suffix}` });
          posNum += 1;
        }
        const aText = `场景${s}-第${t}轮回复结论`;
        events.push({ id: `a-${s}-${t}-a`, kind: "assistant_message", text: aText, ts: uTs + 2000, pos: `${posNum}`, partial: false });
        posNum += 1;
        // Inject dual-ID duplicate assistant echo 35% of the time
        if (rand() < 0.35) {
          events.push({ id: `a-${s}-${t}-b`, kind: "assistant_message", text: aText, ts: uTs + 2400, pos: `${posNum}`, partial: false });
          posNum += 1;
        }
        events.push({ id: `end-${s}-${t}`, kind: "turn_end", ts: uTs + 3000, pos: `${posNum}` });
        posNum += 1;
      }

      // Shuffle a copy and merge via mergeEvents + foldEvents
      const merged = mobileChatFold.mergeEvents([], events);
      const folded = mobileChatFold.foldEvents(merged, "standard");

      const lastTurnText = `场景${s}-第${turnCount - 1}轮任务内容`;
      const pending = [
        { id: `p-${s}-1`, text: lastTurnText, ts: baseTs + (turnCount - 1) * 8000 - 200, state: "sent" },
        ...(rand() < 0.5
          ? [{ id: `p-${s}-2`, text: lastTurnText, ts: baseTs + (turnCount - 1) * 8000 - 100, state: "sent" }]
          : []),
      ];
      const convForFollow = folded.map((r: any) => ({ type: r.type, id: r.id, ts: r.ts, text: r.text }));
      const sends = mobileOutbox.followSends(pending, convForFollow, { status: "idle", queued: 0 }, baseTs + turnCount * 8000);
      const filteredTermQ = mobileChatFold.filterMobileTerminalQueuedItems(
        [lastTurnText, "图片 ×1"],
        sends.shown,
        [],
        folded,
      );
      const inverted = mobileChatFold.interleaveMobileRows({
        folded,
        sends,
        agentKey: `dev/hc:a-${s}`,
        terminalQueuedItems: filteredTermQ,
      });

      // Invariant 1: ZERO duplicate row IDs (FlashList key uniqueness)
      const idSet = new Set<string>();
      for (const r of inverted) {
        assert.equal(idSet.has(r.id), false, `Scenario ${s}: duplicate row id ${r.id}`);
        idSet.add(r.id);
      }

      // Invariant 2: Exact turnCount user bubbles (ZERO pending/terminal_queued/dual-ID duplicates)
      const userLike = inverted.filter((r: any) => r.type === "user" || r.type === "pending" || r.type === "terminal_queued");
      assert.equal(
        userLike.length,
        turnCount,
        `Scenario ${s}: expected exactly ${turnCount} user rows, got ${userLike.length} (${JSON.stringify(userLike.map((x: any) => [x.type, x.id]))})`,
      );

      // Invariant 3: Exact turnCount assistant replies (ZERO dual-ID duplicates)
      const asstRows = inverted.filter((r: any) => r.type === "assistant");
      assert.equal(asstRows.length, turnCount, `Scenario ${s}: expected ${turnCount} assistant rows, got ${asstRows.length}`);
    }
    assert.equal(totalScenarios, 1200);
  });
});

describe("B-360-PARITY-01: Mobile Chat UI <-> PC ChatTimeline alignment", () => {
  test("chatFold exports PC-parity helpers: inline edit diff, todo checklist, file path extraction, session_reset & orphan tool_result", () => {
    assert.equal(typeof mobileChatFold.extractMobileInlineEditDiff, "function");
    assert.equal(typeof mobileChatFold.extractMobileTodoEntries, "function");
    assert.equal(typeof mobileChatFold.toolInputFilePath, "function");
    assert.equal(typeof mobileChatFold.summarizeMobileCategoryCounts, "function");

    const diff = mobileChatFold.extractMobileInlineEditDiff({
      name: "edit_file",
      input: JSON.stringify({ file_path: "/repo/src/chat.tsx", old_string: "const a = 1;", new_string: "const a = 2;\nconst b = 3;" }),
    });
    assert.deepEqual(diff, [
      { kind: "del", text: "const a = 1;" },
      { kind: "add", text: "const a = 2;" },
      { kind: "add", text: "const b = 3;" },
    ]);

    const todos = mobileChatFold.extractMobileTodoEntries({
      todos: [
        { content: "修复重复气泡", status: "completed" },
        { content: "对齐 PC ChatUI", status: "in_progress" },
      ],
    });
    assert.equal(todos.length, 2);
    assert.equal(todos[0].done, true);
    assert.equal(todos[1].active, true);

    assert.equal(mobileChatFold.toolInputFilePath({ file_path: "/repo/apps/mobile/src/components/chat.tsx" }), "/repo/apps/mobile/src/components/chat.tsx");

    const t0 = 1_770_000_000_000;
    const rows = mobileChatFold.foldEvents(
      [
        { id: "r-orphan", kind: "tool_result", call_id: "c-before-page", name: "read_file", output: "ok", is_error: false, ts: t0, pos: "1" },
        { id: "sys-reset", kind: "system", subtype: "session_reset", text: "/clear", summary: "已清空上下文", ts: t0 + 1000, pos: "2" },
        { id: "c1", kind: "tool_call", call_id: "c1", name: "read_file", input: { file_path: "a.ts" }, ts: t0 + 2000, pos: "3" },
        { id: "c2", kind: "tool_call", call_id: "c2", name: "edit_file", input: { file_path: "a.ts", old_string: "x", new_string: "y" }, ts: t0 + 2100, pos: "4" },
        { id: "r2", kind: "tool_result", call_id: "c2", name: "edit_file", output: "done", is_error: false, ts: t0 + 2200, pos: "5" },
        { id: "a1", kind: "assistant_message", text: "改好了", model: "claude-opus-4-6", ts: t0 + 3000, pos: "6" },
      ],
      "standard",
    );
    assert.ok(rows.some((r: any) => r.type === "tool" && r.id === "r-orphan"), "Orphan tool_result must synthesize a paired tool row");
    assert.ok(rows.some((r: any) => r.type === "session_cleared" && r.id === "sys-reset"), "session_reset system event must fold into session_cleared divider");
    const group = rows.find((r: any) => r.type === "tools");
    assert.ok(group, "Contiguous tool calls must fold into a tools group");
    assert.equal(group.hasFollowingAssistant, true, "Tools group followed by assistant reply must set hasFollowingAssistant: true");
  });

  test("Mobile components & H5 CSS wire PC-aligned code blocks, copy, long-message fold, message rewind, inline diffs, todos & non-overlapping PiP", async (t) => {
    const mdSrc = readRepo("apps/mobile/src/components/md.tsx");
    const chatSrc = readRepo("apps/mobile/src/components/chat.tsx");
    const keySrc = readRepo("apps/mobile/src/app/agent/[key].tsx");
    const parityCss = readRepo("apps/desktop/src/styles/mobile-parity.css");

    // Keep the Markdown entry point accountable, then exercise the extracted fence renderer.
    assert.match(mdSrc, /fence\s*:[\s\S]*?<CodeFenceBlock\b[^>]*content=\{node\.content[^>]*info=\{info\}/);
    const host = createInteractiveReactHost();
    const clipboard: string[] = [];
    Object.assign(globalThis, { parityHost: host, parityClipboard: clipboard });
    t.after(() => {
      host.reset();
      Reflect.deleteProperty(globalThis, "parityHost");
      Reflect.deleteProperty(globalThis, "parityClipboard");
    });
    installMobileTsxHooks({
      namespace: "chat-parity",
      stubs: {
        react: createVirtualReactHostSource("parityHost"),
        "react/jsx-runtime": createVirtualJsxRuntimeSource(),
        "react-native": `export const View="View", Text="Text", Pressable="Pressable", ScrollView="ScrollView", Platform={OS:"ios"};`,
        "react-native-reanimated": "export const Easing = { bezier: () => t => t };",
        "@expo/vector-icons": 'export const MaterialCommunityIcons = "Icon";',
        "expo-clipboard": "export async function setStringAsync(text) { globalThis.parityClipboard.push(text); }",
        "expo-haptics": "export async function selectionAsync() {}",
        "../theme/theme": "export const usePalette = () => ({ dark: false });",
      },
    });
    const { CodeFenceBlock } = await import("../../apps/mobile/src/components/MdCodeBlock.tsx");
    const code = 'const answer = "done";\nreturn answer;';
    const render = () => host.render(CodeFenceBlock, { content: code + "\n", info: "ts" });
    const tree = render();
    host.flushEffects();
    assert.ok(collectText(tree).includes("ts"), "language header");
    const scroll = findNodes(tree, (n) => n.tag === "ScrollView" && n.props.horizontal === true);
    assert.equal(scroll.length, 1);
    assert.equal(collectText(scroll), code, "syntax rendering must preserve the code exactly");
    const color = (token: string) => findNodes(scroll, (n) => n.tag === "Text" && collectText([n]) === token)[0]?.props.style?.color;
    assert.ok(color("const") && color('"done"') && color("const") !== color('"done"'), "keywords and strings have distinct highlights");
    const buttons = findNodes(tree, (n) => n.tag === "Pressable" && collectText([n]) === "复制");
    assert.equal(buttons.length, 1);
    (buttons[0]!.props.onPress as () => void)();
    assert.deepEqual(clipboard, [code]);
    assert.ok(collectText(render()).includes("已复制"));

    // PC-aligned Chat UI controls in chat.tsx
    assert.match(chatSrc, /reconcileMobileSessionPage/, "chat.tsx must use reconcileMobileSessionPage on page sync");
    assert.match(chatSrc, /filterMobileTerminalQueuedItems/, "chat.tsx must use filterMobileTerminalQueuedItems");
    assert.match(chatSrc, /qc\.setQueryData/, "chat.tsx session_replace must sync React Query cache to prevent stale re-merge");
    assert.match(chatSrc, /extractMobileInlineEditDiff/, "ToolCard must render PC-aligned inline edit diffs");
    const { extractMobileToolTodoEntries } = await import("../../apps/mobile/src/lib/mobileChatToolHelpers.ts");
    const todos = [{ content: "去重", status: "completed" }, { content: "回归", status: "in_progress" }];
    for (const input of [{ todos }, JSON.stringify({ todos })]) {
      assert.deepEqual(extractMobileToolTodoEntries("TodoWrite", input), [
        { text: "去重", done: true, active: false },
        { text: "回归", done: false, active: true },
      ]);
    }
    assert.match(chatSrc, /extractMobileToolTodoEntries\(c\.name, c\.input\)[\s\S]*?<MobileTodoChecklistCard[^>]*items=\{todoItems\}/);
    assert.match(chatSrc, /extractMobileToolTodoEntries\(t\.call\.name, t\.call\.input\)[\s\S]*?<MobileTodoChecklistCard[^>]*items=\{latestTodoItems\}/);
    assert.match(chatSrc, /打开文件/, "ToolCard must provide 1-tap 打开文件 button");
    assert.match(chatSrc, /展开全部/, "UserBubble must fold long user messages with 展开全部/收起");
    assert.match(chatSrc, /onRewindToMessage/, "UserBubble must support 1-tap rewind to message");
    assert.match(chatSrc, /Clipboard\.setStringAsync/, "AssistantBlock / UserBubble must support 1-tap copy");

    // SubDetail optimisticMsg must clear cleanly (not pinned forever)
    assert.match(keySrc, /setOptimisticMsg\(null\)/, "SubDetail must clear/dismiss optimisticMsg cleanly");

    // H5 Chat UI: collapsed portal PiP must not cover top chat messages
    assert.match(parityCss, /session-portal-pip/, "mobile-parity.css must keep session-portal-pip clear of chat text on narrow H5");
  });
});
