import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { HostTools, ToolUpdateJobSnapshot } from "@herdr-pocket/protocol";
import {
  dispatchFleetUpdates,
  executeSuiteHostUpdate,
  formatHostdUpgradeError,
  hostUpgradeStore,
  isLegacyUnsupervisedHostdRejection,
  resetLocalHostCoUpgradeDedup,
  startHostdUpgrade,
} from "../src/lib/hostUpgrade.ts";
import { liveStore } from "../src/lib/store.ts";
import { isLegacyBusyHostdFailure } from "../src/views/settings/toolVersionsModel.ts";

const UNSUPERVISED_MSG = "未确认 hostd 由当前安装目录的守护服务托管，已保留原版本，请在该电脑手动更新";

function makeUnsupervisedHostdSnap(hostVersion = "0.3.46-beta.16"): ToolUpdateJobSnapshot {
  return {
    jobId: "job-beta16-unsupervised",
    running: false,
    targets: ["hostd"],
    completed: [
      {
        id: "hostd",
        ok: false,
        status: "failed",
        message: UNSUPERVISED_MSG,
      },
    ],
    tools: {},
    hostVersion,
    startedAt: 1,
    finishedAt: 2,
  };
}

function makeCombinedBeta16FailureSnap(): ToolUpdateJobSnapshot {
  return {
    jobId: "job-beta16-combined",
    running: false,
    targets: ["hc", "hostd"],
    completed: [
      {
        id: "hc",
        ok: false,
        status: "failed",
        message: "hc 整包安装失败（退出码 1）",
      },
      {
        id: "hostd",
        ok: false,
        status: "failed",
        message: UNSUPERVISED_MSG,
      },
    ],
    tools: {},
    hostVersion: "0.3.46-beta.16",
    startedAt: 1,
    finishedAt: 2,
  };
}

describe("Legacy beta.16 unsupervised hostd [本机] automatic native CLI rescue", () => {
  beforeEach(() => {
    resetLocalHostCoUpgradeDedup();
    liveStore.set({
      ...liveStore.get(),
      devices: {
        "host-local": {
          id: "host-local",
          name: "mac",
          kind: "host",
          online: true,
          version: "0.3.46-beta.16",
          platform: "darwin",
        },
        "host-remote": {
          id: "host-remote",
          name: "remote-mac",
          kind: "host",
          online: true,
          version: "0.3.46-beta.16",
          platform: "darwin",
        },
      },
    });
  });

  afterEach(() => {
    resetLocalHostCoUpgradeDedup();
  });

  test("[本机] startHostdUpgrade auto-rescues unsupervised beta.16 rejection via local CLI and converges to done", async () => {
    const cliCalls: Array<{ channel?: string; targetVersion?: string }> = [];
    const rpcMethods: string[] = [];

    await startHostdUpgrade("host-local", "mac", {
      fromVersion: "0.3.46-beta.16",
      targetVersion: "0.3.46-beta.32",
      force: true,
      isLocalHost: true,
      rpc: (async (_hostId: string, method: string) => {
        rpcMethods.push(method);
        return makeUnsupervisedHostdSnap("0.3.46-beta.16");
      }) as never,
      runLocalCli: async (opts) => {
        cliCalls.push(opts ?? {});
        return {
          ok: true,
          binary: "/opt/managed/herdr-pocket",
          exitCode: 0,
          message: "已自动修复本机守护服务托管配置并重启后台，正在等待重新上线…",
        };
      },
    });

    assert.deepEqual(rpcMethods, ["tools.update"]);
    assert.equal(cliCalls.length, 1);
    assert.equal(cliCalls[0]?.channel, "beta");
    assert.equal(cliCalls[0]?.targetVersion, "0.3.46-beta.32");
    assert.equal(hostUpgradeStore.get().byHost["host-local"]?.phase, "restarting");

    // Upgraded hostd reconnects under healed LaunchAgent
    liveStore.set({
      ...liveStore.get(),
      devices: {
        ...liveStore.get().devices,
        "host-local": {
          ...liveStore.get().devices["host-local"]!,
          online: true,
          version: "0.3.46-beta.32",
        },
      },
    });
    assert.equal(hostUpgradeStore.get().byHost["host-local"]?.phase, "done");
  });

  test("[本机] dispatchFleetUpdates ('一键更新') rescues combined hc+hostd beta.16 failure and retries hc after upgraded hostd reconnects", async () => {
    const cliCalls: Array<{ channel?: string; targetVersion?: string }> = [];
    const updateTargetBatches: string[][] = [];
    let sleepTicks = 0;

    const tools: HostTools = {
      hc: "0.14.0",
      latest: { hc: "0.14.1", hostd: "0.3.46-beta.32" },
      guard: { managedInstall: true, autoInstall: false },
    };

    const results = await dispatchFleetUpdates(
      [
        {
          hostId: "host-local",
          hostName: "mac",
          tools,
          targets: ["hc", "hostd"],
          fromVersion: "0.3.46-beta.16",
          targetVersion: "0.3.46-beta.32",
        },
      ],
      {
        isLocalHost: true,
        sleep: async () => {
          sleepTicks += 1;
          if (sleepTicks === 1) {
            liveStore.set({
              ...liveStore.get(),
              devices: {
                ...liveStore.get().devices,
                "host-local": {
                  ...liveStore.get().devices["host-local"]!,
                  online: true,
                  version: "0.3.46-beta.32",
                },
              },
            });
          }
        },
        rpc: (async (_hostId: string, method: string, params: Record<string, unknown>) => {
          if (method === "host.info") {
            return { version: "0.3.46-beta.16", tools };
          }
          if (method === "tools.update") {
            const targets = (params.targets as string[]) ?? [];
            updateTargetBatches.push(targets);
            if (targets.includes("hostd")) {
              return makeCombinedBeta16FailureSnap();
            }
            // Follow-up retry of `hc` against the upgraded beta.32 hostd succeeds!
            return {
              jobId: "job-hc-retry-ok",
              running: false,
              targets: ["hc"],
              completed: [
                {
                  id: "hc",
                  ok: true,
                  status: "staged",
                  fromVersion: "0.14.0",
                  toVersion: "0.14.1",
                  message: "hc 0.14.1 已暂存，下次启动生效",
                },
              ],
              tools,
              hostVersion: "0.3.46-beta.32",
              startedAt: 10,
              finishedAt: 11,
            };
          }
          throw new Error(`unexpected rpc ${method}`);
        }) as never,
        runLocalCli: async (opts) => {
          cliCalls.push(opts ?? {});
          return {
            ok: true,
            binary: "/opt/managed/herdr-pocket",
            exitCode: 0,
            message: "已自动修复本机守护服务托管配置并重启后台，正在等待重新上线…",
          };
        },
      },
    );

    assert.equal(cliCalls.length, 1);
    assert.deepEqual(updateTargetBatches, [["hc", "hostd"], ["hc"]]);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.status, "completed");
    assert.match(results[0]?.message ?? "", /v0\.3\.46-beta\.32/);
    assert.match(results[0]?.message ?? "", /hc 已完成更新/);
  });

  test("[本机] dispatchFleetUpdates reports truthful partial failure if follow-up hc retry still fails on new daemon", async () => {
    const tools: HostTools = {
      hc: "0.14.0",
      latest: { hc: "0.14.1", hostd: "0.3.46-beta.32" },
      guard: { managedInstall: true, autoInstall: false },
    };
    let tick = 0;

    const results = await dispatchFleetUpdates(
      [
        {
          hostId: "host-local",
          hostName: "mac",
          tools,
          targets: ["hc", "hostd"],
          fromVersion: "0.3.46-beta.16",
          targetVersion: "0.3.46-beta.32",
        },
      ],
      {
        isLocalHost: true,
        sleep: async () => {
          tick += 1;
          if (tick === 1) {
            liveStore.set({
              ...liveStore.get(),
              devices: {
                ...liveStore.get().devices,
                "host-local": {
                  ...liveStore.get().devices["host-local"]!,
                  online: true,
                  version: "0.3.46-beta.32",
                },
              },
            });
          }
        },
        rpc: (async (_hostId: string, method: string, params: Record<string, unknown>) => {
          if (method === "host.info") return { version: "0.3.46-beta.16", tools };
          if (method === "tools.update") {
            const targets = (params.targets as string[]) ?? [];
            if (targets.includes("hostd")) return makeCombinedBeta16FailureSnap();
            return {
              jobId: "job-hc-retry-fail",
              running: false,
              targets: ["hc"],
              completed: [
                {
                  id: "hc",
                  ok: false,
                  status: "failed",
                  message: "hc 整包安装失败（退出码 1：ditto: Permission denied）",
                },
              ],
              tools,
              hostVersion: "0.3.46-beta.32",
              startedAt: 10,
              finishedAt: 11,
            };
          }
          throw new Error(`unexpected rpc ${method}`);
        }) as never,
        runLocalCli: async () => ({
          ok: true,
          binary: "/opt/managed/herdr-pocket",
          exitCode: 0,
          message: "ok",
        }),
      },
    );

    assert.equal(results[0]?.status, "failed");
    assert.match(results[0]?.message ?? "", /后台已升级至 v0\.3\.46-beta\.32/);
    assert.match(results[0]?.message ?? "", /ditto: Permission denied/);
  });

  test("[本机] executeSuiteHostUpdate rescues legacy unsupervised hostd via forwarded runLocalCli", async () => {
    let cliCalls = 0;
    const outcome = await executeSuiteHostUpdate(
      {
        hostId: "host-local",
        hostName: "mac",
        targets: ["hostd"],
        fromVersion: "0.3.46-beta.16",
        targetVersion: "0.3.46-beta.32",
      },
      {
        isLocalHost: true,
        rpc: (async () => makeUnsupervisedHostdSnap("0.3.46-beta.16")) as never,
        runLocalCli: async () => {
          cliCalls += 1;
          return { ok: true, binary: "/opt/managed/atma", exitCode: 0, message: "repaired" };
        },
      },
    );

    assert.equal(cliCalls, 1);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.inProgressCount, 1);
  });

  test("Remote host never invokes local CLI on unsupervised rejection and surfaces actionable manual guidance", async () => {
    let cliCalls = 0;
    let portalSuspended = false;

    await startHostdUpgrade("host-remote", "remote-mac", {
      fromVersion: "0.3.46-beta.16",
      targetVersion: "0.3.46-beta.32",
      force: true,
      isLocalHost: false,
      suspendPortal: () => {
        portalSuspended = true;
        return () => {};
      },
      rpc: (async () => makeUnsupervisedHostdSnap("0.3.46-beta.16")) as never,
      runLocalCli: async () => {
        cliCalls += 1;
        return { ok: true, binary: "atma", exitCode: 0, message: "should not run" };
      },
    });

    assert.equal(cliCalls, 0);
    assert.equal(portalSuspended, false);
    const failed = hostUpgradeStore.get().byHost["host-remote"];
    assert.equal(failed?.phase, "failed");
    assert.match(failed?.message ?? "", /守护服务托管关系/);
    assert.match(failed?.message ?? "", /atma update/);
    assert.equal(isLegacyBusyHostdFailure(failed), true);
    assert.equal(isLegacyUnsupervisedHostdRejection(UNSUPERVISED_MSG), true);
    assert.match(formatHostdUpgradeError(UNSUPERVISED_MSG, "0.3.46-beta.16"), /v0\.3\.46-beta\.16/);
  });

  test("[本机] unmanaged source checkout refuses automatic unsupervised local CLI rescue", async () => {
    let cliCalls = 0;
    await startHostdUpgrade("host-local", "mac-src", {
      fromVersion: "0.3.46-beta.16",
      targetVersion: "0.3.46-beta.32",
      force: true,
      isLocalHost: true,
      tools: { guard: { managedInstall: false, autoInstall: false } },
      rpc: (async () => makeUnsupervisedHostdSnap("0.3.46-beta.16")) as never,
      runLocalCli: async () => {
        cliCalls += 1;
        return { ok: true, binary: "atma", exitCode: 0, message: "should not run" };
      },
    });

    assert.equal(cliCalls, 0);
    const entry = hostUpgradeStore.get().byHost["host-local"];
    assert.equal(entry?.phase, "failed");
    assert.match(entry?.message ?? "", /源码\/非托管目录/);
  });
});
