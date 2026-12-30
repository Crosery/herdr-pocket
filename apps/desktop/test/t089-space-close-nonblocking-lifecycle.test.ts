/**
 * Permanent behavioral regression suite for Desktop/H5 non-blocking space-close lifecycle:
 * - Dialog copy classifies empty local space, running terminals/sessions, and genuine unsaved edits.
 * - Confirm yields focus immediately without waiting on host RPC or tombstoning prematurely.
 * - Slow/rejected/timeout closes preserve dirty files, never steal focus, never claim success,
 *   and support pinned retry + background `spaces.list` verification.
 * - Same-name successor `spaceId` on the same host (or another host) is never cleared, defocused,
 *   tombstoned, or retried by a late `s-old` settlement.
 * - Confirmed close persists across reload without resurrecting `s-old` while allowing fresh `s-new`.
 */
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import type { Agent, SpaceInfo } from "@herdr-pocket/protocol";
import type { SidebarSpace } from "../src/shell/spaceSync.ts";

if (typeof globalThis.localStorage === "undefined") {
  const mem = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() { return mem.size; },
      clear() { mem.clear(); },
      getItem(k: string) { return mem.has(k) ? mem.get(k)! : null; },
      key(i: number) { return Array.from(mem.keys())[i] ?? null; },
      removeItem(k: string) { mem.delete(k); },
      setItem(k: string, v: string) { mem.set(k, String(v)); },
    } satisfies Storage,
  });
}

const { clearDeletionTombstonesForTest, isSpaceDeleted } = await import("../src/lib/deletionTombstones.ts");
const { liveStore, settingsStore } = await import("../src/lib/store.ts");
const { setDirtyFilePaneState, dirtyFilePanesStore } = await import("../src/shell/dirtyFilePanes.ts");
const { makeHcAgentKey } = await import("../src/shell/herdrDoc.ts");
const {
  flushShellPersistenceNow,
  reconcileHostHerdrDoc,
  setSelectedSpace,
  shellStore,
  tabLeaves,
} = await import("../src/shell/shellStore.ts");
const { createReadCoalescer } = await import("../src/lib/rpcCoalesce.ts");
const { buildHostSpaces } = await import("../src/shell/spaceSync.ts");
const { isAgentHiddenBySpaceClose, resolveSpawnSpaceTarget } = await import("../src/shell/spaceCloseState.ts");
const {
  describeSpaceCloseDialog,
  dismissSpaceCloseEntry,
  evaluateSpaceCloseTarget,
  findPendingSpaceCloseLock,
  findSpaceCloseEntry,
  isSpaceCloseConfirmDisabled,
  isSpaceCloseMenuBlocked,
  isUnverifiedCloseError,
  matchDesktopAgentSpaces,
  parseVerifiedDesktopSpacesList,
  prepareSpaceCloseTarget,
  reconcileSpaceCloseEntries,
  resetSpaceCloseStateForTest,
  retrySpaceClose,
  reverifySpaceClose,
  spaceCloseStore,
  startSpaceClose,
} = await import("../src/shell/spaceCloseLifecycle.ts");

const tick = () => new Promise<void>((r) => setImmediate(r));

function makeAgent(host: string, spaceId: string, spaceName: string): Agent {
  return {
    key: makeHcAgentKey(host, `term-${spaceId}`),
    deviceId: host,
    localId: `term-${spaceId}`,
    where: `${spaceName} / 终端`,
    status: "idle",
    statusSince: 1,
    updatedAt: 1,
    isShell: true,
    cwd: `/workspace/${spaceId}`,
  };
}

function seedHost(host: string, spaces: Array<{ id: string; name: string; empty?: boolean }>) {
  const prev = liveStore.get();
  const spaceInfos: SpaceInfo[] = spaces.map((s) => ({
    id: s.id,
    name: s.name,
    folder: `/workspace/${s.id}`,
    active: true,
  }));
  const agents = spaces.filter((s) => !s.empty).map((s) => makeAgent(host, s.id, s.name));
  liveStore.set({
    ...prev,
    devices: { ...prev.devices, [host]: { id: host, name: host, kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
    spaces: { ...prev.spaces, [host]: spaceInfos },
    agents: { ...prev.agents, [host]: agents },
    rev: prev.rev + 1,
  });
  reconcileHostHerdrDoc(
    host,
    {
      spaces: spaces.map((s) => ({
        id: s.id,
        name: s.name,
        folder: `/workspace/${s.id}`,
        tabs: s.empty ? [] : [{ id: "tb1", name: "终端", root: { type: "block", id: `p-${s.id}`, content: { terminal: `term-${s.id}` } } }],
      })),
    },
    undefined,
    spaceInfos,
  );
}

function getSidebarSpace(host: string, name: string): SidebarSpace | undefined {
  const s = liveStore.get();
  return buildHostSpaces(host, s.spaces[host], s.agents[host] ?? [], s.devices).find((sp) => sp.name === name);
}

function makeAllByKey(): Map<string, Agent> {
  const out = new Map<string, Agent>();
  for (const list of Object.values(liveStore.get().agents)) {
    for (const a of list) out.set(a.key, a);
  }
  return out;
}

function makeRpcHarness() {
  const calls: Array<{
    device: string;
    method: string;
    params: unknown;
    resolve: (v: unknown) => void;
    reject: (e: unknown) => void;
  }> = [];
  const effects: string[] = [];
  const notices: Array<{ message: string; isError: boolean }> = [];
  const deps = {
    rpcCall: (device: string, method: string, params: unknown) =>
      new Promise<unknown>((resolve, reject) => {
        calls.push({ device, method, params, resolve, reject });
      }) as never,
    refreshHostSpaces: (device: string) => {
      effects.push(`refreshSpaces:${device}`);
    },
    pullHostDocNow: async (device: string) => {
      effects.push(`refreshDoc:${device}`);
    },
  };
  const toast = (message: string, isError?: boolean) => {
    notices.push({ message, isError: Boolean(isError) });
  };
  return { calls, effects, notices, deps, toast };
}

beforeEach(() => {
  localStorage.clear();
  clearDeletionTombstonesForTest();
  resetSpaceCloseStateForTest();
  for (const id of Object.keys(dirtyFilePanesStore.get())) setDirtyFilePaneState(id, null);
  liveStore.set({ devices: {}, spaces: {}, agents: {}, rev: 1 });
  shellStore.set({
    tabs: [],
    active: null,
    selectedSpace: null,
    activeBySpace: {},
    panel: null,
    panelBySpace: {},
    navHistoryBySpace: {},
    peekReturnByTab: {},
  });
});

describe("t089 desktop non-blocking space-close lifecycle", () => {
  test("dialog copy distinguishes empty space, running terminals, and genuine unsaved edits while guaranteeing disk safety", () => {
    seedHost("h1", [
      { id: "s-empty", name: "空空间", empty: true },
      { id: "s-run", name: "运行空间", empty: false },
    ]);
    const emptySp = getSidebarSpace("h1", "空空间")!;
    const runSp = getSidebarSpace("h1", "运行空间")!;
    const allByKey = makeAllByKey();

    const emptyText = describeSpaceCloseDialog(emptySp, shellStore.get().tabs, (k) => allByKey.get(k), liveStore.get().spaces);
    assert.match(emptyText, /空空间/);
    assert.match(emptyText, /不会删除/);
    assert.doesNotMatch(emptyText, /未保存/);

    const runText = describeSpaceCloseDialog(runSp, shellStore.get().tabs, (k) => allByKey.get(k), liveStore.get().spaces);
    assert.match(runText, /1 个运行中的终端或会话/);
    assert.match(runText, /不会被删除/);
    assert.doesNotMatch(runText, /未保存/);

    const fileTab = {
      id: "dirty-tab",
      kind: "file" as const,
      agentKey: makeAgent("h1", "s-run", "运行空间").key,
      path: "notes.md",
      title: "notes.md",
      spaceKey: runSp.id,
    };
    shellStore.set({ tabs: [...shellStore.get().tabs, fileTab] });
    const leaf = tabLeaves(fileTab)[0]!;
    setDirtyFilePaneState(leaf.id, { title: "notes.md", path: "notes.md", saveEdit: async () => { throw new Error("must not auto-save"); } });

    const dirtyText = describeSpaceCloseDialog(runSp, shellStore.get().tabs, (k) => allByKey.get(k), liveStore.get().spaces);
    assert.match(dirtyText, /1 个运行中的终端或会话/);
    assert.match(dirtyText, /1 个未保存的文件编辑会原样保留/);
    assert.match(dirtyText, /不会被删除/);
  });

  test("slow RPC yields focus immediately without tombstoning; user switch + late rejection restores target in place without stealing focus", async () => {
    seedHost("h1", [{ id: "s-old", name: "工作区" }]);
    seedHost("h2", [{ id: "s-peer", name: "工作区" }]);
    const target = getSidebarSpace("h1", "工作区")!;
    const peer = getSidebarSpace("h2", "工作区")!;
    const dirtyTab = {
      id: "dirty-1",
      kind: "file" as const,
      agentKey: makeAgent("h1", "s-old", "工作区").key,
      path: "draft.txt",
      title: "draft.txt",
      spaceKey: target.id,
    };
    shellStore.set({ tabs: [...shellStore.get().tabs, dirtyTab] });
    let saves = 0;
    setDirtyFilePaneState(tabLeaves(dirtyTab)[0]!.id, {
      title: "draft.txt",
      path: "draft.txt",
      saveEdit: async () => { saves += 1; },
    });
    setSelectedSpace(target.id);

    const h = makeRpcHarness();
    const pending = startSpaceClose({ target, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });
    // Duplicate click while closing must not issue a second RPC.
    await startSpaceClose({ target, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });

    // Immediate next-frame state: target instantly removed from navigation list (no ghost row),
    // dirty draft becomes active immediately (never leaves closing terminal active or jumps to h2),
    // NOT tombstoned, NOT falsely announced as closed.
    assert.equal(getSidebarSpace("h1", "工作区"), undefined, "closing space must immediately disappear from navigation list");
    assert.equal(getSidebarSpace("h2", "工作区")?.spaceId, "s-peer", "peer host same-name space must stay visible");
    assert.equal(shellStore.get().selectedSpace, null, "dirty draft space yields to All Spaces so unsaved tab remains reachable");
    assert.equal(shellStore.get().active, "dirty-1", "unsaved dirty draft must become active immediately instead of closing terminal or remote host");
    assert.equal(liveStore.get().spaces["h1"]?.some((s) => s.id === "s-old"), true, "raw host state retained until confirmed");
    assert.equal(isSpaceDeleted("h1", "s-old", "工作区"), false);
    assert.equal(findSpaceCloseEntry(spaceCloseStore.get().entries, target)?.phase, "closing");
    assert.equal(h.notices.length, 0);
    assert.equal(h.calls.filter((c) => c.method === "space.delete").length, 1);

    // User immediately clicks peer space on another host while close is still in flight.
    setSelectedSpace(peer.id);
    const activeBeforeReject = shellStore.get().active;

    h.calls[0]!.reject(Object.assign(new Error("这台电脑开了只读模式"), { code: "forbidden" }));
    await pending;

    // Explicit forbidden refusal restores row in place as non-retryable without duplicate center toast when sidebar is open,
    // NEVER steals user's peer focus, and preserves dirty draft.
    assert.equal(shellStore.get().selectedSpace, peer.id);
    assert.equal(shellStore.get().active, activeBeforeReject);
    assert.equal(isSpaceDeleted("h1", "s-old", "工作区"), false);
    assert.equal(getSidebarSpace("h1", "工作区")?.spaceId, "s-old");
    const entry = findSpaceCloseEntry(spaceCloseStore.get().entries, target);
    assert.equal(entry?.phase, "failed");
    assert.equal(entry?.nonRetryable, true);
    assert.match(entry?.message ?? "", /只读/);
    assert.equal(saves, 0);
    assert.equal(Object.keys(dirtyFilePanesStore.get()).length, 1);
    assert.equal(h.notices.length, 0, "open sidebar renders inline refusal without duplicating identical center toast");
    await retrySpaceClose({ entryKey: entry!.entryKey, currentSpace: target, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });
    assert.equal(h.calls.filter((c) => c.method === "space.delete").length, 1, "non-retryable refusal must not resend space.delete");

    dismissSpaceCloseEntry(entry!.entryKey);
    assert.equal(findSpaceCloseEntry(spaceCloseStore.get().entries, target), null);

    // When sidebar is collapsed (inline row hidden), explicit forbidden refusal MUST emit a toast.
    settingsStore.set((s) => ({ ...s, sidebarCollapsed: true }));
    try {
      const collapsedPending = startSpaceClose({ target, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });
      h.calls[h.calls.length - 1]!.reject(Object.assign(new Error("当前连接只允许查看"), { code: "forbidden" }));
      await collapsedPending;
      assert.ok(h.notices.some((n) => n.isError && /只允许查看/.test(n.message)));
    } finally {
      settingsStore.set((s) => ({ ...s, sidebarCollapsed: false }));
    }
  });

  test("timeout/empty response marks unverified without false success and settles honestly after spaces.list probe", async () => {
    seedHost("h1", [{ id: "s-old", name: "超时空间" }]);
    const target = getSidebarSpace("h1", "超时空间")!;
    const h = makeRpcHarness();

    const pending = startSpaceClose({ target, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });
    h.calls[0]!.reject(Object.assign(new Error("电脑久久没有响应"), { code: "timeout" }));
    await pending;

    assert.equal(isSpaceDeleted("h1", "s-old", "超时空间"), false);
    assert.equal(findSpaceCloseEntry(spaceCloseStore.get().entries, target)?.phase, "unverified");
    assert.ok(!h.notices.some((n) => !n.isError && /已关闭/.test(n.message)));

    const probe = h.calls.find((c) => c.method === "spaces.list");
    assert.ok(probe, "timeout must trigger background spaces.list verification");
    probe.resolve({ spaces: [] });
    await tick();

    assert.equal(isSpaceDeleted("h1", "s-old", "超时空间"), true);
    assert.equal(findSpaceCloseEntry(spaceCloseStore.get().entries, target), null);
    assert.ok(h.notices.some((n) => !n.isError && /已关闭空间/.test(n.message)));
  });

  test("ok:false response is treated as failure, never success", async () => {
    seedHost("h1", [{ id: "s-old", name: "拒绝空间" }]);
    const target = getSidebarSpace("h1", "拒绝空间")!;
    const h = makeRpcHarness();
    const pending = startSpaceClose({ target, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });
    h.calls[0]!.resolve({ ok: false, message: "策略拒绝关闭" });
    await pending;

    assert.equal(isSpaceDeleted("h1", "s-old", "拒绝空间"), false);
    assert.equal(findSpaceCloseEntry(spaceCloseStore.get().entries, target)?.phase, "failed");
    assert.ok(h.notices.some((n) => n.isError && /策略拒绝/.test(n.message)));
    assert.ok(!h.notices.some((n) => !n.isError && /已关闭/.test(n.message)));
  });

  test("same-name new spaceId arriving before old ACK is never cleared, defocused, tombstoned, or retried", async () => {
    seedHost("h1", [{ id: "s-old", name: "同名空间" }]);
    seedHost("h2", [{ id: "s-peer", name: "同名空间" }]);
    const oldTarget = getSidebarSpace("h1", "同名空间")!;
    const h = makeRpcHarness();

    const pending = startSpaceClose({ target: oldTarget, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });
    assert.equal(getSidebarSpace("h1", "同名空间"), undefined, "s-old disappears immediately while closing");
    // Before s-old responds, host creates brand-new s-new with the exact same name and user focuses it.
    seedHost("h1", [{ id: "s-new", name: "同名空间" }]);
    const newTarget = getSidebarSpace("h1", "同名空间")!;
    assert.ok(newTarget, "s-new with a different spaceId must be immediately visible even while s-old is still closing");
    assert.equal(newTarget.spaceId, "s-new");
    setSelectedSpace(newTarget.id);

    h.calls[0]!.resolve({ ok: true, closedTerminals: 1 });
    await pending;

    assert.equal(shellStore.get().selectedSpace, newTarget.id);
    assert.ok(shellStore.get().tabs.some((t) => t.docSpaceId === "s-new"));
    assert.equal(getSidebarSpace("h1", "同名空间")?.spaceId, "s-new");
    assert.equal(getSidebarSpace("h1", "同名空间")?.count, 1);
    assert.equal(isSpaceDeleted("h1", "s-old", "同名空间"), true);
    assert.equal(isSpaceDeleted("h1", "s-new", "同名空间"), false);

    // Even if an earlier failed entry for s-old existed, retry MUST refuse to target s-new.
    spaceCloseStore.set({
      entries: {
        "h1\u0000id:s-old": {
          entryKey: "h1\u0000id:s-old",
          attemptId: 99,
          deviceId: "h1",
          spaceId: "s-old",
          spaceName: "同名空间",
          spaceKey: "h1\u0000同名空间",
          count: 1,
          phase: "failed",
          message: "失败",
          startedAt: 1,
        },
      },
    });
    const beforeCalls = h.calls.length;
    await retrySpaceClose({ entryKey: "h1\u0000id:s-old", currentSpace: newTarget, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });
    assert.equal(h.calls.length, beforeCalls, "retry must never fire against replacement spaceId");
    reconcileSpaceCloseEntries(liveStore.get().spaces, liveStore.get().agents);
    assert.equal(Object.keys(spaceCloseStore.get().entries).length, 0);
  });

  test("confirmed close persists cleanly across reload and suppresses stale s-old while allowing fresh s-new", async () => {
    seedHost("h1", [{ id: "s-old", name: "刷新校验" }]);
    const target = getSidebarSpace("h1", "刷新校验")!;
    const h = makeRpcHarness();

    const pending = startSpaceClose({ target, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });
    h.calls[0]!.resolve({ ok: true, closedTerminals: 1 });
    await pending;
    flushShellPersistenceNow();

    const persisted = JSON.parse(localStorage.getItem("herdr-pocket-shell") || "{}") as { tabs?: Array<{ docSpaceId?: string }> };
    assert.ok(!(persisted.tabs ?? []).some((t) => t.docSpaceId === "s-old"));

    // Stale s-old replay must not resurrect.
    seedHost("h1", [{ id: "s-old", name: "刷新校验" }]);
    assert.equal(getSidebarSpace("h1", "刷新校验"), undefined);
    assert.ok(!shellStore.get().tabs.some((t) => t.docSpaceId === "s-old"));

    // Brand-new s-new under the same name MUST appear cleanly.
    seedHost("h1", [{ id: "s-new", name: "刷新校验" }]);
    assert.equal(getSidebarSpace("h1", "刷新校验")?.spaceId, "s-new");
    assert.ok(shellStore.get().tabs.some((t) => t.docSpaceId === "s-new"));
  });

  test("closing space hides its agents & prevents orphan ghost row when spaces frame precedes agents frame", async () => {
    seedHost("h1", [{ id: "s-old", name: "草稿空间" }, { id: "s-keep", name: "留存空间" }]);
    seedHost("h2", [{ id: "s-old", name: "草稿空间" }]);
    const oldAgent = liveStore.get().agents["h1"]!.find((a) => a.localId === "term-s-old")!;
    const peerAgent = liveStore.get().agents["h2"]![0]!;
    const target = getSidebarSpace("h1", "草稿空间")!;
    const h = makeRpcHarness();

    const pending = startSpaceClose({ target, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });
    // Agent belonging to closing space is immediately hidden; same-name peer on h2 stays visible.
    assert.equal(isAgentHiddenBySpaceClose(oldAgent, liveStore.get().spaces["h1"]), true);
    assert.equal(isAgentHiddenBySpaceClose(peerAgent, liveStore.get().spaces["h2"]), false);

    // Host drops s-old from spaces BEFORE agents snapshot updates -> must NOT resurrect an orphan row!
    liveStore.set((prev) => ({
      ...prev,
      spaces: { ...prev.spaces, h1: prev.spaces["h1"]!.filter((s) => s.id !== "s-old") },
      rev: prev.rev + 1,
    }));
    assert.equal(getSidebarSpace("h1", "草稿空间"), undefined, "stale agent must not resurrect orphan space row");
    assert.equal(isAgentHiddenBySpaceClose(oldAgent, liveStore.get().spaces["h1"]), true);

    h.calls[0]!.resolve({ ok: false, message: "not closed" });
    await pending;
    assert.equal(isAgentHiddenBySpaceClose(oldAgent, liveStore.get().spaces["h1"]), false);
  });

  test("distinguishes post-send uncertain disconnects from pre-send disconnects and enforces read-only retry before confirmed live", async () => {
    assert.equal(isUnverifiedCloseError({ code: "offline", message: "电脑端断开了连接", uncertain: true }), true);
    assert.equal(isUnverifiedCloseError({ code: "offline", message: "直连断开了", uncertain: true }), true);
    assert.equal(isUnverifiedCloseError({ code: "offline", message: "直连断开了", uncertain: false }), false);
    assert.equal(isUnverifiedCloseError({ code: "offline", message: "还没连上服务器" }), false);
    assert.equal(isUnverifiedCloseError({ code: "forbidden", message: "当前权限不支持此操作" }), false);

    // Pre-send disconnect -> direct failed, 0 spaces.list calls
    seedHost("h1", [{ id: "s-old", name: "断连测试" }]);
    const hPre = makeRpcHarness();
    const pPre = startSpaceClose({ target: getSidebarSpace("h1", "断连测试")!, allByKey: makeAllByKey(), toast: hPre.toast, deps: hPre.deps });
    hPre.calls[0]!.reject(Object.assign(new Error("还没连上服务器"), { code: "offline", uncertain: false }));
    await pPre;
    assert.equal(hPre.calls.filter((c) => c.method === "spaces.list").length, 0);
    assert.equal(findSpaceCloseEntry(spaceCloseStore.get().entries, getSidebarSpace("h1", "断连测试")!)?.phase, "failed");

    // Post-send disconnect (uncertain: true) -> triggers spaces.list; before confirmed live, retrySpaceClose ONLY re-reads spaces.list
    resetSpaceCloseStateForTest();
    const hPost = makeRpcHarness();
    const sp = getSidebarSpace("h1", "断连测试")!;
    const pPost = startSpaceClose({ target: sp, allByKey: makeAllByKey(), toast: hPost.toast, deps: hPost.deps });
    hPost.calls[0]!.reject(Object.assign(new Error("电脑端断开了连接"), { code: "offline", uncertain: true }));
    await pPost;
    assert.equal(hPost.calls.filter((c) => c.method === "spaces.list").length, 1);
    const entry = findSpaceCloseEntry(spaceCloseStore.get().entries, sp)!;
    assert.equal(entry.phase, "unverified");
    assert.equal(entry.verifiedPresent, false);

    // First spaces.list fails -> calling retrySpaceClose or reverifySpaceClose must ONLY send spaces.list, NEVER space.delete!
    hPost.calls[1]!.reject(Object.assign(new Error("still offline"), { code: "offline" }));
    await tick();
    const reverifyP = retrySpaceClose({ entryKey: entry.entryKey, currentSpace: sp, allByKey: makeAllByKey(), toast: hPost.toast, deps: hPost.deps });
    assert.equal(hPost.calls.filter((c) => c.method === "space.delete").length, 1, "must NOT resend space.delete before read-back proves space still live");
    assert.equal(hPost.calls.filter((c) => c.method === "spaces.list").length, 2);

    // Read-back confirms space is still live -> verifiedPresent becomes true, now explicit retry MAY send space.delete
    hPost.calls[2]!.resolve({ spaces: [{ id: "s-old", name: "断连测试" }] });
    await reverifyP;
    assert.equal(findSpaceCloseEntry(spaceCloseStore.get().entries, sp)?.verifiedPresent, true);
    const retryDel = reverifySpaceClose({ entryKey: entry.entryKey, currentSpace: sp, allByKey: makeAllByKey(), toast: hPost.toast, deps: hPost.deps });
    assert.equal(hPost.calls.filter((c) => c.method === "spaces.list").length, 3);
    hPost.calls[3]!.resolve({ spaces: [{ id: "s-old", name: "断连测试" }] });
    await retryDel;
  });

  test("bad_request validation errors and forbidden never fall back to legacy herdr.command; strict spaces.list validation rejects malformed/negative envelopes", async () => {
    assert.equal(parseVerifiedDesktopSpacesList({}), null);
    assert.equal(parseVerifiedDesktopSpacesList({ spaces: [{}] }), null);
    assert.equal(parseVerifiedDesktopSpacesList({ spaces: [{ id: "a", name: "A" }, null] }), null);
    assert.equal(parseVerifiedDesktopSpacesList({ spaces: [{ id: "a", name: "" }] }), null);
    assert.equal(parseVerifiedDesktopSpacesList({ ok: false, spaces: [] }), null);
    assert.deepEqual(parseVerifiedDesktopSpacesList({ spaces: [] }), []);

    for (const err of [
      { code: "bad_request", message: "空间不匹配" },
      { code: "forbidden", message: "当前权限不支持此操作" },
    ]) {
      resetSpaceCloseStateForTest();
      seedHost("h1", [{ id: "s-old", name: "校验空间" }]);
      const h = makeRpcHarness();
      const p = startSpaceClose({ target: getSidebarSpace("h1", "校验空间")!, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });
      h.calls[0]!.reject(Object.assign(new Error(err.message), { code: err.code }));
      await p;
      assert.equal(h.calls.filter((c) => c.method === "herdr.command").length, 0, `must not fallback on ${err.code}`);
      assert.equal(isSpaceDeleted("h1", "s-old", "校验空间"), false);
    }
  });

  test("two same-name spaces before start and same-key agent moved to another space preserve live agents on settlement", async () => {
    // 1. Two spaces with identical name before start: closing old must not wipe surviving agents
    seedHost("h1", [{ id: "s-old", name: "同名" }, { id: "s-new", name: "同名" }, { id: "s-keep", name: "留存" }]);
    const h1 = makeRpcHarness();
    const p1 = startSpaceClose({ target: getSidebarSpace("h1", "同名")!, allByKey: makeAllByKey(), toast: h1.toast, deps: h1.deps });
    h1.calls[0]!.resolve({ ok: true });
    await p1;
    assert.ok(liveStore.get().agents["h1"]!.some((a) => a.localId === "term-s-new"), "sibling same-name space agent must survive");

    // 2. Same agent key moved to Keep space before ACK must survive settlement
    resetSpaceCloseStateForTest();
    clearDeletionTombstonesForTest();
    seedHost("h1", [{ id: "s-old", name: "草稿" }, { id: "s-keep", name: "留存" }]);
    const h2 = makeRpcHarness();
    const p2 = startSpaceClose({ target: getSidebarSpace("h1", "草稿")!, allByKey: makeAllByKey(), toast: h2.toast, deps: h2.deps });
    liveStore.set((prev) => ({
      ...prev,
      agents: {
        ...prev.agents,
        h1: prev.agents["h1"]!.map((a) => (a.localId === "term-s-old" ? { ...a, where: "留存 / 终端" } : a)),
      },
      rev: prev.rev + 1,
    }));
    const moved = liveStore.get().agents["h1"]!.find((a) => a.localId === "term-s-old")!;
    assert.equal(isAgentHiddenBySpaceClose(moved, liveStore.get().spaces["h1"]), false, "moved agent must not be hidden");
    h2.calls[0]!.resolve({ ok: true });
    await p2;
    assert.ok(liveStore.get().agents["h1"]!.some((a) => a.key === moved.key), "moved agent must survive settlement");
  });

  test("createReadCoalescer isolates post-delete spaces.list verification from stale pre-close in-flight reads while preserving concurrent read coalescing", async () => {
    const coalescer = createReadCoalescer();
    let wireReads = 0;
    const resolvers: Array<(v: unknown) => void> = [];
    const readExec = () => {
      wireReads += 1;
      return new Promise((r) => resolvers.push(r));
    };

    // Two concurrent reads without an intervening write STILL coalesce into 1 wire read.
    const r1 = coalescer.run("h1", "spaces.list", {}, readExec);
    const r2 = coalescer.run("h1", "spaces.list", {}, readExec);
    assert.equal(r1, r2);
    assert.equal(wireReads, 1);

    // Other host stays isolated.
    const otherRead = coalescer.run("h2", "spaces.list", {}, readExec);
    assert.equal(wireReads, 2);

    // Write `space.delete` on h1 fences pre-close in-flight reads on h1 ONLY.
    await coalescer.run("h1", "space.delete", { spaceId: "s-old" }, async () => ({}));
    const postRead = coalescer.run("h1", "spaces.list", {}, readExec);
    assert.notEqual(postRead, r1, "post-write read must not reuse pre-write in-flight promise");
    assert.equal(wireReads, 3);
    // h2 read is still coalesced with itself!
    assert.equal(coalescer.run("h2", "spaces.list", {}, readExec), otherRead);

    resolvers[0]!({ spaces: [{ id: "stale", name: "旧" }] });
    resolvers[1]!({ spaces: [{ id: "h2", name: "异机" }] });
    resolvers[2]!({ spaces: [{ id: "fresh", name: "新" }] });
    assert.deepEqual(await r1, { spaces: [{ id: "stale", name: "旧" }] });
    assert.deepEqual(await postRead, { spaces: [{ id: "fresh", name: "新" }] });
  });

  test("unverified close blocks menu & startSpaceClose before read-back (even after dismiss or lost-ID orphan) while unlocking once verifiedPresent or for successor ID", async () => {
    seedHost("h1", [{ id: "s-old", name: "演示" }, { id: "s-keep", name: "留存" }]);
    const h = makeRpcHarness();
    const target = getSidebarSpace("h1", "演示")!;
    const p1 = startSpaceClose({ target, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });
    h.calls[0]!.reject(Object.assign(new Error("电脑端断开了连接"), { code: "offline", uncertain: true }));
    await p1;

    const entry = findSpaceCloseEntry(spaceCloseStore.get().entries, target)!;
    assert.equal(entry.phase, "unverified");
    assert.equal(entry.verifiedPresent, false);
    assert.equal(isSpaceCloseMenuBlocked(spaceCloseStore.get().entries, target), true);
    assert.ok(findPendingSpaceCloseLock(target));

    // Direct startSpaceClose while unverified && !verifiedPresent must NOT send a 2nd space.delete
    const pBlocked = startSpaceClose({ target, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });
    assert.equal(h.calls.filter((c) => c.method === "space.delete").length, 1);

    // Dismissing inline status bar (「忽略」) must NOT bypass the unverified lock
    dismissSpaceCloseEntry(entry.entryKey);
    assert.equal(findSpaceCloseEntry(spaceCloseStore.get().entries, target), null);
    assert.ok(findPendingSpaceCloseLock(target), "unverified lock must survive dismiss");

    // Calling startSpaceClose after dismiss OR with a lost-ID orphan row must still refuse space.delete and restore read-only verification
    const orphanTarget: SidebarSpace = { ...target, spaceId: undefined };
    assert.ok(findPendingSpaceCloseLock(orphanTarget), "lost-ID orphan must inherit active unverified lock");
    const pAfterDismiss = startSpaceClose({ target: orphanTarget, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });
    assert.equal(h.calls.filter((c) => c.method === "space.delete").length, 1);
    assert.equal(findSpaceCloseEntry(spaceCloseStore.get().entries, target)?.phase, "unverified");

    // Distinct same-name successor ID is never blocked by old ID's unverified lock
    const successor: SidebarSpace = { ...target, spaceId: "s-new" };
    assert.equal(findPendingSpaceCloseLock(successor), null);
    assert.equal(isSpaceCloseMenuBlocked(spaceCloseStore.get().entries, successor), false);

    // Resolve latest spaces.list proving s-old is still live -> updates status copy, replaces stale unverified toast, and unlocks explicit close
    const listCalls = h.calls.filter((c) => c.method === "spaces.list");
    for (const lc of listCalls) lc.resolve({ spaces: [{ id: "s-old", name: "演示" }, { id: "s-keep", name: "留存" }] });
    await Promise.all([pBlocked, pAfterDismiss]);
    await tick();
    const verifiedEntry = findSpaceCloseEntry(spaceCloseStore.get().entries, target)!;
    assert.equal(verifiedEntry.verifiedPresent, true);
    assert.equal(verifiedEntry.message, "仍在运行，未关闭");
    assert.equal(h.notices.at(-1)?.message, "空间「演示」仍在运行，未关闭", "must replace stale unverified toast once spaces.list confirms space is still live");
    assert.equal(h.notices.at(-1)?.isError, true);
    assert.equal(h.calls.filter((c) => c.method === "space.delete").length, 1, "must not auto-resend space.delete");
    assert.equal(findPendingSpaceCloseLock(target), null);
    assert.equal(isSpaceCloseMenuBlocked(spaceCloseStore.get().entries, target), false);

    // Now explicit retry IS allowed and sends pinned space.delete
    const pRetry = startSpaceClose({ target, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });
    assert.equal(h.calls.filter((c) => c.method === "space.delete").length, 2);
    h.calls.filter((c) => c.method === "space.delete")[1]!.resolve({ ok: true });
    await pRetry;
    assert.equal(isSpaceDeleted("h1", "s-old", "演示"), true);
  });

  test("createReadCoalescer.readEpoch bumps monotonically per host on space writes without affecting other hosts", async () => {
    const coalescer = createReadCoalescer();
    const h1Before = coalescer.readEpoch("h1", "spaces.list");
    const h2Before = coalescer.readEpoch("h2", "spaces.list");
    await coalescer.run("h1", "space.delete", { spaceId: "s-old" }, async () => ({ ok: true }));
    assert.ok(coalescer.readEpoch("h1", "spaces.list") > h1Before, "space.delete must advance h1 spaces.list epoch");
    assert.equal(coalescer.readEpoch("h2", "spaces.list"), h2Before, "other host epoch must remain untouched");
  });

  test("q56-desk-follow: hidden shells are counted in confirm scope, membership growth forces re-confirm, orphan replacement blocks name-only delete, and legacy where collision fails closed", async () => {
    // 1. Default showShells=false: sidebar row count is 0, yet host has 1 hidden shell -> confirm MUST report 1 (never "空空间")
    liveStore.set({
      devices: { h1: { id: "h1", name: "本机", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
      spaces: { h1: [{ id: "sp-a", name: "日常空间", folder: "/workspace/a", terminals: 1 }, { id: "sp-keep", name: "留存", folder: "/workspace/keep", terminals: 1 }] },
      agents: {
        h1: [
          { key: "h1/hc:shell-a", deviceId: "h1", localId: "shell-a", source: "hc", harness: "sh", where: "日常空间 / shell-a", status: "idle", updatedAt: 1, isShell: true },
          { key: "h1/hc:keep-1", deviceId: "h1", localId: "keep-1", source: "hc", harness: "codex", where: "留存 / keep-1", status: "idle", updatedAt: 1, isShell: false },
        ],
      },
      rev: liveStore.get().rev + 1,
    });
    const visibleFilteredSpaces = buildHostSpaces("h1", liveStore.get().spaces["h1"], liveStore.get().agents["h1"]!.filter((a) => !a.isShell), liveStore.get().devices);
    const sidebarRow = visibleFilteredSpaces.find((s) => s.name === "日常空间")!;
    assert.equal(sidebarRow.count, 0, "sidebar filters hidden shells when showShells=false");
    const preparedShell = prepareSpaceCloseTarget(sidebarRow, liveStore.get().spaces, liveStore.get().agents, shellStore.get().tabs);
    assert.equal(preparedShell.count, 1);
    assert.deepEqual(preparedShell.expectedAgentKeys, ["h1/hc:shell-a"]);
    const shellModal = describeSpaceCloseDialog(preparedShell, shellStore.get().tabs, (k) => makeAllByKey().get(k), liveStore.get().spaces, liveStore.get().agents);
    assert.doesNotMatch(shellModal, /空空间/);
    assert.match(shellModal, /1 个运行中的终端或会话/);

    // 2. Empty dialog -> new agent spawns before click -> blocks stale confirm, updates target for re-confirm, 2nd click succeeds
    liveStore.set({
      spaces: { h1: [{ id: "sp-a", name: "日常空间", folder: "/workspace/a", terminals: 0 }, { id: "sp-keep", name: "留存", folder: "/workspace/keep", terminals: 0 }] },
      agents: { h1: [] },
      rev: liveStore.get().rev + 1,
    });
    const emptyRow = getSidebarSpace("h1", "日常空间")!;
    const preparedEmpty = prepareSpaceCloseTarget(emptyRow, liveStore.get().spaces, liveStore.get().agents, shellStore.get().tabs);
    assert.match(describeSpaceCloseDialog(preparedEmpty, shellStore.get().tabs, (k) => makeAllByKey().get(k), liveStore.get().spaces, liveStore.get().agents), /空空间/);
    liveStore.set({
      spaces: { h1: [{ id: "sp-a", name: "日常空间", folder: "/workspace/a", terminals: 1 }, { id: "sp-keep", name: "留存", folder: "/workspace/keep", terminals: 0 }] },
      agents: { h1: [{ key: "h1/hc:late-1", deviceId: "h1", localId: "late-1", source: "hc", harness: "codex", where: "日常空间 / late-1", status: "idle", updatedAt: 2, isShell: false }] },
      rev: liveStore.get().rev + 1,
    });
    const grewVerdict = evaluateSpaceCloseTarget(preparedEmpty, liveStore.get().spaces, liveStore.get().agents, shellStore.get().tabs);
    assert.equal(grewVerdict.status, "grew");
    assert.equal(grewVerdict.totalCount, 1);
    const grewCopy = describeSpaceCloseDialog(preparedEmpty, shellStore.get().tabs, (k) => makeAllByKey().get(k), liveStore.get().spaces, liveStore.get().agents);
    assert.doesNotMatch(grewCopy, /空空间/);
    assert.match(grewCopy, /1 个运行中的终端或会话/);
    const hGrew = makeRpcHarness();
    await startSpaceClose({ target: preparedEmpty, allByKey: makeAllByKey(), toast: hGrew.toast, deps: hGrew.deps });
    assert.equal(hGrew.calls.length, 0, "stale empty confirm must not submit after agent spawned");
    // Re-confirm with updated snapshot succeeds
    const reconfirmReady = evaluateSpaceCloseTarget(grewVerdict.updatedTarget!, liveStore.get().spaces, liveStore.get().agents, shellStore.get().tabs);
    assert.equal(reconfirmReady.status, "ready");
    const pReconfirm = startSpaceClose({ target: grewVerdict.updatedTarget!, allByKey: makeAllByKey(), toast: hGrew.toast, deps: hGrew.deps });
    assert.equal(hGrew.calls.filter((c) => c.method === "space.delete").length, 1);
    hGrew.calls[0]!.resolve({ ok: true });
    await pReconfirm;

    // 3. Orphan row (no spaceId) -> replaced by new same-name space-B with work-B -> MUST disable confirm & send 0 RPC
    resetSpaceCloseStateForTest();
    clearDeletionTombstonesForTest();
    liveStore.set({
      spaces: { h1: [{ id: "sp-keep", name: "留存", folder: "/workspace/keep", terminals: 0 }] },
      agents: { h1: [{ key: "h1/hc:work-a", deviceId: "h1", localId: "work-a", source: "hc", harness: "codex", where: "日常空间 / work-a", status: "idle", updatedAt: 1, isShell: false }] },
      rev: liveStore.get().rev + 1,
    });
    const orphanRow = getSidebarSpace("h1", "日常空间")!;
    assert.equal(orphanRow.spaceId, undefined);
    const preparedOrphan = prepareSpaceCloseTarget(orphanRow, liveStore.get().spaces, liveStore.get().agents, shellStore.get().tabs);
    liveStore.set({
      spaces: { h1: [{ id: "sp-b", name: "日常空间", folder: "/workspace/b", terminals: 1 }, { id: "sp-keep", name: "留存", folder: "/workspace/keep", terminals: 0 }] },
      agents: { h1: [{ key: "h1/hc:work-b", deviceId: "h1", localId: "work-b", source: "hc", harness: "codex", where: "日常空间 / work-b", status: "idle", updatedAt: 2, isShell: false }] },
      rev: liveStore.get().rev + 1,
    });
    assert.equal(isSpaceCloseConfirmDisabled(preparedOrphan, liveStore.get().spaces, liveStore.get().agents, shellStore.get().tabs), true);
    const hOrphan = makeRpcHarness();
    await startSpaceClose({ target: preparedOrphan, allByKey: makeAllByKey(), toast: hOrphan.toast, deps: hOrphan.deps });
    assert.equal(hOrphan.calls.length, 0, "replaced orphan must never send name-only space.delete against space-B");

    // 4. Desktop legacy where collision fails closed while authoritative agent.spaceId/spaceName disambiguates cleanly
    const colSpaces = [{ id: "sp-short", name: "甲空间", terminals: 1 }, { id: "sp-long", name: "甲空间 / 验收", terminals: 1 }];
    const legacyAg: Agent = { key: "h1/hc:vis", deviceId: "h1", localId: "vis", source: "hc", harness: "codex", where: "甲空间 / 验收", status: "idle", updatedAt: 1, isShell: false };
    assert.deepEqual(matchDesktopAgentSpaces(legacyAg, colSpaces), ["甲空间 / 验收", "甲空间"]);
    liveStore.set({ spaces: { h1: colSpaces }, agents: { h1: [legacyAg] }, rev: liveStore.get().rev + 1 });
    const longTarget = prepareSpaceCloseTarget({ id: "h1\u0000甲空间 / 验收", deviceId: "h1", spaceId: "sp-long", name: "甲空间 / 验收", count: 1, blocked: 0, best: "idle", latest: 1 }, liveStore.get().spaces, liveStore.get().agents, []);
    assert.equal(evaluateSpaceCloseTarget(longTarget, liveStore.get().spaces, liveStore.get().agents, []).status, "ambiguous");
    assert.equal(isSpaceCloseConfirmDisabled(longTarget, liveStore.get().spaces, liveStore.get().agents, []), true);

    const authAg: Agent = { ...legacyAg, spaceId: "sp-short", spaceName: "甲空间" };
    assert.deepEqual(matchDesktopAgentSpaces(authAg, colSpaces), ["甲空间"]);
    liveStore.set({ spaces: { h1: colSpaces }, agents: { h1: [authAg] }, rev: liveStore.get().rev + 1 });
    const shortTarget = prepareSpaceCloseTarget({ id: "h1\u0000甲空间", deviceId: "h1", spaceId: "sp-short", name: "甲空间", count: 1, blocked: 0, best: "idle", latest: 1 }, liveStore.get().spaces, liveStore.get().agents, []);
    assert.equal(evaluateSpaceCloseTarget(shortTarget, liveStore.get().spaces, liveStore.get().agents, []).status, "ready");
    assert.deepEqual(shortTarget.expectedAgentKeys, [authAg.key]);
  });

  test("q56-desk-navigation: resolveSpawnSpaceTarget blocks Cmd+T/+/split onto closing space while allowing explicit B and same-name successor, and DesktopShell keeps stage-work mounted across assistant switches", async () => {
    const spA = { id: "stable-A", name: "A", folder: "/workspace/A", active: true, terminals: 1 };
    const spB = { id: "stable-B", name: "B", folder: "/workspace/B", active: false, terminals: 0 };
    const agA: Agent = {
      key: "h/hc:t", deviceId: "h", localId: "t", source: "hc", harness: "sh",
      where: "A / job", cwd: "/workspace/A", status: "idle", updatedAt: 1, isShell: true,
      spaceId: "stable-A", spaceName: "A",
    };
    liveStore.set({
      devices: { h: { id: "h", name: "本机", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
      spaces: { h: [spA, spB] },
      agents: { h: [agA] },
      rev: liveStore.get().rev + 1,
    });

    // Control before close: targets stable-A cleanly
    const before = resolveSpawnSpaceTarget({
      hostId: "h", hostSpacesList: [spA], preferredSpace: null, selHost: "h", selSpace: "A", activeAgent: agA,
    });
    assert.equal(before.blockedReason, null);
    assert.equal(before.blockedReason === null ? before.matchedSpace?.id : null, "stable-A");

    // Start closing stable-A (pending)
    const h = makeRpcHarness();
    const rowA = getSidebarSpace("h", "A")!;
    const pClose = startSpaceClose({ target: rowA, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });

    // 1. Only space A is closing -> Cmd+T / + must NOT fall back to stable-A
    const onlyClosing = resolveSpawnSpaceTarget({
      hostId: "h", hostSpacesList: [spA], preferredSpace: null, selHost: null, selSpace: null,
    });
    assert.notEqual(onlyClosing.blockedReason, null, "must block spawn when only space on host is closing");

    // 2. Dirty file tab of closing A active while B exists but unselected -> Cmd+T / + / splitRight must block
    for (const splitTarget of [false, true]) {
      const dirtyBlocked = resolveSpawnSpaceTarget({
        hostId: "h", hostSpacesList: [spA, spB], splitTarget, preferredSpace: null,
        selHost: null, selSpace: null, activeAgent: agA, targetSpaceKey: "h\u0000A",
      });
      assert.notEqual(dirtyBlocked.blockedReason, null, `must block spawn (split=${splitTarget}) on detached dirty file of closing A`);
    }

    // 3. Explicit selection of B -> allowed targeting stable-B
    const explicitB = resolveSpawnSpaceTarget({
      hostId: "h", hostSpacesList: [spA, spB], preferredSpace: null, selHost: "h", selSpace: "B",
    });
    assert.equal(explicitB.blockedReason, null);
    assert.equal(explicitB.blockedReason === null ? explicitB.matchedSpace?.id : null, "stable-B");

    // 4. Same-name successor stable-A2 arriving while stable-A is closing -> allowed targeting stable-A2
    const spA2 = { id: "stable-A2", name: "A", folder: "/workspace/A2", active: false, terminals: 0 };
    const successorRes = resolveSpawnSpaceTarget({
      hostId: "h", hostSpacesList: [spA, spA2], preferredSpace: null, selHost: "h", selSpace: "A",
    });
    assert.equal(successorRes.blockedReason, null);
    assert.equal(successorRes.blockedReason === null ? successorRes.matchedSpace?.id : null, "stable-A2");

    // 5. DesktopShell keeps stage-work mounted (hidden via display:none) when switching to assistant mode so dirty drafts survive
    const { readFileSync } = await import("node:fs");
    const deskSrc = readFileSync(new URL("../src/shell/DesktopShell.tsx", import.meta.url), "utf8");
    const workStageIdx = deskSrc.indexOf('key="stage-work"');
    assert.ok(workStageIdx > 0, "stage-work container must exist");
    const workStageChunk = deskSrc.slice(workStageIdx, workStageIdx + 220);
    assert.match(workStageChunk, /hidden=\{workbenchMode === "assistant"\}/);
    assert.match(workStageChunk, /display: "none"/);

    h.calls[0]!.reject(Object.assign(new Error("cancel"), { code: "forbidden" }));
    await pClose;
  });

  test("q56-after-confirm: startSpaceClose sends normalized expectedTerminals (including [] for empty space) and refreshes on host conflict without herdr.command fallback", async () => {
    // 1. Empty space sends expectedTerminals: [] and refreshes host on conflict without tombstoning or fallback
    seedHost("h1", [{ id: "s-empty", name: "空空间", empty: true }, { id: "s-keep", name: "留存" }]);
    const emptyPrepared = prepareSpaceCloseTarget(getSidebarSpace("h1", "空空间")!, liveStore.get().spaces, liveStore.get().agents, shellStore.get().tabs);
    const hEmpty = makeRpcHarness();
    const pEmpty = startSpaceClose({ target: emptyPrepared, allByKey: makeAllByKey(), toast: hEmpty.toast, deps: hEmpty.deps });
    assert.deepEqual(hEmpty.calls[0]!.params, { spaceId: "s-empty", spaceName: "空空间", expectedTerminals: [] });
    hEmpty.calls[0]!.reject(Object.assign(new Error("空间内新增或更换了运行中的终端，请刷新后重新确认"), { code: "conflict" }));
    await pEmpty;
    assert.equal(hEmpty.calls.filter((c) => c.method === "herdr.command").length, 0);
    assert.equal(hEmpty.effects.includes("refreshSpaces:h1"), true, "conflict must refresh host spaces for re-confirmation");
    assert.equal(hEmpty.effects.includes("refreshDoc:h1"), true, "conflict must pull fresh host doc for re-confirmation");
    assert.equal(isSpaceDeleted("h1", "s-empty", "空空间"), false);

    // 2. Non-empty space sends normalized local terminal IDs in expectedTerminals
    resetSpaceCloseStateForTest();
    clearDeletionTombstonesForTest();
    seedHost("h1", [{ id: "s-run", name: "运行空间" }, { id: "s-keep", name: "留存" }]);
    const runPrepared = prepareSpaceCloseTarget(getSidebarSpace("h1", "运行空间")!, liveStore.get().spaces, liveStore.get().agents, shellStore.get().tabs);
    const hRun = makeRpcHarness();
    const pRun = startSpaceClose({ target: runPrepared, allByKey: makeAllByKey(), toast: hRun.toast, deps: hRun.deps });
    assert.deepEqual(hRun.calls[0]!.params, { spaceId: "s-run", spaceName: "运行空间", expectedTerminals: ["term-s-run"] });
    hRun.calls[0]!.resolve({ ok: true, closedTerminals: 1 });
    await pRun;
  });

  test("q56-host-confirm-only: sends expectedTerminalGenerations from agent birth metadata and never downgrades member-confirmed closes or non-method unsupported errors to herdr.command", async () => {
    const born = Date.UTC(2026, 0, 1);
    const rootPid = 101;
    liveStore.set({
      devices: { h1: { id: "h1", name: "本机", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
      spaces: { h1: [{ id: "sp-a", name: "日常空间", folder: "/workspace/a", terminals: 1 }, { id: "sp-keep", name: "留存", folder: "/workspace/keep", terminals: 0 }] },
      agents: {
        h1: [{
          key: "h1/hc:work-A", deviceId: "h1", localId: "work-A", source: "hc", harness: "codex",
          where: "日常空间 / work-A", status: "idle", updatedAt: 1, isShell: false,
          spaceId: "sp-a", spaceName: "日常空间", terminalCreatedMs: born, terminalPid: rootPid,
        }],
      },
      rev: liveStore.get().rev + 1,
    });
    const prepared = prepareSpaceCloseTarget(getSidebarSpace("h1", "日常空间")!, liveStore.get().spaces, liveStore.get().agents, shellStore.get().tabs);

    // 1. Confirmed close emits expectedTerminals + expectedTerminalGenerations and MUST NOT downgrade on unknown method or docSet unsupported
    for (const errMsg of ["无法保存空间布局", "unknown method space.delete"]) {
      resetSpaceCloseStateForTest();
      clearDeletionTombstonesForTest();
      const h = makeRpcHarness();
      const p = startSpaceClose({ target: prepared, allByKey: makeAllByKey(), toast: h.toast, deps: h.deps });
      assert.deepEqual(h.calls[0]!.params, {
        spaceId: "sp-a",
        spaceName: "日常空间",
        expectedTerminals: ["work-A"],
        expectedTerminalGenerations: { "work-A": { createdMs: born, pid: rootPid } },
      });
      h.calls[0]!.reject(Object.assign(new Error(errMsg), { code: "unsupported" }));
      await p;
      assert.equal(h.calls.filter((c) => c.method === "herdr.command").length, 0, `must not downgrade confirmed close on "${errMsg}"`);
      assert.equal(isSpaceDeleted("h1", "sp-a", "日常空间"), false);
    }

    // 2. Unpinned legacy caller without expectedTerminals still rejects "无法保存空间布局" yet preserves explicit unknown-method fallback
    resetSpaceCloseStateForTest();
    clearDeletionTombstonesForTest();
    const unpinnedRow = getSidebarSpace("h1", "日常空间")!;
    const hDocErr = makeRpcHarness();
    const pDocErr = startSpaceClose({ target: unpinnedRow, allByKey: makeAllByKey(), toast: hDocErr.toast, deps: hDocErr.deps });
    hDocErr.calls[0]!.reject(Object.assign(new Error("无法保存空间布局"), { code: "unsupported" }));
    await pDocErr;
    assert.equal(hDocErr.calls.filter((c) => c.method === "herdr.command").length, 0, "non-method unsupported error must never downgrade");

    resetSpaceCloseStateForTest();
    clearDeletionTombstonesForTest();
    const hLegacy = makeRpcHarness();
    const pLegacy = startSpaceClose({ target: unpinnedRow, allByKey: makeAllByKey(), toast: hLegacy.toast, deps: hLegacy.deps });
    hLegacy.calls[0]!.reject(Object.assign(new Error("unknown method space.delete"), { code: "unsupported" }));
    await tick();
    assert.equal(hLegacy.calls.filter((c) => c.method === "herdr.command").length, 1);
    hLegacy.calls[1]!.resolve({ ok: true });
    await pLegacy;
  });
});
