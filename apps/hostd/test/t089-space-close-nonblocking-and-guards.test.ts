/**
 * Permanent behavioral regression tests for non-blocking `space.delete` and close-target safety:
 * - Post-close refresh (`hc.list`, `refreshNames`, `herdr.refreshNow`) never blocks RPC reply.
 * - Partial kill failure after doc removal forgets space & publishes immediately without stalling on slow `rm`.
 * - `doc.get` read errors/timeouts fail closed with 0 kills and 0 writes (never fold into null).
 * - CAS retry rejects replacement under the same `(id, name)` when folder identity changed.
 * - In-flight terminal ownership reassignment during `label` clear aborts `kill`.
 * - Positive controls for empty space and running-terminal space remain intact.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { HerdrApp, NoDesktopApp } from "../src/create.ts";
import { CloseTargetError, type CloseCore } from "../src/closeTargets.ts";
import { HcAdapter, type HcTerminal } from "../src/hc.ts";
import { extractHcSpaceIdentity } from "../src/hcSpaceIdentity.ts";
import { HerdrAdapter } from "../src/herdr.ts";

function makeGate() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  const wait = new Promise<void>((r) => {
    release = r;
  });
  return {
    entered,
    release,
    block: () => {
      enter();
      return wait;
    },
  };
}

function makeSpace(id: string, name: string, addrs: string[], folder?: string) {
  return {
    id,
    name,
    ...(folder ? { folder } : {}),
    tabs: addrs.map((addr) => ({ id: `tab-${addr}`, root: { terminal: addr } })),
  };
}

function makeCore(spaces: Array<Record<string, unknown>>) {
  let doc = { spaces: structuredClone(spaces) };
  let version = 1;
  const terminals = new Map<string, HcTerminal>();
  const killed: string[] = [];
  const removed: string[] = [];
  const labeled: Array<{ addr: string; labels: Record<string, string> }> = [];
  const seed = () => {
    terminals.clear();
    for (const sp of doc.spaces as Array<{ id: string; name: string; tabs?: Array<{ id: string; root?: { terminal?: string } }> }>) {
      for (const tab of sp.tabs ?? []) {
        const addr = tab.root?.terminal;
        if (addr) {
          terminals.set(addr, {
            address: addr,
            labels: { "herdr.space": sp.id, "herdr.tab": tab.id, where: `${sp.name} / shell` },
          });
        }
      }
    }
  };
  seed();
  const core: CloseCore = {
    terminals,
    docGet: async () => ({ version, value: structuredClone(doc) }),
    docSet: async (_name, value, v) => {
      if (v !== version) return null;
      doc = structuredClone(value) as { spaces: Array<Record<string, unknown>> };
      return ++version;
    },
    label: async (addr, labels) => {
      labeled.push({ addr, labels });
    },
    kill: async (addr) => {
      killed.push(addr);
    },
    rm: async (addr) => {
      removed.push(addr);
    },
  };
  return { core, terminals, killed, removed, labeled, getDoc: () => doc, setDoc: (next: Array<Record<string, unknown>>) => { doc = { spaces: structuredClone(next) }; version++; seed(); } };
}

test("HcAdapter.docGet throws on timeout/missing-response/empty-envelope and only returns null on explicit not_found or result:null", async () => {
  const hc = new HcAdapter();
  let reply: unknown = { error: { message: "timeout" } };
  (hc as unknown as { oneShot: () => Promise<unknown> }).oneShot = async () => reply;
  await assert.rejects(() => hc.docGet("herdr-app"), /timeout/);

  reply = { error: { message: "missing response" } };
  await assert.rejects(() => hc.docGet("herdr-app"), /missing response/);

  reply = {};
  await assert.rejects(() => hc.docGet("herdr-app"), /malformed/);

  reply = { error: { data: { kind: "not_found" }, message: "document not found" } };
  assert.equal(await hc.docGet("herdr-app"), null);

  reply = { result: null };
  assert.equal(await hc.docGet("herdr-app"), null);

  reply = { result: { value: { spaces: [] }, version: 3 } };
  assert.deepEqual(await hc.docGet("herdr-app"), { value: { spaces: [] }, version: 3 });
});

test("deleteSpace fails closed when initial doc.get throws (zero kills, zero doc writes)", async () => {
  const app = new HerdrApp();
  app.command = async () => {
    throw new NoDesktopApp();
  };
  const fx = makeCore([makeSpace("space-A", "日程", ["tA"], "/workspace/a")]);
  let docSetCalls = 0;
  fx.core.docGet = async () => {
    throw new Error("timeout");
  };
  fx.core.docSet = async () => {
    docSetCalls += 1;
    return 2;
  };
  await assert.rejects(
    () => app.deleteSpace({ spaceId: "space-A", spaceName: "日程" }, fx.core),
    (err: unknown) => err instanceof CloseTargetError && err.code === "internal",
  );
  assert.equal(docSetCalls, 0);
  assert.deepEqual(fx.killed, []);
  assert.deepEqual(fx.removed, []);
});

test("deleteSpace CAS retry rejects same id+name replacement when folder identity changed", async () => {
  const app = new HerdrApp();
  app.command = async () => {
    throw new NoDesktopApp();
  };
  const fx = makeCore([makeSpace("space-A", "日程", ["tOld"], "/workspace/old")]);
  let attempts = 0;
  fx.core.docSet = async () => {
    attempts += 1;
    if (attempts === 1) {
      fx.setDoc([makeSpace("space-A", "日程", ["tNew"], "/workspace/new")]);
      return null;
    }
    throw new Error("should not commit replaced folder");
  };
  await assert.rejects(
    () => app.deleteSpace({ spaceId: "space-A", spaceName: "日程" }, fx.core),
    (err: unknown) => err instanceof CloseTargetError && err.code === "conflict",
  );
  assert.equal(attempts, 1);
  assert.deepEqual(fx.killed, []);
  assert.deepEqual(fx.getDoc().spaces.map((s) => s.id), ["space-A"]);
});

test("finishTerminals aborts kill when terminal is reassigned to another space while label clear is in flight", async () => {
  const app = new HerdrApp();
  app.command = async () => {
    throw new NoDesktopApp();
  };
  const fx = makeCore([makeSpace("space-A", "日程", ["tA"], "/workspace/a"), makeSpace("space-B", "日程", [], "/workspace/b")]);
  const gate = makeGate();
  fx.core.label = async (addr, labels) => {
    fx.labeled.push({ addr, labels });
    if (addr === "tA") await gate.block();
  };
  const pending = app.deleteSpace({ spaceId: "space-A", spaceName: "日程" }, fx.core);
  await gate.entered;
  fx.terminals.set("tA", { address: "tA", labels: { "herdr.space": "space-B", where: "日程 / moved" } });
  gate.release();
  const res = await pending;
  assert.equal(res.closedTerminals, 0);
  assert.deepEqual(fx.killed, []);
  assert.deepEqual(fx.removed, []);
});

test("finishTerminals aborts kill when terminal loses herdr.space and moves to another where prefix during label clear", async () => {
  const app = new HerdrApp();
  app.command = async () => {
    throw new NoDesktopApp();
  };
  const fx = makeCore([makeSpace("space-A", "日程", ["tA"], "/workspace/a"), makeSpace("space-B", "资料", [], "/workspace/b")]);
  const gate = makeGate();
  fx.core.label = async (addr, labels) => {
    fx.labeled.push({ addr, labels });
    if (addr === "tA") await gate.block();
  };
  const pending = app.deleteSpace({ spaceId: "space-A", spaceName: "日程" }, fx.core);
  await gate.entered;
  fx.terminals.set("tA", { address: "tA", labels: { where: "资料 / y" } });
  gate.release();
  const res = await pending;
  assert.equal(res.closedTerminals, 0);
  assert.deepEqual(fx.killed, []);
  assert.deepEqual(fx.removed, []);
});

test("post-ack doc.get timeout marks partial=true and invalidates spaces so host triggers refresh", async () => {
  const app = new HerdrApp();
  app.command = async () => ({ ok: true });
  let invalidated = 0;
  app.invalidateSpaces = () => { invalidated += 1; };
  const fx = makeCore([makeSpace("space-A", "日程", ["tA"], "/workspace/a")]);
  let reads = 0;
  const origGet = fx.core.docGet!;
  fx.core.docGet = async (name) => {
    reads += 1;
    if (reads === 2) throw new Error("timeout");
    return origGet(name);
  };
  await assert.rejects(
    () => app.deleteSpace({ spaceId: "space-A", spaceName: "日程" }, fx.core),
    (err: unknown) => err instanceof CloseTargetError && err.code === "internal" && err.partial === true && err.spaceId === "space-A",
  );
  assert.equal(invalidated, 1);
  assert.deepEqual(fx.killed, []);
});

test("partial kill failure after doc removal marks partial=true and rejects without waiting for slow rm", async () => {
  const app = new HerdrApp();
  app.command = async () => {
    throw new NoDesktopApp();
  };
  let invalidated = 0;
  app.invalidateSpaces = () => {
    invalidated += 1;
  };
  const fx = makeCore([makeSpace("space-A", "日程", ["tA", "tZ"], "/workspace/a")]);
  const rmGate = makeGate();
  fx.core.kill = async (addr) => {
    fx.killed.push(addr);
    if (addr === "tA") throw new Error("synthetic busy");
  };
  fx.core.rm = async (addr) => {
    fx.removed.push(addr);
    if (addr === "tZ") await rmGate.block();
  };

  let settledBeforeRmRelease = false;
  let caught: unknown;
  try {
    await app.deleteSpace({ spaceId: "space-A", spaceName: "日程" }, fx.core);
  } catch (e) {
    caught = e;
    settledBeforeRmRelease = true;
  }
  assert.equal(settledBeforeRmRelease, true);
  assert.ok(caught instanceof CloseTargetError);
  assert.equal(caught.code, "internal");
  assert.equal(caught.partial, true);
  assert.equal(caught.spaceId, "space-A");
  assert.equal(invalidated, 1);
  assert.deepEqual(fx.getDoc().spaces, []);
  await rmGate.entered;
  rmGate.release();
});

test("positive controls: empty space and running-terminal space close cleanly with exact closedTerminals", async () => {
  const app = new HerdrApp();
  app.command = async () => {
    throw new NoDesktopApp();
  };
  const emptyFx = makeCore([makeSpace("space-empty", "空空间", [], "/workspace/empty")]);
  const emptyRes = await app.deleteSpace({ spaceId: "space-empty", spaceName: "空空间" }, emptyFx.core);
  assert.deepEqual(emptyRes, { closedTerminals: 0, spaceId: "space-empty" });
  assert.deepEqual(emptyFx.getDoc().spaces, []);

  const liveFx = makeCore([makeSpace("space-run", "运行空间", ["t1", "t2"], "/workspace/run"), makeSpace("space-keep", "留存", ["t3"], "/workspace/keep")]);
  const liveRes = await app.deleteSpace({ spaceId: "space-run", spaceName: "运行空间" }, liveFx.core);
  assert.deepEqual(liveRes, { closedTerminals: 2, spaceId: "space-run" });
  assert.deepEqual(liveFx.killed.sort(), ["t1", "t2"]);
  assert.deepEqual(liveFx.removed.sort(), ["t1", "t2"]);
  assert.deepEqual(liveFx.getDoc().spaces.map((s) => s.id), ["space-keep"]);
});

test("HcAdapter.toAgent & HerdrAdapter.toAgent emit authoritative spaceId/spaceName even when where collides with spaced-slash sibling", () => {
  const shortId = "space-old";
  const longId = "space-new";
  const names = {
    spaces: new Map([[shortId, "甲空间"], [longId, "甲空间 / 验收"]]),
    tabs: new Map([["tab-vis", "验收"], ["tab-sh", "备用"]]),
    terminals: new Map([
      ["vis", { spaceId: shortId, spaceName: "甲空间", tabId: "tab-vis", tabName: "验收" }],
      ["sh", { spaceId: longId, spaceName: "甲空间 / 验收", tabId: "tab-sh", tabName: "备用" }],
    ]),
  };
  const visTerm: HcTerminal = { address: "vis", labels: { "herdr.space": shortId, "herdr.tab": "tab-vis", where: "甲空间 / 验收" }, status: { state: "idle" } };
  const shTerm: HcTerminal = { address: "sh", labels: { "herdr.space": longId, "herdr.tab": "tab-sh", where: "甲空间 / 验收 / 备用" } };

  const visAgent = HcAdapter.toAgent(visTerm, "demo-host", names);
  const shAgent = HcAdapter.toAgent(shTerm, "demo-host", names);
  assert.equal(visAgent.where, "甲空间 / 验收");
  assert.equal(visAgent.spaceId, shortId);
  assert.equal(visAgent.spaceName, "甲空间");
  assert.equal(shAgent.spaceId, longId);
  assert.equal(shAgent.spaceName, "甲空间 / 验收");

  // Label-only fallback resolves spaceName from names.spaces without guessing from where
  const labelOnly = extractHcSpaceIdentity(
    { address: "t-lbl", labels: { "herdr.space": shortId, where: "甲空间 / 验收" } },
    { spaces: names.spaces, tabs: names.tabs },
  );
  assert.deepEqual(labelOnly, { spaceId: shortId, spaceName: "甲空间" });

  // HerdrAdapter.toAgent also carries authoritative spaceId/spaceName/tabId
  const nativeAgent = HerdrAdapter.toAgent(
    { terminal_id: "h-1", pane_id: "pane-1", workspace_id: shortId, tab_id: "tab-vis", agent: "codex" },
    "demo-host",
    { workspace: (id) => names.spaces.get(id ?? ""), tab: (id) => names.tabs.get(id ?? "") },
  );
  assert.equal(nativeAgent.where, "甲空间 / 验收");
  assert.equal(nativeAgent.spaceId, shortId);
  assert.equal(nativeAgent.spaceName, "甲空间");
  assert.equal(nativeAgent.tabId, "tab-vis");
});

test("q56-after-confirm: deleteSpace enforces expectedTerminals subset across initial check, label-only terminals, and CAS retries while allowing unchanged and moved-away controls", async () => {
  const mkApp = () => {
    const app = new HerdrApp();
    app.command = async () => { throw new NoDesktopApp(); };
    app.invalidateSpaces = () => {};
    return app;
  };
  const runCase = async (spec: {
    before: string[];
    after: string[];
    moved?: string[];
    liveOnly?: string;
    cas?: boolean;
    id?: string;
    omitExpected?: boolean;
  }) => {
    const app = mkApp();
    const keepId = "keep";
    let version = 0;
    let doc!: { activeSpaceId: string; spaces: ReturnType<typeof makeSpace>[] };
    const terminals = new Map<string, HcTerminal>();
    const install = (id: string, members: string[], moved: string[] = []) => {
      doc = {
        activeSpaceId: id,
        spaces: [makeSpace(id, "日常空间", members, `/workspace/${id}`), makeSpace(keepId, "保留空间", ["work-keep", ...moved], "/workspace/keep")],
      };
      version += 1;
      terminals.clear();
      for (const sp of doc.spaces) {
        for (const tb of sp.tabs) {
          const addr = tb.root.terminal;
          terminals.set(addr, { address: addr, labels: { where: `${sp.name} / ${addr}`, "herdr.space": sp.id, "herdr.tab": tb.id } });
        }
      }
      if (spec.liveOnly) {
        terminals.set(spec.liveOnly, { address: spec.liveOnly, labels: { where: `日常空间 / ${spec.liveOnly}`, "herdr.space": id, "herdr.tab": `tab-${spec.liveOnly}` } });
      }
    };
    install(spec.id ?? "space-A", spec.cas ? spec.before : spec.after, spec.moved);
    const killed: string[] = [];
    let writes = 0;
    const core: CloseCore = {
      terminals,
      docGet: async () => ({ value: structuredClone(doc), version }),
      docSet: async (_k, next, expected) => {
        assert.equal(expected, version);
        writes += 1;
        if (spec.cas && writes === 1) {
          install("space-A", spec.after);
          return null;
        }
        doc = structuredClone(next) as typeof doc;
        return ++version;
      },
      kill: async (addr) => { killed.push(addr); },
      rm: async (addr) => { terminals.delete(addr); },
    };
    const payload = {
      spaceId: "space-A",
      spaceName: "日常空间",
      ...(spec.omitExpected ? {} : { expectedTerminals: spec.before.map((k) => `local/hc:${k}`) }),
    };
    let result: { closedTerminals: number; spaceId?: string } | { code: string };
    try {
      result = await app.deleteSpace(payload, core);
    } catch (e) {
      if (e instanceof CloseTargetError) result = { code: e.code };
      else throw e;
    }
    return { result, killed, writes, retained: doc.spaces.map((s) => s.id), remaining: [...terminals.keys()] };
  };

  // Positive controls: unchanged, moved-away, and legacy client omitting expectedTerminals
  const unchanged = await runCase({ before: ["work-A"], after: ["work-A"] });
  assert.deepEqual(unchanged.result, { closedTerminals: 1, spaceId: "space-A" });
  assert.deepEqual(unchanged.killed, ["work-A"]);

  const movedAway = await runCase({ before: ["work-A"], after: [], moved: ["work-A"] });
  assert.deepEqual(movedAway.result, { closedTerminals: 0, spaceId: "space-A" });
  assert.deepEqual(movedAway.killed, []);
  assert.ok(movedAway.remaining.includes("work-A"));

  const legacyOmitted = await runCase({ before: [], after: ["work-B"], omitExpected: true });
  assert.deepEqual(legacyOmitted.result, { closedTerminals: 1, spaceId: "space-A" });

  // All 6 after-confirm newcomer/replacement/label-only/CAS-race scenarios MUST reject with conflict and 0 kills
  for (const spec of [
    { before: [], after: ["work-B"] },
    { before: ["work-A"], after: ["work-A", "work-B"] },
    { before: ["work-A"], after: ["work-B"] },
    { before: ["work-A"], after: ["work-B"], moved: ["work-A"] },
    { before: ["work-A"], after: ["work-A"], liveOnly: "work-B" },
    { before: ["work-A"], after: ["work-A", "work-B"], cas: true },
  ]) {
    const out = await runCase(spec);
    assert.deepEqual(out.result, { code: "conflict" });
    assert.deepEqual(out.killed, []);
    assert.ok(out.retained.includes("space-A"));
    assert.ok(out.remaining.includes("work-B"));
  }

  // Native early-exit paths: Herdr.app `space.close` command & Herdr `workspace.close` bridge MUST abort on newcomer and allow moved-away
  let cmdCalls = 0;
  const appWithDesktop = new HerdrApp();
  appWithDesktop.command = async () => { cmdCalls += 1; return {}; };
  appWithDesktop.invalidateSpaces = () => {};
  const deskFx = makeCore([makeSpace("space-A", "日常空间", ["work-A", "work-B"], "/workspace/a")]);
  await assert.rejects(
    () => appWithDesktop.deleteSpace({ spaceId: "space-A", spaceName: "日常空间", expectedTerminals: ["work-A"] }, deskFx.core),
    (e: unknown) => e instanceof CloseTargetError && e.code === "conflict",
  );
  assert.equal(cmdCalls, 0, "native desktop space.close must not fire when unexpected terminal is present");

  let wsCloseCalls = 0;
  const bridgeNewcomer = {
    agents: [{ workspace_id: "ws-1", terminal_id: "work-A" }, { workspace_id: "ws-1", terminal_id: "work-B" }],
    workspaces: [{ id: "ws-1", label: "原生空间" }],
    call: async () => { wsCloseCalls += 1; return { ok: true }; },
  };
  const emptyCore: CloseCore = { terminals: new Map(), docGet: async () => null, kill: async () => {} };
  await assert.rejects(
    () => appWithDesktop.deleteSpace({ spaceId: "herdr:ws-1", spaceName: "原生空间", expectedTerminals: ["work-A"] }, emptyCore, { herdr: bridgeNewcomer }),
    (e: unknown) => e instanceof CloseTargetError && e.code === "conflict",
  );
  assert.equal(wsCloseCalls, 0, "native workspace.close must not fire when unexpected workspace agent is present");

  const bridgeMovedAway = {
    agents: [],
    workspaces: [{ id: "ws-1", label: "原生空间" }],
    call: async () => { wsCloseCalls += 1; return { ok: true }; },
  };
  const wsRes = await appWithDesktop.deleteSpace({ spaceId: "herdr:ws-1", spaceName: "原生空间", expectedTerminals: ["work-A"] }, emptyCore, { herdr: bridgeMovedAway });
  assert.deepEqual(wsRes, { closedTerminals: 0, spaceId: "herdr:ws-1" });
  assert.equal(wsCloseCalls, 1);
});

test("q56-host-confirm-only: generation guards block same-address reuse (native, hc, and during label clear) & native false/ok:false replies while preserving ordinary status-change controls", async () => {
  const born = Date.UTC(2026, 0, 1);
  const rootPid = 101;

  // 1. HcAdapter.toAgent emits immutable terminalCreatedMs & terminalPid (unchanged across status/turn/title updates)
  const aIdle = HcAdapter.toAgent(
    { address: "work-A", pid: rootPid, created_ms: born, status: { state: "idle" }, turn: 1, title: "初始" },
    "local",
  );
  const aWorking = HcAdapter.toAgent(
    { address: "work-A", pid: rootPid, created_ms: born, status: { state: "working" }, turn: 2, title: "运行中", foreground: { pid: 999 } },
    "local",
  );
  assert.equal(aIdle.terminalCreatedMs, born);
  assert.equal(aIdle.terminalPid, rootPid);
  assert.equal(aWorking.terminalCreatedMs, born);
  assert.equal(aWorking.terminalPid, rootPid);

  const mkTerminal = (addr: string, spaceId: string, gen = 0, extra: Partial<HcTerminal> = {}): HcTerminal => ({
    address: addr,
    pid: rootPid + gen,
    created_ms: born + gen,
    state: "live",
    labels: { where: `日常空间 / ${addr}`, "herdr.space": spaceId, "herdr.tab": `tab-${addr}` },
    ...extra,
  });

  // 2. Positive control: same terminal (same created_ms + root pid) after ordinary status/turn/foreground changes -> closes cleanly
  const appCtrl = new HerdrApp();
  appCtrl.command = async () => { throw new NoDesktopApp(); };
  appCtrl.invalidateSpaces = () => {};
  const ctrlTerms = new Map<string, HcTerminal>([
    ["work-A", mkTerminal("work-A", "space-A", 0, { status: { state: "working" }, turn: 5, title: "变了状态", foreground: { pid: 555 } })],
  ]);
  const ctrlKilled: string[] = [];
  const ctrlRes = await appCtrl.deleteSpace(
    { spaceId: "space-A", spaceName: "日常空间", expectedTerminals: ["work-A"], expectedTerminalGenerations: { "work-A": { createdMs: born, pid: rootPid } } },
    { terminals: ctrlTerms, docGet: async () => null, kill: async (a) => { ctrlKilled.push(a); } },
  );
  assert.deepEqual(ctrlRes, { closedTerminals: 1, spaceId: "space-A" });
  assert.deepEqual(ctrlKilled, ["work-A"]);

  // 3. native-reuse & hc-reuse: same address with newer created_ms/pid MUST reject with conflict and 0 command/kill calls
  let nativeCmdCalls = 0;
  const appReuse = new HerdrApp();
  appReuse.command = async () => { nativeCmdCalls += 1; return true; };
  appReuse.invalidateSpaces = () => {};
  const reuseDoc = { activeSpaceId: "space-A", spaces: [makeSpace("space-A", "日常空间", ["work-A"], "/workspace/a")] };
  const reuseTerms = new Map<string, HcTerminal>([["work-A", mkTerminal("work-A", "space-A", 1)]]);
  const reuseKilled: string[] = [];
  await assert.rejects(
    () => appReuse.deleteSpace(
      { spaceId: "space-A", spaceName: "日常空间", expectedTerminals: ["work-A"], expectedTerminalGenerations: { "work-A": { createdMs: born, pid: rootPid } } },
      { terminals: reuseTerms, docGet: async () => ({ value: structuredClone(reuseDoc), version: 1 }), docSet: async () => 2, kill: async (a) => { reuseKilled.push(a); } },
    ),
    (e: unknown) => e instanceof CloseTargetError && e.code === "conflict",
  );
  assert.equal(nativeCmdCalls, 0);
  assert.deepEqual(reuseKilled, []);

  // 4. hc-reused-during-label: address is replaced by newer generation while label clear is in flight -> kill MUST abort
  const labelTerms = new Map<string, HcTerminal>([["work-A", mkTerminal("work-A", "space-A", 0)]]);
  const labelKilled: string[] = [];
  const appLabel = new HerdrApp();
  appLabel.command = async () => { throw new NoDesktopApp(); };
  appLabel.invalidateSpaces = () => {};
  const labelRes = await appLabel.deleteSpace(
    { spaceId: "space-A", spaceName: "日常空间", expectedTerminals: ["work-A"], expectedTerminalGenerations: { "work-A": { createdMs: born, pid: rootPid } } },
    {
      terminals: labelTerms,
      docGet: async () => null,
      label: async (addr) => { labelTerms.set(addr, mkTerminal(addr, "space-A", 1)); },
      kill: async (addr) => { labelKilled.push(addr); },
    },
  );
  assert.deepEqual(labelRes, { closedTerminals: 0, spaceId: "space-A" });
  assert.deepEqual(labelKilled, [], "reused generation during label clear must never be killed");

  // 5. Native command explicit false and { ok: false } replies MUST fail closed with 0 doc writes and 0 kills
  for (const reply of [false, { ok: false, message: "模拟业务拒绝" }] as const) {
    const appDeny = new HerdrApp();
    appDeny.command = async () => reply;
    appDeny.invalidateSpaces = () => {};
    let writes = 0;
    const denyKilled: string[] = [];
    await assert.rejects(
      () => appDeny.deleteSpace(
        { spaceId: "space-A", spaceName: "日常空间", expectedTerminals: ["work-A"], expectedTerminalGenerations: { "work-A": { createdMs: born, pid: rootPid } } },
        {
          terminals: new Map([["work-A", mkTerminal("work-A", "space-A", 0)]]),
          docGet: async () => ({ value: structuredClone(reuseDoc), version: 1 }),
          docSet: async () => { writes += 1; return 2; },
          kill: async (addr) => { denyKilled.push(addr); },
        },
      ),
      (e: unknown) => e instanceof CloseTargetError && e.code === "conflict",
    );
    assert.equal(writes, 0);
    assert.deepEqual(denyKilled, []);
  }
});
