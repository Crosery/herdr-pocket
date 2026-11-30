import assert from "node:assert/strict";
import test from "node:test";
import { planStreamRetry } from "../src/lib/streamRetry.ts";

test("not_found (and other refusals) never tight-retry: wait for the session to change", () => {
  for (const code of ["not_found", "bad_request", "forbidden", "unsupported"]) {
    assert.deepEqual(planStreamRetry(code, { hostOnline: true, failures: 0 }), { retry: false, reason: "terminal" });
  }
});

test("offline host: no timer while presence says offline; backoff if presence still says online", () => {
  assert.deepEqual(planStreamRetry("offline", { hostOnline: false, failures: 0 }), { retry: false, reason: "host_offline" });
  assert.deepEqual(planStreamRetry("offline", { hostOnline: true, failures: 0 }), { retry: true, delayMs: 3000 });
});

test("transient drops back off exponentially and cap at 30 s", () => {
  const delays = [0, 1, 2, 3, 4, 8].map((failures) => {
    const p = planStreamRetry(undefined, { hostOnline: true, failures });
    assert.equal(p.retry, true);
    return p.retry ? p.delayMs : -1;
  });
  assert.deepEqual(delays, [3000, 6000, 12000, 24000, 30000, 30000]);
});
