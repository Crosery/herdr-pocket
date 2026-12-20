import assert from "node:assert/strict";
import test from "node:test";

const moduleName = "node:module";
const { registerHooks } = await import(moduleName);
type Context = { parentURL?: string };
const protocol = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const hook = registerHooks({
  resolve(id: string, ctx: Context, next: (id: string, ctx: Context) => { url: string }) {
    if (id === "@herdr-pocket/protocol") return next(protocol, ctx);
    return next(id, ctx);
  },
});
const {
  createHostToolSession,
  formatMobileHostdError,
  isMobileLegacyBusyError,
} = await import("../src/lib/hostTools.ts");
hook.deregister();

test("formatMobileHostdError and isMobileLegacyBusyError accurately describe all legacy blockers", () => {
  const formatted = formatMobileHostdError("当前有活跃任务或操控会话，已暂缓升级", "0.3.32");
  assert.equal(isMobileLegacyBusyError(formatted), true);
  assert.match(formatted, /v0\.3\.32/);
  assert.match(formatted, /预览流/);
  assert.match(formatted, /浏览器空间/);
  assert.match(formatted, /hrp update/);
  assert.equal(isMobileLegacyBusyError("网络超时"), false);
});

test("closeIdleBrowserSpacesForLegacyUpgrade calls real browser.act finish and skips agentWorking spaces", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const link = new AbortController();
  const session = createHostToolSession("host-legacy", link.signal, async (_id, method, params) => {
    calls.push({ method, params: params as Record<string, unknown> });
    if (method === "browser.status") {
      return {
        spaces: [
          { id: "idle-1", ownership: "user" },
          { id: "busy-2", ownership: "agentWorking" },
          { id: "idle-3", ownership: "idle" },
        ],
      };
    }
    if (method === "browser.act") {
      return { ok: params && (params as { spaceId?: string }).spaceId !== "idle-3" };
    }
    return {};
  });

  const res = await session.closeIdleBrowserSpacesForLegacyUpgrade();
  assert.equal(res.closedCount, 1);
  assert.equal(res.skippedActiveCount, 1);
  assert.equal(res.failedCount, 1);
  assert.deepEqual(
    calls.filter((c) => c.method === "browser.act").map((c) => c.params),
    [
      { op: "finish", spaceId: "idle-1", actor: "user" },
      { op: "finish", spaceId: "idle-3", actor: "user" },
    ],
  );
});

test("mobile legacy retry suspends own portal streams until hostd enters restarting or settles", async () => {
  const events: string[] = [];
  let polls = 0;
  const link = new AbortController();
  const session = createHostToolSession(
    "host-legacy",
    link.signal,
    async (_id, method) => {
      events.push(`rpc:${method}`);
      if (method === "tools.update") {
        assert.equal(events.includes("suspend:host-legacy"), true, "portal must be suspended before retry RPC");
        assert.equal(events.includes("resume:host-legacy"), false, "portal must stay suspended during update");
        return {
          jobId: "job-m1",
          running: true,
          handoffId: "ho-m1",
          targets: ["hostd"],
          completed: [],
          tools: {},
          hostVersion: "0.3.32",
          startedAt: 1,
        };
      }
      if (method === "tools.updateStatus") {
        polls += 1;
        assert.equal(events.includes("resume:host-legacy"), false, "portal must remain suspended while downloading before restart");
        return {
          jobId: "job-m1",
          running: false,
          handoffId: "ho-m1",
          targets: ["hostd"],
          completed: [
            {
              id: "hostd",
              ok: true,
              status: "restarting",
              fromVersion: "0.3.32",
              toVersion: "0.3.44",
              handoffId: "ho-m1",
              message: "正在重启至 v0.3.44",
            },
          ],
          tools: {},
          hostVersion: "0.3.32",
          startedAt: 1,
          finishedAt: 2,
        };
      }
      if (method === "host.info") {
        // Once hostd transitioned into restarting, portal should already be released cleanly.
        assert.equal(events.includes("resume:host-legacy"), true, "portal should resume once restarting begins");
        return {
          version: "0.3.44",
          tools: {
            guard: {
              hostd: {
                id: "ho-m1",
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
    },
    (hostId) => {
      events.push(`suspend:${hostId}`);
      return () => events.push(`resume:${hostId}`);
    },
  );

  const outcome = await session.update({
    batch: false,
    force: true,
    suspendPortalDuringUpdate: true,
    targets: ["hostd"],
    fromVersion: "0.3.32",
    sleep: async () => {
      events.push("sleep");
    },
  });

  assert.equal(polls, 1);
  assert.equal(outcome?.status, "completed");
  assert.deepEqual(events, [
    "suspend:host-legacy",
    "sleep",
    "rpc:tools.update",
    "sleep",
    "rpc:tools.updateStatus",
    "resume:host-legacy",
    "rpc:host.info",
  ]);
});
