import assert from "node:assert/strict";
import test from "node:test";
import type { HostTools, RpcResult, ToolUpdateGuard, ToolUpdateRpc } from "../../../packages/protocol/src/index.ts";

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

const guard: ToolUpdateGuard = { autoInstall: false, staged: {}, deferred: [] };
const hostVersion = "1.0.0";
const latest = "1.1.0";
const tools: HostTools = { hc: "hc 1.0.0", latest: { hc: latest, hostd: latest }, guard };
const info = { version: hostVersion, tools };
const completed = {
  jobId: "first",
  hostVersion,
  targets: ["hc"],
  running: false,
  tools,
  completed: [{ id: "hc", ok: true, status: "staged", message: "staged", toVersion: latest }],
};
const batch = { targets: ["hc"] as const, tools, fromVersion: hostVersion, batch: true };

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("a prepared release and the idle queue do not masquerade as live versions or offer duplicate installs", () => {
  const roster: HostTools = {
    ...tools,
    uniflo: hostVersion,
    herdr: hostVersion,
    app: hostVersion,
    latest: { ...tools.latest, uniflo: latest, app: latest, herdr: latest },
    guard: { ...guard, staged: { hc: latest, uniflo: "v1.2.0" }, deferred: ["app", "herdr", "hostd"] },
  };
  const list = () => api.computeHostToolUpdates({ tools: roster, hostVersion });
  assert.deepEqual(list().updateTargets, []);
  assert.equal(list().hostdUpdatable, false);
  assert.equal(roster.hc, "hc 1.0.0");
  assert.equal(api.newerToolVersion(roster, "hc"), null);
  assert.ok(/1\.1\.0.*暂存.*下次启动/.test(api.pendingToolMessage(roster, "hc") ?? ""));
  assert.ok(api.pendingToolMessage(roster, "app")?.includes("空闲"));
  roster.latest!.hc = "1.2.0";
  assert.deepEqual(list().updateTargets, ["hc"]);
  roster.guard!.hostd = {
    id: "ticket",
    fromVersion: hostVersion,
    toVersion: latest,
    status: "deferred",
    rollbackPending: true,
  };
  assert.ok(api.pendingToolMessage(roster, "hostd")?.includes("回滚"));
  roster.guard!.deferred = [];
  assert.equal(list().hostdUpdatable, false);
  roster.guard!.hostd = { ...roster.guard!.hostd, status: "armed", rollbackPending: false };
  assert.equal(list().hostdUpdatable, false);
});

test("batch intent survives a one-item list and an opted-out machine supports explicit fleet, never speculative legacy writes", async () => {
  const writes: unknown[] = [];
  let advertised: HostTools = tools;
  const session = api.createHostToolSession("first", new AbortController().signal, async (_id, method, params) => {
    if (method === "host.info") return { ...info, tools: advertised };
    assert.equal(method, "tools.update");
    writes.push(params);
    return completed;
  });
  try {
    assert.equal((await session.update(batch))?.status, "completed");
    assert.deepEqual(writes, [{ targets: ["hc"], mode: "fleet", waitMs: 0 }]);
    advertised = {};
    assert.equal((await session.update(batch))?.status, "unsupported");
    assert.equal((await session.update({ ...batch, tools: {} }))?.status, "unsupported");
    assert.equal(writes.length, 1);
    assert.equal((await session.update({ ...batch, tools: {}, batch: false }))?.status, "completed");
    assert.equal(writes.length, 2);
    assert.equal(Object.hasOwn(writes[1] as object, "mode"), false);
  } finally {
    session.close();
  }
});

test("single flight on 1024 taps, discarded stale reads and no write after closing or replacing a link", async () => {
  for (const reason of ["close", "replace", "complete"]) {
    const link = new AbortController();
    const load = pending<typeof info>();
    const before = pending<typeof info>();
    let reads = 0,
      writes = 0;
    const session = api.createHostToolSession("first", link.signal, async (id, method) => {
      assert.equal(id, "first");
      if (method === "host.info") return ++reads === 1 ? load.promise : before.promise;
      writes++;
      return completed;
    });
    const loading = session.load();
    const clicks = Array.from({ length: 1024 }, () => session.update(batch));
    assert.equal(reads, 2);
    load.resolve(info);
    assert.equal(await loading, undefined);
    if (reason === "close") session.close();
    if (reason === "replace") link.abort();
    before.resolve(info);
    const results = (await Promise.all(clicks)).filter(Boolean);
    assert.equal(writes, reason === "complete" ? 1 : 0);
    assert.equal(results.length, writes);
    session.close();
    assert.equal(await session.update(batch), undefined);
    assert.equal(reads, 2);
  }
});

test("an interrupted job read switches to the matching receipt and holds the button until health confirmation", async () => {
  const start = { ...completed, targets: ["hostd"], completed: [], handoffId: "ticket", running: true };
  const proof = { id: "ticket", status: "healthy", fromVersion: hostVersion, toVersion: latest };
  const replies: unknown[] = [
    info,
    start,
    null,
    { version: latest, tools: { guard: { ...guard, hostd: { ...proof, status: "armed" } } } },
    { version: latest, tools: { guard: { ...guard, hostd: proof } } },
  ];
  const methods: string[] = [];
  const session = api.createHostToolSession("first", new AbortController().signal, async (_id, method, params) => {
    methods.push(method);
    if (method === "tools.updateStatus") assert.deepEqual(params, { jobId: "first" });
    return replies.shift();
  });
  const progress: boolean[] = [];
  const result = await session.update({
    ...batch,
    targets: ["hostd"],
    sleep: async () => {},
    onProgress: (_snap, restarting) => progress.push(restarting),
  });
  assert.equal(result?.status, "completed");
  assert.equal(result?.snapshot?.hostVersion, latest);
  assert.ok(progress.includes(true));
  assert.deepEqual(methods, ["host.info", "tools.update", "tools.updateStatus", "host.info", "host.info"]);
  session.close();
});

test("mobile demo distinguishes the live program, staged files, deferred tools and confirmed restart", async () => {
  const link = mockLink();
  try {
    const host = "dev_macbook";
    const rpc = link.call.bind(link) as ToolUpdateRpc;
    const before = await rpc(host, "host.info", {}, 0);
    const check = (await link.call(host, "tools.check", {}, 0)) as RpcResult<"tools.check">;
    assert.equal(check.hostVersion, before.version);
    assert.deepEqual(check.tools.guard, guard);
    const rejected = await rpc(host, "tools.update", { targets: ["hc"], mode: "automatic" }, 0).catch(
      (error: unknown) => error,
    );
    assert.ok(rejected instanceof Error && rejected.message.includes("自动安装"));
    const session = api.createHostToolSession(host, new AbortController().signal, link.call.bind(link));
    const deferred = await session.update({
      tools: check.tools,
      fromVersion: before.version,
      targets: ["hostd", "hc", "app"],
      batch: true,
    });
    assert.equal(deferred?.status, "deferred");
    assert.equal(deferred?.snapshot?.tools.hc, before.tools?.hc);
    assert.equal(deferred?.snapshot?.tools.guard?.staged.hc, check.tools.latest?.hc);
    assert.deepEqual(deferred?.snapshot?.tools.guard?.deferred, ["app", "hostd"]);
    assert.equal(await rpc(host, "tools.updateStatus", { jobId: "other" }, 0), null);
    assert.equal(
      (await rpc(host, "tools.updateStatus", { jobId: deferred!.snapshot!.jobId }, 0))?.jobId,
      deferred?.snapshot?.jobId,
    );
    session.close();
    const second = "dev_cloud_vps";
    const other = await rpc(second, "host.info", {}, 0);
    const next = api.createHostToolSession(second, new AbortController().signal, link.call.bind(link));
    const result = await next.update({
      batch: true,
      tools: other.tools,
      fromVersion: other.version,
      targets: ["hostd", "uniflo"],
    });
    assert.equal(result?.status, "completed", result?.message);
    assert.equal(result?.receipt?.status, "healthy");
    assert.equal(result?.snapshot?.hostVersion, other.tools?.latest?.hostd);
    assert.equal(result?.snapshot?.tools.uniflo, other.tools?.uniflo);
    assert.equal(result?.snapshot?.tools.guard?.staged.uniflo, other.tools?.latest?.uniflo);
    next.close();
  } finally {
    link.close();
  }
});

test("a legacy inventory fallback cannot cross an aborted link or replace a newer refresh", async () => {
  for (const action of ["replace", "refresh", "fallback"]) {
    const first = pending<void>();
    const link = new AbortController();
    const calls: string[] = [];
    const session = api.createHostToolSession("first", link.signal, async (_id, method) => {
      calls.push(method);
      if (method === "host.info") return info;
      if (calls.length === 1) {
        await first.promise;
        throw new Error("older host");
      }
      return { hostVersion: latest, tools };
    });
    const loading = session.load(true);
    if (action === "replace") link.abort();
    if (action === "refresh") assert.equal((await session.load(true))?.hostVersion, latest);
    first.resolve();
    assert.equal((await loading)?.hostVersion, action === "fallback" ? hostVersion : undefined);
    assert.equal(calls.filter((m) => m === "host.info").length, action === "fallback" ? 1 : 0);
    session.close();
  }
});
