import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { HostTools, ToolUpdateJobSnapshot } from "@herdr-pocket/protocol";
import {
  dispatchFleetUpdates,
  executeSuiteHostUpdate,
  formatHostdUpgradeError,
  hostUpgradeStore,
  isLegacyBusyRejection,
  resetLocalHostCoUpgradeDedup,
  resolveUpgradeChannel,
  runLocalNativeHostdUpgrade,
  startHostdUpgrade,
} from "../src/lib/hostUpgrade.ts";
import {
  getPortalFrameSubsSnapshotForTest,
  getPortalWatcherSnapshotForTest,
  isHostPortalSuspended,
  resetPortalClientStateForTest,
  subscribeAgentPortalUpdates,
  subscribePortalFrames,
  suspendHostPortalWatcher,
} from "../src/lib/portalClient.ts";
import { liveStore } from "../src/lib/store.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeLegacyBusySnap(hostVersion = "0.3.32"): ToolUpdateJobSnapshot {
  return {
    jobId: "job-legacy-busy",
    running: false,
    targets: ["hostd"],
    completed: [
      {
        id: "hostd",
        ok: false,
        status: "failed",
        message: "当前有活跃任务或操控会话，已暂缓升级",
      },
    ],
    tools: {},
    hostVersion,
    startedAt: 1,
    finishedAt: 2,
  };
}

function makeRestartingSnap(toVersion = "0.3.45-beta.2"): ToolUpdateJobSnapshot {
  return {
    jobId: "job-retry-ok",
    running: false,
    targets: ["hostd"],
    completed: [
      {
        id: "hostd",
        ok: true,
        status: "restarting",
        toVersion,
        message: `正在重启至 v${toVersion}`,
      },
    ],
    tools: {},
    hostVersion: "0.3.32",
    startedAt: 1,
    finishedAt: 2,
  };
}

describe("Legacy v0.3.32 hostd upgrade: [本机] CLI fallback, remote portal suspend & 5-entry coverage", () => {
  beforeEach(() => {
    resetLocalHostCoUpgradeDedup();
    resetPortalClientStateForTest();
    liveStore.set({
      ...liveStore.get(),
      devices: {
        "host-local": {
          id: "host-local",
          name: "家里的 Mac",
          kind: "host",
          online: true,
          version: "0.3.32",
          platform: "darwin",
        },
        "host-remote": {
          id: "host-remote",
          name: "远端电脑",
          kind: "host",
          online: true,
          version: "0.3.32",
          platform: "darwin",
        },
      },
    });
  });

  afterEach(() => {
    resetLocalHostCoUpgradeDedup();
    resetPortalClientStateForTest();
  });

  test("suspendHostPortalWatcher immediately tears down active watcher bypassing 120s grace and cleanly restores on resume", () => {
    const unsub = subscribeAgentPortalUpdates("host-remote", "agent-1");
    const before = getPortalWatcherSnapshotForTest("host-remote");
    assert.ok(before && before.refs === 1 && !before.suspended);

    const resume = suspendHostPortalWatcher("host-remote");
    assert.equal(isHostPortalSuspended("host-remote"), true);
    const during = getPortalWatcherSnapshotForTest("host-remote");
    assert.ok(during && during.refs === 1 && during.suspended === true && !during.hasDisposeTimer);

    // Nested subscriber opened while suspended stays suspended until resume()
    const unsub2 = subscribeAgentPortalUpdates("host-remote", "agent-2");
    assert.equal(getPortalWatcherSnapshotForTest("host-remote")?.refs, 2);
    assert.equal(getPortalWatcherSnapshotForTest("host-remote")?.suspended, true);

    resume();
    assert.equal(isHostPortalSuspended("host-remote"), false);
    const after = getPortalWatcherSnapshotForTest("host-remote");
    assert.ok(after && after.refs === 2 && !after.suspended);

    unsub();
    unsub2();
  });

  test("[本机] startHostdUpgrade auto-recovers via local CLI when v0.3.32 rejects with false-busy and converges to done once liveStore reconnects", async () => {
    const cliCalls: Array<{ channel?: string; targetVersion?: string }> = [];
    const rpcCalls: string[] = [];

    await startHostdUpgrade("host-local", "家里的 Mac", {
      fromVersion: "0.3.32",
      targetVersion: "0.3.45-beta.2",
      force: true,
      isLocalHost: true,
      rpc: (async (_hostId: string, method: string) => {
        rpcCalls.push(method);
        return makeLegacyBusySnap("0.3.32");
      }) as never,
      runLocalCli: async (opts) => {
        cliCalls.push(opts ?? {});
        return {
          ok: true,
          binary: "/usr/local/bin/hrp",
          exitCode: 0,
          message: "本机 CLI 已完成更新，正在等待后台重新上线…",
        };
      },
    });

    assert.deepEqual(rpcCalls, ["tools.update"]);
    assert.equal(cliCalls.length, 1);
    assert.equal(cliCalls[0]?.channel, "beta");
    assert.equal(cliCalls[0]?.targetVersion, "0.3.45-beta.2");

    const restarting = hostUpgradeStore.get().byHost["host-local"];
    assert.equal(restarting?.phase, "restarting");
    assert.equal(restarting?.guarded, false);

    // Simulate upgraded hostd reconnecting on relay snapshot
    liveStore.set({
      ...liveStore.get(),
      devices: {
        ...liveStore.get().devices,
        "host-local": {
          ...liveStore.get().devices["host-local"]!,
          online: true,
          version: "0.3.45-beta.2",
        },
      },
    });
    assert.equal(hostUpgradeStore.get().byHost["host-local"]?.phase, "done");
  });

  test("[本机] unmanaged source checkout is strictly refused by runLocalNativeHostdUpgrade without invoking CLI", async () => {
    let cliInvoked = false;
    const tools: HostTools = { guard: { managedInstall: false, autoInstall: false } };
    const res = await runLocalNativeHostdUpgrade("host-local", "MacBook 源码", {
      fromVersion: "0.3.45-beta.1",
      targetVersion: "0.3.45-beta.2",
      tools,
      runLocalCli: async () => {
        cliInvoked = true;
        return { ok: true, binary: "hrp", message: "ok" };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(cliInvoked, false);
    assert.match(res.message, /源码\/非托管目录/);
    assert.equal(hostUpgradeStore.get().byHost["host-local"]?.phase, "failed");
  });

  test("Remote v0.3.32 startHostdUpgrade suspends portal watcher, finishes idle spaces (skipping agentWorking), retries once, and restores watcher in finally", async () => {
    const events: string[] = [];
    let updateAttempts = 0;

    await startHostdUpgrade("host-remote", "远端电脑", {
      fromVersion: "0.3.32",
      targetVersion: "0.3.45-beta.2",
      force: true,
      isLocalHost: false,
      sleep: async () => {
        events.push("sleep");
      },
      suspendPortal: (hostId) => {
        events.push(`suspend:${hostId}`);
        return () => events.push(`resume:${hostId}`);
      },
      rpc: (async (_hostId: string, method: string, params: Record<string, unknown>) => {
        events.push(`rpc:${method}`);
        if (method === "tools.update") {
          updateAttempts += 1;
          return updateAttempts === 1 ? makeLegacyBusySnap("0.3.32") : makeRestartingSnap("0.3.45-beta.2");
        }
        if (method === "browser.status") {
          return {
            spaces: [
              { id: "sp-idle", ownership: "user" },
              { id: "sp-busy", ownership: "agentWorking" },
            ],
          };
        }
        if (method === "browser.act") {
          assert.equal(params.op, "finish");
          assert.equal(params.spaceId, "sp-idle");
          return { ok: true };
        }
        return {};
      }) as never,
    });

    assert.equal(updateAttempts, 2);
    assert.deepEqual(events, [
      "rpc:tools.update",
      "suspend:host-remote",
      "rpc:browser.status",
      "rpc:browser.act",
      "sleep",
      "rpc:tools.update",
      "resume:host-remote",
    ]);
    assert.equal(hostUpgradeStore.get().byHost["host-remote"]?.phase, "restarting");
  });

  test("dispatchFleetUpdates ('一键更新') on v0.3.32 [本机] falls back to local CLI and waits for verified reconnect before releasing fleet canary", async () => {
    let cliCalls = 0;
    let sleepTicks = 0;
    const tools: HostTools = {
      guard: { managedInstall: true, autoInstall: false },
    };
    const results = await dispatchFleetUpdates(
      [
        {
          hostId: "host-local",
          hostName: "家里的 Mac",
          tools,
          targets: ["hostd"],
          fromVersion: "0.3.32",
          targetVersion: "0.3.45-beta.2",
        },
      ],
      {
        isLocalHost: true,
        sleep: async () => {
          sleepTicks += 1;
          // Simulate host reconnecting on the upgraded version on tick 2 (proving canary actually waited!)
          if (sleepTicks === 2) {
            liveStore.set((cur) => ({
              ...cur,
              devices: {
                ...cur.devices,
                "host-local": {
                  ...cur.devices["host-local"]!,
                  online: true,
                  version: "0.3.45-beta.2",
                },
              },
            }));
          }
        },
        rpc: (async (_hostId: string, method: string) => {
          if (method === "host.info") return { version: "0.3.32", tools };
          if (method === "tools.update") return makeLegacyBusySnap("0.3.32");
          return {};
        }) as never,
        runLocalCli: async () => {
          cliCalls += 1;
          return {
            ok: true,
            binary: "hrp",
            exitCode: 0,
            message: "本机 CLI 已完成更新，正在等待后台重新上线…",
          };
        },
      },
    );

    assert.equal(cliCalls, 1);
    assert.ok(sleepTicks >= 2, "fleet canary must wait for reconnect verification instead of completing immediately on restarting");
    assert.equal(results.length, 1);
    assert.equal(results[0]?.status, "completed");
    assert.equal(hostUpgradeStore.get().byHost["host-local"]?.phase, "done");
  });

  test("Remote v0.3.32 two-stage preflight: portal stays suspended while retrySnap.running=true until restarting, and stable 0.3.44 target succeeds under beta desktop", async () => {
    const events: string[] = [];
    let updateAttempts = 0;
    let statusPolls = 0;

    await startHostdUpgrade("host-remote", "远端 Mac", {
      isLocalHost: false,
      fromVersion: "0.3.32",
      targetVersion: "0.3.45-beta.2",
      sleep: async () => {},
      suspendPortal: (hostId) => {
        events.push(`suspend:${hostId}`);
        return () => events.push(`resume:${hostId}`);
      },
      rpc: (async (_hostId: string, method: string) => {
        if (method === "tools.update") {
          updateAttempts += 1;
          if (updateAttempts === 1) return makeLegacyBusySnap("0.3.32");
          events.push("retry:running");
          return {
            jobId: "job-two-stage",
            running: true,
            handoffId: "ho-stable-1",
            targets: ["hostd"],
            completed: [],
            tools: {},
            hostVersion: "0.3.32",
            startedAt: 1,
          } satisfies ToolUpdateJobSnapshot;
        }
        if (method === "browser.status") return { spaces: [] };
        if (method === "tools.updateStatus") {
          statusPolls += 1;
          events.push(`poll:${statusPolls}`);
          // While downloading (poll 1), portal MUST NOT have been resumed yet!
          if (statusPolls === 1) {
            assert.equal(events.includes("resume:host-remote"), false, "portal must stay suspended during download before beforeActivate preflight");
            return {
              jobId: "job-two-stage",
              running: true,
              handoffId: "ho-stable-1",
              targets: ["hostd"],
              completed: [],
              tools: {},
              hostVersion: "0.3.32",
              startedAt: 1,
            } satisfies ToolUpdateJobSnapshot;
          }
          // Legacy v0.3.32 upgrades to latest stable 0.3.44 (even though desktop is 0.3.45-beta.2)
          return {
            jobId: "job-two-stage",
            running: false,
            handoffId: "ho-stable-1",
            targets: ["hostd"],
            completed: [
              {
                id: "hostd",
                ok: true,
                status: "restarting",
                fromVersion: "0.3.32",
                toVersion: "0.3.44",
                handoffId: "ho-stable-1",
                message: "正在重启至 v0.3.44",
              },
            ],
            tools: {},
            hostVersion: "0.3.32",
            startedAt: 1,
            finishedAt: 2,
          } satisfies ToolUpdateJobSnapshot;
        }
        if (method === "host.info") {
          return {
            version: "0.3.44",
            tools: {
              guard: {
                hostd: {
                  id: "ho-stable-1",
                  fromVersion: "0.3.32",
                  toVersion: "0.3.44",
                  status: "healthy",
                  startedAt: 1,
                  updatedAt: 3,
                },
              },
            },
          };
        }
        return {};
      }) as never,
    });

    assert.equal(updateAttempts, 2);
    assert.equal(statusPolls, 2);
    const suspendIdx = events.indexOf("suspend:host-remote");
    const poll1Idx = events.indexOf("poll:1");
    const poll2Idx = events.indexOf("poll:2");
    const resumeIdx = events.indexOf("resume:host-remote");
    assert.ok(suspendIdx >= 0 && poll1Idx > suspendIdx && resumeIdx > poll2Idx, `portal resumed prematurely: ${JSON.stringify(events)}`);
    assert.equal(hostUpgradeStore.get().byHost["host-remote"]?.phase, "done");
  });

  test("suspendHostPortalWatcher also suspends active per-portal subscribePortalFrames streams and FramePanes passes force:true", () => {
    const unsubGlobal = subscribeAgentPortalUpdates("host-remote", "agent-1");
    const unsubFrame = subscribePortalFrames("host-remote", "ptl-1", { fps: 4 });
    try {
      const before = getPortalFrameSubsSnapshotForTest("host-remote");
      assert.equal(before.frameSubs, 1);
      assert.equal(before.suspendedFrameSubs, 0);

      const resume = suspendHostPortalWatcher("host-remote");
      assert.equal(isHostPortalSuspended("host-remote"), true);
      assert.equal(getPortalWatcherSnapshotForTest("host-remote")?.suspended, true);
      const during = getPortalFrameSubsSnapshotForTest("host-remote");
      assert.equal(during.frameSubs, 1);
      assert.equal(during.suspendedFrameSubs, 1);

      resume();
      assert.equal(isHostPortalSuspended("host-remote"), false);
      assert.equal(Boolean(getPortalWatcherSnapshotForTest("host-remote")?.suspended), false);
      const after = getPortalFrameSubsSnapshotForTest("host-remote");
      assert.equal(after.frameSubs, 1);
      assert.equal(after.suspendedFrameSubs, 0);
    } finally {
      unsubFrame();
      unsubGlobal();
    }

    const framePanesSrc = fs.readFileSync(
      path.resolve(__dirname, "../src/views/settings/FramePanes.tsx"),
      "utf8",
    );
    assert.match(framePanesSrc, /startHostdUpgrade\([\s\S]*?force:\s*true/);
    assert.match(framePanesSrc, /startHostdUpgrade\([\s\S]*?tools:\s*dev\?\.tools/);
  });

  test("executeSuiteHostUpdate ('全家桶全部更新') propagates tools and counts restarting local CLI recovery honestly as inProgress", async () => {
    const outcome = await executeSuiteHostUpdate(
      {
        hostId: "host-local",
        hostName: "家里的 Mac",
        targets: ["hostd"],
        tools: { guard: { managedInstall: true } },
        fromVersion: "0.3.32",
        targetVersion: "0.3.45-beta.2",
      },
      {
        runHostd: (id, name, opts) =>
          startHostdUpgrade(id, name, {
            ...opts,
            isLocalHost: true,
            rpc: (async () => makeLegacyBusySnap("0.3.32")) as never,
            runLocalCli: async () => ({
              ok: true,
              binary: "hrp",
              exitCode: 0,
              message: "本机 CLI 已完成更新，正在等待后台重新上线…",
            }),
          }),
      },
    );

    assert.equal(outcome.ok, true);
    assert.equal(outcome.completedCount, 0);
    assert.equal(outcome.inProgressCount, 1);
  });

  test("formatHostdUpgradeError, isLegacyBusyRejection, and resolveUpgradeChannel cover all legacy blockers honestly", () => {
    assert.equal(isLegacyBusyRejection("当前有活跃任务或操控会话，已暂缓升级"), true);
    assert.equal(resolveUpgradeChannel("0.3.45-beta.2"), "beta");
    assert.equal(resolveUpgradeChannel("0.3.46"), "stable");
    const msg = formatHostdUpgradeError("当前有活跃任务或操控会话，已暂缓升级", "0.3.32");
    assert.match(msg, /v0\.3\.32/);
    assert.match(msg, /预览流/);
    assert.match(msg, /浏览器空间/);
    assert.match(msg, /hrp update/);
  });
});
