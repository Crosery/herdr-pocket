import assert from "node:assert/strict";
import test from "node:test";
import type { HostTools } from "../../../packages/protocol/src/index.ts";

const moduleName = "node:module";
const { registerHooks } = await import(moduleName);
type Context = { parentURL?: string };
const protocol = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const hook = registerHooks({
  resolve(id: string, ctx: Context, next: (id: string, ctx: Context) => { url: string }) {
    if (id === "@herdr-pocket/protocol") return next(protocol, ctx);
    if (ctx.parentURL?.endsWith("/lib/mock.ts") && (id === "./store" || id === "./ansi")) {
      const code =
        id === "./store"
          ? 'export const useSettings={getState:()=>({server:"mock://demo"})},useLive={setState(){}};'
          : "export const isWide=()=>false;";
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(code) };
    }
    return next(id, ctx);
  },
});
const api = await import("../src/lib/hostTools.ts");
const { mockLink } = await import("../src/lib/mock.ts");
hook.deregister();

test("mobile HostTools distinguishes deferred (force-updatable) from armed/rollbackPending (locked), passes force:true on manual update, and formats legacy 0.3.32 busy error", async () => {
  const deferredTools: HostTools = {
    hc: "1.0.0",
    latest: { hc: "1.1.0", hostd: "1.1.0" },
    guard: {
      autoInstall: false,
      staged: {},
      deferred: ["hostd", "hc"],
      busyReasons: ["agent:working(1)"],
    },
  };

  // Deferred hostd is NOT restart-locked -> button must stay enabled for user force-upgrade!
  assert.equal(api.isToolDeferred(deferredTools, "hostd"), true);
  assert.equal(api.isHostdRestartLocked(deferredTools), false);
  const pending = api.pendingToolMessage(deferredTools, "hostd") ?? "";
  assert.match(pending, /等待空闲后更新.*1 个智能体正在运行/);
  assert.doesNotMatch(pending, /agent:working/);

  // Armed / rollbackPending hostd IS restart-locked -> button stays safely disabled.
  assert.equal(
    api.isHostdRestartLocked({
      guard: {
        autoInstall: false,
        staged: {},
        deferred: [],
        hostd: { id: "t1", fromVersion: "1.0.0", toVersion: "1.1.0", status: "armed" },
      },
    }),
    true,
  );
  assert.equal(
    api.isHostdRestartLocked({
      guard: {
        autoInstall: false,
        staged: {},
        deferred: ["hostd"],
        hostd: { id: "t1", fromVersion: "1.0.0", toVersion: "1.1.0", status: "deferred", rollbackPending: true },
      },
    }),
    true,
  );

  // Manual force update transmits force:true and omits mode; batch update omits force and sends mode:"fleet".
  const writes: unknown[] = [];
  const session = api.createHostToolSession("mac-home", new AbortController().signal, async (_id, method, params) => {
    if (method === "host.info") return { version: "1.0.0", tools: deferredTools };
    writes.push({ method, params });
    if (method === "tools.setAutoUpdate") {
      return {
        ok: true,
        autoInstall: (params as any).autoInstall,
        autoCheck: true,
        managedInstall: true,
        triggered: true,
        tools: { ...deferredTools, guard: { ...deferredTools.guard!, autoInstall: (params as any).autoInstall } },
      };
    }
    return {
      jobId: "j1",
      running: false,
      targets: (params as any).targets,
      completed: [{ id: "hc", ok: true, status: "updated", message: "ok" }],
      tools: deferredTools,
      hostVersion: "1.0.0",
      startedAt: 1,
      finishedAt: 2,
    };
  });
  try {
    await session.update({ batch: false, force: true, targets: ["hc"], tools: deferredTools, fromVersion: "1.0.0" });
    await session.update({ batch: true, force: true, targets: ["hc"], tools: deferredTools, fromVersion: "1.0.0" });
    const toggled = await session.setAutoUpdate(true);
    assert.equal(toggled?.autoInstall, true);
    assert.equal(toggled?.triggered, true);
  } finally {
    session.close();
  }

  assert.deepEqual(writes[0], { method: "tools.update", params: { targets: ["hc"], waitMs: 3000, force: true } });
  assert.deepEqual(writes[1], { method: "tools.update", params: { targets: ["hc"], waitMs: 0, mode: "fleet" } });
  assert.deepEqual(writes[2], { method: "tools.setAutoUpdate", params: { autoInstall: true } });

  // Legacy 0.3.32 busy error formatter.
  const guided = api.formatMobileHostdError("当前有活跃任务或操控会话，已暂缓升级，请空闲后重试", "0.3.32");
  assert.match(guided, /v0\.3\.32/);
  assert.match(guided, /hrp update/);
});

test("mobile mock supports per-host tools.setAutoUpdate toggle", async () => {
  const link = mockLink();
  try {
    const res = (await link.call("dev_macbook", "tools.setAutoUpdate", { autoInstall: true }, 0)) as any;
    assert.equal(res.ok, true);
    assert.equal(res.autoInstall, true);
    const info = (await link.call("dev_macbook", "host.info", {}, 0)) as any;
    assert.equal(info.tools?.guard?.autoInstall, true);
    const other = (await link.call("dev_cloud_vps", "host.info", {}, 0)) as any;
    assert.equal(other.tools?.guard?.autoInstall, false);
  } finally {
    link.close();
  }
});
