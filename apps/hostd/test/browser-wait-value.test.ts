import { test } from "node:test";
import assert from "node:assert/strict";
import { AiBrowserEngine } from "../src/aiBrowserEngine.ts";

test("script v2 waitForFunction resolves true, and v1 retains the receipt", async (t) => {
  const engine = new AiBrowserEngine({});
  t.after(() => engine.shutdown());
  const key = "fixture";
  // Keep script construction and the public page wrapper real, with a local browser action double.
  const sp = {
    id: key,
    ownership: "agentWorking",
    pool: { get: () => undefined },
    pages: [{ label: "p1" }],
    activePageLabel: "p1",
    agentKey: "test",
  };
  Object.assign(engine, { spaces: new Map([[key, sp]]), act: async () => ({ ok: true, spaceId: key }) });
  for (const version of ["v1", "v2"] as const) {
    const result = await engine.runScript({
      scriptApi: version,
      spaceId: key,
      agentKey: "test",
      script: `const space=await taskSpace('fixture'); const r=await space.page('p1').waitForFunction(n=>n===1,1,{timeout:250}); return typeof r==='boolean'?r:'receipt'`,
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.result, version === "v2" ? true : "receipt");
  }
  Object.assign(engine, { act: async () => ({ ok: false, code: "TIMEOUT", note: "wait timed out" }) });
  const timeout = await engine.runScript({
    scriptApi: "v2",
    spaceId: key,
    agentKey: "test",
    script: `const space=await taskSpace('fixture'); return await space.page('p1').waitForFunction(()=>false,undefined,{timeout:100})`,
  });
  assert.equal(timeout.ok, false);
  assert.match(timeout.error ?? "", /TIMEOUT|timed out/);
});
