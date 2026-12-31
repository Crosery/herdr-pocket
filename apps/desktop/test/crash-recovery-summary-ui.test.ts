import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { CrashRecoverySummary } from "@herdr-pocket/protocol";
import {
  aggregateCrashRecoverySummaries,
  formatCrashActivityBadge,
  formatCrashWakeOutcomeBadge,
} from "../src/lib/autoResume.ts";
import { selectCrashRecoveryKey, type RestoreCacheState } from "../src/lib/recoveryFilter.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { CrashRecoverySummaryStrip } = await import("../src/components/CrashRecoverySummaryStrip.tsx");

describe("Desktop crash-recovery ledger selectors, badges, and real rendered strip", () => {
  it("formats all pre-crash activity states and wake outcomes cleanly without emoji", () => {
    assert.equal(formatCrashActivityBadge("working").label, "重启前运行中");
    assert.equal(formatCrashActivityBadge("swarm").label, "协作群运行中");
    assert.equal(formatCrashActivityBadge("waiting").label, "重启前排队中");
    assert.equal(formatCrashActivityBadge("needs_user").label, "重启前待确认");
    assert.equal(formatCrashActivityBadge("done").label, "重启前已完成");
    assert.equal(formatCrashActivityBadge("idle").label, "重启前空闲");

    assert.equal(formatCrashWakeOutcomeBadge("auto_resumed", true).label, "已自动续跑");
    assert.equal(formatCrashWakeOutcomeBadge("auto_resumed", false).label, "已自动唤醒");
    assert.equal(formatCrashWakeOutcomeBadge("restored_idle").label, "已恢复待命");
    assert.equal(formatCrashWakeOutcomeBadge("failed").label, "续跑失败");
    assert.equal(formatCrashWakeOutcomeBadge("pending").label, "待补唤");
  });

  it("aggregates online host crashRecovery summaries with deterministic priority ordering and renders real CrashRecoverySummaryStrip", () => {
    const h1Summary: CrashRecoverySummary = {
      bootId: "boot-2",
      previousBootId: "boot-1",
      pendingRecovery: false,
      autoResumeAfterCrash: true,
      totalPreCrash: 3,
      autoResumedCount: 1,
      restoredIdleCount: 1,
      failedCount: 1,
      pendingCount: 0,
      updatedAt: 2000,
      entries: [
        {
          id: "term:t_idle",
          address: "t_idle",
          harness: "codex",
          title: "Scratch",
          preCrashState: "idle",
          autoResumeEligible: false,
          outcome: "restored_idle",
          agentKey: "h1/hc:t_idle",
          lastSeenAt: 1900,
          updatedAt: 2000,
          canResume: true,
        },
        {
          id: "term:t_swarm",
          address: "t_swarm",
          harness: "antigravity",
          label: "Release Lead",
          lastTaskSummary: "Ship beta build",
          cwd: "/workspace/demo",
          preCrashState: "swarm",
          activeSwarm: true,
          autoResumeEligible: true,
          outcome: "auto_resumed",
          continued: true,
          agentKey: "h1/hc:t_swarm",
          lastSeenAt: 1950,
          updatedAt: 2000,
          canResume: true,
        },
        {
          id: "term:t_fail",
          address: "t_fail",
          harness: "claude",
          title: "Broken CLI",
          cwd: "/workspace/demo",
          preCrashState: "working",
          autoResumeEligible: true,
          outcome: "failed",
          reason: "no_resume_argv",
          lastSeenAt: 1800,
          updatedAt: 2000,
          canResume: true,
        },
      ],
    };

    const offlineSummary: CrashRecoverySummary = {
      bootId: "boot-9",
      pendingRecovery: true,
      autoResumeAfterCrash: true,
      totalPreCrash: 1,
      autoResumedCount: 0,
      restoredIdleCount: 0,
      failedCount: 0,
      pendingCount: 1,
      updatedAt: 1500,
      entries: [
        {
          id: "term:t_off",
          address: "t_off",
          harness: "pi",
          preCrashState: "working",
          autoResumeEligible: true,
          outcome: "pending",
          lastSeenAt: 1500,
          updatedAt: 1500,
          canResume: true,
        },
      ],
    };

    const cache: RestoreCacheState = {
      updatedAt: 2000,
      byHost: {
        h1: { autoResume: true, unifloReady: true, trackedLostCount: 1, crashRecovery: h1Summary, items: [] },
        h2: { autoResume: true, unifloReady: true, trackedLostCount: 1, crashRecovery: offlineSummary, items: [] },
      },
    };

    const agg = aggregateCrashRecoverySummaries(
      cache.byHost,
      new Map([["h1", "Workstation"], ["h2", "Offline Box"]]),
      new Set(["h1"]),
    );

    assert.equal(agg.totalPreCrash, 3);
    assert.equal(agg.autoResumedCount, 1);
    assert.equal(agg.restoredIdleCount, 1);
    assert.equal(agg.failedCount, 1);
    assert.equal(agg.pendingCount, 0);
    // Ordering: failed -> auto_resumed -> restored_idle
    assert.deepEqual(agg.entries.map((e) => e.id), ["term:t_fail", "term:t_swarm", "term:t_idle"]);
    assert.equal(agg.entries[1]?.hostName, "Workstation");
    assert.equal(selectCrashRecoveryKey(cache), "h1\u00021:1:1:0:0\u0001h2\u00020:0:0:1:1");

    // Real React SSR render verification (zero source-grep shortcuts)
    const html = renderToStaticMarkup(
      createElement(CrashRecoverySummaryStrip, {
        summary: agg,
        multiHost: true,
        busyKey: null,
        onJumpToLive: () => {},
        onManualWake: () => {},
      }),
    );
    assert.match(html, /上次重启\/崩溃前会话台账/);
    assert.match(html, /已自动续跑/);
    assert.match(html, /协作群运行中/);
    assert.match(html, /Release Lead/);
    assert.match(html, /Ship beta build/);
    assert.match(html, /续跑失败/);
    assert.match(html, /一键补唤/);
    assert.match(html, /直达/);
    assert.doesNotMatch(html, /<select\b|type="checkbox"/);

    // Frozen pending-recovery state with empty entries still renders informative freeze notice
    const pendingHtml = renderToStaticMarkup(
      createElement(CrashRecoverySummaryStrip, {
        summary: {
          totalPreCrash: 0,
          autoResumedCount: 0,
          restoredIdleCount: 0,
          failedCount: 0,
          pendingCount: 0,
          pendingRecovery: true,
          entries: [],
        },
        multiHost: false,
        busyKey: null,
        onJumpToLive: () => {},
        onManualWake: () => {},
      }),
    );
    assert.match(pendingHtml, /已冻结重启前运行快照/);
  });
});
