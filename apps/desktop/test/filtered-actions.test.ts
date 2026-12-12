import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { rewindSelection, noticeIdentity } from "@herdr-pocket/protocol";
import { lookSettings } from "../src/lib/interactionScope.ts";
const turns = Array.from({ length: 7 }, (_, i) => ({
  eventId: String(i + 1),
  text: `QA-note-${i + 1}`,
  ts: i,
  turnIndex: i + 1,
}));
test("only a visible history result can supply the draft, recap or undo distance", () => {
  for (const q of ["QA-note-2", "#2", "第 2 轮"]) {
    const s = rewindSelection(turns, q, "7");
    assert.deepEqual(s.visible, [turns[1]]);
    assert.equal(s.selected, turns[1]);
    assert.equal(s.stepsBack, 6);
    assert.equal(s.priorCount, 1);
  }
  for (const rows of [turns, turns.slice(0, 2), []]) {
    const s = rewindSelection(rows, "zz-no-record", "7");
    assert.equal(s.selected, null);
    assert.equal(s.priorCount, 0);
    assert.equal(s.noMatch, true);
  }
  assert.equal(rewindSelection(turns, "", "3").selected, turns[2]);
  assert.equal(rewindSelection([], "", null).noMatch, false);
  for (const path of ["../src/components/RewindModal.tsx", "../../mobile/src/components/detail.tsx"]) {
    const ui = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.ok(ui.includes("rewindSelection(") && ui.includes("canReset") && !ui.includes("仍可执行重置上下文"));
  }
});
test("a resolved or replaced prompt cannot be opened by an old notice even on the same turn", () => {
  const a = {
    sessionKey: "test:one",
    turn: 4,
    status: "blocked" as const,
    statusSince: 1,
    interaction: { source: "terminal" as const, kind: "question" as const, prompt: "private prompt" },
  };
  const id = noticeIdentity(a)!;
  assert.ok(!id.includes(a.interaction.prompt));
  assert.notEqual(id, noticeIdentity({ ...a, status: "working" }));
  assert.notEqual(id, noticeIdentity({ ...a, statusSince: 2 }));
  assert.notEqual(id, noticeIdentity({ ...a, interaction: { ...a.interaction, prompt: "other" } }));
});
test("settings search includes actual terminal and tray labels where available", () => {
  assert.match(lookSettings(true), /终端字号/);
  assert.match(lookSettings(true), /托盘/);
  assert.doesNotMatch(lookSettings(false), /托盘/);
});
test("welcome opens only an actionable mock question, never a real session or stale demo", async () => {
  const { demoQuestion } = await import("../src/lib/onboarding.ts");
  const question = { key: "demo", status: "blocked", interaction: { kind: "question", choices: [{ key: "1" }] } };
  assert.equal(demoQuestion(false, [question]), undefined);
  assert.equal(demoQuestion(true, [{ ...question, status: "idle" }]), undefined);
  assert.equal(demoQuestion(true, [{ ...question, interaction: undefined }, question]), "demo");
});

test("demo choices honor cursor movement and confirm exactly the selected response", async () => {
  const { demoChoice } = await import("../src/lib/onboarding.ts");
  const choices = [
    { key: "1", label: "first", selected: true },
    { key: "2", label: "second", selected: false },
  ];
  assert.equal(demoChoice(choices, ["enter"]).answer, "first");
  const moved = demoChoice(choices, ["down"]);
  assert.equal(moved.answer, undefined);
  assert.equal(demoChoice(moved.choices, ["enter"]).answer, "second");
  assert.equal(demoChoice(choices, ["down", "up", "enter"]).answer, "first");
  assert.equal(demoChoice(choices, ["esc"]).answer, undefined);
  assert.equal(demoChoice([], ["enter"]).answer, undefined);
  assert.equal(choices[0]!.selected, true);
});

test("demo decision results reach only current listeners of the requested task", async () => {
  const { demoEvents } = await import("../src/lib/onboarding.ts");
  const channel = demoEvents<string>();
  const seen: string[] = [];
  const leave = channel.listen("task", (item) => seen.push(item));
  channel.publish("other", ["ignore"]);
  channel.publish("task", ["result", "answer"]);
  leave();
  channel.publish("task", ["late"]);
  assert.deepEqual(seen, ["result", "answer"]);
});
