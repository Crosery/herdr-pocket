#!/usr/bin/env node
// Pay first-launch cost outside the timed UI checks. Do not reuse profiles,
// skip suites, retry failed tests or relax their readiness deadlines.
import { withQaBrowser } from "./ui-qa-clickthrough.mjs";
import assert from "node:assert/strict";
const start = performance.now();
await withQaBrowser(undefined, async send => {
  const { product } = await send("Browser.getVersion");
  const { result } = await send("Runtime.evaluate", {
    expression: "document.readyState === 'complete' && !!document.body",
    returnByValue: true,
  });
  assert.equal(result.value, true, "Chromium did not create the initial document");
  console.log(product, "CDP ready in", Math.round(performance.now() - start), "ms");
});
