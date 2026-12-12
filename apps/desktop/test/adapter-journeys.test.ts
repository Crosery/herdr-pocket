import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getRewindCapabilityInfo, subagentState, prioritizeWorkers, noticeIdentity } from "@herdr-pocket/protocol";
import { voiceReady } from "../src/lib/onboarding.ts";
test("a setting alone cannot confirm a global voice hotkey", () => {
  const enabled = { enabled: true, supported: true, registered: true };
  assert.equal(voiceReady(false, enabled), false);
  for (const key of Object.keys(enabled)) assert.equal(voiceReady(true, { ...enabled, [key]: false }), false);
  assert.equal(voiceReady(true, null), false);
  assert.equal(voiceReady(true, enabled), true);
});
test("only negotiated agy versions expose the picker and retained /new fallback", () => {
  for (const v of [undefined, "", "1.5.27", "1.5.28-beta.1", "unknown", "0.10.50"])
    assert.equal(getRewindCapabilityInfo("agy", v).supportsNativeTui, false);
  for (const v of ["1.5.28", "1.5.29", "1.6.0"]) {
    const cap = getRewindCapabilityInfo("antigravity", v);
    assert.equal(cap.nativeCommand, "/rewind");
    assert.equal(cap.resetCommand, "/new");
    assert.equal(getRewindCapabilityInfo("codex", v).supportsNativeTui, false);
  }
  const modal = readFileSync(new URL("../src/components/RewindModal.tsx", import.meta.url), "utf8");
  assert.match(modal, /仅带回文字/);
  assert.doesNotMatch(modal, /已执行 \$\{res.command/);
});
test("unknown worker states and idle are neutral, actionable workers sort first", () => {
  const rows = ["idle", "work", "completed", "future", "approval", "review", "failed", "waiting"].map((s) => ({
    status: subagentState(s),
  }));
  assert.deepEqual(
    prioritizeWorkers(rows).map((r) => r.status),
    ["approval", "review", "failed", "waiting", "working", "idle", "done", "idle"],
  );
  assert.equal(rows[0]!.status, "idle");
});
test("notice targets are fenced against a recycled pane, new turn or cleared session", () => {
  const a = { sessionKey: "test:one", programPid: 3, turn: 4, sessionClearedAt: 1 };
  const key = noticeIdentity(a);
  assert.ok(key);
  assert.equal(noticeIdentity({}), undefined);
  for (const patch of [{ sessionKey: "test:two" }, { turn: 5 }, { programPid: 7 }, { sessionClearedAt: 2 }])
    assert.notEqual(noticeIdentity({ ...a, ...patch }), key);
});
