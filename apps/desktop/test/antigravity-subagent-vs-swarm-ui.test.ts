import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { buildSwarmHiveOverview, type Agent, type SubSession } from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { InstanceRuntimePopoverContent } = await import("../src/components/InstanceRuntimePopover.tsx");
const { SidebarSwarmTree } = await import("../src/components/harnesses/SwarmHiveVisuals.tsx");
const { resolveSubagentTarget } = await import("../src/components/SubagentNav.tsx");

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function makeAgent(overrides?: Partial<Agent>): Agent {
  return {
    key: "dev-1/hc:agy-1",
    deviceId: "dev-1",
    source: "hc",
    localId: "agy-1",
    harness: "antigravity",
    title: "Antigravity Workspace",
    status: "working",
    isShell: false,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeSub(overrides: Partial<SubSession> & { key: string }): SubSession {
  return {
    parent: "antigravity:root-1",
    harness: "antigravity",
    status: "idle",
    updatedAt: 1_700_000_000_000,
    children: 0,
    ...overrides,
  };
}

function commonRuntimeProps(agent: Agent, subs: SubSession[]) {
  return {
    agent,
    activeTab: "subs" as const,
    onSelectTab: () => {},
    onRefreshActiveTab: () => {},
    refreshing: false,
    ports: [],
    portsLoading: false,
    portsUnsupported: false,
    portQuery: "",
    onPortQueryChange: () => {},
    portProtocolFilter: "all" as const,
    onPortProtocolFilterChange: () => {},
    cwdGroupOpen: true,
    onToggleCwdGroup: () => {},
    isLocalHost: true,
    portOpenUi: { openingPort: null, statusText: null },
    stoppingPort: null,
    onOpenPreview: () => {},
    onCopyUrl: () => {},
    onStopPort: () => {},
    processes: [],
    procQuery: "",
    onProcQueryChange: () => {},
    runtimeLoading: false,
    runtimeUnsupported: false,
    todoList: null,
    todoFilter: "all" as const,
    onTodoFilterChange: () => {},
    subs,
    filteredSubs: subs,
    subTotalCount: subs.length,
    workingCount: subs.filter((s) => s.status === "working").length,
    subsLoading: false,
    showSubsTab: true,
    subQuery: "",
    onSubQueryChange: () => {},
    onlyWorking: false,
    onToggleOnlyWorking: () => {},
    expanded: new Set<string>(),
    childrenMap: {},
    loadingMap: {},
    now: 1_700_000_005_000,
    onToggleBranch: () => {},
    onSelectSub: () => {},
    onOpenAside: () => {},
    closeMenu: () => {},
  };
}

describe("Desktop UI: Antigravity Subagent vs Swarm Worker rendering & routing", () => {
  test("pure invoke_subagent Antigravity session renders as '子 Agent' tree without Swarm Hive graph or '工蜂群'", () => {
    const subs: SubSession[] = [
      makeSub({ key: "antigravity:s1", title: "self", kind: "subagent", preview: "检查编译日志", status: "working" }),
      makeSub({ key: "antigravity:s2", title: "research", role: "research", kind: "subagent", preview: "调研接口协议", status: "idle" }),
      makeSub({ key: "antigravity:s3", title: "coder", role: "coder", kind: "subagent", preview: "修复路由分类", status: "done" }),
      makeSub({ key: "antigravity:s4", title: "qa", role: "qa", kind: "subagent", preview: "验证回归用例", status: "idle" }),
      makeSub({ key: "antigravity:s5", title: "gift-creator", role: "Gift Designer", kind: "subagent", preview: "制作礼物贴纸", status: "working" }),
    ];
    const agent = makeAgent({ subagents: subs.length, subagentsWorking: 2, swarmWorkers: 0, swarmWorkersWorking: 0 });
    const html = renderToStaticMarkup(createElement(InstanceRuntimePopoverContent, commonRuntimeProps(agent, subs)));

    assert.match(html, /子 Agent/);
    assert.doesNotMatch(html, /工蜂群/);
    assert.doesNotMatch(html, /data-testid="swarm-hive-map"/);
    assert.doesNotMatch(html, /蜂王 · Coordinator/);
    assert.match(html, /检查编译日志/);
    assert.match(html, /调研接口协议/);
    assert.match(html, /制作礼物贴纸/);

    // Sidebar tree also renders non-@ subagent items and "子 Agent" copy
    const overview = buildSwarmHiveOverview("antigravity", subs, subs.length, { swarmWorkerCount: 0 });
    const treeHtml = renderToStaticMarkup(
      createElement(SidebarSwarmTree, {
        overview,
        items: subs,
        loading: false,
        totalCount: 9,
        onSelectWorker: () => {},
        onOpenAll: () => {},
      }),
    );
    assert.match(treeHtml, /data-testid="sidebar-subagent-row"/);
    assert.doesNotMatch(treeHtml, /data-testid="sidebar-swarm-worker"/);
    assert.doesNotMatch(treeHtml, />@research</);
    assert.match(treeHtml, /查看其余 4 个子 Agent/);
  });

  test("mixed Antigravity session renders BOTH Swarm Hive workers AND dedicated '子 Agent' section without dropping either", () => {
    const subs: SubSession[] = [
      makeSub({ key: "antigravity:sw1", title: "monitor", role: "monitor", kind: "swarm_worker", swarmRosterName: "monitor", status: "working" }),
      makeSub({ key: "antigravity:sw2", title: "ui-builder", role: "ui-builder", kind: "swarm_worker", swarmRosterName: "ui-builder", status: "idle" }),
      makeSub({ key: "antigravity:sub1", title: "research", role: "research", kind: "subagent", preview: "调研数据库索引", status: "working" }),
      makeSub({ key: "antigravity:sub2", title: "gift-creator", role: "Gift Artist", kind: "subagent", preview: "生成主题图", status: "idle" }),
    ];
    const agent = makeAgent({ subagents: 4, subagentsWorking: 2, swarmWorkers: 2, swarmWorkersWorking: 1 });
    const html = renderToStaticMarkup(createElement(InstanceRuntimePopoverContent, commonRuntimeProps(agent, subs)));

    assert.match(html, /工蜂与子 Agent/);
    assert.match(html, /data-testid="swarm-hive-map"/);
    assert.match(html, /@monitor/);
    assert.match(html, /@ui-builder/);
    assert.doesNotMatch(html, /@research/);
    assert.doesNotMatch(html, /@gift-creator/);
    assert.match(html, /data-testid="mixed-subagents-header"/);
    assert.match(html, /调研数据库索引/);
    assert.match(html, /生成主题图/);

    // Sidebar tree renders swarm workers with @ and subagents without @
    const overview = buildSwarmHiveOverview("antigravity", subs, subs.length, { swarmWorkerCount: 2 });
    const treeHtml = renderToStaticMarkup(
      createElement(SidebarSwarmTree, {
        overview,
        items: subs,
        loading: false,
        totalCount: 4,
        onSelectWorker: () => {},
        onOpenAll: () => {},
      }),
    );
    assert.match(treeHtml, /data-testid="sidebar-swarm-worker"/);
    assert.match(treeHtml, /data-testid="sidebar-subagent-row"/);
    assert.match(treeHtml, /@monitor/);
    assert.doesNotMatch(treeHtml, /@research/);
  });

  test("SubagentNav resolveSubagentTarget routes subagents to coordinator_context and true swarm workers to swarm_worker", () => {
    const coord = makeAgent();
    const regular = resolveSubagentTarget(
      coord,
      makeSub({ key: "antigravity:sub-qa", title: "qa", role: "qa", kind: "subagent" }),
    );
    assert.equal(regular.kind, "coordinator_context");
    assert.equal(regular.rosterName, null);
    assert.match(regular.pillLabel, /发给主对话/);

    const custom = resolveSubagentTarget(
      coord,
      makeSub({ key: "antigravity:sub-custom", title: "custom-auditor", kind: "subagent" }),
    );
    assert.equal(custom.kind, "coordinator_context");
    assert.equal(custom.rosterName, null);

    const swarm = resolveSubagentTarget(
      coord,
      makeSub({ key: "antigravity:sw-1", role: "Swarm Worker (foo)", title: "" }),
    );
    assert.equal(swarm.kind, "swarm_worker");
    assert.equal(swarm.rosterName, "foo");
    assert.match(swarm.pillLabel, /@foo/);
  });

  test("rendered SubagentMixedBody output obeys UI guardrails (zero Emoji, zero native controls) across pure & mixed modes", () => {
    const subs: SubSession[] = [
      makeSub({ key: "antigravity:sw1", title: "monitor", role: "monitor", kind: "swarm_worker", swarmRosterName: "monitor", status: "working" }),
      makeSub({ key: "antigravity:sub1", title: "coder", role: "coder", kind: "subagent", preview: "实现逻辑", status: "idle" }),
    ];
    const html = renderToStaticMarkup(createElement(InstanceRuntimePopoverContent, commonRuntimeProps(makeAgent({ subagents: 2, swarmWorkers: 1 }), subs)));
    assert.doesNotMatch(html, /<select[\s>]|type=["']checkbox["']/);
    assert.doesNotMatch(html, EMOJI_RE);
  });
});
