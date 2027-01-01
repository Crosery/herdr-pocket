import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import browser from "../../plugins/pocket/ai-browser/index.ts";
import computer from "../../plugins/pocket/computer-use/index.ts";
import {
  parseClientConfig, parseConfigText, withConfigValue,
  type ClientConfig, type PluginManifest, type RpcMethods, type RpcResult,
} from "../../packages/protocol/src/index.ts";
import type { BrowserPluginOptions } from "../../apps/hostd/src/browserPlugin.ts";
import type { ComputerUsePluginOptions } from "../../apps/hostd/src/computerUsePlugin.ts";

// The entry points declare the config routes; hostd owns the action gates.
// Resolve its module-level path constants away from the developer's profile.
// Nothing creates the directory: configuration and both engines stay in memory.
async function hostGates() {
  const sandbox = join(tmpdir(), randomUUID());
  const keys = ["ATMAMIS_HOME", "ATMAMIS_STATE"];
  const before = keys.map(key => process.env[key]);
  try {
    for (const key of keys) process.env[key] = sandbox;
    const { runBrowserAct } = await import("../../apps/hostd/src/browserPlugin.ts");
    const { runComputerUseAct } = await import("../../apps/hostd/src/computerUsePlugin.ts");
    return { runBrowserAct, runComputerUseAct };
  } finally {
    keys.forEach((key, index) => {
      const previous = before[index];
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

const { runBrowserAct, runComputerUseAct } = await hostGates();

function route(plugin: PluginManifest) {
  assert.ok(plugin.configKey, plugin.id);
  return plugin.configKey;
}

function toggle(raw: unknown, plugin: PluginManifest, text: string) {
  const key = route(plugin);
  const parsed = parseConfigText(key, text);
  assert.ok("value" in parsed, key);
  return withConfigValue(raw, key, parsed.value);
}

// The host's fallback for an absent override is to read a config file. Even a
// regression in the parser must fail this test before it reaches that fallback.
function activation(value: boolean) {
  assert.equal(typeof value, "boolean");
  return value;
}

function memoryHost() {
  const calls: string[] = [];
  const browserRequest = { op: "snapshot", spaceId: "preview" } as const;
  const computerRequest = { tool: "list_apps", actor: "user" } as const;
  const browserResult: RpcResult<"browser.act"> = {
    ok: true, spaceId: browserRequest.spaceId, page: "current", ownership: "user", snapshot: "项目概览",
  };
  const computerResult: RpcResult<"cu.act"> = {
    ok: true, sessionId: "preview", platform: "linux", mode: "background", ownership: "user",
    tool: computerRequest.tool, content: [{ type: "text", text: "文档编辑器" }],
  };
  let failed = false;
  const browserEngine = {
    async act(params: RpcMethods["browser.act"]["params"]) {
      calls.push(params.op);
      assert.deepEqual(params, browserRequest);
      if (failed) throw new Error("页面未打开");
      return browserResult;
    },
  } as BrowserPluginOptions["engine"];
  const computerEngine = {
    async act(params: RpcMethods["cu.act"]["params"]) {
      calls.push(params.tool);
      assert.deepEqual(params, computerRequest);
      if (failed) throw Object.assign(new Error("设备已离线"), { code: "offline" });
      return computerResult;
    },
  } as ComputerUsePluginOptions["engine"];
  return {
    calls, browserResult, computerResult,
    fail(value: boolean) { failed = value; },
    snapshot: (cfg: ClientConfig) => runBrowserAct(browserRequest, {
      engine: browserEngine, inHostd: true, enabledOverride: activation(cfg.plugins.aiBrowser),
    }),
    apps: (cfg: ClientConfig) => runComputerUseAct(computerRequest, {
      engine: computerEngine, inHostd: true, enabledOverride: activation(cfg.plugins.computerUse),
    }),
  };
}

async function refuses(action: Promise<unknown>, plugin: PluginManifest) {
  await assert.rejects(action, (error: Error & { code?: string }) => {
    assert.equal(error.code, "unsupported");
    assert.ok(error.message.includes(route(plugin)), "拒绝时应指出用户实际可以修改的开关");
    return true;
  });
}

test("只启用用户选择的插件；重载后独立生效，关闭或恢复默认立即阻止后续调用", async () => {
  const host = memoryHost();
  const reload = (raw: unknown) => {
    const { config, problems } = parseClientConfig(JSON.parse(JSON.stringify(raw)));
    assert.deepEqual(problems, []);
    return config;
  };
  const initial = reload({});
  assert.equal(initial.plugins.aiBrowser, browser.defaultEnabled);
  assert.equal(initial.plugins.computerUse, computer.defaultEnabled);
  await refuses(host.snapshot(initial), browser);
  await refuses(host.apps(initial), computer);
  assert.deepEqual(host.calls, []);

  const browserOnly = toggle({}, browser, "on");
  const first = reload(browserOnly);
  assert.deepEqual(await host.snapshot(first), host.browserResult);
  await refuses(host.apps(first), computer);

  const both = toggle(browserOnly, computer, "on");
  const computerOnly = toggle(both, browser, "off");
  const second = reload(computerOnly);
  await refuses(host.snapshot(second), browser);
  assert.deepEqual(await host.apps(second), host.computerResult);
  const reset = reload(withConfigValue(computerOnly, route(computer), undefined));
  await refuses(host.apps(reset), computer);
  assert.deepEqual(host.calls, ["snapshot", "list_apps"]);
});

test("单个开关损坏时仅该插件回退关闭，另一插件不受影响", async () => {
  const host = memoryHost();
  const both = toggle(toggle({}, browser, "on"), computer, "on");
  for (const broken of [browser, computer]) {
    const key = route(broken);
    const { config, problems } = parseClientConfig(withConfigValue(both, key, "invalid"));
    assert.ok(problems.some(problem => problem.key === key && problem.level === "error"));
    if (broken === browser) {
      await refuses(host.snapshot(config), browser);
      assert.deepEqual(await host.apps(config), host.computerResult);
    } else {
      await refuses(host.apps(config), computer);
      assert.deepEqual(await host.snapshot(config), host.browserResult);
    }
  }
  assert.deepEqual(host.calls, ["list_apps", "snapshot"]);
});

test("页面丢失与设备离线分开反馈，不自动重放；用户重试可拿到各自的结果", async () => {
  const host = memoryHost();
  const { config } = parseClientConfig(toggle(toggle({}, browser, "on"), computer, "on"));
  host.fail(true);
  await assert.rejects(host.snapshot(config), { code: "not_found", message: "页面未打开" });
  await assert.rejects(host.apps(config), { code: "offline", message: "设备已离线" });
  assert.deepEqual(host.calls, ["snapshot", "list_apps"]);
  host.fail(false);
  assert.deepEqual(await host.apps(config), host.computerResult);
  assert.deepEqual(await host.snapshot(config), host.browserResult);
  assert.deepEqual(host.calls, ["snapshot", "list_apps", "list_apps", "snapshot"]);
});
