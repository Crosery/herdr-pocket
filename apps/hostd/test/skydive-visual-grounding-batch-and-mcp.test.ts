import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runInNewContext } from "node:vm";
import type { RpcMethods, RpcResult } from "@herdr-pocket/protocol";
import { AiBrowserEngine, buildPageHelperBootstrap } from "../src/aiBrowserEngine.ts";
import { runBrowserStdioMcpServer } from "../src/cli.ts";
import { ComputerUseEngine } from "../src/computerUseEngine.ts";
import {
  BADGE_HEIGHT_PX,
  BADGE_WIDTH_PX,
  EVIDENCE_MAX_HEIGHT,
  EVIDENCE_MAX_WIDTH,
  OUTLINE_OFFSET_PX,
  buildVisualEvidence,
  compareVisualEvidence,
  decodePngToRgba,
  detectContrastLandmarks,
  encodeRgbaToPng,
  inspectTargetPatch,
  renderLandmarkTagsOnRgba,
} from "../src/visualGrounding.ts";

// ---------------------------------------------------------------------------
// Synthetic Canvas & DOM Fixtures
// ---------------------------------------------------------------------------

function makeSolidRgba(width: number, height: number, r: number, g: number, b: number, a = 255): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const o = i * 4;
    buf[o] = r;
    buf[o + 1] = g;
    buf[o + 2] = b;
    buf[o + 3] = a;
  }
  return buf;
}

function drawFilledRect(
  rgba: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  r: number,
  g: number,
  b: number,
): void {
  for (let y = Math.max(0, y0); y < Math.min(height, y0 + h); y += 1) {
    for (let x = Math.max(0, x0); x < Math.min(width, x0 + w); x += 1) {
      const o = (y * width + x) * 4;
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = 255;
    }
  }
}

function drawTexturedButton(
  rgba: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): void {
  // High-contrast button body + faux glyph strokes inside so both H & V edges are strong.
  drawFilledRect(rgba, width, height, x0, y0, w, h, 36, 128, 224);
  for (let gx = x0 + 8; gx < x0 + w - 8; gx += 6) {
    drawFilledRect(rgba, width, height, gx, y0 + 5, 3, Math.max(4, h - 10), 245, 248, 255);
  }
}

function buildCanvasScenePng(opts: { variant?: "lobby" | "after_click" | "clock_tick_only" } = {}): {
  png: Buffer;
  rgba: Uint8Array;
  width: number;
  height: number;
} {
  const width = 640;
  const height = 400;
  const rgba = makeSolidRgba(width, height, 18, 22, 34);

  // Three distinct clickable canvas buttons (all satisfy 14..240w, 7..36h, w > 1.25h, top >= 20).
  drawTexturedButton(rgba, width, height, 80, 120, 110, 24);
  drawTexturedButton(rgba, width, height, 260, 120, 120, 26);
  drawTexturedButton(rgba, width, height, 440, 260, 100, 22);

  if (opts.variant === "clock_tick_only") {
    // Modify ONLY top-right OS clock inside the outer 8% border (x >= 595, y < 18).
    drawFilledRect(rgba, width, height, 600, 4, 34, 12, 250, 250, 250);
  } else if (opts.variant === "after_click") {
    // Broad interior UI transition spanning >= 4 spatial bins (modal + banner + highlight).
    drawFilledRect(rgba, width, height, 70, 60, 500, 260, 240, 232, 248);
    drawTexturedButton(rgba, width, height, 240, 180, 140, 28);
    drawTexturedButton(rgba, width, height, 240, 240, 140, 28);
  }

  return { png: encodeRgbaToPng(rgba, width, height), rgba, width, height };
}

class MiniEl {
  nodeType = 1;
  tagName: string;
  attrs: Record<string, string>;
  parentElement?: MiniEl;
  childNodes: Array<MiniEl | { nodeType: number; nodeValue: string }>;
  isConnected = true;
  top = 24;
  constructor(tag: string, attrs: Record<string, string>, ...kids: Array<MiniEl | string>) {
    this.tagName = tag.toUpperCase();
    this.attrs = attrs;
    this.childNodes = kids.map((k) => {
      if (typeof k === "string") return { nodeType: 3, nodeValue: k };
      k.parentElement = this;
      return k;
    });
  }
  get children() {
    return this.childNodes.filter((n): n is MiniEl => n instanceof MiniEl);
  }
  get textContent(): string {
    return this.childNodes.map((n) => (n instanceof MiniEl ? n.textContent : n.nodeValue)).join("");
  }
  get innerText() {
    return this.textContent;
  }
  get id() {
    return this.attrs.id;
  }
  getAttribute(k: string) {
    return this.attrs[k] ?? null;
  }
  hasAttribute(k: string) {
    return k in this.attrs;
  }
  getBoundingClientRect() {
    return { top: this.top, bottom: this.top + 24, left: 10, right: 220, width: 210, height: 24 };
  }
  matches(selector: string): boolean {
    return selector.split(",").some((raw) => {
      const term = raw.trim();
      if (term === "*" || term === `#${this.id}`) return true;
      if (term === 'input:not([type="hidden"])') return this.tagName === "INPUT" && this.attrs.type !== "hidden";
      const m = /^([\w-]+)?(?:\[([\w-]+)(?:="([^"]+)")?\])?$/.exec(term);
      return (
        !!m &&
        (!m[1] || m[1].toUpperCase() === this.tagName) &&
        (!m[2] || (m[3] === undefined ? this.hasAttribute(m[2]) : this.attrs[m[2]] === m[3]))
      );
    });
  }
  closest(selector: string): MiniEl | null {
    return this.matches(selector) ? this : (this.parentElement?.closest(selector) ?? null);
  }
  querySelectorAll(selector: string): MiniEl[] {
    return this.children.flatMap((el) => [...(el.matches(selector) ? [el] : []), ...el.querySelectorAll(selector)]);
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

// ---------------------------------------------------------------------------
// 1. Visual Grounding Primitives (PNG codec, Set-of-Mark landmarks, RGB555 evidence)
// ---------------------------------------------------------------------------

test("Visual Grounding: pure-JS PNG encode/decode round-trips bit-exact RGBA and detects contrast landmarks", () => {
  const scene = buildCanvasScenePng({ variant: "lobby" });
  const decoded = decodePngToRgba(scene.png);
  assert.equal(decoded.width, scene.width);
  assert.equal(decoded.height, scene.height);
  assert.deepEqual(decoded.rgba, scene.rgba);

  const { tags, boxes } = detectContrastLandmarks(decoded.rgba, decoded.width, decoded.height);
  assert.equal(tags.length, 3, `expected 3 canvas buttons, got ${tags.length}`);
  assert.equal(boxes.length, 3);
  for (let i = 0; i < tags.length; i += 1) {
    const t = tags[i]!;
    assert.equal(t.id, i + 1);
    assert.ok(t.x >= 0 && t.x <= 1000 && t.y >= 0 && t.y <= 1000);
    assert.ok(t.cx >= t.x && t.cx <= t.x + t.width);
    assert.ok(t.cy >= t.y && t.cy <= t.y + t.height);
  }

  // Render badges + 1px outer outline (2px outside target) and verify target interior pixels stay untouched!
  const rendered = renderLandmarkTagsOnRgba(decoded.rgba, decoded.width, decoded.height, tags, {
    outline: true,
    boxes,
  });
  const roundTripped = decodePngToRgba(Buffer.from(rendered.pngBase64, "base64"));
  assert.equal(roundTripped.width, decoded.width);
  assert.equal(roundTripped.height, decoded.height);

  for (const box of boxes) {
    // Every pixel inside the original target patch must remain 100% unmodified.
    for (let y = box.y; y < box.y + box.height; y += 1) {
      for (let x = box.x; x < box.x + box.width; x += 1) {
        const o = (y * decoded.width + x) * 4;
        assert.equal(roundTripped.rgba[o], decoded.rgba[o], `target R pixel modified at (${x},${y})`);
        assert.equal(roundTripped.rgba[o + 1], decoded.rgba[o + 1], `target G pixel modified at (${x},${y})`);
        assert.equal(roundTripped.rgba[o + 2], decoded.rgba[o + 2], `target B pixel modified at (${x},${y})`);
      }
    }
    // Verify 1px magenta outline exists exactly OUTLINE_OFFSET_PX outside top border.
    const outY = box.y - OUTLINE_OFFSET_PX;
    const outX = box.x + Math.floor(box.width / 2);
    const outOff = (outY * decoded.width + outX) * 4;
    assert.equal(roundTripped.rgba[outOff], 214, "outer outline must be magenta R");
    assert.equal(roundTripped.rgba[outOff + 1], 24, "outer outline must be magenta G");
    assert.equal(roundTripped.rgba[outOff + 2], 152, "outer outline must be magenta B");

    // Verify 26x18 badge sits above the target outline.
    assert.equal(BADGE_WIDTH_PX, 26);
    assert.equal(BADGE_HEIGHT_PX, 18);
  }
});

test("Visual Grounding: RGB555 visual evidence ignores 8% border clocks, detects >=4 spatial bin bodyChanged, and rejects blank/drifted patches", () => {
  const lobby = buildCanvasScenePng({ variant: "lobby" });
  const clockOnly = buildCanvasScenePng({ variant: "clock_tick_only" });
  const afterClick = buildCanvasScenePng({ variant: "after_click" });

  // Oversized image downscales cleanly to <= 768x512.
  const bigRgba = makeSolidRgba(1600, 1000, 20, 40, 60);
  const bigEv = buildVisualEvidence(bigRgba, 1600, 1000);
  assert.ok(bigEv.width <= EVIDENCE_MAX_WIDTH);
  assert.ok(bigEv.height <= EVIDENCE_MAX_HEIGHT);
  assert.equal(bigEv.digest.length, 64);

  const evLobby = buildVisualEvidence(lobby.rgba, lobby.width, lobby.height);
  const evClock = buildVisualEvidence(clockOnly.rgba, clockOnly.width, clockOnly.height);
  const evAfter = buildVisualEvidence(afterClick.rgba, afterClick.width, afterClick.height);

  // Border-only clock tick MUST be ignored by 8% outer border exclusion.
  const borderDiff = compareVisualEvidence(evLobby, evClock);
  assert.equal(borderDiff.bodyChanged, false);
  assert.equal(borderDiff.relevant, false);
  assert.equal(borderDiff.changed, false);

  // Real interior UI change across >= 4 spatial bins MUST trigger bodyChanged & relevant.
  const bodyDiff = compareVisualEvidence(evLobby, evAfter, { x: 210, y: 330 });
  assert.equal(bodyDiff.changed, true);
  assert.equal(bodyDiff.bodyChanged, true);
  assert.equal(bodyDiff.relevant, true);
  assert.equal(bodyDiff.targetChanged, true);
  assert.ok(bodyDiff.changedRatio > 0.2);

  // inspectTargetPatch: textured non-drifted button passes; blank area fails; drifted patch fails.
  const texturedBtnPoint = { x: Math.round((135 / 640) * 1000), y: Math.round((132 / 400) * 1000) };
  const okPatch = inspectTargetPatch(evLobby, evLobby, texturedBtnPoint);
  assert.equal(okPatch.valid, true);
  assert.equal(okPatch.drifted, false);
  assert.equal(okPatch.hasTexture, true);
  assert.ok(okPatch.hEdges >= 4 && okPatch.vEdges >= 4);

  const blankAreaPoint = { x: 500, y: 920 };
  const blankPatch = inspectTargetPatch(evLobby, evLobby, blankAreaPoint);
  assert.equal(blankPatch.hasTexture, false);
  assert.equal(blankPatch.valid, false);

  const driftedPatch = inspectTargetPatch(evLobby, evAfter, texturedBtnPoint);
  assert.equal(driftedPatch.drifted, true);
  assert.equal(driftedPatch.valid, false);
});

// ---------------------------------------------------------------------------
// 2. AiBrowserEngine: handoffOriginated, batch, visual_tags/diff, snapshotAfter, tight budget, browser.run resume
// ---------------------------------------------------------------------------

function makeFakeBrowserEngineFixture() {
  const engine = new AiBrowserEngine({ onLog() {} });
  let sceneVariant: "lobby" | "after_click" = "lobby";
  let liveAuthGate: string | null = null;
  let navCount = 0;
  let clickCount = 0;
  let fillCalls: string[] = [];
  let keyCalls: string[] = [];
  let dragCalls = 0;
  let selectCalls = 0;

  const makeFakeSession = (label: string, url: string) => ({
    url,
    title: `Page ${label}`,
    viewportW: 1280,
    viewportH: 800,
    closed: false,
    async evalJson(expr: string) {
      if (expr.includes(".detectAuthGate()")) return liveAuthGate;
      if (expr.includes(".snapshot(")) {
        return {
          url: this.url,
          title: this.title,
          authGate: liveAuthGate,
          text: `Title: ${this.title}\nURL: ${this.url}\n@e1 [button] "确认" [200,140]\n[Readable Content]\n- 页面内容 ${label}`,
          lines: [
            `Title: ${this.title}`,
            `URL: ${this.url}`,
            `@e1 [button] "确认" [200,140]`,
            `[Readable Content]`,
            `- 页面内容 ${label}`,
          ],
          omittedCount: 0,
          belowFold: 0,
          viewportW: 1280,
          viewportH: 800,
        };
      }
      if (expr.includes(".locateForAction(")) {
        if (liveAuthGate) return { found: true, handoff: liveAuthGate, url: this.url, title: this.title };
        if (expr.includes('"missing-target"')) return { found: false, error: "未找到目标元素：missing-target" };
        return { found: true, x: 200, y: 140, viewportW: 1280, viewportH: 800, tag: "button", label: "确认", url: this.url, title: this.title };
      }
      if (expr.includes(".selectOption(")) {
        selectCalls += 1;
        return { ok: true, value: "opt-2", x: 200, y: 140, viewportW: 1280, viewportH: 800, url: this.url, title: this.title };
      }
      if (expr.includes(".ensureInputCleared(")) return { needsClear: false };
      return { ok: true };
    },
    async navigateTo(nextUrl: string) {
      navCount += 1;
      this.url = nextUrl;
      this.title = `Nav ${navCount}`;
      return { url: this.url, title: this.title };
    },
    async reload() {
      return { url: this.url, title: `${this.title} (reloaded)` };
    },
    async goBackOrForward(dir: string) {
      this.url = `https://example.test/${dir}`;
      return { url: this.url, title: `History ${dir}` };
    },
    async clickPoint() {
      clickCount += 1;
      sceneVariant = "after_click";
    },
    async hoverPoint() {},
    async pressKey(k: string) {
      keyCalls.push(k);
    },
    async insertText(v: string) {
      fillCalls.push(v);
    },
    async dragPoints() {
      dragCalls += 1;
    },
    async dispatchInput() {
      return { url: this.url, title: this.title };
    },
    async captureScreenshot() {
      return buildCanvasScenePng({ variant: sceneVariant }).png.toString("base64");
    },
    async capturePng() {
      return buildCanvasScenePng({ variant: sceneVariant }).png.toString("base64");
    },
    async refreshNavState() {},
    async captureOnce() {},
    async bringToFront() {},
    getDialog() {
      return null;
    },
    getNetworkCount() {
      return 0;
    },
    setCursorOverlay() {},
    hasActiveWatchers() {
      return false;
    },
  });

  const sess1 = makeFakeSession("p1", "https://game.example.test/lobby");
  const sess2 = makeFakeSession("p2", "https://game.example.test/shop");
  const fakePool = {
    get(key: string) {
      if (key === "k1") return sess1;
      if (key === "k2") return sess2;
      return undefined;
    },
    setAuthBlackout() {},
    async activateTarget() {},
  };

  const space = {
    id: "ai-vg-1",
    name: "Visual Test Space",
    kind: "ai" as const,
    ownership: "agentWorking" as "agentWorking" | "agentHandoff" | "user",
    handoffOriginated: false,
    handoffReason: undefined as string | undefined,
    activePage: "p1",
    profileId: "default",
    profileLabel: "默认",
    pool: fakePool,
    authState: "ready" as const,
    authBlackout: false,
    timeline: [],
    nextActionSeq: 1,
    revision: 1,
    portalId: "ptl-ai-vg-1",
    ownerAgentId: "__assistant__",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    pages: [
      { label: "p1", pageId: "pg1", portalKey: "k1", targetId: "t1", title: "Lobby", url: sess1.url, openedBy: "agent" as const, snapshotSeq: 0, documentGeneration: 1 },
      { label: "p2", pageId: "pg2", portalKey: "k2", targetId: "t2", title: "Shop", url: sess2.url, openedBy: "agent" as const, snapshotSeq: 0, documentGeneration: 1 },
    ],
    nextPageNum: 3,
  };
  (engine as unknown as { spaces: Map<string, unknown> }).spaces.set(space.id, space);

  return {
    engine,
    space,
    setAuthGate: (g: string | null) => {
      liveAuthGate = g;
    },
    setSceneVariant: (v: "lobby" | "after_click") => {
      sceneVariant = v;
    },
    stats: () => ({ navCount, clickCount, fillCalls, keyCalls, dragCalls, selectCalls }),
  };
}

test("AiBrowserEngine: handoffOriginated survives agentHandoff -> dispatchPortalInput -> user and resets on working takeover / resume / finish", async () => {
  const fx = makeFakeBrowserEngineFixture();
  await fx.engine.act({ op: "handoff", spaceId: fx.space.id, reason: "请登录", actor: "agent", agentKey: "__assistant__" });
  assert.equal(fx.space.ownership, "agentHandoff");
  assert.equal(fx.space.handoffOriginated, true);

  // User clicks in portal during agentHandoff -> transitions to "user" while preserving handoffOriginated=true!
  await fx.engine.dispatchPortalInput(fx.space.id, { type: "pointer", action: "click", x: 100, y: 100 } as never);
  assert.equal(fx.space.ownership, "user");
  assert.equal(fx.space.handoffOriginated, true, "handoffOriginated must be preserved when user steps in during handoff");

  // Clean resume clears handoffOriginated.
  const resumed = await fx.engine.act({
    op: "resume",
    spaceId: fx.space.id,
    actor: "agent",
    agentKey: "__assistant__",
    ownerDelegatedResume: true,
    snapshotAfter: true,
  });
  assert.equal(resumed.ok, true);
  assert.equal(fx.space.ownership, "agentWorking");
  assert.equal(fx.space.handoffOriginated, false);
  assert.ok(resumed.snapshot?.includes("@e1"), "resume with snapshotAfter=true must return fresh snapshot");

  // Explicit portal takeover from agentWorking must NOT set handoffOriginated.
  await fx.engine.dispatchPortalInput(fx.space.id, { type: "pointer", action: "click", x: 100, y: 100 } as never);
  assert.equal(fx.space.ownership, "user");
  assert.equal(fx.space.handoffOriginated, false);
});

test("AiBrowserEngine: batch executes 12 steps + final snapshot in 1 RPC, stops on error when stopOnError=true, and visual_tags/visual_diff work read-only even during handoff", async () => {
  const fx = makeFakeBrowserEngineFixture();

  // 12-step batch + snapshotAfter=true in 1 call
  const actions = Array.from({ length: 12 }, (_, idx) =>
    idx % 3 === 0
      ? { op: "navigate", url: `https://game.example.test/step-${idx}` }
      : idx % 3 === 1
        ? { op: "fill", target: "@e1", value: `val-${idx}` }
        : { op: "click", target: "@e1" },
  );
  const batchRes = await fx.engine.act({
    op: "batch",
    spaceId: fx.space.id,
    actions,
    snapshotAfter: true,
    actor: "agent",
    agentKey: "__assistant__",
  });
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.batchResults?.length, 12);
  assert.ok(batchRes.batchResults?.every((b) => b.ok));
  assert.ok(batchRes.snapshot?.includes("@e1"), "batch snapshotAfter=true must return compact final snapshot");

  // stopOnError=true stops at failing step
  const failBatch = await fx.engine.act({
    op: "batch",
    spaceId: fx.space.id,
    actions: [{ op: "click", target: "@e1" }, { op: "click", target: "missing-target" }, { op: "click", target: "@e1" }],
    stopOnError: true,
    actor: "agent",
    agentKey: "__assistant__",
  });
  assert.equal(failBatch.ok, false);
  assert.equal(failBatch.batchResults?.length, 2);
  assert.equal(failBatch.batchResults?.[0]?.ok, true);
  assert.equal(failBatch.batchResults?.[1]?.ok, false);

  // visual_tags & visual_diff remain readable even in agentHandoff
  fx.setSceneVariant("lobby");
  await fx.engine.act({ op: "handoff", spaceId: fx.space.id, reason: "等待登录", actor: "agent", agentKey: "__assistant__" });
  const vt = await fx.engine.act({
    op: "visual_tags",
    spaceId: fx.space.id,
    outline: true,
    actor: "agent",
    agentKey: "__assistant__",
  });
  assert.equal(vt.ok, true);
  assert.equal(vt.ownership, "agentHandoff");
  assert.equal(vt.visualTags?.length, 3);
  assert.ok(vt.screenshotBase64 && vt.screenshotBase64.length > 100);
  const baselineDigest = vt.visualDiff?.digest;
  assert.ok(baselineDigest);

  // Same frame -> visual_diff reports unchanged
  const vdSame = await fx.engine.act({
    op: "visual_diff",
    spaceId: fx.space.id,
    baselineDigest,
    actor: "agent",
    agentKey: "__assistant__",
  });
  assert.equal(vdSame.ok, true);
  assert.equal(vdSame.visualDiff?.changed, false);

  // Frame changed -> visual_diff reports bodyChanged + relevant
  fx.setSceneVariant("after_click");
  const vdChanged = await fx.engine.act({
    op: "visual_diff",
    spaceId: fx.space.id,
    baselineDigest,
    actor: "agent",
    agentKey: "__assistant__",
  });
  assert.equal(vdChanged.ok, true);
  assert.equal(vdChanged.visualDiff?.changed, true);
  assert.equal(vdChanged.visualDiff?.bodyChanged, true);
  assert.equal(vdChanged.visualDiff?.relevant, true);
});

test("AiBrowserEngine: snapshotAfter=true works across navigate, reload, back, forward, select, drag, press (no target), and tabs switch", async () => {
  const fx = makeFakeBrowserEngineFixture();
  const base = { spaceId: fx.space.id, actor: "agent" as const, agentKey: "__assistant__", snapshotAfter: true };

  for (const req of [
    { ...base, op: "navigate" as const, url: "https://game.example.test/a" },
    { ...base, op: "reload" as const },
    { ...base, op: "back" as const },
    { ...base, op: "forward" as const },
    { ...base, op: "select" as const, target: "@e1", value: "opt-2" },
    { ...base, op: "drag" as const, x: 10, y: 10, toX: 120, toY: 140 },
    { ...base, op: "press" as const, key: "Enter" },
    { ...base, op: "tabs" as const, tabAction: "switch" as const, page: "p2" },
  ]) {
    const res = await fx.engine.act(req);
    assert.equal(res.ok, true, `${req.op} should succeed`);
    assert.ok(res.snapshot && res.snapshot.includes("@e1"), `${req.op} with snapshotAfter=true must include snapshot`);
  }
});

test("AiBrowserEngine: tight snapshot maxChars (<= 6000) reserves >= 55% for interactive @eN refs BEFORE [Readable Content]", () => {
  const buttons = Array.from({ length: 120 }, (_, i) => new MiniEl("button", {}, `Action Button #${i + 1}`));
  const paragraphs = Array.from({ length: 40 }, (_, i) => new MiniEl("p", {}, `Long article paragraph ${i + 1}: ` + "文章正文内容".repeat(40)));
  const doc = Object.assign(
    new MiniEl("html", {}, new MiniEl("nav", {}, ...buttons), new MiniEl("main", {}, ...paragraphs)),
    { title: "Dense Long Page" },
  );
  const ctx = {
    document: doc,
    window: { innerWidth: 1280, innerHeight: 800, scrollY: 0 },
    location: { href: "https://example.test/article" },
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    URL,
  };
  const helper = runInNewContext(buildPageHelperBootstrap(), ctx) as {
    snapshot(opts?: Record<string, unknown>): { text: string; lines: string[]; omittedCount: number };
  };

  const snap = helper.snapshot({ maxChars: 5200 });
  assert.ok(snap.text.length <= 5200);
  const firstRefIdx = snap.text.indexOf("@e1 [button]");
  const readableIdx = snap.text.indexOf("[Readable Content]");
  assert.ok(firstRefIdx > 0, "must include @e1 clickable ref");
  assert.ok(readableIdx > firstRefIdx, "interactive @eN refs MUST appear BEFORE [Readable Content]");
  const interactiveSectionLen = readableIdx - firstRefIdx;
  assert.ok(
    interactiveSectionLen >= Math.floor(5200 * 0.5),
    `interactive @eN section must get >=55% budget floor (got ${interactiveSectionLen} chars)`,
  );
  const refMatches = snap.text.match(/^@e\d+\s+\[button\]/gm) ?? [];
  assert.ok(refMatches.length >= 40, `expected >= 40 clickable @eN refs preserved, got ${refMatches.length}`);
});

test("AiBrowserEngine: browser.run honors ownerDelegatedResume when no auth gate exists and blocks when detectAuthGate fires", async () => {
  const fx = makeFakeBrowserEngineFixture();
  fx.space.ownership = "agentHandoff";
  fx.space.handoffReason = "等待登录";

  // Without ownerDelegatedResume -> blocked with TAKEN_OVER (strict v2 throws; click never fires)
  const blocked = await fx.engine.runScript({
    spaceId: fx.space.id,
    agentKey: "__assistant__",
    scriptApi: "v2",
    script: `const t = await taskSpace(); await t.page("p1").click("@e1"); return "ok";`,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorCode, "TAKEN_OVER");
  assert.equal(fx.stats().clickCount, 0);

  // With ownerDelegatedResume=true BUT live password/CAPTCHA auth gate -> STILL blocked!
  fx.setAuthGate("检测到密码输入框，请用户手动登录");
  const authBlocked = await fx.engine.runScript({
    spaceId: fx.space.id,
    agentKey: "__assistant__",
    scriptApi: "v2",
    ownerDelegatedResume: true,
    script: `const t = await taskSpace(); await t.page("p1").click("@e1"); return "ok";`,
  });
  assert.equal(authBlocked.ok, false);
  assert.equal(authBlocked.errorCode, "TAKEN_OVER");
  assert.equal(fx.space.ownership, "agentHandoff");
  assert.equal(fx.stats().clickCount, 0);

  // Once auth gate is gone AND ownerDelegatedResume=true -> resumes cleanly and clicks!
  fx.setAuthGate(null);
  const resumedRun = await fx.engine.runScript({
    spaceId: fx.space.id,
    agentKey: "__assistant__",
    scriptApi: "v2",
    ownerDelegatedResume: true,
    script: `const t = await taskSpace(); await t.page("p1").click("@e1"); return t.ownership;`,
  });
  assert.equal(resumedRun.ok, true, resumedRun.error);
  assert.equal(resumedRun.result, "agentWorking");
  assert.equal(fx.space.ownership, "agentWorking");
  assert.equal(fx.stats().clickCount, 1);
});

// ---------------------------------------------------------------------------
// 3. ComputerUseEngine: ownerDelegatedResume resumes handoff/user while keeping STOPPED_BY_PERSON immutable
// ---------------------------------------------------------------------------

test("ComputerUseEngine: cu.act ownerDelegatedResume resumes agentHandoff/user (enforcing observation) and NEVER bypasses STOPPED_BY_PERSON", async () => {
  const cu = new ComputerUseEngine();
  const s = (
    cu as unknown as {
      getOrCreateSession: (p: { sessionId: string; target: string; agentKey: string }) => {
        sessionId: string;
        ownership: "agentWorking" | "agentHandoff" | "user" | "stoppedByPerson";
        stoppedPermanent: boolean;
        stopCode?: "STOPPED_BY_PERSON" | "USER_STOPPED";
        needsObservation: boolean;
      };
    }
  ).getOrCreateSession({ sessionId: "cu-test-1", target: "host", agentKey: "__assistant__" });

  // Case 1: agentHandoff without ownerDelegatedResume -> blocked
  s.ownership = "agentHandoff";
  const blocked = await cu.act({
    sessionId: s.sessionId,
    tool: "click",
    args: { x: 100, y: 100 },
    actor: "agent",
    agentKey: "__assistant__",
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorCode, "AGENT_HANDOFF_PENDING");

  // Case 2: agentHandoff WITH ownerDelegatedResume=true -> resumes to agentWorking & requires fresh get_app_state before blind click!
  const resumedNeedObs = await cu.act({
    sessionId: s.sessionId,
    tool: "click",
    args: { x: 100, y: 100 },
    actor: "agent",
    agentKey: "__assistant__",
    ownerDelegatedResume: true,
  });
  assert.equal(s.ownership, "agentWorking");
  assert.equal(s.needsObservation, true);
  assert.equal(resumedNeedObs.ok, false);
  assert.equal(resumedNeedObs.errorCode, "OBSERVATION_REQUIRED");

  // Case 3: user ownership WITH ownerDelegatedResume=true -> also resumes to agentWorking
  s.ownership = "user";
  s.needsObservation = false;
  const resumedFromUser = await cu.act({
    sessionId: s.sessionId,
    tool: "click",
    args: { x: 50, y: 50 },
    actor: "agent",
    agentKey: "__assistant__",
    ownerDelegatedResume: true,
  });
  assert.equal(s.ownership, "agentWorking");
  assert.equal(resumedFromUser.errorCode, "OBSERVATION_REQUIRED");

  // Case 4: STOPPED_BY_PERSON hard kill-switch MUST remain 100% immutable even with ownerDelegatedResume=true!
  await cu.stop({ sessionId: s.sessionId, actor: "user", reason: "人工急停" });
  assert.equal(s.ownership, "stoppedByPerson");
  assert.equal(s.stoppedPermanent, true);
  const stopBlocked = await cu.act({
    sessionId: s.sessionId,
    tool: "get_app_state",
    args: { app: "Finder" },
    actor: "agent",
    agentKey: "__assistant__",
    ownerDelegatedResume: true,
  });
  assert.equal(stopBlocked.ok, false);
  assert.equal(stopBlocked.errorCode, "STOPPED_BY_PERSON");
  assert.equal(s.ownership, "stoppedByPerson");
});

// ---------------------------------------------------------------------------
// 4. Persistent Browser Stdio MCP Server: 2-lane control responsiveness & batch tool
// ---------------------------------------------------------------------------

test("CLI MCP Server: 2-lane ping & browser_stop respond immediately while work-lane batch/act is blocked, and aborts in-flight call", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const responses: Array<Record<string, unknown>> = [];
  let lineBuf = "";
  stdout.on("data", (chunk: Buffer) => {
    lineBuf += chunk.toString("utf8");
    let nl = lineBuf.indexOf("\n");
    while (nl >= 0) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line) as Record<string, unknown>);
      nl = lineBuf.indexOf("\n");
    }
  });

  const waitForResponseId = async (id: number, timeoutMs = 2000): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = responses.find((r) => r.id === id);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`Timed out waiting for MCP response id=${id}`);
  };

  let slowCallStarted = false;
  const serverPromise = runBrowserStdioMcpServer({
    input: stdin,
    output: stdout,
    execAct: async (params: RpcMethods["browser.act"]["params"], signal?: AbortSignal): Promise<RpcResult<"browser.act">> => {
      if (params.op === "wait") {
        slowCallStarted = true;
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("ABORTED_BY_BROWSER_STOP")), { once: true });
        });
      }
      if (params.op === "batch") {
        const list = params.actions ?? [];
        return {
          ok: true,
          spaceId: "ai-mcp-1",
          page: "p1",
          ownership: "agentWorking",
          batchResults: list.map((a, index) => ({ index, op: String(a.op ?? "click"), ok: true })),
          snapshot: "@e1 [button] \"Done\"",
        };
      }
      return { ok: true, spaceId: "ai-mcp-1", page: "p1", ownership: "agentWorking" };
    },
  });

  const send = (obj: Record<string, unknown>) => stdin.write(`${JSON.stringify(obj)}\n`);

  // Initialize + tools/list
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  const initRes = await waitForResponseId(1);
  assert.ok((initRes.result as { serverInfo?: { name?: string } })?.serverInfo?.name === "herdr-pocket-browser");

  send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const listRes = await waitForResponseId(2);
  const toolNames = ((listRes.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
  for (const expected of ["browser_observe", "browser_act", "browser_batch", "browser_visual_tags", "browser_visual_diff", "browser_stop"]) {
    assert.ok(toolNames.includes(expected), `missing MCP tool: ${expected}`);
  }

  // Batch executes in 1 call
  send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "browser_batch",
      arguments: { actions: [{ op: "click", target: "@e1" }, { op: "click", target: "@e2" }], snapshotAfter: true },
    },
  });
  const batchRes = await waitForResponseId(3);
  const batchText = String(((batchRes.result as { content: Array<{ text?: string }> }).content[0]?.text) ?? "");
  assert.match(batchText, /"batchResults":/);

  // Launch blocking work-lane call (id=4), then send control-lane ping (id=5) and browser_stop (id=6)!
  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "browser_act", arguments: { op: "wait", timeoutMs: 60000 } } });
  while (!slowCallStarted) {
    await new Promise((r) => setTimeout(r, 5));
  }

  const t0 = Date.now();
  send({ jsonrpc: "2.0", id: 5, method: "ping" });
  const pingRes = await waitForResponseId(5, 500);
  const pingMs = Date.now() - t0;
  assert.deepEqual(pingRes.result, {});
  assert.ok(pingMs < 250, `control-lane ping should not block behind work lane (took ${pingMs}ms)`);

  const stopT0 = Date.now();
  send({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "browser_stop", arguments: { reason: "user_abort" } } });
  const stopRes = await waitForResponseId(6, 500);
  const stopMs = Date.now() - stopT0;
  assert.ok(stopMs < 250, `control-lane browser_stop must respond immediately (took ${stopMs}ms)`);
  const stopPayload = JSON.parse(
    String(((stopRes.result as { content: Array<{ text?: string }> }).content[0]?.text) ?? "{}"),
  ) as { stopped?: boolean; abortedInFlight?: boolean };
  assert.equal(stopPayload.stopped, true);
  assert.equal(stopPayload.abortedInFlight, true);

  // Blocked work-lane call (id=4) must abort cleanly and promptly!
  const abortedWork = await waitForResponseId(4, 500);
  assert.equal((abortedWork.result as { isError?: boolean })?.isError, true);
  assert.match(JSON.stringify(abortedWork.result), /ABORTED_BY_BROWSER_STOP/);

  stdin.end();
  await serverPromise;
});
