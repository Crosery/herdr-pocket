import test from "node:test";
import assert from "node:assert/strict";
import { mobileHtmlSummary } from "../src/lib/portalHtml.ts";

test("mobile previews distinguish empty files, direct originals and truncated inline images", () => {
  assert.ok(/空/.test(mobileHtmlSummary("", false)));
  assert.equal(mobileHtmlSummary("<p>first</p><p>next</p>", true), "first next");
  assert.equal(mobileHtmlSummary(`<p>hello</p><img src="data:image/png;base64,${"x".repeat(65000)}`, true), "hello");
  assert.ok(/原文/.test(mobileHtmlSummary("<html>", true)));
});
