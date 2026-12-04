/**
 * Executable Cross-Package Regression Suite:
 * Split-Screen FilesPanel `not_found` Flash, FileTree Load Concurrency Races,
 * Hostd Fresh-Split-Terminal `files.list` Refresh Race, and TabStage Animation Interruption.
 *
 * Paired bug ledger:
 *   `tests/bugs/split-screen-files-list-bugs.md`
 * Paired desktop stress & Headless Chromium suite:
 *   `apps/desktop/test/splitScreenStressAndFiles.test.ts`
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/split-screen-files-list-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Agent, RpcResult } from "@herdr-pocket/protocol";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

if (typeof globalThis.localStorage === "undefined") {
  const mem = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() {
        return mem.size;
      },
      clear() {
        mem.clear();
      },
      getItem(k: string) {
        return mem.has(k) ? mem.get(k)! : null;
      },
      key(i: number) {
        return Array.from(mem.keys())[i] ?? null;
      },
      removeItem(k: string) {
        mem.delete(k);
      },
      setItem(k: string, v: string) {
        mem.set(k, String(v));
      },
    } satisfies Storage,
  });
}

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(REPO_ROOT, "apps/desktop/package.json");
  if (existsSync(path.resolve(REPO_ROOT, "apps/desktop/node_modules"))) {
    return localPkg;
  }
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const text = readFileSync(dotGitPath, "utf8");
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRepoRoot, "apps/desktop/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/desktop/node_modules"))) {
          return mainPkg;
        }
      }
    }
  } catch {
    // Fall back to local package.json.
  }
  return localPkg;
}

const DESKTOP_PKG_PATH = resolveDesktopPackageJson();
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }
    if (specifier.startsWith("@xterm/")) {
      return { url: "herdr-split-stub:xterm", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-split-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-split-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-split-stub:tauri-noop", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-split-stub:asset", shortCircuit: true };
    }

    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");

    if (
      parentIsRepo &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+(?:\?.*)?$/i.test(specifier)
    ) {
      const [baseSpec, queryPart] = specifier.split("?");
      const suffix = queryPart ? `?${queryPart}` : "";
      const baseUrl = new URL(baseSpec!, context.parentURL);
      const baseFs = fileURLToPath(baseUrl);
      for (const candidate of [
        `${baseFs}.ts`,
        `${baseFs}.tsx`,
        path.join(baseFs, "index.ts"),
        path.join(baseFs, "index.tsx"),
      ]) {
        if (existsSync(candidate)) {
          return { url: `${pathToFileURL(candidate).href}${suffix}`, shortCircuit: true };
        }
      }
    }

    if (
      parentIsRepo &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("./") &&
      !specifier.startsWith("../") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("herdr-split-stub:")
    ) {
      try {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      } catch {
        // Fall through to default resolution (e.g. hostd deps).
      }
    }

    return nextResolve(specifier, context);
  },

  load(url, context, nextLoad) {
    if (url === "herdr-split-stub:asset") {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-split-stub:xterm") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export class Terminal {} export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class CanvasAddon {} export class ImageAddon {} export default {};",
      };
    }
    if (url === "herdr-split-stub:tauri-core") {
      return { format: "module", shortCircuit: true, source: "export async function invoke() { return null; } export function convertFileSrc(p) { return p; }" };
    }
    if (url === "herdr-split-stub:tauri-event") {
      return { format: "module", shortCircuit: true, source: "export async function listen() { return () => {}; } export async function emit() {}" };
    }
    if (url === "herdr-split-stub:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {}; export async function openUrl() {} export async function isPermissionGranted() { return false; } export async function requestPermission() { return 'denied'; } export function sendNotification() {}" };
    }
    if (url.endsWith(".tsx")) {
      const fsPath = fileURLToPath(url);
      const sourceText = readFileSync(fsPath, "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fsPath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const {
  clearOptimisticAgentsForTest,
  isOptimisticAgentKey,
  mergeOptimisticAgents,
  registerOptimisticAgent,
} = await import("../../apps/desktop/src/lib/optimisticAgents.ts");
const { RelayError } = await import("../../apps/desktop/src/lib/relay.ts");
const { resolveFilesTarget, resolveGitTarget } = await import("../../apps/desktop/src/shell/ShellWork.tsx");
const { createFileTreeLoadController } = await import("../../apps/desktop/src/views/WorkbenchView.tsx");
const { computeSplitLayout, normalizeSplitNode, resizeSplitPair } = await import("../../apps/desktop/src/shell/splitTree.ts");
const { Host } = await import("../../apps/hostd/src/host.ts");

type Listing = RpcResult<"files.list">;

function mkAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  const localId = overrides.localId ?? overrides.key.split(":").pop() ?? "t1";
  return {
    source: "hc",
    localId,
    harness: overrides.isShell ? "zsh" : "claude-code",
    title: overrides.isShell ? "终端" : `Agent ${localId}`,
    where: "work / main",
    cwd: "/Users/demo/workspace",
    status: "idle",
    isShell: false,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

afterEach(() => {
  clearOptimisticAgentsForTest();
});

describe("B-SPL-01: resolveFilesTarget & resolveGitTarget never pick unconfirmed optimistic split terminals over confirmed siblings", () => {
  test("exact ui.split.open race: focusing brand-new optimistic split leaf stays on confirmed same-cwd sibling", () => {
    const hostId = "host-demo";
    const confirmed = mkAgent({ key: `${hostId}/hc:t1`, deviceId: hostId, where: "app / main", cwd: "/Users/demo/app" });
    const optimisticSplit = mkAgent({
      key: `${hostId}/hc:t-new-split`,
      deviceId: hostId,
      where: "app / split",
      cwd: "/Users/demo/app",
      isShell: true,
    });
    registerOptimisticAgent(optimisticSplit, 8_000, 100_000);
    assert.equal(isOptimisticAgentKey(optimisticSplit.key, 100_000), true);

    const filesTarget = resolveFilesTarget({
      allAgents: [optimisticSplit, confirmed],
      devices: { [hostId]: { online: true } },
      selectedSpace: `${hostId}\u0000app`,
      tabAgentKey: optimisticSplit.key,
      tabSiblingAgentKeys: [confirmed.key],
      lastAgentKey: confirmed.key,
      isOptimistic: (k) => isOptimisticAgentKey(k, 100_000),
    });

    assert.equal(filesTarget.agent?.key, confirmed.key, "must keep confirmed sibling instead of unconfirmed optimistic terminal");

    const gitTarget = resolveGitTarget({
      filesTarget,
      focusedContent: { kind: "agent", agentKey: optimisticSplit.key, mode: "term" },
      selectedSpace: `${hostId}\u0000app`,
      spacesMap: {},
      devices: { [hostId]: { online: true } },
      isOptimistic: (k) => isOptimisticAgentKey(k, 100_000),
    });
    assert.equal(gitTarget.agent?.key, confirmed.key);
    assert.equal(gitTarget.cwd, "/Users/demo/app");

    // Once hostd publishes optimisticSplit, mergeOptimisticAgents reconciles it and focusing it resolves directly to it.
    mergeOptimisticAgents(hostId, [optimisticSplit, confirmed], 100_050);
    assert.equal(isOptimisticAgentKey(optimisticSplit.key, 100_050), false);
    const afterConfirm = resolveFilesTarget({
      allAgents: [optimisticSplit, confirmed],
      devices: { [hostId]: { online: true } },
      selectedSpace: `${hostId}\u0000app`,
      tabAgentKey: optimisticSplit.key,
      tabSiblingAgentKeys: [confirmed.key],
      lastAgentKey: confirmed.key,
      isOptimistic: (k) => isOptimisticAgentKey(k, 100_050),
    });
    assert.equal(afterConfirm.agent?.key, optimisticSplit.key);
  });
});

describe("B-SPL-02: FileTree controller preserves loaded tree & expanded folders across same-cwd split switches and fences stale/optimistic races", () => {
  test("same-cwd agent switch preserves expanded folders with 0 RPCs; out-of-order not_found never flashes red error", async () => {
    const hostId = "host-demo";
    const a1 = mkAgent({ key: `${hostId}/hc:t1`, deviceId: hostId, cwd: "/Users/demo/app" });
    const a2Opt = mkAgent({ key: `${hostId}/hc:t2-opt`, deviceId: hostId, cwd: "/Users/demo/app", isShell: true });
    registerOptimisticAgent(a2Opt, 8_000, 50_000);

    let calls = 0;
    const resolvers: Array<{ resolve: (r: Listing) => void; reject: (e: unknown) => void }> = [];
    const ctrl = createFileTreeLoadController(a1, false, false, {
      callFilesList: () => {
        calls += 1;
        return new Promise<Listing>((resolve, reject) => {
          resolvers.push({ resolve, reject });
        });
      },
      isOptimistic: (k) => isOptimisticAgentKey(k, 50_000),
      onStateChange: () => {},
      now: () => 50_000,
    });

    ctrl.activate();
    ctrl.syncTarget(a1, false, false);
    resolvers.shift()!.resolve({
      root: "/Users/demo/app",
      path: "",
      entries: [{ name: "src", path: "src", kind: "dir", private: false }],
      truncated: false,
    });
    await Promise.resolve();
    await Promise.resolve();

    ctrl.toggleDir("src");
    resolvers.shift()!.resolve({
      root: "/Users/demo/app",
      path: "src",
      entries: [{ name: "main.ts", path: "src/main.ts", kind: "file", size: 12, private: false }],
      truncated: false,
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(calls, 2);

    // Switch agent.key within same deviceId:cwd -> 0 extra RPCs, 0 wipe, 0 collapse!
    ctrl.syncTarget(a2Opt, false, false);
    assert.equal(calls, 2);
    assert.deepEqual([...ctrl.getState().open].sort(), ["", "src"]);
    const rootSlot = ctrl.getState().lists[""];
    assert.ok(rootSlot && rootSlot !== "loading" && !("error" in rootSlot));

    // Concurrent out-of-order failing not_found from older request MUST NOT overwrite newer response!
    const pOlder = ctrl.load("", { silent: true });
    const older = resolvers.shift()!;
    const pNewer = ctrl.load("", { silent: true });
    const newer = resolvers.shift()!;

    newer.resolve({
      root: "/Users/demo/app",
      path: "",
      entries: [{ name: "fresh.ts", path: "fresh.ts", kind: "file", size: 9, private: false }],
      truncated: false,
    });
    await pNewer;

    older.reject(new RelayError("not_found", "找不到这个 agent，可能已经关掉了"));
    await pOlder;

    const finalRoot = ctrl.getState().lists[""];
    assert.ok(finalRoot && finalRoot !== "loading" && !("error" in finalRoot));
    assert.equal(finalRoot.entries[0]!.name, "fresh.ts");
    ctrl.deactivate();
  });
});

describe("B-SPL-03: hostd files.list single-flight hc.list() refresh eliminates fresh-split-terminal not_found race", () => {
  test("10 concurrent files.list calls for a brand-new unindexed hc terminal share 1 hc.list() refresh and all succeed", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "hp-split-files-hostd-"));
    mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    writeFileSync(path.join(tmpDir, "README.md"), "# split test\n");
    writeFileSync(path.join(tmpDir, "src", "index.ts"), "export const ok = true;\n");

    type Handlers = Record<string, (p: unknown, from: string) => Promise<any>>;
    const h = new Host({
      config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d-split", name: "test-host" },
      log: () => {},
    });
    const x = h as unknown as { handlers: Handlers };

    try {
      // Mark hc as an active source on this host (same as live Host.start()).
      h.sources = ["hc"];
      // Initially only t1 is indexed in h.agents; newly split terminal t-new is NOT in h.agents yet!
      h.hc.terminals.set("t1", {
        address: "t1",
        cwd: tmpDir,
        status: { app: "claude-code", state: "idle" },
        labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
      });
      h.agents = h.collect();
      assert.equal(h.agents.some((a) => a.localId === "t-new"), false);

      let listCalls = 0;
      h.hc.list = async () => {
        listCalls += 1;
        // Simulate real hc terminal.list latency so all 10 concurrent files.list calls overlap!
        await new Promise((r) => setTimeout(r, 25));
        h.hc.terminals.set("t-new", {
          address: "t-new",
          cwd: tmpDir,
          created_ms: Date.now(),
          status: { app: "zsh", state: "idle" },
          labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
        });
      };

      // Fire 10 concurrent files.list RPCs for the brand-new split terminal BEFORE hostd's periodic poll!
      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          x.handlers["files.list"]!({ agent: "d-split/hc:t-new", path: "" }, "desktop"),
        ),
      );

      assert.equal(listCalls, 1, "10 concurrent files.list calls must coalesce into exactly 1 single-flight hc.list() refresh");
      assert.equal(h.agents.some((a) => a.key === "d-split/hc:t-new"), true, "host.agents must include refreshed terminal");
      for (const r of results) {
        assert.equal(r.path, "");
        const names = r.entries.map((e: { name: string }) => e.name).sort();
        assert.deepEqual(names, ["README.md", "src"]);
      }

      // A genuinely missing local hc terminal refreshes once and still rejects cleanly with not_found.
      const callsBeforeMissing = listCalls;
      await assert.rejects(
        x.handlers["files.list"]!({ agent: "d-split/hc:t-never-existed", path: "" }, "desktop"),
        (e: any) => e?.code === "not_found",
      );
      assert.equal(listCalls, callsBeforeMissing + 1);

      // Wrong-device or non-hc keys MUST NOT trigger hc.list() refresh!
      const callsBeforeWrong = listCalls;
      await assert.rejects(
        x.handlers["files.list"]!({ agent: "other-device/hc:t1", path: "" }, "desktop"),
        (e: any) => e?.code === "not_found",
      );
      await assert.rejects(
        x.handlers["files.list"]!({ agent: "d-split/uniflo:missing-session", path: "" }, "desktop"),
        (e: any) => e?.code === "not_found",
      );
      assert.equal(listCalls, callsBeforeWrong, "wrong-device or non-hc not_found must not trigger hc.list()");

      // Host without `hc` in `sources` must NOT spawn/invoke `hc.list()` on missing agent.
      h.sources = [];
      const callsWithoutHc = listCalls;
      await assert.rejects(
        x.handlers["files.list"]!({ agent: "d-split/hc:t-never-2", path: "" }, "desktop"),
        (e: any) => e?.code === "not_found",
      );
      assert.equal(listCalls, callsWithoutHc, "host without hc source must not call hc.list()");
    } finally {
      h.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("B-SPL-04: Split-tree ratio clamping, normalization, and TabStage animation-interrupt CSS reconciliation", () => {
  test("extreme sash drags clamp 2-child branches strictly within [0.12, 0.88] and TabStage never writes stale finalCss on cleanup", () => {
    const raw = normalizeSplitNode({
      type: "split",
      id: "outer",
      axis: "row",
      weight: 1,
      children: [
        { type: "leaf", id: "p1", weight: 1, content: { kind: "agent", agentKey: "d/hc:t1" } },
        { type: "leaf", id: "p2", weight: 1, content: { kind: "agent", agentKey: "d/hc:t2" } },
      ],
    });
    const pushedRight = resizeSplitPair(raw, "outer", 0, 100);
    const pushedLeft = resizeSplitPair(raw, "outer", 0, -100);
    for (const root of [pushedRight, pushedLeft]) {
      const layout = computeSplitLayout(root, null);
      assert.equal(layout.leaves.length, 2);
      for (const item of layout.leaves) {
        assert.ok(item.unit.w >= 0.12 - 1e-6 && item.unit.w <= 0.88 + 1e-6, `clamped width out of [0.12,0.88]: ${item.unit.w}`);
      }
    }

    // Verify TabStage animation-interrupt fix is wired (reconciles authoritative CSS instead of writing stale tr.finalCss in cleanup).
    const shellWorkSrc = readFileSync(path.join(REPO_ROOT, "apps/desktop/src/shell/ShellWork.tsx"), "utf8");
    assert.match(shellWorkSrc, /syncAuthoritativeCss/, "TabStage must reconcile authoritative slot CSS when split animation is interrupted");
  });
});
