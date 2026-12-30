import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { parseLeadingSlashToken } from "../src/lib/slashCommands.ts";

describe("c26 slash-chip multiline separator & visible-draft replacement", () => {
  test("parseLeadingSlashToken preserves exact original separator (newline vs space) for /review and /status", () => {
    const mlReview = parseLeadingSlashToken("/review\n    检查每条建议");
    assert.ok(mlReview);
    assert.equal(mlReview.rawToken, "/review");
    assert.equal(mlReview.separator, "\n");
    assert.equal(mlReview.rest, "    检查每条建议");
    assert.equal(`${mlReview.rawToken}${mlReview.separator}${mlReview.rest}`, "/review\n    检查每条建议");

    const crlfStatus = parseLeadingSlashToken("/status\r\n    检查每条建议");
    assert.ok(crlfStatus);
    assert.equal(crlfStatus.separator, "\r\n");
    assert.equal(`${crlfStatus.rawToken}${crlfStatus.separator}${crlfStatus.rest}`, "/status\r\n    检查每条建议");

    const spReview = parseLeadingSlashToken("/review 先前内容");
    assert.ok(spReview);
    assert.equal(spReview.separator, " ");
    assert.equal(spReview.rest, "先前内容");

    // Unknown slash tokens / API paths stay plain text
    assert.equal(parseLeadingSlashToken("/review-other\n    检查每条建议"), null);
    assert.equal(parseLeadingSlashToken("/api/report/status\n    检查每条建议"), null);
  });

  test("AgentsView & composerKeys preserve leadingSlash.separator and drop hidden chip on full visible paste replacement", () => {
    const avSrc = readFileSync(new URL("../src/views/AgentsView.tsx", import.meta.url), "utf8");
    const ckSrc = readFileSync(new URL("../src/lib/composerKeys.ts", import.meta.url), "utf8");
    assert.ok(ckSrc.includes("onValueChangeRef.current?.(el.value, inputType)"));
    assert.ok(avSrc.includes("`${leadingSlash.rawToken}${leadingSlash.separator}${nextInputVal}`"));
    assert.ok(avSrc.includes("`${leadingSlash.rawToken}${leadingSlash.separator}${composer.readValue()}`"));
    assert.ok(avSrc.includes("replacedWholeVisible"));
  });
});
