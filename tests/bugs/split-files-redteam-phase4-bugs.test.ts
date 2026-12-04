/**
 * Phase-4 Adversarial Red-Team Suite for Split-Screen FilesPanel & Hostd Refresh (`B-RT4-01`..`B-RT4-04`).
 *
 * Paired bug ledger:
 *   `tests/bugs/split-files-redteam-phase4-bugs.md`
 *
 * Run standalone:
 *   node --test tests/bugs/split-files-redteam-phase4-bugs.test.ts
 * Or against an external checkout:
 *   HERDR_POCKET_ROOT=/path/to/repo node --test tests/bugs/split-files-redteam-phase4-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Agent, RpcResult } from "@herdr-pocket/protocol";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = process.env.HERDR_POCKET_ROOT
  ? path.resolve(process.env.HERDR_POCKET_ROOT)
  : path.resolve(TEST_DIR, "../..");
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
      return { url: "herdr-rt4-stub:xterm", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-rt4-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-rt4-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-rt4-stub:tauri-noop", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-rt4-stub:asset", shortCircuit: true };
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
      !specifier.startsWith("herdr-rt4-stub:")
    ) {
      try {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      } catch {
        // Fall through to default resolution.
      }
    }

    return nextResolve(specifier, context);
  },

  load(url, context, nextLoad) {
    if (url === "herdr-rt4-stub:asset") {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-rt4-stub:xterm") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export class Terminal {} export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class CanvasAddon {} export class ImageAddon {} export default {};",
      };
    }
    if (url === "herdr-rt4-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function invoke() { return null; } export function convertFileSrc(p) { return p; }",
      };
    }
    if (url === "herdr-rt4-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-rt4-stub:tauri-noop") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export default {}; export async function openUrl() {} export async function isPermissionGranted() { return false; } export async function requestPermission() { return 'denied'; } export function sendNotification() {}",
      };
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

const optimisticMod = (await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/optimisticAgents.ts")).href
)) as typeof import("../../apps/desktop/src/lib/optimisticAgents.ts");

const shellWorkMod = (await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/shell/ShellWork.tsx")).href
)) as typeof import("../../apps/desktop/src/shell/ShellWork.tsx");

const workbenchMod = (await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/views/WorkbenchView.tsx")).href
)) as typeof import("../../apps/desktop/src/views/WorkbenchView.tsx");

const relayMod = (await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/relay.ts")).href
)) as typeof import("../../apps/desktop/src/lib/relay.ts");

const hostMod = (await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/host.ts")).href
)) as typeof import("../../apps/hostd/src/host.ts");

function makeAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  const localId = overrides.localId ?? overrides.key.split(":").pop() ?? "t1";
  return {
    key: overrides.key,
    deviceId: overrides.deviceId,
    source: overrides.source ?? "hc",
    localId,
    title: overrides.title ?? `Agent ${localId}`,
    status: overrides.status ?? "idle",
    cwd: overrides.cwd ?? "/workspace/proj",
    space: overrides.space,
    isShell: overrides.isShell ?? false,
    updatedAt: overrides.updatedAt ?? 1_700_000_000_000,
    ...overrides,
  };
}

function makeListing(root: string, relPath: string, names: string[]): RpcResult<"files.list"> {
  return {
    root,
    path: relPath,
    entries: names.map((name) => ({
      name,
      path: relPath ? `${relPath}/${name}` : name,
      kind: name.includes(".") ? "file" : "dir",
      size: name.includes(".") ? 128 : 0,
      mtime: 1_700_000_000_000,
    })),
    truncated: false,
  };
}

describe("Phase-4 Red-Team Attack: Split-Screen FilesPanel & Hostd Refresh", () => {
  afterEach(() => {
    optimisticMod.clearOptimisticAgentsForTest();
  });

  test("B-RT4-01: resolveFilesTarget MUST NOT hijack an online Device-B optimistic tab onto Device-A via lastAgentKey or cross-device sibling", () => {
    const devA = makeAgent({
      key: "dev-a/hc:1",
      deviceId: "dev-a",
      cwd: "/workspace/mac-a-app",
      space: "mac-a",
    });
    const devBOpt = makeAgent({
      key: "dev-b/hc:99",
      deviceId: "dev-b",
      cwd: "/srv/linux-b-prod",
      space: "linux-b",
    });
    const devices = {
      "dev-a": { online: true },
      "dev-b": { online: true },
    };

    const resWithLast = shellWorkMod.resolveFilesTarget({
      allAgents: [devA, devBOpt],
      devices,
      selectedSpace: null,
      tabAgentKey: devBOpt.key,
      tabSiblingAgentKeys: [devA.key],
      lastAgentKey: devA.key,
      isOptimistic: (k) => k === devBOpt.key,
    });

    assert.equal(
      resWithLast.agent?.deviceId,
      "dev-b",
      `CROSS-DEVICE HIJACK: focused tab on dev-b (/srv/linux-b-prod) was hijacked to ${resWithLast.agent?.key} (${resWithLast.agent?.cwd})!`,
    );
    assert.equal(resWithLast.agent?.key, devBOpt.key);

    // Even when Device B has another confirmed agent in a different space, NEVER jump to Device A.
    const devBOtherConfirmed = makeAgent({
      key: "dev-b/hc:2",
      deviceId: "dev-b",
      cwd: "/srv/linux-b-other",
      space: "linux-b-other",
    });
    const resOtherSpace = shellWorkMod.resolveFilesTarget({
      allAgents: [devA, devBOtherConfirmed, devBOpt],
      devices,
      selectedSpace: null,
      tabAgentKey: devBOpt.key,
      tabSiblingAgentKeys: [devA.key],
      lastAgentKey: devA.key,
      isOptimistic: (k) => k === devBOpt.key,
    });
    assert.equal(
      resOtherSpace.agent?.deviceId,
      "dev-b",
      `CROSS-DEVICE HIJACK with same-device fallback available: got ${resOtherSpace.agent?.key}`,
    );
  });

  test("B-RT4-02: createFileTreeLoadController MUST recover expanded subdirs stuck in 'loading' after deactivate()->activate() (StrictMode / Activity hibernation)", async () => {
    const confirmed = makeAgent({
      key: "dev-a/hc:1",
      deviceId: "dev-a",
      cwd: "/workspace/app",
    });

    type Deferred = {
      path: string;
      resolve: (v: RpcResult<"files.list">) => void;
      reject: (e: Error) => void;
    };
    const pending: Deferred[] = [];
    let latestState: ReturnType<workbenchMod.FileTreeLoadController["getState"]> | null = null;

    const ctrl = workbenchMod.createFileTreeLoadController(confirmed, false, false, {
      callFilesList: (_devId, params) =>
        new Promise((resolve, reject) => {
          pending.push({ path: params.path, resolve, reject });
        }),
      isOptimistic: () => false,
      onStateChange: (snap) => {
        latestState = snap;
      },
    });

    // Initial mount & root load completes.
    ctrl.activate();
    ctrl.syncTarget(confirmed, false, false);
    assert.equal(pending.length, 1);
    pending.shift()!.resolve(makeListing("/workspace/app", "", ["src", "README.md"]));
    await Promise.resolve();
    await Promise.resolve();

    // User expands "src" -> starts in-flight load ("loading").
    ctrl.toggleDir("src");
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.path, "src");
    assert.equal(latestState?.lists["src"], "loading");

    // Hibernation / StrictMode cycle: deactivate() bumps workspaceGen (fencing old in-flight response), then activate().
    ctrl.deactivate();
    const fencedSrcReq = pending.shift()!;
    ctrl.activate();

    // Old fenced request finally arrives (must be ignored by workspaceGen).
    fencedSrcReq.resolve(makeListing("/workspace/app", "src", ["stale.ts"]));
    await Promise.resolve();
    await Promise.resolve();

    // Controller MUST have automatically re-issued load("src") on activate(), OR at minimum must NOT deadlock on toggleDir!
    if (pending.length === 0) {
      // Try user workaround: collapse and re-expand "src"
      ctrl.toggleDir("src");
      ctrl.toggleDir("src");
    }

    assert.ok(
      pending.some((p) => p.path === "src"),
      `DEADLOCK: expanded subdir "src" remained stuck at lists["src"]=${JSON.stringify(ctrl.getState().lists["src"])} with 0 recovery requests after deactivate()->activate()`,
    );

    const recoveredReq = pending.find((p) => p.path === "src")!;
    recoveredReq.resolve(makeListing("/workspace/app", "src", ["index.ts"]));
    await Promise.resolve();
    await Promise.resolve();

    const slot = ctrl.getState().lists["src"];
    assert.ok(slot && slot !== "loading" && !("error" in slot), "src listing must load cleanly after recovery");
    ctrl.deactivate();
  });

  test("B-RT4-03: hostd files.list single-flight refreshHcAgentsOnce MUST NOT fail a back-to-back second split terminal that spawned after pass1 started", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "herdr-rt4-hostd-"));
    const dir1 = path.join(tmpDir, "pane1");
    const dir2 = path.join(tmpDir, "pane2");
    mkdirSync(dir1, { recursive: true });
    mkdirSync(dir2, { recursive: true });
    writeFileSync(path.join(dir1, "a.txt"), "one", "utf8");
    writeFileSync(path.join(dir2, "b.txt"), "two", "utf8");

    const host = new hostMod.Host({
      config: {
        server: "http://127.0.0.1:1",
        token: "test-token",
        deviceId: "dev-rt4",
        name: "rt4-box",
      },
      log: () => {},
    });

    let hcListCalls = 0;
    let releasePass1!: () => void;
    const pass1Gate = new Promise<void>((r) => {
      releasePass1 = r;
    });
    let pass1Started!: () => void;
    const pass1StartedPromise = new Promise<void>((r) => {
      pass1Started = r;
    });

    type HostInternal = {
      sources: string[];
      hc: {
        terminals: Map<string, unknown>;
        list: () => Promise<void>;
      };
      publish: () => void;
      handlers: Record<string, (p: unknown, from: string) => Promise<unknown>>;
    };
    const hostAny = host as unknown as HostInternal;
    hostAny.sources = ["hc"];
    hostAny.publish = () => {};
    hostAny.hc.list = async () => {
      hcListCalls += 1;
      if (hcListCalls === 1) {
        // Pass 1 snapshots only t1 (t2 has not spawned yet when pass1 starts!)
        pass1Started();
        await pass1Gate;
        hostAny.hc.terminals.set("t1", {
          address: "t1",
          cwd: dir1,
          status: { app: "zsh", state: "idle" },
          labels: { "herdr.space": "sp1" },
        });
        return;
      }
      // Pass 2 observes both t1 and t2
      hostAny.hc.terminals.set("t1", {
        address: "t1",
        cwd: dir1,
        status: { app: "zsh", state: "idle" },
        labels: { "herdr.space": "sp1" },
      });
      hostAny.hc.terminals.set("t2", {
        address: "t2",
        cwd: dir2,
        status: { app: "zsh", state: "idle" },
        labels: { "herdr.space": "sp1" },
      });
    };

    try {
      const handler = hostAny.handlers["files.list"]!;
      // Split #1 arrives first -> starts pass1.
      const req1 = handler({ agent: "dev-rt4/hc:t1", path: "", hidden: false, all: false }, "desktop");
      await pass1StartedPromise;

      // While pass1 is in flight (with snapshot predating t2), Split #2 creates t2 and calls files.list!
      const req2 = handler({ agent: "dev-rt4/hc:t2", path: "", hidden: false, all: false }, "desktop");

      // Now pass1 completes with [t1] only.
      releasePass1();

      const [res1, res2] = (await Promise.all([req1, req2])) as [
        RpcResult<"files.list">,
        RpcResult<"files.list">,
      ];

      assert.equal(res1.entries.some((e) => e.name === "a.txt"), true);
      assert.equal(
        res2.entries.some((e) => e.name === "b.txt"),
        true,
        "Split #2 terminal must succeed via trailing fresh hc refresh instead of failing on stale pass1 snapshot",
      );
      assert.equal(hcListCalls, 2, "Expected exactly 2 hc.list() calls (pass1 + one trailing pass2)");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("B-RT4-04: confirmed healthy agent returning filesystem ENOENT on a deleted subdir within 2s of split focus switch MUST NOT swallow error or burn retries", async () => {
    const a1 = makeAgent({ key: "dev-a/hc:1", deviceId: "dev-a", cwd: "/workspace/app" });
    const a2 = makeAgent({ key: "dev-a/hc:2", deviceId: "dev-a", cwd: "/workspace/app" });
    let clock = 10_000;
    let calls = 0;
    const scheduledTimers: Array<() => void> = [];

    const ctrl = workbenchMod.createFileTreeLoadController(a1, false, false, {
      callFilesList: async (_devId, params) => {
        calls += 1;
        if (params.path === "") {
          return makeListing("/workspace/app", "", ["gone-dir", "keep.ts"]);
        }
        if (params.path === "gone-dir" && calls === 2) {
          // First expand succeeds while folder still existed on disk.
          return makeListing("/workspace/app", "gone-dir", ["stale-file.ts"]);
        }
        // Folder is now genuinely deleted on disk -> hostd returns filesystem not_found (NOT agent-missing message!).
        throw new relayMod.RelayError("not_found", "ENOENT: no such file or directory");
      },
      isOptimistic: () => false,
      onStateChange: () => {},
      scheduleTimer: (fn) => {
        scheduledTimers.push(fn);
        return scheduledTimers.length as unknown as ReturnType<typeof setTimeout>;
      },
      cancelTimer: () => {},
      now: () => clock,
    });

    ctrl.activate();
    ctrl.syncTarget(a1, false, false);
    await Promise.resolve();
    await Promise.resolve();

    // Expand "gone-dir" while it exists.
    ctrl.toggleDir("gone-dir");
    await Promise.resolve();
    await Promise.resolve();

    // Switch split focus to confirmed sibling a2 (sets agentSwitchedAt = 10_100).
    clock = 10_100;
    ctrl.syncTarget(a2, false, false);

    // 200ms later (inside freshSwitchGraceMs = 2000ms), folder "gone-dir" was deleted externally and user clicks Refresh!
    clock = 10_300;
    await ctrl.load("gone-dir", { silent: true });

    const slot = ctrl.getState().lists["gone-dir"];
    assert.ok(
      slot && slot !== "loading" && "error" in slot,
      `STALE DELETED FOLDER SWALLOWED: confirmed agent filesystem ENOENT on subdir was swallowed within freshSwitchGraceMs; slot=${JSON.stringify(slot)}`,
    );
    assert.equal(scheduledTimers.length, 0, "Confirmed-agent filesystem ENOENT must not schedule optimistic agent-split retries");
    ctrl.deactivate();
  });
});
