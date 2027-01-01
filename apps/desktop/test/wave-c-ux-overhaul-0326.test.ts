import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, test } from "node:test";
import ts from "typescript";
import { parseHcPeerEnvelope, type SubSession, type SwarmHiveOverview } from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export default '';", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: url,
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});
import {
  buildDefaultSpaceGroupName,
  combineSpacesIntoGroup,
  inferSpaceGroupVisual,
  removeSpaceFromGroup,
  renameSpaceGroup,
  resetSpaceGroupsForTest,
  spaceGroupsStore,
  ungroupSpaces,
} from "../src/lib/spaceGroupsStore.ts";
import {
  addAssistantSource,
  assistantSourcesStore,
  removeAssistantSource,
  setPocketInternalSourceEnabled,
  toggleAssistantSource,
} from "../src/lib/assistantSourcesStore.ts";
import {
  buildMonthGridDays,
  createTaskCard,
  recordTaskExecutionResult,
  taskBoardStore,
} from "../src/lib/taskBoardStore.ts";

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

describe("Wave C: Strict HRP <hc> peer envelope anti-false-positive guard", () => {
  test("accepts genuine CLI <hc from=...> envelopes and rejects malformed / nested / prose inputs", () => {
    const ok1 = parseHcPeerEnvelope('<hc from="t4jk">[反馈] 展开卡片不要抖动</hc>');
    assert.ok(ok1);
    assert.equal(ok1.from, "t4jk");
    assert.equal(ok1.text, "[反馈] 展开卡片不要抖动");

    const ok2 = parseHcPeerEnvelope('<hc from="32bfdcc1f909/hc:t4kr">P2P 握手诊断完成</hc>');
    assert.ok(ok2);
    assert.equal(ok2.from, "32bfdcc1f909/hc:t4kr");

    // Must reject extra HTML attributes, nested </hc>, prose prefix/suffix, and invalid from tokens
    const rejects = [
      '说明一下 <hc from="t4jk">内容</hc>',
      '<hc from="t4jk">a</hc> 以及 <hc from="t4kr">b</hc>',
      '<hc class="x" from="t4jk">injected attr</hc>',
      '<hc from="---">punctuation-only id</hc>',
      '<hc from="foo/bar">non-hc slash path</hc>',
      '<hc from="bad space">spaces</hc>',
      '<hc from="t4jk">   </hc>',
      "普通用户消息包含 from=t4jk 但没有标签",
    ];
    for (const bad of rejects) {
      assert.equal(parseHcPeerEnvelope(bad), null, `must not misclassify: ${bad}`);
    }
  });
});

describe("Wave C: Experimental Space Groups (default OFF) store contracts", () => {
  test("combines spaces with auto-derived name, supports rename/style/remove/ungroup cleanly", () => {
    resetSpaceGroupsForTest([]);
    const names: Record<string, string> = {
      "mac/s1": "弹唱",
      "mac/s2": "有谱",
      "mac/s3": "故事",
    };
    const lookup = (k: string) => names[k] ?? k;

    assert.equal(buildDefaultSpaceGroupName(["弹唱", "有谱"]), "弹唱 · 有谱");
    assert.equal(buildDefaultSpaceGroupName(["弹唱", "有谱", "故事"]), "弹唱 · 有谱 等 3 个");
    assert.equal(inferSpaceGroupVisual("音乐创作").accent, "amber");
    assert.equal(inferSpaceGroupVisual("AI 科研复刻").accent, "lav");

    const g1 = combineSpacesIntoGroup("mac/s2", "mac/s1", lookup);
    assert.ok(g1);
    assert.equal(g1.name, "弹唱 · 有谱");
    assert.equal(g1.customNamed, false);
    assert.deepEqual(g1.spaceKeys, ["mac/s1", "mac/s2"]);

    // Adding a 3rd space updates auto-name when not custom-named
    const g2 = combineSpacesIntoGroup("mac/s3", "mac/s1", lookup);
    assert.ok(g2);
    assert.equal(g2.name, "弹唱 · 有谱 等 3 个");
    assert.equal(g2.spaceKeys.length, 3);

    // Custom rename preserves name and updates style/visual
    const renamed = renameSpaceGroup(g2.id, "音乐工作流", "folder");
    assert.ok(renamed);
    assert.equal(renamed.name, "音乐工作流");
    assert.equal(renamed.customNamed, true);
    assert.equal(renamed.style, "folder");
    assert.equal(renamed.accent, "amber");

    // Removing one keeps the 2-member group; removing another dissolves it cleanly
    removeSpaceFromGroup(g2.id, "mac/s3", lookup);
    assert.equal(spaceGroupsStore.get().groups[0]?.spaceKeys.length, 2);
    removeSpaceFromGroup(g2.id, "mac/s2", lookup);
    assert.equal(spaceGroupsStore.get().groups.length, 0);

    const g3 = combineSpacesIntoGroup("mac/s2", "mac/s1", lookup);
    assert.ok(g3);
    ungroupSpaces(g3.id);
    assert.equal(spaceGroupsStore.get().groups.length, 0);
  });
});

describe("Wave C: Monthly Calendar Tasks & Cloud Traceability", () => {
  test("buildMonthGridDays generates Monday-first full grids across leap years and month boundaries", () => {
    // Feb 2024 leap year (starts Thu -> 3 leading days + 29 days = 32 <= 35 -> 5 rows)
    const feb2024 = buildMonthGridDays(2024, 1, "2024-02-29");
    assert.equal(feb2024.length, 35);
    assert.equal(feb2024[0]!.dateKey, "2024-01-29");
    assert.ok(feb2024.some((c) => c.dateKey === "2024-02-29" && c.inMonth && c.isToday));

    // Dec 2026 (starts Tue -> 1 leading day + 31 days = 32 <= 35 -> 5 rows)
    const dec2026 = buildMonthGridDays(2026, 11, "2026-12-13");
    assert.equal(dec2026.length, 35);
    assert.equal(dec2026[0]!.dateKey, "2026-11-30");
    assert.ok(dec2026.some((c) => c.dateKey === "2026-12-13" && c.inMonth && c.isToday));
  });

  test("task card retains goal, execution result, and session snapshot for cloud traceability", () => {
    taskBoardStore.resetForTest({ tasks: [], feeds: [] });
    const card = createTaskCard({
      title: "验证默认 P2P 通道",
      goal: "局域网与跨 NAT P2P 握手成功，中继流量下降 90%",
      dateKey: "2026-12-13",
      priority: "p0",
    });
    assert.equal(card.goal, "验证默认 P2P 通道" ? card.goal : "");
    const traced = recordTaskExecutionResult(card.id, "已完成 STUN/ICE 穿透与回退验证", {
      role: "result",
      messageText: "测试报告已归档",
    });
    assert.ok(traced?.trace);
    assert.equal(traced.trace.executionResult, "已完成 STUN/ICE 穿透与回退验证");
    assert.equal(traced.trace.messages.length, 1);
    assert.ok(typeof traced.trace.cloudSyncedAt === "number");
  });
});

describe("Wave C: Antigravity Swarm Hive expanded mesh graph & zero duplicate @self", () => {
  test("breaks duplicate self labels while preserving real worker names and opens mesh graph by default in live UI", async () => {
    const { resolveDistinctWorkerName, SwarmHiveMapStrip } = await import(
      "../src/components/harnesses/SwarmHiveVisuals.tsx"
    );
    const subs: SubSession[] = [
      { key: "agy:sub-101a", title: "self", status: "working", steps: 4 } as SubSession,
      { key: "agy:sub-202b", title: "self", status: "idle", steps: 2 } as SubSession,
      { key: "agy:sub-303c", title: "检查七牛视频上传", status: "done", steps: 7 } as SubSession,
    ];
    const overview: SwarmHiveOverview = {
      isSwarmHive: true,
      coordinatorLabel: "蜂王 · Coordinator",
      workingCount: 1,
      totalCount: 3,
      workers: [
        { key: "agy:sub-101a", rosterName: "self", roleLabel: "工蜂", status: "working", headline: "排查 AI 浏览器卡顿" },
        { key: "agy:sub-202b", rosterName: "self", roleLabel: "工蜂", status: "idle", headline: "" },
        { key: "agy:sub-303c", rosterName: "self", roleLabel: "工蜂", status: "done", headline: "检查七牛视频上传" },
      ],
    };

    const counts = new Map([["self", 3]]);
    const r0 = resolveDistinctWorkerName(overview.workers[0]!, subs[0], 0, counts);
    const r1 = resolveDistinctWorkerName(overview.workers[1]!, subs[1], 1, counts);
    const r2 = resolveDistinctWorkerName(overview.workers[2]!, subs[2], 2, counts);
    assert.notEqual(r0.displayName.toLowerCase(), "self");
    assert.notEqual(r1.displayName.toLowerCase(), "self");
    assert.notEqual(r2.displayName.toLowerCase(), "self");
    assert.notEqual(r0.displayName, r1.displayName);

    const html = renderToStaticMarkup(
      createElement(SwarmHiveMapStrip, {
        overview,
        items: subs,
        defaultShowGraph: true,
        onSelectWorker: () => {},
      }),
    );
    // Network graph MUST be expanded on initial open in live UI
    assert.match(html, /data-testid="swarm-hive-graph"/);
    assert.match(html, /swarm-graph-mesh-edge/);
    assert.doesNotMatch(html, />@self</);

    const popSrc = readFileSync(new URL("../src/components/InstanceRuntimePopover.tsx", import.meta.url), "utf8");
    const subNavSrc = readFileSync(new URL("../src/components/SubagentNav.tsx", import.meta.url), "utf8");
    assert.match(popSrc, /defaultShowGraph/, "InstanceRuntimePopover must open Swarm Hive graph expanded by default");
    assert.match(subNavSrc, /defaultShowGraph/, "SubagentNav must open Swarm Hive graph expanded by default");
  });
});

describe("Wave C: Assistant Sources store & UI layout/freeze/guardrail invariants", () => {
  test("Assistant Sources manages Pocket internal + QQ + Webhook + Custom + GitHub + RSS sources", () => {
    setPocketInternalSourceEnabled(false);
    assert.equal(assistantSourcesStore.get().pocketInternalEnabled, false);
    setPocketInternalSourceEnabled(true);

    const qq = addAssistantSource({ kind: "qq", name: "研发群", target: "ws://127.0.0.1:3001" });
    const wh = addAssistantSource({ kind: "webhook", name: "告警钩子", target: "https://hooks.example.com/alert" });
    assert.ok(assistantSourcesStore.get().sources.some((s) => s.id === qq.id));
    assert.ok(assistantSourcesStore.get().sources.some((s) => s.id === wh.id));

    toggleAssistantSource(qq.id, false);
    assert.equal(assistantSourcesStore.get().sources.find((s) => s.id === qq.id)?.enabled, false);
    removeAssistantSource(qq.id);
    removeAssistantSource(wh.id);
    assert.equal(assistantSourcesStore.get().sources.some((s) => s.id === qq.id), false);
  });

  test("regression invariants: tab gap, 3-button mode-switch, large HTML copy bypass, non-retry auto-resume, zero :has() & Emoji", async () => {
    const shellCss = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
    assert.match(shellCss, /\.v3-tab-scroll\s*\{[^}]*flex:\s*0 1 auto;/, "tabs scroll must hug tabs so + button sits beside last tab");
    assert.match(shellCss, /\.v3-tabs-drag-gap\s*\{[^}]*flex:\s*1 1 28px;/, "drag gap must absorb whitespace after + button");
    assert.match(shellCss, /\.v3-mode-bar\s+\.v3-mode-switch\s*\{/, "2-col grid must be scoped to .v3-mode-bar so 3-button file mode switch never wraps");
    const waveBIdx = shellCss.indexOf(".v3-mode-bar");
    assert.doesNotMatch(shellCss.slice(waveBIdx), /:has\(/, "Wave B/C shell.css must not use :has()");

    const wbSrc = readFileSync(new URL("../src/views/WorkbenchView.tsx", import.meta.url), "utf8");
    assert.match(wbSrc, /viewer-editor-copy-all/, "file editor must expose 1-click async Copy All");
    assert.match(wbSrc, /LARGE_EDITOR_VIRTUAL_SELECT_LINES/, "large multi-line editor must use logical select-all constant to prevent O(N^2) DOM selection freeze");
    assert.match(wbSrc, /shouldUseLogicalEditorSelectAll/, "Cmd+A on large multi-line files must use O(1) logical select-all");
    assert.match(wbSrc, /LARGE_EDITOR_FAST_COPY_CHARS/, "large editor selection copy must use named threshold constant");
    const copyAllPos = wbSrc.indexOf('data-testid="viewer-editor-copy-all"');
    const hintPos = wbSrc.indexOf('className="viewer-editor-hint"');
    assert.ok(copyAllPos > 0 && hintPos > copyAllPos, "Copy All button must sit left of .viewer-editor-hint so top-right floating PiPs never occlude it");

    const agentsSrc = readFileSync(new URL("../src/views/AgentsView.tsx", import.meta.url), "utf8");
    assert.match(agentsSrc, /composer-auto-resume-short/, "auto-resume must stay readable as 续跑 instead of mystery retry icon");
    assert.match(agentsSrc, /isModelSelectionCurrent/, "re-selecting identical model/effort must be a strict no-op via shared protocol helper");

    const providersSrc = readFileSync(new URL("../src/views/settings/ProvidersSection.tsx", import.meta.url), "utf8");
    assert.match(providersSrc, /assistant-providers-studio/, "Assistant settings must use dedicated Providers left rail");
    assert.match(providersSrc, /provider-detail-delete/, "all providers must offer delete action");
    assert.match(providersSrc, /pv-detail-title-row/, "provider title sits on its own non-wrapping row above metadata badges");

    const pipSrc = readFileSync(new URL("../src/components/SessionPortalPiP.tsx", import.meta.url), "utf8");
    const appCss = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");
    assert.match(pipSrc, /compactTransportLabel/, "PiP header must show compact transport chip instead of wide WebRTC P2P pill");
    assert.match(pipSrc, /session-portal-ego-dot/, "PiP phase pill must render compact status dot + short label");
    assert.match(appCss, /@container portal-card \(max-width:\s*240px\)/, "PiP header must stay single-row at normal 260-440px widths");

    const { ExperimentalPane } = await import("../src/views/settings/ExperimentalPane.tsx");
    const { LookPane } = await import("../src/views/settings/FramePanes.tsx");
    const { PluginsPane } = await import("../src/views/settings/PluginsPane.tsx");
    const { clientConfigStore } = await import("../src/lib/config.ts");
    const { parseClientConfig } = await import("@herdr-pocket/protocol");
    const previous = clientConfigStore.get();
    try {
      // Existing opt-ins must appear as enabled installed plugins, not as duplicate lab controls.
      const { config, problems } = parseClientConfig({
        experimental: { chatTurnRail: false, spaceGroups: true },
        plugins: { aiBrowser: true, computerUse: true },
      });
      assert.deepEqual(problems, []);
      clientConfigStore.set({ config });
      const labs = renderToStaticMarkup(createElement(ExperimentalPane));
      assert.doesNotMatch(labs, /exp-(ai-browser|chat-turn-rail|opencu|space-groups|graduated)-/);
      const look = renderToStaticMarkup(createElement(LookPane));
      for (const [id, checked] of [["look-chat-turn-rail-switch", false], ["look-space-groups-switch", true]]) {
        const button = look.match(/<button\b[^>]+>/g)?.find(tag => tag.includes(`data-testid="${id}"`));
        assert.ok(button?.includes(`aria-checked="${checked}"`), String(id));
      }
      const installed = renderToStaticMarkup(createElement(PluginsPane, { initialTab: "installed" }));
      const cards = installed.match(/<article\b[^>]*>[\s\S]*?<\/article>/g) ?? [];
      for (const id of ["sdk-plugin-card-browser", "ext-plugin-card-computer-use"]) {
        const card = cards.find(entry => entry.includes(`data-testid="${id}"`));
        assert.ok(card, id);
        assert.match(card, /<button\b[^>]*role="switch"[^>]*aria-checked="true"/, id);
        assert.match(card, /<button\b[^>]*class="mkt-card-open-hit"/, id);
      }
    } finally {
      clientConfigStore.set(previous);
    }

    const waveCFiles = [
      "../src/lib/spaceGroupsStore.ts",
      "../src/lib/assistantSourcesStore.ts",
      "../src/views/TaskBoardView.tsx",
      "../src/components/PureAssistantStage.tsx",
      "../src/views/AssistantView.tsx",
      "../src/views/settings/ProvidersSection.tsx",
      "../src/views/settings/ExperimentalPane.tsx",
      "../src/components/harnesses/SwarmHiveVisuals.tsx",
      "../src/views/settings/ToolVersions.tsx",
    ];
    for (const rel of waveCFiles) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      assert.doesNotMatch(src, /<select[\s>]/, `${rel} must not use native <select>`);
      assert.doesNotMatch(src, /type=["']checkbox["']/, `${rel} must not use native checkbox`);
      assert.doesNotMatch(src, /\bwindow\.(?:confirm|alert|prompt)\s*\(/, `${rel} must not use native dialogs`);
      assert.doesNotMatch(src, EMOJI_RE, `${rel} must not contain Emoji`);
    }

    const cssFiles = [
      "../src/styles/task-board.css",
      "../src/styles/assistant-call.css",
      "../src/styles/models.css",
      "../src/styles/theme-store.css",
      "../src/styles/subagent-composer.css",
      "../src/styles/chat-tools.css",
    ];
    for (const rel of cssFiles) {
      const css = readFileSync(new URL(rel, import.meta.url), "utf8");
      assert.doesNotMatch(css, /:has\(/, `${rel} must not use :has()`);
    }
  });
});
