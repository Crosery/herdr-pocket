import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { nextVisibleAttention, canInterruptFocused } from "../src/lib/interactionScope.ts";
import { nextLesson, previousLesson } from "../src/lib/setupJourney.ts";
import { matchedViewer, installerRelay } from "../src/lib/onboarding.ts";
const read = (name: string) => readFileSync(new URL("../src/" + name, import.meta.url), "utf8");
test("the visible attention queue never falls back to a hidden category or stale peek", () => {
  const a = { category: "approval" },
    b = { category: "completed" };
  assert.equal(nextVisibleAttention([a, b], "completed", a), b);
  assert.equal(nextVisibleAttention([a], "completed", a), undefined);
  assert.equal(nextVisibleAttention([], "all", a), undefined);
  assert.equal(nextVisibleAttention([], undefined, a), a);
  assert.match(read("shell/ShellWork.tsx"), /当前筛选下没有提醒/);
});
test("interrupt requires the focused running agent and no overlay", () => {
  for (const status of ["idle", "blocked", "working", "done"])
    for (const hidden of [true, false])
      for (const focused of [true, false]) {
        assert.equal(canInterruptFocused(status, focused, hidden), status === "working" && focused && !hidden);
      }
  for (const view of ["shell/DesktopShell.tsx", "views/AgentsView.tsx"])
    assert.match(read(view), /canInterruptFocused\(/);
});
test("only this invitation can complete the phone step, including a returning viewer", () => {
  const viewer = { name: "demo", id: "phone", kind: "viewer", invitationId: "a" };
  for (const id of ["b", undefined, ""]) assert.equal(matchedViewer([viewer], id, "self"), undefined);
  assert.equal(matchedViewer([viewer], "a", "phone"), undefined);
  assert.equal(matchedViewer([{ ...viewer, kind: "host" }], "a", "self"), undefined);
  assert.equal(matchedViewer([viewer], "a", "self"), viewer);
  for (const bad of [undefined, "", "demo://local", "https://pocket.example.com", "file:///tmp", "http://invalid host"])
    assert.equal(installerRelay(bad), null);
  assert.equal(installerRelay("https://relay.example.org/base/"), "https://relay.example.org/base");
  assert.doesNotMatch(read("components/PairPhoneModal.tsx"), /30 分钟/);
  assert.equal(nextLesson("assistant"), "phone");
  assert.equal(previousLesson("phone"), "assistant");
  assert.equal(nextLesson("phone"), undefined);
});
