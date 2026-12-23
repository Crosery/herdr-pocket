/**
 * Permanent P0 Relay Regression Suite (`TICK-B12-PROSE-HANDLE-DEDUP`):
 * - Verifies `handlesFor` produces clean whole-word handles for English & mixed titles
 *   (eliminating mid-word chops like "Colleagu", "AI Real-", "Uniflo F") while preserving
 *   legacy 8-char CJK prefix collision disambiguation.
 * - Verifies `Assistant.emit()` builds meaningful collapsible detail labels (`Label：summary`
 *   extraction + calm fallback headings) and NEVER emits mechanical `"细节 1" / "细节 2"`.
 * - Verifies `woken.md` satisfies `prompt-budget-gate`, removes lockscreen/prefix-stutter
 *   instructions, guides natural colleague prose, and prioritizes `"不用说"` for routine chatter.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { Agent, Notice } from "@herdr-pocket/protocol";
import { Assistant, handlesFor } from "../src/assistant/assistant.ts";
import { promptView, systemPrompt } from "../src/assistant/prompts.ts";
import { Store } from "../src/store.ts";

const WOKEN_PROMPT_BYTE_BUDGET = 2_600;
const WOKEN_MD_URL = new URL("../src/assistant/prompts/woken.md", import.meta.url);

function makeAgent(overrides: Partial<Agent> & { localId: string }): Agent {
  const deviceId = overrides.deviceId ?? "mac-1";
  return {
    source: "hc",
    harness: "claude-code",
    title: "任务会话",
    status: "idle",
    isShell: false,
    updatedAt: 1,
    cwd: "/workspace/demo",
    ...overrides,
    deviceId,
    key: overrides.key ?? `${deviceId}/hc:${overrides.localId}`,
  } as Agent;
}

describe("P0 Relay: word-boundary handles, natural detail labels, and calm woken.md tone", () => {
  test("handlesFor emits whole-word English & mixed handles while preserving CJK 8-char collision fallback", () => {
    const names = handlesFor(
      [
        makeAgent({ localId: "e1", title: "Colleague Communication", where: "work / 1" }),
        makeAgent({ localId: "e2", title: "AI Real-time Voice Sync", where: "work / 2" }),
        makeAgent({ localId: "e3", title: "Uniflo Fix Verification", where: "work / 3" }),
        makeAgent({ localId: "e4", title: "Monitor Tavern Logs", where: "work / 4" }),
        makeAgent({ localId: "e5", title: "VOD开发 性能压测", where: "work / 5" }),
        makeAgent({ localId: "c1", title: "同一个标题的两个任务甲", where: "博客平台 / 评审" }),
        makeAgent({ localId: "c2", title: "同一个标题的两个任务乙", where: "博客平台 / 3", cwd: "/workspace/pocket" }),
        makeAgent({ localId: "s1", title: "Task A", where: "work / 6" }),
        makeAgent({ localId: "s2", title: "Task B", where: "work / 7" }),
      ],
      () => "StudioMac",
    );

    assert.equal(names.get("mac-1/hc:e1"), "Colleague");
    assert.equal(names.get("mac-1/hc:e2"), "AI Real-time Voice");
    assert.equal(names.get("mac-1/hc:e3"), "Uniflo Fix");
    assert.equal(names.get("mac-1/hc:e4"), "Monitor Tavern Logs");
    assert.equal(names.get("mac-1/hc:e5"), "VOD开发 性能压测");
    assert.equal(names.get("mac-1/hc:c1"), "博客平台 评审");
    assert.equal(names.get("mac-1/hc:c2"), "pocket 的 Claude Code");
    assert.equal(names.get("mac-1/hc:s1"), "Task A");
    assert.equal(names.get("mac-1/hc:s2"), "Task B");

    for (const handle of names.values()) {
      assert.doesNotMatch(handle, /\bColleagu\b/, `must not chop English word: ${handle}`);
      assert.doesNotMatch(handle, /[-_/·:,]$/, `must not leave dangling punctuation: ${handle}`);
      assert.notEqual(handle, "AI Real-", `must not leave truncated hyphen handle: ${handle}`);
      assert.notEqual(handle, "Uniflo F", `must not leave single-letter orphan: ${handle}`);
    }
  });

  test("Assistant.emit() derives meaningful collapsible detail labels and clean English agent anchors", async () => {
    const store = new Store(":memory:");
    const agents: Agent[] = [
      makeAgent({ localId: "col1", title: "Colleague Communication", where: "work / 1" }),
      makeAgent({ localId: "ai1", title: "AI Real-time Voice Sync", where: "work / 2" }),
    ];
    const asst = new Assistant({
      store,
      host: {
        devices: () => [{ id: "mac-1", name: "StudioMac", kind: "host", createdAt: 1, online: true, lastSeenAt: 1 }],
        agents: () => agents,
        toViewers: () => {},
        log: () => {},
        logs: () => [],
        call: (async () => ({})) as never,
      },
      llm: async () => ({ model: "test", content: [{ type: "text" as const, text: "好。" }], stopReason: "end_turn" }),
    });

    const emitFn = (asst as unknown as {
      emit: (n: Omit<Notice, "id" | "ts">) => Promise<Notice>;
    }).emit.bind(asst);

    try {
      const notice = await emitFn({
        kind: "done",
        verdict: "ok",
        title: "同步结论",
        body: "接口联调已经跑通，暂时不需要你介入。",
        agent: "mac-1/hc:col1",
        dedupKey: "b12:prose-details-test",
        details: [
          "- 让它做的：整理联调结论",
          "- Status: 18 integration checks green",
          "- 15:47 完成最后一次回归",
          "- https://pocket.example.com/builds/42",
        ].join("\n"),
      });

      const agentAnchor = notice.anchors?.find((a) => a.targetKind === "agent");
      assert.equal(agentAnchor?.label, "Colleague");

      assert.ok(notice.collapsibleDetails && notice.collapsibleDetails.length === 4);
      assert.deepEqual(
        notice.collapsibleDetails.map((d) => ({ id: d.id, label: d.label, summary: d.summary })),
        [
          { id: "det_1", label: "让它做的", summary: "整理联调结论" },
          { id: "det_2", label: "Status", summary: "18 integration checks green" },
          { id: "det_3", label: "补充", summary: "15:47 完成最后一次回归" },
          { id: "det_4", label: "参考", summary: "https://pocket.example.com/builds/42" },
        ],
      );
      for (const detail of notice.collapsibleDetails) {
        assert.doesNotMatch(detail.label, /^细节\s*\d+$/, `mechanical label must never appear: ${detail.label}`);
      }
    } finally {
      asst.close();
      store.close();
    }
  });

  test("woken.md fits prompt-budget-gate, drops lockscreen/prefix-stutter framing, and suppresses routine running spam", () => {
    const raw = readFileSync(WOKEN_MD_URL, "utf8").replace(/\r\n/g, "\n").replace(/\n$/, "");
    const rendered = systemPrompt("小羊", "woken", "");

    assert.ok(
      Buffer.byteLength(raw, "utf8") <= WOKEN_PROMPT_BYTE_BUDGET,
      `woken.md must be <= ${WOKEN_PROMPT_BYTE_BUDGET} B, got ${Buffer.byteLength(raw, "utf8")} B`,
    );
    assert.ok(
      Buffer.byteLength(rendered, "utf8") <= WOKEN_PROMPT_BYTE_BUDGET,
      `rendered woken prompt must be <= ${WOKEN_PROMPT_BYTE_BUDGET} B, got ${Buffer.byteLength(rendered, "utf8")} B`,
    );

    // Removed cramped lockscreen / duplicate-prefix instructions
    assert.doesNotMatch(rendered, /锁屏通知/);
    assert.doesNotMatch(rendered, /先说哪个/);
    assert.doesNotMatch(rendered, /35\s*字内/);

    // Natural colleague prose, no body-start agent-name stutter, quiet background filtering
    assert.match(rendered, /自然人话/);
    assert.match(rendered, /不要在开头.*复读|不.*复读.*agent/i);
    assert.match(rendered, /正常.*运行|暂时不用管/);
    assert.match(rendered, /优先输出[“"]?不用说[”"]?|一律只输出[“"]?不用说[”"]?/);

    // Preserved legacy prompt contracts
    assert.ok(promptView("woken").slots.some((s) => s.slot === "{{name}}"));
    assert.match(rendered, /# 现在：你被叫醒了/);
    assert.match(rendered, /这次只看不动手/);
    assert.match(rendered, /材料里有“我交代时的原话”的，以那段为准/);
    assert.match(rendered, /成了、还在跑、有进展、要你定、等恢复、停下了、没成、不用说/);
    assert.match(rendered, /---task-done/);
    assert.match(rendered, /---memory/);
  });
});
