/**
 * Permanent behavioral regression suite for workbench top tab bar & right-side Files/Git panel
 * isolation while a space close is in flight (`phase === "closing"`):
 * - Hides old terminal/doc/agent/clean-file tabs of the closing `(deviceId, spaceId)` from
 *   `visibleTabsForSpace` and blocks `setActiveTab`, while preserving unsaved dirty file tabs.
 * - Unbinds right-side `resolveFilesTarget` & `resolveGitTarget` from the closing space so the
 *   closing workspace folder cannot remain active or operable while closing.
 * - Strictly isolates by `(deviceId, spaceId)` so same-host same-name successor spaces and
 *   same-name spaces on other hosts stay completely visible and operable.
 * - Restores tabs & panel target in place on host rejection/unverified without stealing focus.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { beforeEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Agent, SpaceInfo } from "@herdr-pocket/protocol";
import ts from "typescript";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");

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

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) return { url: `virtual-xterm:${specifier}`, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") {
      return { url: pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-xterm:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: "export class Terminal {} export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class CanvasAddon {} export class ImageAddon {} export default {};",
      };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const { clearDeletionTombstonesForTest } = await import("../src/lib/deletionTombstones.ts");
const { liveStore } = await import("../src/lib/store.ts");
const { dirtyFilePanesStore, setDirtyFilePaneState } = await import("../src/shell/dirtyFilePanes.ts");
const { makeHcAgentKey } = await import("../src/shell/herdrDoc.ts");
const {
  applyRemoteFocusPositionToShell,
  openAgentTab,
  reconcileHostHerdrDoc,
  setActiveTab,
  setSelectedSpace,
  shellStore,
  tabLeaves,
  visibleTabsForSpace,
} = await import("../src/shell/shellStore.ts");
const { buildHostSpaces } = await import("../src/shell/spaceSync.ts");
const { isClosingSpaceDirtyFileTab, resolveDesktopAgentSpace } = await import("../src/shell/spaceCloseState.ts");
const { resetSpaceCloseStateForTest, startSpaceClose } = await import("../src/shell/spaceCloseLifecycle.ts");
const { resolveFilesTarget, resolveGitTarget } = await import("../src/shell/ShellWork.tsx");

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
  const spList: SpaceInfo[] = spaces.map((s, i) => ({
    id: s.id,
    name: s.name,
    folder: `/workspace/${s.id}`,
    active: i === 0,
  }));
  const agList = spaces.filter((s) => !s.empty).map((s) => makeAgent(host, s.id, s.name));
  liveStore.set((prev) => ({
    ...prev,
    devices: { ...prev.devices, [host]: { id: host, name: `主机-${host}`, kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
    spaces: { ...prev.spaces, [host]: spList },
    agents: { ...prev.agents, [host]: agList },
    rev: prev.rev + 1,
  }));
  reconcileHostHerdrDoc(
    host,
    {
      spaces: spaces.map((s) => ({
        id: s.id,
        name: s.name,
        folder: `/workspace/${s.id}`,
        tabs: s.empty
          ? []
          : [{ id: `tb-${s.id}`, name: "终端", root: { type: "block", id: `p-${s.id}`, content: { terminal: `term-${s.id}` } } }],
      })),
    },
    undefined,
    spList,
  );
}

function allAgentsMap(): Map<string, Agent> {
  const m = new Map<string, Agent>();
  for (const list of Object.values(liveStore.get().agents)) {
    for (const a of list) m.set(a.key, a);
  }
  return m;
}

describe("t089 workbench top tab bar & right-side files/git isolation during space closing", () => {
  beforeEach(() => {
    resetSpaceCloseStateForTest();
    clearDeletionTombstonesForTest();
    for (const k of Object.keys(dirtyFilePanesStore.get())) setDirtyFilePaneState(k, null);
    liveStore.set({ devices: {}, agents: {}, spaces: {}, rev: 0 });
    shellStore.set({ tabs: [], active: null, selectedSpace: null, activeBySpace: {}, panel: "files" });
  });

  test("closing hides old terminal & clean file tabs, preserves dirty draft tab, unbinds right Files/Git from closing folder, and restores without stealing focus on rejection", async () => {
    seedHost("h1", [
      { id: "sample-1", name: "临时笔记" },
      { id: "next-1", name: "下一空间" },
    ]);
    const oldAgent = liveStore.get().agents["h1"]!.find((a) => a.localId === "term-sample-1")!;
    const nextAgent = liveStore.get().agents["h1"]!.find((a) => a.localId === "term-next-1")!;
    const dirtyTab = {
      id: "file-draft",
      kind: "file" as const,
      agentKey: oldAgent.key,
      path: "draft.txt",
      title: "draft.txt",
      spaceKey: "h1\u0000临时笔记",
    };
    const cleanTab = {
      id: "file-clean",
      kind: "file" as const,
      agentKey: oldAgent.key,
      path: "notes.md",
      title: "notes.md",
      spaceKey: "h1\u0000临时笔记",
    };
    shellStore.set((s) => ({ ...s, tabs: [...s.tabs, dirtyTab, cleanTab], active: dirtyTab.id, selectedSpace: "h1\u0000临时笔记" }));
    const dirtyLeaf = tabLeaves(dirtyTab)[0]!;
    setDirtyFilePaneState(dirtyLeaf.id, { title: "draft.txt", path: "draft.txt", saveEdit: () => {} });

    const spaces = buildHostSpaces("h1", liveStore.get().spaces["h1"], liveStore.get().agents["h1"]!, liveStore.get().devices);
    const target = spaces.find((sp) => sp.spaceId === "sample-1")!;
    let rejectDelete!: (err: unknown) => void;
    const closePromise = startSpaceClose({
      target,
      allByKey: allAgentsMap(),
      toast: () => {},
      deps: {
        rpcCall: () => new Promise((_res, rej) => { rejectDelete = rej; }),
        refreshHostSpaces: () => {},
        pullHostDocNow: async () => {},
      },
    });

    const live = liveStore.get();
    const byKey = allAgentsMap();
    const lookup = (k: string) => byKey.get(k);

    // 1. Top tab bar in unfiltered view (`selectedSpace === null`, viewing dirty draft):
    //    old terminal tab & clean file tab are hidden; dirty draft & surviving space stay visible!
    assert.equal(shellStore.get().selectedSpace, null);
    assert.equal(shellStore.get().active, dirtyTab.id);
    const visAll = visibleTabsForSpace(shellStore.get().tabs, null, lookup, live.spaces);
    const oldDocTab = shellStore.get().tabs.find((t) => t.docSpaceId === "sample-1")!;
    const nextDocTab = shellStore.get().tabs.find((t) => t.docSpaceId === "next-1")!;
    assert.equal(visAll.some((t) => t.id === oldDocTab.id), false, "closing space terminal tab must be hidden");
    assert.equal(visAll.some((t) => t.id === cleanTab.id), false, "closing space clean file tab must be hidden");
    assert.equal(visAll.some((t) => t.id === dirtyTab.id), true, "unsaved dirty file tab must stay visible");
    assert.equal(visAll.some((t) => t.id === nextDocTab.id), true, "surviving space tab must stay visible");
    assert.equal(isClosingSpaceDirtyFileTab(dirtyTab, tabLeaves(dirtyTab), dirtyFilePanesStore.get(), live.spaces), true);

    // 2. Attempting to switch back to closing terminal tab via setActiveTab is blocked
    setActiveTab(oldDocTab.id, { trigger: "click" });
    assert.equal(shellStore.get().active, dirtyTab.id, "must not switch back to closing space terminal tab");

    // 3. Right-side Files & Git panel must NOT stay bound to /workspace/sample-1 while closing
    const filesWhileDirty = resolveFilesTarget({
      allAgents: live.agents["h1"]!,
      devices: live.devices,
      spacesMap: live.spaces,
      selectedSpace: null,
      tabAgentKey: oldAgent.key,
      lastAgentKey: oldAgent.key,
    });
    assert.equal(filesWhileDirty.agent, undefined, "Files panel must unbind from closing space agent");
    assert.equal(filesWhileDirty.spaceName, "", "Files panel header must clear closing space name");
    assert.equal(filesWhileDirty.closingSpaceName, "临时笔记");
    const gitWhileDirty = resolveGitTarget({
      filesTarget: filesWhileDirty,
      focusedContent: null,
      selectedSpace: null,
      spacesMap: live.spaces,
      devices: live.devices,
    });
    assert.equal(gitWhileDirty.cwd, undefined, "Git panel must not stay on closing space cwd");

    // 4. User switches to surviving space 「下一空间」 while close is still in flight -> Files immediately shows 下一空间
    setSelectedSpace("h1\u0000下一空间", lookup, live.spaces, { trigger: "user" });
    assert.equal(shellStore.get().active, nextDocTab.id);
    const filesOnNext = resolveFilesTarget({
      allAgents: live.agents["h1"]!,
      devices: live.devices,
      spacesMap: live.spaces,
      selectedSpace: "h1\u0000下一空间",
      tabAgentKey: nextAgent.key,
      lastAgentKey: oldAgent.key,
    });
    assert.equal(filesOnNext.agent?.key, nextAgent.key);
    assert.equal(filesOnNext.spaceName, "下一空间");

    // 5. Host rejects close -> old terminal tab & files restore cleanly WITHOUT stealing focus from 下一空间
    rejectDelete(Object.assign(new Error("只读模式"), { code: "forbidden" }));
    await closePromise;
    assert.equal(shellStore.get().selectedSpace, "h1\u0000下一空间", "rejection must not steal selectedSpace");
    assert.equal(shellStore.get().active, nextDocTab.id, "rejection must not steal active tab");
    const visAfterReject = visibleTabsForSpace(shellStore.get().tabs, null, lookup, live.spaces);
    assert.equal(visAfterReject.some((t) => t.id === oldDocTab.id), true, "old terminal tab restores in place after rejection");
    const filesRestored = resolveFilesTarget({
      allAgents: live.agents["h1"]!,
      devices: live.devices,
      spacesMap: live.spaces,
      selectedSpace: null,
      tabAgentKey: oldAgent.key,
      lastAgentKey: oldAgent.key,
    });
    assert.equal(filesRestored.agent?.key, oldAgent.key, "Files panel restores target once no longer closing");
    assert.equal(filesRestored.spaceName, "临时笔记");
  });

  test("same-host same-name successor spaceId and other-host same-name space stay visible in top tabs and Files/Git while old ID is closing", async () => {
    seedHost("h1", [
      { id: "sample-old", name: "临时笔记" },
      { id: "next-1", name: "下一空间" },
    ]);
    seedHost("h2", [{ id: "remote-1", name: "临时笔记" }]);
    const spacesH1 = buildHostSpaces("h1", liveStore.get().spaces["h1"], liveStore.get().agents["h1"]!, liveStore.get().devices);
    const oldTarget = spacesH1.find((sp) => sp.spaceId === "sample-old")!;

    let resolveDelete!: (v: unknown) => void;
    const p = startSpaceClose({
      target: oldTarget,
      allByKey: allAgentsMap(),
      toast: () => {},
      deps: {
        rpcCall: () => new Promise((r) => { resolveDelete = r; }),
        refreshHostSpaces: () => {},
        pullHostDocNow: async () => {},
      },
    });

    // Brand-new same-name space `sample-new` arrives on h1 alongside still-closing `sample-old`
    seedHost("h1", [
      { id: "sample-old", name: "临时笔记" },
      { id: "sample-new", name: "临时笔记" },
      { id: "next-1", name: "下一空间" },
    ]);
    const live = liveStore.get();
    const byKey = allAgentsMap();
    const lookup = (k: string) => byKey.get(k);
    const newAgent = live.agents["h1"]!.find((a) => a.localId === "term-sample-new")!;
    const remoteAgent = live.agents["h2"]!.find((a) => a.localId === "term-remote-1")!;
    const oldDocTab = shellStore.get().tabs.find((t) => t.docSpaceId === "sample-old")!;
    const newDocTab = shellStore.get().tabs.find((t) => t.docSpaceId === "sample-new")!;
    const remoteDocTab = shellStore.get().tabs.find((t) => t.docSpaceId === "remote-1")!;
    assert.ok(oldDocTab && newDocTab && remoteDocTab);

    const visAll = visibleTabsForSpace(shellStore.get().tabs, null, lookup, live.spaces);
    assert.equal(visAll.some((t) => t.id === oldDocTab.id), false, "closing sample-old doc tab stays hidden");
    assert.equal(visAll.some((t) => t.id === newDocTab.id), true, "same-name successor sample-new tab must stay visible");
    assert.equal(visAll.some((t) => t.id === remoteDocTab.id), true, "other-host same-name tab must stay visible");

    const filesSuccessor = resolveFilesTarget({
      allAgents: [...live.agents["h1"]!, ...live.agents["h2"]!],
      devices: live.devices,
      spacesMap: live.spaces,
      selectedSpace: "h1\u0000临时笔记",
      tabAgentKey: newAgent.key,
    });
    assert.equal(filesSuccessor.agent?.key, newAgent.key, "Files panel must resolve same-name successor on h1");
    assert.equal(filesSuccessor.closingSpaceName, undefined);

    const filesRemote = resolveFilesTarget({
      allAgents: [...live.agents["h1"]!, ...live.agents["h2"]!],
      devices: live.devices,
      spacesMap: live.spaces,
      selectedSpace: "h2\u0000临时笔记",
      tabAgentKey: remoteAgent.key,
    });
    assert.equal(filesRemote.agent?.key, remoteAgent.key, "Files panel must resolve same-name space on h2");

    // openAgentTab & applyRemoteFocusPositionToShell must refuse closing sample-old while allowing sample-new
    const oldAgent = live.agents["h1"]!.find((a) => a.localId === "term-sample-old")!;
    setSelectedSpace("h2\u0000临时笔记", lookup, live.spaces, { trigger: "user" });
    const prevActive = shellStore.get().active;
    openAgentTab(oldAgent.key, "term", { lookupAgent: lookup, spacesMap: live.spaces });
    assert.equal(shellStore.get().active, prevActive, "openAgentTab must refuse closing space agent");
    applyRemoteFocusPositionToShell(
      { selectedSpaceKey: "h1\u0000临时笔记", selectedAgentKey: oldAgent.key, workbenchMode: "work" },
      { agentsByKey: byKey, spacesMap: live.spaces },
    );
    assert.notEqual(shellStore.get().active, oldDocTab.id, "remote focus must not refocus closing oldDocTab");

    resolveDelete({ ok: true });
    await p;
  });

  test("desktop resolveDesktopAgentSpace and buildHostSpaces never truncate spaced-slash space names onto shorter sibling", () => {
    const catalog: SpaceInfo[] = [
      { id: "s-short", name: "甲空间", folder: "/workspace/s-short" },
      { id: "s-long", name: "甲空间 / 验收", folder: "/workspace/s-long" },
    ];
    const shellShort: Agent = { ...makeAgent("h1", "s-short", "甲空间"), where: "甲空间 / 标签", isShell: true };
    const agentLong: Agent = { ...makeAgent("h1", "s-long", "甲空间 / 验收"), where: "甲空间 / 验收 / 标签", isShell: false };
    assert.equal(resolveDesktopAgentSpace(shellShort, catalog), "甲空间");
    assert.equal(resolveDesktopAgentSpace(agentLong, catalog), "甲空间 / 验收");

    const rows = buildHostSpaces("h1", catalog, [shellShort, agentLong], {
      h1: { id: "h1", name: "主机1", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 },
    });
    assert.equal(rows.find((r) => r.spaceId === "s-short")?.count, 1);
    assert.equal(rows.find((r) => r.spaceId === "s-long")?.count, 1);
  });
});
