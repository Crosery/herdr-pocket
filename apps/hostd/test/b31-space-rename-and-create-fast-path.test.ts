/**
 * Permanent deterministic regression suite for v0.3.46-beta.31 P0 space rename / list / create fast path:
 *  1. `space.rename` skips `installed()` discovery, falls back to atomic `docGet/docSet("herdr-app")` +
 *     `hc.label` when `herdr-app do` hangs past budget (800ms) or is in backoff (<20ms), and NEVER blocks
 *     its RPC reply on slow `hc.list()` / `refreshNames()`.
 *  2. `spaces.list` serves SWR `docs.json` / warm snapshot within 120ms even when `herdr-app ls` and
 *     `herdr.refreshWorkspaces()` both hang for 10s+.
 *  3. `agent.create` (`space.new`) falls back automatically from a hung `herdr-app do space.new` to
 *     `hc.spawnTerminal` + `createInDocWhenWindowClosed` instead of blocking for 20s.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { HerdrApp } from "../src/create.ts";
import type { HcTerminal } from "../src/hc.ts";
import { Host } from "../src/host.ts";
import {
  HERDR_APP_CREATE_TIMEOUT_MS,
  HERDR_APP_RENAME_TIMEOUT_MS,
  HERDR_APP_SPACES_SWR_BUDGET_MS,
  HerdrCommandTimeoutError,
  isHerdrCommandTimeoutError,
  resolveCommandTimeoutMs,
  runFastSpaceRename,
} from "../src/spaceFastPath.ts";

describe("B31-SpaceFastPath: space.rename, spaces.list & agent.create never stall behind hung Herdr.app", () => {
  test("space.rename skips installed(), falls back when herdr-app hangs, and never awaits slow hc.list()/refreshNames()", async (t: TestContext) => {
    assert.equal(resolveCommandTimeoutMs("space.rename"), HERDR_APP_RENAME_TIMEOUT_MS);
    assert.equal(resolveCommandTimeoutMs("space.new"), HERDR_APP_CREATE_TIMEOUT_MS);
    assert.equal(isHerdrCommandTimeoutError(new HerdrCommandTimeoutError("space.rename", 800)), true);

    const h = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" }, log: () => {} });
    t.after(() => h.stop());
    h.sources = ["hc"];
    h.deviceId = "d";

    let installedCalls = 0;
    (h as unknown as { installed: () => Promise<string[]> }).installed = async () => {
      installedCalls += 1;
      return new Promise(() => {}); // would hang forever if mistakenly awaited!
    };

    let docVersion = 3;
    let storedDoc: Record<string, unknown> = {
      spaces: [
        {
          id: "sp1",
          name: "旧名字",
          folder: "/workspace/demo",
          tabs: [{ id: "tb1", name: "Main", root: { id: "p1", type: "block", content: { terminal: "t1" } } }],
        },
      ],
    };

    h.app = new HerdrApp("herdr-app");
    // Simulate a completely hung Herdr.app GUI IPC (never resolves).
    h.app.command = async () => new Promise(() => {});
    h.hc.terminals = new Map<string, HcTerminal>([
      ["t1", { address: "t1", cwd: "/workspace/demo", labels: { "herdr.space": "sp1", where: "旧名字 / Main" } }],
    ]);
    // Slow background list/refresh MUST NOT block the rename reply!
    h.hc.list = async () => new Promise((r) => setTimeout(r, 10_000));
    (h as unknown as { refreshNames: () => Promise<void> }).refreshNames = async () =>
      new Promise((r) => setTimeout(r, 10_000));
    h.hc.docGet = async () => ({ value: storedDoc, version: docVersion });
    h.hc.docSet = async (_name, val, ver) => {
      assert.equal(ver, docVersion);
      docVersion += 1;
      storedDoc = val as Record<string, unknown>;
      return docVersion;
    };
    h.hc.label = async (addr, labels) => {
      const term = h.hc.terminals.get(addr);
      if (term) term.labels = { ...(term.labels ?? {}), ...labels };
    };

    const handlers = (h as unknown as {
      handlers: {
        "herdr.command": (p: { command: string; args?: Record<string, unknown> }, from: string) => Promise<{ ok: boolean; result?: { id: string; name: string } }>;
      };
    }).handlers;

    // 1st call: races hung herdr-app (800ms) -> falls back cleanly to atomic doc+label rename.
    const t0 = Date.now();
    const res1 = await handlers["herdr.command"]({ command: "space.rename", args: { id: "sp1", name: "语音播控" } }, "desktop");
    const elapsed1 = Date.now() - t0;
    assert.equal(installedCalls, 0, "space.rename must NOT block on launcher installed() discovery");
    assert.equal(res1.ok, true);
    assert.deepEqual(res1.result, { id: "sp1", name: "语音播控" });
    assert.ok(elapsed1 < 2_500, `hung herdr-app rename must fall back fast (~800ms), got ${elapsed1}ms`);
    assert.equal((storedDoc.spaces as Array<{ name: string }>)[0]!.name, "语音播控");
    assert.equal(h.hc.terminals.get("t1")?.labels?.where, "语音播控 / Main");

    // 2nd call during backoff window: skips hung herdr-app completely and completes in <50ms!
    const t1 = Date.now();
    const res2 = await handlers["herdr.command"]({ command: "space.rename", args: { id: "sp1", name: "极速改名" } }, "desktop");
    const elapsed2 = Date.now() - t1;
    assert.equal(res2.ok, true);
    assert.deepEqual(res2.result, { id: "sp1", name: "极速改名" });
    assert.ok(elapsed2 < 200, `backoff doc-first rename must complete in milliseconds, got ${elapsed2}ms`);
  });

  test("spaces.list returns docs.json SWR snapshot fast even when herdr-app ls & herdr.refreshWorkspaces hang", async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b31-spaces-swr-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const docsPath = join(dir, "docs.json");
    const sharedPath = join(dir, "shared.json");
    writeFileSync(sharedPath, JSON.stringify({ "space.colors": { sp1: "#ec4899" } }), "utf8");
    writeFileSync(
      docsPath,
      JSON.stringify({
        "herdr-app": {
          version: 2,
          value: {
            spaces: [{ id: "sp1", name: "极速空间", folder: "/workspace/fast", tabs: [] }],
          },
        },
      }),
      "utf8",
    );

    const h = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" }, log: () => {} });
    t.after(() => h.stop());
    h.sources = ["hc", "herdr"];
    h.app = new HerdrApp("herdr-app", { sharedJsonPath: sharedPath, docsJsonPath: docsPath });
    h.app.ls = async () => new Promise(() => {}); // hung herdr-app ls
    h.hc.terminals.set("t1", { address: "t1", cwd: "/workspace/fast", labels: { "herdr.space": "sp1" } });
    h.herdr.refreshWorkspaces = async () => new Promise(() => {}); // hung TUI workspace refresh
    (h as unknown as { launchersCache: { at: number; list: Promise<unknown> } }).launchersCache = {
      at: Date.now(),
      list: Promise.resolve([{ id: "shell", label: "终端", takesTask: false }]),
    };

    const handlers = (h as unknown as {
      handlers: { "spaces.list": (p: unknown, from: string) => Promise<{ canCreate: boolean; spaces: Array<{ id: string; name: string }> }> };
    }).handlers;

    const t0 = Date.now();
    const res = await handlers["spaces.list"]({}, "desktop");
    const elapsed = Date.now() - t0;
    assert.equal(res.canCreate, true);
    assert.deepEqual(res.spaces.map((s) => ({ id: s.id, name: s.name })), [{ id: "sp1", name: "极速空间" }]);
    assert.ok(elapsed < HERDR_APP_SPACES_SWR_BUDGET_MS + 1_000, `spaces.list SWR must return fast, got ${elapsed}ms`);
  });

  test("agent.create falls back from hung herdr-app space.new to hc.spawnTerminal + atomic doc write without 20s hang", async (t: TestContext) => {
    const h = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" }, log: () => {} });
    t.after(() => h.stop());
    h.sources = ["hc"];
    h.deviceId = "d";

    let docVersion = 1;
    let storedDoc: Record<string, unknown> = { spaces: [] };
    h.app = new HerdrApp("herdr-app");
    // Simulate a hung Herdr.app GUI IPC during space.new.
    h.app.create = async () => new Promise(() => {});
    h.hc.spawnTerminal = async () => "t-fast-1";
    h.hc.docGet = async () => ({ value: storedDoc, version: docVersion });
    h.hc.docSet = async (_name, val, ver) => {
      assert.equal(ver, docVersion);
      docVersion += 1;
      storedDoc = val as Record<string, unknown>;
      return docVersion;
    };
    h.hc.label = async () => {};
    h.hc.list = async () => {};
    (h as unknown as { launchersCache: { at: number; list: Promise<unknown> } }).launchersCache = {
      at: Date.now(),
      list: Promise.resolve([{ id: "shell", label: "终端", takesTask: false }]),
    };

    const handlers = (h as unknown as {
      handlers: { "agent.create": (p: Record<string, unknown>, from: string) => Promise<{ agent: string; space: string; terminal: string }> };
    }).handlers;

    const t0 = Date.now();
    const created = await handlers["agent.create"]({ launcher: "shell", spaceName: "秒建空间", folder: homedir() }, "desktop");
    const elapsed = Date.now() - t0;
    assert.equal(created.terminal, "t-fast-1");
    assert.ok(created.space.startsWith("sp"), `expected created space id in doc, got ${created.space}`);
    assert.equal((storedDoc.spaces as Array<{ name: string }>)[0]?.name, "秒建空间");
    assert.ok(elapsed < HERDR_APP_CREATE_TIMEOUT_MS + 1_500, `hung space.new must fall back near 2s instead of 20s, got ${elapsed}ms`);

    // Pure helper unit check: healthy fast window keeps normal path.
    let healthyMarked = false;
    const fastOk = await runFastSpaceRename({
      id: "sp1",
      name: "OK",
      windowClosedUntil: 0,
      timeoutMs: 200,
      isWindowClosedError: () => false,
      viaAppCommand: async () => ({ id: "sp1", name: "OK" }),
      viaDocRename: async () => { throw new Error("should not fall back when window is fast"); },
      onWindowSlowOrClosed: () => {},
      onWindowHealthy: () => { healthyMarked = true; },
    });
    assert.deepEqual(fastOk, { id: "sp1", name: "OK" });
    assert.equal(healthyMarked, true);
  });

  test("P1 #2: doc-fallback rename/create invalidates warm lastSpacesSnapshot + docsJsonCache so slow ls never bounces old name", async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b31-swr-inval-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const docsPath = join(dir, "docs.json");
    const sharedPath = join(dir, "shared.json");
    writeFileSync(sharedPath, JSON.stringify({ "space.colors": {} }), "utf8");
    let docVer = 1;
    let docValue: Record<string, unknown> = {
      spaces: [{ id: "sp1", name: "旧名字", folder: "/workspace/demo", tabs: [] }],
    };
    const flushDocs = () => writeFileSync(docsPath, JSON.stringify({ "herdr-app": { version: docVer, value: docValue } }), "utf8");
    flushDocs();

    const app = new HerdrApp("herdr-app", { sharedJsonPath: sharedPath, docsJsonPath: docsPath });
    // 1. Warm live ls populates `lastSpacesSnapshot` with "旧名字".
    app.ls = async () => ({ spaces: [{ id: "sp1", name: "旧名字", folder: "/workspace/demo", tabs: [] }] });
    const initial = await app.spaces();
    assert.equal(initial[0]?.name, "旧名字");

    // 2. Rename via doc fallback (which also updates persisted docs.json).
    await app.renameSpaceWhenWindowClosed(
      { id: "sp1", name: "新名字" },
      {
        terminals: new Map(),
        docGet: async () => ({ value: docValue, version: docVer }),
        docSet: async (_k, nextVal, ver) => {
          if (ver !== docVer) throw new Error(`doc.set conflict: version mismatch (got ${ver}, expected ${docVer})`);
          docVer += 1;
          docValue = nextVal as Record<string, unknown>;
          flushDocs();
          return docVer;
        },
      },
    );

    // 3. Now simulate slow `herdr-app ls` (>120ms): SWR MUST return fresh "新名字" from docs.json, NEVER stale "旧名字"!
    app.ls = async () => new Promise(() => {});
    const afterRename = await app.spaces();
    assert.equal(afterRename[0]?.name, "新名字", "invalidateSpaces must clear lastSpacesSnapshot & docsJsonCache so slow ls never bounces old name");
  });

  test("P1 #3: concurrent doc-fallback agent.create + space.rename and double space.rename succeed via CAS retry without losing spaces", async () => {
    let docVer = 10;
    let storedDoc: Record<string, unknown> = {
      spaces: [
        { id: "sp1", name: "初始名", folder: "/workspace/one", tabs: [] },
        { id: "sp2", name: "空间二", folder: "/workspace/two", tabs: [] },
      ],
    };
    const app = new HerdrApp("herdr-app");
    const hc = {
      terminals: new Map<string, HcTerminal>(),
      docGet: async () => ({ value: structuredClone(storedDoc), version: docVer }),
      docSet: async (_name: string, nextVal: unknown, ver: number) => {
        // Yield 1 microtask so concurrent callers read the same starting version and collide on attempt 0.
        await Promise.resolve();
        if (ver !== docVer) {
          const err = new Error(`doc.set conflict: version mismatch (got ${ver}, expected ${docVer})`) as Error & { code?: string };
          err.code = "conflict";
          throw err;
        }
        docVer += 1;
        storedDoc = structuredClone(nextVal) as Record<string, unknown>;
        return docVer;
      },
      label: async () => {},
    };

    // Stale initialDoc captured before rename bumps v10 -> v11.
    const staleInitial = { value: structuredClone(storedDoc), version: docVer };
    const [created, renamed] = await Promise.all([
      app.createInDocWhenWindowClosed(
        { spaceName: "并发新建空间", folder: "/workspace/new", terminal: "t-new-concurrent", initialDoc: staleInitial },
        hc,
      ),
      app.renameSpaceWhenWindowClosed({ id: "sp1", name: "并发改名" }, hc),
    ]);
    assert.ok(created.space.startsWith("sp"), "concurrent create must succeed with a space id");
    assert.equal(renamed.name, "并发改名");
    const spacesAfter1 = storedDoc.spaces as Array<{ id: string; name: string }>;
    assert.equal(spacesAfter1.find((s) => s.id === "sp1")?.name, "并发改名");
    assert.equal(spacesAfter1.find((s) => s.name === "并发新建空间")?.id, created.space, "newly created space must never be dropped on CAS conflict");

    // Two simultaneous renames on different spaces must both commit cleanly via CAS retry!
    const [r1, r2] = await Promise.all([
      app.renameSpaceWhenWindowClosed({ id: "sp1", name: "一改" }, hc),
      app.renameSpaceWhenWindowClosed({ id: "sp2", name: "二改" }, hc),
    ]);
    assert.equal(r1.name, "一改");
    assert.equal(r2.name, "二改");
    const spacesAfter2 = storedDoc.spaces as Array<{ id: string; name: string }>;
    assert.equal(spacesAfter2.find((s) => s.id === "sp1")?.name, "一改");
    assert.equal(spacesAfter2.find((s) => s.id === "sp2")?.name, "二改");
  });
});
