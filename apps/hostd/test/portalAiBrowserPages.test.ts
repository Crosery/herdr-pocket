/**
 * Failing-First Hostd PortalManager `aiBrowserPages`, Agent Takeover Attribution,
 * and `pruneItems()` Cleanup Regression Tests.
 *
 * Covers:
 *   - Slice A (#222): `PortalItem` in `packages/protocol/src/index.ts` defines optional
 *     `aiBrowserPages?: Array<{ label: string; title: string; url: string; active: boolean }>`.
 *   - Slice A (#222): `PortalManager.onSpaceChanged` populates `aiBrowserPages` from
 *     `space.pages`, triggers `structuralChanged` when tabs open/switch/close (including
 *     closing a background tab), and updates `existing.agentKey` when a new non-empty
 *     `agentKey` takes over.
 *   - B-HOSTD-04 (#224): `PortalManager.pruneItems()` cleans `aiBrowserSessionByPortal`,
 *     `aiBrowserNetEmitAt`, `autoWindowMeta`, `inputMoveInFlight`, and `inputMoveQueued`
 *     when evicting items above `MAX_PORTAL_ITEMS`.
 *
 * Paired repository-level bug ledger:
 *   `tests/bugs/hostd-browser-dogfood-bugs.md`
 *
 * Run standalone or via hostd test suite:
 *   node --test apps/hostd/test/portalAiBrowserPages.test.ts
 *   pnpm --filter @herdr-pocket/hostd test
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  BrowserCursorOverlay,
  BrowserSpaceSummary,
  PortalInputAction,
  PortalItem,
  PortalStreamEvent,
} from "@herdr-pocket/protocol";
import type { AiBrowserEngine as AiBrowserEngineType, AiBrowserEngineHooks } from "../src/aiBrowserEngine.ts";
import type { CdpBrowserPool, CdpSession } from "../src/portal/cdpBrowser.ts";

// Support running directly inside a clean git worktree whose shared main checkout holds node_modules.
const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
if (!existsSync(path.resolve(REPO_ROOT, "apps/hostd/node_modules"))) {
  const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
  const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;
  let fallbackHostdPkgUrl: string | null = null;
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitPath, "utf8"));
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRepoRoot, "apps/hostd/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/hostd/node_modules"))) {
          fallbackHostdPkgUrl = pathToFileURL(mainPkg).href;
        }
      }
    }
  } catch {
    // Ignore worktree lookup failure and let default Node resolution run.
  }

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return { url: PROTO_URL, shortCircuit: true };
      }
      if (specifier === "@herdr-pocket/update") {
        return { url: UPDATE_URL, shortCircuit: true };
      }
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (
          fallbackHostdPkgUrl &&
          !specifier.startsWith("node:") &&
          !specifier.startsWith("./") &&
          !specifier.startsWith("../") &&
          !specifier.startsWith("/") &&
          !specifier.startsWith("file:")
        ) {
          return nextResolve(specifier, { ...context, parentURL: fallbackHostdPkgUrl });
        }
        throw err;
      }
    },
  });
}

const { AiBrowserEngine } = await import("../src/aiBrowserEngine.ts");
const { PortalManager } = await import("../src/portal/index.ts");

type PortalItemWithPages = PortalItem & {
  aiBrowserPages?: Array<{ label: string; title: string; url: string; active: boolean }>;
};

function extractInterfaceBody(source: string, name: string): string | null {
  const re = new RegExp(`export\\s+interface\\s+${name}\\b[^{]*\\{`);
  const match = re.exec(source);
  if (!match) return null;
  let depth = 1;
  let i = match.index + match[0].length;
  const start = i;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    i += 1;
  }
  return depth === 0 ? source.slice(start, i - 1) : null;
}

class MinimalFakeSession {
  readonly portalId: string;
  readonly targetId: string;
  viewportW = 1280;
  viewportH = 820;
  url: string;
  title: string;
  canGoBack = false;
  canGoForward = false;
  closed = false;
  private netListeners = new Set<() => void>();

  constructor(portalId: string, targetId: string, url: string) {
    this.portalId = portalId;
    this.targetId = targetId;
    this.url = url;
    this.title = `Title:${url}`;
  }

  onNetworkChange(cb: () => void): () => void {
    this.netListeners.add(cb);
    return () => this.netListeners.delete(cb);
  }

  onFrame(): () => void {
    return () => {};
  }

  async updateScreencastConfig(): Promise<void> {}

  getLatestFrame() {
    return null;
  }

  getDialog() {
    return null;
  }

  setCursorOverlay(_cursor: BrowserCursorOverlay | null): void {}

  getNetworkCount(): number {
    return 0;
  }

  listNetwork() {
    return [];
  }

  async refreshNavState(): Promise<void> {}

  async captureThumbnail(): Promise<string | null> {
    return null;
  }

  async captureOnce() {
    return null;
  }

  close(): void {
    this.closed = true;
    this.netListeners.clear();
  }
}

class MinimalFakePool {
  sessions = new Map<string, MinimalFakeSession>();
  private nextTargetSeq = 1;

  onPopupCreated(): () => void {
    return () => {};
  }

  onTargetDestroyed(): () => void {
    return () => {};
  }

  async resolveBinaryInfo() {
    return { bin: "/fake/chrome-headless-shell", isHeadlessShell: true, profileDir: "/fake/profile" };
  }

  get(portalId: string): MinimalFakeSession | undefined {
    const s = this.sessions.get(portalId);
    return s && !s.closed ? s : undefined;
  }

  async open(portalId: string, url: string): Promise<{ url: string; title: string; targetId: string }> {
    const existing = this.get(portalId);
    if (existing) {
      return { url: existing.url, title: existing.title, targetId: existing.targetId };
    }
    const targetId = `tgt-portal-${this.nextTargetSeq++}`;
    const sess = new MinimalFakeSession(portalId, targetId, url);
    this.sessions.set(portalId, sess);
    return { url: sess.url, title: sess.title, targetId };
  }

  close(portalId: string): void {
    const s = this.sessions.get(portalId);
    if (s) {
      s.close();
      this.sessions.delete(portalId);
    }
  }

  closeAll(): void {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }

  shutdown(): void {
    this.closeAll();
  }
}

function createHermeticPortalManager(stateDir: string, events: PortalStreamEvent[]): InstanceType<typeof PortalManager> {
  return new PortalManager({
    hostId: () => "host-test",
    getAgents: () => [],
    getTerminals: () => new Map(),
    getFilesOptions: () => ({}),
    getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
    hasRemoteViewers: () => true,
    onPortalEvent: (ev) => {
      events.push(structuredClone(ev));
    },
    stateDir,
  });
}

// ---------------------------------------------------------------------------
// 1. Protocol Contract: PortalItem.aiBrowserPages
// ---------------------------------------------------------------------------

test("SLICE-A-01: packages/protocol/src/index.ts PortalItem defines optional aiBrowserPages page list", () => {
  const protocolSrc = readFileSync(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts"), "utf8");
  const body = extractInterfaceBody(protocolSrc, "PortalItem");
  assert.ok(body, "packages/protocol/src/index.ts must export interface PortalItem");

  assert.match(
    body,
    /\baiBrowserPages\s*\?\s*:/,
    "PortalItem must declare optional `aiBrowserPages?: Array<{ label: string; title: string; url: string; active: boolean }>`",
  );

  // Verify the element type contains label, title, url, and active (either inline or via named alias).
  const fieldMatch = /\baiBrowserPages\s*\?\s*:\s*([^;\n]+)/.exec(body);
  assert.ok(fieldMatch?.[1], "Expected type annotation for PortalItem.aiBrowserPages");
  const rawType = fieldMatch[1].trim();
  let shapeSource = rawType;
  if (!rawType.includes("{")) {
    const aliasName = rawType.replace(/\[\]\s*$/, "").replace(/^Array<\s*|\s*>$/g, "").trim();
    const aliasBody = extractInterfaceBody(protocolSrc, aliasName);
    if (aliasBody) shapeSource = aliasBody;
  }
  for (const field of ["label", "title", "url", "active"]) {
    assert.match(
      shapeSource,
      new RegExp(`\\b${field}\\s*:`),
      `PortalItem.aiBrowserPages item shape must include required field \`${field}\` (got ${shapeSource})`,
    );
  }
});

// ---------------------------------------------------------------------------
// 2. PortalManager.onSpaceChanged Populates aiBrowserPages & Detects Tab Diffs
// ---------------------------------------------------------------------------

test("SLICE-A-02: PortalManager.onSpaceChanged populates aiBrowserPages and emits structural updates on tab open, switch, and background tab close", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-portal-pages-"));
  const events: PortalStreamEvent[] = [];
  const pm = createHermeticPortalManager(dir, events);
  const pool = new MinimalFakePool();
  const engine = new AiBrowserEngine({
    pool: pool as unknown as CdpBrowserPool,
    profileRoot: join(dir, "profile"),
  });

  try {
    pm.bindAiBrowserEngine(engine);

    // 1. Open space with p1 -> "opened" carries 1-element aiBrowserPages.
    const opened = await engine.act({
      op: "open",
      url: "https://example.com/tab-1",
      agentKey: "host-test/hc:t1",
      explicitCreate: true,
    });
    assert.equal(opened.ok, true);
    const portalId = `ptl-aib-${opened.spaceId}`;

    const openEv = events.find(
      (e) => e.kind === "portal_event" && e.action === "opened" && e.item.id === portalId,
    );
    assert.ok(openEv && openEv.kind === "portal_event", "Expected portal_event opened for AI space");
    const openItem = openEv.item as PortalItemWithPages;
    assert.ok(
      Array.isArray(openItem.aiBrowserPages),
      "PortalManager.onSpaceChanged must populate item.aiBrowserPages on opened event",
    );
    assert.equal(openItem.aiBrowserPages.length, 1);
    assert.equal(openItem.aiBrowserPages[0]?.label, "p1");
    assert.equal(openItem.aiBrowserPages[0]?.url, "https://example.com/tab-1");
    assert.equal(openItem.aiBrowserPages[0]?.active, true);

    // 2. Open second tab p2 -> "updated" carries both p1 (inactive) and p2 (active).
    events.length = 0;
    const tab2 = await engine.act({
      op: "tabs",
      tabAction: "open",
      spaceId: opened.spaceId,
      url: "https://example.com/tab-2",
      agentKey: "host-test/hc:t1",
    });
    assert.equal(tab2.ok, true);

    const addTabEv = [...events]
      .reverse()
      .find((e) => e.kind === "portal_event" && e.action === "updated" && e.item.id === portalId);
    assert.ok(addTabEv && addTabEv.kind === "portal_event", "Opening p2 must emit portal_event updated");
    const addTabItem = addTabEv.item as PortalItemWithPages;
    assert.equal(addTabItem.aiBrowserPages?.length, 2);
    assert.deepEqual(
      addTabItem.aiBrowserPages?.map((p) => ({ label: p.label, url: p.url, active: p.active })),
      [
        { label: "p1", url: "https://example.com/tab-1", active: false },
        { label: "p2", url: "https://example.com/tab-2", active: true },
      ],
    );

    // 3. Switch back to p1 -> "updated" flips active flags.
    events.length = 0;
    const switched = await engine.act({
      op: "tabs",
      tabAction: "switch",
      spaceId: opened.spaceId,
      page: "p1",
      agentKey: "host-test/hc:t1",
    });
    assert.equal(switched.ok, true);
    const switchEv = [...events]
      .reverse()
      .find((e) => e.kind === "portal_event" && e.action === "updated" && e.item.id === portalId);
    assert.ok(switchEv && switchEv.kind === "portal_event", "Switching tab must emit portal_event updated");
    const switchItem = switchEv.item as PortalItemWithPages;
    assert.deepEqual(
      switchItem.aiBrowserPages?.map((p) => ({ label: p.label, active: p.active })),
      [
        { label: "p1", active: true },
        { label: "p2", active: false },
      ],
    );

    // 4. Close BACKGROUND tab p2 while p1 stays active: title, url, activePage, ownership, and session
    //    are ALL unchanged — structuralChanged MUST still detect the aiBrowserPages diff and emit!
    events.length = 0;
    const closedBg = await engine.act({
      op: "tabs",
      tabAction: "close",
      spaceId: opened.spaceId,
      page: "p2",
      agentKey: "host-test/hc:t1",
    });
    assert.equal(closedBg.ok, true);
    const bgCloseEv = [...events]
      .reverse()
      .find((e) => e.kind === "portal_event" && e.action === "updated" && e.item.id === portalId);
    assert.ok(
      bgCloseEv && bgCloseEv.kind === "portal_event",
      "Closing background tab p2 must trigger structuralChanged and emit portal_event updated with shrunk aiBrowserPages",
    );
    const bgCloseItem = bgCloseEv.item as PortalItemWithPages;
    assert.deepEqual(
      bgCloseItem.aiBrowserPages?.map((p) => ({ label: p.label, active: p.active })),
      [{ label: "p1", active: true }],
    );
  } finally {
    engine.shutdown();
    pm.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. PortalManager.onSpaceChanged Updates existing.agentKey on Agent Takeover
// ---------------------------------------------------------------------------

test("SLICE-A-03: PortalManager.onSpaceChanged updates existing.agentKey when a new non-empty agentKey takes over", () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-portal-agentkey-"));
  const events: PortalStreamEvent[] = [];
  const pm = createHermeticPortalManager(dir, events);

  let capturedHooks: AiBrowserEngineHooks = {};
  const fakeEngine = {
    setHooks: (hooks: AiBrowserEngineHooks) => {
      capturedHooks = hooks;
    },
    setSpacePortalId: () => {},
    getActiveSession: () => null,
  };

  try {
    pm.bindAiBrowserEngine(fakeEngine as unknown as AiBrowserEngineType);
    assert.equal(typeof capturedHooks.onSpaceChanged, "function");

    const fakeSess = new MinimalFakeSession("ptl-aib-ai-take", "tgt-take-1", "https://example.com/shared") as unknown as CdpSession;
    const baseSpace: BrowserSpaceSummary = {
      id: "ai-take",
      name: "Shared Task Space",
      kind: "ai",
      ownership: "agentWorking",
      statusText: "AI 操作中",
      activePage: "p1",
      networkCount: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      pages: [{ label: "p1", title: "Shared", url: "https://example.com/shared", active: true }],
    };

    // Initial open attributed to agent-alpha.
    capturedHooks.onSpaceChanged!(baseSpace, fakeSess, "host-test/hc:agent-alpha");
    const initial = pm.listPortals().find((i) => i.id === "ptl-aib-ai-take");
    assert.equal(initial?.agentKey, "host-test/hc:agent-alpha");

    // Agent beta takes over the space -> existing.agentKey MUST update to agent-beta!
    events.length = 0;
    capturedHooks.onSpaceChanged!(
      { ...baseSpace, statusText: "Agent B 接续操作", updatedAt: 1_700_000_001_000 },
      fakeSess,
      "host-test/hc:agent-beta",
    );
    const afterTakeover = pm.listPortals().find((i) => i.id === "ptl-aib-ai-take");
    assert.equal(
      afterTakeover?.agentKey,
      "host-test/hc:agent-beta",
      `onSpaceChanged must update existing.agentKey when a new non-empty agentKey takes over (got ${JSON.stringify(afterTakeover?.agentKey)})`,
    );

    // Unattributed update (agentKey = undefined) must preserve existing agentKey.
    capturedHooks.onSpaceChanged!(
      { ...baseSpace, statusText: "状态刷新", updatedAt: 1_700_000_002_000 },
      fakeSess,
      undefined,
    );
    const afterUnattributed = pm.listPortals().find((i) => i.id === "ptl-aib-ai-take");
    assert.equal(
      afterUnattributed?.agentKey,
      "host-test/hc:agent-beta",
      "Empty/undefined agentKey must not wipe existing attribution",
    );
  } finally {
    pm.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. B-HOSTD-04: PortalManager.pruneItems() Cleans Auxiliary Maps on Eviction
// ---------------------------------------------------------------------------

test("B-HOSTD-04: PortalManager.pruneItems() cleans aiBrowserSessionByPortal, aiBrowserNetEmitAt, autoWindowMeta, inputMoveInFlight, and inputMoveQueued on eviction", () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-portal-prune-"));
  const events: PortalStreamEvent[] = [];
  const pm = createHermeticPortalManager(dir, events);

  let capturedHooks: AiBrowserEngineHooks = {};
  const fakeEngine = {
    setHooks: (hooks: AiBrowserEngineHooks) => {
      capturedHooks = hooks;
    },
    setSpacePortalId: () => {},
    getActiveSession: () => null,
  };

  try {
    pm.bindAiBrowserEngine(fakeEngine as unknown as AiBrowserEngineType);
    const makeSpace = (idx: number): BrowserSpaceSummary => ({
      id: `prune-${idx}`,
      name: `Space ${idx}`,
      kind: "ai",
      ownership: "agentWorking",
      activePage: "p1",
      networkCount: 0,
      createdAt: 1_700_000_000_000 + idx,
      updatedAt: 1_700_000_000_000 + idx,
      pages: [{ label: "p1", title: `Page ${idx}`, url: `https://example.com/s/${idx}`, active: true }],
    });

    const firstId = "ptl-aib-prune-0";
    const firstSess = new MinimalFakeSession(firstId, "tgt-prune-0", "https://example.com/s/0") as unknown as CdpSession;
    capturedHooks.onSpaceChanged!(makeSpace(0), firstSess, "host-test/hc:t0");

    // Populate all 5 auxiliary portal maps for the oldest item before triggering eviction.
    const internals = pm as unknown as {
      items: Map<string, PortalItem>;
      aiBrowserSessionByPortal: Map<string, CdpSession | null>;
      aiBrowserNetEmitAt: Map<string, number>;
      autoWindowMeta: Map<string, { portalId: string; windowId: string; openedAt: number; missCount: number }>;
      inputMoveInFlight: Set<string>;
      inputMoveQueued: Map<string, PortalInputAction>;
    };

    internals.aiBrowserNetEmitAt.set(firstId, Date.now());
    internals.autoWindowMeta.set(firstId, {
      portalId: firstId,
      windowId: "win-prune-0",
      openedAt: Date.now(),
      missCount: 0,
    });
    internals.inputMoveInFlight.add(firstId);
    internals.inputMoveQueued.set(firstId, { type: "pointer", action: "move", nx: 0.5, ny: 0.5 });

    assert.equal(internals.aiBrowserSessionByPortal.has(firstId), true);
    assert.equal(internals.aiBrowserNetEmitAt.has(firstId), true);
    assert.equal(internals.autoWindowMeta.has(firstId), true);
    assert.equal(internals.inputMoveInFlight.has(firstId), true);
    assert.equal(internals.inputMoveQueued.has(firstId), true);

    // Insert 40 more AI browser spaces (> MAX_PORTAL_ITEMS = 40) so pruneItems() evicts firstId.
    for (let i = 1; i <= 40; i += 1) {
      const s = new MinimalFakeSession(`ptl-aib-prune-${i}`, `tgt-prune-${i}`, `https://example.com/s/${i}`) as unknown as CdpSession;
      capturedHooks.onSpaceChanged!(makeSpace(i), s, `host-test/hc:t${i}`);
    }

    assert.equal(internals.items.has(firstId), false, "Precondition: oldest portal must be evicted by pruneItems()");
    assert.equal(
      internals.aiBrowserSessionByPortal.has(firstId),
      false,
      "pruneItems() must delete evicted portal from aiBrowserSessionByPortal",
    );
    assert.equal(
      internals.aiBrowserNetEmitAt.has(firstId),
      false,
      "pruneItems() must delete evicted portal from aiBrowserNetEmitAt",
    );
    assert.equal(
      internals.autoWindowMeta.has(firstId),
      false,
      "pruneItems() must delete evicted portal from autoWindowMeta",
    );
    assert.equal(
      internals.inputMoveInFlight.has(firstId),
      false,
      "pruneItems() must delete evicted portal from inputMoveInFlight",
    );
    assert.equal(
      internals.inputMoveQueued.has(firstId),
      false,
      "pruneItems() must delete evicted portal from inputMoveQueued",
    );
  } finally {
    pm.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
