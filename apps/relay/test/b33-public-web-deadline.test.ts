import assert from "node:assert/strict";
import test from "node:test";
import { safeFetchPublic } from "../src/assistant/publicWeb.ts";

test("取消助理任务后不再发起未开始的 Web 请求", async () => {
  const signal = AbortSignal.abort();
  let lookups = 0;
  await assert.rejects(safeFetchPublic("https://pocket.example.com/", {
    signal,
    lookup:async () => { lookups++; return []; },
    fetchImpl:async () => { throw new Error("应在发起请求前取消"); },
  }), {name:"AbortError"});
  assert.equal(lookups,0);
});
