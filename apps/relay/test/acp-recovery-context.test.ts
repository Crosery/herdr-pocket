import assert from "node:assert/strict";
import { test } from "node:test";
import type { RpcParams } from "@herdr-pocket/protocol";
import { createAcpBackedLlm } from "../src/assistant/acpLlmBridge.ts";
import type { Msg } from "../src/assistant/llm.ts";
import { HANDOFF_MESSAGE_PREFIX } from "../src/assistant/contextHandoff.ts";

const secret = "private-in-a-tool-result";
const first: Msg = { role: "user", content: "只核对上次变更，别发送" };
const current: Msg = { role: "user", content: "先做第二步" };

function fixture(stateful: boolean) {
  const sent: RpcParams<"acp.prompt">[] = [];
  const events: string[] = [];
  const rotation: unknown[] = [];
  const llm = createAcpBackedLlm({
    sessionKey: "assistant:main",
    timeoutMs: 0,
    getAcpConfig: () => ({ harness: "omp", fallbackToModel: false }),
    resolveHostDevice: () => ({ id: "local", name: "工作电脑", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 }),
    hasStatefulSession: () => stateful,
    onSessionRotated: info => rotation.push(info),
    onEvent: (_kind, title) => events.push(title),
    callAcpPrompt: async (_host, params) => {
      sent.push(params);
      return { ok: true, text: "收到", usedHarness: params.harness, sessionRotated: true, sessionRotationReason: "saved_session_missing" };
    },
  });
  return { llm, sent, events, rotation };
}

test("stateful prompt stays incremental while a bounded, redacted text-only recovery context is available to a new peer", async () => {
  const { llm, sent, events, rotation } = fixture(true);
  const messages: Msg[] = [
    first,
    { role: "assistant", content: [{ type: "tool_use", id: "one", name: "check", input: { secret } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "one", content: secret }] },
    { role: "assistant", content: "已读第一步，回复见 https://reader:private@pocket.example.com/step" },
    current,
  ];
  await llm({ system: "任务助手", messages, tools: [] });
  const packet = sent[0]!;
  assert.equal(packet.prompt, current.content);
  const context = packet.recoveryContext;
  assert.ok(context && context.includes(String(first.content)) && context.includes("已读第一步"));
  assert.ok(!context.includes(secret) && !context.includes("reader:private") && !context.includes(String(current.content)));
  assert.ok(!String(packet.system).includes(context));
  assert.deepEqual(rotation, [{ harness: packet.harness, reason: "saved_session_missing" }]);
  assert.ok(!events.some(entry => entry.includes("第一步") || entry.includes(secret)));
});

test("cold prompts and explicit structured handoff do not transmit history twice", async () => {
  for (const forceNewSession of [true, false]) {
    const { llm, sent } = fixture(forceNewSession);
    await llm({ system: "", messages: [first, current], tools: [], forceNewSession });
    const packet = sent[0]!;
    assert.ok(packet.prompt.includes(String(first.content)));
    assert.equal(packet.recoveryContext, undefined);
  }
});

test("on a tool continuation recovery retains the handoff and last user constraint, not raw tool inputs or repeated output", async () => {
  const { llm, sent } = fixture(true);
  await llm({ system: "", messages: [first], tools: [] });
  const packet = HANDOFF_MESSAGE_PREFIX + "保留归档";
  const messages: Msg[] = [
    { role: "user", content: packet }, first,
    ...Array.from({ length: 9 }, (_, n): Msg => ({ role: "assistant", content: [
      { type: "tool_use", id: String(n), name: "read", input: { secret } },
    ] })),
    { role: "user", content: [{ type: "tool_result", tool_use_id: "one", content: "当前结果" }] },
  ];
  await llm({ system: "", messages, toolChoice: "none", tools: [] });
  const next = sent[1]!;
  assert.ok(next.prompt.includes("当前结果"));
  assert.ok(next.recoveryContext);
  assert.ok(next.recoveryContext.includes(packet));
  assert.ok(next.recoveryContext.includes(String(first.content)));
  assert.ok(!next.recoveryContext.includes("当前结果") && !next.recoveryContext.includes(secret));
});
