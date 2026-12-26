import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import * as protocol from "../src/index.ts";

test("setup wire accepts only typed observations, approved step IDs and a bounded idempotency key", () => {
  const { parsePluginSetupPrepareRequest: prepare, parsePluginSetupApplyRequest: apply } = protocol;
  assert.equal(typeof prepare, "function");
  const request = { planId: randomUUID(), planRev: 1, requestId: randomUUID(), confirmStepIds: [randomUUID()] };
  const goal = { goal: "configure_and_enable" };
  assert.deepEqual(prepare(goal), goal);
  assert.deepEqual(apply(request), request);
  for (const extra of [{ secrets: {} }, { actor: "user" }, { confirmed: true }, { values: {} }, { url: "https://pocket.example.com" }]) {
    assert.equal(prepare({ ...goal, ...extra }), null);
    assert.equal(apply({ ...request, ...extra }), null);
  }
  for (const value of [undefined, null, [], false, "", "enable_dependency", "configure "]) {
    assert.equal(prepare({ goal: value }), null);
  }
  for (const value of [null, false, {}, "yes", [null], [""], [...request.confirmStepIds, ...request.confirmStepIds]]) {
    assert.equal(apply({ ...request, confirmStepIds: value }), null);
  }
  for (const planRev of [null, -1, 0, 1.5, Infinity, "1"]) assert.equal(apply({ ...request, planRev }), null);
});

test("seeded setup IDs round-trip only within the wire budget and never accept injected controls", async () => {
  const { seeded } = await import("../../../tests/_seed.ts");
  const { PLUGIN_SETUP_MAX_ID_CHARS: max, parsePluginSetupApplyRequest: apply } = protocol;
  const random = seeded(protocol.PLUGIN_SDK_VERSION);
  const malformed = [" ", "\t", "\r", "\n", "/", "?", "&", "\u0000", "#"];
  const token = "a".repeat(max);
  for (let length = 1; length <= max; length++) {
    const id = token.slice(0, length);
    const input = { planId: id, planRev: length, requestId: id, confirmStepIds: [id], deviceId: id };
    assert.deepEqual(apply(input), input);
    const position = random(length + 1);
    const corrupted = id.slice(0, position) + malformed[random(malformed.length)] + id.slice(position);
    for (const bad of [corrupted, token + id]) {
      for (const key of ["planId", "requestId", "deviceId"]) assert.equal(apply({ ...input, [key]: bad }), null);
      assert.equal(apply({ ...input, confirmStepIds: [bad] }), null);
    }
  }
});
