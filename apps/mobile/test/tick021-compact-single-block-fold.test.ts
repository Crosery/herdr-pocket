import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import type { MobileIncrementalFoldCache } from "../src/lib/chatFold";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

async function loadModules() {
  installMobileTsxHooks({
    namespace: "tick021-compact-fold",
    stubs: {
      "react-native-reanimated":
        "export const Easing = { bezier: () => (t) => t, inOut: (f) => f, out: (f) => f, in: (f) => f, cubic: (t) => t, quad: (t) => t, linear: (t) => t }; export default {};",
      "react-native": "export const Platform = { OS: 'ios', select: (m) => m.ios ?? m.default }; export default {};",
    },
  });
  const [chatFold, cardMeta] = await Promise.all([
    import("../src/lib/chatFold.ts"),
    import("../src/lib/mobileTraceCardMeta.ts"),
  ]);
  return { chatFold, cardMeta };
}

describe("TICK-021 Mobile compact single-block folding & trace card metadata parity", () => {
  test("interleaved Antigravity reasoning + commands + file reads fold into EXACTLY ONE card in compact mode", async () => {
    const { chatFold, cardMeta } = await loadModules();
    const events: ConvEvent[] = [
      { id: "u1", session: "s", ts: 10_000, kind: "user_message", text: "排查并修复运行时缺失问题" },
      { id: "r1", session: "s", ts: 11_000, kind: "reasoning", text: "先检查 PATH 与软链接" },
      { id: "c1", session: "s", ts: 12_000, kind: "tool_call", call_id: "1", name: "run_command", input: { CommandLine: "which pi" } },
      { id: "c1r", session: "s", ts: 13_000, kind: "tool_result", call_id: "1", name: "run_command", output: "not found", is_error: false },
      { id: "r2", session: "s", ts: 14_000, kind: "reasoning", text: "读取配置文件确认环境变量" },
      { id: "c2", session: "s", ts: 15_000, kind: "tool_call", call_id: "2", name: "read_file", input: { path: "/workspace/demo/.zshrc" } },
      { id: "c2r", session: "s", ts: 26_000, kind: "tool_result", call_id: "2", name: "read_file", output: "export PATH=...", is_error: false },
      { id: "a1", session: "s", ts: 28_000, kind: "assistant_message", text: "已修复软链。" },
    ];

    const rows = chatFold.foldEvents(events, "compact");
    assert.deepEqual(rows.map((r) => r.type), ["user", "tools", "assistant"]);

    const grp = rows[1]!;
    assert.equal(grp.type, "tools");
    if (grp.type === "tools") {
      assert.equal(grp.items.length, 2);
      assert.equal(grp.thoughts?.length, 2);
      assert.equal(grp.entries?.length, 4);
      assert.deepEqual(grp.entries?.map((e) => e.kind), ["thinking", "tool", "thinking", "tool"]);

      const chips = cardMeta.extractMobileTraceChips(grp.items, 2);
      assert.equal(chips[0]?.label, ".zshrc");
      assert.equal(chips[1]?.label, "which pi");
      assert.equal(cardMeta.formatMobileTraceDuration(grp.items, grp.ts), "14 秒");
    }
  });

  test("single thought and single command stay wrapped in a single tools card in compact mode while standard preserves legacy behavior", async () => {
    const { chatFold, cardMeta } = await loadModules();
    const singleThought: ConvEvent[] = [
      { id: "u1", session: "s", ts: 1000, kind: "user_message", text: "为什么" },
      { id: "r1", session: "s", ts: 2000, kind: "reasoning", text: "梳理调用链路" },
      { id: "a1", session: "s", ts: 3000, kind: "assistant_message", text: "已确认原因。" },
    ];
    assert.deepEqual(chatFold.foldEvents(singleThought, "compact").map((r) => r.type), ["user", "tools", "assistant"]);
    assert.deepEqual(chatFold.foldEvents(singleThought, "standard").map((r) => r.type), ["user", "thinking", "assistant"]);

    const singleCmd: ConvEvent[] = [
      { id: "u2", session: "s", ts: 10_000, kind: "user_message", text: "查看状态" },
      { id: "c1", session: "s", ts: 11_000, kind: "tool_call", call_id: "cmd-1", name: "run_command", input: { command: "git status -s" } },
      { id: "c1r", session: "s", ts: 14_000, kind: "tool_result", call_id: "cmd-1", name: "run_command", output: "clean", is_error: false },
      { id: "a2", session: "s", ts: 15_000, kind: "assistant_message", text: "干净。" },
    ];
    const compactCmd = chatFold.foldEvents(singleCmd, "compact");
    assert.deepEqual(compactCmd.map((r) => r.type), ["user", "tools", "assistant"]);
    assert.deepEqual(chatFold.foldEvents(singleCmd, "standard").map((r) => r.type), ["user", "tool", "assistant"]);

    assert.equal(
      cardMeta.resolveMobileGroupTitle({
        runningCount: 0,
        isThinkingLive: false,
        toolCount: 0,
        thoughtCount: 1,
        noteCount: 0,
        settledSummary: "",
        thoughtPreview: "梳理调用链路",
      }),
      "思考过程 · 梳理调用链路",
    );
  });

  test("multi-turn Codex/Claude compact incremental fold produces exactly one card per turn", async () => {
    const { chatFold } = await loadModules();
    const events: ConvEvent[] = [
      { id: "t1-u", session: "s", ts: 1000, kind: "user_message", text: "第一轮" },
      { id: "t1-r", session: "s", ts: 2000, kind: "reasoning", text: "先测类型" },
      { id: "t1-c", session: "s", ts: 3000, kind: "tool_call", call_id: "call_0", name: "exec", input: { command: "pnpm typecheck" } },
      { id: "t1-cr", session: "s", ts: 4000, kind: "tool_result", call_id: "call_0", name: "exec", output: "ok", is_error: false },
      { id: "t1-a", session: "s", ts: 5000, kind: "assistant_message", text: "第一轮完成。" },
      { id: "t2-u", session: "s", ts: 20_000, kind: "user_message", text: "第二轮" },
      { id: "t2-th", session: "s", ts: 20_500, kind: "assistant_message", text: "<think>查一下 diff</think>" },
      { id: "t2-c", session: "s", ts: 21_000, kind: "tool_call", call_id: "call_0", name: "bash", input: { command: "git diff --stat" } },
      { id: "t2-cr", session: "s", ts: 22_000, kind: "tool_result", call_id: "call_0", name: "bash", output: "ok", is_error: false },
      { id: "t2-a", session: "s", ts: 23_000, kind: "assistant_message", text: "第二轮完成。" },
    ];

    let cache: MobileIncrementalFoldCache | null = null;
    for (let i = 1; i <= events.length; i += 1) {
      const inc = chatFold.foldMobileConvEventsIncremental(cache, events.slice(0, i), "compact");
      cache = inc.cache;
      const expected = chatFold.foldEvents(events.slice(0, i), "compact");
      assert.deepEqual(inc.rows.map((r) => r.type), expected.map((r) => r.type));
    }
    assert.deepEqual(
      chatFold.foldEvents(events, "compact").map((r) => r.type),
      ["user", "tools", "assistant", "user", "tools", "assistant"],
    );
  });
});
