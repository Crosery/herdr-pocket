import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { configKeySpec, type HostTools, type ToolUpdateJobSnapshot } from "@herdr-pocket/protocol";
import {
  dispatchFleetUpdates,
  dismissHostUpgrade,
  fleetUpdateStore,
  hostUpgradeStore,
  resetLocalHostCoUpgradeDedup,
  type FleetUpdateEntry,
  type HostUpgradeEntry,
} from "../src/lib/hostUpgrade.ts";
import {
  computeOutdatedToolIds,
  describeFleetResult,
  describeHostGuard,
  describeHostdReceipt,
  describeHostdTerminal,
  describeToolItemResult,
  fleetPlanStore,
  hostUpgradeRefreshKey,
  recordFleetPlan,
  resolveDisplayedHostVersion,
  summarizeFleetBanner,
  summarizeFleetToast,
  summarizeJobToast,
} from "../src/views/settings/toolVersionsModel.ts";

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

afterEach(() => {
  resetLocalHostCoUpgradeDedup();
  fleetPlanStore.set(null);
  for (const id of Object.keys(hostUpgradeStore.get().byHost)) dismissHostUpgrade(id);
});

describe("ToolVersions guarded fleet UI bindings & guardrails", () => {
  test("ToolVersions.tsx wires update.autoInstall, fleetUpdateStore, dispatchFleetUpdates, manual single-target path, and obeys UI rules", () => {
    const tvSrc = readFileSync(new URL("../src/views/settings/ToolVersions.tsx", import.meta.url), "utf8");
    const modelSrc = readFileSync(new URL("../src/views/settings/toolVersionsModel.ts", import.meta.url), "utf8");
    const appCss = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");

    // 1. update.autoInstall switch with default=false in protocol and local-only/idle/non-coordinating copy.
    const spec = configKeySpec("update.autoInstall");
    assert.ok(spec, "protocol must define update.autoInstall");
    assert.equal(spec.default, false, "update.autoInstall default must stay false");
    assert.match(tvSrc, /<ConfigSwitch[\s\S]*?k="update\.autoInstall"[\s\S]*?disabled=\{!autoCheck\}/);
    assert.match(tvSrc, /仅对当前这台电脑生效/);
    assert.match(tvSrc, /不打断运行中的会话/);
    assert.match(tvSrc, /不会联动其他电脑/);

    // 2. fleetUpdateStore bindings survive tab remounts.
    assert.match(tvSrc, /fleetUpdateStore\.use\(\(s\)\s*=>\s*s\.running\)/);
    assert.match(tvSrc, /fleetUpdateStore\.use\(\(s\)\s*=>\s*s\.results\)/);

    // 3. Both batched buttons route through dispatchFleetUpdates, replacing Promise.allSettled;
    //    explicit single-component updates preserve dispatchHostToolUpdate.
    assert.equal(
      (tvSrc.match(/\bdispatchFleetUpdates\s*\(/g) ?? []).length >= 2,
      true,
      "both HostToolCard batch button and ToolVersionsSection fleet button must call dispatchFleetUpdates",
    );
    assert.doesNotMatch(tvSrc, /Promise\.allSettled/, "unbounded Promise.allSettled fan-out must be removed");
    assert.match(tvSrc, /\bdispatchHostToolUpdate\s*\(/, "explicit single-component updates must preserve dispatchHostToolUpdate");
    assert.match(tvSrc, /data-testid=\{`host-batch-update-btn-\$\{host\.id\}`\}/);
    assert.match(tvSrc, /data-testid="fleet-update-all-btn"/);
    assert.match(tvSrc, /data-testid="fleet-update-banner"/);

    // 4. Legacy capability guards + guarded host metadata rendering + post-upgrade refresh & version convergence.
    assert.match(tvSrc, /\bsupportsGuardedUpdates\s*\(/);
    assert.match(tvSrc, /host-guard-legacy-/);
    assert.match(tvSrc, /host-legacy-hint-/);
    assert.match(tvSrc, /host-guard-auto-/);
    assert.match(tvSrc, /host-guard-staged-/);
    assert.match(tvSrc, /host-guard-deferred-/);
    assert.match(tvSrc, /host-guard-receipt-/);
    assert.match(tvSrc, /host-fleet-result-/);
    assert.match(tvSrc, /hostUpgradeRefreshKey\s*\(\s*hostUpgrade\s*\)/);
    assert.match(tvSrc, /useEffect\(\(\)\s*=>\s*\{[\s\S]*?terminalRefreshKey[\s\S]*?onRefresh\(false\)/);
    assert.equal(
      (tvSrc.match(/\bresolveDisplayedHostVersion\s*\(/g) ?? []).length >= 2,
      true,
      "both HostToolCard and ToolVersionsSection must resolve displayed hostVersion across verified restarts",
    );

    // 5. Strict UI guardrails: zero Emoji, zero native controls, zero :has() in new CSS.
    for (const [label, src] of [
      ["ToolVersions.tsx", tvSrc],
      ["toolVersionsModel.ts", modelSrc],
    ] as const) {
      assert.doesNotMatch(src, EMOJI_RE, `${label} must contain zero Emoji`);
      assert.doesNotMatch(src, /<(?:select|option)\b/, `${label} must not use native <select>/<option>`);
      assert.doesNotMatch(
        src,
        /<input\b[^>]*\btype\s*=\s*["'](?:checkbox|radio|range|color|date)["']/,
        `${label} must not use native form checkboxes/radios`,
      );
      assert.doesNotMatch(src, /\bwindow\.(?:confirm|alert|prompt)\s*\(/, `${label} must not use native dialogs`);
    }

    const toolCssStart = appCss.indexOf("/* Settings › 更新:");
    const toolCssEnd = appCss.indexOf("@media (max-width: 600px)", toolCssStart);
    assert.ok(toolCssStart > 0 && toolCssEnd > toolCssStart, "expected .tool-* CSS block in app.css");
    const toolCssBlock = appCss.slice(toolCssStart, toolCssEnd);
    assert.doesNotMatch(toolCssBlock, /:has\(/, ".tool-* CSS must not use :has()");
    assert.doesNotMatch(toolCssBlock, /#(?:fff|ffffff|000|000000)\b/i, ".tool-* CSS must use design tokens, not hardcoded #fff/#000");
    assert.match(toolCssBlock, /\.tool-fleet-banner/);
    assert.match(toolCssBlock, /\.tool-guard-chip/);
    assert.match(toolCssBlock, /\.tool-status-staged/);
    assert.match(toolCssBlock, /\.tool-status-warn[\s\S]*?--warn-soft[\s\S]*?--warn-text/);
  });
});

describe("ToolVersions status, toast, and host guard view models", () => {
  test("deferred and staged states render calm amber/soft badges and are never mislabeled as up-to-date or failed", () => {
    const baseEntry: HostUpgradeEntry = {
      hostId: "h1",
      hostName: "mac-mini",
      phase: "deferred",
      message: "这台电脑正在使用，空闲后自动重试",
      startedAt: 1,
      updatedAt: 2,
      sawOffline: false,
    };
    const deferredHostd = describeHostdTerminal(baseEntry);
    assert.equal(deferredHostd.tone, "warn");
    assert.equal(deferredHostd.label, "已延后");
    assert.equal(deferredHostd.title, baseEntry.message);
    assert.doesNotMatch(deferredHostd.label, /失败|最新/);

    const doneHostd = describeHostdTerminal({ ...baseEntry, phase: "done", message: "ok" });
    assert.equal(doneHostd.tone, "ok");
    assert.equal(doneHostd.showCheck, true);

    const failedHostd = describeHostdTerminal({ ...baseEntry, phase: "failed", message: "boom" });
    assert.equal(failedHostd.tone, "err");

    const stagedItem = describeToolItemResult({
      id: "hc",
      ok: true,
      status: "staged",
      toVersion: "0.9.2",
      message: "hc v0.9.2 已暂存，下次启动生效",
    });
    assert.equal(stagedItem.tone, "staged");
    assert.match(stagedItem.label, /已暂存 v0\.9\.2/);
    assert.doesNotMatch(stagedItem.label, /最新|失败/);

    const deferredItem = describeToolItemResult({
      id: "app",
      ok: false,
      status: "deferred",
      message: "桌面端正在运行，空闲后重试",
    });
    assert.equal(deferredItem.tone, "warn");
    assert.equal(deferredItem.label, "已延后");
    assert.equal(deferredItem.title, "桌面端正在运行，空闲后重试");
    assert.doesNotMatch(deferredItem.label, /失败|最新/);

    // Job toast summaries
    const makeSnap = (completed: ToolUpdateJobSnapshot["completed"]): ToolUpdateJobSnapshot => ({
      jobId: "j1",
      running: false,
      targets: completed.map((c) => c.id),
      completed,
      tools: {},
      hostVersion: "1.0.0",
      startedAt: 1,
      finishedAt: 2,
    });

    const stagedToast = summarizeJobToast(
      makeSnap([{ id: "hc", ok: true, status: "staged", toVersion: "0.9.2", message: "hc v0.9.2 已暂存，下次启动生效" }]),
    );
    assert.deepEqual(stagedToast, { text: "hc v0.9.2 已暂存，下次启动生效", isError: false });

    const deferredToast = summarizeJobToast(
      makeSnap([{ id: "app", ok: false, status: "deferred", message: "应用繁忙，空闲后重试" }]),
    );
    assert.deepEqual(deferredToast, { text: "应用繁忙，空闲后重试", isError: false });

    const mixedToast = summarizeJobToast(
      makeSnap([
        { id: "hc", ok: true, status: "staged", toVersion: "0.9.2", message: "hc 已暂存" },
        { id: "uniflo", ok: false, status: "deferred", message: "uniflo 繁忙已推迟" },
      ]),
    );
    assert.equal(mixedToast?.isError, false);
    assert.match(mixedToast?.text ?? "", /hc 已暂存/);
    assert.match(mixedToast?.text ?? "", /uniflo 繁忙已推迟/);

    const failedToast = summarizeJobToast(
      makeSnap([
        { id: "hc", ok: true, status: "staged", toVersion: "0.9.2", message: "hc 已暂存" },
        { id: "herdr", ok: false, status: "failed", message: "checksum mismatch" },
      ]),
    );
    assert.equal(failedToast?.isError, true);
    assert.match(failedToast?.text ?? "", /checksum mismatch/);

    const upToDateToast = summarizeJobToast(
      makeSnap([{ id: "hc", ok: true, status: "up_to_date", message: "已是最新" }]),
    );
    assert.deepEqual(upToDateToast, { text: "所选组件已是最新版本", isError: false });
  });

  test("host guard projection covers legacy hosts, autoInstall, staged, deferred, all receipt statuses, and staged-aware outdatedIds", () => {
    assert.equal(describeHostGuard(undefined).supported, false);
    assert.equal(describeHostGuard({}).supported, false);

    const guardedTools: HostTools = {
      hc: "hc 0.9.1 (abc)",
      uniflo: "0.2.14",
      app: "0.4.0",
      latest: { hc: "0.9.2", uniflo: "0.2.16", app: "0.4.1", hostd: "1.1.0" },
      guard: {
        autoInstall: true,
        staged: { hc: "0.9.2", uniflo: "0.2.15" },
        deferred: ["app", "hostd"],
        hostd: { id: "rec-1", fromVersion: "1.0.0", toVersion: "1.1.0", status: "healthy" },
      },
    };
    const view = describeHostGuard(guardedTools);
    assert.equal(view.supported, true);
    assert.equal(view.autoInstall, true);
    assert.deepEqual(
      view.stagedEntries.map((e) => [e.id, e.version]),
      [
        ["hc", "0.9.2"],
        ["uniflo", "0.2.15"],
      ],
    );
    assert.deepEqual(
      view.deferredEntries.map((e) => e.id),
      ["app", "hostd"],
    );
    assert.equal(view.hostdReceipt?.tone, "ok");
    assert.match(view.hostdReceipt?.label ?? "", /1\.1\.0/);

    // hc is already staged at latest 0.9.2 -> excluded from outdatedIds;
    // uniflo is staged at 0.2.15 < latest 0.2.16 -> still included!
    const outdated = computeOutdatedToolIds(guardedTools, "1.0.0", "1.1.0");
    assert.deepEqual(outdated, ["app", "uniflo", "hostd"]);

    // Verify every HostdUpdateReceipt status renders a distinct, accurate badge.
    assert.equal(
      describeHostdReceipt({ id: "r", fromVersion: "1.0.0", toVersion: "1.1.0", status: "armed" }).tone,
      "busy",
    );
    assert.equal(
      describeHostdReceipt({ id: "r", fromVersion: "1.0.0", toVersion: "1.1.0", status: "deferred" }).tone,
      "warn",
    );
    assert.equal(
      describeHostdReceipt({ id: "r", fromVersion: "1.0.0", toVersion: "1.1.0", status: "rolled_back" }).tone,
      "err",
    );
    assert.equal(
      describeHostdReceipt({ id: "r", fromVersion: "1.0.0", toVersion: "1.1.0", status: "failed" }).tone,
      "err",
    );
    assert.equal(
      describeHostdReceipt({ id: "r", fromVersion: "1.0.0", toVersion: "1.1.0", status: "superseded" }).tone,
      "legacy",
    );
    const pendingRollback = describeHostdReceipt({
      id: "r",
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
      status: "failed",
      rollbackPending: true,
    });
    assert.equal(pendingRollback.tone, "warn");
    assert.match(pendingRollback.label, /回滚至 v1\.0\.0/);
  });

  test("post-restart hostVersion converges immediately on verified done/refresh and never trusts unconfirmed in-flight restarts", () => {
    const baseUpgrade: HostUpgradeEntry = {
      hostId: "h1",
      hostName: "mac-mini",
      phase: "restarting",
      fromVersion: "1.0.0",
      targetVersion: "2.0.0",
      message: "等待重启核验…",
      startedAt: 1,
      updatedAt: 10,
      sawOffline: false,
      guarded: true,
    };

    // In-flight phases do NOT fire terminal refresh and do NOT promote displayed hostVer from a premature relay version.
    assert.equal(hostUpgradeRefreshKey({ ...baseUpgrade, phase: "starting" }), null);
    assert.equal(hostUpgradeRefreshKey({ ...baseUpgrade, phase: "running" }), null);
    assert.equal(hostUpgradeRefreshKey(baseUpgrade), null);
    assert.equal(
      resolveDisplayedHostVersion({
        entryHostVersion: "1.0.0",
        deviceVersion: "2.0.0",
        hostUpgrade: baseUpgrade,
      }),
      "1.0.0",
      "an active guarded restart must not prematurely display an unconfirmed relay deviceVersion",
    );

    // Armed or rollbackPending hostd receipt also prevents premature promotion.
    assert.equal(
      resolveDisplayedHostVersion({
        entryHostVersion: "1.0.0",
        deviceVersion: "2.0.0",
        tools: {
          guard: {
            autoInstall: false,
            staged: {},
            deferred: [],
            hostd: { id: "r1", fromVersion: "1.0.0", toVersion: "2.0.0", status: "armed" },
          },
        },
      }),
      "1.0.0",
    );

    // Terminal transitions (`done`, `deferred`, `failed`) produce stable dedup refresh keys for `onRefresh(false)`.
    const doneUpgrade: HostUpgradeEntry = { ...baseUpgrade, phase: "done", updatedAt: 20, message: "ok" };
    assert.equal(hostUpgradeRefreshKey(doneUpgrade), "done:20");
    assert.equal(hostUpgradeRefreshKey({ ...baseUpgrade, phase: "deferred", updatedAt: 21 }), "deferred:21");
    assert.equal(hostUpgradeRefreshKey({ ...baseUpgrade, phase: "failed", updatedAt: 22 }), "failed:22");

    // Immediately upon verified `done`, hostVer reflects 2.0.0 even before host.info refresh lands -> no longer outdated!
    const verOnDone = resolveDisplayedHostVersion({
      entryHostVersion: "1.0.0",
      deviceVersion: "1.0.0",
      hostUpgrade: doneUpgrade,
    });
    assert.equal(verOnDone, "2.0.0");
    assert.deepEqual(computeOutdatedToolIds({ latest: { hostd: "2.0.0" } }, verOnDone, "2.0.0"), []);

    // After the 8s done banner clears (`hostUpgrade: undefined`), settled `deviceVersion` / `fleetResult` still prevents reverting to stale 1.0.0.
    const verAfterBannerClear = resolveDisplayedHostVersion({
      entryHostVersion: "1.0.0",
      deviceVersion: "2.0.0",
      hostUpgrade: undefined,
    });
    assert.equal(verAfterBannerClear, "2.0.0");
    assert.deepEqual(computeOutdatedToolIds({ latest: { hostd: "2.0.0" } }, verAfterBannerClear, "2.0.0"), []);

    // Verified completed fleetResult also converges hostVer to receipt.toVersion even if deviceVersion lags.
    const verFromFleet = resolveDisplayedHostVersion({
      entryHostVersion: "1.0.0",
      deviceVersion: "1.0.0",
      fleetResult: {
        hostId: "h1",
        status: "completed",
        message: "ok",
        receipt: { id: "r1", fromVersion: "1.0.0", toVersion: "2.0.0", status: "healthy" },
      },
    });
    assert.equal(verFromFleet, "2.0.0");

    // After a rollback/failure, version remains at 1.0.0 (never falsely promoted to failed targetVersion).
    assert.equal(
      resolveDisplayedHostVersion({
        entryHostVersion: "1.0.0",
        deviceVersion: "1.0.0",
        hostUpgrade: { ...baseUpgrade, phase: "failed", targetVersion: "2.0.0", updatedAt: 25 },
      }),
      "1.0.0",
    );
  });
});

describe("Bounded fleet dispatch, tab remount persistence, and pause-on-failure banner", () => {
  test("skips legacy host with 0 RPCs, runs canary then <=3 cohort, pauses remaining on failure, and persists state across tab remounts", async () => {
    const guardTools: HostTools = {
      hc: "0.9.1",
      latest: { hc: "0.9.2", hostd: "1.1.0" },
      guard: { autoInstall: false, staged: {}, deferred: [] },
    };
    const entries: FleetUpdateEntry[] = [
      { hostId: "legacy-1", hostName: "Old Mac", tools: { latest: { hostd: "1.1.0" } }, targets: ["hostd"], fromVersion: "0.9.0", targetVersion: "1.1.0" },
      ...Array.from({ length: 5 }, (_, i) => ({
        hostId: `g${i}`,
        hostName: `Host-${i}`,
        tools: guardTools,
        targets: ["hc", "hostd"] as const,
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
      })),
    ];

    const rpcsCalled: Array<{ hostId: string; method: string; mode?: string }> = [];
    const pendingWrites = new Map<string, PromiseWithResolvers<ToolUpdateJobSnapshot>>();
    const writtenHosts = new Set<string>();

    const rpc = async (hostId: string, method: "host.info" | "tools.update" | "tools.updateStatus", params: any) => {
      rpcsCalled.push({ hostId, method, mode: params?.mode });
      if (method === "host.info") {
        if (!writtenHosts.has(hostId)) {
          return { version: "1.0.0", tools: guardTools };
        }
        if (hostId === "g2") {
          return {
            version: "1.0.0",
            tools: {
              ...guardTools,
              guard: {
                autoInstall: false,
                staged: {},
                deferred: [],
                hostd: { id: `h-${hostId}`, fromVersion: "1.0.0", toVersion: "1.1.0", status: "rolled_back" },
              },
            },
          };
        }
        return {
          version: "1.1.0",
          tools: {
            ...guardTools,
            guard: {
              autoInstall: false,
              staged: { hc: "0.9.2" },
              deferred: [],
              hostd: { id: `h-${hostId}`, fromVersion: "1.0.0", toVersion: "1.1.0", status: "healthy" },
            },
          },
        };
      }
      assert.equal(method, "tools.update");
      assert.equal(params.mode, "fleet");
      writtenHosts.add(hostId);
      const gate = Promise.withResolvers<ToolUpdateJobSnapshot>();
      pendingWrites.set(hostId, gate);
      return gate.promise;
    };

    const makeReply = (hostId: string, hostStatus: "restarting" | "deferred" = "restarting"): ToolUpdateJobSnapshot => ({
      jobId: `job-${hostId}`,
      handoffId: `h-${hostId}`,
      running: false,
      targets: ["hc", "hostd"],
      hostVersion: "1.0.0",
      tools: guardTools,
      startedAt: 1,
      finishedAt: 2,
      completed: [
        { id: "hc", ok: true, status: "staged", toVersion: "0.9.2", message: "hc v0.9.2 已暂存，下次启动生效" },
        {
          id: "hostd",
          ok: hostStatus === "restarting",
          status: hostStatus,
          handoffId: `h-${hostId}`,
          fromVersion: "1.0.0",
          toVersion: "1.1.0",
          message: hostStatus === "deferred" ? "这台电脑正在使用，空闲后自动重试" : "restarting",
        },
      ],
    });

    recordFleetPlan(entries);
    const fleetPromise = dispatchFleetUpdates(entries, { rpc: rpc as any });
    await turn();

    // 1. Legacy host received ZERO RPCs and is immediately marked unsupported in fleetUpdateStore.
    assert.equal(rpcsCalled.some((c) => c.hostId === "legacy-1"), false);
    assert.deepEqual([...pendingWrites.keys()], ["g0"], "only the single canary g0 may be in flight first");

    // 2. Simulate tab unmount + remount mid-canary: store-backed state & banner survive cleanly.
    const midCanaryState = fleetUpdateStore.get();
    assert.equal(midCanaryState.running, true);
    assert.equal(midCanaryState.results.find((r) => r.hostId === "legacy-1")?.status, "unsupported");
    const canaryBanner = summarizeFleetBanner(midCanaryState.running, midCanaryState.results, fleetPlanStore.get());
    assert.equal(canaryBanner?.kind, "canary");
    assert.equal(canaryBanner?.counts.unsupported, 1);
    assert.equal(canaryBanner?.counts.guardedTotal, 5);
    assert.equal(describeFleetResult(midCanaryState.results[0]!).tone, "legacy");

    // 3. Complete canary g0 -> wave 2 launches at most 3 peers (g1, g2, g3), NOT g4!
    pendingWrites.get("g0")!.resolve(makeReply("g0"));
    pendingWrites.delete("g0");
    await turn();
    await turn();

    assert.deepEqual([...pendingWrites.keys()].sort(), ["g1", "g2", "g3"], "second wave must be bounded to <=3 peers");
    const midCohortState = fleetUpdateStore.get();
    const cohortBanner = summarizeFleetBanner(midCohortState.running, midCohortState.results, fleetPlanStore.get());
    assert.equal(cohortBanner?.kind, "cohort");
    assert.equal(cohortBanner?.counts.completed, 1);

    // Verify staged item from canary snapshot persists cleanly for row rendering.
    const g0Result = midCohortState.results.find((r) => r.hostId === "g0");
    const g0HcItem = g0Result?.snapshot?.completed.find((c) => c.id === "hc");
    assert.equal(g0HcItem?.status, "staged");
    assert.equal(describeToolItemResult(g0HcItem!).tone, "staged");

    // 4. Resolve wave 2: g1=deferred, g2=rolled_back (failed), g3=completed -> g4 must pause without any RPC!
    pendingWrites.get("g1")!.resolve(makeReply("g1", "deferred"));
    pendingWrites.get("g2")!.resolve(makeReply("g2", "restarting"));
    pendingWrites.get("g3")!.resolve(makeReply("g3", "restarting"));
    pendingWrites.clear();

    const finalResults = await fleetPromise;
    assert.equal(fleetUpdateStore.get().running, false);
    assert.equal(rpcsCalled.some((c) => c.hostId === "g4"), false, "g4 must never receive RPCs after wave-2 failure");
    assert.deepEqual(
      finalResults.map((r) => [r.hostId, r.status]),
      [
        ["legacy-1", "unsupported"],
        ["g0", "completed"],
        ["g1", "deferred"],
        ["g2", "failed"],
        ["g3", "completed"],
        ["g4", "paused"],
      ],
    );

    // 5. Simulate tab remount after completion: pause-on-failure banner & per-host badges persist intact.
    const remounted = fleetUpdateStore.get();
    const finalBanner = summarizeFleetBanner(remounted.running, remounted.results, fleetPlanStore.get());
    assert.equal(finalBanner?.kind, "paused_on_failure");
    assert.equal(finalBanner?.tone, "err");
    assert.deepEqual(finalBanner?.counts, {
      total: 6,
      guardedTotal: 5,
      completed: 2,
      deferred: 1,
      failed: 1,
      paused: 1,
      unsupported: 1,
      remaining: 0,
    });
    assert.match(finalBanner?.detail ?? "", /Host-2/);
    assert.equal(describeFleetResult(remounted.results.find((r) => r.hostId === "g1")!).tone, "warn");
    assert.equal(describeFleetResult(remounted.results.find((r) => r.hostId === "g2")!).tone, "err");
    assert.equal(describeFleetResult(remounted.results.find((r) => r.hostId === "g4")!).label, "已暂停");
    assert.equal(hostUpgradeStore.get().byHost.g1?.phase, "deferred");

    const toast = summarizeFleetToast(finalResults);
    assert.equal(toast?.isError, true);
    assert.match(toast?.text ?? "", /暂停后续 1 台/);
  });

  test("single-host 1-target batch button routes through dispatchFleetUpdates with fleet mode and preserves staged result", async () => {
    const tools: HostTools = {
      hc: "0.9.1",
      latest: { hc: "0.9.2" },
      guard: { autoInstall: false, staged: {}, deferred: [] },
    };
    const seenModes: Array<string | undefined> = [];
    const entry: FleetUpdateEntry = {
      hostId: "solo-1",
      hostName: "Solo Mac",
      tools,
      targets: ["hc"],
      fromVersion: "1.0.0",
      targetVersion: "1.0.0",
    };
    recordFleetPlan([entry]);
    const results = await dispatchFleetUpdates([entry], {
      rpc: (async (_hostId: string, method: string, params: any) => {
        if (method === "host.info") return { version: "1.0.0", tools };
        seenModes.push(params?.mode);
        return {
          jobId: "job-solo",
          running: false,
          targets: ["hc"],
          hostVersion: "1.0.0",
          tools: { ...tools, guard: { autoInstall: false, staged: { hc: "0.9.2" }, deferred: [] } },
          startedAt: 1,
          finishedAt: 2,
          completed: [
            { id: "hc", ok: true, status: "staged", toVersion: "0.9.2", message: "hc v0.9.2 已暂存，下次启动生效" },
          ],
        };
      }) as any,
    });

    assert.deepEqual(seenModes, ["fleet"]);
    assert.equal(results.length, 1);
    assert.equal(results[0]!.status, "completed");
    assert.equal(fleetUpdateStore.get().results[0]?.snapshot?.completed[0]?.status, "staged");
    const banner = summarizeFleetBanner(fleetUpdateStore.get().running, fleetUpdateStore.get().results, fleetPlanStore.get());
    assert.equal(banner?.kind, "completed");
  });
});
