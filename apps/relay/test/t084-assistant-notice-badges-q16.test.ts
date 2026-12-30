import test from "node:test";
import assert from "node:assert/strict";
import { ASSISTANT_INITIAL_SYNC_LIMIT, type AssistantItem, type ServerFrame } from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Store } from "../src/store.ts";

test("Q16 Relay: broadcasts active incident ack in 121..200 live-cache band when no newer match sits inside 120, while staying idempotent", () => {
  const store = new Store(":memory:");
  const frames: ServerFrame[] = [];
  const baseTs = Date.parse("2026-12-30T04:00:00Z");
  const incidentKey = "inc-window-121";
  const notice: AssistantItem = {
    id: "item-n1",
    ts: baseTs,
    role: "notice",
    text: "需要确认摘要",
    triageTier: 2,
    incidentKey,
    notice: {
      id: "n1",
      ts: baseTs,
      kind: "blocked",
      verdict: "decide",
      title: "待确认",
      body: "需要确认摘要",
      urgent: true,
      triageTier: 2,
      incidentKey,
    },
  };
  store.putAssistantItem(notice.id, notice.ts, notice);
  store.putNotice(notice.notice!.id, notice.notice!.ts, notice.notice!);
  for (let i = 0; i < ASSISTANT_INITIAL_SYNC_LIMIT; i += 1) {
    const p: AssistantItem = { id: `body-${i}`, ts: baseTs + i + 1, role: "assistant", text: "校对记录" };
    store.putAssistantItem(p.id, p.ts, p);
  }

  const asst = new Assistant({
    store,
    host: {
      devices: () => [],
      agents: () => [],
      toViewers: (f) => frames.push(f),
      log: () => {},
      logs: () => [],
      call: (async () => ({})) as never,
    },
    llm: async () => ({ model: "fixture", stopReason: "end_turn", content: [{ type: "text", text: "ok" }] }),
  });

  try {
    frames.length = 0;
    const r1 = asst.acknowledgeIncident(incidentKey, { channel: "app", actor: "Other client" });
    assert.equal(r1.acknowledged, true);
    const ackFrames = frames.filter((f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item");
    assert.equal(ackFrames.length, 1, "121st item inside client 200-item cache MUST broadcast when no newer match is in last 120");
    assert.equal(ackFrames[0]!.item.id, "item-n1");
    assert.equal(ackFrames[0]!.item.acknowledged, true);

    frames.length = 0;
    asst.acknowledgeIncident(incidentKey, { channel: "app", actor: "Other client" });
    assert.equal(frames.filter((f) => f.type === "assistant_item").length, 0, "repeat ack MUST emit 0 frames");
  } finally {
    asst.close();
    store.close();
  }
});
