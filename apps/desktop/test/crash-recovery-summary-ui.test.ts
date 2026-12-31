import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { CrashRecoverySummary } from "@herdr-pocket/protocol";
import { runRendererProbe } from "./_v0347Renderer.mjs";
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

  it("real Headless Chrome UI acceptance: CrashRecoverySummaryStrip renders with zero clipping, zero occlusion, and working Jump/Wake buttons across Wide/Narrow × Light/Dark", async (t) => {
    const entry = `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import "/src/styles/tokens.css";
      import "/src/styles/app.css";
      import "/src/styles/session-recovery.css";
      import { CrashRecoverySummaryStrip } from "/src/components/CrashRecoverySummaryStrip.tsx";

      const summary = {
        totalPreCrash: 3,
        autoResumedCount: 1,
        restoredIdleCount: 1,
        failedCount: 1,
        pendingCount: 0,
        pendingRecovery: false,
        entries: [
          {
            id: "term:t_fail",
            address: "t_fail",
            hostId: "h1",
            hostName: "Workstation",
            harness: "claude",
            title: "Build Verification Worker",
            lastTaskSummary: "Run integration gate and report status",
            cwd: "/workspace/demo/apps/hostd",
            preCrashState: "working",
            autoResumeEligible: true,
            outcome: "failed",
            reason: "no_resume_argv",
            lastSeenAt: Date.now() - 60_000,
            updatedAt: Date.now(),
            canResume: true,
          },
          {
            id: "term:t_swarm",
            address: "t_swarm",
            hostId: "h1",
            hostName: "Workstation",
            harness: "antigravity",
            label: "Release Lead",
            lastTaskSummary: "Coordinate release checks across workers",
            cwd: "/workspace/demo",
            preCrashState: "swarm",
            activeSwarm: true,
            autoResumeEligible: true,
            outcome: "auto_resumed",
            continued: true,
            agentKey: "h1/hc:t_swarm",
            lastSeenAt: Date.now() - 30_000,
            updatedAt: Date.now(),
            canResume: true,
          },
          {
            id: "term:t_idle",
            address: "t_idle",
            hostId: "h1",
            hostName: "Workstation",
            harness: "codex",
            title: "Docs Scratch",
            cwd: "/workspace/demo/docs",
            preCrashState: "idle",
            autoResumeEligible: false,
            outcome: "restored_idle",
            agentKey: "h1/hc:t_idle",
            lastSeenAt: Date.now() - 120_000,
            updatedAt: Date.now(),
            canResume: true,
          },
        ],
      };

      const calls = { jumped: [], woken: [] };
      const host = document.getElementById("test");
      host.style.padding = "16px";
      host.style.boxSizing = "border-box";
      const wrap = document.createElement("div");
      wrap.style.width = "640px";
      wrap.style.maxWidth = "100%";
      host.appendChild(wrap);

      const root = createRoot(wrap);
      root.render(
        React.createElement(CrashRecoverySummaryStrip, {
          summary,
          multiHost: true,
          busyKey: null,
          onJumpToLive: (agentKey) => calls.jumped.push(agentKey),
          onManualWake: (item) => calls.woken.push(item.id),
        }),
      );

      window.run = async (theme) => {
        document.documentElement.dataset.theme = theme;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const strip = document.querySelector('[data-testid="srec-crash-recovery-strip"]');
        if (!strip) return { error: "missing strip" };
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const sr = strip.getBoundingClientRect();
        const buttons = [...strip.querySelectorAll("button")];
        const btnReport = buttons.map((btn) => {
          const r = btn.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const hit = document.elementFromPoint(cx, cy);
          return {
            text: (btn.textContent || "").trim(),
            width: Math.round(r.width),
            height: Math.round(r.height),
            inBounds: r.left >= 0 && r.top >= 0 && r.right <= vw && r.bottom <= vh,
            hitSelf: Boolean(hit && (hit === btn || btn.contains(hit))),
          };
        });
        return {
          theme,
          vw,
          vh,
          stripInBounds: sr.left >= 0 && sr.top >= 0 && sr.right <= vw && sr.bottom <= vh && sr.width > 100 && sr.height > 60,
          btnReport,
        };
      };

      window.triggerClicks = async () => {
        const strip = document.querySelector('[data-testid="srec-crash-recovery-strip"]');
        const buttons = [...strip.querySelectorAll("button")];
        const wakeBtn = buttons.find((b) => (b.textContent || "").includes("一键补唤"));
        const jumpBtn = buttons.find((b) => (b.textContent || "").includes("直达"));
        wakeBtn?.click();
        jumpBtn?.click();
        await new Promise((r) => requestAnimationFrame(r));
        return calls;
      };
    `;

    await runRendererProbe(
      t,
      { entry, entries: ["src/components/CrashRecoverySummaryStrip.tsx"] },
      async (page) => {
        for (const [vw, vh] of [[1440, 900], [1024, 720]] as const) {
          await page.setViewport(vw, vh);
          for (const theme of ["light", "dark"] as const) {
            const rep = await page.evalJson(`window.run(${JSON.stringify(theme)})`);
            assert.equal(rep.error, undefined);
            assert.equal(rep.stripInBounds, true, `strip out of bounds at ${vw}x${vh} ${theme}: ${JSON.stringify(rep)}`);
            assert.equal(rep.btnReport.length, 3, `expected 3 action buttons at ${vw}x${vh} ${theme}`);
            for (const btn of rep.btnReport) {
              assert.equal(btn.inBounds, true, `button clipped (${btn.text}) at ${vw}x${vh} ${theme}`);
              assert.equal(btn.hitSelf, true, `button occluded (${btn.text}) at ${vw}x${vh} ${theme}`);
              assert.ok(btn.width >= 32 && btn.height >= 20, `button collapsed (${btn.text})`);
            }
          }
        }
        const clicks = await page.evalJson("window.triggerClicks()");
        assert.deepEqual(clicks.woken, ["term:t_fail"]);
        assert.deepEqual(clicks.jumped, ["h1/hc:t_swarm"]);
      },
    );
  });
});
