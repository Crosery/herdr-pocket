/**
 * Permanent behavioral regression tests for Mobile non-blocking space close
 * (`apps/mobile/src/lib/mobileSpaceDelete.ts`).
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMobileSidebarSpaceHosts,
  buildMobileSpaceDeletePayload,
  createMobileCloseScope,
  describeMobileSpaceCloseBody,
  getObservedMobileSpaceFilter,
  isMobileAgentHiddenBySpaceClose,
  isMobileAgentHiddenInSpaceCatalog,
  isMobileSpaceClosing,
  isUnverifiedMobileError,
  matchMobileAgentSpaces,
  mobileSpacesCacheSig,
  normalizeMobileCloseScope,
  observeMobileSpaceFilter,
  parseVerifiedMobileSpacesList,
  resetMobileSpaceCloseForTest,
  resolveAuthoritativeSpaceId,
  resolveMobileAgentSpace,
  runNonBlockingMobileSpaceDelete,
  shouldClearMobileSpaceFilterOnConfirm,
} from "../src/lib/mobileSpaceDelete.ts";
import { buildMobileQuickSessions, pickHomeQuickResumeSession } from "../src/lib/mobileQuickSessions.ts";
import { createMobileReadCoalescer } from "../src/lib/netResilience.ts";
import { selectExperimentalSessionsHubSig } from "../src/lib/experimentalRenderSelectors.ts";

test("mobile dialog body clearly distinguishes empty space vs running terminals and guarantees disk safety", () => {
  resetMobileSpaceCloseForTest();
  const empty = describeMobileSpaceCloseBody(0);
  assert.match(empty, /空空间/);
  assert.match(empty, /不会被删除/);

  const running = describeMobileSpaceCloseBody(3);
  assert.match(running, /3 个运行中的终端或会话/);
  assert.match(running, /不会被删除/);
});

test("mobile confirm dismisses synchronously, hides closing+confirmed old agents across lagging snapshots, and never hides new same-name spaceId", async () => {
  resetMobileSpaceCloseForTest();
  let dismissed = 0;
  let confirmed = 0;
  let refreshed = 0;
  const toasts: string[] = [];
  let resolveRpc!: (v: unknown) => void;
  let rpcCount = 0;

  const target = { host: "h1", spaceId: "sp-old", name: "项目A", count: 1 };
  const oldAgent = { key: "h1/sp-old", deviceId: "h1" };
  const newAgent = { key: "h1/sp-new", deviceId: "h1" };
  const peerAgent = { key: "h2/sp-old", deviceId: "h2" };

  const first = runNonBlockingMobileSpaceDelete({
    target,
    agentKeys: [oldAgent.key],
    callRpc: (_host, method, params) => {
      rpcCount += 1;
      assert.equal(method, "space.delete");
      assert.deepEqual(params, buildMobileSpaceDeletePayload("项目A", "sp-old"));
      return new Promise((r) => { resolveRpc = r; });
    },
    dismissDialog: () => { dismissed += 1; },
    onConfirmed: () => { confirmed += 1; },
    onRefresh: () => { refreshed += 1; },
    onToast: (m) => toasts.push(m),
  });

  assert.equal(dismissed, 1);
  assert.equal(isMobileSpaceClosing("h1", "sp-old", "项目A"), true);
  assert.equal(isMobileAgentHiddenBySpaceClose(oldAgent, "项目A", "sp-old"), true);
  assert.equal(isMobileAgentHiddenBySpaceClose(newAgent, "项目A", "sp-new"), false);
  assert.equal(isMobileAgentHiddenBySpaceClose(peerAgent, "项目A", "sp-old"), false);
  assert.equal(toasts.length, 0);

  const dup = await runNonBlockingMobileSpaceDelete({
    target,
    agentKeys: [oldAgent.key],
    callRpc: async () => { rpcCount += 1; return { ok: true }; },
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: (m) => toasts.push(m),
  });
  assert.equal(dup, "duplicate");
  assert.equal(rpcCount, 1);

  resolveRpc({ ok: true, closedTerminals: 1 });
  assert.equal(await first, "confirmed");
  assert.equal(confirmed, 1);
  assert.equal(refreshed, 1);
  assert.deepEqual(toasts, ["已关闭空间「项目A」"]);
  assert.equal(isMobileSpaceClosing("h1", "sp-old", "项目A"), false);
  // Confirmed old agent stays suppressed during lagging inbox/cache window, blocking duplicate submits,
  // while replacement same-name spaceId stays completely visible.
  assert.equal(isMobileAgentHiddenBySpaceClose(oldAgent, "项目A", "sp-old"), true);
  assert.equal(isMobileAgentHiddenBySpaceClose(newAgent, "项目A", "sp-new"), false);
  const postAckDup = await runNonBlockingMobileSpaceDelete({
    target,
    agentKeys: [oldAgent.key],
    callRpc: async () => { rpcCount += 1; return { ok: true }; },
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: () => {},
  });
  assert.equal(postAckDup, "duplicate");
  assert.equal(rpcCount, 1);
});

test("cold->warm cache warmup stays single-flight by agentKeys, and live filter observer prevents stale closure from clearing newly chosen space B", async () => {
  resetMobileSpaceCloseForTest();
  observeMobileSpaceFilter("classic", "甲空间");
  let resolveRpc!: (v: unknown) => void;
  let rpcCount = 0;
  let clearedFilter = false;

  const pending = runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: undefined, name: "甲空间", count: 1 },
    agentKeys: ["h1/space-old"],
    callRpc: () => {
      rpcCount += 1;
      return new Promise((r) => { resolveRpc = r; });
    },
    dismissDialog: () => {},
    onConfirmed: ({ hasSuccessor }) => {
      if (!hasSuccessor && getObservedMobileSpaceFilter("classic") === "甲空间") clearedFilter = true;
    },
    onRefresh: () => {},
    onToast: () => {},
  });

  // Cache warms up with spaceId while user switches filter to 乙空间.
  observeMobileSpaceFilter("classic", "乙空间");
  assert.equal(isMobileAgentHiddenBySpaceClose({ key: "h1/space-old", deviceId: "h1" }, "甲空间", "space-old"), true);
  const warmDup = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "space-old", name: "甲空间", count: 1 },
    agentKeys: ["h1/space-old"],
    callRpc: async () => { rpcCount += 1; return { ok: true }; },
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: () => {},
  });
  assert.equal(warmDup, "duplicate");
  assert.equal(rpcCount, 1);

  resolveRpc({ ok: true, closedTerminals: 1 });
  assert.equal(await pending, "confirmed");
  assert.equal(clearedFilter, false, "late ACK for A must never clear user's newly selected space B");
});

test("explicit ok:false / forbidden restores hidden agent and never clears filter or claims success", async () => {
  resetMobileSpaceCloseForTest();
  let confirmed = 0;
  const toasts: string[] = [];
  const res = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "sp-1", name: "项目A", count: 1 },
    agentKeys: ["h1/sp-1"],
    callRpc: async () => ({ ok: false, message: "只读模式拒绝" }),
    dismissDialog: () => {},
    onConfirmed: () => { confirmed += 1; },
    onRefresh: () => {},
    onToast: (m) => toasts.push(m),
  });
  assert.equal(res, "failed");
  assert.equal(confirmed, 0);
  assert.deepEqual(toasts, ["只读模式拒绝"]);
  assert.equal(isMobileAgentHiddenBySpaceClose({ key: "h1/sp-1", deviceId: "h1" }, "项目A", "sp-1"), false);
});

test("timeout probe rejects malformed container/entries and detects same-name replacement spaceId cleanly", async () => {
  resetMobileSpaceCloseForTest();
  assert.equal(parseVerifiedMobileSpacesList({ spaces: null }), null);
  assert.equal(parseVerifiedMobileSpacesList({ spaces: [{}] }), null);
  assert.equal(parseVerifiedMobileSpacesList({ spaces: [{ id: "sp-1" }] }), null);
  assert.ok(parseVerifiedMobileSpacesList({ spaces: [{ id: "sp-1", name: "项目A" }] }));

  const malformedToasts: string[] = [];
  const malformedRes = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "sp-old", name: "项目A", count: 1 },
    agentKeys: ["h1/sp-old"],
    callRpc: async (_h, method) => {
      if (method === "space.delete") throw Object.assign(new Error("timeout"), { code: "timeout" });
      return { spaces: [{}] };
    },
    dismissDialog: () => {},
    onConfirmed: () => { throw new Error("malformed spaces.list entry must never confirm"); },
    onRefresh: () => {},
    onToast: (m) => malformedToasts.push(m),
  });
  assert.equal(malformedRes, "unverified");
  assert.ok(malformedToasts.some((m) => /未能确认/.test(m)));
  assert.equal(isMobileAgentHiddenBySpaceClose({ key: "h1/sp-old", deviceId: "h1" }, "项目A", "sp-old"), false);

  let successorSeen = false;
  const successorRes = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "sp-old", name: "项目A", count: 1 },
    agentKeys: ["h1/sp-old"],
    callRpc: async (_h, method) => {
      if (method === "space.delete") throw Object.assign(new Error("timeout"), { code: "timeout" });
      return { spaces: [{ id: "sp-new", name: "项目A" }] };
    },
    dismissDialog: () => {},
    onConfirmed: ({ hasSuccessor }) => { successorSeen = hasSuccessor; },
    onRefresh: () => {},
    onToast: () => {},
  });
  assert.equal(successorRes, "confirmed");
  assert.equal(successorSeen, true);
});

test("mobile distinguishes uncertain post-send disconnects from pre-send disconnects, rejects ok:false lists, preserves moved agents, and fences coalescer writes", async () => {
  resetMobileSpaceCloseForTest();
  assert.equal(isUnverifiedMobileError({ code: "offline", message: "连接断开了", uncertain: true }), true);
  assert.equal(isUnverifiedMobileError({ code: "offline", message: "直连断开了", uncertain: true }), true);
  assert.equal(isUnverifiedMobileError({ code: "offline", message: "电脑端断开了连接", uncertain: true }), true);
  assert.equal(isUnverifiedMobileError({ code: "offline", message: "直连断开了", uncertain: false }), false);
  assert.equal(parseVerifiedMobileSpacesList({ ok: false, spaces: [] }), null);

  // Pre-send disconnect: must NOT call spaces.list
  const preMethods: string[] = [];
  const preRes = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "sp-1", name: "甲空间", count: 1 },
    agentKeys: ["h1/sp-1"],
    callRpc: async (_h, m) => {
      preMethods.push(m);
      throw Object.assign(new Error("直连断开了"), { code: "offline", uncertain: false });
    },
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: () => {},
  });
  assert.equal(preRes, "failed");
  assert.deepEqual(preMethods, ["space.delete"]);

  // Post-send disconnect (uncertain: true) -> calls spaces.list and confirms when absent
  const postMethods: string[] = [];
  const postToasts: string[] = [];
  const postRes = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "sp-1", name: "甲空间", count: 1 },
    agentKeys: ["h1/sp-1"],
    callRpc: async (_h, m) => {
      postMethods.push(m);
      if (m === "space.delete") throw Object.assign(new Error("连接断开了"), { code: "offline", uncertain: true });
      return { spaces: [{ id: "sp-b", name: "乙空间" }] };
    },
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: (t) => postToasts.push(t),
  });
  assert.equal(postRes, "confirmed");
  assert.deepEqual(postMethods, ["space.delete", "spaces.list"]);
  assert.deepEqual(postToasts, ["已关闭空间「甲空间」"]);
  // Moved agent with same key now belonging to another space must stay visible
  assert.equal(isMobileAgentHiddenBySpaceClose({ key: "h1/sp-1", deviceId: "h1" }, "乙空间", "sp-b"), false);

  // Mobile read coalescer isolates post-write reads from pre-write in-flight reads while preserving concurrent read coalescing
  const mc = createMobileReadCoalescer();
  let wireCount = 0;
  const resolvers: Array<(v: unknown) => void> = [];
  const readFn = () => { wireCount += 1; return new Promise((r) => resolvers.push(r)); };
  const a1 = mc.run("h1", "spaces.list", {}, readFn);
  const a2 = mc.run("h1", "spaces.list", {}, readFn);
  assert.equal(a1, a2);
  assert.equal(wireCount, 1);
  await mc.run("h1", "space.delete", { spaceName: "甲空间" }, async () => ({}));
  const postRead = mc.run("h1", "spaces.list", {}, readFn);
  assert.notEqual(postRead, a1);
  assert.equal(wireCount, 2);
  resolvers[0]!({ spaces: [] });
  resolvers[1]!({ spaces: [{ id: "sp-1", name: "甲空间" }] });
  assert.deepEqual(await postRead, { spaces: [{ id: "sp-1", name: "甲空间" }] });
});

test("mobile sidebar per-host breakdown, cache sig, cold-confirmed late-data suppression, and changed-during-dialog guard", async () => {
  resetMobileSpaceCloseForTest();
  // Deterministic per-host counts regardless of agent arrival order
  const hosts = [{ id: "h1", name: "主机甲" }, { id: "h2", name: "主机乙" }];
  const peerFirstAgents = [
    { deviceId: "h2", sp: "甲" },
    { deviceId: "h1", sp: "甲" },
  ];
  const byHost = buildMobileSidebarSpaceHosts([["甲", 2]], hosts, peerFirstAgents, (a) => a.sp);
  assert.deepEqual(byHost["甲"], [
    { hostId: "h1", hostName: "主机甲", count: 1 },
    { hostId: "h2", hostName: "主机乙", count: 1 },
  ]);
  assert.match(describeMobileSpaceCloseBody(1, "主机甲"), /「主机甲」上的/);

  // Cache signature changes when spaces.list warms up from space-old to space-new
  const sigOld = mobileSpacesCacheSig(hosts, (id) => (id === "h1" ? [{ id: "sp-old", name: "甲" }] : undefined));
  const sigNew = mobileSpacesCacheSig(hosts, (id) => (id === "h1" ? [{ id: "sp-new", name: "甲" }] : undefined));
  assert.notEqual(sigOld, sigNew);

  // Unpinned cold close aborts cleanly if terminal identity already changed while dialog was open
  let rpcCalls = 0;
  const toasts: string[] = [];
  const aborted = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", name: "甲", count: 1 },
    expectedAgentKeys: ["h1/hc:sp-old"],
    agentKeys: ["h1/hc:sp-new"],
    callRpc: async () => { rpcCalls += 1; return { ok: true }; },
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: (m) => toasts.push(m),
  });
  assert.equal(aborted, "failed");
  assert.equal(rpcCalls, 0);
  assert.ok(toasts.some((m) => /已变化/.test(m)));

  // Truly cold close (no cached spaces at start) continues suppressing exact old agent key even after delayed spaces.list
  const coldOk = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", name: "甲", count: 1 },
    agentKeys: ["h1/hc:sp-old"],
    getCurrentSpaces: () => undefined,
    callRpc: async () => ({ ok: true }),
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: () => {},
  });
  assert.equal(coldOk, "confirmed");
  assert.equal(isMobileAgentHiddenBySpaceClose({ key: "h1/hc:sp-old", deviceId: "h1" }, "甲", "sp-old"), true);
  assert.equal(isMobileAgentHiddenBySpaceClose({ key: "h1/hc:sp-new", deviceId: "h1" }, "甲", "sp-new"), false);
});

test("cold unpinned close aborts when expected agents completely disappeared (empty agentKeys) and refreshes instead of name-only delete", async () => {
  resetMobileSpaceCloseForTest();
  let rpcCalls = 0;
  let refreshed = 0;
  const toasts: string[] = [];

  const coldDisappeared = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", name: "甲空间", count: 1, expectedAgentKeys: ["h1/hc:space-old"] },
    agentKeys: [],
    callRpc: async () => { rpcCalls += 1; return { ok: true }; },
    dismissDialog: () => {},
    onRefresh: () => { refreshed += 1; },
    onToast: (m) => toasts.push(m),
  });
  assert.equal(coldDisappeared, "failed");
  assert.equal(rpcCalls, 0, "must never submit name-only space.delete after old members disappeared");
  assert.equal(refreshed, 1, "must trigger refresh to load authoritative spaces/agents");
  assert.equal(isMobileSpaceClosing("h1", undefined, "甲空间"), false, "must not leave closing lock");
  assert.ok(toasts.some((m) => /不存在|刷新/.test(m)));

  // Positive control: pinned spaceId still submits pinned delete even if members disappeared locally
  const pinnedSent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const pinnedRes = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "space-old", name: "甲空间", count: 1, expectedAgentKeys: ["h1/hc:space-old"] },
    agentKeys: [],
    callRpc: async (_h, method, params) => { pinnedSent.push({ method, params }); return { ok: false, message: "not_found" }; },
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: () => {},
  });
  assert.equal(pinnedRes, "failed");
  assert.equal(pinnedSent.length, 1);
  assert.equal(pinnedSent[0]!.params.spaceId, "space-old");
});

test("onSpacesVerified backfills verified successor spaces without active observer and host-scoped filter is preserved across hosts", async () => {
  resetMobileSpaceCloseForTest();
  let cachedSpaces = [{ id: "space-old", name: "甲空间" }, { id: "space-b", name: "乙空间" }];
  const freshSpaces = [{ id: "space-new", name: "甲空间" }, { id: "space-b", name: "乙空间" }];

  // Switch scope to host h2's same-name space while h1's close is in flight
  observeMobileSpaceFilter("classic#1:0", "甲空间", "h2");
  assert.equal(shouldClearMobileSpaceFilterOnConfirm("classic#1:0", "h1", "甲空间", false), false, "must preserve same-name selection on h2");
  observeMobileSpaceFilter("classic#1:0", "甲空间", "h1");
  assert.equal(shouldClearMobileSpaceFilterOnConfirm("classic#1:0", "h1", "甲空间", false), true, "clears filter on same host when no successor");
  assert.equal(shouldClearMobileSpaceFilterOnConfirm("classic#1:0", "h1", "甲空间", true), false, "preserves filter when same-name successor exists");

  const res = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "space-old", name: "甲空间", count: 1 },
    scopeToken: "classic#1:0",
    agentKeys: ["h1/hc:space-old"],
    getCurrentSpaces: () => cachedSpaces,
    callRpc: async (_h, method) => {
      if (method === "space.delete") throw Object.assign(new Error("连接断开"), { code: "disconnected", uncertain: true });
      return { spaces: freshSpaces };
    },
    dismissDialog: () => {},
    onSpacesVerified: (spaces) => { cachedSpaces = spaces as typeof cachedSpaces; },
    onRefresh: () => {},
    onToast: () => {},
  });
  assert.equal(res, "confirmed");
  assert.deepEqual(cachedSpaces, freshSpaces, "verified spaces.list must backfill cache immediately");
  assert.equal(isMobileAgentHiddenBySpaceClose({ key: "h1/hc:space-new", deviceId: "h1" }, "甲空间", "space-new", "classic#1:0"), false);
  assert.equal(isMobileAgentHiddenBySpaceClose({ key: "h1/hc:space-old", deviceId: "h1" }, "甲空间", "space-old", "classic#1:0"), true);
});

test("q55 regressions: hidden-shell arrival invalidates selector, grown membership blocks stale dialog, renamed/cold retry quarantines stale keys, and spaced-slash space names stay intact", async () => {
  resetMobileSpaceCloseForTest();

  // 1. Hidden shell arriving alone must invalidate selectExperimentalSessionsHubSig(showShells=false)
  const dev = { h1: { id: "h1", name: "主机甲", kind: "host" as const, online: true, createdAt: 1, lastSeenAt: 1 } };
  const baseAgent = { key: "h1/hc:s1", localId: "s1", deviceId: "h1", source: "herdr" as const, harness: "codex", where: "甲空间 / 标签", status: "idle" as const, statusSince: 1, updatedAt: 1, isShell: false };
  const hiddenShell = { key: "h1/hc:sh1", localId: "sh1", deviceId: "h1", source: "herdr" as const, harness: "shell", where: "甲空间 / 标签", status: "idle" as const, statusSince: 1, updatedAt: 1, isShell: true };
  const hiddenShellNoisy = { ...hiddenShell, updatedAt: 999, statusSince: 999 };
  const sigBefore = selectExperimentalSessionsHubSig({ h1: [baseAgent] }, dev, false);
  const sigWithShell = selectExperimentalSessionsHubSig({ h1: [baseAgent, hiddenShell] }, dev, false);
  const sigWithNoisyShell = selectExperimentalSessionsHubSig({ h1: [baseAgent, hiddenShellNoisy] }, dev, false);
  assert.notEqual(sigBefore, sigWithShell, "newly arrived hidden shell must invalidate selector");
  assert.equal(sigWithShell, sigWithNoisyShell, "volatile timestamp churn on hidden shell must stay coalesced");

  // 2. Partial overlap where membership grew must abort stale confirmation and ask user to re-confirm
  let calls = 0;
  const toasts: string[] = [];
  const grew = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", name: "甲空间", count: 2, expectedAgentKeys: ["h1/hc:s1", "h1/hc:left"] },
    agentKeys: ["h1/hc:s1", "h1/hc:worker", "h1/hc:new"],
    callRpc: async () => { calls += 1; return { ok: true }; },
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: (m) => toasts.push(m),
  });
  assert.equal(grew, "failed");
  assert.equal(calls, 0, "must not submit space.delete when membership grew beyond confirmed count");
  assert.ok(toasts.some((m) => /3 个/.test(m)));

  // 3. Timeout read-back showing renamed oldId + newId owning 甲空间 blocks stale-row retry onto newId,
  //    while allowing genuinely fresh successor agent keys
  const renamedTable = [{ id: "s-old", name: "已改名的甲" }, { id: "s-new", name: "甲空间" }];
  let deleteCount = 0;
  const r1 = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "s-old", name: "甲空间", count: 1, expectedAgentKeys: ["h1/hc:s-old"] },
    agentKeys: ["h1/hc:s-old"],
    callRpc: async (_h, method) => {
      if (method === "space.delete") { deleteCount += 1; throw Object.assign(new Error("超时"), { code: "timeout", uncertain: true }); }
      return { spaces: renamedTable };
    },
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: () => {},
  });
  assert.equal(r1, "unverified");
  assert.equal(deleteCount, 1);

  const staleRetry = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "s-new", name: "甲空间", count: 1, expectedAgentKeys: ["h1/hc:s-old"] },
    agentKeys: ["h1/hc:s-old"],
    callRpc: async () => { deleteCount += 1; return { ok: true }; },
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: () => {},
  });
  assert.equal(staleRetry, "failed");
  assert.equal(deleteCount, 1, "stale pre-probe agentKeys must never trigger delete against new owner s-new");

  // Genuine new successor agent key IS allowed to close s-new
  const freshDelete = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "s-new", name: "甲空间", count: 1, expectedAgentKeys: ["h1/hc:independent-new"] },
    agentKeys: ["h1/hc:independent-new"],
    callRpc: async () => { deleteCount += 1; return { ok: true }; },
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: () => {},
  });
  assert.equal(freshDelete, "confirmed");
  assert.equal(deleteCount, 2);

  // 4. Spaced-slash space names ("甲空间 / 验收") match longest authoritative prefix instead of shorter sibling ("甲空间")
  const catalog = [{ id: "s-old", name: "甲空间" }, { id: "s-new", name: "甲空间 / 验收" }, { id: "s-plain", name: "甲空间/验收" }];
  assert.equal(resolveMobileAgentSpace({ where: "甲空间 / 验收 / 标签" }, catalog), "甲空间 / 验收");
  assert.equal(resolveMobileAgentSpace({ where: "甲空间 / 标签" }, catalog), "甲空间");
  assert.equal(resolveMobileAgentSpace({ where: "甲空间/验收 / 标签" }, catalog), "甲空间/验收");
  assert.equal(resolveAuthoritativeSpaceId(catalog, "甲空间 / 验收"), "s-new");
});

test("q56-mobile-identity: legacy where collision fails closed, late-catalog reclassification blocks hidden-shell-only delete, and authoritative spaceId disambiguates cleanly", async () => {
  resetMobileSpaceCloseForTest();
  const short = { id: "space-old", name: "甲空间" };
  const long = { id: "space-new", name: "甲空间 / 验收" };
  const other = { id: "space-b", name: "乙空间" };
  const catalog = [short, long, other];

  // 1. Legacy wire (no agent.spaceId): "甲空间" + tab "验收" produces where="甲空间 / 验收" which collides with sibling space "甲空间 / 验收"
  const legacyVis = { key: "h1/hc:vis", deviceId: "h1", where: "甲空间 / 验收", isShell: false };
  const legacyShell = { key: "h1/hc:sh", deviceId: "h1", where: "甲空间 / 验收 / 备用", isShell: true };
  assert.deepEqual(matchMobileAgentSpaces(legacyVis, catalog), ["甲空间 / 验收", "甲空间"]);
  let rpcCalls = 0;
  let refreshes = 0;
  const collisionRes = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "space-new", name: "甲空间 / 验收", count: 2, expectedAgentKeys: [legacyVis.key, legacyShell.key] },
    hostAgents: [legacyVis, legacyShell],
    agentKeys: [legacyVis.key, legacyShell.key],
    getCurrentSpaces: () => catalog,
    callRpc: async () => { rpcCalls += 1; return { ok: true }; },
    dismissDialog: () => {},
    onRefresh: () => { refreshes += 1; },
    onToast: () => {},
  });
  assert.equal(collisionRes, "failed");
  assert.equal(rpcCalls, 0, "ambiguous legacy where must never submit space.delete onto wrong sibling");
  assert.equal(refreshes, 1);

  // 2. Positive control on legacy wire: unrelated ambiguous hidden-shell in another space must NOT block unambiguous "甲空间 / 日常"
  const unambiguousVis = { key: "h1/hc:vis-ok", deviceId: "h1", where: "甲空间 / 日常", isShell: false };
  assert.deepEqual(matchMobileAgentSpaces(unambiguousVis, catalog), ["甲空间"]);
  const okRes = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "space-old", name: "甲空间", count: 1, expectedAgentKeys: [unambiguousVis.key] },
    hostAgents: [unambiguousVis, legacyShell],
    agentKeys: [unambiguousVis.key],
    getCurrentSpaces: () => catalog,
    callRpc: async () => { rpcCalls += 1; return { ok: true }; },
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: () => {},
  });
  assert.equal(okRes, "confirmed");
  assert.equal(rpcCalls, 1);

  // 3. Cold open -> delayed catalog reclassifies visible-task to long space leaving only hidden-shell in short space -> MUST block
  resetMobileSpaceCloseForTest();
  const visInLong = { key: "h1/hc:vis-long", deviceId: "h1", where: "甲空间 / 验收 / 日常", isShell: false };
  const shInShort = { key: "h1/hc:sh-short", deviceId: "h1", where: "甲空间 / 备用", isShell: true };
  let lateCalls = 0;
  const lateRes = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", name: "甲空间", count: 2, expectedAgentKeys: [visInLong.key, shInShort.key] },
    hostAgents: [visInLong, shInShort],
    agentKeys: [shInShort.key],
    getCurrentSpaces: () => catalog,
    callRpc: async () => { lateCalls += 1; return { ok: true }; },
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: () => {},
  });
  assert.equal(lateRes, "failed");
  assert.equal(lateCalls, 0, "delayed catalog reclassification must never delete hidden-shell-only short space");

  // 4. Authoritative agent.spaceId/spaceName resolves exact owner with zero ambiguity even when where collides
  resetMobileSpaceCloseForTest();
  const authVis = { key: "h1/hc:auth-vis", deviceId: "h1", where: "甲空间 / 验收", spaceId: "space-old", spaceName: "甲空间", isShell: false };
  const authShell = { key: "h1/hc:auth-sh", deviceId: "h1", where: "甲空间 / 验收 / 备用", spaceId: "space-new", spaceName: "甲空间 / 验收", isShell: true };
  assert.deepEqual(matchMobileAgentSpaces(authVis, catalog), ["甲空间"]);
  assert.deepEqual(matchMobileAgentSpaces(authShell, catalog), ["甲空间 / 验收"]);
  assert.equal(resolveAuthoritativeSpaceId(undefined, "甲空间", [authVis]), "space-old");
  const sentPayloads: Array<Record<string, unknown>> = [];
  const authRes = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "space-old", name: "甲空间", count: 1, expectedAgentKeys: [authVis.key] },
    hostAgents: [authVis, authShell],
    agentKeys: [authVis.key],
    getCurrentSpaces: () => catalog,
    callRpc: async (_h, _m, params) => { sentPayloads.push(params); return { ok: true }; },
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: () => {},
  });
  assert.equal(authRes, "confirmed");
  assert.deepEqual(sentPayloads, [{ spaceId: "space-old", spaceName: "甲空间", expectedTerminals: ["auth-vis"] }]);

  // 5. Experimental selector invalidates when authoritative spaceId/spaceName changes even with identical where
  const dev = { h1: { id: "h1", name: "主机甲", kind: "host" as const, online: true, createdAt: 1, lastSeenAt: 1 } };
  const a1 = { key: "h1/hc:v", localId: "v", deviceId: "h1", source: "hc" as const, harness: "codex", where: "甲空间 / 验收", status: "idle" as const, statusSince: 1, updatedAt: 1, isShell: false };
  const a2 = { ...a1, spaceId: "space-old", spaceName: "甲空间" };
  assert.notEqual(selectExperimentalSessionsHubSig({ h1: [a1] }, dev, false), selectExperimentalSessionsHubSig({ h1: [a2] }, dev, false));
});

test("q56-mobile-navigation: quick launchers & home pill filter closing/confirmed spaces, Classic<->V3 share QueryClient close scope, blocked inbox items stay suppressed until rejection, and spaced-slash space names stay intact", async () => {
  resetMobileSpaceCloseForTest();
  const sharedQc = {};
  const isolatedQc = {};
  const classicScope = createMobileCloseScope("classic", sharedQc);
  const v3Scope = createMobileCloseScope("experimental", sharedQc);
  const homeScope = createMobileCloseScope("home", sharedQc);
  const inboxScope = createMobileCloseScope("inbox", sharedQc);
  const otherRuntimeScope = createMobileCloseScope("experimental", isolatedQc);

  // Shared QueryClient shares runtime close scope across Classic/V3/Home/Inbox while isolating distinct QueryClients & per-screen filters
  assert.equal(normalizeMobileCloseScope(classicScope), normalizeMobileCloseScope(v3Scope));
  assert.equal(normalizeMobileCloseScope(classicScope), normalizeMobileCloseScope(homeScope));
  assert.equal(normalizeMobileCloseScope(classicScope), normalizeMobileCloseScope(inboxScope));
  assert.notEqual(normalizeMobileCloseScope(classicScope), normalizeMobileCloseScope(otherRuntimeScope));
  observeMobileSpaceFilter(classicScope, "甲空间", "h1");
  observeMobileSpaceFilter(v3Scope, "乙空间", "h1");
  assert.equal(getObservedMobileSpaceFilter(classicScope), "甲空间");
  assert.equal(getObservedMobileSpaceFilter(v3Scope), "乙空间");

  const spacesByHost: Record<string, readonly { id: string; name: string }[]> = {
    h1: [{ id: "sp-old", name: "甲空间" }, { id: "sp-long", name: "甲空间 / 验收" }],
    h2: [{ id: "peer-a", name: "甲空间" }],
  };
  const getSpaces = (hostId: string) => spacesByHost[hostId];
  const devices = {
    h1: { id: "h1", name: "主机甲", online: true },
    h2: { id: "h2", name: "主机乙", online: true },
  };
  const oldAgent = {
    key: "h1/hc:sp-old", localId: "sp-old", deviceId: "h1", source: "hc" as const, harness: "codex",
    where: "甲空间 / 标签", title: "甲页", status: "blocked" as const, updatedAt: 10, isShell: false,
  };
  const longAgent = {
    key: "h1/hc:sp-long", localId: "sp-long", deviceId: "h1", source: "hc" as const, harness: "codex",
    where: "甲空间 / 验收 / 标签", title: "长名页", status: "idle" as const, updatedAt: 9, isShell: false,
  };
  const peerAgent = {
    key: "h2/hc:peer-a", localId: "peer-a", deviceId: "h2", source: "hc" as const, harness: "codex",
    where: "甲空间 / 标签", title: "异机页", status: "idle" as const, updatedAt: 8, isShell: false,
  };
  const agentsByHost = { h1: [oldAgent, longAgent], h2: [peerAgent] };

  // Quick sessions preserve full spaced-slash space names ("甲空间 / 验收")
  const initialQuick = buildMobileQuickSessions({
    agentsByHost, devices, recentAgentKeys: [longAgent.key, oldAgent.key], pinnedAgentKeys: [oldAgent.key],
    getSpaces, scopeToken: `${classicScope}:0`,
  });
  assert.equal(initialQuick.find((i) => i.key === longAgent.key)?.space, "甲空间 / 验收");
  assert.equal(pickHomeQuickResumeSession(initialQuick)?.key, oldAgent.key);

  // Start closing sp-old from Classic; verify quick strip, Home pill, V3, and Inbox all hide oldAgent while keeping peerAgent & longAgent
  let resolveClose!: (v: unknown) => void;
  const closePromise = runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "sp-old", name: "甲空间", count: 1, expectedAgentKeys: [oldAgent.key] },
    scopeToken: `${classicScope}:1`,
    hostAgents: [oldAgent, longAgent],
    agentKeys: [oldAgent.key],
    getCurrentSpaces: () => spacesByHost.h1,
    callRpc: () => new Promise((r) => { resolveClose = r; }),
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: () => {},
  });

  const pendingQuick = buildMobileQuickSessions({
    agentsByHost, devices, recentAgentKeys: [oldAgent.key, longAgent.key], pinnedAgentKeys: [oldAgent.key],
    getSpaces, scopeToken: `${homeScope}:1`,
  });
  assert.equal(pendingQuick.some((i) => i.key === oldAgent.key), false, "closing agent must disappear from quick launchers");
  assert.equal(pickHomeQuickResumeSession(pendingQuick), null, "closing pinned agent must disappear from Home pill");
  assert.equal(isMobileAgentHiddenInSpaceCatalog(oldAgent, getSpaces, `${inboxScope}:1`), true, "closing blocked agent must be excluded from V3 inbox count");
  assert.equal(isMobileAgentHiddenInSpaceCatalog(peerAgent, getSpaces, `${v3Scope}:1`), false, "peer host same-name space must stay visible");

  // Resolve ACK after switching Classic -> V3: confirmed close stays hidden across V3, Home, and Inbox on same QueryClient
  resolveClose({ ok: true, closedTerminals: 1 });
  assert.equal(await closePromise, "confirmed");
  assert.equal(isMobileAgentHiddenInSpaceCatalog(oldAgent, getSpaces, `${v3Scope}:2`), true, "confirmed close must remain hidden after Classic->V3 switch");
  assert.equal(isMobileAgentHiddenInSpaceCatalog(oldAgent, getSpaces, `${inboxScope}:2`), true, "confirmed blocked agent must not revive phantom needsYou");
  assert.equal(
    buildMobileQuickSessions({
      agentsByHost, devices, recentAgentKeys: [oldAgent.key], pinnedAgentKeys: [oldAgent.key],
      getSpaces, scopeToken: `${homeScope}:2`,
    }).length,
    0,
    "confirmed close must stay absent from Home & quick strip until fresh frame",
  );
  // Distinct QueryClient runtime stays isolated from confirmed close
  assert.equal(isMobileAgentHiddenInSpaceCatalog(oldAgent, getSpaces, `${otherRuntimeScope}:2`), false);

  // Rejection immediately restores quick launcher, Home pill, and V3 blocked inbox visibility
  resetMobileSpaceCloseForTest();
  let rejectClose!: (e: unknown) => void;
  const rejPromise = runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "sp-old", name: "甲空间", count: 1, expectedAgentKeys: [oldAgent.key] },
    scopeToken: `${classicScope}:3`,
    hostAgents: [oldAgent, longAgent],
    agentKeys: [oldAgent.key],
    getCurrentSpaces: () => spacesByHost.h1,
    callRpc: () => new Promise((_r, rej) => { rejectClose = rej; }),
    dismissDialog: () => {},
    onRefresh: () => {},
    onToast: () => {},
  });
  assert.equal(isMobileAgentHiddenInSpaceCatalog(oldAgent, getSpaces, `${inboxScope}:3`), true);
  rejectClose(Object.assign(new Error("只读模式"), { code: "forbidden" }));
  assert.equal(await rejPromise, "failed");
  assert.equal(isMobileAgentHiddenInSpaceCatalog(oldAgent, getSpaces, `${inboxScope}:4`), false);
  const restoredQuick = buildMobileQuickSessions({
    agentsByHost, devices, recentAgentKeys: [oldAgent.key], pinnedAgentKeys: [oldAgent.key],
    getSpaces, scopeToken: `${homeScope}:4`,
  });
  assert.equal(pickHomeQuickResumeSession(restoredQuick)?.key, oldAgent.key);
});

test("q56-after-confirm: mobile sends normalized expectedTerminals (including [] for empty space) and refreshes on host conflict", async () => {
  resetMobileSpaceCloseForTest();
  assert.deepEqual(buildMobileSpaceDeletePayload("空空间", "sp-empty", []), { spaceId: "sp-empty", spaceName: "空空间", expectedTerminals: [] });
  assert.deepEqual(buildMobileSpaceDeletePayload("甲空间", "sp-a", ["h1/hc:work-A"]), { spaceId: "sp-a", spaceName: "甲空间", expectedTerminals: ["work-A"] });

  let refreshed = 0;
  const payloads: Array<Record<string, unknown>> = [];
  const res = await runNonBlockingMobileSpaceDelete({
    target: { host: "h1", spaceId: "sp-empty", name: "空空间", count: 0, expectedAgentKeys: [] },
    agentKeys: [],
    callRpc: async (_h, _m, params) => {
      payloads.push(params);
      throw Object.assign(new Error("空间内新增或更换了运行中的终端，请刷新后重新确认"), { code: "conflict" });
    },
    dismissDialog: () => {},
    onRefresh: () => { refreshed += 1; },
    onToast: () => {},
  });
  assert.equal(res, "failed");
  assert.deepEqual(payloads, [{ spaceId: "sp-empty", spaceName: "空空间", expectedTerminals: [] }]);
  assert.equal(refreshed, 1, "host conflict must trigger refresh for re-confirmation");

  // Generation metadata is attached when hostAgents carry terminalCreatedMs/terminalPid
  const born = Date.UTC(2026, 0, 1);
  assert.deepEqual(
    buildMobileSpaceDeletePayload("甲空间", "sp-a", ["h1/hc:work-A"], [
      { key: "h1/hc:work-A", deviceId: "h1", terminalCreatedMs: born, terminalPid: 101 },
    ]),
    {
      spaceId: "sp-a",
      spaceName: "甲空间",
      expectedTerminals: ["work-A"],
      expectedTerminalGenerations: { "work-A": { createdMs: born, pid: 101 } },
    },
  );
});
