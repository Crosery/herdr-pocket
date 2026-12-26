import assert from "node:assert/strict";
import test from "node:test";
import { runQueuedCodexSwitch, runQueuedHarnessSwitch, type RpcErrorCode } from "../src/index.ts";

const intent = { agentKey: "desk/hc:terminal", modelId: "selected" };
const observed = { currentModel: intent.modelId };

test("a refused switch is never rescued by a coincidentally matching model snapshot", async () => {
  const refusals: RpcErrorCode[] = ["unauthorized", "forbidden", "bad_request", "conflict", "not_found", "unsupported", "offline"];
  for (const code of refusals) {
    let reads = 0;
    const write = async () => { throw Object.assign(new Error(code), { code, uncertain: false }); };
    const refresh = async () => { reads++; return observed; };
    assert.equal(await runQueuedCodexSwitch(intent, write, refresh), code);
    const states: string[] = [];
    const failure = await runQueuedHarnessSwitch({ ...intent, harness: "omp" }, write, async () => assert.fail(),
      refresh, state => states.push(state));
    assert.equal(failure, code);
    assert.deepEqual(states, ["rejected"]);
    assert.equal(reads, 0);
  }
});

test("an offline error after a forwarded write can still reconcile once against fresh evidence", async () => {
  let reads = 0;
  const write = async () => { throw Object.assign(new Error("disconnected"), { code: "offline", uncertain: true }); };
  const refresh = async () => { reads++; return observed; };
  assert.equal(await runQueuedCodexSwitch(intent, write, refresh), undefined);
  assert.equal(await runQueuedHarnessSwitch({ ...intent, harness: "omp" }, write, async () => assert.fail(), refresh), undefined);
  assert.equal(reads, 2);
});
