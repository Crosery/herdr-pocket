import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { clientConfigStore } from "../src/lib/config.ts";
import { localHostIdStore } from "../src/lib/fonts.ts";
import { mockApi } from "../src/lib/mock.ts";
import { liveStore } from "../src/lib/store.ts";

const hostUpgradeUrl = new URL("../src/lib/hostUpgrade.ts", import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === hostUpgradeUrl && specifier === "./relay") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const rpcCall=(...args)=>globalThis.__testUpdateAutoRpc(...args)",
      };
    }
    return next(specifier, context);
  },
});
const {
  clearLocalHostCoUpgradeEntry,
  dismissHostUpgrade,
  dispatchHostToolUpdate,
  formatHostdUpgradeError,
  hostUpgradeStore,
  maybeAutoUpgradeLocalHost,
  resetLocalHostCoUpgradeDedup,
  startHostdUpgrade,
  toggleHostAutoUpdate,
} = await import(hostUpgradeUrl);
hook.deregister();

const { isLegacyBusyHostdFailure } = await import("../src/views/settings/toolVersionsModel.ts");

const baseConfig = clientConfigStore.get();

describe("Desktop update force-flag, coUpgrades recovery, legacy 0.3.32 guidance, and per-host auto-update toggle", () => {
  const rpcCalls: Array<{ hostId: string; method: string; params: any }> = [];
  let rpcResponder: (hostId: string, method: string, params: any) => Promise<any>;

  beforeEach(() => {
    resetLocalHostCoUpgradeDedup();
    rpcCalls.length = 0;
    rpcResponder = async () => ({});
    (globalThis as any).__testUpdateAutoRpc = async (hostId: string, method: string, params: any) => {
      rpcCalls.push({ hostId, method, params });
      return rpcResponder(hostId, method, params);
    };
    (globalThis as any).window = { __TAURI_INTERNALS__: {}, __POCKET_APP_VERSION__: "0.3.45" };
    clientConfigStore.set({
      ...baseConfig,
      loaded: true,
      config: { ...baseConfig.config, update: { ...baseConfig.config.update, autoCheck: true, autoInstall: true } },
    });
    localHostIdStore.set("mac-home");
    liveStore.set((s) => ({
      ...s,
      devices: {
        "mac-home": { id: "mac-home", name: "家里的 Mac", kind: "host", platform: "darwin", version: "0.3.32", online: true },
      },
    }));
  });

  afterEach(() => {
    resetLocalHostCoUpgradeDedup();
    dismissHostUpgrade("mac-home");
    delete (globalThis as any).__testUpdateAutoRpc;
    delete (globalThis as any).window;
    clientConfigStore.set(baseConfig);
    liveStore.set((s) => ({ ...s, devices: {} }));
  });

  test("startHostdUpgrade & dispatchHostToolUpdate send force:true on explicit manual upgrade and translate legacy 0.3.32 busy rejection into actionable guidance", async () => {
    const toasts: Array<{ text: string; isError?: boolean }> = [];
    rpcResponder = async (_hostId, method) => {
      assert.equal(method, "tools.update");
      return {
        jobId: "job-legacy-busy",
        running: false,
        targets: ["hostd"],
        hostVersion: "0.3.32",
        tools: {},
        startedAt: 1,
        finishedAt: 2,
        completed: [
          {
            id: "hostd",
            ok: false,
            status: "failed",
            message: "当前有活跃任务或操控会话，已暂缓升级，请空闲后重试",
          },
        ],
      };
    };

    const nonHostdCalls: string[][] = [];
    await dispatchHostToolUpdate({
      hostId: "mac-home",
      hostName: "家里的 Mac",
      targets: ["hc", "hostd"],
      fromVersion: "0.3.32",
      targetVersion: "0.3.45",
      force: true,
      onToast: (text, isError) => toasts.push({ text, isError }),
      runNonHostd: async (targets) => {
        nonHostdCalls.push([...targets]);
      },
      runHostd: startHostdUpgrade,
    });

    assert.deepEqual(nonHostdCalls, [["hc"]]);
    assert.equal(rpcCalls.length, 1);
    assert.deepEqual(rpcCalls[0], {
      hostId: "mac-home",
      method: "tools.update",
      params: { targets: ["hostd"], waitMs: 3000, force: true },
    });

    const entry = hostUpgradeStore.get().byHost["mac-home"];
    assert.equal(entry?.phase, "failed");
    assert.match(entry?.message ?? "", /v0\.3\.32/);
    assert.match(entry?.message ?? "", /hrp update/);
    assert.equal(isLegacyBusyHostdFailure(entry), true);
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0]?.isError, true);
    assert.match(toasts[0]?.text ?? "", /hrp update/);

    assert.equal(formatHostdUpgradeError("网络连接超时", "0.3.32"), "网络连接超时");
    assert.equal(isLegacyBusyHostdFailure({ ...entry!, message: "网络连接超时" }), false);
  });

  test("maybeAutoUpgradeLocalHost unblocks coUpgrades after deferred result and after explicit clearLocalHostCoUpgradeEntry", async () => {
    let updateAttempt = 0;
    const guardInfo = {
      version: "0.3.32",
      tools: { guard: { autoInstall: true, staged: {}, deferred: [] } },
    };
    rpcResponder = async (_hostId, method) => {
      if (method === "host.info") return guardInfo;
      assert.equal(method, "tools.update");
      updateAttempt += 1;
      return {
        jobId: `job-auto-${updateAttempt}`,
        handoffId: `h-${updateAttempt}`,
        running: false,
        targets: ["hostd"],
        hostVersion: "0.3.32",
        tools: guardInfo.tools,
        startedAt: 1,
        finishedAt: 2,
        completed: [
          {
            id: "hostd",
            ok: false,
            status: updateAttempt === 1 ? "deferred" : "failed",
            message: updateAttempt === 1 ? "这台电脑正在使用，空闲后自动重试" : "temporary failure",
          },
        ],
      };
    };

    // Attempt 1 settles as "deferred" -> coUpgrades latch MUST release so next idle check can retry.
    assert.equal(maybeAutoUpgradeLocalHost(), true);
    await turn();
    await turn();
    assert.equal(updateAttempt, 1);
    assert.equal(hostUpgradeStore.get().byHost["mac-home"]?.phase, "deferred");

    // Attempt 2 runs without waiting for app restart and settles as "failed".
    assert.equal(maybeAutoUpgradeLocalHost(), true);
    await turn();
    await turn();
    assert.equal(updateAttempt, 2);
    assert.equal(hostUpgradeStore.get().byHost["mac-home"]?.phase, "failed");

    // Without explicit clear/dismiss, duplicate calls stay deduplicated.
    assert.equal(maybeAutoUpgradeLocalHost(), false);

    // Explicit clearLocalHostCoUpgradeEntry immediately unblocks.
    clearLocalHostCoUpgradeEntry("mac-home");
    assert.equal(maybeAutoUpgradeLocalHost(), true);
    await turn();
    await turn();
    assert.equal(updateAttempt, 3);
  });

  test("toggleHostAutoUpdate enables/disables remote host via tools.setAutoUpdate, triggers local co-upgrade check, and handles legacy 0.3.32 gracefully", async () => {
    let localTriggers = 0;
    rpcResponder = async (_hostId, method, params) => {
      assert.equal(method, "tools.setAutoUpdate");
      return {
        ok: true,
        autoInstall: params.autoInstall,
        autoCheck: true,
        triggered: params.autoInstall,
        tools: { guard: { autoInstall: params.autoInstall, staged: {}, deferred: [] } },
      };
    };

    const onRes = await toggleHostAutoUpdate({
      hostId: "mac-home",
      hostName: "家里的 Mac",
      hostVersion: "0.3.45",
      next: true,
      triggerLocalCoUpgrade: () => {
        localTriggers += 1;
        return true;
      },
    });
    assert.equal(onRes.ok, true);
    assert.equal(onRes.autoInstall, true);
    assert.equal(onRes.triggered, true);
    assert.equal(onRes.isError, false);
    assert.equal(localTriggers, 1);
    assert.match(onRes.toastText, /已开启自动更新.*空闲升级/);

    const offRes = await toggleHostAutoUpdate({
      hostId: "mac-home",
      hostName: "家里的 Mac",
      hostVersion: "0.3.45",
      next: false,
    });
    assert.equal(offRes.ok, true);
    assert.equal(offRes.autoInstall, false);
    assert.equal(offRes.isError, false);
    assert.match(offRes.toastText, /已关闭自动更新/);

    // Legacy 0.3.32 host returning unknown method -> clear friendly Chinese hint, no crash.
    rpcResponder = async () => {
      throw new Error("unsupported: unknown method tools.setAutoUpdate");
    };
    const legacyRes = await toggleHostAutoUpdate({
      hostId: "mac-home",
      hostName: "家里的 Mac",
      hostVersion: "0.3.32",
      next: true,
    });
    assert.equal(legacyRes.ok, false);
    assert.equal(legacyRes.isError, true);
    assert.match(legacyRes.toastText, /v0\.3\.32/);
    assert.match(legacyRes.toastText, /暂不支持远程切换自动更新/);
  });

  test("mock RPC supports tools.setAutoUpdate per host and reflects immediately in host.info and tools.check", async () => {
    const rpc = mockApi.call.bind(mockApi);
    const hostId = "dev-mac";
    const otherHostId = "dev-linux";
    try {
      const enabled = await rpc(hostId, "tools.setAutoUpdate", { autoInstall: true });
      assert.equal(enabled.ok, true);
      assert.equal(enabled.autoInstall, true);
      assert.equal(enabled.tools.guard?.autoInstall, true);

      assert.equal((await rpc(hostId, "host.info", {})).tools?.guard?.autoInstall, true);
      assert.equal((await rpc(hostId, "tools.check", {})).tools?.guard?.autoInstall, true);
      assert.equal((await rpc(otherHostId, "host.info", {})).tools?.guard?.autoInstall, false);

      const disabled = await rpc(hostId, "tools.setAutoUpdate", { autoInstall: false });
      assert.equal(disabled.ok, true);
      assert.equal(disabled.autoInstall, false);
      assert.equal((await rpc(hostId, "host.info", {})).tools?.guard?.autoInstall, false);
    } finally {
      await rpc(hostId, "tools.setAutoUpdate", { autoInstall: false });
    }
  });
});
