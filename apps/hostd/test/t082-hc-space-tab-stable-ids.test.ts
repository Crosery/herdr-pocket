import assert from "node:assert/strict";
import test from "node:test";
import { HcAdapter, type AppNames, type HcTerminal } from "../src/hc.ts";
import { HC_STALE_CLOSED_GRACE_MS, extractHcSpaceIdentity } from "../src/hcSpaceIdentity.ts";

const BASE_TS = 1_767_000_000_000;

function makeTerminal(overrides: Partial<HcTerminal> = {}): HcTerminal {
  return {
    address: "t10",
    state: "live",
    argv: ["codex"],
    cwd: "/workspace/demo",
    status: { app: "codex", state: "idle" },
    status_ms: BASE_TS,
    created_ms: BASE_TS - HC_STALE_CLOSED_GRACE_MS * 4,
    turn: 1,
    labels: {},
    ...overrides,
  };
}

function makeAppNames(entries: Array<{ address: string; spaceId: string; spaceName: string; tabId?: string; tabName?: string }>): AppNames {
  const spaces = new Map<string, string>();
  const tabs = new Map<string, string>();
  const terminals = new Map<string, { spaceId: string; spaceName: string; tabId?: string; tabName?: string }>();
  for (const e of entries) {
    spaces.set(e.spaceId, e.spaceName);
    if (e.tabId && e.tabName) tabs.set(e.tabId, e.tabName);
    terminals.set(e.address, {
      spaceId: e.spaceId,
      spaceName: e.spaceName,
      ...(e.tabId ? { tabId: e.tabId } : {}),
      ...(e.tabName ? { tabName: e.tabName } : {}),
    });
  }
  return { spaces, tabs, terminals };
}

test("T-082: HcAdapter.toAgent emits authoritative spaceId/tabId from AppNames and keeps them identical across renames", () => {
  const term = makeTerminal({
    address: "t10",
    labels: { where: "旧名称 / 旧页签", "herdr.space": "sp_alpha_01", "herdr.tab": "tb_main_01" },
  });

  const beforeRename = makeAppNames([
    { address: "t10", spaceId: "sp_alpha_01", spaceName: "核心服务", tabId: "tb_main_01", tabName: "接口联调" },
  ]);
  const agentBefore = HcAdapter.toAgent(term, "office-mac", beforeRename);
  assert.equal(agentBefore.where, "核心服务 / 接口联调");
  assert.equal(agentBefore.spaceId, "sp_alpha_01");
  assert.equal(agentBefore.tabId, "tb_main_01");

  // User renames both space and tab in the desktop GUI — display `where` changes, IDs stay invariant.
  const afterRename = makeAppNames([
    { address: "t10", spaceId: "sp_alpha_01", spaceName: "核心平台重构", tabId: "tb_main_01", tabName: "发布核验" },
  ]);
  const agentAfter = HcAdapter.toAgent(term, "office-mac", afterRename);
  assert.equal(agentAfter.where, "核心平台重构 / 发布核验");
  assert.equal(agentAfter.spaceId, "sp_alpha_01");
  assert.equal(agentAfter.tabId, "tb_main_01");
});

test("T-082: never guesses spaceId or tabId from display-only `where` label when authoritative IDs are absent", () => {
  const displayOnlyTerm = makeTerminal({
    address: "t20",
    labels: { where: "VOD开发 / 终端一" },
  });

  const extracted = extractHcSpaceIdentity(displayOnlyTerm, undefined, BASE_TS);
  assert.deepEqual(extracted, {});

  const agent = HcAdapter.toAgent(displayOnlyTerm, "office-mac");
  assert.equal(agent.where, "VOD开发 / 终端一");
  assert.equal(agent.spaceId, undefined);
  assert.equal(agent.tabId, undefined);
  assert.equal("spaceId" in agent, false, "omitted spaceId must not leave undefined own-property noise");
  assert.equal("tabId" in agent, false, "omitted tabId must not leave undefined own-property noise");
});

test("T-082: falls back to authoritative herdr.space / herdr.tab labels when AppNames is unavailable or unindexed", () => {
  const labeledTerm = makeTerminal({
    address: "t30",
    labels: {
      where: "未同步展示名 / 页签",
      "herdr.space": "  sp_label_99  ",
      "herdr.tab": " tb_label_07 ",
    },
  });

  const agentNoNames = HcAdapter.toAgent(labeledTerm, "home-mac");
  assert.equal(agentNoNames.spaceId, "sp_label_99");
  assert.equal(agentNoNames.tabId, "tb_label_07");

  // Whitespace-only labels are ignored instead of emitting blank strings.
  const blankLabels = makeTerminal({
    address: "t31",
    labels: { where: "VOD开发 / 主窗口", "herdr.space": "   ", "herdr.tab": "\t" },
  });
  const agentBlank = HcAdapter.toAgent(blankLabels, "home-mac");
  assert.equal(agentBlank.spaceId, undefined);
  assert.equal(agentBlank.tabId, undefined);
});

test("T-082: moving a terminal to another space in AppNames never pairs the new spaceId with a stale herdr.tab label", () => {
  const movedTerm = makeTerminal({
    address: "t40",
    labels: { "herdr.space": "sp_old", "herdr.tab": "tb_old_stale" },
  });
  const namesMovedNoTab = makeAppNames([
    { address: "t40", spaceId: "sp_new", spaceName: "新项目" },
  ]);
  const agentMoved = HcAdapter.toAgent(movedTerm, "office-mac", namesMovedNoTab);
  assert.equal(agentMoved.spaceId, "sp_new");
  assert.equal(agentMoved.tabId, undefined, "must not borrow stale tabId from a different space");

  // When herdr.space agrees with meta.spaceId, herdr.tab remains a valid fallback if meta.tabId is omitted.
  const sameSpaceTerm = makeTerminal({
    address: "t41",
    labels: { "herdr.space": "sp_new", "herdr.tab": "tb_consistent" },
  });
  const namesSameSpace = makeAppNames([
    { address: "t41", spaceId: "sp_new", spaceName: "新项目" },
  ]);
  const agentSame = HcAdapter.toAgent(sameSpaceTerm, "office-mac", namesSameSpace);
  assert.equal(agentSame.spaceId, "sp_new");
  assert.equal(agentSame.tabId, "tb_consistent");
});

test("T-082: stale closed keep-terminal with cleared herdr.space does not leak leftover herdr.tab", () => {
  const closedTerm = makeTerminal({
    address: "t50",
    created_ms: BASE_TS - HC_STALE_CLOSED_GRACE_MS * 2,
    labels: {
      where: "已关闭旧空间 / 旧页签",
      "herdr.seen": "3",
      "herdr.tab": "tb_stale_closed",
    },
  });
  const liveNames = makeAppNames([
    { address: "t99", spaceId: "sp_live", spaceName: "在线空间", tabId: "tb_live", tabName: "主窗" },
  ]);

  assert.deepEqual(extractHcSpaceIdentity(closedTerm, liveNames, BASE_TS), {});

  // Freshly created terminal within grace window is not discarded prematurely.
  const freshTerm = makeTerminal({
    address: "t51",
    created_ms: BASE_TS - 1_000,
    labels: {
      "herdr.seen": "0",
      "herdr.tab": "tb_fresh",
    },
  });
  assert.deepEqual(extractHcSpaceIdentity(freshTerm, liveNames, BASE_TS), { tabId: "tb_fresh" });
});
