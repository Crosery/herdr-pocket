/**
 * Failing-First Hostd AiBrowserEngine Concurrency, Race, Lifecycle & Doctor Tests.
 *
 * Covers:
 *   - Dogfood #3 (zero-conflict contract per #230): `dispatchPortalInput({ type: "viewport" })`
 *     during `sp.ownership === "agentWorking"` preserves AI layout (zero immediate
 *     `sess.dispatchInput`) while queuing `pendingViewport` and flushing it onto the active
 *     session immediately on `takeover`, `handoff`, and human click auto-takeover.
 *   - Dogfood #4: `browser.act({ op: "eval", readOnly: true, expression })` runs non-blocking
 *     without queuing behind `withPageWriteLock` when a slow write op holds the lock.
 *   - B-HOSTD-03a: non-human `op === "wait"` does NOT hold `withPageWriteLock` blocking
 *     concurrent page operations or close.
 *   - B-HOSTD-03b: `op === "upload"` with `@e1` ref resolves via `resolveSelector` instead
 *     of failing on raw `DOM.querySelector("@e1")`.
 *   - B-HOSTD-03c: `teardownSpace` immediately rejects active `popupWaiters`.
 *   - B-HOSTD-03d: `handleTargetDestroyed` removes zombie 0-page space, clears stale
 *     `lastPreviewDataUrl`, and emits `onSpaceClosed`.
 *   - Dogfood #5: `runBrowserDoctor` preserves `st.chromePath = "herdr-pocket-cef (158.0.6)"`
 *     and reports standalone CEF 158 as the active engine.
 *
 * Paired repository-level bug ledger:
 *   `tests/bugs/hostd-browser-dogfood-bugs.md`
 *
 * Run standalone or via hostd test suite:
 *   node --test apps/hostd/test/ai-browser-engine-races.test.ts
 *   pnpm --filter @herdr-pocket/hostd test
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  BrowserCursorOverlay,
  PortalFramePayload,
  PortalInputAction,
  RpcMethods,
} from "@herdr-pocket/protocol";
import type { CdpBrowserPool, PopupTargetInfo } from "../src/portal/cdpBrowser.ts";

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

const { WebSocketServer } = await import("ws");
const { AiBrowserEngine } = await import("../src/aiBrowserEngine.ts");
const { runBrowserDoctor, shutdownBrowserPluginCdp } = await import("../src/browserPlugin.ts");
const { CdpSession } = await import("../src/portal/cdpBrowser.ts");

const TINY_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]).toString(
  "base64",
);

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

// ---------------------------------------------------------------------------
// Controllable Hermetic Fake CDP Session & Pool
// ---------------------------------------------------------------------------

class RaceFakeSession {
  readonly portalId: string;
  readonly targetId: string;
  readonly browserContextId?: string;
  viewportW = 1280;
  viewportH = 820;
  viewportDpr = 1;
  url: string;
  title: string;
  canGoBack = false;
  canGoForward = false;
  closed = false;
  latestFrame: PortalFramePayload | null = null;
  cursorOverlay: BrowserCursorOverlay | null = null;
  calls: Array<{ method: string; args: unknown[] }> = [];
  evalHandler: ((expr: string) => Promise<unknown> | unknown) | null = null;
  private netListeners = new Set<() => void>();

  constructor(portalId: string, targetId: string, url: string, browserContextId?: string) {
    this.portalId = portalId;
    this.targetId = targetId;
    this.url = url;
    this.title = `Page:${url}`;
    this.browserContextId = browserContextId;
  }

  onNetworkChange(cb: () => void): () => void {
    this.netListeners.add(cb);
    return () => this.netListeners.delete(cb);
  }

  getLatestFrame(): PortalFramePayload | null {
    return this.latestFrame;
  }

  getDialog() {
    return null;
  }

  setCursorOverlay(cursor: BrowserCursorOverlay | null): void {
    this.cursorOverlay = cursor;
  }

  getCursorOverlay(): BrowserCursorOverlay | null {
    return this.cursorOverlay;
  }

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

  async captureOnce(): Promise<PortalFramePayload | null> {
    return this.latestFrame;
  }

  async setViewport(width: number, height: number, dpr = 1): Promise<void> {
    this.calls.push({ method: "setViewport", args: [width, height, dpr] });
    this.viewportW = width;
    this.viewportH = height;
    this.viewportDpr = dpr;
  }

  async evalJson<T = unknown>(expr: string): Promise<T> {
    this.calls.push({ method: "evalJson", args: [expr] });
    if (this.evalHandler) {
      return (await this.evalHandler(expr)) as T;
    }
    return 0 as T;
  }

  async dispatchInput(input: PortalInputAction): Promise<{ url?: string; title?: string }> {
    this.calls.push({ method: "dispatchInput", args: [input] });
    if (input.type === "viewport") {
      this.viewportW = input.width;
      this.viewportH = input.height;
      this.viewportDpr = input.dpr ?? 1;
    }
    return { url: this.url, title: this.title };
  }

  close(): void {
    this.closed = true;
    this.netListeners.clear();
  }
}

class RaceFakePool {
  sessions = new Map<string, RaceFakeSession>();
  binaryBin: string | null = "/fake/chrome-headless-shell";
  private nextTargetSeq = 1;
  private popupListeners = new Set<(info: PopupTargetInfo) => void>();
  private destroyedListeners = new Set<(targetId: string) => void>();

  onPopupCreated(cb: (info: PopupTargetInfo) => void): () => void {
    this.popupListeners.add(cb);
    return () => this.popupListeners.delete(cb);
  }

  onTargetDestroyed(cb: (targetId: string) => void): () => void {
    this.destroyedListeners.add(cb);
    return () => this.destroyedListeners.delete(cb);
  }

  emitTargetDestroyed(targetId: string): void {
    for (const [portalId, sess] of [...this.sessions.entries()]) {
      if (sess.targetId === targetId) {
        sess.close();
        this.sessions.delete(portalId);
      }
    }
    for (const cb of [...this.destroyedListeners]) {
      cb(targetId);
    }
  }

  async resolveBinaryInfo() {
    return {
      bin: this.binaryBin,
      isHeadlessShell: Boolean(this.binaryBin && /headless[_-]?shell/i.test(this.binaryBin)),
      profileDir: "/fake/profile",
    };
  }

  get(portalId: string): RaceFakeSession | undefined {
    const s = this.sessions.get(portalId);
    return s && !s.closed ? s : undefined;
  }

  async open(
    portalId: string,
    url: string,
    opts?: { browserContextId?: string; spaceId?: string },
  ): Promise<{ url: string; title: string; targetId: string }> {
    const existing = this.get(portalId);
    if (existing) {
      return { url: existing.url, title: existing.title, targetId: existing.targetId };
    }
    const targetId = `tgt-race-${this.nextTargetSeq++}`;
    const sess = new RaceFakeSession(portalId, targetId, url, opts?.browserContextId);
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

// ---------------------------------------------------------------------------
// 1. Dogfood #3: Pending Viewport Queued During agentWorking & Flushed on Exit
// ---------------------------------------------------------------------------

test("DOGFOOD-003 (Engine): dispatchPortalInput queues viewport resize during agentWorking and flushes on takeover, handoff, and human auto-takeover", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-vp-queue-"));
  const pool = new RaceFakePool();
  let changeEvents = 0;
  const engine = new AiBrowserEngine({
    pool: pool as unknown as CdpBrowserPool,
    profileRoot: join(dir, "profile"),
    hooks: {
      onSpaceChanged: () => {
        changeEvents += 1;
      },
    },
  });

  try {
    // Scenario A: takeover flushes latest queued viewport (1953x1314)
    const openA = await engine.act({
      op: "open",
      url: "https://example.com/vp-a",
      agentKey: "agent-vp",
      explicitCreate: true,
    });
    assert.equal(openA.ok, true);
    const sessA = engine.getActiveSession(openA.spaceId, "p1") as unknown as RaceFakeSession;
    const eventsBeforeResizeA = changeEvents;

    await engine.dispatchPortalInput(openA.spaceId, { type: "viewport", width: 1400, height: 900, dpr: 1 });
    await engine.dispatchPortalInput(openA.spaceId, { type: "viewport", width: 1953, height: 1314, dpr: 1 });

    // Protected-test invariant (#230 / aiBrowserEngine.test.ts:1753-1760):
    // must NOT call sess.dispatchInput while ownership === "agentWorking".
    assert.equal(
      sessA.calls.some((c) => c.method === "dispatchInput" && (c.args[0] as { type?: string })?.type === "viewport"),
      false,
      "Must preserve agentWorking layout stability (no immediate sess.dispatchInput during agentWorking)",
    );
    assert.equal(changeEvents, eventsBeforeResizeA, "Queued viewport resize must not spam onSpaceChanged");

    await engine.act({ op: "takeover", actor: "user", spaceId: openA.spaceId });
    await waitMs(15);
    assert.equal(
      sessA.viewportW,
      1953,
      `op=takeover must flush queued pendingViewport width=1953 onto active session instead of staying stuck at ${sessA.viewportW}`,
    );
    assert.equal(
      sessA.viewportH,
      1314,
      `op=takeover must flush queued pendingViewport height=1314 onto active session instead of staying stuck at ${sessA.viewportH}`,
    );

    // Scenario B: handoff flushes queued viewport
    const openB = await engine.act({
      op: "open",
      url: "https://example.com/vp-b",
      agentKey: "agent-vp",
      explicitCreate: true,
    });
    const sessB = engine.getActiveSession(openB.spaceId, "p1") as unknown as RaceFakeSession;
    await engine.dispatchPortalInput(openB.spaceId, { type: "viewport", width: 1953, height: 1314, dpr: 1 });
    await engine.act({
      op: "handoff",
      actor: "agent",
      agentKey: "agent-vp",
      spaceId: openB.spaceId,
      reason: "需要用户确认",
    });
    await waitMs(15);
    assert.equal(sessB.viewportW, 1953, "op=handoff must flush queued pendingViewport width=1953");
    assert.equal(sessB.viewportH, 1314, "op=handoff must flush queued pendingViewport height=1314");

    // Scenario C: human active click auto-takeover flushes queued viewport with zero extra spaceChanged storm
    const openC = await engine.act({
      op: "open",
      url: "https://example.com/vp-c",
      agentKey: "agent-vp",
      explicitCreate: true,
    });
    const sessC = engine.getActiveSession(openC.spaceId, "p1") as unknown as RaceFakeSession;
    await engine.dispatchPortalInput(openC.spaceId, { type: "viewport", width: 1953, height: 1314, dpr: 1 });
    const eventsBeforeClickC = changeEvents;
    await engine.dispatchPortalInput(openC.spaceId, {
      type: "pointer",
      action: "down",
      nx: 0.5,
      ny: 0.5,
      button: "left",
    });
    await waitMs(15);
    assert.equal(changeEvents, eventsBeforeClickC + 1, "Auto-takeover + pendingViewport flush must emit exactly 1 spaceChanged");
    assert.equal(sessC.viewportW, 1953, "Human click auto-takeover must flush queued pendingViewport width=1953");
    assert.equal(sessC.viewportH, 1314, "Human click auto-takeover must flush queued pendingViewport height=1314");
  } finally {
    engine.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Dogfood #4: Read-Only Eval Probe Non-Blocking
// ---------------------------------------------------------------------------

test("DOGFOOD-004: browser.act({ op: 'eval', readOnly: true }) never blocks behind withPageWriteLock while preserving TAKEN_OVER for mutating eval", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-readonly-eval-"));
  const pool = new RaceFakePool();
  const engine = new AiBrowserEngine({
    pool: pool as unknown as CdpBrowserPool,
    profileRoot: join(dir, "profile"),
  });

  let releaseSlowWrite!: () => void;
  const slowWriteGate = new Promise<void>((resolve) => {
    releaseSlowWrite = resolve;
  });
  let slowWriteEntered = false;

  try {
    const opened = await engine.act({
      op: "open",
      url: "https://example.com/annotate",
      agentKey: "agent-ro",
      explicitCreate: true,
    });
    const spaceId = opened.spaceId;
    const sess = engine.getActiveSession(spaceId, "p1") as unknown as RaceFakeSession;

    sess.evalHandler = async (expr: string) => {
      if (expr === "SLOW_WRITE_OP") {
        slowWriteEntered = true;
        await slowWriteGate;
        return "write-done";
      }
      if (expr.startsWith("HOVER_PROBE_")) {
        return { tag: "button", probe: expr };
      }
      return 0;
    };

    // Hold withPageWriteLock via a slow mutating eval op.
    const slowWritePromise = engine.act({
      op: "eval",
      actor: "user",
      spaceId,
      expression: "SLOW_WRITE_OP",
    });

    for (let i = 0; i < 40 && !slowWriteEntered; i += 1) {
      await waitMs(5);
    }
    assert.equal(slowWriteEntered, true, "Precondition: slow write op must hold withPageWriteLock");

    // Fire 5 concurrent read-only eval probes while the slow write holds withPageWriteLock.
    const probePromises = Array.from({ length: 5 }, (_, idx) =>
      engine.act({
        op: "eval",
        actor: "user",
        spaceId,
        readOnly: true,
        expression: `HOVER_PROBE_${idx}`,
      } as RpcMethods["browser.act"]["params"] & { readOnly?: boolean }),
    );

    const raceOutcome = await Promise.race([
      Promise.all(probePromises).then((results) => ({ kind: "completed" as const, results })),
      waitMs(250).then(() => ({ kind: "blocked" as const })),
    ]);

    assert.equal(
      raceOutcome.kind,
      "completed",
      "browser.act({ op: 'eval', readOnly: true }) must bypass withPageWriteLock instead of stalling behind slow writes",
    );
    if (raceOutcome.kind === "completed") {
      assert.equal(raceOutcome.results.length, 5);
      for (let i = 0; i < 5; i += 1) {
        assert.equal(raceOutcome.results[i]?.ok, true);
        assert.deepEqual(raceOutcome.results[i]?.value, { tag: "button", probe: `HOVER_PROBE_${i}` });
      }
    }

    releaseSlowWrite();
    const slowRes = await slowWritePromise;
    assert.equal(slowRes.ok, true);

    // Security invariant: normal mutating op="eval" WITHOUT readOnly:true from agent still enforces TAKEN_OVER.
    await engine.act({ op: "takeover", actor: "user", spaceId });
    const frozenEval = await engine.act({
      op: "eval",
      agentKey: "agent-ro",
      spaceId,
      expression: "1 + 1",
    });
    assert.equal(frozenEval.ok, false);
    assert.equal(frozenEval.code, "TAKEN_OVER");
  } finally {
    releaseSlowWrite();
    engine.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. B-HOSTD-03a: Non-Human op === "wait" Must Not Hold withPageWriteLock
// ---------------------------------------------------------------------------

test("B-HOSTD-03a: non-human op='wait' does not hold withPageWriteLock blocking concurrent page eval/close", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-wait-lock-"));
  const pool = new RaceFakePool();
  const engine = new AiBrowserEngine({
    pool: pool as unknown as CdpBrowserPool,
    profileRoot: join(dir, "profile"),
  });

  let allowWaitToFinish = false;
  let waitPolled = false;

  try {
    const opened = await engine.act({
      op: "open",
      url: "https://example.com/wait-test",
      agentKey: "agent-wait",
      explicitCreate: true,
    });
    const spaceId = opened.spaceId;
    const sess = engine.getActiveSession(spaceId, "p1") as unknown as RaceFakeSession;

    sess.evalHandler = async (expr: string) => {
      if (expr === "WAIT_PREDICATE") {
        waitPolled = true;
        return allowWaitToFinish;
      }
      if (expr === "CONCURRENT_OP") {
        return "unblocked";
      }
      return 0;
    };

    const waitPromise = engine.act({
      op: "wait",
      waitKind: "function",
      spaceId,
      agentKey: "agent-wait",
      expression: "WAIT_PREDICATE",
      timeoutMs: 4_000,
    });

    for (let i = 0; i < 40 && !waitPolled; i += 1) {
      await waitMs(5);
    }
    assert.equal(waitPolled, true, "Precondition: op=wait(function) must be actively polling");

    // Concurrent op requiring withPageWriteLock must NOT stall behind op="wait".
    const concurrentPromise = engine.act({
      op: "eval",
      actor: "user",
      spaceId,
      expression: "CONCURRENT_OP",
    });

    const outcome = await Promise.race([
      concurrentPromise.then((res) => ({ kind: "completed" as const, res })),
      waitMs(300).then(() => ({ kind: "blocked" as const })),
    ]);

    assert.equal(
      outcome.kind,
      "completed",
      "Non-human op='wait' must NOT hold withPageWriteLock for its wait timeout and starve concurrent ops/close",
    );
    if (outcome.kind === "completed") {
      assert.equal(outcome.res.ok, true);
      assert.equal(outcome.res.value, "unblocked");
    }

    allowWaitToFinish = true;
    await waitPromise.catch(() => {});
  } finally {
    allowWaitToFinish = true;
    engine.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. B-HOSTD-03b: op === "upload" Resolves @e1 Ref via resolveSelector
// ---------------------------------------------------------------------------

test("B-HOSTD-03b: op='upload' resolves @e1 snapshot ref via resolveSelector instead of failing on raw DOM.querySelector('@e1')", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-upload-ref-"));
  const sampleFile = join(dir, "upload-sample.txt");
  writeFileSync(sampleFile, "hello-upload", "utf8");

  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const addr = wss.address();
  if (!addr || typeof addr === "string") throw new Error("Expected numeric port");

  let sawResolveSelector = false;
  let sawRawAtRefQuerySelector = false;
  const setFileCalls: Array<Record<string, unknown>> = [];

  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      let msg: { id?: number; method?: string; params?: Record<string, unknown> };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
      const id = msg.id;
      const method = msg.method;
      const params = msg.params ?? {};

      if (method === "Page.getNavigationHistory") {
        ws.send(
          JSON.stringify({
            id,
            result: { currentIndex: 0, entries: [{ id: 1, url: "https://example.com/upload", title: "Upload Form" }] },
          }),
        );
        return;
      }
      if (method === "Page.captureScreenshot") {
        ws.send(JSON.stringify({ id, result: { data: TINY_JPEG_B64 } }));
        return;
      }
      if (method === "Runtime.evaluate") {
        const expr = String(params.expression ?? "");
        if (expr.includes(".snapshot(")) {
          ws.send(
            JSON.stringify({
              id,
              result: {
                result: {
                  type: "object",
                  value: {
                    url: "https://example.com/upload",
                    title: "Upload Form",
                    authGate: null,
                    text: 'Title: Upload Form\nURL: https://example.com/upload\n@e1 [file] "Choose file" [100,100]',
                    lines: [
                      "Title: Upload Form",
                      "URL: https://example.com/upload",
                      '@e1 [file] "Choose file" [100,100]',
                    ],
                    viewportW: 1280,
                    viewportH: 820,
                  },
                },
              },
            }),
          );
          return;
        }
        if (expr.includes("resolveSelector") && expr.includes("@e1")) {
          sawResolveSelector = true;
          if (params.returnByValue === true) {
            ws.send(
              JSON.stringify({
                id,
                result: { result: { type: "string", value: "[data-hp-upload-target='e1']" } },
              }),
            );
          } else {
            ws.send(
              JSON.stringify({
                id,
                result: { result: { type: "object", subtype: "node", objectId: "obj-file-e1" } },
              }),
            );
          }
          return;
        }
        ws.send(JSON.stringify({ id, result: { result: { type: "undefined" } } }));
        return;
      }
      if (method === "DOM.getDocument") {
        ws.send(JSON.stringify({ id, result: { root: { nodeId: 1 } } }));
        return;
      }
      if (method === "DOM.querySelector") {
        const sel = String(params.selector ?? "");
        if (sel.startsWith("@")) {
          sawRawAtRefQuerySelector = true;
          ws.send(JSON.stringify({ id, error: { code: -32000, message: `'${sel}' is not a valid selector.` } }));
          return;
        }
        ws.send(JSON.stringify({ id, result: { nodeId: 42 } }));
        return;
      }
      if (method === "DOM.requestNode") {
        ws.send(JSON.stringify({ id, result: { nodeId: 42 } }));
        return;
      }
      if (method === "DOM.describeNode") {
        ws.send(JSON.stringify({ id, result: { node: { nodeId: 42, backendNodeId: 77 } } }));
        return;
      }
      if (method === "DOM.setFileInputFiles") {
        setFileCalls.push(params);
        ws.send(JSON.stringify({ id, result: {} }));
        return;
      }
      ws.send(JSON.stringify({ id, result: {} }));
    });
  });

  const wsUrl = `ws://127.0.0.1:${addr.port}/devtools/page/upload-1`;
  const realSessions = new Map<string, InstanceType<typeof CdpSession>>();
  const realBackingPool = {
    onPopupCreated: () => () => {},
    onTargetDestroyed: () => () => {},
    resolveBinaryInfo: async () => ({ bin: "/fake/chrome", isHeadlessShell: true, profileDir: dir }),
    get: (portalId: string) => {
      const s = realSessions.get(portalId);
      return s && !s.closed ? s : undefined;
    },
    open: async (portalId: string, url: string) => {
      const s = new CdpSession(portalId, "tgt-upload-1", url);
      await s.connect(wsUrl, { skipInitialNavigate: true });
      realSessions.set(portalId, s);
      return { url: s.url, title: s.title, targetId: s.targetId };
    },
    close: (portalId: string) => {
      const s = realSessions.get(portalId);
      if (s) {
        s.close();
        realSessions.delete(portalId);
      }
    },
    closeAll: () => {
      for (const s of realSessions.values()) s.close();
      realSessions.clear();
    },
    shutdown: () => {
      for (const s of realSessions.values()) s.close();
      realSessions.clear();
    },
  };

  const engine = new AiBrowserEngine({
    pool: realBackingPool as unknown as CdpBrowserPool,
    profileRoot: join(dir, "profile"),
  });

  try {
    const opened = await engine.act({
      op: "open",
      url: "https://example.com/upload",
      agentKey: "agent-upload",
      explicitCreate: true,
    });
    const snap = await engine.act({
      op: "snapshot",
      spaceId: opened.spaceId,
      agentKey: "agent-upload",
    });
    assert.equal(snap.ok, true);
    assert.ok(snap.snapshotId);

    let uploadErr: unknown = null;
    let uploadRes: Awaited<ReturnType<typeof engine.act>> | null = null;
    try {
      uploadRes = await engine.act({
        op: "upload",
        spaceId: opened.spaceId,
        agentKey: "agent-upload",
        target: "@e1",
        snapshotId: snap.snapshotId,
        files: [sampleFile],
      });
    } catch (err) {
      uploadErr = err;
    }

    assert.equal(
      uploadErr,
      null,
      `op='upload' with '@e1' ref must resolve via resolveSelector instead of failing on raw DOM.querySelector('@e1') (error=${uploadErr instanceof Error ? uploadErr.message : String(uploadErr)})`,
    );
    assert.equal(uploadRes?.ok, true, "op='upload' with '@e1' must succeed");
    assert.equal(sawResolveSelector, true, "op='upload' with '@e1' must invoke __hpCdpHelper.resolveSelector");
    assert.equal(sawRawAtRefQuerySelector, false, "op='upload' must NEVER pass raw '@e1' directly to DOM.querySelector");
    assert.equal(setFileCalls.length, 1, "Expected exactly one DOM.setFileInputFiles CDP call");
    assert.deepEqual(setFileCalls[0]?.files, [sampleFile]);
  } finally {
    engine.shutdown();
    for (const c of wss.clients) {
      try {
        c.terminate();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. B-HOSTD-03c: teardownSpace Immediately Rejects Active popupWaiters
// ---------------------------------------------------------------------------

test("B-HOSTD-03c: teardownSpace immediately rejects active waitForPopup promises instead of hanging until timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-popup-teardown-"));
  const pool = new RaceFakePool();
  const engine = new AiBrowserEngine({
    pool: pool as unknown as CdpBrowserPool,
    profileRoot: join(dir, "profile"),
  });

  try {
    const opened = await engine.act({
      op: "open",
      url: "https://example.com/popups",
      agentKey: "agent-pop",
      explicitCreate: true,
    });
    const spaceId = opened.spaceId;

    const popupPromise = engine.waitForPopup(spaceId, 30_000);
    await waitMs(15);

    const closed = await engine.act({ op: "finish", actor: "user", spaceId });
    assert.equal(closed.ok, true);

    const outcome = await Promise.race([
      popupPromise.then(
        () => ({ kind: "resolved" as const }),
        (err: unknown) => ({ kind: "rejected" as const, err }),
      ),
      waitMs(300).then(() => ({ kind: "hung" as const })),
    ]);

    assert.equal(
      outcome.kind,
      "rejected",
      `teardownSpace must reject active popupWaiters immediately on space teardown (got ${outcome.kind})`,
    );
  } finally {
    engine.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. B-HOSTD-03d: handleTargetDestroyed Removes Zombie 0-Page Space & Clears Preview
// ---------------------------------------------------------------------------

test("B-HOSTD-03d: handleTargetDestroyed removes zombie 0-page space, clears lastPreviewDataUrl, and emits onSpaceClosed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-target-destroy-"));
  const pool = new RaceFakePool();
  const closedSpaceIds: string[] = [];
  const engine = new AiBrowserEngine({
    pool: pool as unknown as CdpBrowserPool,
    profileRoot: join(dir, "profile"),
    hooks: {
      onSpaceClosed: (spaceId) => {
        closedSpaceIds.push(spaceId);
      },
    },
  });

  try {
    // 1. Single-page space: destroying its sole target tears down the space cleanly.
    const openSingle = await engine.act({
      op: "open",
      url: "https://example.com/sole-tab",
      agentKey: "agent-destroy",
      explicitCreate: true,
    });
    const singleId = openSingle.spaceId;
    const singleSess = engine.getActiveSession(singleId, "p1") as unknown as RaceFakeSession;
    singleSess.latestFrame = {
      portalId: singleSess.portalId,
      seq: 1,
      mime: "image/jpeg",
      data: TINY_JPEG_B64,
      width: 1280,
      height: 820,
      at: Date.now(),
    };

    const beforeStatus = await engine.getStatus({ includePreviews: true });
    const beforeSpace = beforeStatus.spaces.find((s) => s.id === singleId);
    assert.ok(beforeSpace?.previewDataUrl, "Precondition: space must hold cached previewDataUrl");

    pool.emitTargetDestroyed(singleSess.targetId);

    assert.equal(
      closedSpaceIds.includes(singleId),
      true,
      `handleTargetDestroyed must emit onSpaceClosed(${singleId}) when the last page in a space closes`,
    );
    const afterStatus = await engine.getStatus({ includePreviews: true });
    assert.equal(
      afterStatus.spaces.find((s) => s.id === singleId),
      undefined,
      "handleTargetDestroyed must remove the zombie 0-page space instead of retaining it with stale previewDataUrl",
    );

    // 2. Multi-page space: destroying the active page keeps the remaining page alive but clears stale previewDataUrl.
    const openMulti = await engine.act({
      op: "open",
      url: "https://example.com/multi-1",
      agentKey: "agent-destroy",
      explicitCreate: true,
    });
    const multiId = openMulti.spaceId;
    await engine.act({
      op: "tabs",
      tabAction: "open",
      spaceId: multiId,
      url: "https://example.com/multi-2",
      agentKey: "agent-destroy",
    });
    const sessP2 = engine.getActiveSession(multiId, "p2") as unknown as RaceFakeSession;
    sessP2.latestFrame = {
      portalId: sessP2.portalId,
      seq: 2,
      mime: "image/jpeg",
      data: TINY_JPEG_B64,
      width: 1280,
      height: 820,
      at: Date.now(),
    };
    const multiBefore = (await engine.getStatus({ includePreviews: true })).spaces.find((s) => s.id === multiId);
    assert.ok(multiBefore?.previewDataUrl, "Precondition: multi-page space has cached previewDataUrl from p2");

    pool.emitTargetDestroyed(sessP2.targetId);

    assert.equal(closedSpaceIds.includes(multiId), false, "Multi-page space with remaining p1 must stay open");
    const multiAfter = (await engine.getStatus({ includePreviews: true })).spaces.find((s) => s.id === multiId);
    assert.ok(multiAfter, "Remaining p1 must keep multi-page space alive");
    assert.equal(multiAfter.activePage, "p1");
    assert.equal(
      multiAfter.previewDataUrl,
      undefined,
      "Destroying the active page must clear stale lastPreviewDataUrl so the closed tab preview is not served for p1",
    );
  } finally {
    engine.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Dogfood #5: runBrowserDoctor Reports Standalone CEF 158 as Active Engine
// ---------------------------------------------------------------------------

test("DOGFOOD-005: runBrowserDoctor preserves st.chromePath='herdr-pocket-cef (158.0.6)' from /v1/browser/status and reports standalone CEF 158", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-doctor-cef-"));
  const bridgePath = join(dir, "hostd-browser.json");
  const token = "doctor-cef-test-token";

  const srv = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === "GET" && req.url === "/v1/browser/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          enabled: true,
          backend: "cdp",
          chromePath: "herdr-pocket-cef (158.0.6)",
          resident: true,
          platform: process.platform,
          spaces: [
            {
              id: "ai-cef-1",
              name: "CEF Space",
              kind: "ai",
              ownership: "user",
              activePage: "p1",
              pages: [{ label: "p1", title: "Demo", url: "https://example.com", active: true }],
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const pool = new RaceFakePool();
  pool.binaryBin = "herdr-pocket-cef (158.0.6)";
  const fakeEngine = new AiBrowserEngine({
    pool: pool as unknown as CdpBrowserPool,
    profileRoot: join(dir, "profile"),
  });

  try {
    const port = (srv.address() as AddressInfo).port;
    writeFileSync(bridgePath, JSON.stringify({ port, token, kind: "hostd" }), "utf8");

    // 1. Bridge path: reads /v1/browser/status reporting CEF 158.0.6
    const fromBridge = await runBrowserDoctor({ enabledOverride: true, bridgePath });
    assert.equal(fromBridge.enabled, true);
    assert.equal(fromBridge.resident, true);
    assert.equal(fromBridge.spacesCount, 1);
    assert.equal(
      fromBridge.chromePath,
      "herdr-pocket-cef (158.0.6)",
      `runBrowserDoctor must preserve st.chromePath from /v1/browser/status instead of discarding it (got ${JSON.stringify(fromBridge.chromePath)})`,
    );
    assert.match(
      fromBridge.note,
      /herdr-pocket-cef|CEF\s*158|158\.0\.6/i,
      `runBrowserDoctor note must report standalone CEF 158 as active engine (got ${JSON.stringify(fromBridge.note)})`,
    );

    // 2. Direct in-process engine path: engine.getStatus() reports CEF 158.0.6
    const fromEngine = await runBrowserDoctor({ enabledOverride: true, engine: fakeEngine, inHostd: true });
    assert.equal(
      fromEngine.chromePath,
      "herdr-pocket-cef (158.0.6)",
      `runBrowserDoctor(inHostd/engine) must also preserve CEF 158 chromePath (got ${JSON.stringify(fromEngine.chromePath)})`,
    );
    assert.match(fromEngine.note, /herdr-pocket-cef|CEF\s*158|158\.0\.6/i);
  } finally {
    fakeEngine.shutdown();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
    await shutdownBrowserPluginCdp();
  }
});
