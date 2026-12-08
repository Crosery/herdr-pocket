import { strict as assert } from "node:assert";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { Agent, RpcResult } from "@herdr-pocket/protocol";
import {
  WEBRTC_FAST_LANE_METHODS,
  WEBRTC_INTERACTIVE_FAILOVER_MS,
  WEBRTC_INTERACTIVE_INPUT_METHODS,
  isWebRtcFastLaneMethod,
  isWebRtcInteractiveInputMethod,
  resolveDirectCallTimeoutMs,
} from "../src/lib/direct.ts";
import { COALESCED_READ_METHODS } from "../src/lib/rpcCoalesce.ts";
import {
  DESKTOP_THUMB_CACHE_MAX,
  DESKTOP_THUMB_CONCURRENCY_PER_HOST,
  createMediaReadQueue,
} from "../src/lib/mediaReadQueue.ts";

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

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) {
      return { url: `virtual-xterm:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-xterm:")) {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export class Terminal {} export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class CanvasAddon {} export class ImageAddon {} export default {};",
      };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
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
  FILE_TREE_SWR_CACHE_MAX,
  FILE_TREE_SWR_TTL_MS,
  createFileTreeLoadController,
  createFileTreeSwrCache,
} = await import("../src/views/WorkbenchView.tsx");

type Listing = RpcResult<"files.list">;
type FileTreeStateSnapshot = ReturnType<ReturnType<typeof createFileTreeLoadController>["getState"]>;

function makeAgent(key: string, deviceId: string, cwd: string): Agent {
  return {
    key,
    deviceId,
    source: "hc",
    localId: key.split(":").pop() ?? "t1",
    harness: "claude-code",
    cwd,
    status: "idle",
    isShell: false,
    updatedAt: Date.now(),
  };
}

function makeListing(root: string, path: string, names: string[]): Listing {
  return {
    root,
    path,
    entries: names.map((name) => ({
      name,
      path: path ? `${path}/${name}` : name,
      kind: name.includes(".") ? "file" : "dir",
    })),
    truncated: false,
  };
}

test("direct.ts separates hp-fast lane routing from strict interactive input failover/eviction", () => {
  for (const m of [
    "terminal.input",
    "terminal.resize",
    "terminal.send",
    "terminal.keys",
    "terminal.interrupt",
    "agent.seen",
    "files.list",
    "folders.list",
    "palette.search",
    "agent.runtime",
    "agent.ports",
  ] as const) {
    assert.equal(isWebRtcFastLaneMethod(m), true, `${m} must route on hp-fast`);
    assert.equal(WEBRTC_FAST_LANE_METHODS.has(m), true);
  }

  assert.equal(isWebRtcFastLaneMethod("files.read"), false);
  assert.equal(isWebRtcFastLaneMethod("files.readChunk"), false);

  for (const m of [
    "terminal.input",
    "terminal.resize",
    "terminal.send",
    "terminal.keys",
    "terminal.interrupt",
    "agent.seen",
  ] as const) {
    assert.equal(isWebRtcInteractiveInputMethod(m), true, `${m} must stay interactive-input`);
    assert.equal(WEBRTC_INTERACTIVE_INPUT_METHODS.has(m), true);
  }
  for (const m of [
    "files.list",
    "folders.list",
    "palette.search",
    "agent.runtime",
    "agent.ports",
    "files.read",
  ] as const) {
    assert.equal(isWebRtcInteractiveInputMethod(m), false, `${m} must NOT trigger 1.8s interactive stall eviction`);
  }

  assert.equal(
    resolveDirectCallTimeoutMs("webrtc", "terminal.input", { agent: "a", data: "ls", inputId: "id1" }, 15_000, true),
    WEBRTC_INTERACTIVE_FAILOVER_MS,
  );
  assert.equal(
    resolveDirectCallTimeoutMs("webrtc", "files.list", { agent: "a", path: "" }, 15_000, true),
    15_000,
    "files.list on WebRTC must keep caller timeout instead of 1.8s terminal failover",
  );
  assert.equal(COALESCED_READ_METHODS.has("files.list"), true);
  assert.equal(COALESCED_READ_METHODS.has("files.read"), true);
});

test("FileTreeLoadController with SWR cache renders cached directories in 0ms without loading flash and silently revalidates", async () => {
  assert.equal(FILE_TREE_SWR_CACHE_MAX, 128);
  assert.equal(FILE_TREE_SWR_TTL_MS, 60_000);

  const swrCache = createFileTreeSwrCache();
  const agentA = makeAgent("dev-1/hc:t1", "dev-1", "/repo/app");
  const agentB = makeAgent("dev-1/hc:t2", "dev-1", "/repo/other");

  let callCount = 0;
  let releaseRevalidate!: (res: Listing) => void;

  // 1) Initial cold load populates SWR cache
  const snapshots1: FileTreeStateSnapshot[] = [];
  const ctrl1 = createFileTreeLoadController(agentA, false, false, {
    swrCache,
    callFilesList: async (_dev, params) => {
      callCount += 1;
      if (params.path === "") return makeListing("/repo/app", "", ["src", "README.md"]);
      return makeListing("/repo/app", params.path, ["index.ts"]);
    },
    onStateChange: (s) => snapshots1.push({ lists: { ...s.lists }, open: new Set(s.open) }),
  });
  ctrl1.activate();
  ctrl1.syncTarget(agentA, false, false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(callCount, 1);
  assert.equal(swrCache.size(), 1);
  ctrl1.toggleDir("src");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(callCount, 2);
  assert.equal(swrCache.size(), 2);
  ctrl1.deactivate();

  // 2) Re-mounting FileTree (fresh controller sharing swrCache) shows cached root in 0ms with ZERO "loading" flash!
  const snapshots2: FileTreeStateSnapshot[] = [];
  const ctrl2 = createFileTreeLoadController(agentA, false, false, {
    swrCache,
    callFilesList: (_dev, params) =>
      new Promise<Listing>((resolve) => {
        callCount += 1;
        releaseRevalidate = resolve;
        void params;
      }),
    onStateChange: (s) => snapshots2.push({ lists: { ...s.lists }, open: new Set(s.open) }),
  });
  ctrl2.activate();
  ctrl2.syncTarget(agentA, false, false);

  assert.equal(
    snapshots2.some((s) => s.lists[""] === "loading"),
    false,
    "SWR hit must never flash 'loading'",
  );
  const immediateRoot = ctrl2.getState().lists[""];
  assert.ok(immediateRoot && immediateRoot !== "loading" && !("error" in immediateRoot));
  assert.deepEqual(
    immediateRoot.entries.map((e) => e.name),
    ["src", "README.md"],
  );

  // Background revalidation completes and updates both state & SWR cache
  releaseRevalidate(makeListing("/repo/app", "", ["src", "README.md", "CHANGELOG.md"]));
  await new Promise((r) => setTimeout(r, 10));
  const refreshedRoot = ctrl2.getState().lists[""];
  assert.ok(refreshedRoot && refreshedRoot !== "loading" && !("error" in refreshedRoot));
  assert.deepEqual(
    refreshedRoot.entries.map((e) => e.name),
    ["src", "README.md", "CHANGELOG.md"],
  );

  // 3) Switching away to agentB and back to agentA serves agentA's updated SWR root in 0ms!
  const switchSnapshots: FileTreeStateSnapshot[] = [];
  const ctrl3 = createFileTreeLoadController(agentB, false, false, {
    swrCache,
    callFilesList: async (_dev, params) =>
      makeListing(params.agent === agentB.key ? "/repo/other" : "/repo/app", params.path, ["fresh.ts"]),
    onStateChange: (s) => switchSnapshots.push({ lists: { ...s.lists }, open: new Set(s.open) }),
  });
  ctrl3.activate();
  ctrl3.syncTarget(agentB, false, false);
  await new Promise((r) => setTimeout(r, 10));
  switchSnapshots.length = 0;
  ctrl3.syncTarget(agentA, false, false);
  assert.equal(
    switchSnapshots.some((s) => s.lists[""] === "loading"),
    false,
    "switching back to a cached workspace must never flash 'loading'",
  );

  // 4) pruneDeletedDir invalidates deleted dir, descendants & parent in SWR cache
  ctrl2.pruneDeletedDir("src");
  const srcAfterPrune = swrCache.get(`dev-1\u0000/repo/app\u00000\u00000\u0000src`);
  const rootAfterPrune = swrCache.get(`dev-1\u0000/repo/app\u00000\u00000\u0000`);
  assert.equal(srcAfterPrune, undefined);
  assert.equal(rootAfterPrune, undefined);
  ctrl2.deactivate();
  ctrl3.deactivate();
});

test("Desktop mediaReadQueue integrates cleanly under desktop loader with bounded concurrency and cache caps", async () => {
  assert.equal(DESKTOP_THUMB_CONCURRENCY_PER_HOST, 3);
  assert.equal(DESKTOP_THUMB_CACHE_MAX, 160);
  const q = createMediaReadQueue({
    decodeToUrl: (res, p) => (res.base64 ? `blob:desktop/${p}` : null),
    revokeObjectUrl: () => {},
  });
  const url = await q.load({
    deviceId: "d1",
    path: "shot.png",
    fetcher: async () => ({ base64: "AA==", mime: "image/jpeg", thumbnail: true }),
  }).promise;
  assert.equal(url, "blob:desktop/shot.png");
  assert.equal(q.getCachedUrl("d1", "shot.png"), "blob:desktop/shot.png");
});
