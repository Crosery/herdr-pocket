import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { classifyAttentionCategory } from "../src/lib/attentionCenter.ts";

function blockedAgent(statusNote: string): Agent {
  return {
    key: "d1/a-note",
    deviceId: "d1",
    source: "hc",
    localId: "a-note",
    harness: "antigravity",
    status: "blocked",
    statusNote,
    updatedAt: 1000,
  };
}

test("classifyAttentionCategory preserves 未授权 as approval while rejecting past-tense/completed Chinese notes", () => {
  // Genuine authorization/approval notes MUST remain "approval"
  for (const note of [
    "未授权，请重新登录",
    "未授权访问目标接口",
    "请求授权确认",
    "需要审批本次生产发布",
    "确认执行迁移？",
    "允许执行 rm -rf ./build 吗？",
    "缺少写权限",
  ]) {
    assert.equal(
      classifyAttentionCategory(blockedAgent(note)),
      "approval",
      `expected approval for blocked statusNote: ${note}`,
    );
  }

  // Past-tense / completed / negated Chinese status notes MUST NOT misclassify as "approval"
  for (const note of [
    "已经确认执行，等待下一步",
    "已确认执行，code-reviewer 同步核验 GitLab CI ...",
    "无需确认执行，直接走自动流水线",
    "已经授权通过，等待归档",
    "已完成审批，等待归档",
    "已审批通过，请决定是否打包",
    "已允许执行只读诊断命令",
    "无需允许，自动放行",
    "是否继续发布版本?",
  ]) {
    assert.equal(
      classifyAttentionCategory(blockedAgent(note)),
      "question",
      `expected question (not approval) for declarative statusNote: ${note}`,
    );
  }
});
