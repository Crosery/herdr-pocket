import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { AiBrowserEngine, buildPageHelperBootstrap } from "../src/aiBrowserEngine.ts";
import type { CdpBrowserPool } from "../src/portal/cdpBrowser.ts";
import { PortalManager } from "../src/portal/index.ts";

// A small hermetic DOM. Run the shipped page helper rather than a parallel extractor in the tests.
class ElementStub {
  nodeType = 1;
  tagName: string;
  attrs: Record<string, string>;
  parentElement?: ElementStub;
  childNodes: (ElementStub | { nodeType: number; nodeValue: string })[];
  isConnected = true;
  shadowRoot?: ElementStub;
  contentDocument?: ElementStub;
  top = 10;
  constructor(tag: string, attributes: Record<string, string>, ...kids: (ElementStub | string)[]) {
    this.tagName = tag.toUpperCase();
    this.attrs = attributes;
    this.childNodes = kids.map(child => {
      if (typeof child === "string") return { nodeType: 3, nodeValue: child };
      child.parentElement = this;
      return child;
    });
  }
  get children() { return this.childNodes.filter(n => n instanceof ElementStub); }
  get textContent(): string { return this.childNodes.map(n => n instanceof ElementStub ? n.textContent : n.nodeValue).join(""); }
  get innerText() { return this.textContent; }
  get id() { return this.attrs.id; }
  getAttribute(key: string) { return this.attrs[key] ?? null; }
  hasAttribute(key: string) { return key in this.attrs; }
  getBoundingClientRect() { return { top: this.top, bottom: this.top + 20, left: 0, right: 320, width: 320, height: 20 }; }
  matches(selector: string): boolean {
    return selector.split(",").some(raw => {
      const term = raw.trim();
      if (term === "*" || term === `#${this.id}`) return true;
      if (term === 'input:not([type="hidden"])') return this.tagName === "INPUT" && this.attrs.type !== "hidden";
      const m = /^([\w-]+)?(?:\[([\w-]+)(?:="([^"]+)")?\])?$/.exec(term);
      return !!m && (!m[1] || m[1].toUpperCase() === this.tagName) &&
        (!m[2] || (m[3] === undefined ? this.hasAttribute(m[2]) : this.attrs[m[2]] === m[3]));
    });
  }
  closest(selector: string): ElementStub | null {
    return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null;
  }
  querySelectorAll(selector: string): ElementStub[] {
    return this.children.flatMap(el => [...(el.matches(selector) ? [el] : []), ...el.querySelectorAll(selector)]);
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}
const el = (tag: string, ...kids: (ElementStub | string)[]) => new ElementStub(tag, {}, ...kids);
const post = (author: string, body: string) => new ElementStub("div", { "data-testid": "cellInnerDiv" },
  el("article", new ElementStub("div", { "data-testid": "User-Name" }, author),
    new ElementStub("div", { "data-testid": "tweetText" }, el("span", body)), el("button", "Share post")));
function page(...children: ElementStub[]) {
  const document = Object.assign(el("html", ...children), { title: "Feed" });
  const window = { innerWidth: 1280, innerHeight: 800, scrollY: 0 };
  const getComputedStyle = (node: ElementStub) => ({ display: node.hasAttribute("hidden") ? "none" : "block", visibility: "visible", opacity: "1" });
  const context = { document, window, location: { href: "https://example.test/feed" }, getComputedStyle, URL };
  const evaluate = (code: string) => runInNewContext(code, context);
  const helper = evaluate(buildPageHelperBootstrap()) as {
    snapshot(opts?: Record<string, unknown>): { text: string; lines: string[]; omittedCount: number };
    describeTarget(target: string): { found: boolean; name?: string };
  };
  return { ...helper, window, evaluate };
}

test("dense navigation cannot displace author and post text or corrupt @e references", () => {
  const body = "正文".repeat(150) + " end-of-post";
  const helper = page(el("nav", ...Array.from({ length: 520 }, (_, i) => el("button", `button-${i}`))),
    el("main", post("Alice", body), post("Alice", body), post("Bob", "new update")));
  const snap = helper.snapshot({ maxChars: 1600 });
  assert.match(snap.text, /\[Readable Content\][\s\S]*Alice.*end-of-post[\s\S]*Bob.*new update/);
  assert.equal(snap.text.split("end-of-post").length, 2);
  assert.match(snap.text, /@e1 \[button\] "button-0"/);
  assert.equal(helper.describeTarget("@e1").name, "button-0");
  assert.ok(snap.omittedCount > 0);
  assert.equal(snap.lines.join("\n"), snap.text);
  assert.ok(snap.text.length <= 1600);
  assert.doesNotMatch(helper.snapshot({ extractText: false }).text, /Readable Content|end-of-post/);
});

test("readable extraction respects visibility, scopes, same-origin frames, shadow roots and private form data", () => {
  const offscreen = el("p", "offscreen body");
  offscreen.top = 2000;
  const shadow = el("div");
  shadow.shadowRoot = el("div", el("p", "shadow body"));
  const iframe = el("iframe");
  iframe.contentDocument = el("html", el("blockquote", "framed body"));
  const story = new ElementStub("section", { id: "story" }, new ElementStub("div", { role: "article" },
    el("p", "first paragraph"), el("p", "second paragraph"), el("button", "BUTTON_NOISE")),
    el("pre", "example code"), el("td", "row value"), el("li", "list value"),
    el("aside", el("p", "ASIDE_NOISE")), new ElementStub("div", { hidden: "" }, el("p", "HIDDEN_TEXT")),
    el("form", el("textarea", "DRAFT_TEXT")), el("script", "SCRIPT_TEXT"));
  const helper = page(el("nav", el("li", "NAV_NOISE")), el("main", story, offscreen), shadow, iframe);
  const readable = helper.snapshot().text.split("[Readable Content]")[1]?.split("\n\n")[0] ?? "";
  for (const value of ["first paragraph", "second paragraph", "example code", "row value", "list value", "shadow body", "framed body"]) {
    assert.ok(readable.includes(value), value);
  }
  assert.doesNotMatch(readable, /NOISE|DRAFT_TEXT|HIDDEN_TEXT|SCRIPT_TEXT|offscreen/);
  assert.match(helper.snapshot({ scope: "full_page" }).text, /offscreen body/);
  const inside = helper.snapshot({ scope: "subtree", root: "#story" }).text;
  assert.match(inside, /first paragraph/);
  assert.doesNotMatch(inside, /shadow body|framed body|offscreen body/);
  assert.doesNotMatch(helper.snapshot({ scope: "subtree", root: "#missing" }).text, /first paragraph|shadow body/);
});

test("post and snapshot budgets are independent and the returned lines never retain a hidden tail", () => {
  const helper = page(post("Writer", "x".repeat(8000)), el("button", "Read more"));
  for (const maxChars of [1, 95, 256, 1024, 16_000]) {
    const snap = helper.snapshot({ maxChars });
    assert.ok(snap.text.length <= maxChars);
    assert.equal(snap.lines.join("\n"), snap.text);
    if (maxChars >= 1024) {
      assert.match(snap.text, /x{400}/);
      assert.doesNotMatch(snap.text, /x{481}/);
      assert.equal(snap.text.match(/x{20,}/g)?.length, 1);
      assert.match(snap.text, /@e1 \[button\]/);
    }
  }
});

test("mixed prose, quoted posts and long whitespace survive without duplicating paragraphs or leaking passwords", () => {
  const password = Object.assign(new ElementStub("input", { type: "password" }), {
    type: "password", value: "PRIVATE_PASSWORD",
  });
  const helper = page(el("main", el("h1", "Report"), el("div", "Unstructured prose"),
    el("p", "Ordinary paragraph"),
    el("article", new ElementStub("div", { "data-testid": "User-Name" }, "Author"),
      new ElementStub("div", { "data-testid": "tweetText" }, " ".repeat(700) + "Outer message"),
      el("blockquote", new ElementStub("div", { "data-testid": "tweetText" }, "Quoted message"))),
    el("form", password), el("aside", el("div", "INVISIBLE_NOISE"))));
  const snapshot = helper.snapshot();
  const text = snapshot.text.split("[Readable Content]")[1]?.split("\n\n")[0] ?? "";
  assert.match(text, /Author.*Outer message/);
  for (const part of ["Quoted message", "Unstructured prose", "Ordinary paragraph"]) {
    assert.equal(text.split(part).length, 2, part);
  }
  assert.doesNotMatch(text, /INVISIBLE_NOISE/);
  assert.doesNotMatch(snapshot.text, /PRIVATE_PASSWORD/);
  assert.doesNotMatch(helper.snapshot({ extractText: false }).text, /PRIVATE_PASSWORD/);
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hp-read-"));
  const sessions = new Map<string, object>();
  const dom = page(post("Alice", "fresh words"), el("button", "Read"));
  const probes = { wheels: 0, snapshots: 0, failRead: false };
  const pool = {
    onPopupCreated: () => () => {}, onTargetDestroyed: () => () => {},
    resolveBinaryInfo: async () => ({ bin: "fixture" }),
    get: (id: string) => sessions.get(id),
    open: async (id: string, url: string) => {
      const info = { targetId: id, url, title: "Feed" };
      sessions.set(id, {
        ...info, portalId: id, viewportW: 1280, viewportH: 800,
        onNetworkChange: () => () => {}, onFrame: () => () => {}, getNetworkCount: () => 0,
        getDialog: () => null, getLatestFrame: () => null, setCursorOverlay() {},
        async refreshNavState() {}, async captureThumbnail() { return null; }, async captureOnce() { return null; },
        async wheelAt(_x: number, _y: number, _dx: number, dy: number) { probes.wheels++; dom.window.scrollY += dy; },
        async evalJson(script: string) {
          if (script.startsWith("window.scrollY")) return dom.window.scrollY;
          if (script.includes(").snapshot(")) {
            probes.snapshots++;
            if (probes.failRead) throw new Error("observation unavailable");
          }
          return dom.evaluate(script);
        },
      });
      return info;
    },
    close: (id: string) => sessions.delete(id), closeAll: () => sessions.clear(), shutdown: () => sessions.clear(),
  };
  const portal = new PortalManager({
    hostId: () => "host-test", getAgents: () => [], getFilesOptions: () => ({}),
    getTerminals: () => new Map(["__assistant__", "worker"].map(address => [address, { address }])),
    getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }), hasRemoteViewers: () => false,
    onPortalEvent() {}, stateDir: dir,
  });
  const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool, profileRoot: join(dir, "profile") });
  portal.bindAiBrowserEngine(engine);
  t.after(() => { engine.shutdown(); portal.stop(); rmSync(dir, { recursive: true, force: true }); });
  const open = async (agentKey?: string, actor?: "agent" | "user") => {
    const r = await engine.act({ op: "open", url: "https://example.test/feed", explicitCreate: true, agentKey, actor });
    assert.ok(r.ok, r.note);
    return r.spaceId;
  };
  const owner = async (id: string) => (await engine.getStatus()).spaces.find(s => s.id === id)?.ownerAgentId;
  const visibleKey = (id: string) => portal.listPortals().find(item => item.aiBrowserSpaceId === id)?.agentKey;
  return { engine, open, owner, visibleKey, probes };
}

test("scroll observes exactly once when requested, keeps motion evidence and never replays after a failed read", async t => {
  const { engine, open, probes } = fixture(t);
  const spaceId = await open();
  const scroll = { op: "scroll", spaceId, deltaY: 150, snapshotAfter: true, maxChars: 640 } as const;
  const first = await engine.act(scroll);
  assert.deepEqual(first.value, { beforeY: 0, afterY: 150, moved: true });
  assert.ok(first.cursor);
  assert.match(first.snapshot ?? "", /fresh words/);
  assert.equal(first.snapshotId, "s1:g1");
  assert.equal((await engine.act({ ...scroll, snapshotAfter: false })).snapshot, undefined);
  assert.equal(probes.snapshots, 1);
  probes.failRead = true;
  const last = await engine.act(scroll);
  assert.ok(last.ok && !last.snapshot && last.note);
  assert.deepEqual(last.value, { beforeY: 300, afterY: 450, moved: true });
  assert.equal(probes.wheels, 3);
  assert.equal(probes.snapshots, 2);
});

test("browser.run passes through snapshot and wheel options, and binds an existing anonymous task", async t => {
  const { engine, open, owner, visibleKey, probes } = fixture(t);
  const spaceId = await open();
  const r = await engine.runScript({ agentKey: "__assistant__", spaceId, script: `
    const page = (await taskSpace()).page("p1");
    const plain = await page.snapshot({extractText: false});
    const next = await page.scroll(100, 0, {snapshotAfter: true, maxChars: 500});
    const wheel = await page.mouse.wheel(0, 50, {snapshotAfter: true, extractText: false});
    return [plain, next.snapshot, wheel.snapshot];` });
  assert.ok(r.ok, r.error);
  const [plain, next, wheel] = r.result as string[];
  assert.doesNotMatch(plain!, /Readable Content/);
  assert.match(next!, /Readable Content/);
  assert.ok(next!.length <= 500);
  assert.doesNotMatch(wheel!, /Readable Content/);
  assert.equal(probes.wheels, 2);
  assert.equal(await owner(spaceId), "__assistant__");
  assert.equal(visibleKey(spaceId), "__assistant__");
});

test("act and run preserve reserved and canonical owners without letting anonymous or conflicting calls replace them", async t => {
  const { engine, open, owner, visibleKey } = fixture(t);
  for (const [key, expected] of [["__assistant__", "__assistant__"], ["worker", "host-test/hc:worker"], ["host-test/hc:w2", "host-test/hc:w2"]] as const) {
    const spaceId = await open();
    assert.equal((await engine.act({ op: "snapshot", spaceId, agentKey: key })).ok, true);
    assert.equal(await owner(spaceId), key);
    assert.equal(visibleKey(spaceId), expected);
    await engine.act({ op: "snapshot", spaceId });
    assert.equal((await engine.act({ op: "scroll", spaceId })).code, "SPACE_LEASE_CONFLICT");
    assert.equal((await engine.act({ op: "scroll", spaceId, agentKey: "foreign" })).code, "SPACE_LEASE_CONFLICT");
    const rogue = await engine.runScript({ spaceId, agentKey: "foreign", script: "return 1" });
    assert.equal(rogue.errorCode, "SPACE_LEASE_CONFLICT");
    assert.equal(await owner(spaceId), key);
    assert.equal(visibleKey(spaceId), expected);
  }
  const id = await open();
  assert.ok((await engine.runScript({ spaceId: id, agentKey: "__assistant__", script: "return 1" })).ok);
  assert.equal(visibleKey(id), "__assistant__");
  const userSpace = await open("__assistant__", "user");
  assert.equal(await owner(userSpace), "__assistant__");
  assert.equal(visibleKey(userSpace), "__assistant__");
});

test("rejected revisions never claim a space and a later claim replaces stale portal attribution after finish", async t => {
  const { engine, open, owner, visibleKey } = fixture(t);
  const id = await open();
  const bad = await engine.act({ op: "snapshot", spaceId: id, agentKey: "wrong", expectedRevision: -1 });
  assert.equal(bad.code, "REVISION_CONFLICT");
  assert.equal(await owner(id), undefined);
  await engine.act({ op: "tabs", tabAction: "list", spaceId: id, agentKey: "worker" });
  assert.equal(await owner(id), "worker");
  await engine.act({ op: "finish", spaceId: id, keep: ["p1"], agentKey: "worker" });
  assert.equal(await owner(id), undefined);
  await engine.act({ op: "resume", spaceId: id, actor: "user", agentKey: "__assistant__" });
  assert.equal(await owner(id), "__assistant__");
  assert.equal(visibleKey(id), "__assistant__");
});

test("switching extraction or subtree never leaks previous content through removed diff lines", async t => {
  const { engine, open } = fixture(t);
  const spaceId = await open();
  const snap = { op: "snapshot", spaceId } as const;
  const initial = await engine.act(snap);
  assert.match(initial.snapshot!, /Readable Content/);
  const legacy = await engine.act({ ...snap, extractText: false, diff: true });
  assert.doesNotMatch(legacy.snapshot!, /Readable Content/);
  await engine.act(snap);
  const missing = await engine.act({ ...snap, scope: "subtree", root: "#missing", diff: true });
  assert.doesNotMatch(missing.snapshot!, /fresh words|Alice|@e1/);
});

test("the first concurrent owner wins across 128 agents and named taskSpace reuses an unowned target", async t => {
  const { engine, open, owner, visibleKey } = fixture(t);
  const spaceId = await open();
  const results = await Promise.all(Array.from({ length: 128 }, (_, i) => engine.act({
    op: "tabs", tabAction: "list", spaceId, agentKey: `reader-${i}`,
  })));
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(results.filter(r => r.code === "SPACE_LEASE_CONFLICT").length, 127);
  assert.equal(await owner(spaceId), "reader-0");
  assert.equal(visibleKey(spaceId), "reader-0");
  const other = await open();
  const run = await engine.runScript({ agentKey: "__assistant__", script: `return (await taskSpace(${JSON.stringify(other)})).spaceId` });
  assert.equal(run.result, other);
  assert.equal(visibleKey(other), "__assistant__");
});
