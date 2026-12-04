import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Agent, HerdrDoc, SpaceInfo } from "@herdr-pocket/protocol";
import {
  clearPendingSplitPlacements,
  clearPendingTabPlacements,
  createHerdrDocSyncController,
  registerPendingTabPlacement,
} from "../src/shell/herdrDocSync.ts";
import {
  clearOptimisticAgent,
  clearOptimisticAgentsForTest,
  mergeOptimisticAgents,
  registerOptimisticAgent,
} from "../src/lib/optimisticAgents.ts";
import {
  openAgentTab,
  shellStore,
  tabLeaves,
  type ShellState,
} from "../src/shell/shellStore.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");

function readDesktop(rel: string): string {
  return fs.readFileSync(path.join(desktopRoot, rel), "utf8");
}

function resetShell(partial?: Partial<ShellState>): void {
  shellStore.set({
    tabs: [],
    active: null,
    activeBySpace: {},
    navHistoryBySpace: {},
    peekReturnByTab: {},
    selectedSpace: null,
    panel: null,
    panelWidth: 320,
    peek: null,
    subagentAside: null,
    palette: false,
    ...partial,
  });
}

function mkShellAgent(hostId: string, terminalId: string, overrides?: Partial<Agent>): Agent {
  return {
    key: `${hostId}/hc:${terminalId}`,
    deviceId: hostId,
    source: "hc",
    localId: terminalId,
    harness: "zsh",
    title: "终端",
    where: "workspace",
    cwd: "/tmp/demo",
    status: "idle",
    statusSince: 1_700_000_000_000,
    isShell: true,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// B-CVF-01 & B-CVF-02: ChatUI bottom blank void regression guards
// ---------------------------------------------------------------------------

test("B-CVF-01: chat-tools.css excludes active viewport tail from content-visibility:auto and uses realistic intrinsic height for collapsed rows", () => {
  const css = readDesktop("src/styles/chat-tools.css");

  // Preserve off-screen content-visibility: auto (B-SW-01/02) for <16ms switching
  assert.match(css, /content-visibility:\s*auto/);
  assert.match(css, /contain-intrinsic-size:/);

  // Every row selector using content-visibility: auto MUST exclude the bottom viewport tail
  // (:not(:nth-last-child(-n+N)) with N >= 16) so newly streamed and initial-bottom rows
  // never inflate scrollHeight with phantom contain-intrinsic-size height in WebKit/WKWebView.
  for (const cls of [".bubble-row", ".act-group", ".t3-inline-thought", ".chat-cmd-card"]) {
    const escaped = cls.replace(".", "\\.");
    const re = new RegExp(`\\.t3-chat-column\\s*>\\s*${escaped}:not\\(:nth-last-child\\(-n\\+(\\d+)\\)\\)`);
    const m = re.exec(css);
    assert.ok(m, `expected ${cls} content-visibility rule to exclude :not(:nth-last-child(-n+N)) tail`);
    const tailCount = Number(m[1]);
    assert.ok(tailCount >= 16, `expected tail exclusion count >= 16 for ${cls}, got ${tailCount}`);
  }

  // Collapsed thought/activity rows (~24-28px tall) must NOT use an inflated 72px intrinsic estimate.
  assert.doesNotMatch(
    css,
    /\.t3-chat-column\s*>\s*\.t3-inline-thought[^}]*contain-intrinsic-size:\s*auto\s+72px/,
    "collapsed .t3-inline-thought must not overestimate intrinsic height at 72px",
  );
  assert.match(
    css,
    /\.t3-chat-column\s*>\s*\.t3-inline-thought:not\(:nth-last-child\(-n\+\d+\)\)[\s\S]{0,160}contain-intrinsic-size:\s*auto\s+(2[0-9]|3[0-2])px/,
    "collapsed thought/activity rows should use realistic 20-32px contain-intrinsic-size",
  );
});

test("B-CVF-02: AgentsView attaches ResizeObserver to .t3-chat-column and does not skip autoFill on initial positioning", () => {
  const src = readDesktop("src/views/AgentsView.tsx");

  // 1. .t3-chat-column has a dedicated ref observed by ResizeObserver to re-pin scrollTop when stickRef is active.
  assert.match(src, /ref=\{chatColumnRef\}\s+className="t3-chat-column"|className="t3-chat-column"\s+ref=\{chatColumnRef\}/);
  assert.match(src, /new ResizeObserver\(/);
  assert.match(src, /ro\.observe\(colEl\)|resizeObserver\.observe\(colEl\)/);

  // 2. Initial positioning block must NOT early-return before the autoFill scrollHeight <= clientHeight + 24 check.
  const initIdx = src.indexOf("if (!initialPositionedRef.current && hasAnyRows)");
  const autoFillIdx = src.indexOf("autoFillCountRef.current < 3");
  assert.ok(initIdx > 0 && autoFillIdx > initIdx, "expected initial positioning and autoFill checks in AgentsView");
  const between = src.slice(initIdx, autoFillIdx);
  assert.doesNotMatch(
    between,
    /setUnreadCount\(0\);\s*return;/,
    "initial positioning must not early-return before checking autoFill when page 1 folds shorter than viewport",
  );
});

// ---------------------------------------------------------------------------
// B-CVF-03: Cmd+T optimistic shell survives stale hostd agents / snapshot frames
// ---------------------------------------------------------------------------

test("B-CVF-03: mergeOptimisticAgents preserves freshly created Cmd+T shell across stale snapshots, reconciles on authoritative arrival, and respects kill/TTL", () => {
  clearOptimisticAgentsForTest();
  const hostId = "host-local";
  const t0 = 1_700_000_000_000;
  const oldAgent = mkShellAgent(hostId, "t-old", { isShell: false, harness: "claude", title: "Old Agent" });
  const newShell = mkShellAgent(hostId, "t-new", { title: "终端", cwd: "/tmp/work" });

  registerOptimisticAgent(newShell, 8_000, t0);

  // 1. Stale hostd snapshot arrives 100ms later WITHOUT t-new: optimistic shell MUST survive (zero error flash!).
  const afterStale = mergeOptimisticAgents(hostId, [oldAgent], t0 + 100);
  assert.equal(afterStale.length, 2);
  assert.equal(afterStale[0]!.key, newShell.key);
  assert.equal(afterStale[1]!.key, oldAgent.key);

  // 2. Even an empty host snapshot (0 -> 1 first terminal on host) preserves the optimistic shell.
  const afterEmpty = mergeOptimisticAgents(hostId, [], t0 + 200);
  assert.equal(afterEmpty.length, 1);
  assert.equal(afterEmpty[0]!.key, newShell.key);

  // 3. Authoritative hostd snapshot arrives WITH t-new: returns authoritative item (no duplicate) & clears grace entry.
  const realNewShell = mkShellAgent(hostId, "t-new", { title: "zsh · work", cwd: "/tmp/work", status: "idle" });
  const afterReal = mergeOptimisticAgents(hostId, [oldAgent, realNewShell], t0 + 300);
  assert.equal(afterReal.length, 2);
  assert.equal(afterReal.find((a) => a.key === newShell.key)?.title, "zsh · work");

  // 4. After real arrival, if the terminal genuinely exits later, it MUST disappear cleanly.
  const afterGenuineExit = mergeOptimisticAgents(hostId, [oldAgent], t0 + 400);
  assert.deepEqual(afterGenuineExit.map((a) => a.key), [oldAgent.key]);

  // 5. Explicit kill clears optimistic entry immediately so killed shells never resurrect.
  const killedShell = mkShellAgent(hostId, "t-kill");
  registerOptimisticAgent(killedShell, 8_000, t0 + 500);
  clearOptimisticAgent(killedShell.key);
  assert.deepEqual(mergeOptimisticAgents(hostId, [oldAgent], t0 + 550).map((a) => a.key), [oldAgent.key]);

  // 6. Expired optimistic entry drops automatically after TTL.
  const orphanedShell = mkShellAgent(hostId, "t-orphan");
  registerOptimisticAgent(orphanedShell, 8_000, t0 + 1_000);
  assert.equal(mergeOptimisticAgents(hostId, [oldAgent], t0 + 8_999).length, 2);
  assert.equal(mergeOptimisticAgents(hostId, [oldAgent], t0 + 9_001).length, 1);

  clearOptimisticAgentsForTest();
});

test("B-CVF-03b: relay.ts, DesktopShell.tsx, and ShellWork.tsx wire optimistic agent survival and kill cleanup", () => {
  const relaySrc = readDesktop("src/lib/relay.ts");
  const desktopShellSrc = readDesktop("src/shell/DesktopShell.tsx");
  const shellWorkSrc = readDesktop("src/shell/ShellWork.tsx");

  assert.match(relaySrc, /mergeOptimisticAgents/);
  assert.match(desktopShellSrc, /registerOptimisticAgent/);
  assert.match(shellWorkSrc, /clearOptimisticAgent/);
});

// ---------------------------------------------------------------------------
// B-CVF-04: Cmd+T standalone tab survives stale herdr.doc pull & CAS conflict
// ---------------------------------------------------------------------------

test("B-CVF-04: registerPendingTabPlacement prevents stale herdr.doc pull or CAS conflict from yanking a newly created Cmd+T tab", async () => {
  clearPendingSplitPlacements();
  clearPendingTabPlacements();
  resetShell({ selectedSpace: "hostA\u0000work" });

  const hostId = "hostA";
  const oldKey = `${hostId}/hc:t-old`;
  const newKey = `${hostId}/hc:t-new`;
  const spaces: Record<string, SpaceInfo[]> = {
    [hostId]: [{ id: "sp1", name: "work", folder: "/tmp/work", tabs: 1, terminals: 1, active: true }],
  };
  const agents: Record<string, Agent[]> = {
    [hostId]: [
      mkShellAgent(hostId, "t-old", { isShell: false, harness: "claude", title: "Old Chat" }),
      mkShellAgent(hostId, "t-new", { isShell: true, title: "终端" }),
    ],
  };

  const remoteStaleDoc: HerdrDoc = {
    spaces: [
      {
        id: "sp1",
        name: "work",
        tabs: [
          {
            id: "tbOld",
            name: "Old Chat",
            root: { id: "p-old", type: "block", content: { terminal: "t-old" } },
          },
        ],
      },
    ],
  };

  let setCalls = 0;
  let lastWrittenDoc: HerdrDoc | null = null;
  const ctrl = createHerdrDocSyncController(
    {
      getDoc: async () => ({ value: remoteStaleDoc, version: 10 }),
      setDoc: async (_h, value, version) => {
        setCalls += 1;
        if (setCalls === 1) {
          // Simulate CAS conflict returning stale doc without tbNew
          return { ok: false, conflict: true, value: remoteStaleDoc, version: 11 };
        }
        lastWrittenDoc = value;
        return { ok: true, version: version + 1 };
      },
      getAgents: () => agents,
      getSpaces: () => spaces,
      getDevices: () => ({ [hostId]: { id: hostId, name: "Local", kind: "host", online: true } }),
      getLocalHostId: () => hostId,
    },
    10,
  );

  // Initial sync pulls remoteStaleDoc (version 10)
  await ctrl.syncHost(hostId);
  assert.equal(shellStore.get().tabs.length, 1);

  // User presses Cmd+T: open new terminal tab and register pending tab placement
  const newDocTabId = "tbNew";
  openAgentTab(newKey, "term", {
    followSpace: true,
    lookupAgent: (k) => agents[hostId]!.find((a) => a.key === k),
    spacesMap: spaces,
    docMeta: { docHostId: hostId, docSpaceId: "sp1", docSpaceName: "work", docTabId: newDocTabId },
  });
  registerPendingTabPlacement(hostId, {
    terminalId: "t-new",
    agentKey: newKey,
    docSpaceId: "sp1",
    docSpaceName: "work",
    docTabId: newDocTabId,
    mode: "term",
  });

  // Notify shell change & flush: first setDoc hits CAS conflict with remoteStaleDoc!
  ctrl.handleShellChange(shellStore.get());
  await ctrl.flushHost(hostId);

  const stateAfterConflict = shellStore.get();
  const activeTab = stateAfterConflict.tabs.find((t) => t.id === stateAfterConflict.active);
  assert.ok(activeTab, "active tab must remain present after CAS conflict");
  const activeLeaves = tabLeaves(activeTab);
  assert.equal(activeLeaves[0]?.content.kind, "agent");
  if (activeLeaves[0]?.content.kind === "agent") {
    assert.equal(activeLeaves[0].content.agentKey, newKey, "Cmd+T tab must remain active (never yanked back to old tab)");
    assert.equal(activeLeaves[0].content.mode, "term", "Cmd+T tab must stay in term mode");
  }
  assert.equal(setCalls, 2, "CAS conflict with pending Cmd+T tab must automatically retry setDoc");
  const persistedIds = (lastWrittenDoc as HerdrDoc | null)?.spaces[0]?.tabs.map((t) => t.id) ?? [];
  assert.ok(persistedIds.includes(newDocTabId), "retried setDoc must persist the new Cmd+T tab");

  clearPendingTabPlacements();
  clearPendingSplitPlacements();
});

// ---------------------------------------------------------------------------
// B-CVF-05: TerminalSurface zero-flash first paint on Cmd+T
// ---------------------------------------------------------------------------

test("B-CVF-05: TerminalSurface initializes data-ready='false' in JSX, attaches WebGL synchronously when active, and avoids 16ms premature reveal on empty cold/cd buffer", () => {
  const termSrc = readDesktop("src/components/TerminalSurface.tsx");

  // 1. Initial JSX hides uninitialized host from Frame 0 until markHostReady reveals the painted terminal.
  assert.match(termSrc, /<div\s+ref=\{hostRef\}\s+className="tp-term-host"\s+data-ready="false"\s*\/>/);

  // 2. When already active on mount, attach WebGL synchronously before first reveal instead of flashing DOM -> WebGL 1 frame later.
  assert.match(
    termSrc,
    /if\s*\(activeRef\.current\)\s*\{\s*attachWebgl\(\);\s*\}\s*else\s*\{\s*mountWebglRaf\s*=\s*requestAnimationFrame/,
  );

  // 3. When localTermAttach resolves with buffered.length === 0 (e.g. cold shell or standby cd && clear in flight),
  // do NOT reveal at 16ms before shell finishes cd/clear/prompt draw.
  const emptyRevealMatch = /if\s*\(buffered\.length\s*===\s*0\s*&&\s*!initialReadyDone\)\s*\{[\s\S]{0,220}setTimeout\(\(\)\s*=>\s*markHostReady\("local"\),\s*(\d+)\)/.exec(
    termSrc,
  );
  assert.ok(emptyRevealMatch, "expected empty-buffer local reveal fallback timer");
  const delayMs = Number(emptyRevealMatch[1]);
  assert.ok(
    delayMs >= 60 && delayMs <= 180,
    `expected empty-buffer local reveal fallback in [60, 180]ms to avoid flashing cd/clear, got ${delayMs}ms`,
  );
});
