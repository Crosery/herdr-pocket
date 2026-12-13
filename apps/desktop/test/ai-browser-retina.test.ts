import assert from "node:assert/strict";
import test from "node:test";
import * as browser from "../src/lib/browserUx.ts";

test("AI Browser open and resize use display pixels locally without upgrading relay or direct LAN streams", () => {
  const vp = { width: 1120, height: 680, dpr: 2 };
  assert.deepEqual(browser.aiBrowserViewport(vp, true, false), vp);
  assert.deepEqual(browser.aiBrowserViewport(vp, true, true), vp);
  assert.deepEqual(browser.aiBrowserViewport(vp, false, true), { ...vp, dpr: 1.5 });
  assert.deepEqual(browser.aiBrowserViewport(vp, false, false), { ...vp, dpr: 1 });
  assert.deepEqual(browser.aiBrowserViewport({ ...vp, dpr: 1 }, true, true), { ...vp, dpr: 1 });
  assert.deepEqual(browser.aiBrowserViewport({ width: 4000, height: 2800, dpr: 3 }, true, true), {
    width: 3840,
    height: 2160,
    dpr: 2,
  });
  assert.deepEqual(browser.aiBrowserViewport({ width: 4000, height: 2800, dpr: 3 }, false, false), {
    width: 1280,
    height: 900,
    dpr: 1,
  });
});
