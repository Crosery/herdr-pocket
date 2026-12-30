import { test } from "node:test";
import assert from "node:assert/strict";
import type { AssistantItem } from "@herdr-pocket/protocol";
import { resolveAssistantTurn } from "../src/lib/liveTurnPresentation.ts";
import { shouldRenderStandaloneThinkingOrb } from "../src/lib/assistantScrollFocus.ts";

const ts = Date.UTC(2026, 0, 1);
const user: AssistantItem = { id: "prompt", role: "user", text: "检查进度", ts };
const answer: AssistantItem = { id: "answer", role: "assistant", text: "开始检查", ts: ts + 1 };
const cards: AssistantItem[] = [
  { ...answer, id: "request", text: "", action: { id: "ask", kind: "create", summary: "等待确认", state: "pending", createdAt: ts } },
  { ...answer, id: "notice", text: "", notice: { id: "update", title: "更新", body: "稍后通知", kind: "reminder", ts } },
  { ...answer, id: "call", text: "", via: "voice" },
];

for (const card of cards) {
  test("busy fallback survives a non-owning " + card.id + " card", () => {
    for (const flags of [{}, { thinking: "说明" }, { streaming: true }, { steps: ["读取"] }]) {
      const items = [user, answer, { ...card, ...flags }];
      assert.equal(shouldRenderStandaloneThinkingOrb(items, true), true);
      assert.deepEqual(resolveAssistantTurn(items, true), { owner: null, standalone: true, startedAt: user.ts });
      assert.equal(shouldRenderStandaloneThinkingOrb(items, false), false);
      assert.deepEqual(resolveAssistantTurn(items, false), { owner: null, standalone: false, startedAt: user.ts });
    }
  });
}

test("a single owner survives several intermediate answers and uses the nearest prompt, even with a trailing receipt", () => {
  const previous = { ...user, id: "old-prompt", ts: user.ts - 1 };
  const owner = { ...answer, id: "current", text: "", thinking: "检查中", streaming: true };
  const history = [previous, { ...owner, id: "old-draft" }, user, answer, ...cards, { ...answer, id: "update" }];
  for (const suffix of [[], cards.slice(1)]) {
    const items = [...history, owner, ...suffix];
    for (const busy of [true, false]) {
      const turn = resolveAssistantTurn(items, busy);
      assert.equal(turn.owner, owner);
      assert.equal(turn.standalone, false);
      assert.equal(turn.startedAt, user.ts);
    }
  }
  const final = { ...owner, streaming: false };
  assert.deepEqual(resolveAssistantTurn([...history, final], false),
    { owner: null, standalone: false, startedAt: user.ts });
});
