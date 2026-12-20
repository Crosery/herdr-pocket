import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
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
  load(url, context, nextLoad) {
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

const {
  clearLocalHostCoUpgradeEntry,
  closeIdleBrowserSpacesForLegacyUpgrade,
  CO_UPGRADE_FAILED_COOLDOWN_MS,
  dismissHostUpgrade,
  dispatchHostToolUpdate,
  executeSuiteHostUpdate,
  formatHostdUpgradeError,
  hostUpgradeStore,
  maybeAutoUpgradeLocalHost,
  resetLocalHostCoUpgradeDedup,
  startHostdUpgrade,
  toggleHostAutoUpdate,
} = await import(hostUpgradeUrl);
const { describeHostGuard, isLegacyBusyHostdFailure } = await import("../src/views/settings/toolVersionsModel.ts");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { HostToolCard, ToolVersionsSection } = await import("../src/views/settings/ToolVersions.tsx");
const { startAutoUpdateChecks } = await import("../src/lib/updates.ts");
hook.deregister();

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const baseConfig = clientConfigStore.get();

describe("Desktop update force-flag, truthful suite tracking, coUpgrades cooldown, unmanaged honesty, and real UI rendering", () => {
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
    (globalThis as any).window = {
      __TAURI_INTERNALS__: {},
      __POCKET_APP_VERSION__: "0.3.45",
      addEventListener() {},
      removeEventListener() {},
    };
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
        "mac-remote": { id: "mac-remote", name: "公司 Mac", kind: "host", platform: "darwin", version: "0.3.44", online: true },
      },
    }));
  });

  afterEach(() => {
    resetLocalHostCoUpgradeDedup();
    dismissHostUpgrade("mac-home");
    dismissHostUpgrade("mac-remote");
    delete (globalThis as any).__testUpdateAutoRpc;
    delete (globalThis as any).window;
    clientConfigStore.set(baseConfig);
    liveStore.set((s) => ({ ...s, devices: {} }));
  });

  test("executeSuiteHostUpdate truthfully polls non-hostd jobs and surfaces hostd/component failures instead of swallowing errors", async () => {
    // Case 1: non-hostd polls tools.updateStatus until completion with a failed item + hostd fails in hostUpgradeStore.
    let statusPolls = 0;
    const outcome = await executeSuiteHostUpdate(
      {
        hostId: "mac-home",
        hostName: "家里的 Mac",
        targets: ["hc", "uniflo", "hostd"],
        fromVersion: "0.3.32",
        targetVersion: "0.3.45",
      },
      {
        pollIntervalMs: 0,
        sleep: async () => {},
        rpc: (async (_hostId: string, method: string, params: any) => {
          if (method === "tools.update") {
            assert.equal(params.force, true);
            assert.deepEqual(params.targets, ["hc", "uniflo"]);
            return {
              jobId: "j-suite-1",
              running: true,
              targets: ["hc", "uniflo"],
              completed: [],
              tools: {},
              hostVersion: "0.3.32",
              startedAt: 1,
            };
          }
          if (method === "tools.updateStatus") {
            statusPolls += 1;
            assert.equal(params.jobId, "j-suite-1");
            return {
              jobId: "j-suite-1",
              running: false,
              targets: ["hc", "uniflo"],
              completed: [
                { id: "hc", ok: true, status: "updated", message: "hc updated" },
                { id: "uniflo", ok: false, status: "failed", message: "checksum mismatch" },
              ],
              tools: {},
              hostVersion: "0.3.32",
              startedAt: 1,
              finishedAt: 2,
            };
          }
          throw new Error(`unexpected method ${method}`);
        }) as any,
        runHostd: async (hostId, hostName, opts) => {
          assert.equal(opts?.force, true);
          // Simulate startHostdUpgrade writing failure into store without throwing (real behavior).
          hostUpgradeStore.set((cur) => ({
            ...cur,
            byHost: {
              ...cur.byHost,
              [hostId]: {
                hostId,
                hostName,
                phase: "failed",
                message: "旧版后台（v0.3.32）将打开的浏览器空间误判为繁忙",
                startedAt: 1,
                updatedAt: 2,
                sawOffline: false,
              },
            },
          }));
        },
      },
    );

    assert.equal(statusPolls, 1, "must poll tools.updateStatus while non-hostd job is running");
    assert.equal(outcome.ok, false, "suite update must NEVER report ok when component or hostd failed");
    assert.equal(outcome.completedCount, 1);
    assert.equal(outcome.inProgressCount, 0);
    assert.equal(outcome.updatedCount, 1);
    assert.equal(outcome.errors.length, 2);
    assert.match(outcome.errors[0]!, /uniflo: checksum mismatch/);
    assert.match(outcome.errors[1]!, /0\.3\.32/);

    // Case 2: Non-hostd finishes + hostd is restarting -> inProgressCount=1 (not prematurely counted as completed) & onToast forwarded.
    dismissHostUpgrade("mac-home");
    let forwardedToast: ((text: string, isError?: boolean) => void) | undefined;
    const myToast = () => {};
    const restartingOutcome = await executeSuiteHostUpdate(
      {
        hostId: "mac-home",
        hostName: "家里的 Mac",
        targets: ["hc", "hostd"],
        fromVersion: "0.3.44",
        targetVersion: "0.3.45",
        onToast: myToast,
      },
      {
        rpc: (async () => ({
          jobId: "j-suite-2",
          running: false,
          targets: ["hc"],
          completed: [{ id: "hc", ok: true, status: "updated", message: "ok" }],
          tools: {},
          hostVersion: "0.3.44",
          startedAt: 1,
          finishedAt: 2,
        })) as any,
        runHostd: async (hostId, hostName, opts) => {
          forwardedToast = opts?.onToast;
          hostUpgradeStore.set((cur) => ({
            ...cur,
            byHost: {
              ...cur.byHost,
              [hostId]: {
                hostId,
                hostName,
                phase: "restarting",
                message: "restarting",
                startedAt: 1,
                updatedAt: 2,
                sawOffline: false,
              },
            },
          }));
        },
      },
    );
    assert.equal(forwardedToast, myToast, "executeSuiteHostUpdate must forward onToast to runHostd");
    assert.equal(restartingOutcome.ok, true);
    assert.equal(restartingOutcome.errors.length, 0);
    assert.equal(restartingOutcome.completedCount, 1);
    assert.equal(restartingOutcome.inProgressCount, 1);
    assert.equal(restartingOutcome.updatedCount, 2);

    // Case 3: Both non-hostd and hostd reach settled done -> completedCount=2, inProgressCount=0.
    dismissHostUpgrade("mac-home");
    const doneOutcome = await executeSuiteHostUpdate(
      {
        hostId: "mac-home",
        hostName: "家里的 Mac",
        targets: ["hc", "hostd"],
        fromVersion: "0.3.45",
        targetVersion: "0.3.45",
      },
      {
        rpc: (async () => ({
          jobId: "j-suite-3",
          running: false,
          targets: ["hc"],
          completed: [{ id: "hc", ok: true, status: "up_to_date", message: "ok" }],
          tools: {},
          hostVersion: "0.3.45",
          startedAt: 1,
          finishedAt: 2,
        })) as any,
        runHostd: async (hostId, hostName) => {
          hostUpgradeStore.set((cur) => ({
            ...cur,
            byHost: {
              ...cur.byHost,
              [hostId]: {
                hostId,
                hostName,
                phase: "done",
                message: "已是最新版本",
                startedAt: 1,
                updatedAt: 2,
                sawOffline: false,
              },
            },
          }));
        },
      },
    );
    assert.equal(doneOutcome.ok, true);
    assert.equal(doneOutcome.completedCount, 2);
    assert.equal(doneOutcome.inProgressCount, 0);
    assert.equal(doneOutcome.updatedCount, 2);
  });

  test("startHostdUpgrade & closeIdleBrowserSpacesForLegacyUpgrade send force:true and provide 1-click legacy 0.3.32 recovery", async () => {
    const toasts: Array<{ text: string; isError?: boolean }> = [];
    rpcResponder = async (_hostId, method, params) => {
      if (method === "tools.update") {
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
      }
      if (method === "browser.status") {
        return {
          spaces: [
            { id: "sp-idle-ok", ownership: "user" },
            { id: "sp-active-agent", ownership: "agentWorking" },
            { id: "sp-fail-reject", ownership: "user" },
          ],
        };
      }
      if (method === "browser.act") {
        assert.equal(params.op, "finish", "must send real protocol op 'finish', never nonexistent 'close_space'");
        assert.equal(params.actor, "user");
        assert.notEqual(params.spaceId, "sp-active-agent", "must skip actively working agent spaces");
        if (params.spaceId === "sp-fail-reject") throw new Error("simulated browser close failure");
        return { ok: true };
      }
      return {};
    };

    await dispatchHostToolUpdate({
      hostId: "mac-home",
      hostName: "家里的 Mac",
      targets: ["hostd"],
      fromVersion: "0.3.32",
      targetVersion: "0.3.45",
      force: true,
      onToast: (text, isError) => toasts.push({ text, isError }),
      runHostd: startHostdUpgrade,
    });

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
    assert.equal(toasts[0]?.isError, true);

    const closed = await closeIdleBrowserSpacesForLegacyUpgrade("mac-home", (globalThis as any).__testUpdateAutoRpc);
    assert.equal(closed.closedCount, 1, "must only count responses where res?.ok === true");
    assert.equal(closed.skippedActiveCount, 1, "must skip agentWorking spaces");
    assert.equal(closed.failedCount, 1, "must count thrown/failed closes as failedCount, not closedCount");
    assert.equal(closed.error, undefined);
    assert.equal(formatHostdUpgradeError("网络连接超时", "0.3.32"), "网络连接超时");
  });

  test("maybeAutoUpgradeLocalHost releases coUpgrades immediately on deferred, cools down transiently on failed, and unblocks on explicit clear", async () => {
    let clock = 1_700_000_000_000;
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

    // Attempt 1 -> deferred -> immediately unlocked.
    assert.equal(maybeAutoUpgradeLocalHost({ now: () => clock }), true);
    await turn();
    await turn();
    assert.equal(updateAttempt, 1);

    // Attempt 2 -> failed -> bounded cooldown prevents spam immediately after.
    assert.equal(maybeAutoUpgradeLocalHost({ now: () => clock }), true);
    await turn();
    await turn();
    assert.equal(updateAttempt, 2);
    assert.equal(maybeAutoUpgradeLocalHost({ now: () => clock + 1_000 }), false, "within cooldown stays deduplicated");

    // After CO_UPGRADE_FAILED_COOLDOWN_MS elapses, retries automatically without restarting the app!
    clock += CO_UPGRADE_FAILED_COOLDOWN_MS + 1;
    assert.equal(maybeAutoUpgradeLocalHost({ now: () => clock }), true, "failed coUpgrade unblocks after cooldown");
    await turn();
    await turn();
    assert.equal(updateAttempt, 3);

    // Explicit clearLocalHostCoUpgradeEntry unblocks immediately regardless of cooldown.
    clearLocalHostCoUpgradeEntry("mac-home");
    assert.equal(maybeAutoUpgradeLocalHost({ now: () => clock }), true);
    await turn();
    await turn();
    assert.equal(updateAttempt, 4);
  });

  test("toggleHostAutoUpdate handles managed on/off, unmanaged source-checkout honesty, and legacy 0.3.32 unknown method", async () => {
    let localTriggers = 0;
    rpcResponder = async (_hostId, method, params) => {
      assert.equal(method, "tools.setAutoUpdate");
      return {
        ok: true,
        autoInstall: params.autoInstall,
        autoCheck: true,
        managedInstall: true,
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

    // Unmanaged source checkout MUST NOT lie as enabled.
    rpcResponder = async () => ({
      ok: false,
      autoInstall: false,
      autoCheck: false,
      managedInstall: false,
      triggered: false,
      message: "当前电脑以源码/非托管目录运行，无法自动更新后台服务，请在该电脑手动更新",
      tools: { guard: { autoInstall: false, managedInstall: false, staged: {}, deferred: [] } },
    });
    const unmanagedRes = await toggleHostAutoUpdate({
      hostId: "mac-home",
      hostName: "家里的 Mac",
      hostVersion: "0.3.45",
      next: true,
    });
    assert.equal(unmanagedRes.ok, false);
    assert.equal(unmanagedRes.autoInstall, false);
    assert.equal(unmanagedRes.managedInstall, false);
    assert.equal(unmanagedRes.isError, true);
    assert.match(unmanagedRes.toastText, /源码\/非托管目录/);

    // Legacy 0.3.32 returning unknown method.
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
  });

  test("HostToolCard & ToolVersionsSection render local badge, interactive PocketSwitch, unmanaged chip, busyReasons, and legacy 0.3.32 recovery button cleanly with valid CSS tokens", () => {
    // 1) Local managed host card with interactive PocketSwitch + busyReasons deferred strip.
    const managedHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(HostToolCard, {
          host: { id: "mac-home", name: "家里的 Mac", kind: "host", platform: "darwin", version: "0.3.44", online: true },
          isLocalHost: true,
          entry: {
            seq: 1,
            hostVersion: "0.3.44",
            tools: {
              hc: "0.1.23",
              latest: { hc: "0.1.24", hostd: "0.3.45", checkedAt: Date.now() },
              guard: {
                autoInstall: false,
                managedInstall: true,
                staged: {},
                deferred: ["hostd"],
                busyReasons: ["agent:working(1)"],
              },
            },
          },
          deviceVersionSeq: 1,
          fleetRunning: false,
          fleetResult: undefined,
          onRefresh: async () => {},
        }),
      ),
    );
    assert.match(managedHtml, /data-testid="host-local-badge-mac-home"/);
    assert.match(managedHtml, /本机/);
    assert.match(managedHtml, /data-testid="host-auto-update-toggle-mac-home"/);
    assert.match(managedHtml, /role="switch"/);
    assert.match(managedHtml, /1 个智能体正在运行/);
    assert.doesNotMatch(managedHtml, /agent:working\(1\)/);

    // 2) Unmanaged source checkout card NEVER renders green "本机自动更新：已开启".
    const unmanagedView = describeHostGuard({
      guard: { autoInstall: true, managedInstall: false, staged: {}, deferred: [] },
    });
    assert.equal(unmanagedView.managedInstall, false);
    assert.equal(unmanagedView.autoInstall, false);
    const unmanagedHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(HostToolCard, {
          host: { id: "dev-git", name: "开发机", kind: "host", platform: "darwin", version: "0.3.45", online: true },
          isLocalHost: false,
          entry: {
            seq: 1,
            hostVersion: "0.3.45",
            tools: { guard: { autoInstall: false, managedInstall: false, staged: {}, deferred: [] } },
          },
          deviceVersionSeq: 1,
          fleetRunning: false,
          fleetResult: undefined,
          onRefresh: async () => {},
        }),
      ),
    );
    assert.match(unmanagedHtml, /data-testid="host-guard-unmanaged-dev-git"/);
    assert.match(unmanagedHtml, /源码目录（不支持自动更新）/);
    assert.doesNotMatch(unmanagedHtml, /本机自动更新：已开启/);

    // 3) Legacy 0.3.32 busy failure renders 1-click "关闭空闲空间并重试" + "复制 hrp update".
    hostUpgradeStore.set({
      tick: 0,
      byHost: {
        "mac-home": {
          hostId: "mac-home",
          hostName: "家里的 Mac",
          phase: "failed",
          fromVersion: "0.3.32",
          targetVersion: "0.3.45",
          message: formatHostdUpgradeError("当前有活跃任务或操控会话，已暂缓升级，请空闲后重试", "0.3.32"),
          startedAt: 1,
          updatedAt: 2,
          sawOffline: false,
        },
      },
    });
    const legacyBusyHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(HostToolCard, {
          host: { id: "mac-home", name: "家里的 Mac", kind: "host", platform: "darwin", version: "0.3.32", online: true },
          isLocalHost: true,
          entry: { seq: 1, hostVersion: "0.3.32", tools: { guard: { autoInstall: false, staged: {}, deferred: [] } } },
          deviceVersionSeq: 1,
          fleetRunning: false,
          fleetResult: undefined,
          onRefresh: async () => {},
        }),
      ),
    );
    assert.match(legacyBusyHtml, /data-testid="host-legacy-busy-hint-mac-home"/);
    assert.match(legacyBusyHtml, /data-testid="host-legacy-close-retry-mac-home"/);
    assert.match(legacyBusyHtml, /关闭空闲空间并重试/);
    assert.match(legacyBusyHtml, /data-testid="host-copy-upgrade-cmd-mac-home"/);

    // 4) ToolVersionsSection renders full-suite button and both host cards cleanly.
    const sectionHtml = renderToStaticMarkup(createElement(ToastProvider, null, createElement(ToolVersionsSection)));
    assert.match(sectionHtml, /data-testid="suite-update-all-btn"/);
    assert.match(sectionHtml, /data-testid="tool-host-card-mac-home"/);
    assert.match(sectionHtml, /data-testid="tool-host-card-mac-remote"/);

    // 5) Every CSS variable referenced in .tool-local-chip / .tool-guard-chip is genuinely defined in tokens.css/themes.ts.
    const appCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/app.css"), "utf8");
    const tokensCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/tokens.css"), "utf8");
    const themesTs = readFileSync(resolve(DESKTOP_ROOT, "src/lib/themes.ts"), "utf8");
    const definedVars = new Set<string>([
      ...Array.from(tokensCss.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g), (m) => m[1]!),
      ...Array.from(themesTs.matchAll(/["'](--[a-zA-Z0-9-]+)["']\s*:/g), (m) => m[1]!),
      "--ts",
    ]);
    const blockStart = appCss.indexOf(".tool-local-chip");
    const blockEnd = appCss.indexOf(".tool-host-btns", blockStart);
    assert.ok(blockStart > 0 && blockEnd > blockStart);
    const chipCss = appCss.slice(blockStart, blockEnd);
    for (const m of chipCss.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g)) {
      assert.ok(definedVars.has(m[1]!), `CSS variable ${m[1]} in .tool-guard-chip/.tool-local-chip must be defined`);
    }
  });

  test("startAutoUpdateChecks triggers auto check when autoCheck transitions false->true while autoInstall is already true", async () => {
    delete (globalThis as any).window;
    clientConfigStore.set({
      ...baseConfig,
      loaded: true,
      config: { ...baseConfig.config, update: { ...baseConfig.config.update, autoCheck: false, autoInstall: true } },
    });
    const reasons: string[] = [];
    const stop = startAutoUpdateChecks(async (reason) => {
      reasons.push(reason);
      return null;
    });
    try {
      assert.deepEqual(reasons, []);
      clientConfigStore.set({
        ...baseConfig,
        loaded: true,
        config: { ...baseConfig.config, update: { ...baseConfig.config.update, autoCheck: true, autoInstall: true } },
      });
      await turn();
      assert.deepEqual(reasons, ["auto"]);
    } finally {
      stop();
    }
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
