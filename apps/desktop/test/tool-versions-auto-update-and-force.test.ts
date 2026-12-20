import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  dispatchHostToolUpdate,
  formatHostdUpgradeError,
  type HostUpgradeEntry,
} from "../src/lib/hostUpgrade.ts";
import { mockApi } from "../src/lib/mock.ts";
import { isLegacyBusyHostdFailure } from "../src/views/settings/toolVersionsModel.ts";

describe("ToolVersions interactive per-host auto-update toggle and force-update wiring", () => {
  test("ToolVersions.tsx upgrades per-host auto-update chip to interactive PocketSwitch calling tools.setAutoUpdate and passes force:true on manual/suite updates", () => {
    const tvSrc = readFileSync(new URL("../src/views/settings/ToolVersions.tsx", import.meta.url), "utf8");

    // 1. Per-host interactive PocketSwitch with required data-testid and tools.setAutoUpdate RPC.
    assert.match(tvSrc, /<PocketSwitch[\s\S]*?data-testid=\{`host-auto-update-toggle-\$\{host\.id\}`\}/);
    assert.match(tvSrc, /rpcCall\s*\(\s*host\.id\s*,\s*"tools\.setAutoUpdate"\s*,\s*\{\s*autoInstall:\s*next\s*\}/);
    // Friendly error handling when targeting an older daemon (e.g. 0.3.32) that lacks tools.setAutoUpdate.
    assert.match(tvSrc, /暂不支持远程切换自动更新/);

    // 2. Manual single-target, force-now, and full-suite updates explicitly pass force: true.
    const forceMatches = tvSrc.match(/\bforce:\s*true\b/g) ?? [];
    assert.ok(
      forceMatches.length >= 5,
      `expected force:true across single, force-now, suite, and non-hostd manual paths, got ${forceMatches.length}`,
    );

    // 3. Legacy busy daemon guidance strip with one-click copyable hrp update command.
    assert.match(tvSrc, /data-testid=\{`host-legacy-busy-hint-\$\{host\.id\}`\}/);
    assert.match(tvSrc, /data-testid=\{`host-copy-upgrade-cmd-\$\{host\.id\}`\}/);
    assert.match(tvSrc, /复制 hrp update/);
  });

  test("dispatchHostToolUpdate forwards force:true to runHostd while omitting it when unspecified", async () => {
    const received: Array<{ force?: boolean; targets?: string[] }> = [];
    await dispatchHostToolUpdate({
      hostId: "mac-home",
      hostName: "家里的 Mac",
      targets: ["hc", "hostd"],
      fromVersion: "0.3.32",
      targetVersion: "0.3.45",
      force: true,
      runNonHostd: async (targets) => {
        received.push({ targets });
      },
      runHostd: async (_id, _name, opts) => {
        received.push({ force: opts.force });
      },
    });
    assert.deepEqual(received, [{ targets: ["hc"] }, { force: true }]);

    const nonForce: Array<boolean | undefined> = [];
    await dispatchHostToolUpdate({
      hostId: "mac-home",
      hostName: "家里的 Mac",
      targets: ["hostd"],
      runHostd: async (_id, _name, opts) => {
        nonForce.push(opts.force);
      },
    });
    assert.deepEqual(nonForce, [undefined]);
  });

  test("formatHostdUpgradeError & isLegacyBusyHostdFailure translate legacy 0.3.32 busy rejection into actionable guidance", () => {
    const raw = "当前有活跃任务或操控会话，已暂缓升级，请空闲后重试";
    const formatted = formatHostdUpgradeError(raw, "0.3.32");
    assert.match(formatted, /v0\.3\.32/);
    assert.match(formatted, /hrp update/);
    assert.match(formatted, /误判为繁忙/);

    const failedEntry: HostUpgradeEntry = {
      hostId: "mac-home",
      hostName: "家里的 Mac",
      phase: "failed",
      fromVersion: "0.3.32",
      targetVersion: "0.3.45",
      message: formatted,
      startedAt: 1,
      updatedAt: 2,
      sawOffline: false,
    };
    assert.equal(isLegacyBusyHostdFailure(failedEntry), true);
    assert.equal(isLegacyBusyHostdFailure({ ...failedEntry, phase: "done" }), false);
    assert.equal(isLegacyBusyHostdFailure({ ...failedEntry, message: "网络连接超时" }), false);
    assert.equal(formatHostdUpgradeError("网络连接超时", "0.3.32"), "网络连接超时");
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
      assert.equal((await rpc(hostId, "tools.check", {})).tools.guard?.autoInstall, true);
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
