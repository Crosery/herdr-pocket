/** Fixes for v0.2.66 dual-end (desktop / host / relay) log storms. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { directFailureLogLevel } from "../src/lib/direct.ts";
import { DEMO_URL, mockApi } from "../src/lib/mock.ts";
import {
  isPortalClosedError,
  isPortalMarkedClosed,
  PortalClosedError,
  resetPortalClientStateForTest,
  sendPortalInput,
} from "../src/lib/portalClient.ts";
import { COALESCED_READ_METHODS, createReadCoalescer } from "../src/lib/rpcCoalesce.ts";
import { settingsStore } from "../src/lib/store.ts";
import { startUpdateDownload, UPDATE_ALREADY_DOWNLOADING_RE } from "../src/lib/updates.ts";

test("portal input: first 'window closed' answer stops further input RPCs to that portal", async () => {
  resetPortalClientStateForTest();
  const prevServer = settingsStore.get().server;
  settingsStore.set({ ...settingsStore.get(), server: DEMO_URL });
  const origCall = mockApi.call;
  let calls = 0;
  (mockApi as { call: typeof mockApi.call }).call = ((...args: Parameters<typeof mockApi.call>) => {
    if (args[1] === "portal.input") calls += 1;
    return origCall.apply(mockApi, args);
  }) as typeof mockApi.call;
  try {
    const move = { type: "pointer", action: "move", nx: 0.5, ny: 0.5 } as const;
    await assert.rejects(sendPortalInput("host-a", "gone-portal", move as never), PortalClosedError);
    assert.equal(calls, 1);
    assert.equal(isPortalMarkedClosed("host-a", "gone-portal"), true);
    for (let i = 0; i < 15; i++) {
      await assert.rejects(sendPortalInput("host-a", "gone-portal", move as never), PortalClosedError);
    }
    assert.equal(calls, 1, "15 follow-up moves never reach the host");
    assert.equal(isPortalMarkedClosed("host-b", "gone-portal"), false, "scoped per host");
  } finally {
    (mockApi as { call: typeof mockApi.call }).call = origCall;
    settingsStore.set({ ...settingsStore.get(), server: prevServer });
    resetPortalClientStateForTest();
  }
});

test("isPortalClosedError recognises the host message and the local error", () => {
  assert.equal(isPortalClosedError(new Error("internal: 回传窗口不存在或已关闭")), true);
  assert.equal(isPortalClosedError(new PortalClosedError()), true);
  assert.equal(isPortalClosedError(new Error("timeout")), false);
});

test("read coalescer: identical in-flight polls share one request", async () => {
  const c = createReadCoalescer();
  let wire = 0;
  let release!: (v: { sessions: [] }) => void;
  const exec = () => {
    wire += 1;
    return new Promise<{ sessions: [] }>((r) => (release = r));
  };
  const ps = Array.from({ length: 10 }, () => c.run("h", "session.children", { agent: "a" }, exec));
  const other = c.run("h", "session.children", { agent: "b" }, () => Promise.resolve({ sessions: [] }));
  assert.equal(wire, 1);
  release({ sessions: [] });
  await Promise.all([...ps, other]);
  assert.equal(c.inflightCount(), 0);
  // Param key order does not matter.
  let w2 = 0;
  let rel2!: () => void;
  const e2 = () => { w2 += 1; return new Promise<void>((r) => (rel2 = r)); };
  const a = c.run("h", "agent.models", { x: 1, agent: "k" }, e2);
  const b = c.run("h", "agent.models", { agent: "k", x: 1 }, e2);
  assert.equal(w2, 1);
  rel2();
  await Promise.all([a, b]);
});

test("read coalescer: timeouts trigger a doubling cool-down that a success resets; writes bypass it", async () => {
  let t = 0;
  const c = createReadCoalescer(() => t);
  const timeout = Object.assign(new Error("电脑端没有及时回应"), { code: "timeout" });
  let wire = 0;
  const fail = () => { wire += 1; return Promise.reject(timeout); };
  await assert.rejects(c.run("h", "spaces.list", {}, fail));
  await assert.rejects(c.run("h", "spaces.list", {}, fail));
  assert.equal(wire, 1, "second call during cool-down fails fast without wire traffic");
  t += 1_001;
  await assert.rejects(c.run("h", "spaces.list", {}, fail));
  assert.equal(wire, 2);
  t += 1_500; // second cool-down is 2 s
  await assert.rejects(c.run("h", "spaces.list", {}, fail));
  assert.equal(wire, 2);
  c.resetHost("h");
  assert.deepEqual(await c.run("h", "spaces.list", {}, () => Promise.resolve({ spaces: [] })), { spaces: [] });

  let writes = 0;
  const w = () => { writes += 1; return Promise.resolve(true); };
  await Promise.all([c.run("h", "terminal.input", { d: "x" }, w), c.run("h", "terminal.input", { d: "x" }, w)]);
  assert.equal(writes, 2);
  assert.equal(COALESCED_READ_METHODS.has("terminal.input"), false);
  assert.equal(COALESCED_READ_METHODS.has("portal.input"), false);
});

test("direct link failures: warn once, identical repeats at debug, new error warns again", () => {
  const e = "native tunnel unavailable for 198.51.100.7, 100.64.0.9";
  assert.equal(directFailureLogLevel(1, e, null), "warn");
  assert.equal(directFailureLogLevel(2, e, e), "debug");
  assert.equal(directFailureLogLevel(33, e, e), "debug");
  assert.equal(directFailureLogLevel(34, "webrtc ice failed", e), "warn");
  assert.equal(directFailureLogLevel(3, "timed out after 812 ms", "timed out after 905 ms"), "debug");
});

test("update download: concurrent starts join one run; native 'already downloading' is recognised", async () => {
  const a = startUpdateDownload();
  const b = startUpdateDownload();
  assert.equal(a, b);
  await a;
  assert.equal(UPDATE_ALREADY_DOWNLOADING_RE.test("已有更新正在下载中"), true);
});
