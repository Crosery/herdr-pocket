import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import type { AgentModelOption } from "@herdr-pocket/protocol";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import {
  AiBrowserEngine,
  buildPageHelperBootstrap,
  resolveWaitForFunctionArgs,
} from "../src/aiBrowserEngine.ts";
import { findCatalogMatch } from "../src/models.ts";
import {
  buildCleanChromiumUserAgent,
  buildChromiumLaunchArgs,
  CdpSession,
  clampMaxBodyBytes,
  DEFAULT_ACCEPT_LANGUAGE,
  DEFAULT_MAX_BODY_CHARS,
  MAX_BODY_CHARS_HARD_CAP,
  MAX_NETWORK_ENTRIES,
  parseCdpKeyChord,
  resolveUaFromBrowserVersion,
  STEALTH_NEW_DOCUMENT_SCRIPT,
  type CdpBrowserPool,
} from "../src/portal/cdpBrowser.ts";
import { readJsonlModelAndThinkingTail } from "../src/uniflo.ts";

// ---------------------------------------------------------------------------
// Minimal deterministic mock CDP session & pool for engine-level tests
// ---------------------------------------------------------------------------

interface MockRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

class MockDomElement {
  tagName: string;
  id: string;
  className: string;
  attrs: Record<string, string>;
  innerText: string;
  textContent: string;
  value?: string;
  type?: string;
  isContentEditable?: boolean;
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  selectCalled = false;
  focused = false;
  rect: MockRect;
  parentNode: MockDomElement | null = null;
  children: MockDomElement[] = [];
  isConnected = true;
  ownerDocument: unknown = null;
  contentDocument?: unknown;
  private contentDocGetter?: () => unknown;

  constructor(spec: {
    tag: string;
    id?: string;
    className?: string;
    attrs?: Record<string, string>;
    text?: string;
    value?: string;
    type?: string;
    isContentEditable?: boolean;
    rect?: MockRect;
    contentDocument?: unknown;
    contentDocGetter?: () => unknown;
  }) {
    this.tagName = spec.tag.toUpperCase();
    this.id = spec.id ?? "";
    this.className = spec.className ?? "";
    this.attrs = { ...(spec.attrs ?? {}) };
    if (this.id) this.attrs.id = this.id;
    if (this.className) this.attrs.class = this.className;
    if (spec.type) {
      this.type = spec.type;
      this.attrs.type = spec.type;
    }
    this.innerText = spec.text ?? "";
    this.textContent = spec.text ?? "";
    if (spec.value !== undefined) this.value = spec.value;
    if (spec.isContentEditable) this.isContentEditable = true;
    this.rect = spec.rect ?? { left: 20, top: 20, width: 120, height: 32 };
    this.contentDocGetter = spec.contentDocGetter;
    if (spec.contentDocGetter) {
      Object.defineProperty(this, "contentDocument", {
        get: spec.contentDocGetter,
        configurable: true,
      });
    } else if (spec.contentDocument !== undefined) {
      this.contentDocument = spec.contentDocument;
    }
  }

  appendChild(child: MockDomElement): MockDomElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name]! : null;
  }

  getBoundingClientRect() {
    return {
      left: this.rect.left,
      top: this.rect.top,
      right: this.rect.left + this.rect.width,
      bottom: this.rect.top + this.rect.height,
      width: this.rect.width,
      height: this.rect.height,
    };
  }

  scrollIntoView(): void {}

  focus(): void {
    this.focused = true;
  }

  select(): void {
    this.selectCalled = true;
    if (typeof this.value === "string") {
      this.selectionStart = 0;
      this.selectionEnd = this.value.length;
    }
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  contains(other: unknown): boolean {
    if (other === this) return true;
    for (const c of this.children) {
      if (c === other || c.contains(other)) return true;
    }
    return false;
  }

  matches(sel: string): boolean {
    return matchesSel(this, sel);
  }

  closest(sel: string): MockDomElement | null {
    let cur: MockDomElement | null = this;
    while (cur) {
      if (matchesSel(cur, sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  dispatchEvent(_ev: unknown): boolean {
    return true;
  }
}

function matchesSel(el: MockDomElement, selector: string): boolean {
  const parts = selector
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const tag = el.tagName.toLowerCase();
  for (const part of parts) {
    if (part === "*") return true;
    if (part === 'input:not([type="hidden"])') {
      if (tag === "input" && (el.type ?? "").toLowerCase() !== "hidden") return true;
      continue;
    }
    if (part.startsWith("[") && part.endsWith("]")) {
      const inner = part.slice(1, -1);
      const eq = inner.indexOf("=");
      if (eq < 0) {
        if (el.getAttribute(inner) !== null) return true;
      } else {
        const k = inner.slice(0, eq).trim();
        const v = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
        if (el.getAttribute(k) === v) return true;
      }
      continue;
    }
    const bIdx = part.indexOf("[");
    let head = part;
    let attrSpec: string | null = null;
    if (bIdx >= 0 && part.endsWith("]")) {
      head = part.slice(0, bIdx);
      attrSpec = part.slice(bIdx + 1, -1);
    }
    const segs = head.split(".");
    const wantHead = segs[0] ?? "";
    const wantClasses = segs.slice(1);
    if (wantHead.startsWith("#")) {
      if (el.id !== wantHead.slice(1)) continue;
    } else if (wantHead && wantHead !== "*" && wantHead.toLowerCase() !== tag) {
      continue;
    }
    const elClasses = el.className.split(/\s+/).filter(Boolean);
    if (wantClasses.some((c) => !elClasses.includes(c))) continue;
    if (attrSpec) {
      const eq = attrSpec.indexOf("=");
      if (eq < 0) {
        if (el.getAttribute(attrSpec) === null) continue;
      } else {
        const k = attrSpec.slice(0, eq).trim();
        const v = attrSpec.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
        if (el.getAttribute(k) !== v) continue;
      }
    }
    return true;
  }
  return false;
}

class MockEngineSession {
  portalId: string;
  targetId: string;
  url: string;
  title = "Test Page";
  viewportW = 1280;
  viewportH = 820;
  closed = false;
  elements: MockDomElement[] = [];
  elementFromPointImpl: ((x: number, y: number) => MockDomElement | null) | null = null;
  fetchImpl: ((url: string, init: Record<string, unknown>) => Promise<{
    ok: boolean;
    status: number;
    statusText: string;
    url: string;
    headers: Map<string, string>;
    text: () => Promise<string>;
    arrayBuffer: () => Promise<ArrayBuffer>;
  }>) | null = null;
  selectionSelectedEl: MockDomElement | null = null;
  simulateBrokenSelectAll = false;
  lastCapturePngOpts: unknown = null;
  lastGetNetworkBodyCall: { requestId: string; opts?: { maxBytes?: number; saveAs?: string } } | null = null;
  networkBodyPayload: { body: string; base64Encoded?: boolean; mimeType?: string } = {
    body: '{"ok":true}',
    base64Encoded: false,
    mimeType: "application/json",
  };
  calls: Array<{ method: string; args: unknown[] }> = [];
  private domWindow: Record<string, unknown>;

  constructor(portalId: string, targetId: string, url: string) {
    this.portalId = portalId;
    this.targetId = targetId;
    this.url = url;
    this.domWindow = {
      innerWidth: 1280,
      innerHeight: 820,
      getSelection: () => ({
        selectAllChildren: (el: MockDomElement) => {
          this.selectionSelectedEl = el;
        },
      }),
    };
  }

  setCursorOverlay(): void {}
  onNetworkChange() {
    return () => {};
  }
  getDialog() {
    return null;
  }
  getNetworkCount() {
    return 0;
  }
  listNetwork() {
    return [];
  }
  clearNetwork() {}
  async refreshNavState() {}
  async captureOnce() {
    return null;
  }
  async captureThumbnail() {
    return null;
  }
  async waitForLoadSignal() {}
  close() {
    this.closed = true;
  }

  async capturePng(opts?: { fullPage?: boolean; clip?: { x: number; y: number; width: number; height: number; scale?: number } }): Promise<string> {
    this.lastCapturePngOpts = opts;
    this.calls.push({ method: "capturePng", args: [opts] });
    return Buffer.from("fake-png-bytes").toString("base64");
  }

  async getNetworkBody(requestId: string, opts?: { maxBytes?: number; saveAs?: string }) {
    this.lastGetNetworkBodyCall = { requestId, opts };
    const raw = this.networkBodyPayload.body;
    let savedPath: string | undefined;
    if (opts?.saveAs) {
      mkdirSync(join(opts.saveAs, ".."), { recursive: true });
      writeFileSync(opts.saveAs, this.networkBodyPayload.base64Encoded ? Buffer.from(raw, "base64") : raw, "utf8");
      savedPath = opts.saveAs;
    }
    const limit = clampMaxBodyBytes(opts?.maxBytes);
    const truncated = raw.length > limit;
    const body = truncated ? raw.slice(0, limit) : raw;
    return {
      requestId,
      url: this.url,
      status: 200,
      mimeType: this.networkBodyPayload.mimeType ?? "text/plain",
      base64Encoded: Boolean(this.networkBodyPayload.base64Encoded),
      body,
      ...(truncated ? { truncated: true } : {}),
      ...(savedPath ? { savedPath } : {}),
    };
  }

  async clickPoint(x: number, y: number, opts?: { clickCount?: number }) {
    this.calls.push({ method: "clickPoint", args: [x, y, opts] });
  }

  async hoverPoint(x: number, y: number) {
    this.calls.push({ method: "hoverPoint", args: [x, y] });
  }

  async pressKey(chord: string) {
    this.calls.push({ method: "pressKey", args: [chord] });
    // Simulate real input clearing behavior for fill() regression testing
    const active = this.elements.find((e) => e.focused) ?? this.elements[0];
    if (!active) return;
    if (chord === "ControlOrMeta+a") {
      if (!this.simulateBrokenSelectAll) {
        if (typeof active.value === "string") {
          active.selectionStart = 0;
          active.selectionEnd = active.value.length;
        } else if (active.isContentEditable) {
          this.selectionSelectedEl = active;
        }
      }
    } else if (chord === "Backspace") {
      if (typeof active.value === "string") {
        if (active.selectionStart === 0 && active.selectionEnd === active.value.length) {
          active.value = "";
          active.selectionStart = 0;
          active.selectionEnd = 0;
        } else if (active.value.length > 0) {
          // Simulates macOS broken Meta+a: Backspace only deletes 1 char instead of all!
          active.value = active.value.slice(0, -1);
        }
      } else if (active.isContentEditable) {
        if (this.selectionSelectedEl === active) {
          active.textContent = "";
          active.innerText = "";
          this.selectionSelectedEl = null;
        } else if (active.textContent.length > 0) {
          active.textContent = active.textContent.slice(0, -1);
          active.innerText = active.textContent;
        }
      }
    }
  }

  async insertText(text: string) {
    this.calls.push({ method: "insertText", args: [text] });
    const active = this.elements.find((e) => e.focused) ?? this.elements[0];
    if (!active) return;
    if (typeof active.value === "string") {
      active.value += text;
    } else if (active.isContentEditable) {
      active.textContent += text;
      active.innerText = active.textContent;
    }
  }

  async evalJson<T = unknown>(expression: string): Promise<T> {
    this.calls.push({ method: "evalJson", args: [expression.slice(0, 64)] });
    const allFlat = (): MockDomElement[] => {
      const out: MockDomElement[] = [];
      const walk = (arr: MockDomElement[]) => {
        for (const el of arr) {
          out.push(el);
          if (el.children.length) walk(el.children);
        }
      };
      walk(this.elements);
      return out;
    };
    const fakeDocument = {
      get title() {
        return "";
      },
      get activeElement() {
        const flat = allFlat();
        return flat.find((e) => e.focused) ?? flat[0] ?? null;
      },
      body: {
        get innerText() {
          return allFlat().map((e) => e.innerText).join(" ");
        },
      },
      querySelectorAll: (sel: string) => allFlat().filter((el) => matchesSel(el, sel)),
      querySelector: (sel: string) => allFlat().find((el) => matchesSel(el, sel)) ?? null,
      elementFromPoint: (x: number, y: number) =>
        this.elementFromPointImpl ? this.elementFromPointImpl(x, y) : null,
    };
    const fakeFetch = this.fetchImpl ?? (async (url: string) => ({
      ok: true,
      status: 200,
      statusText: "OK",
      url,
      headers: new Map([["content-type", "text/plain"]]),
      text: async () => "ok",
      arrayBuffer: async () => new TextEncoder().encode("ok").buffer,
    }));
    const fn = new Function(
      "window",
      "document",
      "location",
      "getComputedStyle",
      "Event",
      "fetch",
      "AbortController",
      "btoa",
      `return (${expression});`,
    );
    return (await fn(
      this.domWindow,
      fakeDocument,
      { href: this.url },
      () => ({ display: "block", visibility: "visible", opacity: "1" }),
      class FakeEvent {
        type: string;
        constructor(t: string) {
          this.type = t;
        }
      },
      fakeFetch,
      AbortController,
      (bin: string) => Buffer.from(bin, "binary").toString("base64"),
    )) as T;
  }

  async rawCdp(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method: "rawCdp", args: [method, params] });
    if (method === "Runtime.evaluate" && typeof params.expression === "string") {
      const value = await this.evalJson(params.expression);
      return { result: { value } };
    }
    return {};
  }
}

class MockEnginePool {
  sessions = new Map<string, MockEngineSession>();
  private seq = 1;
  onPopupCreated() {
    return () => {};
  }
  onTargetDestroyed() {
    return () => {};
  }
  onBrowserEvent() {
    return () => {};
  }
  get(key: string) {
    return this.sessions.get(key);
  }
  async open(portalKey: string, url: string) {
    const s = new MockEngineSession(portalKey, `tgt-${this.seq++}`, url);
    this.sessions.set(portalKey, s);
    return s;
  }
  close(key: string) {
    this.sessions.get(key)?.close();
    this.sessions.delete(key);
  }
  async browserCdp() {
    return {};
  }
  async resolveBinaryInfo() {
    return { bin: "/fake/chrome", isHeadlessShell: false, backend: "system" };
  }
}

// ---------------------------------------------------------------------------
// 1. CDP Stealth Giveaways & macOS selectAll Key Commands
// ---------------------------------------------------------------------------

describe("Ego-Browser parity: CDP stealth, real Browser.getVersion UA, and macOS Meta+a selectAll", () => {
  test("DEFAULT_ACCEPT_LANGUAGE has bare tags (zero double-q weights), UA uses real Browser.getVersion, and stealth patches Navigator.prototype.webdriver without fake chrome.runtime", async () => {
    assert.equal(DEFAULT_ACCEPT_LANGUAGE, "zh-CN,zh,en-US,en");
    assert.equal(/;q=/i.test(DEFAULT_ACCEPT_LANGUAGE), false, "acceptLanguage must NOT contain ;q= weights");

    // Fallback UA must no longer hardcode stale Chrome/134.0.6998.166
    const fallbackUa = buildCleanChromiumUserAgent("", "darwin");
    assert.equal(fallbackUa.includes("134.0.6998.166"), false, "fallback UA must not hardcode stale Chrome/134.0.6998.166");
    const fallbackMajor = Number(/\bChrome\/(\d+)\./.exec(fallbackUa)?.[1] ?? "0");
    assert.ok(fallbackMajor >= 140, `fallback UA should use a modern Chrome version, got ${fallbackUa}`);

    // resolveUaFromBrowserVersion prefers real Browser.getVersion product/userAgent and strips HeadlessChrome
    const fromRealVer = resolveUaFromBrowserVersion(
      {
        product: "HeadlessChrome/146.0.7680.12",
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/146.0.7680.12 Safari/537.36",
      },
      "darwin",
    );
    assert.equal(fromRealVer.cleanUa.includes("Headless"), false);
    assert.ok(fromRealVer.cleanUa.includes("Chrome/146.0.7680.12"));
    assert.equal(fromRealVer.userAgentMetadata.fullVersion, "146.0.7680.12");

    // buildChromiumLaunchArgs omits --user-agent when userAgent is omitted (so Chrome exposes real version)
    const noUaArgs = buildChromiumLaunchArgs({
      isHeadlessShell: false,
      runtimeDir: "/tmp/hp-rt",
      viewportW: 1280,
      viewportH: 820,
      needsNoSandbox: false,
    });
    assert.equal(noUaArgs.some((a) => a.startsWith("--user-agent=")), false);

    // Execute STEALTH_NEW_DOCUMENT_SCRIPT in an isolated VM with real prototype chain
    class FakeNavigator {}
    Object.defineProperty(FakeNavigator.prototype, "webdriver", {
      get: () => true,
      configurable: true,
    });
    const fakeNav = new FakeNavigator();
    const fakeWin: Record<string, unknown> = {};
    const ctx = vm.createContext({
      Navigator: FakeNavigator,
      navigator: fakeNav,
      window: fakeWin,
    });
    vm.runInContext(STEALTH_NEW_DOCUMENT_SCRIPT, ctx);
    assert.equal(
      Object.prototype.hasOwnProperty.call(fakeNav, "webdriver"),
      false,
      "webdriver must be patched on Navigator.prototype, NOT as an own property on navigator",
    );
    assert.equal(
      (fakeNav as unknown as { webdriver: unknown }).webdriver,
      undefined,
      "Navigator.prototype.webdriver getter must return undefined",
    );
    assert.equal(
      fakeWin.chrome,
      undefined,
      "stealth script must NOT inject a fake empty window.chrome.runtime = {} object",
    );

    // Live mock CDP WebSocket check: verify exact wire calls sent by CdpSession.connect()
    const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    wss.on("connection", (ws: WsSocket) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
        seen.push({ method: msg.method, params: msg.params ?? {} });
        if (msg.method === "Browser.getVersion") {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                product: "HeadlessChrome/145.0.7632.88",
                userAgent:
                  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/145.0.7632.88 Safari/537.36",
              },
            }),
          );
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });

    const port = (wss.address() as AddressInfo).port;
    const session = new CdpSession("p-stealth", "t-stealth", "about:blank");
    try {
      await session.connect(`ws://127.0.0.1:${port}`, { skipInitialNavigate: true });
      const uaCall = seen.find((c) => c.method === "Emulation.setUserAgentOverride");
      assert.ok(uaCall, "connect must call Emulation.setUserAgentOverride");
      assert.equal(uaCall.params.acceptLanguage, "zh-CN,zh,en-US,en");
      assert.equal(/;q=/i.test(String(uaCall.params.acceptLanguage)), false);
      assert.match(String(uaCall.params.userAgent), /Chrome\/145\.0\.7632\.88/);
      assert.equal(/headless/i.test(String(uaCall.params.userAgent)), false);

      const stealthCall = seen.find((c) => c.method === "Page.addScriptToEvaluateOnNewDocument");
      assert.ok(stealthCall, "connect must inject stealth script");
      const src = String(stealthCall.params.source ?? "");
      assert.ok(src.includes("Navigator.prototype"), "stealth script must patch Navigator.prototype");
      assert.equal(src.includes("chrome.runtime"), false, "stealth script must not inject empty window.chrome.runtime");

      // Also verify pressKey("Meta+a") dispatches commands: ["selectAll"] on darwin
      seen.length = 0;
      await session.pressKey("Meta+a");
      const rawDown = seen.find((c) => c.method === "Input.dispatchKeyEvent" && c.params.type === "rawKeyDown");
      assert.ok(rawDown, "pressKey('Meta+a') must dispatch rawKeyDown");
      if (process.platform === "darwin") {
        assert.deepEqual(rawDown.params.commands, ["selectAll"]);
      }
    } finally {
      session.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  test("parseCdpKeyChord attaches commands: ['selectAll'] for Meta+a and ControlOrMeta+a on darwin (and omits on win32/linux)", () => {
    const macMetaA = parseCdpKeyChord("Meta+a", [], "darwin");
    assert.equal(macMetaA.modifiers, 4);
    assert.deepEqual(macMetaA.commands, ["selectAll"]);

    const macCtrlOrMetaA = parseCdpKeyChord("ControlOrMeta+a", [], "darwin");
    assert.equal(macCtrlOrMetaA.modifiers, 4);
    assert.deepEqual(macCtrlOrMetaA.commands, ["selectAll"]);

    const winCtrlOrMetaA = parseCdpKeyChord("ControlOrMeta+a", [], "win32");
    assert.equal(winCtrlOrMetaA.modifiers, 2);
    assert.equal(winCtrlOrMetaA.commands, undefined);

    const linuxCtrlOrMetaA = parseCdpKeyChord("ControlOrMeta+a", [], "linux");
    assert.equal(linuxCtrlOrMetaA.modifiers, 2);
    assert.equal(linuxCtrlOrMetaA.commands, undefined);
  });
});

// ---------------------------------------------------------------------------
// 2. macOS fill() clearing fallback, click/dblclick hit-test, snapshot(),
//    fetch/net_body 2 MiB & saveAs, screenshot clip, waitForFunction, console.log
// ---------------------------------------------------------------------------

describe("Ego-Browser parity: fill(), hit-test, snapshot(), fetch/net_body, screenshot clip, waitForFunction, sandbox console.log", () => {
  test("fill() never concatenates into stale text even when Meta+a fails to select (input + contenteditable fallbacks)", async () => {
    const pool = new MockEnginePool();
    const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool });
    const opened = await engine.act({ op: "open", url: "https://example.test/chat", agentKey: "agent-1" });
    const sess = [...pool.sessions.values()][0]!;
    sess.simulateBrokenSelectAll = true;

    const inputEl = new MockDomElement({
      tag: "input",
      id: "thread-name",
      type: "text",
      value: "只回复：旧标题内容不应残留",
      rect: { left: 40, top: 40, width: 240, height: 32 },
    });
    const editorEl = new MockDomElement({
      tag: "div",
      id: "rich-editor",
      attrs: { contenteditable: "true" },
      isContentEditable: true,
      text: "stale rich editor content",
      rect: { left: 40, top: 100, width: 320, height: 80 },
    });
    sess.elements = [inputEl, editorEl];

    const r1 = await engine.act({
      op: "fill",
      spaceId: opened.spaceId,
      target: "#thread-name",
      value: "栖枝临时验证",
      agentKey: "agent-1",
    });
    assert.equal(r1.ok, true);
    assert.equal(inputEl.selectCalled, true, "fallback must invoke el.select() when stale text remained");
    assert.equal(inputEl.value, "栖枝临时验证", "fill() must cleanly replace stale input text without concatenation");

    inputEl.focused = false;
    const r2 = await engine.act({
      op: "fill",
      spaceId: opened.spaceId,
      target: "#rich-editor",
      value: "fresh editor text",
      agentKey: "agent-1",
    });
    assert.equal(r2.ok, true);
    assert.equal(editorEl.textContent, "fresh editor text", "fill() must cleanly replace contenteditable text via Selection.selectAllChildren");
  });

  test("click() / dblclick() fail cleanly with INTERCEPTED_BY_ELEMENT when blocked by modal backdrop, allow descendants/shared labels, and honor force: true", async () => {
    const pool = new MockEnginePool();
    const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool });
    const opened = await engine.act({ op: "open", url: "https://example.test/app", agentKey: "agent-1" });
    const sess = [...pool.sessions.values()][0]!;

    const newChatBtn = new MockDomElement({
      tag: "button",
      id: "new-chat",
      text: "新建对话",
      rect: { left: 20, top: 20, width: 120, height: 36 },
    });
    const iconSpan = new MockDomElement({
      tag: "span",
      className: "btn-icon",
      text: "+",
      rect: { left: 30, top: 26, width: 16, height: 16 },
    });
    newChatBtn.appendChild(iconSpan);

    const searchDialog = new MockDomElement({
      tag: "div",
      id: "search-dialog",
      className: "modal-backdrop",
      attrs: { role: "dialog" },
      text: "搜索对话",
      rect: { left: 0, top: 0, width: 1280, height: 820 },
    });
    sess.elements = [newChatBtn, searchDialog];

    // Blocked by unrelated modal backdrop #search-dialog
    sess.elementFromPointImpl = () => searchDialog;
    const blockedClick = await engine.act({
      op: "click",
      spaceId: opened.spaceId,
      target: "#new-chat",
      agentKey: "agent-1",
    });
    assert.equal(blockedClick.ok, false);
    assert.equal(blockedClick.code, "INTERCEPTED_BY_ELEMENT");
    assert.match(blockedClick.note ?? "", /#search-dialog/);
    assert.equal(
      sess.calls.filter((c) => c.method === "clickPoint").length,
      0,
      "blocked click must dispatch ZERO clickPoint calls",
    );

    const blockedDbl = await engine.act({
      op: "dblclick",
      spaceId: opened.spaceId,
      target: "#new-chat",
      agentKey: "agent-1",
    });
    assert.equal(blockedDbl.ok, false);
    assert.equal(blockedDbl.code, "INTERCEPTED_BY_ELEMENT");

    // Inside runScript, page.click() rejects with INTERCEPTED_BY_ELEMENT
    const scriptBlocked = await engine.runScript({
      spaceId: opened.spaceId,
      agentKey: "agent-1",
      script: `
        const sp = await taskSpace(${JSON.stringify(opened.spaceId)});
        await sp.page("p1").click("#new-chat");
      `,
    });
    assert.equal(scriptBlocked.ok, false);
    assert.match(scriptBlocked.error ?? "", /INTERCEPTED_BY_ELEMENT|#search-dialog/);

    // force: true bypasses hit-test
    const forced = await engine.act({
      op: "click",
      spaceId: opened.spaceId,
      target: "#new-chat",
      force: true,
      agentKey: "agent-1",
    });
    assert.equal(forced.ok, true);
    assert.equal(sess.calls.filter((c) => c.method === "clickPoint").length, 1);

    // Child descendant inside button passes hit-test cleanly
    sess.elementFromPointImpl = () => iconSpan;
    const childHit = await engine.act({
      op: "click",
      spaceId: opened.spaceId,
      target: "#new-chat",
      agentKey: "agent-1",
    });
    assert.equal(childHit.ok, true);
  });

  test("snapshot() supports scope='only_within_viewport', raised node caps (220/400), same-origin iframe traversal with SecurityError isolation, and semantic landmarks/text blocks", async () => {
    const pool = new MockEnginePool();
    const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool });
    const opened = await engine.act({ op: "open", url: "https://example.test/clone", agentKey: "agent-1" });
    const sess = [...pool.sessions.values()][0]!;

    // 1. Same-origin iframe + cross-origin iframe (throws SecurityError) + semantic landmarks/text
    const innerBtn = new MockDomElement({
      tag: "button",
      id: "iframe-send",
      text: "Send Inside Iframe",
      rect: { left: 10, top: 15, width: 100, height: 30 },
    });
    const fakeIframeDoc = {
      defaultView: {
        frameElement: null as MockDomElement | null,
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      },
      querySelectorAll: (sel: string) => [innerBtn].filter((el) => matchesSel(el, sel)),
    };
    const sameOriginIframe = new MockDomElement({
      tag: "iframe",
      id: "same-origin-frame",
      rect: { left: 100, top: 200, width: 400, height: 300 },
      contentDocument: fakeIframeDoc,
    });
    fakeIframeDoc.defaultView.frameElement = sameOriginIframe;
    innerBtn.ownerDocument = fakeIframeDoc;

    const crossOriginIframe = new MockDomElement({
      tag: "iframe",
      id: "cross-origin-frame",
      rect: { left: 520, top: 200, width: 300, height: 200 },
      contentDocGetter: () => {
        const err = new Error("Blocked a frame with origin");
        err.name = "SecurityError";
        throw err;
      },
    });

    const heading4 = new MockDomElement({ tag: "h4", text: "Section Heading H4", rect: { left: 10, top: 10, width: 200, height: 24 } });
    const para = new MockDomElement({ tag: "p", text: "Readable body copy explaining the feature.", rect: { left: 10, top: 50, width: 400, height: 20 } });
    const heroImg = new MockDomElement({ tag: "img", attrs: { alt: "Gemini Hero Illustration" }, rect: { left: 10, top: 80, width: 120, height: 80 } });
    const dialogEl = new MockDomElement({ tag: "div", attrs: { role: "dialog", "aria-label": "Model Settings" }, text: "Model Settings", rect: { left: 300, top: 100, width: 300, height: 200 } });
    const belowFoldBtn = new MockDomElement({ tag: "button", text: "Below Fold Button", rect: { left: 10, top: 1800, width: 120, height: 32 } });

    sess.elements = [heading4, para, heroImg, dialogEl, sameOriginIframe, crossOriginIframe, belowFoldBtn];

    const vpSnap = await engine.act({
      op: "snapshot",
      spaceId: opened.spaceId,
      scope: "only_within_viewport",
      agentKey: "agent-1",
    });
    assert.equal(vpSnap.ok, true);
    const snapText = vpSnap.snapshot ?? "";
    assert.ok(snapText.includes("Send Inside Iframe"), "snapshot must traverse same-origin iframe.contentDocument");
    assert.ok(snapText.includes("[160,230]"), "same-origin iframe coordinates must be translated to top-level viewport");
    assert.ok(snapText.includes("Section Heading H4"), "snapshot must include h4-h6 headings");
    assert.ok(snapText.includes("Readable body copy explaining the feature."), "snapshot must include readable <p> blocks");
    assert.ok(snapText.includes("Gemini Hero Illustration"), "snapshot must include img[alt]");
    assert.ok(snapText.includes("Model Settings"), "snapshot must include [role=dialog]");
    assert.equal(snapText.includes("Below Fold Button"), false, "scope='only_within_viewport' must filter below-fold nodes");
    assert.ok(snapText.includes("more content below the viewport"), "viewport snapshot must report below-fold count");

    // 2. Node cap verification: viewport=220, full_page=400
    const manyBtns = Array.from({ length: 450 }, (_, i) =>
      new MockDomElement({
        tag: "button",
        text: `Btn ${i + 1}`,
        rect: { left: 10, top: 10 + (i % 20) * 20, width: 80, height: 18 },
      }),
    );
    sess.elements = manyBtns;
    const capVp = await engine.act({
      op: "snapshot",
      spaceId: opened.spaceId,
      scope: "only_within_viewport",
      maxChars: 200_000,
      agentKey: "agent-1",
    });
    assert.ok(capVp.snapshot?.includes("@e220 "), "viewport cap should reach 220 nodes");
    assert.equal(capVp.snapshot?.includes("@e221 "), false, "viewport cap should stop at 220 nodes");

    const capFull = await engine.act({
      op: "snapshot",
      spaceId: opened.spaceId,
      scope: "full_page",
      maxChars: 200_000,
      agentKey: "agent-1",
    });
    assert.ok(capFull.snapshot?.includes("@e400 "), "full_page cap should reach 400 nodes");
    assert.equal(capFull.snapshot?.includes("@e401 "), false, "full_page cap should stop at 400 nodes");
  });

  test("fetch & net_body lift 256 KiB cap to 2 MiB default (clamped up to 16 MiB), ALWAYS set truncated: true when sliced, support saveAs with mkdirSync, forward fetch init options, and bump MAX_NETWORK_ENTRIES to 1000", async () => {
    assert.equal(MAX_NETWORK_ENTRIES, 1000);
    assert.equal(DEFAULT_MAX_BODY_CHARS, 2 * 1024 * 1024);
    assert.equal(MAX_BODY_CHARS_HARD_CAP, 16 * 1024 * 1024);
    assert.equal(clampMaxBodyBytes(undefined), 2 * 1024 * 1024);
    assert.equal(clampMaxBodyBytes(99 * 1024 * 1024), 16 * 1024 * 1024);
    assert.equal(clampMaxBodyBytes(4096), 4096);

    const dir = mkdtempSync(join(tmpdir(), "hp-ego-fetch-"));
    try {
      const pool = new MockEnginePool();
      const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool });
      const opened = await engine.act({ op: "open", url: "https://example.test/assets", agentKey: "agent-1" });
      const sess = [...pool.sessions.values()][0]!;

      const capturedInits: Array<Record<string, unknown>> = [];
      const payload400k = "X".repeat(400 * 1024); // > old 256 KiB wall, < new 2 MiB default
      const payload2p2m = "Z".repeat(2 * 1024 * 1024 + 128 * 1024); // > 2 MiB default

      sess.fetchImpl = async (url, init) => {
        capturedInits.push(init);
        const bodyStr = url.includes("huge") ? payload2p2m : payload400k;
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          url,
          headers: new Map([["content-type", "text/javascript"]]),
          text: async () => bodyStr,
          arrayBuffer: async () => new TextEncoder().encode(bodyStr).buffer,
        };
      };

      // 400 KiB must NOT be truncated by old 256 KiB wall
      const res400k = await engine.act({
        op: "fetch",
        spaceId: opened.spaceId,
        url: "https://example.test/app.js",
        agentKey: "agent-1",
      });
      assert.equal(res400k.ok, true);
      assert.equal(res400k.response?.body.length, payload400k.length);
      assert.equal(res400k.response?.truncated, undefined);

      // > 2 MiB default MUST slice to 2 MiB and set truncated: true
      const resHuge = await engine.act({
        op: "fetch",
        spaceId: opened.spaceId,
        url: "https://example.test/huge.js",
        agentKey: "agent-1",
      });
      assert.equal(resHuge.ok, true);
      assert.equal(resHuge.response?.body.length, DEFAULT_MAX_BODY_CHARS);
      assert.equal(resHuge.response?.truncated, true);

      // Custom maxBytes allows reading full 2.2 MiB without truncation
      const resHugeFull = await engine.act({
        op: "fetch",
        spaceId: opened.spaceId,
        url: "https://example.test/huge.js",
        maxBytes: 4 * 1024 * 1024,
        agentKey: "agent-1",
      });
      assert.equal(resHugeFull.response?.body.length, payload2p2m.length);
      assert.equal(resHugeFull.response?.truncated, undefined);

      // browser.act op='fetch' with saveAs creates nested dirs and writes FULL body to disk
      const fetchSavePath = join(dir, "nested", "bundle", "huge.js");
      const resSaved = await engine.act({
        op: "fetch",
        spaceId: opened.spaceId,
        url: "https://example.test/huge.js",
        saveAs: fetchSavePath,
        maxBytes: 512,
        agentKey: "agent-1",
      });
      assert.equal(resSaved.ok, true);
      assert.equal(resSaved.response?.savedPath, fetchSavePath);
      assert.equal(resSaved.response?.truncated, true);
      assert.equal(readFileSync(fetchSavePath, "utf8").length, payload2p2m.length);

      // page.fetch() inside runScript passes through credentials/mode/redirect/cache/referrer/referrerPolicy
      capturedInits.length = 0;
      const scriptFetch = await engine.runScript({
        spaceId: opened.spaceId,
        agentKey: "agent-1",
        script: `
          const sp = await taskSpace(${JSON.stringify(opened.spaceId)});
          return await sp.page("p1").fetch("https://example.test/app.js", {
            credentials: "same-origin",
            mode: "cors",
            redirect: "manual",
            cache: "no-store",
            referrer: "https://example.test/ref",
            referrerPolicy: "no-referrer"
          });
        `,
      });
      assert.equal(scriptFetch.ok, true, scriptFetch.error);
      assert.equal(capturedInits.length, 1);
      assert.equal(capturedInits[0]?.credentials, "same-origin");
      assert.equal(capturedInits[0]?.mode, "cors");
      assert.equal(capturedInits[0]?.redirect, "manual");
      assert.equal(capturedInits[0]?.cache, "no-store");
      assert.equal(capturedInits[0]?.referrer, "https://example.test/ref");
      assert.equal(capturedInits[0]?.referrerPolicy, "no-referrer");

      // browser.act op='net_body' with saveAs & live CdpSession.getNetworkBody over mock WS
      const netSavePath = join(dir, "net", "deep", "resp.txt");
      sess.networkBodyPayload = { body: payload2p2m, base64Encoded: false, mimeType: "text/plain" };
      const netRes = await engine.act({
        op: "net_body",
        spaceId: opened.spaceId,
        requestId: "req-1",
        maxBytes: 1024,
        saveAs: netSavePath,
        agentKey: "agent-1",
      });
      assert.equal(netRes.ok, true);
      assert.equal(netRes.networkBody?.savedPath, netSavePath);
      assert.equal(netRes.networkBody?.truncated, true);
      assert.equal(netRes.networkBody?.body.length, 1024);
      assert.equal(readFileSync(netSavePath, "utf8").length, payload2p2m.length);

      // Real CdpSession.getNetworkBody over mock WebSocket verifying 2 MiB default, maxBytes, saveAs
      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise<void>((resolve) => wss.once("listening", resolve));
      wss.on("connection", (ws: WsSocket) => {
        ws.on("message", (raw) => {
          const msg = JSON.parse(String(raw)) as { id?: number; method?: string };
          if (typeof msg.id !== "number") return;
          if (msg.method === "Network.getResponseBody") {
            ws.send(JSON.stringify({ id: msg.id, result: { body: payload2p2m, base64Encoded: false } }));
            return;
          }
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        });
      });
      const port = (wss.address() as AddressInfo).port;
      const realSess = new CdpSession("p-net", "t-net", "about:blank");
      try {
        await realSess.connect(`ws://127.0.0.1:${port}`, { skipInitialNavigate: true });
        const wsSavePath = join(dir, "ws-net", "full.txt");
        const gotDefault = await realSess.getNetworkBody("r1");
        assert.equal(gotDefault.body.length, DEFAULT_MAX_BODY_CHARS);
        assert.equal(gotDefault.truncated, true);

        const gotSaved = await realSess.getNetworkBody("r1", { maxBytes: 256, saveAs: wsSavePath });
        assert.equal(gotSaved.body.length, 256);
        assert.equal(gotSaved.truncated, true);
        assert.equal(gotSaved.savedPath, wsSavePath);
        assert.equal(readFileSync(wsSavePath, "utf8").length, payload2p2m.length);
      } finally {
        realSess.close();
        await new Promise<void>((resolve) => wss.close(() => resolve()));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("screenshot() wires clip from browser.act and page.screenshot() and creates parent directories", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-ego-shot-"));
    try {
      const pool = new MockEnginePool();
      const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool });
      const opened = await engine.act({ op: "open", url: "https://example.test/shot", agentKey: "agent-1" });
      const sess = [...pool.sessions.values()][0]!;

      const actPath = join(dir, "a", "b", "clip-act.png");
      const r1 = await engine.act({
        op: "screenshot",
        spaceId: opened.spaceId,
        path: actPath,
        clip: { x: 10, y: 20, width: 320, height: 180, scale: 2 },
        agentKey: "agent-1",
      });
      assert.equal(r1.ok, true);
      assert.equal(r1.screenshotPath, actPath);
      assert.equal(existsSync(actPath), true);
      assert.deepEqual(sess.lastCapturePngOpts, { clip: { x: 10, y: 20, width: 320, height: 180, scale: 2 } });

      const scriptPath = join(dir, "c", "d", "clip-script.png");
      const r2 = await engine.runScript({
        spaceId: opened.spaceId,
        agentKey: "agent-1",
        script: `
          const sp = await taskSpace(${JSON.stringify(opened.spaceId)});
          return await sp.page("p1").screenshot({
            path: ${JSON.stringify(scriptPath)},
            fullPage: true,
            clip: { x: 5, y: 15, width: 200, height: 100 }
          });
        `,
      });
      assert.equal(r2.ok, true, r2.error);
      assert.equal(r2.result, scriptPath);
      assert.equal(existsSync(scriptPath), true);
      assert.deepEqual(sess.lastCapturePngOpts, { fullPage: true, clip: { x: 5, y: 15, width: 200, height: 100 } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("waitForFunction parses 2-arg opts vs 2-arg data arg vs 3-arg (fn, arg, opts) cleanly", async () => {
    // Pure disambiguation matrix
    assert.deepEqual(resolveWaitForFunctionArgs({ timeout: 30_000 }), {
      arg: undefined,
      opts: { timeout: 30_000 },
    });
    assert.deepEqual(resolveWaitForFunctionArgs({ timeout: 15_000, polling: 100 }), {
      arg: undefined,
      opts: { timeout: 15_000, polling: 100 },
    });
    assert.deepEqual(resolveWaitForFunctionArgs({ polling: 50 }), {
      arg: undefined,
      opts: { polling: 50 },
    });
    // Unknown keys stay `arg`, not `opts`
    assert.deepEqual(resolveWaitForFunctionArgs({ selector: "#app" }), {
      arg: { selector: "#app" },
      opts: undefined,
    });
    assert.deepEqual(resolveWaitForFunctionArgs({ timeout: 5000, id: "x" }), {
      arg: { timeout: 5000, id: "x" },
      opts: undefined,
    });
    // 3-arg call remains 100% compatible even if arg has a `timeout` key
    assert.deepEqual(resolveWaitForFunctionArgs({ timeout: 123 }, { timeout: 30_000, polling: 250 }), {
      arg: { timeout: 123 },
      opts: { timeout: 30_000, polling: 250 },
    });
    assert.deepEqual(resolveWaitForFunctionArgs(undefined, { timeout: 30_000 }), {
      arg: undefined,
      opts: { timeout: 30_000 },
    });

    // Live runScript execution for both 2-arg opts and 3-arg (fn, arg, opts)
    const pool = new MockEnginePool();
    const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool });
    const opened = await engine.act({ op: "open", url: "https://example.test/wait", agentKey: "agent-1" });
    const runRes = await engine.runScript({
      spaceId: opened.spaceId,
      agentKey: "agent-1",
      script: `
        const sp = await taskSpace(${JSON.stringify(opened.spaceId)});
        const p = sp.page("p1");
        await p.waitForFunction(() => true, { timeout: 2500, polling: 30 });
        await p.waitForFunction((want) => want.expected === 42, { expected: 42 }, { timeout: 2500, polling: 30 });
        return "ok";
      `,
    });
    assert.equal(runRes.ok, true, runRes.error);
    assert.equal(runRes.result, "ok");
  });

  test("run() sandbox console.log prints large DOM/CSS/JSON objects with ZERO 10,000-char or 100-item truncation", async () => {
    const pool = new MockEnginePool();
    const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool });
    const opened = await engine.act({ op: "open", url: "https://example.test/log", agentKey: "agent-1" });

    const res = await engine.runScript({
      spaceId: opened.spaceId,
      agentKey: "agent-1",
      script: `
        const bigCss = "STYLE_START_" + "x".repeat(25000) + "_STYLE_END";
        const bigArr = Array.from({ length: 250 }, (_, i) => "item_" + i);
        console.log({ css: bigCss, items: bigArr });
      `,
    });
    assert.equal(res.ok, true, res.error);
    assert.ok(res.stdout.includes("STYLE_START_"), "stdout must include start of 25KB string");
    assert.ok(res.stdout.includes("_STYLE_END"), "stdout must NOT truncate nested string at 10,000 chars");
    assert.equal(res.stdout.includes("more characters"), false, "stdout must contain zero util.format string truncation markers");
    assert.ok(res.stdout.includes("item_249"), "stdout must NOT truncate 250-item array at 100 items");
    assert.equal(res.stdout.includes("more items"), false, "stdout must contain zero util.format array truncation markers");
  });
});

// ---------------------------------------------------------------------------
// 3. Rust Chromium Google Cookie Sync Source & Policy Contract
// ---------------------------------------------------------------------------

describe("Google/Gemini Auth Parity: Rust cookies/mod.rs preserves SIDCC/__Secure-1PSIDCC/__Secure-3PSIDCC for cdp/cef and skips only native WKWebView", () => {
  test("cookies/mod.rs gates TLS-bound Google cookie skipping strictly on native/WebKit targets and preserves them for cdp & cef", () => {
    const cookiesRsPath = fileURLToPath(
      new URL("../../desktop/src-tauri/src/cookies/mod.rs", import.meta.url),
    );
    const src = readFileSync(cookiesRsPath, "utf8");
    assert.ok(buildPageHelperBootstrap().includes("__v === 6"), "page helper bootstrap version must bump to v6");

    assert.ok(
      src.includes("pub fn target_skips_tls_bound_cookies(target: &str) -> bool"),
      "cookies/mod.rs must define target_skips_tls_bound_cookies()",
    );
    assert.match(
      src,
      /fn target_skips_tls_bound_cookies[\s\S]{0,240}"native"\s*\|\s*"wkwebview"\s*\|\s*"webkit"\s*\|\s*"safari"/,
      "only native WKWebView/Safari/WebKit targets should skip TLS-bound Google cookies",
    );
    assert.match(
      src,
      /fn decrypt_with_err[\s\S]{0,400}if skip_tls_bound && is_tls_bound_cookie\(&r\.name\)/,
      "decrypt_with_err must only skip TLS-bound cookies when skip_tls_bound is true",
    );
    assert.match(
      src,
      /fn build_cdp_cookies_for_injection[\s\S]{0,900}read::read_for_target\([\s\S]{0,160}"cdp"/,
      "build_cdp_cookies_for_injection (CDP & CEF) must read with target='cdp' preserving SIDCC/__Secure-*PSIDCC",
    );
    assert.match(
      src,
      /read::read_structured_for_target\([\s\S]{0,220}&read_target/,
      "cookie_auto_sync must pass the active target ('native'|'cdp'|'cef') into read_structured_for_target",
    );
    assert.match(
      src,
      /fn write_plains_to_webview[\s\S]{0,360}!is_tls_bound_cookie\(&p\.name\)/,
      "write_plains_to_webview must retain defense-in-depth filtering for WKWebView",
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Hostd Windows CI Hotpath Optimizations (H1 & H3)
// ---------------------------------------------------------------------------

describe("Hostd Windows CI hotpath optimizations (H1 uniflo.ts + H3 models.ts)", () => {
  test("H1: uncached 50x 64KB readJsonlModelAndThinkingTail runs fast (<15ms) and matches CRLF, missing/dir, oversized tail, and queue-operation semantics", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-ego-h1-"));
    try {
      const jsonl = join(dir, "session.jsonl");
      const lines: string[] = [
        JSON.stringify({ type: "model_change", model: "claude-opus-5-5" }),
        JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
      ];
      for (let i = 0; i < 300; i += 1) {
        lines.push(JSON.stringify({ type: "assistant", idx: i, text: `payload-${i}-${"x".repeat(140)}` }));
      }
      writeFileSync(jsonl, `${lines.join("\r\n")}\r\n`);

      const t0 = performance.now();
      let last: ReturnType<typeof readJsonlModelAndThinkingTail> = {};
      for (let i = 0; i < 50; i += 1) {
        last = readJsonlModelAndThinkingTail(jsonl);
      }
      const elapsedMs = performance.now() - t0;
      assert.equal(last.model, "claude-opus-5-5");
      assert.equal(last.thinkingLevel, "high");
      assert.ok(
        elapsedMs < 15,
        `H1: 50x uncached 64KB tail scans should complete in <15ms (got ${elapsedMs.toFixed(2)}ms)`,
      );

      // Missing file & directory return {} cleanly without throwing
      assert.deepEqual(readJsonlModelAndThinkingTail(join(dir, "does-not-exist.jsonl")), {});
      assert.deepEqual(readJsonlModelAndThinkingTail(dir), {});

      // Queue-operation + model/thinking on mixed lines still reconstructs accurately
      const qFile = join(dir, "queue.jsonl");
      writeFileSync(
        qFile,
        [
          JSON.stringify({ type: "model_change", model: "openai/gpt-6.2-sol" }),
          JSON.stringify({ type: "queue-operation", operation: "enqueue", content: "first prompt" }),
          JSON.stringify({ type: "queue-operation", operation: "enqueue", content: "second prompt" }),
          JSON.stringify({ type: "queue-operation", operation: "dequeue", content: "first prompt" }),
          JSON.stringify({ type: "thinking_level_change", thinkingLevel: "xhigh" }),
        ].join("\n"),
      );
      const qRes = readJsonlModelAndThinkingTail(qFile);
      assert.equal(qRes.model, "openai/gpt-6.2-sol");
      assert.equal(qRes.thinkingLevel, "xhigh");
      assert.deepEqual(qRes.queuedItems, ["second prompt"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("H3: cold 150x findCatalogMatch over fresh 500-model catalog completes in <1.5ms with 100% speed-tier & tie-break parity", () => {
    const providers = ["anthropic", "openai", "google", "deepseek", "xai", "moonshot", "xiaomi", "zhipu", "qwen", "minimax"];
    const catalog: AgentModelOption[] = [];
    for (let i = 0; i < 500; i += 1) {
      const prov = providers[i % providers.length]!;
      const tier = i % 5 === 0 ? "-fast" : i % 7 === 0 ? "-ultrafast" : "";
      const id = `${prov}/model-family-${Math.floor(i / 3)}${tier}`;
      catalog.push({ id, label: id, provider: prov, source: "catalog" });
    }
    const queries = Array.from({ length: 150 }, (_, i) => {
      if (i % 3 === 0) return catalog[(i * 3) % catalog.length]!.id;
      if (i % 3 === 1) return `model-family-${(i * 2) % 160}-fast`;
      return `${providers[i % providers.length]}/model-family-${(i * 2) % 160}-ultrafast`;
    });

    const t0 = performance.now();
    let hits = 0;
    for (const q of queries) {
      if (findCatalogMatch(q, catalog)) hits += 1;
    }
    const coldMs = performance.now() - t0;
    assert.ok(hits > 100, `expected >100 hits, got ${hits}`);
    assert.ok(
      coldMs < 1.5,
      `H3: cold 150x findCatalogMatch over 500 models must stay <1.5ms (got ${coldMs.toFixed(3)}ms)`,
    );

    // Verify exact earliest-entry tie-break, multi-segment providers, and :effort stripping
    const parityCatalog: AgentModelOption[] = [
      { id: "magpie/crosery/gpt-6.2-astra", label: "First", provider: "crosery", source: "catalog" },
      { id: "alt/crosery/gpt-6.2-astra", label: "Second", provider: "crosery", source: "catalog" },
      { id: "crosery-fast/gpt-6.2-astra", label: "Fast Prov", provider: "crosery", source: "catalog" },
      { id: "openai/gpt-6.2-sol-ultrafast", label: "Ultra", provider: "openai", source: "catalog" },
    ];
    assert.equal(findCatalogMatch("gpt-6.2-astra", parityCatalog)?.id, "magpie/crosery/gpt-6.2-astra");
    assert.equal(findCatalogMatch("crosery/gpt-6.2-astra:high", parityCatalog)?.id, "magpie/crosery/gpt-6.2-astra");
    assert.equal(findCatalogMatch("crosery/gpt-6.2-astra-fast", parityCatalog)?.id, "crosery-fast/gpt-6.2-astra");
    assert.equal(findCatalogMatch("crosery/gpt-6.2-astra-ultrafast", parityCatalog)?.id, "magpie/crosery/gpt-6.2-astra");
    assert.equal(findCatalogMatch("gpt-6.2-sol-ultrafast", parityCatalog)?.id, "openai/gpt-6.2-sol-ultrafast");
    assert.equal(findCatalogMatch("  OPENAI/GPT-6.2-SOL-ULTRAFAST:xhigh  ", parityCatalog)?.id, "openai/gpt-6.2-sol-ultrafast");
  });
});
