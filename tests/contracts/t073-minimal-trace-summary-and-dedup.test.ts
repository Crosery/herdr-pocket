/**
 * Regression test: unified minimalist ChatUI execution summary, last-called-tool icon retention,
 * and duplicate live running-status suppression across Desktop Agent, Desktop Assistant, and Mobile.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildMinimalSettledSummary,
  classifyMinimalTraceAction,
  hasInlineLiveTraceTail,
  mobileTraceActionIconName,
} from "../../packages/protocol/src/traceSummary.ts";

describe("T-073 unified minimalist ChatUI execution summary & live-row dedup", () => {
  test("produces calm natural Chinese action tallies matching real tool categories", () => {
    assert.equal(
      buildMinimalSettledSummary(["shell", "shell", "shell"]),
      "已运行 3 条命令",
    );
    assert.equal(
      buildMinimalSettledSummary([
        "edit", "edit",
        "read", "read", "read", "read", "read", "read", "read",
        "search", "search", "search", "search", "search", "search", "search", "search",
        "list",
        "shell", "shell", "shell", "shell", "shell",
      ]),
      "已编辑 2 个文件，已读取 7 个文件，已搜索文件 8 次，已列出文件 1 次，已运行 5 条命令",
    );
    assert.equal(
      buildMinimalSettledSummary(["social", "social"]),
      "已处理 2 条社交消息",
    );
    assert.equal(
      buildMinimalSettledSummary([], { thoughtCount: 2 }),
      "思考过程",
    );
  });

  test("classifies common tool names and retains distinct last-tool icons", () => {
    assert.equal(classifyMinimalTraceAction("edit_file"), "edit");
    assert.equal(classifyMinimalTraceAction("run_command"), "shell");
    assert.equal(classifyMinimalTraceAction("grep_search"), "search");
    assert.equal(classifyMinimalTraceAction("list_files"), "list");
    assert.equal(classifyMinimalTraceAction("feishu_send"), "social");
    assert.equal(mobileTraceActionIconName("edit"), "file-edit-outline");
    assert.equal(mobileTraceActionIconName("shell"), "console-line");
    assert.equal(mobileTraceActionIconName("social"), "message-text-outline");
  });

  test("suppresses duplicate bottom working footer whenever an inline live trace row is already active at tail", () => {
    // Desktop shapes
    assert.equal(hasInlineLiveTraceTail({ kind: "activity_group", running: true }), true);
    assert.equal(hasInlineLiveTraceTail({ kind: "activity_group", running: false, streamingThinking: true }), true);
    assert.equal(hasInlineLiveTraceTail({ kind: "activity_group", running: false, streamingThinking: false }), false);
    assert.equal(hasInlineLiveTraceTail({ kind: "tool", step: { running: true } }), true);
    assert.equal(hasInlineLiveTraceTail({ kind: "thinking", streaming: true }), true);
    assert.equal(hasInlineLiveTraceTail({ kind: "assistant" }), false);

    // Mobile shapes
    assert.equal(hasInlineLiveTraceTail({ type: "tools", thinkingLive: true }), true);
    assert.equal(hasInlineLiveTraceTail({ type: "tools", items: [{ result: undefined }] }), true);
    assert.equal(hasInlineLiveTraceTail({ type: "tools", items: [{ result: "ok" }] }), false);
    assert.equal(hasInlineLiveTraceTail({ type: "thinking", streaming: true }), true);
    assert.equal(hasInlineLiveTraceTail({ type: "user" }), false);
  });
});
