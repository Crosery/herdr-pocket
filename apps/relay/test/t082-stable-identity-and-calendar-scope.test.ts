import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { WorkspaceTask } from "@herdr-pocket/protocol";
import {
  createSpaceRenameIndex,
  extractDeviceIdFromAgentKey,
  parseWhereSpaceName,
  recordSpaceIdentitySnapshot,
  resolveSpaceAliasNames,
  scopeOpenCalendarTasksForAgent,
  type CalendarScopeLiveAgent,
  type TaskSpaceIdentityHint,
} from "../src/assistant/calendarCandidateScope.ts";
import {
  findCandidateOpenTasksForAgent,
  judgeTaskCompletionsWithLlm,
  matchOpenTasksForAgentCompletion,
} from "../src/assistant/taskCompletion.ts";
import type { Llm } from "../src/assistant/llm.ts";

const BASE_NOW = Date.parse("2026-12-30T10:30:00+08:00");

function mkLiveAgent(overrides: Partial<CalendarScopeLiveAgent> & { key: string; deviceId: string }): CalendarScopeLiveAgent {
  return {
    isShell: false,
    updatedAt: BASE_NOW,
    ...overrides,
  };
}

function mkTask(overrides: Partial<WorkspaceTask> & { id: string; title: string }): WorkspaceTask {
  return {
    dateKey: "2026-12-30",
    status: "todo",
    priority: "p1",
    source: "manual",
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
    ...overrides,
  };
}

describe("T-082 Pure Unit Contracts: SpaceRenameIndex, calendarCandidateScope & taskCompletion wiring", () => {
  test("extractDeviceIdFromAgentKey, parseWhereSpaceName, and SpaceRenameIndex preserve rename continuity without fabricating IDs for legacy hosts", () => {
    assert.equal(extractDeviceIdFromAgentKey("office-mac/hc:t1"), "office-mac");
    assert.equal(extractDeviceIdFromAgentKey("malformed"), undefined);
    assert.equal(parseWhereSpaceName("旧支付服务 / 终端1"), "旧支付服务");
    assert.equal(parseWhereSpaceName("单层空间"), "单层空间");

    const index = createSpaceRenameIndex();
    const officeBefore = mkLiveAgent({
      key: "office-mac/hc:t1",
      deviceId: "office-mac",
      where: "旧支付服务 / 终端1",
      spaceId: "sp_pay_01",
      tabId: "tb_1",
      updatedAt: BASE_NOW,
    });
    const legacyAgent = mkLiveAgent({
      key: "legacy-mac/hc:t1",
      deviceId: "legacy-mac",
      where: "旧工具 / 窗1",
      updatedAt: BASE_NOW,
    });
    recordSpaceIdentitySnapshot(index, [officeBefore, legacyAgent], BASE_NOW);
    assert.equal(index.spacesByStableKey.size, 1, "must never fabricate spaceId for legacy host without spaceId");

    const officeAfter = { ...officeBefore, where: "清结算中心 / 终端1", updatedAt: BASE_NOW + 60_000 };
    const legacyRenamed = { ...legacyAgent, where: "新工具 / 窗1", updatedAt: BASE_NOW + 60_000 };
    recordSpaceIdentitySnapshot(index, [officeAfter, legacyRenamed], BASE_NOW + 60_000);

    assert.deepEqual(resolveSpaceAliasNames(officeAfter, index), ["清结算中心", "旧支付服务"]);
    assert.deepEqual(resolveSpaceAliasNames(legacyRenamed, index), ["新工具", "旧工具"]);
  });

  test("taskCompletion gates Tier-1, Tier-3, Tier-4, and Layer-2 against cross-device same-name auto-strike while preserving post-rename match", async () => {
    const index = createSpaceRenameIndex();
    const officeAgent = mkLiveAgent({
      key: "office-mac/hc:t1",
      deviceId: "office-mac",
      where: "VOD开发 / 主窗口",
      spaceId: "sp_office_vod",
      sessionKey: "codex:office-1",
    });
    const homeAgent = mkLiveAgent({
      key: "home-mac/hc:t9",
      deviceId: "home-mac",
      where: "VOD开发 / 终端九",
      spaceId: "sp_home_vod",
      sessionKey: "codex:home-9",
    });
    const liveAgents = [officeAgent, homeAgent];
    recordSpaceIdentitySnapshot(index, liveAgents, BASE_NOW);

    const officePinned = mkTask({
      id: "t-office-pinned",
      title: "T42 修复播放器音频卡顿",
      spaceKey: "VOD开发",
      assigneeAgentKey: "office-mac/hc:t1",
    });
    const officeNoCode = mkTask({
      id: "t-office-nocode",
      title: "优化音频预热队列与缓冲架构",
      spaceKey: "VOD开发",
      assigneeAgentKey: "office-mac/hc:t1",
    });
    const ambiguousLegacy = mkTask({
      id: "t-ambiguous-bare",
      title: "补齐播放器弱网重连单测",
      spaceKey: "VOD开发",
    });

    const candidates = findCandidateOpenTasksForAgent([officePinned, officeNoCode, ambiguousLegacy], {
      agentKey: homeAgent.key,
      deviceId: homeAgent.deviceId,
      spaceId: homeAgent.spaceId,
      spaceName: "VOD开发",
      liveAgents,
      identityIndex: index,
      saidText: "T42 修复播放器音频卡顿、补齐播放器弱网重连单测均已完成",
    });
    assert.deepEqual(candidates, []);

    const tier134 = matchOpenTasksForAgentCompletion([officePinned, officeNoCode, ambiguousLegacy], {
      verdict: "ok",
      agentKey: homeAgent.key,
      deviceId: homeAgent.deviceId,
      spaceId: homeAgent.spaceId,
      spaceName: "VOD开发",
      liveAgents,
      identityIndex: index,
      saidText: "T42 修复播放器音频卡顿、补齐播放器弱网重连单测已完成并测试通过",
      explicitDoneTaskIds: ["t-office-pinned", "t-ambiguous-bare"],
    });
    assert.deepEqual(tier134, []);

    let judgeCalls = 0;
    const stubLlm: Llm = async () => {
      judgeCalls += 1;
      return {
        model: "stub",
        stopReason: "end_turn",
        content: [{ type: "text", text: JSON.stringify({ matches: [{ taskId: "t-office-nocode", confidence: 0.95, reason: "完成" }] }) }],
      };
    };
    const l2 = await judgeTaskCompletionsWithLlm(stubLlm, [officeNoCode], {
      verdict: "ok",
      agentKey: homeAgent.key,
      deviceId: homeAgent.deviceId,
      spaceId: homeAgent.spaceId,
      spaceName: "VOD开发",
      liveAgents,
      identityIndex: index,
      saidText: "已完成音频缓冲架构重构并通过全部测试。",
    });
    assert.deepEqual(l2, []);
    assert.equal(judgeCalls, 0);
  });

  test("renamed space passes scope + passesProjectFence via stable spaceId/aliases while different spaceId and session-switched terminals are excluded", () => {
    const index = createSpaceRenameIndex();
    const before = mkLiveAgent({
      key: "office-mac/hc:t1",
      deviceId: "office-mac",
      where: "旧支付服务 / 终端1",
      spaceId: "sp_pay_01",
      sessionKey: "codex:pay-1",
    });
    recordSpaceIdentitySnapshot(index, [before], BASE_NOW);
    const after = { ...before, where: "清结算中心 / 终端1", updatedAt: BASE_NOW + 30_000 };
    const sibling = mkLiveAgent({
      key: "office-mac/hc:t2",
      deviceId: "office-mac",
      where: "运营后台 / 终端2",
      spaceId: "sp_ops_02",
      sessionKey: "codex:ops-2",
    });
    recordSpaceIdentitySnapshot(index, [after, sibling], BASE_NOW + 30_000);

    const task = mkTask({ id: "t-pay", title: "修复手续费结算精度", spaceKey: "旧支付服务" });
    const hints = new Map<string, TaskSpaceIdentityHint>([["t-pay", { deviceId: "office-mac", spaceId: "sp_pay_01" }]]);

    const scopeAfter = scopeOpenCalendarTasksForAgent(
      [task],
      { agentKey: after.key, deviceId: after.deviceId, spaceId: after.spaceId, where: after.where },
      { liveAgents: [after, sibling], identityIndex: index, taskIdentityHints: hints },
    );
    assert.deepEqual(scopeAfter.decisions.map((d) => [d.eligible, d.reason, d.requiresCompletionEvidence]), [
      [true, "stable_space_id_match", true],
    ]);

    const scopeSibling = scopeOpenCalendarTasksForAgent(
      [task],
      { agentKey: sibling.key, deviceId: sibling.deviceId, spaceId: sibling.spaceId, where: sibling.where },
      { liveAgents: [after, sibling], identityIndex: index, taskIdentityHints: hints },
    );
    assert.deepEqual(scopeSibling.decisions.map((d) => [d.eligible, d.reason]), [[false, "other_space_id"]]);

    // Genuine completion after rename passes Layer-1 with spaceAliases while non-ok verdict stays empty.
    const aliases = resolveSpaceAliasNames(after, index);
    const hit = matchOpenTasksForAgentCompletion([task], {
      verdict: "ok",
      agentKey: after.key,
      deviceId: after.deviceId,
      spaceId: after.spaceId,
      spaceName: "清结算中心",
      spaceAliases: aliases,
      liveAgents: [after, sibling],
      identityIndex: index,
      saidText: "已修复手续费结算精度并跑通回归测试。",
    });
    assert.deepEqual(hit.map((h) => h.task.id), ["t-pay"]);

    const notDoneOnStop = matchOpenTasksForAgentCompletion([task], {
      verdict: "stopped",
      agentKey: after.key,
      deviceId: after.deviceId,
      spaceId: after.spaceId,
      spaceName: "清结算中心",
      spaceAliases: aliases,
      liveAgents: [after, sibling],
      identityIndex: index,
      saidText: "已修复手续费结算精度并跑通回归测试。",
    });
    assert.deepEqual(notDoneOnStop, []);
  });
});
