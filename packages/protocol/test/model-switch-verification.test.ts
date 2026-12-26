import test from "node:test";
import assert from "node:assert/strict";
import {
  parseModelSwitchTerminalVerdict, snapReasoningLevel, modelSwitchReceipt, isModelSwitchConfirmed,
  runQueuedCodexSwitch, runQueuedHarnessSwitch, type ModelSwitchVerificationStatus,
} from "../src/index.ts";

const intent = { agentKey: "host/hc:pane", modelId: "primary/demo", thinkingLevel: "medium" };
const accepted = { currentModel: intent.modelId, currentThinking: intent.thinkingLevel };
const ack = "Model changed to primary/demo with medium reasoning";
const parse = (after: string, before = "") =>
  parseModelSwitchTerminalVerdict(before, after, intent.modelId, intent.thinkingLevel, "codex");

test("floating aliases, command echoes, stale receipts, mismatched provider and only one changed dimension cannot confirm", () => {
  for (const [after, before] of [
    ["/model primary/demo medium", ""], ["› /model primary/demo medium", ""],
    [ack + "\nmore output", "prior\n" + ack], [ack.replace("primary/", ""), ""],
    [ack.replace("primary", "secondary"), ""], [ack.replace("medium", "high"), ""],
    ["Switched to primary/demo", ""], ["Set effort to medium", ""],
  ]) {
    assert.equal(parse(after!, before).status, "dispatched_unconfirmed", after);
  }
  for (const screen of [ack, "Model: primary/demo · medium", "\x1b[32m✓ Set model to primary/demo\x1b[0m\nEffort: medium"]) {
    const outcome = parse(screen, "unknown model\n");
    assert.equal(outcome.ok, true, screen);
    assert.equal(outcome.status, "confirmed");
    assert.equal(outcome.appliedModel, intent.modelId);
    assert.equal(outcome.appliedEffort, intent.thinkingLevel);
    assert.equal(outcome.verifiedAt, undefined); // pure: the recording adapter owns its clock
  }
});

test("new refusals win over a plausible footer, old scrollback does not, fallback is explicit", () => {
  for (const text of ["model not found", "invalid model", "unexpected argument", "unknown model", "failed to switch", "未知模型"]) {
    assert.equal(parse(text + "\n" + ack).status, "rejected", text);
    assert.equal(parse(text + "\n" + ack, text).status, "confirmed", text);
  }
  const fallback = parse("Falling back to secondary/demo");
  assert.equal(fallback.status, "fallback");
  assert.equal(fallback.ok, false);
  assert.equal(fallback.appliedModel, "secondary/demo");
  const receipt = modelSwitchReceipt({ ...fallback, observedText: "private terminal output" });
  assert.equal(JSON.stringify(receipt).includes("private terminal output"), false);
  assert.equal(isModelSwitchConfirmed(intent, { ...accepted, application: "observed", ...receipt }), false);
});

test("effort snapping is order-independent, rounds ties up and never silently opts in", () => {
  for (const supported of [["high", "low"], ["low", "high"]]) {
    assert.equal(snapReasoningLevel("medium", supported), "high");
    for (const exactOnly of ["off", "persistent", "auto", "unrecognized"]) {
      assert.equal(snapReasoningLevel(exactOnly, supported), undefined);
    }
  }
  assert.equal(snapReasoningLevel("max", ["persistent", "xhigh"]), "xhigh");
  assert.equal(snapReasoningLevel("med", ["medium"]), "medium");
  assert.equal(snapReasoningLevel("none", ["off"]), "off");
  assert.equal(snapReasoningLevel("high", []), undefined);
});

test("a lost write acknowledgement recovers only from exact fresh readback, never replays or overrides rejection", async () => {
  for (const sample of [accepted, { ...accepted, stale: true }, { ...accepted, pending: true },
    { ...accepted, currentThinking: "low" }, { ...accepted, currentModel: "demo" }, undefined]) {
    let writes = 0, reads = 0;
    const failure = await runQueuedCodexSwitch(intent, async () => { writes++; throw Error("timeout"); },
      async () => { reads++; return sample; });
    assert.equal(failure, sample === accepted ? undefined : "timeout");
    assert.equal(writes, 1);
    assert.equal(reads, 1);
  }
  const rejected = await runQueuedCodexSwitch(intent, async () => ({ ok: true, status: "rejected", reason: "denied" }), async () => accepted);
  assert.equal(rejected, "denied");
});

test("queued harness confirmation is independent of the blocking failure channel and never writes text to a draft", async () => {
  const statuses: ModelSwitchVerificationStatus[] = [];
  let texts = 0;
  const sw = { ...intent, harness: "omp" };
  for (const sample of [accepted, { ...accepted, currentModel: "other" }]) {
    const failure = await runQueuedHarnessSwitch(sw, async () => ({ ok: true, application: "submitted" }),
      async () => ++texts, async () => sample, status => statuses.push(status));
    assert.equal(failure, undefined);
  }
  const failure = await runQueuedHarnessSwitch(sw,
    async () => { throw Object.assign(Error("not supported"), { code: "unsupported" }); },
    async () => ++texts, async () => accepted, status => statuses.push(status));
  assert.equal(failure, "not supported");
  assert.deepEqual(statuses, ["confirmed", "dispatched_unconfirmed", "rejected"]);
  assert.equal(texts, 0);
});

test("only conflicting fresh legacy evidence blocks the queue; a typed pending readback never does", async () => {
  const sw = { ...intent, harness: "omp" };
  const legacy = { ...accepted, ok: true as const, application: "submitted" as const };
  const pending = { ...legacy, status: "dispatched_unconfirmed" as const };
  const mismatch = { ...accepted, currentThinking: "low" };
  for (const receipt of [legacy, pending]) {
    for (const readback of [mismatch, { ...mismatch, stale: true }, { ...mismatch, pending: true }]) {
      const statuses: ModelSwitchVerificationStatus[] = [];
      const failure = await runQueuedHarnessSwitch(sw, async () => receipt, async () => assert.fail("never submit a second command"),
        async () => readback, status => statuses.push(status));
      const conflict = receipt === legacy && readback === mismatch;
      assert.equal(Boolean(failure), conflict);
      assert.deepEqual(statuses, [conflict ? "failed" : "dispatched_unconfirmed"]);
    }
  }
});
