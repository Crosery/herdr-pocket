import assert from "node:assert/strict";
import { test } from "node:test";
import { stripLeadingDuplicateAnchorPrefixFromCandidates as strip } from "../src/assistantProse.ts";

test("a complete short stop sentence follows the whole notice anchor, never its last word", () => {
  for (const label of ["Refactor mobile app", "Run Phase 1 UI audit", "同步 任务", "回归检查"]) {
    const aliases = [label.slice(0, 8), label.split(" ")[0], label, null];
    for (const [open, close] of [["", ""], ["「", "」"], ["**", "**"], ["【", "】"], ["`", "`"]] as const) {
      const prefix = open + label + close;
      assert.equal(strip(prefix + "停了。", aliases), "停了。");
      assert.equal(strip("  " + prefix + "：已停！", aliases), "已停！");
      assert.equal(strip(prefix + " 需要你检查下一步", aliases), "需要你检查下一步");
      for (const short of ["", " 已完成", " OK!", "：好了", "…"]) {
        const body = prefix + short;
        assert.equal(strip(body, aliases), body, "a matched prefix with insufficient prose cannot fall back to a shorter label");
      }
    }
  }
});

test("the longest safe title boundary wins over a stale shorter title regardless of candidate order", () => {
  const labels = ["Review", "Review UI", "Review UI flow changes"];
  for (const candidates of [labels, labels.slice().reverse()]) {
    assert.equal(strip("Review UI flow停了。", candidates), "停了。");
    assert.equal(strip("Review UI flow 请查看验收结果", candidates), "请查看验收结果");
    assert.equal(strip("flow停了。", candidates), "flow停了。", "a matching last word alone is not evidence of duplication");
  }
  for (const suffix of ["ing", "-dev", "_run", "/status", ".ts"]) {
    const body = "Review UI" + suffix + " 的状态已更新";
    assert.equal(strip(body, ["Review UI"]), body);
  }
  assert.equal(strip("【Review UI停了。", ["Review UI"]), "【Review UI停了。");
  assert.equal(strip("嵌在正文里的 Review UI停了。", labels), "嵌在正文里的 Review UI停了。");
});
