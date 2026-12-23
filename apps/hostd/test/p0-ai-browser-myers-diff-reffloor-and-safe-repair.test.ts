/**
 * Permanent regression & adversarial test suite for Track 3.2:
 * - Auto word-level Myers snapshot diff on same-page repeated reads (`>= 75%` byte reduction)
 * - Explicit `diff: false` full snapshot, cross-navigation fallback, larger-than-full fallback,
 *   and `MAX_SNAPSHOT_DIFF_ENTRIES = 600` hard cap
 * - Same-generation `referenceFloor` validation (allows `suppliedSeq >= referenceFloorSeq` +
 *   live DOM verification, rejects pre-floor/disconnected refs, strictly preserves `s<seq>:g<gen>`
 *   and returns `STALE_REF` across `documentGeneration`)
 * - Safety-gated `repairBrowserToolInput()` (benign `e12 -> @e12` & aliases repaired; hard-disabled
 *   on login/auth/password/credential/payment/checkout/transfer/human-takeover adversarial inputs)
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { AiBrowserEngine } from "../src/aiBrowserEngine.ts";
import {
  MAX_SNAPSHOT_DIFF_ENTRIES,
  computeSnapshotDiff,
  myersWordDiff,
  repairBrowserToolInput,
  tokenizeWords,
  validateSnapshotReference,
} from "../src/aiBrowserSnapshotDiff.ts";
import type { CdpBrowserPool } from "../src/portal/cdpBrowser.ts";

const MIN_REQUIRED_BYTE_REDUCTION = 0.75;

interface MockElSpec {
  tag: string;
  id?: string;
  classes?: string[];
  text?: string;
  role?: string;
  type?: string;
  href?: string;
  rect?: { left: number; top: number; width: number; height: number };
}

class MockDomElement {
  nodeType = 1;
  tagName: string;
  id: string;
  classes: string[];
  innerText: string;
  textContent: string;
  value = "";
  type: string;
  href: string;
  disabled = false;
  isConnected = true;
  childNodes: Array<{ nodeType: number; nodeValue: string }>;
  private attrs: Record<string, string>;
  private rect: { left: number; top: number; width: number; height: number };

  constructor(spec: MockElSpec) {
    this.tagName = spec.tag.toUpperCase();
    this.id = spec.id ?? "";
    this.classes = spec.classes ?? [];
    this.innerText = spec.text ?? "";
    this.textContent = spec.text ?? "";
    this.type = spec.type ?? "";
    this.href = spec.href ?? "";
    this.childNodes = spec.text ? [{ nodeType: 3, nodeValue: spec.text }] : [];
    this.rect = spec.rect ?? { left: 20, top: 20, width: 120, height: 28 };
    this.attrs = {
      ...(spec.role ? { role: spec.role } : {}),
      ...(spec.type ? { type: spec.type } : {}),
      ...(spec.href ? { href: spec.href } : {}),
      ...(spec.id ? { id: spec.id } : {}),
      ...(spec.classes?.length ? { class: spec.classes.join(" ") } : {}),
    };
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }

  matches(selector: string): boolean {
    return selector.split(",").some((raw) => {
      const part = raw.trim();
      if (!part) return false;
      if (part === "*") return true;
      const tag = this.tagName.toLowerCase();
      if (part === 'input:not([type="hidden"])') return tag === "input" && this.type !== "hidden";
      if (part === "a[href]") return tag === "a" && Boolean(this.href);
      if (part.startsWith("#")) return this.id === part.slice(1);
      if (part.startsWith("[")) {
        const inner = part.slice(1, -1);
        const eq = inner.indexOf("=");
        if (eq < 0) return this.getAttribute(inner) !== null;
        const k = inner.slice(0, eq).trim();
        const v = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
        return this.getAttribute(k) === v;
      }
      const dot = part.split(".");
      if (dot[0] && dot[0] !== "*" && dot[0].toLowerCase() !== tag) return false;
      return dot.slice(1).every((c) => this.classes.includes(c));
    });
  }

  getBoundingClientRect() {
    return {
      left: this.rect.left,
      top: this.rect.top,
      width: this.rect.width,
      height: this.rect.height,
      right: this.rect.left + this.rect.width,
      bottom: this.rect.top + this.rect.height,
    };
  }

  scrollIntoView(): void {}
  dispatchEvent(): boolean { return true; }
  contains(): boolean { return false; }
}

class MockSession {
  readonly portalId: string;
  readonly targetId: string;
  viewportW = 1280;
  viewportH = 820;
  url: string;
  title: string;
  closed = false;
  elements: MockDomElement[] = [];
  focusedElement: MockDomElement | null = null;
  calls: Array<{ method: string; args: unknown[] }> = [];
  private domWindow: Record<string, unknown> = { innerWidth: 1280, innerHeight: 820 };

  constructor(portalId: string, targetId: string, url: string) {
    this.portalId = portalId;
    this.targetId = targetId;
    this.url = url;
    this.title = `Page:${url}`;
  }

  setElements(specs: MockElSpec[]): void {
    this.elements = specs.map((s) => new MockDomElement(s));
    this.domWindow = { innerWidth: this.viewportW, innerHeight: this.viewportH };
  }

  onNetworkChange(): () => void { return () => {}; }
  getLatestFrame() { return null; }
  getDialog() { return null; }
  setCursorOverlay(): void {}
  getNetworkCount() { return 0; }
  listNetwork() { return []; }
  async refreshNavState(): Promise<void> {}
  async captureOnce() { return null; }
  async captureThumbnail() { return null; }
  async waitForLoadSignal(): Promise<void> {}
  async navigateTo(url: string) {
    this.url = url;
    this.title = `Page:${url}`;
    this.domWindow = { innerWidth: this.viewportW, innerHeight: this.viewportH };
    return { url: this.url, title: this.title };
  }
  async clickPoint(x: number, y: number): Promise<void> {
    this.calls.push({ method: "clickPoint", args: [x, y] });
  }
  async insertText(text: string): Promise<void> {
    this.calls.push({ method: "insertText", args: [text] });
  }
  async pressKey(chord: string): Promise<void> {
    this.calls.push({ method: "pressKey", args: [chord] });
  }
  async rawCdp(method: string, params: Record<string, unknown>) {
    this.calls.push({ method: "rawCdp", args: [method, params] });
    return { ok: true };
  }
  async evalJson<T = unknown>(expression: string): Promise<T> {
    const live = this.elements.filter((el) => el.isConnected);
    const fakeDocument = {
      title: this.title,
      activeElement: this.focusedElement ?? live[0] ?? null,
      body: { innerText: live.map((e) => e.innerText).join(" ") },
      querySelectorAll: (sel: string) => live.filter((el) => el.matches(sel)),
      querySelector: (sel: string) => live.find((el) => el.matches(sel)) ?? null,
    };
    const fakeLocation = { href: this.url };
    const fakeGetComputedStyle = () => ({ display: "block", visibility: "visible", opacity: "1" });
    const FakeEvent = class {
      type: string;
      constructor(type: string) {
        this.type = type;
      }
    };
    const fn = new Function(
      "window",
      "document",
      "location",
      "getComputedStyle",
      "Event",
      "XPathResult",
      `return (${expression});`,
    );
    return (await fn(this.domWindow, fakeDocument, fakeLocation, fakeGetComputedStyle, FakeEvent, { ORDERED_NODE_SNAPSHOT_TYPE: 7 })) as T;
  }
  close(): void { this.closed = true; }
}

function makeMockEngine() {
  const dir = mkdtempSync(join(tmpdir(), "hp-b11-diff-"));
  const sessions = new Map<string, MockSession>();
  let seq = 0;
  const pool = {
    onPopupCreated: () => () => {},
    onTargetDestroyed: () => () => {},
    resolveBinaryInfo: async () => ({ bin: "mock" }),
    get: (portalKey: string) => sessions.get(portalKey),
    open: async (portalKey: string, url: string) => {
      const targetId = `t-${++seq}`;
      const sess = new MockSession(portalKey, targetId, url);
      sessions.set(portalKey, sess);
      return { targetId, url, title: sess.title };
    },
    close: (portalKey: string) => sessions.delete(portalKey),
    closeAll: () => sessions.clear(),
    shutdown: () => sessions.clear(),
  };
  const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool, profileRoot: join(dir, "profile") });
  return {
    engine,
    sessions,
    cleanup: () => {
      engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("Track 3.2: Hostd AI Browser Auto Myers Diff, referenceFloor, and Safety-Gated Input Repair", () => {
  test("auto word-level Myers diff achieves >= 75% byte reduction on repeated same-page reads, honors diff:false, falls back on cross-navigation & larger-than-full, and enforces 600-item cap", async (t) => {
    const fx = makeMockEngine();
    t.after(() => fx.cleanup());

    const opened = await fx.engine.act({
      op: "open",
      url: "https://example.com/dashboard",
      agentKey: "agent-diff",
      explicitCreate: true,
    });
    const spId = opened.spaceId;
    const sess = fx.engine.getActiveSession(spId) as unknown as MockSession;

    const buildDensePage = (statusText: string, articleStatus: string): MockElSpec[] => [
      ...Array.from({ length: 45 }, (_, i) => ({
        tag: "button",
        text: i === 2 ? statusText : `Dashboard Control Action Item #${i + 1}`,
        rect: { left: 20, top: 10 + (i % 15) * 40, width: 160, height: 28 },
      })),
      ...Array.from({ length: 12 }, (_, i) => ({
        tag: "p",
        text:
          i === 0
            ? `Release pipeline verification status is currently ${articleStatus} across all active deployment stages.`
            : `Detailed operational metric summary paragraph #${i + 1} covering throughput, latency stability, and cluster health checks.`,
        rect: { left: 220, top: 20 + i * 50, width: 600, height: 32 },
      })),
    ];

    sess.setElements(buildDensePage("Save Draft", "pending"));

    // 1. First snapshot -> full snapshot
    const snap1 = await fx.engine.act({ op: "snapshot", spaceId: spId, agentKey: "agent-diff" });
    assert.equal(snap1.ok, true);
    assert.equal(snap1.snapshotId, "s1:g1");
    assert.ok(snap1.snapshot && snap1.snapshot.includes("Dashboard Control Action Item #45"));
    assert.ok(snap1.snapshot.includes("[Readable Content]"));
    const fullBytes = Buffer.byteLength(snap1.snapshot, "utf8");
    assert.ok(fullBytes > 2_000, `expected rich baseline snapshot, got ${fullBytes}B`);

    // 2. Same page, tiny mutation, NO explicit `diff` flag -> auto word-level Myers diff with >= 75% byte reduction!
    sess.setElements(buildDensePage("Saved Draft", "approved"));
    const snap2 = await fx.engine.act({ op: "snapshot", spaceId: spId, agentKey: "agent-diff" });
    assert.equal(snap2.ok, true);
    assert.equal(snap2.snapshotId, "s2:g1");
    assert.ok(snap2.snapshot && snap2.snapshot.includes("--- diff vs s1:g1 ("));
    assert.match(snap2.snapshot, /\[-Save-\]\{\+Saved\+\}/, "word-level Myers diff must isolate button word change");
    assert.match(snap2.snapshot, /\[-pending-\]\{\+approved\+\}/, "word-level Myers diff must isolate prose word change");
    const diffBytes = Buffer.byteLength(snap2.snapshot, "utf8");
    const reduction = (fullBytes - diffBytes) / fullBytes;
    assert.ok(
      reduction >= MIN_REQUIRED_BYTE_REDUCTION,
      `auto incremental diff must achieve >= 75% byte reduction (got ${(reduction * 100).toFixed(1)}%: ${diffBytes}B vs ${fullBytes}B)`,
    );

    // 3. Repeated identical read -> ultra-compact unchanged diff (>= 95% reduction)
    const snap3 = await fx.engine.act({ op: "snapshot", spaceId: spId, agentKey: "agent-diff" });
    assert.ok(snap3.snapshot && snap3.snapshot.includes("unchanged, 0 changes"));
    const unchangedBytes = Buffer.byteLength(snap3.snapshot, "utf8");
    assert.ok((fullBytes - unchangedBytes) / fullBytes >= 0.95);

    // 4. Explicit `diff: false` disables auto-diff and returns complete full snapshot
    const snapFullExplicit = await fx.engine.act({
      op: "snapshot",
      spaceId: spId,
      diff: false,
      agentKey: "agent-diff",
    });
    assert.equal(snapFullExplicit.ok, true);
    assert.ok(snapFullExplicit.snapshot && !snapFullExplicit.snapshot.includes("--- diff vs "));
    assert.ok(snapFullExplicit.snapshot.includes("Dashboard Control Action Item #45"));
    assert.ok(snapFullExplicit.snapshot.includes("[Readable Content]"));

    // 4b. Explicit `scope: "full_page"` always returns complete full page (e.g. post-scroll infinite-feed reads)
    //     unless the caller also explicitly requests `diff: true`
    const fullPageFirst = await fx.engine.act({
      op: "snapshot",
      spaceId: spId,
      scope: "full_page",
      agentKey: "agent-diff",
    });
    assert.equal(fullPageFirst.ok, true);
    assert.ok(fullPageFirst.snapshot && !fullPageFirst.snapshot.includes("--- diff vs "));
    const fullPageRepeat = await fx.engine.act({
      op: "snapshot",
      spaceId: spId,
      scope: "full_page",
      agentKey: "agent-diff",
    });
    assert.equal(fullPageRepeat.ok, true);
    assert.ok(fullPageRepeat.snapshot && !fullPageRepeat.snapshot.includes("--- diff vs "));
    assert.ok(fullPageRepeat.snapshot.includes("Dashboard Control Action Item #45"));
    const fullPageExplicitDiff = await fx.engine.act({
      op: "snapshot",
      spaceId: spId,
      scope: "full_page",
      diff: true,
      agentKey: "agent-diff",
    });
    assert.equal(fullPageExplicitDiff.ok, true);
    assert.ok(fullPageExplicitDiff.snapshot && fullPageExplicitDiff.snapshot.includes("unchanged, 0 changes"));

    // 5. Cross-navigation automatically falls back to full snapshot
    const nav = await fx.engine.act({
      op: "navigate",
      spaceId: spId,
      url: "https://example.com/reports",
      agentKey: "agent-diff",
    });
    assert.equal(nav.documentGeneration, 2);
    const snapAfterNav = await fx.engine.act({ op: "snapshot", spaceId: spId, agentKey: "agent-diff" });
    assert.equal(snapAfterNav.documentGeneration, 2);
    assert.ok(snapAfterNav.snapshot && !snapAfterNav.snapshot.includes("--- diff vs "));
    assert.ok(snapAfterNav.snapshot.includes("Dashboard Control Action Item #45"));

    // 6. Larger-than-full diff automatically falls back to full snapshot
    const tinyPrev = ["Title: Tiny", "URL: https://example.com/a", '@e1 [button] "A" [10,10]'];
    const tinyNext = ["Title: Tiny", "URL: https://example.com/a", '@e1 [button] "B" [20,20]'];
    const fallbackRes = computeSnapshotDiff({
      prevLines: tinyPrev,
      nextLines: tinyNext,
      fullText: tinyNext.join("\n"),
      autoDiff: true,
      optionsMatched: true,
      generationMatched: true,
    });
    assert.equal(fallbackRes.mode, "full");
    assert.equal(fallbackRes.fallbackReason, "diff_not_smaller");
    assert.equal(fallbackRes.text, tinyNext.join("\n"));

    // 7. 600-entry hard cap enforcement (`MAX_SNAPSHOT_DIFF_ENTRIES === 600`)
    assert.equal(MAX_SNAPSHOT_DIFF_ENTRIES, 600);
    const prevMassive = [
      "Title: Huge",
      "URL: https://example.com/huge",
      ...Array.from({ length: 1_200 }, (_, i) => `@e${i + 1} [button] "Old Item ${i + 1} with long stable description text" [10,${i}]`),
    ];
    const nextMassive = [
      "Title: Huge",
      "URL: https://example.com/huge",
      ...Array.from({ length: 1_200 }, (_, i) =>
        i < 750
          ? `@e${i + 1} [button] "New Item ${i + 1} with long stable description text" [10,${i}]`
          : `@e${i + 1} [button] "Old Item ${i + 1} with long stable description text" [10,${i}]`,
      ),
    ];
    const cappedRes = computeSnapshotDiff({
      prevLines: prevMassive,
      nextLines: nextMassive,
      fullText: nextMassive.join("\n"),
      autoDiff: true,
      optionsMatched: true,
      generationMatched: true,
    });
    assert.equal(cappedRes.capped, true);
    assert.equal(cappedRes.totalChanges, MAX_SNAPSHOT_DIFF_ENTRIES);
    assert.equal(
      cappedRes.added.length + cappedRes.changed.length + cappedRes.removed.length + cappedRes.textChanges.length,
      MAX_SNAPSHOT_DIFF_ENTRIES,
    );

    // 8. Word-level Myers diff works accurately on CJK & mixed prose
    const cjk = myersWordDiff("今天发布了版本 v1.0 的更新", "今天发布了版本 v2.0 的正式更新");
    assert.ok(cjk.formatted.includes("[-v1.0-]{+v2.0+}"));
    assert.ok(cjk.formatted.includes("{+正式+}"));
  });

  test("same-generation referenceFloor allows valid older @eN >= floor, rejects disconnected/pre-floor refs, and strictly returns STALE_REF across documentGeneration", async (t) => {
    const fx = makeMockEngine();
    t.after(() => fx.cleanup());

    const opened = await fx.engine.act({
      op: "open",
      url: "https://example.com/workspace",
      agentKey: "agent-floor",
      explicitCreate: true,
    });
    const spId = opened.spaceId;
    const sess = fx.engine.getActiveSession(spId) as unknown as MockSession;
    sess.setElements([
      { tag: "button", text: "Primary", rect: { left: 10, top: 10, width: 100, height: 30 } },
      { tag: "button", text: "Secondary", rect: { left: 140, top: 10, width: 100, height: 30 } },
      { tag: "button", text: "Tertiary", rect: { left: 270, top: 10, width: 100, height: 30 } },
    ]);

    const s1 = await fx.engine.act({ op: "snapshot", spaceId: spId, agentKey: "agent-floor" });
    assert.equal(s1.snapshotId, "s1:g1");
    const s2 = await fx.engine.act({ op: "snapshot", spaceId: spId, agentKey: "agent-floor" });
    assert.equal(s2.snapshotId, "s2:g1");

    // 1. Same generation + suppliedSeq(1) >= referenceFloorSeq(0) + @e1 live -> ALLOWED!
    const clickOlderSameGen = await fx.engine.act({
      op: "click",
      spaceId: spId,
      target: "@e1",
      snapshotId: s1.snapshotId,
      agentKey: "agent-floor",
    });
    assert.equal(clickOlderSameGen.ok, true, "older same-gen ref >= referenceFloor with live @e1 must succeed");
    assert.equal(sess.calls.filter((c) => c.method === "clickPoint").length, 1);

    // 2. If @e2 disconnects from live DOM, older same-gen ref must be rejected as STALE_REF with zero clicks
    sess.elements[1]!.isConnected = false;
    const clickDisconnected = await fx.engine.act({
      op: "click",
      spaceId: spId,
      target: "@e2",
      snapshotId: s1.snapshotId,
      agentKey: "agent-floor",
    });
    assert.equal(clickDisconnected.ok, false);
    assert.equal(clickDisconnected.code, "STALE_REF");
    assert.equal(sess.calls.filter((c) => c.method === "clickPoint").length, 1);

    // 3. Removing @e3 in a newer same-gen snapshot rejects stale @e3 from s1:g1
    sess.setElements([
      { tag: "button", text: "Primary", rect: { left: 10, top: 10, width: 100, height: 30 } },
      { tag: "button", text: "Secondary", rect: { left: 140, top: 10, width: 100, height: 30 } },
    ]);
    const s3 = await fx.engine.act({ op: "snapshot", spaceId: spId, agentKey: "agent-floor" });
    assert.equal(s3.snapshotId, "s3:g1");
    const missingRef = await fx.engine.act({
      op: "click",
      spaceId: spId,
      target: "@e3",
      snapshotId: s1.snapshotId,
      agentKey: "agent-floor",
    });
    assert.equal(missingRef.ok, false);
    assert.equal(missingRef.code, "STALE_REF");

    // 4. Destructive same-gen CDP transition raises referenceFloorSeq -> pre-floor refs rejected, post-floor allowed
    await fx.engine.act({ op: "cdp", spaceId: spId, cdpMethod: "DOM.markUndoableState", agentKey: "agent-floor" });
    const s4 = await fx.engine.act({ op: "snapshot", spaceId: spId, agentKey: "agent-floor" });
    assert.equal(s4.snapshotId, "s4:g1");
    const preFloor = await fx.engine.act({
      op: "click",
      spaceId: spId,
      target: "@e1",
      snapshotId: s3.snapshotId,
      agentKey: "agent-floor",
    });
    assert.equal(preFloor.ok, false);
    assert.equal(preFloor.code, "STALE_REF");

    const postFloor = await fx.engine.act({
      op: "click",
      spaceId: spId,
      target: "@e1",
      snapshotId: s4.snapshotId,
      agentKey: "agent-floor",
    });
    assert.equal(postFloor.ok, true);
    assert.equal(sess.calls.filter((c) => c.method === "clickPoint").length, 2);

    // 5. Cross-documentGeneration navigation strictly bumps generation & returns STALE_REF with zero clicks
    const nav = await fx.engine.act({
      op: "navigate",
      spaceId: spId,
      url: "https://example.com/next-page",
      agentKey: "agent-floor",
    });
    assert.equal(nav.documentGeneration, 2);
    const crossGen = await fx.engine.act({
      op: "click",
      spaceId: spId,
      target: "@e1",
      snapshotId: s4.snapshotId,
      agentKey: "agent-floor",
    });
    assert.equal(crossGen.ok, false);
    assert.equal(crossGen.code, "STALE_REF");
    assert.equal(crossGen.documentGeneration, 2);
    assert.equal(sess.calls.filter((c) => c.method === "clickPoint").length, 2);

    // 6. Direct pure validator invariant checks
    const futureSeq = validateSnapshotReference(
      { snapshotId: "s4:g1", snapshotSeq: 4, documentGeneration: 1, referenceFloorSeq: 2, liveRefIds: new Set(["@e1"]) },
      "s99:g1",
      "@e1",
    );
    assert.equal(futureSeq.stale, true);
  });

  test("repairBrowserToolInput fixes benign slips (e12 -> @e12 & aliases) and strictly REFUSES repair on login/password/credential/payment/takeover adversarial inputs", async (t) => {
    // 1. Benign model slip repairs
    const rBare = repairBrowserToolInput({ op: "click", target: "e12" }, { pageUrl: "https://example.com/articles" });
    assert.equal(rBare.repaired, true);
    assert.equal(rBare.blockedForSafety, false);
    assert.equal(rBare.input.target, "@e12");

    const rRefAlias = repairBrowserToolInput({ op: "click", ref: "E7" }, { pageUrl: "https://example.com/docs" });
    assert.equal(rRefAlias.repaired, true);
    assert.equal(rRefAlias.input.target, "@e7");
    assert.equal("ref" in rRefAlias.input, false);

    const rSelAlias = repairBrowserToolInput({ op: "click", selector: "e4" }, { pageUrl: "https://example.com/docs" });
    assert.equal(rSelAlias.repaired, true);
    assert.equal(rSelAlias.input.target, "@e4");

    const rFillAlias = repairBrowserToolInput({ op: "fill", target: "e5", text: "release notes" }, { pageUrl: "https://example.com/search" });
    assert.equal(rFillAlias.repaired, true);
    assert.equal(rFillAlias.input.target, "@e5");
    assert.equal(rFillAlias.input.value, "release notes");
    assert.equal("text" in rFillAlias.input, false);

    // Real CSS selectors must NEVER be mangled into @eN
    const rCss = repairBrowserToolInput({ op: "click", target: "button.e12" }, { pageUrl: "https://example.com/docs" });
    assert.equal(rCss.repaired, false);
    assert.equal(rCss.input.target, "button.e12");

    // 2. Adversarial sensitive-operation matrix: EVERY SINGLE ONE must refuse repair & leave input untouched!
    const adversarialCases: Array<{
      name: string;
      input: Record<string, unknown>;
      ctx?: { pageUrl?: string; pageTitle?: string; authBlackout?: boolean; ownership?: string; targetLabel?: string };
    }> = [
      { name: "login URL", input: { op: "click", target: "e12" }, ctx: { pageUrl: "https://accounts.example.com/login" } },
      { name: "Chinese login page title", input: { op: "click", ref: "e3" }, ctx: { pageTitle: "账号登录 - 示例平台" } },
      { name: "password input targetLabel", input: { op: "fill", target: "e2", text: "abc" }, ctx: { targetLabel: '@e2 [textbox] "Password" [password] [100,200]' } },
      { name: "credential field key", input: { op: "fill", target: "e2", apiKey: "placeholder-key" } },
      { name: "OTP / 2FA label", input: { op: "fill", target: "e4", text: "123456", label: "填写短信验证码" } },
      { name: "checkout URL", input: { op: "click", target: "e9" }, ctx: { pageUrl: "https://shop.example.com/checkout" } },
      { name: "payment button label", input: { op: "click", ref: "e8", label: "确认支付 ¥199" } },
      { name: "bank transfer page", input: { op: "click", target: "e6" }, ctx: { pageUrl: "https://bank.example.com/wire-transfer" } },
      { name: "human handoff op", input: { op: "handoff", target: "e1", reason: "need user" } },
      { name: "agentHandoff ownership", input: { op: "click", target: "e1" }, ctx: { ownership: "agentHandoff" } },
      { name: "authBlackout active", input: { op: "click", target: "e1" }, ctx: { authBlackout: true } },
      { name: "privateAuth flag", input: { op: "click", target: "e1", privateAuth: true } },
      { name: "ownerDelegatedResume flag", input: { op: "click", target: "e1", ownerDelegatedResume: true } },
      { name: "takeover label", input: { op: "click", target: "e1", label: "人工接管登录" } },
      { name: "cookies import op", input: { op: "import_cookies", target: "e1" } },
    ];

    for (const tc of adversarialCases) {
      const beforeJson = JSON.stringify(tc.input);
      const res = repairBrowserToolInput(tc.input, tc.ctx);
      assert.equal(res.blockedForSafety, true, `${tc.name}: must set blockedForSafety=true`);
      assert.equal(res.repaired, false, `${tc.name}: must NEVER repair`);
      assert.ok(Boolean(res.safetyReason), `${tc.name}: must include explicit safetyReason`);
      assert.equal(JSON.stringify(res.input), beforeJson, `${tc.name}: input must remain 100% untouched`);
      assert.equal(res.input, tc.input, `${tc.name}: must return original input reference untouched`);
    }

    // 3. End-to-end AiBrowserEngine wiring: benign `e1` click succeeds, sensitive payment button `e2` is NOT repaired!
    const fx = makeMockEngine();
    t.after(() => fx.cleanup());
    const opened = await fx.engine.act({
      op: "open",
      url: "https://example.com/cart",
      agentKey: "agent-repair",
      explicitCreate: true,
    });
    const spId = opened.spaceId;
    const sess = fx.engine.getActiveSession(spId) as unknown as MockSession;
    sess.setElements([
      { tag: "button", text: "View Details", rect: { left: 20, top: 20, width: 120, height: 30 } },
      { tag: "button", text: "确认支付", rect: { left: 200, top: 20, width: 120, height: 30 } },
    ]);
    const snap = await fx.engine.act({ op: "snapshot", spaceId: spId, agentKey: "agent-repair" });
    assert.equal(snap.ok, true);

    // Benign bare ref `e1` -> repaired to `@e1` and clicks cleanly
    const benignClick = await fx.engine.act({
      op: "click",
      spaceId: spId,
      target: "e1",
      agentKey: "agent-repair",
    });
    assert.equal(benignClick.ok, true, "benign bare ref e1 must be repaired to @e1 and succeed");
    assert.equal(sess.calls.filter((c) => c.method === "clickPoint").length, 1);

    // Sensitive `@e2 [button] "确认支付"` with bare ref `e2`: repair MUST be disabled -> rejects & zero clicks!
    await assert.rejects(
      () =>
        fx.engine.act({
          op: "click",
          spaceId: spId,
          target: "e2",
          agentKey: "agent-repair",
        }),
      /未找到目标元素：e2/,
      "sensitive payment button bare ref e2 must NOT be repaired into @e2",
    );
    assert.equal(sess.calls.filter((c) => c.method === "clickPoint").length, 1, "zero clicks allowed on blocked sensitive repair");
  });

  test("P0-1..P0-4 regressions: lossless Unicode/currency diff, preserved @eN & baseline header, <50ms 2000-line DoS budget, same-gen element-shift STALE_REF, and hardened safety-gate bypasses", async (t) => {
    // P0-1: Lossless tokenization & exact Myers reconstruction across currency & symbols
    const pairs: Array<[string, string]> = [
      ["¥100", "€100"],
      ["价格 ¥100 [10] ? a=1 <b >c 。、「」", "价格 €100 [20] ? a=2 <b >d 。、「」"],
      ["fn(x) => a[0] >= b[1] ? 'ok' : 'no'", "fn(y) => a[0] <= b[2] ? 'yes' : 'no'"],
    ];
    for (const [before, after] of pairs) {
      assert.equal(tokenizeWords(before).join(""), before, "tokenizer must be 100% lossless on before");
      assert.equal(tokenizeWords(after).join(""), after, "tokenizer must be 100% lossless on after");
      const diff = myersWordDiff(before, after);
      const reconBefore = diff.spans.filter((s) => s.op !== "ins").map((s) => s.text).join("");
      const reconAfter = diff.spans.filter((s) => s.op !== "del").map((s) => s.text).join("");
      assert.equal(reconBefore, before, "equal + del must reconstruct before losslessly");
      assert.equal(reconAfter, after, "equal + ins must reconstruct after losslessly");
    }
    const currency = myersWordDiff("Total ¥100", "Total €100");
    assert.ok(currency.formatted.includes("[-¥-]{+€+}"), `currency change must be detected, got: ${currency.formatted}`);

    // P0-2: Never truncate leading @eN ref, include baseline snapshotId + diff:false note, and stay < 50ms on 2000-line DoS
    const longBefore = '@e42 [button] "Very long descriptive control title exceeding forty eight characters prefix old" [120,40]';
    const longAfter = '@e42 [button] "Very long descriptive control title exceeding forty eight characters prefix new" [120,40]';
    const longDiff = myersWordDiff(longBefore, longAfter);
    assert.ok(longDiff.formatted.startsWith("@e42 "), `leading @e42 must NEVER be truncated, got: ${longDiff.formatted}`);

    const baseSnapLines = [
      "Title: Demo",
      "URL: https://example.com/demo",
      ...Array.from({ length: 30 }, (_, i) => `@e${i + 1} [button] "Stable Control Item #${i + 1}" [10,${i * 20}]`),
    ];
    const unchangedDiff = computeSnapshotDiff({
      prevLines: baseSnapLines,
      nextLines: baseSnapLines,
      fullText: baseSnapLines.join("\n"),
      baselineSnapshotId: "s7:g1",
      autoDiff: true,
      optionsMatched: true,
      generationMatched: true,
    });
    assert.equal(unchangedDiff.mode, "diff");
    assert.ok(unchangedDiff.text.includes("diff vs s7:g1"));
    assert.ok(unchangedDiff.text.includes("unlisted @e refs remain valid"));
    assert.ok(unchangedDiff.text.includes("diff:false"));

    const PATHOLOGICAL_LINES = 2_000;
    const prev2k = [
      "Title: Stress",
      "URL: https://example.com/stress",
      ...Array.from({ length: PATHOLOGICAL_LINES }, (_, i) => `- Old paragraph ${i} alpha beta gamma delta epsilon zeta`),
    ];
    const next2k = [
      "Title: Stress",
      "URL: https://example.com/stress",
      ...Array.from({ length: PATHOLOGICAL_LINES }, (_, i) => `- Brand new text ${i} theta iota kappa lambda mu nu xi`),
    ];
    const t0 = performance.now();
    const res2k = computeSnapshotDiff({
      prevLines: prev2k,
      nextLines: next2k,
      fullText: next2k.join("\n"),
      baselineSnapshotId: "s1:g1",
      autoDiff: true,
      optionsMatched: true,
      generationMatched: true,
    });
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 50, `2000-line pathological diff must complete in < 50ms (got ${elapsedMs.toFixed(2)}ms)`);
    assert.ok(res2k.totalChanges <= MAX_SNAPSHOT_DIFF_ENTRIES);

    // P0-3: Same-generation element-shift mis-click prevention ("Cancel" -> "Delete Account" at @e1)
    const fxShift = makeMockEngine();
    t.after(() => fxShift.cleanup());
    const openedShift = await fxShift.engine.act({
      op: "open",
      url: "https://example.com/settings",
      agentKey: "agent-shift",
      explicitCreate: true,
    });
    const sessShift = fxShift.engine.getActiveSession(openedShift.spaceId) as unknown as MockSession;
    sessShift.setElements([
      { tag: "button", text: "Cancel", rect: { left: 20, top: 20, width: 100, height: 30 } },
      { tag: "button", text: "Save", rect: { left: 150, top: 20, width: 100, height: 30 } },
    ]);
    const s1 = await fxShift.engine.act({ op: "snapshot", spaceId: openedShift.spaceId, agentKey: "agent-shift" });
    assert.equal(s1.snapshotId, "s1:g1");

    // Prepend "Delete Account" into @e1 in the SAME documentGeneration (g1)
    sessShift.setElements([
      { tag: "button", text: "Delete Account", rect: { left: 20, top: 20, width: 120, height: 30 } },
      { tag: "button", text: "Cancel", rect: { left: 150, top: 20, width: 100, height: 30 } },
      { tag: "button", text: "Save", rect: { left: 280, top: 20, width: 100, height: 30 } },
    ]);
    const s2 = await fxShift.engine.act({ op: "snapshot", spaceId: openedShift.spaceId, agentKey: "agent-shift" });
    assert.equal(s2.snapshotId, "s2:g1");

    const shiftedClick = await fxShift.engine.act({
      op: "click",
      spaceId: openedShift.spaceId,
      target: "@e1",
      snapshotId: s1.snapshotId,
      agentKey: "agent-shift",
    });
    assert.equal(shiftedClick.ok, false, "shifted @e1 ('Cancel' -> 'Delete Account') MUST NOT click");
    assert.equal(shiftedClick.code, "STALE_REF");
    assert.equal(sessShift.calls.filter((c) => c.method === "clickPoint").length, 0);

    // P0-4: Hardened safety-gate bypass checks
    const snapLines = ['@e1 [button] "Read Article" [10,10]', '@e2 [button] "提交订单" [10,50]'];
    const bypassVectors: Array<{ name: string; input: Record<string, unknown>; ctx?: Parameters<typeof repairBrowserToolInput>[1] }> = [
      { name: "empty target alias skip -> sensitive @e2", input: { op: "click", target: "", ref: "e2" }, ctx: { snapshotLines: snapLines } },
      { name: "takeover op", input: { op: "takeover", target: "e1" } },
      { name: "nested batch sensitive child", input: { op: "batch", actions: [{ op: "click", target: "e1" }, { op: "click", target: "e2", label: "提交订单" }] } },
      { name: "batch parent privateAuth propagation", input: { op: "batch", privateAuth: true, actions: [{ op: "click", target: "e1" }] } },
      { name: "batch parent auth=required propagation", input: { op: "batch", auth: "required", actions: [{ op: "click", target: "e1" }] } },
      { name: "batch parent sensitive label propagation", input: { op: "batch", label: "收银台", actions: [{ op: "click", target: "e1" }] } },
      { name: "no-boundary #userpassword", input: { op: "fill", selector: "#userpassword", text: "1234" } },
      { name: "no-boundary #otpcode", input: { op: "fill", target: "#otpcode", text: "654321" } },
      { name: "no-boundary /signin2", input: { op: "click", target: "e1" }, ctx: { pageUrl: "https://app.example.com/signin2" } },
      { name: "no-boundary /paynow", input: { op: "click", target: "e1" }, ctx: { pageUrl: "https://shop.example.com/paynow" } },
      { name: "expanded token in value", input: { op: "fill", target: "e1", value: "refresh_token_abc" } },
      { name: "expanded pass in placeholder", input: { op: "fill", target: "e1", placeholder: "enter pass" } },
      { name: "expanded confirm in ariaLabel", input: { op: "click", target: "e1", ariaLabel: "confirm action" } },
      { name: "Chinese 授权", input: { op: "click", target: "e1", label: "同意授权" } },
      { name: "Chinese 立即购买/确认购买/扣款", input: { op: "click", target: "e1", text: "立即购买" } },
      { name: "Chinese 扣款", input: { op: "click", target: "e1", label: "余额扣款" } },
    ];
    for (const v of bypassVectors) {
      const res = repairBrowserToolInput(v.input, v.ctx);
      assert.equal(res.blockedForSafety, true, `${v.name}: must block repair`);
      assert.equal(res.repaired, false, `${v.name}: must not repair`);
      assert.equal(res.input, v.input, `${v.name}: must return original input untouched`);
    }

    // Pure benign batch DOES repair child slips cleanly
    const benignBatch = repairBrowserToolInput({
      op: "batch",
      actions: [{ op: "click", target: "e1" }, { op: "fill", ref: "e2", text: "hello" }],
    }, { pageUrl: "https://example.com/articles" });
    assert.equal(benignBatch.blockedForSafety, false);
    assert.equal(benignBatch.repaired, true);
    const batchActs = benignBatch.input.actions as Array<Record<string, unknown>>;
    assert.equal(batchActs[0]?.target, "@e1");
    assert.equal(batchActs[1]?.target, "@e2");
    assert.equal(batchActs[1]?.value, "hello");

    // Live preSess.url takes precedence over stale pg.url
    sessShift.url = "https://accounts.example.com/signin2";
    await assert.rejects(
      () => fxShift.engine.act({ op: "click", spaceId: openedShift.spaceId, target: "e1", agentKey: "agent-shift" }),
      /未找到目标元素：e1/,
      "live session URL /signin2 must block bare e1->@e1 repair even before pg.url refreshes",
    );

    // P0-R2-1: Fail-closed when blockedForSafety leaves empty target (NEVER fall through to autofocused document.activeElement!)
    const fxFocus = makeMockEngine();
    t.after(() => fxFocus.cleanup());
    const openedFocus = await fxFocus.engine.act({
      op: "open",
      url: "https://example.com/cart",
      agentKey: "agent-focus",
      explicitCreate: true,
    });
    const sessFocus = fxFocus.engine.getActiveSession(openedFocus.spaceId) as unknown as MockSession;
    sessFocus.setElements([
      { tag: "button", text: "View Details", rect: { left: 20, top: 20, width: 120, height: 30 } },
      { tag: "button", text: "确认支付", rect: { left: 200, top: 20, width: 120, height: 30 } },
    ]);
    // Autofocus lands directly on the sensitive "确认支付" (@e2) button!
    sessFocus.focusedElement = sessFocus.elements[1]!;
    const focusSnap = await fxFocus.engine.act({ op: "snapshot", spaceId: openedFocus.spaceId, agentKey: "agent-focus" });
    assert.equal(focusSnap.ok, true);

    const isBadRequest = (err: unknown): boolean =>
      err instanceof Error && (err as { code?: string }).code === "bad_request";

    await assert.rejects(
      () =>
        fxFocus.engine.act({
          op: "click",
          spaceId: openedFocus.spaceId,
          agentKey: "agent-focus",
          elementRef: "e2",
        } as unknown as Parameters<typeof fxFocus.engine.act>[0]),
      isBadRequest,
      "blocked elementRef alias on sensitive button must fail closed with bad_request (never click activeElement)",
    );
    await assert.rejects(
      () =>
        fxFocus.engine.act({
          op: "click",
          spaceId: openedFocus.spaceId,
          agentKey: "agent-focus",
          target: "",
          ref: "e2",
        } as unknown as Parameters<typeof fxFocus.engine.act>[0]),
      isBadRequest,
      "blocked empty target + ref alias on sensitive button must fail closed with bad_request",
    );
    await assert.rejects(
      () =>
        fxFocus.engine.act({
          op: "batch",
          spaceId: openedFocus.spaceId,
          agentKey: "agent-focus",
          actions: [{ op: "click", elementRef: "e2" }],
        }),
      isBadRequest,
      "blocked batch child elementRef alias on sensitive button must fail closed with bad_request",
    );
    assert.equal(
      sessFocus.calls.filter((c) => c.method === "clickPoint").length,
      0,
      "ZERO clicks allowed on autofocused 确认支付 button",
    );
  });
});
