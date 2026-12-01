import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { AiBrowserEngine, browserScriptHelp, buildPageHelperBootstrap } from "../src/aiBrowserEngine.ts";
import {
  BrowserPluginError,
  getBrowserStatus,
  runBrowserAct,
  runBrowserNet,
  runBrowserScript,
  startResidentBrowserBridge,
  stopResidentBrowserBridge,
} from "../src/browserPlugin.ts";
import { readFileSlice, sanitizeRequestedFilePath } from "../src/files.ts";
import { CdpSession, findChromiumBinary, formatConsoleArgs, parseCdpKeyChord } from "../src/portal/cdpBrowser.ts";
import { selectMatchingEgoSpaceWindow } from "../src/portal/egoSpace.ts";

test("parseCdpKeyChord builds real CDP key payloads for Enter and cross-platform ControlOrMeta chords", () => {
  const enter = parseCdpKeyChord("Enter");
  assert.equal(enter.def.key, "Enter");
  assert.equal(enter.def.code, "Enter");
  assert.equal(enter.def.windowsVirtualKeyCode, 13);
  assert.equal(enter.def.text, "\r");
  assert.equal(enter.modifiers, 0);

  const macSelectAll = parseCdpKeyChord("ControlOrMeta+a", [], "darwin");
  assert.equal(macSelectAll.def.key, "a");
  assert.equal(macSelectAll.def.code, "KeyA");
  assert.equal(macSelectAll.def.windowsVirtualKeyCode, 65);
  assert.equal(macSelectAll.modifiers, 4); // Meta on macOS

  const winSelectAll = parseCdpKeyChord("ControlOrMeta+a", [], "win32");
  assert.equal(winSelectAll.modifiers, 2); // Ctrl on Windows

  const linuxSelectAll = parseCdpKeyChord("ControlOrMeta+a", [], "linux");
  assert.equal(linuxSelectAll.modifiers, 2); // Ctrl on Linux

  const shiftTab = parseCdpKeyChord("Shift+Tab");
  assert.equal(shiftTab.def.key, "Tab");
  assert.equal(shiftTab.def.windowsVirtualKeyCode, 9);
  assert.equal(shiftTab.modifiers, 8);
});

test("findChromiumBinary honors explicit HERDR_POCKET_CHROME_BIN override across platforms", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-chrome-bin-"));
  const fakeBin = join(dir, "chrome-headless-shell");
  try {
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", "utf8");
    const foundMac = await findChromiumBinary("darwin", { HERDR_POCKET_CHROME_BIN: fakeBin }, { preferHeadlessShell: true });
    const foundLin = await findChromiumBinary("linux", { HERDR_POCKET_CHROME_BIN: fakeBin }, { preferHeadlessShell: true });
    const foundWin = await findChromiumBinary("win32", { HERDR_POCKET_CHROME_BIN: fakeBin }, { preferHeadlessShell: true });
    assert.equal(foundMac, fakeBin);
    assert.equal(foundLin, fakeBin);
    assert.equal(foundWin, fakeBin);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("selectMatchingEgoSpaceWindow refuses to hijack an unrelated existing browser window", () => {
  const oldPersonalWindow = {
    id: "win-old-1",
    appName: "Ego Lite",
    title: "Personal Inbox — Gmail",
  };
  const allSpaces = [
    {
      id: 1,
      name: "Personal",
      taskId: "task-personal",
      createdBy: "user",
      ownership: "user",
      recentTabTitles: ["Personal Inbox — Gmail"],
    },
    {
      id: 2,
      name: "Bilibili Research",
      taskId: "task-bili",
      createdBy: "ai",
      ownership: "ai",
      recentTabTitles: ["国际空间站 - 搜索结果"],
    },
  ];

  const matchedOtherSpace = selectMatchingEgoSpaceWindow(
    [oldPersonalWindow],
    { spaceId: 2, spaceName: "Bilibili Research", activeTabTitle: "国际空间站 - 搜索结果" },
    allSpaces,
  );
  assert.equal(matchedOtherSpace, undefined);

  const matchedSpecificTitle = selectMatchingEgoSpaceWindow(
    [oldPersonalWindow],
    { spaceId: 2, spaceName: "Bilibili Research", activeTabTitle: "国际空间站 - 搜索结果" },
    [allSpaces[1]!],
  );
  assert.equal(matchedSpecificTitle, undefined);

  const matchedRightWindow = selectMatchingEgoSpaceWindow(
    [
      oldPersonalWindow,
      { id: "win-ai-2", appName: "Ego Lite", title: "国际空间站 - 搜索结果 - 哔哩哔哩" },
    ],
    { spaceId: 2, spaceName: "Bilibili Research", activeTabTitle: "国际空间站 - 搜索结果" },
    allSpaces,
  );
  assert.equal(matchedRightWindow?.id, "win-ai-2");
});

test("sanitizeRequestedFilePath and smart file resolution locate malformed, quoted, and truncated artifact paths safely", async () => {
  const root = mkdtempSync(join(tmpdir(), "hp-smart-files-"));
  const ws = join(root, "workspace");
  const brain = join(root, "brain");
  const convId = "a1f764a6-81ca-4c79-a92f-dd19b1e430ca";
  const artifactDir = join(brain, convId);
  const artifactFile = join(artifactDir, "architecture-overview.html");
  const secretFile = join(ws, ".env");

  try {
    mkdirSync(ws, { recursive: true });
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(artifactFile, "<h1>Architecture Overview</h1>", "utf8");
    writeFileSync(secretFile, "SECRET=do-not-leak\n", "utf8");

    assert.equal(
      sanitizeRequestedFilePath('file:///Users/demo/.gemini/antigravity-\ncli/brain/a1f764a6/overview.html"'),
      "/Users/demo/.gemini/antigravity-cli/brain/a1f764a6/overview.html",
    );

    // 1. Truncated UUID/filename with accidental trailing quote (matches image-145 bug)
    const hitTruncated = await readFileSlice(
      ws,
      { path: `${convId}/architecture-overview.html"`, offset: 0, maxBytes: 1024 },
      { extraRoots: [brain] },
    );
    assert.equal(hitTruncated.binary, false);
    assert.match(hitTruncated.text ?? "", /Architecture Overview/);

    // 2. Hard-wrapped file:// URI with newline split inside directory name
    const wrappedUri = `file://${artifactFile.slice(0, artifactFile.length - 12)}\n${artifactFile.slice(artifactFile.length - 12)}`;
    const hitWrapped = await readFileSlice(
      ws,
      { path: wrappedUri, offset: 0, maxBytes: 1024 },
      { extraRoots: [brain] },
    );
    assert.match(hitWrapped.text ?? "", /Architecture Overview/);

    // 3. Private files MUST still be strictly forbidden
    await assert.rejects(
      () => readFileSlice(ws, { path: ".env", offset: 0, maxBytes: 1024 }, { extraRoots: [brain] }),
      (err: unknown) => (err as { code?: string })?.code === "forbidden",
    );

    // 4. Outside-root system paths MUST still be rejected (bad_request)
    await assert.rejects(
      () => readFileSlice(ws, { path: "/etc/passwd", offset: 0, maxBytes: 1024 }, { extraRoots: [] }),
      (err: unknown) => (err as { code?: string })?.code === "bad_request",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resident hostd browser HTTP bridge enforces Bearer auth, disabled gate, and doctor/status round-trip", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-resident-bridge-"));
  const bridgePath = join(dir, "hostd-browser.json");
  const cfgOff = join(dir, "cfg-off.json");
  const cfgOn = join(dir, "cfg-on.json");
  writeFileSync(cfgOff, JSON.stringify({ plugins: { aiBrowser: false } }), "utf8");
  writeFileSync(cfgOn, JSON.stringify({ plugins: { aiBrowser: true } }), "utf8");

  const engine = new AiBrowserEngine({ profileRoot: join(dir, "profile") });
  try {
    await startResidentBrowserBridge(engine, { bridgePath, configPath: cfgOn });

    const status = await getBrowserStatus({ bridgePath, configPath: cfgOn });
    assert.equal(status.enabled, true);
    assert.equal(status.resident, true);
    assert.equal(Array.isArray(status.spaces), true);

    const doc = await runBrowserAct({ op: "doctor" }, { bridgePath, configPath: cfgOn });
    assert.equal(doc.ok, true);
    assert.equal(typeof doc.doctor?.platform, "string");

    // Disabled config must reject act/net/run without launching Chromium
    await assert.rejects(
      () => runBrowserAct({ op: "open", url: "https://example.com" }, { bridgePath, configPath: cfgOff }),
      (err: unknown) => err instanceof BrowserPluginError && err.code === "unsupported",
    );
    await assert.rejects(
      () => runBrowserNet({ action: "list" }, { bridgePath, configPath: cfgOff }),
      (err: unknown) => err instanceof BrowserPluginError && err.code === "unsupported",
    );
    await assert.rejects(
      () => runBrowserScript({ script: "return 1;" }, { bridgePath, configPath: cfgOff }),
      (err: unknown) => err instanceof BrowserPluginError && err.code === "unsupported",
    );
  } finally {
    await stopResidentBrowserBridge();
    engine.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// HP-B01 In-Memory Fake CDP Harness & Invariant Tests (Zero Real Chrome)
// ---------------------------------------------------------------------------

interface FakeDomElementSpec {
  tag: string;
  classes?: string[];
  id?: string;
  text?: string;
  role?: string;
  type?: string;
  href?: string;
  ariaLabel?: string;
  rect?: { left: number; top: number; width: number; height: number };
  visible?: boolean;
  options?: Array<{ value: string; text: string }>;
}

class FakeDomNode {
  tagName: string;
  id: string;
  classes: string[];
  innerText: string;
  textContent: string;
  value: string;
  type: string;
  href: string;
  disabled = false;
  isConnected = true;
  selectedIndex = 0;
  options: Array<{ value: string; text: string }>;
  private attrs: Record<string, string>;
  private rect: { left: number; top: number; width: number; height: number };
  private visible: boolean;

  constructor(spec: FakeDomElementSpec) {
    this.tagName = spec.tag.toUpperCase();
    this.id = spec.id ?? "";
    this.classes = spec.classes ?? [];
    this.innerText = spec.text ?? "";
    this.textContent = spec.text ?? "";
    this.value = spec.options?.[0]?.value ?? "";
    this.type = spec.type ?? "";
    this.href = spec.href ?? "";
    this.options = spec.options ?? [];
    this.rect = spec.rect ?? { left: 20, top: 20, width: 100, height: 32 };
    this.visible = spec.visible !== false;
    this.attrs = {
      ...(spec.role ? { role: spec.role } : {}),
      ...(spec.type ? { type: spec.type } : {}),
      ...(spec.href ? { href: spec.href } : {}),
      ...(spec.ariaLabel ? { "aria-label": spec.ariaLabel } : {}),
      ...(spec.id ? { id: spec.id } : {}),
      ...(spec.classes?.length ? { class: spec.classes.join(" ") } : {}),
    };
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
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
  dispatchEvent(): boolean {
    return true;
  }
  contains(): boolean {
    return false;
  }
  isVisibleFlag(): boolean {
    return this.visible;
  }
}

function matchesSimpleSelector(el: FakeDomNode, selector: string): boolean {
  const parts = selector
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const part of parts) {
    if (part === "*") return true;
    const tag = el.tagName.toLowerCase();
    if (part === 'input:not([type="hidden"])') {
      if (tag === "input" && el.type.toLowerCase() !== "hidden") return true;
      continue;
    }
    if (part.startsWith("[") && part.endsWith("]")) {
      const inner = part.slice(1, -1);
      const eq = inner.indexOf("=");
      if (eq < 0) {
        if (el.getAttribute(inner) !== null) return true;
      } else {
        const attrName = inner.slice(0, eq).trim();
        const attrVal = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
        if (el.getAttribute(attrName) === attrVal) return true;
      }
      continue;
    }
    const bracketIdx = part.indexOf("[");
    let head = part;
    let attrSpec: string | null = null;
    if (bracketIdx >= 0 && part.endsWith("]")) {
      head = part.slice(0, bracketIdx);
      attrSpec = part.slice(bracketIdx + 1, -1);
    }
    const segments = head.split(".");
    const wantTag = segments[0] ?? "";
    const wantClasses = segments.slice(1);
    if (wantTag && wantTag.startsWith("#")) {
      if (el.id !== wantTag.slice(1)) continue;
    } else if (wantTag && wantTag !== "*" && tag !== wantTag.toLowerCase()) {
      continue;
    }
    if (wantClasses.some((c) => !el.classes.includes(c))) continue;
    if (attrSpec) {
      const eq = attrSpec.indexOf("=");
      if (eq < 0) {
        if (el.getAttribute(attrSpec) === null) continue;
      } else {
        const attrName = attrSpec.slice(0, eq).trim();
        const attrVal = attrSpec.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
        if (el.getAttribute(attrName) !== attrVal) continue;
      }
    }
    return true;
  }
  return false;
}

class FakeCdpSession {
  readonly portalId: string;
  readonly targetId: string;
  readonly browserContextId?: string;
  viewportW = 1280;
  viewportH = 820;
  url: string;
  title: string;
  canGoBack = true;
  canGoForward = false;
  closed = false;
  latestFrame: {
    portalId: string;
    seq: number;
    mime: "image/jpeg" | "image/png";
    data: string;
    width: number;
    height: number;
    at: number;
  } | null = null;
  elements: FakeDomNode[] = [];
  calls: Array<{ method: string; args: unknown[] }> = [];
  networkEntries: Array<{
    requestId: string;
    seq: number;
    method: string;
    url: string;
    status?: number;
    completed: boolean;
    startedAt: number;
  }> = [
    {
      requestId: "req-1",
      seq: 1,
      method: "GET",
      url: "https://example.com/api/items",
      status: 200,
      completed: true,
      startedAt: Date.now(),
    },
  ];
  navDelayMs = 0;
  pageEvents: Array<{ seq: number; at: number; kind: string; level?: string; text: string }> = [];
  private cdpTaps = new Set<(method: string, params: any) => void>();
  private domWindow: Record<string, unknown> = { innerWidth: 1280, innerHeight: 820 };

  onCdpEvent(cb: (method: string, params: any) => void): () => void {
    this.cdpTaps.add(cb);
    return () => this.cdpTaps.delete(cb);
  }
  emitCdp(method: string, params: unknown): void {
    for (const t of [...this.cdpTaps]) t(method, params);
  }
  getPageEvents(opts?: { sinceSeq?: number; kinds?: string[]; limit?: number }) {
    return this.pageEvents
      .filter((e) => (opts?.sinceSeq === undefined || e.seq > opts.sinceSeq) && (!opts?.kinds || opts.kinds.includes(e.kind)))
      .slice(-(opts?.limit ?? 100));
  }
  notePopup(): void {}
  async keyHalf(kind: "down" | "up", chord: string): Promise<void> {
    this.calls.push({ method: "keyHalf", args: [kind, chord] });
  }
  async mouseButton(kind: "down" | "up", x: number, y: number, button = "left"): Promise<void> {
    this.calls.push({ method: "mouseButton", args: [kind, x, y, button] });
  }
  private netListeners = new Set<() => void>();

  constructor(portalId: string, targetId: string, url: string, browserContextId?: string) {
    this.portalId = portalId;
    this.targetId = targetId;
    this.url = url;
    this.title = `Title:${url}`;
    this.browserContextId = browserContextId;
  }

  setElements(specs: FakeDomElementSpec[]): void {
    this.elements = specs.map((s) => new FakeDomNode(s));
    this.domWindow = { innerWidth: this.viewportW, innerHeight: this.viewportH };
  }

  onNetworkChange(cb: () => void): () => void {
    this.netListeners.add(cb);
    return () => this.netListeners.delete(cb);
  }

  getLatestFrame() {
    return this.latestFrame;
  }

  getDialog() {
    return null;
  }

  setCursorOverlay(): void {}

  getNetworkCount(): number {
    return this.networkEntries.length;
  }

  listNetwork() {
    return this.networkEntries.map((e) => ({ ...e }));
  }

  clearNetwork(): void {
    this.calls.push({ method: "clearNetwork", args: [] });
    this.networkEntries = [];
  }

  async getNetworkBody(requestId: string) {
    return { requestId, url: this.url, base64Encoded: false, body: '{"ok":true}' };
  }

  async refreshNavState(): Promise<void> {}

  async captureOnce(): Promise<typeof this.latestFrame> {
    this.calls.push({ method: "captureOnce", args: [] });
    if (!this.latestFrame) {
      this.latestFrame = {
        portalId: this.portalId,
        seq: 1,
        mime: "image/jpeg",
        data: Buffer.from("fake-jpeg-preview").toString("base64"),
        width: this.viewportW,
        height: this.viewportH,
        at: Date.now(),
      };
    }
    return this.latestFrame;
  }

  async capturePng(): Promise<string> {
    return Buffer.from("fake-png").toString("base64");
  }

  async navigateTo(url: string): Promise<{ url: string; title: string }> {
    if (this.navDelayMs > 0) await new Promise((r) => setTimeout(r, this.navDelayMs));
    this.calls.push({ method: "navigateTo", args: [url] });
    this.url = url;
    this.title = `Title:${url}`;
    return { url: this.url, title: this.title };
  }

  async reload(): Promise<{ url: string; title: string }> {
    this.calls.push({ method: "reload", args: [] });
    return { url: this.url, title: this.title };
  }

  async goBackOrForward(dir: "back" | "forward"): Promise<{ url: string; title: string; moved: boolean }> {
    this.calls.push({ method: `go:${dir}`, args: [] });
    this.url = `https://example.com/${dir}`;
    this.title = `Title:${dir}`;
    return { url: this.url, title: this.title, moved: true };
  }

  async clickPoint(x: number, y: number, opts?: { clickCount?: number }): Promise<void> {
    this.calls.push({ method: "clickPoint", args: [x, y, opts] });
  }

  async hoverPoint(x: number, y: number): Promise<void> {
    this.calls.push({ method: "hoverPoint", args: [x, y] });
  }

  async dragPoints(x1: number, y1: number, x2: number, y2: number): Promise<void> {
    this.calls.push({ method: "dragPoints", args: [x1, y1, x2, y2] });
  }

  async wheelAt(x: number, y: number, dx: number, dy: number): Promise<void> {
    this.calls.push({ method: "wheelAt", args: [x, y, dx, dy] });
  }

  async insertText(text: string): Promise<void> {
    this.calls.push({ method: "insertText", args: [text] });
  }

  async pressKey(chord: string): Promise<void> {
    this.calls.push({ method: "pressKey", args: [chord] });
  }

  async handleDialog(accept: boolean, promptText?: string): Promise<void> {
    this.calls.push({ method: "handleDialog", args: [accept, promptText] });
  }

  async setFileInputFiles(selector: string, files: string[]): Promise<void> {
    this.calls.push({ method: "setFileInputFiles", args: [selector, files] });
  }

  async setCookies(cookies: unknown[]): Promise<number> {
    this.calls.push({ method: "setCookies", args: [cookies] });
    return cookies.length;
  }

  async rawCdp(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method: "rawCdp", args: [method, params] });
    return { method, params };
  }

  async dispatchInput(input: { type: string; [key: string]: unknown }): Promise<{ url?: string; title?: string }> {
    this.calls.push({ method: "dispatchInput", args: [input] });
    if (input.type === "viewport") {
      if (typeof input.width === "number") this.viewportW = Math.round(input.width);
      if (typeof input.height === "number") this.viewportH = Math.round(input.height);
    }
    return { url: this.url, title: this.title };
  }

  async evalJson<T = unknown>(expression: string): Promise<T> {
    this.calls.push({ method: "evalJson", args: [expression.slice(0, 48)] });
    const elements = this.elements;
    const fakeDocument = {
      title: this.title,
      activeElement: elements[0] ?? null,
      body: { innerText: elements.map((e) => e.innerText).join(" ") },
      querySelectorAll: (sel: string) => elements.filter((el) => matchesSimpleSelector(el, sel)),
      querySelector: (sel: string) => elements.find((el) => matchesSimpleSelector(el, sel)) ?? null,
    };
    const fakeLocation = { href: this.url };
    const fakeGetComputedStyle = (el: FakeDomNode) => ({
      display: el.isVisibleFlag() ? "block" : "none",
      visibility: el.isVisibleFlag() ? "visible" : "hidden",
      opacity: el.isVisibleFlag() ? "1" : "0",
    });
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
    return (await fn(
      this.domWindow,
      fakeDocument,
      fakeLocation,
      fakeGetComputedStyle,
      FakeEvent,
      { ORDERED_NODE_SNAPSHOT_TYPE: 7 },
    )) as T;
  }

  async waitForLoadSignal(): Promise<void> {}

  close(): void {
    this.closed = true;
    this.netListeners.clear();
  }
}

class FakeCdpBrowserPool {
  sessions = new Map<string, FakeCdpSession>();
  createdContexts: string[] = [];
  disposedContexts: string[] = [];
  closedPortalKeys: string[] = [];
  openCalls: Array<{ portalId: string; url: string; browserContextId?: string; spaceId?: string }> = [];
  browserCdpCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  createContextDelayMs = 0;
  createContextMode: "ok" | "undefined" | "throw" = "ok";
  private nextTargetSeq = 1;
  private nextCtxSeq = 1;
  private browserTaps = new Set<(method: string, params: any) => void>();

  onBrowserEvent(cb: (method: string, params: any) => void): () => void {
    this.browserTaps.add(cb);
    return () => this.browserTaps.delete(cb);
  }
  emitBrowser(method: string, params: unknown): void {
    for (const t of [...this.browserTaps]) t(method, params);
  }

  onPopupCreated(): () => void {
    return () => {};
  }

  onTargetDestroyed(): () => void {
    return () => {};
  }

  async resolveBinaryInfo() {
    return { bin: "/fake/chrome-headless-shell", isHeadlessShell: true, profileDir: "/fake/profile" };
  }

  get(portalId: string): FakeCdpSession | undefined {
    const s = this.sessions.get(portalId);
    return s && !s.closed ? s : undefined;
  }

  async createBrowserContext(): Promise<string | undefined> {
    if (this.createContextDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.createContextDelayMs));
    }
    if (this.createContextMode === "throw") {
      throw new Error("Target.createBrowserContext unsupported");
    }
    if (this.createContextMode === "undefined") {
      return undefined;
    }
    const id = `ctx-${this.nextCtxSeq++}`;
    this.createdContexts.push(id);
    return id;
  }

  async disposeBrowserContext(id: string): Promise<void> {
    this.disposedContexts.push(id);
  }

  async open(
    portalId: string,
    url: string,
    opts?: { browserContextId?: string; spaceId?: string },
  ): Promise<{ url: string; title: string; targetId: string }> {
    this.openCalls.push({ portalId, url, browserContextId: opts?.browserContextId, spaceId: opts?.spaceId });
    const existing = this.get(portalId);
    if (existing) {
      await existing.navigateTo(url);
      return { url: existing.url, title: existing.title, targetId: existing.targetId };
    }
    const targetId = `target-${this.nextTargetSeq++}`;
    const sess = new FakeCdpSession(portalId, targetId, url, opts?.browserContextId);
    this.sessions.set(portalId, sess);
    return { url: sess.url, title: sess.title, targetId };
  }

  async browserCdp(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.browserCdpCalls.push({ method, params });
    return { ok: true };
  }

  async popoutUrl() {
    return { launched: true, note: "popped out" };
  }

  close(portalId: string): void {
    const s = this.sessions.get(portalId);
    if (s) {
      this.closedPortalKeys.push(portalId);
      s.close();
      this.sessions.delete(portalId);
    }
  }

  closeAll(): void {
    for (const k of [...this.sessions.keys()]) this.close(k);
  }
}

function makeFakeEngine() {
  const pool = new FakeCdpBrowserPool();
  const engine = new AiBrowserEngine({
    pool: pool as unknown as NonNullable<ConstructorParameters<typeof AiBrowserEngine>[0]>["pool"],
  });
  return { pool, engine };
}

test("HP-B01 B03/B04: createKey idempotency, explicitCreate isolation, unknown spaceId not_found, taskSpace isolation, SPACE_LEASE_CONFLICT, REVISION_CONFLICT", async () => {
  const { pool, engine } = makeFakeEngine();
  try {
    // 1. createKey idempotency for the same agent
    const s1 = await engine.act({
      op: "open",
      url: "https://example.com/a",
      agentKey: "agent-a",
      createKey: "task-search",
      label: "Search A",
    });
    assert.equal(s1.ok, true);
    assert.equal(s1.ownership, "agentWorking");
    assert.equal(s1.revision, 1);

    const s1Retry = await engine.act({
      op: "open",
      url: "https://example.com/a",
      agentKey: "agent-a",
      createKey: "task-search",
    });
    assert.equal(s1Retry.ok, true);
    assert.equal(s1Retry.spaceId, s1.spaceId);
    assert.equal((await engine.getStatus()).spaces.length, 1);

    // 2. Different agent with same createKey gets its own isolated space
    const sOtherAgent = await engine.act({
      op: "open",
      url: "https://example.com/b",
      agentKey: "agent-b",
      createKey: "task-search",
    });
    assert.equal(sOtherAgent.ok, true);
    assert.notEqual(sOtherAgent.spaceId, s1.spaceId);
    assert.equal((await engine.getStatus()).spaces.length, 2);

    // 3. explicitCreate always allocates a fresh ai-N space; user actor starts in "user" ownership
    const sUser = await engine.act({
      op: "open",
      url: "https://example.com/user-home",
      explicitCreate: true,
      actor: "user",
      label: "My Personal Space",
    });
    assert.equal(sUser.ok, true);
    assert.notEqual(sUser.spaceId, s1.spaceId);
    assert.notEqual(sUser.spaceId, sOtherAgent.spaceId);
    assert.equal(sUser.ownership, "user");
    const statusAfterUser = await engine.getStatus();
    const userSummary = statusAfterUser.spaces.find((sp) => sp.id === sUser.spaceId);
    assert.equal(userSummary?.pages[0]?.openedBy, "user");
    assert.equal(userSummary?.pages[0]?.origin, "https://example.com");

    // 4. Unknown explicit spaceId on non-open op MUST throw not_found (never fall back to activeSpaceId)
    await assert.rejects(
      () => engine.act({ op: "navigate", spaceId: "ai-does-not-exist", url: "https://example.com/x" }),
      (err: unknown) => {
        const e = err as Error & { code?: string };
        return e.code === "not_found" && /浏览器空间 ai-does-not-exist 不存在/.test(e.message);
      },
    );

    // 5. SPACE_LEASE_CONFLICT: agent-b mutating agent-a's space fails with ZERO CDP mutations
    const sessA = engine.getActiveSession(s1.spaceId) as unknown as FakeCdpSession;
    const callsBeforeConflict = sessA.calls.length;
    const conflict = await engine.act({
      op: "navigate",
      spaceId: s1.spaceId,
      url: "https://example.com/hijack",
      agentKey: "agent-b",
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, "SPACE_LEASE_CONFLICT");
    assert.equal(sessA.calls.length, callsBeforeConflict);
    assert.equal(sessA.url, "https://example.com/a");

    // 6. REVISION_CONFLICT: mismatched expectedRevision fails with ZERO CDP mutations
    const revConflict = await engine.act({
      op: "navigate",
      spaceId: s1.spaceId,
      url: "https://example.com/stale",
      agentKey: "agent-a",
      expectedRevision: 99,
    });
    assert.equal(revConflict.ok, false);
    assert.equal(revConflict.code, "REVISION_CONFLICT");
    assert.equal(revConflict.revision, 1);
    assert.equal(sessA.calls.length, callsBeforeConflict);

    // 7. runScript taskSpace(newName) creates a fresh dedicated space and NEVER hijacks activeSpaceId
    const runNew = await engine.runScript({
      agentKey: "agent-c",
      script: `
        const sp = await taskSpace("Brand New Isolated Task");
        return sp.spaceId;
      `,
    });
    assert.equal(runNew.ok, true);
    assert.notEqual(runNew.result, s1.spaceId);
    assert.notEqual(runNew.result, sUser.spaceId);

    // 8. runScript taskSpace() without nameOrId or spaceId creates another fresh dedicated space
    const runAnon = await engine.runScript({
      agentKey: "agent-c",
      script: `
        const sp = await taskSpace();
        return sp.spaceId;
      `,
    });
    assert.equal(runAnon.ok, true);
    assert.notEqual(runAnon.result, runNew.result);

    // 9. Per-page write lock serializes writes and re-checks ownership after acquiring lock
    sessA.navDelayMs = 40;
    const pNav1 = engine.act({
      op: "navigate",
      spaceId: s1.spaceId,
      url: "https://example.com/step-1",
      agentKey: "agent-a",
    });
    const pNav2 = engine.act({
      op: "navigate",
      spaceId: s1.spaceId,
      url: "https://example.com/step-2",
      agentKey: "agent-a",
    });
    // While nav1 holds the lock and nav2 is waiting, user takes over immediately
    await new Promise((r) => setTimeout(r, 10));
    const tk = await engine.act({ op: "takeover", spaceId: s1.spaceId, actor: "user" });
    assert.equal(tk.ok, true);
    assert.equal(tk.ownership, "user");

    const [r1, r2] = await Promise.all([pNav1, pNav2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, false);
    assert.equal(r2.code, "TAKEN_OVER");
    assert.equal(sessA.url, "https://example.com/step-1");
    assert.ok(pool.openCalls.length >= 4);
  } finally {
    engine.shutdown();
  }
});

test("HP-B01 B06: strict takeover freeze rejects ALL mutating agent ops and runScript keyboard.type with ZERO CDP calls, while allowing user actor & read-only ops", async () => {
  const { engine } = makeFakeEngine();
  try {
    const opened = await engine.act({
      op: "open",
      url: "https://example.com/app",
      agentKey: "agent-a",
      explicitCreate: true,
    });
    const sess = engine.getActiveSession(opened.spaceId) as unknown as FakeCdpSession;
    sess.setElements([
      { tag: "button", classes: ["go"], text: "Go", rect: { left: 10, top: 10, width: 80, height: 30 } },
    ]);

    const taken = await engine.act({ op: "takeover", spaceId: opened.spaceId, actor: "user" });
    assert.equal(taken.ok, true);
    assert.equal(taken.ownership, "user");
    assert.equal(taken.revision, 2);

    const callsBeforeFreeze = sess.calls.length;

    const blockedOps: Array<Parameters<AiBrowserEngine["act"]>[0]> = [
      { op: "navigate", spaceId: opened.spaceId, url: "https://example.com/blocked", agentKey: "agent-a" },
      { op: "reload", spaceId: opened.spaceId, agentKey: "agent-a" },
      { op: "back", spaceId: opened.spaceId, agentKey: "agent-a" },
      { op: "forward", spaceId: opened.spaceId, agentKey: "agent-a" },
      { op: "eval", spaceId: opened.spaceId, expression: "1 + 1", agentKey: "agent-a" },
      { op: "fetch", spaceId: opened.spaceId, url: "https://example.com/api", agentKey: "agent-a" },
      { op: "cdp", spaceId: opened.spaceId, cdpMethod: "Page.reload", agentKey: "agent-a" },
      { op: "import_cookies", spaceId: opened.spaceId, cookies: [{ name: "a", value: "b" }], agentKey: "agent-a" },
      { op: "net_clear", spaceId: opened.spaceId, agentKey: "agent-a" },
      { op: "click", spaceId: opened.spaceId, target: "button.go", agentKey: "agent-a" },
      { op: "fill", spaceId: opened.spaceId, target: "button.go", value: "hi", agentKey: "agent-a" },
      { op: "tabs", tabAction: "open", spaceId: opened.spaceId, url: "https://example.com/t2", agentKey: "agent-a" },
      { op: "tabs", tabAction: "switch", spaceId: opened.spaceId, page: "p1", agentKey: "agent-a" },
      { op: "tabs", tabAction: "close", spaceId: opened.spaceId, page: "p1", agentKey: "agent-a" },
    ];

    for (const opParams of blockedOps) {
      const res = await engine.act(opParams);
      assert.equal(res.ok, false, `Expected ${opParams.op} (${opParams.tabAction ?? ""}) to be rejected`);
      assert.equal(res.code, "TAKEN_OVER", `Expected TAKEN_OVER for ${opParams.op}`);
      assert.equal(res.ownership, "user");
      assert.equal(res.revision, 2);
    }

    // runScript keyboard.type and insertText MUST also enforce takeover freeze with ZERO insertText calls
    const scriptTypeRes = await engine.runScript({
      spaceId: opened.spaceId,
      agentKey: "agent-a",
      script: `
        const sp = await taskSpace(${JSON.stringify(opened.spaceId)});
        await sp.page("p1").keyboard.type("secret");
      `,
    });
    assert.equal(scriptTypeRes.ok, false);
    assert.match(scriptTypeRes.error ?? "", /接管|冻结|TAKEN_OVER/);

    const scriptInsertRes = await engine.runScript({
      spaceId: opened.spaceId,
      agentKey: "agent-a",
      script: `
        const sp = await taskSpace(${JSON.stringify(opened.spaceId)});
        await sp.page("p1").keyboard.insertText("secret");
      `,
    });
    assert.equal(scriptInsertRes.ok, false);
    assert.match(scriptInsertRes.error ?? "", /接管|冻结|TAKEN_OVER/);

    // ZERO CDP calls happened across every blocked op!
    assert.equal(sess.calls.length, callsBeforeFreeze);

    // Read-only ops STILL work during takeover
    const snap = await engine.act({ op: "snapshot", spaceId: opened.spaceId, agentKey: "agent-a" });
    assert.equal(snap.ok, true);
    assert.match(snap.snapshot ?? "", /Go/);
    const netList = await engine.act({ op: "net_list", spaceId: opened.spaceId, agentKey: "agent-a" });
    assert.equal(netList.ok, true);
    assert.equal(netList.requests?.length, 1);
    const tabsList = await engine.act({ op: "tabs", tabAction: "list", spaceId: opened.spaceId, agentKey: "agent-a" });
    assert.equal(tabsList.ok, true);
    assert.equal(tabsList.tabs?.length, 1);

    // Human UI toolbar actions (actor: "user") STILL work cleanly during takeover
    const userNav = await engine.act({
      op: "navigate",
      spaceId: opened.spaceId,
      url: "https://example.com/user-nav",
      actor: "user",
    });
    assert.equal(userNav.ok, true);
    assert.equal(userNav.url, "https://example.com/user-nav");

    const userOpenExisting = await engine.act({
      op: "open",
      spaceId: opened.spaceId,
      url: "https://example.com/user-open-existing",
      actor: "user",
    });
    assert.equal(userOpenExisting.ok, true);
    assert.equal(userOpenExisting.ownership, "user");
    assert.equal(userOpenExisting.url, "https://example.com/user-open-existing");

    const userBack = await engine.act({ op: "back", spaceId: opened.spaceId, actor: "user" });
    assert.equal(userBack.ok, true);
    const userTab = await engine.act({
      op: "tabs",
      tabAction: "open",
      spaceId: opened.spaceId,
      url: "https://example.com/user-tab",
      actor: "user",
    });
    assert.equal(userTab.ok, true);
    assert.equal(userTab.tabs?.length, 2);
  } finally {
    engine.shutdown();
  }
});

test("HP-B01 B05: finish({ keep }) preserves openedBy=user pages while closing non-kept agent pages, and user finish closes whole space", async () => {
  const { pool, engine } = makeFakeEngine();
  const closedIds: string[] = [];
  engine.setHooks({ onSpaceClosed: (id) => closedIds.push(id) });

  try {
    const opened = await engine.act({
      op: "open",
      url: "https://example.com/agent-p1",
      agentKey: "agent-a",
      explicitCreate: true,
    });
    const spId = opened.spaceId;

    // Agent opens p2
    const p2 = await engine.act({
      op: "tabs",
      tabAction: "open",
      spaceId: spId,
      url: "https://example.com/agent-p2",
      agentKey: "agent-a",
    });
    assert.equal(p2.ok, true);

    // User opens p3 (openedBy: "user")
    const p3 = await engine.act({
      op: "tabs",
      tabAction: "open",
      spaceId: spId,
      url: "https://example.com/user-p3",
      actor: "user",
    });
    assert.equal(p3.ok, true);

    // Agent calls finish keeping only p2 -> closes p1, keeps p2 AND user-opened p3!
    const fin = await engine.act({
      op: "finish",
      spaceId: spId,
      keep: [p2.page],
      agentKey: "agent-a",
    });
    assert.equal(fin.ok, true);
    assert.equal(fin.ownership, "user");
    assert.equal(closedIds.length, 0);

    const status = await engine.getStatus();
    const sp = status.spaces.find((s) => s.id === spId);
    assert.ok(sp, "Space must remain alive while kept/user pages exist");
    assert.equal(sp.ownership, "user");
    assert.equal(sp.ownerAgentId, undefined);
    assert.deepEqual(
      sp.pages.map((p) => p.label),
      [p2.page, p3.page],
    );
    assert.equal(sp.pages.find((p) => p.label === p3.page)?.openedBy, "user");
    assert.ok(pool.closedPortalKeys.includes(`ai-${spId}-p1`));

    // User explicitly closing space from UI closes ALL pages including user pages
    const userClose = await engine.act({
      op: "finish",
      spaceId: spId,
      actor: "user",
    });
    assert.equal(userClose.ok, true);
    assert.deepEqual(closedIds, [spId]);
    assert.equal((await engine.getStatus()).spaces.length, 0);
  } finally {
    engine.shutdown();
  }
});

test("HP-B01 P04: AMBIGUOUS_TARGET rejects duplicate elements with zero clicks, >> nth=1 succeeds, and STALE_REF fires across documentGeneration bump", async () => {
  const { engine } = makeFakeEngine();
  try {
    const opened = await engine.act({
      op: "open",
      url: "https://example.com/form",
      agentKey: "agent-a",
      explicitCreate: true,
    });
    const spId = opened.spaceId;
    const sess = engine.getActiveSession(spId) as unknown as FakeCdpSession;
    sess.setElements([
      { tag: "button", classes: ["btn"], text: "Submit", rect: { left: 10, top: 10, width: 100, height: 30 } },
      { tag: "button", classes: ["btn"], text: "Submit", rect: { left: 210, top: 10, width: 100, height: 30 } },
    ]);

    const snap = await engine.act({ op: "snapshot", spaceId: spId, agentKey: "agent-a" });
    assert.equal(snap.ok, true);
    assert.equal(snap.snapshotId, "s1:g1");
    assert.equal(snap.documentGeneration, 1);

    // Duplicate CSS selector MUST return AMBIGUOUS_TARGET with ZERO clicks
    const clickCallsBefore = sess.calls.filter((c) => c.method === "clickPoint").length;
    const ambigCss = await engine.act({ op: "click", spaceId: spId, target: "button.btn", agentKey: "agent-a" });
    assert.equal(ambigCss.ok, false);
    assert.equal(ambigCss.code, "AMBIGUOUS_TARGET");
    assert.equal(ambigCss.ambiguousCandidates?.length, 2);
    assert.equal(ambigCss.ambiguousCandidates?.[0]?.selectorHint, "button.btn >> nth=0");
    assert.equal(ambigCss.ambiguousCandidates?.[1]?.selectorHint, "button.btn >> nth=1");
    assert.equal(ambigCss.ambiguousCandidates?.[0]?.ref, "@e1");
    assert.equal(ambigCss.ambiguousCandidates?.[1]?.ref, "@e2");
    assert.equal(sess.calls.filter((c) => c.method === "clickPoint").length, clickCallsBefore);

    // Duplicate text= selector MUST also return AMBIGUOUS_TARGET with ZERO clicks
    const ambigText = await engine.act({ op: "click", spaceId: spId, target: "text=Submit", agentKey: "agent-a" });
    assert.equal(ambigText.ok, false);
    assert.equal(ambigText.code, "AMBIGUOUS_TARGET");
    assert.equal(sess.calls.filter((c) => c.method === "clickPoint").length, clickCallsBefore);

    // Explicit >> nth=1 disambiguates and clicks the 2nd button center (210 + 50 = 260, 10 + 15 = 25)
    const nthOk = await engine.act({ op: "click", spaceId: spId, target: "button.btn >> nth=1", agentKey: "agent-a" });
    assert.equal(nthOk.ok, true);
    const clickCalls = sess.calls.filter((c) => c.method === "clickPoint");
    assert.equal(clickCalls.length, 1);
    assert.equal(clickCalls[0]?.args[0], 260);
    assert.equal(clickCalls[0]?.args[1], 25);

    // Fresh snapshot -> navigate bumps documentGeneration to 2 -> old snapshotId returns STALE_REF with ZERO clicks
    const snap2 = await engine.act({ op: "snapshot", spaceId: spId, agentKey: "agent-a" });
    assert.equal(snap2.snapshotId, "s2:g1");

    const nav = await engine.act({
      op: "navigate",
      spaceId: spId,
      url: "https://example.com/next",
      agentKey: "agent-a",
    });
    assert.equal(nav.ok, true);
    assert.equal(nav.documentGeneration, 2);

    const stale = await engine.act({
      op: "click",
      spaceId: spId,
      target: "@e1",
      snapshotId: snap2.snapshotId,
      agentKey: "agent-a",
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, "STALE_REF");
    assert.equal(stale.documentGeneration, 2);
    assert.equal(sess.calls.filter((c) => c.method === "clickPoint").length, 1);
  } finally {
    engine.shutdown();
  }
});

test("HP-B01: runScript timeout aborts lease so late calls cannot mutate page", async () => {
  const { engine } = makeFakeEngine();
  try {
    const opened = await engine.act({
      op: "open",
      url: "https://example.com/start",
      agentKey: "agent-a",
      explicitCreate: true,
    });
    const spId = opened.spaceId;
    const sess = engine.getActiveSession(spId) as unknown as FakeCdpSession;

    const runRes = await engine.runScript({
      spaceId: spId,
      agentKey: "agent-a",
      timeoutMs: 1000,
      script: `
        const sp = await taskSpace(${JSON.stringify(spId)});
        const pg = sp.page("p1");
        setTimeout(() => {
          pg.goto("https://example.com/late-mutation").catch(() => {});
          pg.keyboard.type("late-input").catch(() => {});
        }, 1080);
        await new Promise((r) => setTimeout(r, 2000));
      `,
    });
    assert.equal(runRes.ok, false);
    assert.equal(runRes.timedOut, true);

    // Wait past the scheduled late mutation and verify zero late mutations occurred
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(sess.url, "https://example.com/start");
    assert.equal(sess.calls.filter((c) => c.method === "insertText").length, 0);
    assert.equal(
      sess.calls.filter((c) => c.method === "navigateTo" && c.args[0] === "https://example.com/late-mutation").length,
      0,
    );
  } finally {
    engine.shutdown();
  }
});

test("HP-B01: ephemeral profile creates & disposes browserContextId, getStatus omits previewDataUrl by default & over bridge, includes it when includePreviews=true", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-b01-ephemeral-"));
  const bridgePath = join(dir, "hostd-browser.json");
  const cfgOn = join(dir, "cfg-on.json");
  writeFileSync(cfgOn, JSON.stringify({ plugins: { aiBrowser: true } }), "utf8");

  const { pool, engine } = makeFakeEngine();
  try {
    await startResidentBrowserBridge(engine, { bridgePath, configPath: cfgOn });

    const opened = await engine.act({
      op: "open",
      url: "https://example.com/isolated",
      agentKey: "agent-ephemeral",
      explicitCreate: true,
      profileMode: "ephemeral",
    });
    assert.equal(opened.ok, true);
    assert.equal(opened.profileId, `ephemeral:${opened.spaceId}`);
    assert.equal(opened.profileLabel, "临时隔离");
    assert.equal(pool.createdContexts.length, 1);
    assert.equal(pool.openCalls[0]?.browserContextId, pool.createdContexts[0]);

    // Give async thumbnail capture a tick
    await new Promise((r) => setTimeout(r, 20));

    // Default getStatus() and HTTP bridge MUST omit previewDataUrl (privacy/bandwidth guard)
    const defaultStatus = await engine.getStatus();
    assert.equal(defaultStatus.spaces[0]?.previewDataUrl, undefined);

    const bridged = await getBrowserStatus({ bridgePath, configPath: cfgOn });
    assert.equal(bridged.spaces.length, 1);
    const sp = bridged.spaces[0]!;
    assert.equal(sp.profileId, `ephemeral:${opened.spaceId}`);
    assert.equal(sp.profileLabel, "临时隔离");
    assert.equal(sp.ownerAgentId, "agent-ephemeral");
    assert.equal(sp.revision, 1);
    assert.equal(sp.previewDataUrl, undefined);
    assert.equal(sp.pages[0]?.origin, "https://example.com");
    assert.equal(sp.pages[0]?.documentGeneration, 1);
    assert.ok(sp.pages[0]?.pageId?.startsWith(`${opened.spaceId}:p1:`));

    // Authenticated UI opt-in includePreviews=true returns previewDataUrl
    const withPreviews = await engine.getStatus({ includePreviews: true });
    assert.match(withPreviews.spaces[0]?.previewDataUrl ?? "", /^data:image\/jpeg;base64,/);

    const pluginWithPreviews = await getBrowserStatus({ engine, enabledOverride: true, includePreviews: true });
    assert.match(pluginWithPreviews.spaces[0]?.previewDataUrl ?? "", /^data:image\/jpeg;base64,/);

    // Oversized frame (>120,000 chars) is capped and never replaces cached preview with huge payload
    const sess = engine.getActiveSession(opened.spaceId) as unknown as FakeCdpSession;
    sess.latestFrame = {
      portalId: sess.portalId,
      seq: 2,
      mime: "image/jpeg",
      data: "A".repeat(130_000),
      width: 1280,
      height: 820,
      at: Date.now(),
    };
    const capped = await engine.getStatus({ includePreviews: true });
    assert.ok((capped.spaces[0]?.previewDataUrl?.length ?? 0) <= 120_064);

    // Closing the ephemeral space MUST dispose its isolated browserContextId
    await engine.act({ op: "finish", spaceId: opened.spaceId, actor: "user" });
    assert.deepEqual(pool.disposedContexts, pool.createdContexts);
  } finally {
    await stopResidentBrowserBridge();
    engine.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HP-B01 adversarial BLOCKER 1: agent cannot self-resume takeover/handoff directly or via claimTaskSpace/takeOverTaskSpace; only actor=user can resume", async () => {
  const { engine } = makeFakeEngine();
  try {
    const opened = await engine.act({
      op: "open",
      url: "https://example.com/secure",
      agentKey: "agent-a",
      explicitCreate: true,
    });
    const spId = opened.spaceId;

    // 1. User takeover
    const tk = await engine.act({ op: "takeover", spaceId: spId, actor: "user" });
    assert.equal(tk.ok, true);
    assert.equal(tk.ownership, "user");
    const revAfterTakeover = tk.revision!;

    // Agent trying resume MUST fail with TAKEN_OVER and ZERO state change
    const agentResume = await engine.act({ op: "resume", spaceId: spId, agentKey: "agent-a" });
    assert.equal(agentResume.ok, false);
    assert.equal(agentResume.code, "TAKEN_OVER");
    assert.equal(agentResume.ownership, "user");
    assert.equal(agentResume.revision, revAfterTakeover);

    // runScript claimTaskSpace & takeOverTaskSpace MUST fail with TAKEN_OVER
    const claimRes = await engine.runScript({
      agentKey: "agent-a",
      script: `await claimTaskSpace(${JSON.stringify(spId)});`,
    });
    assert.equal(claimRes.ok, false);
    assert.match(claimRes.error ?? "", /TAKEN_OVER|接管|交还/);

    const takeOverRes = await engine.runScript({
      agentKey: "agent-a",
      script: `await takeOverTaskSpace(${JSON.stringify(spId)});`,
    });
    assert.equal(takeOverRes.ok, false);
    assert.match(takeOverRes.error ?? "", /TAKEN_OVER|接管|交还/);

    // Space ownership & revision remain untouched
    const midStatus = await engine.getStatus();
    assert.equal(midStatus.spaces[0]?.ownership, "user");
    assert.equal(midStatus.spaces[0]?.revision, revAfterTakeover);

    // Only actor="user" may resume
    const userResume = await engine.act({ op: "resume", spaceId: spId, actor: "user" });
    assert.equal(userResume.ok, true);
    assert.equal(userResume.ownership, "agentWorking");
    assert.equal(userResume.revision, revAfterTakeover + 1);

    // 2. Agent handoff — agent STILL cannot self-resume until user clicks resume
    const ho = await engine.act({ op: "handoff", spaceId: spId, agentKey: "agent-a", reason: "2FA" });
    assert.equal(ho.ok, true);
    assert.equal(ho.ownership, "agentHandoff");
    const revAfterHandoff = ho.revision!;

    const agentResumeHandoff = await engine.act({ op: "resume", spaceId: spId, agentKey: "agent-a" });
    assert.equal(agentResumeHandoff.ok, false);
    assert.equal(agentResumeHandoff.code, "TAKEN_OVER");
    assert.equal(agentResumeHandoff.ownership, "agentHandoff");
    assert.equal(agentResumeHandoff.revision, revAfterHandoff);

    const claimHandoff = await engine.runScript({
      agentKey: "agent-a",
      script: `await claimTaskSpace(${JSON.stringify(spId)});`,
    });
    assert.equal(claimHandoff.ok, false);
    assert.match(claimHandoff.error ?? "", /TAKEN_OVER|接管|交还/);

    const userResumeHandoff = await engine.act({ op: "resume", spaceId: spId, actor: "user" });
    assert.equal(userResumeHandoff.ok, true);
    assert.equal(userResumeHandoff.ownership, "agentWorking");
  } finally {
    engine.shutdown();
  }
});

test("HP-B01 adversarial BLOCKER 2: runScript option-spread actor spoofing & HTTP bridge actor spoofing are forced to actor=agent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-b01-spoof-"));
  const bridgePath = join(dir, "hostd-browser.json");
  const cfgOn = join(dir, "cfg-on.json");
  writeFileSync(cfgOn, JSON.stringify({ plugins: { aiBrowser: true } }), "utf8");

  const { engine } = makeFakeEngine();
  try {
    await startResidentBrowserBridge(engine, { bridgePath, configPath: cfgOn });
    const opened = await engine.act({
      op: "open",
      url: "https://example.com/bank",
      agentKey: "agent-a",
      explicitCreate: true,
    });
    const spId = opened.spaceId;
    const sess = engine.getActiveSession(spId) as unknown as FakeCdpSession;
    sess.setElements([
      { tag: "button", classes: ["pay"], text: "Pay", rect: { left: 10, top: 10, width: 80, height: 30 } },
    ]);

    await engine.act({ op: "takeover", spaceId: spId, actor: "user" });
    const callsBefore = sess.calls.length;

    // 1. runScript attempting actor="user" spoof via opts spread MUST be blocked with TAKEN_OVER
    const spoofScript = await engine.runScript({
      spaceId: spId,
      agentKey: "agent-a",
      script: `
        const sp = await taskSpace(${JSON.stringify(spId)});
        const clickRes = await sp.page("p1").click("button.pay", { actor: "user" });
        const fillRes = await sp.page("p1").fill("button.pay", "999", { actor: "user" });
        return { clickCode: clickRes.code, clickOk: clickRes.ok, fillCode: fillRes.code, fillOk: fillRes.ok };
      `,
    });
    assert.equal(spoofScript.ok, true);
    assert.deepEqual(spoofScript.result, {
      clickCode: "TAKEN_OVER",
      clickOk: false,
      fillCode: "TAKEN_OVER",
      fillOk: false,
    });

    // 2. HTTP bridge attempting actor="user" spoof on navigate/resume/finish MUST be forced to actor="agent" -> TAKEN_OVER
    const bridgeNav = await runBrowserAct(
      { op: "navigate", spaceId: spId, url: "https://example.com/spoof", agentKey: "agent-a", actor: "user" },
      { bridgePath, configPath: cfgOn },
    );
    assert.equal(bridgeNav.ok, false);
    assert.equal(bridgeNav.code, "TAKEN_OVER");

    const bridgeResume = await runBrowserAct(
      { op: "resume", spaceId: spId, agentKey: "agent-a", actor: "user" },
      { bridgePath, configPath: cfgOn },
    );
    assert.equal(bridgeResume.ok, false);
    assert.equal(bridgeResume.code, "TAKEN_OVER");

    const bridgeFinish = await runBrowserAct(
      { op: "finish", spaceId: spId, agentKey: "agent-a", actor: "user" },
      { bridgePath, configPath: cfgOn },
    );
    assert.equal(bridgeFinish.ok, false);
    assert.equal(bridgeFinish.code, "TAKEN_OVER");

    // ZERO CDP calls executed and space still intact in user ownership
    assert.equal(sess.calls.length, callsBefore);
    assert.equal((await engine.getStatus()).spaces.length, 1);
    assert.equal((await engine.getStatus()).spaces[0]?.ownership, "user");
  } finally {
    await stopResidentBrowserBridge();
    engine.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HP-B01 adversarial BLOCKER 3 & 4: anonymous caller and other agent during handoff hit SPACE_LEASE_CONFLICT; agent finish during takeover/handoff hits TAKEN_OVER", async () => {
  const { engine } = makeFakeEngine();
  try {
    const opened = await engine.act({
      op: "open",
      url: "https://example.com/work",
      agentKey: "agent-a",
      explicitCreate: true,
    });
    const spId = opened.spaceId;
    const sess = engine.getActiveSession(spId) as unknown as FakeCdpSession;
    const callsBefore = sess.calls.length;

    // BLOCKER 3a: Anonymous caller (no agentKey) mutating agent-a's space MUST fail with SPACE_LEASE_CONFLICT
    for (const anonOp of [
      { op: "navigate" as const, spaceId: spId, url: "https://example.com/anon" },
      { op: "open" as const, spaceId: spId, url: "https://example.com/anon" },
      { op: "tabs" as const, tabAction: "open" as const, spaceId: spId, url: "https://example.com/anon" },
      { op: "finish" as const, spaceId: spId },
      { op: "handoff" as const, spaceId: spId },
    ]) {
      const res = await engine.act(anonOp);
      assert.equal(res.ok, false, `Expected anonymous ${anonOp.op} to fail`);
      assert.equal(res.code, "SPACE_LEASE_CONFLICT", `Expected SPACE_LEASE_CONFLICT for anonymous ${anonOp.op}`);
    }
    assert.equal(sess.calls.length, callsBefore);

    // BLOCKER 3b + 4a: During agentHandoff, agent-b hits SPACE_LEASE_CONFLICT and owner agent-a finish hits TAKEN_OVER
    const ho = await engine.act({ op: "handoff", spaceId: spId, agentKey: "agent-a", reason: "captcha" });
    assert.equal(ho.ok, true);
    assert.equal(ho.ownership, "agentHandoff");

    const otherMutateHandoff = await engine.act({
      op: "navigate",
      spaceId: spId,
      url: "https://example.com/b",
      agentKey: "agent-b",
    });
    assert.equal(otherMutateHandoff.ok, false);
    assert.equal(otherMutateHandoff.code, "SPACE_LEASE_CONFLICT");

    const otherResumeHandoff = await engine.act({ op: "resume", spaceId: spId, agentKey: "agent-b" });
    assert.equal(otherResumeHandoff.ok, false);
    assert.equal(otherResumeHandoff.code, "SPACE_LEASE_CONFLICT");

    const ownerFinishHandoff = await engine.act({ op: "finish", spaceId: spId, agentKey: "agent-a" });
    assert.equal(ownerFinishHandoff.ok, false);
    assert.equal(ownerFinishHandoff.code, "TAKEN_OVER");
    assert.equal((await engine.getStatus()).spaces.length, 1);
    assert.equal((await engine.getStatus()).spaces[0]?.pages.length, 1);

    // BLOCKER 4b: During user takeover, agent-a finish MUST fail with TAKEN_OVER and preserve space & pages
    await engine.act({ op: "takeover", spaceId: spId, actor: "user" });
    const ownerFinishTakeover = await engine.act({ op: "finish", spaceId: spId, agentKey: "agent-a" });
    assert.equal(ownerFinishTakeover.ok, false);
    assert.equal(ownerFinishTakeover.code, "TAKEN_OVER");
    assert.equal((await engine.getStatus()).spaces.length, 1);
    assert.equal((await engine.getStatus()).spaces[0]?.pages.length, 1);
    assert.equal(sess.calls.length, callsBefore);
  } finally {
    engine.shutdown();
  }
});

test("HP-B01 adversarial BLOCKER 5: ephemeral profile fails closed on context failure & non-default persistent profileId fails closed", async () => {
  const { pool, engine } = makeFakeEngine();
  try {
    // 1. createBrowserContext throws -> MUST fail closed with zero spaces created
    pool.createContextMode = "throw";
    await assert.rejects(
      () =>
        engine.act({
          op: "open",
          url: "https://example.com/ephemeral-fail",
          agentKey: "agent-a",
          explicitCreate: true,
          profileMode: "ephemeral",
        }),
      /无法创建独立的临时隔离上下文.*已拒绝降级到持久 Profile/,
    );
    assert.equal((await engine.getStatus()).spaces.length, 0);

    // 2. createBrowserContext returns undefined -> MUST fail closed with zero spaces created
    pool.createContextMode = "undefined";
    await assert.rejects(
      () =>
        engine.act({
          op: "open",
          url: "https://example.com/ephemeral-undef",
          agentKey: "agent-a",
          explicitCreate: true,
          profileMode: "ephemeral",
        }),
      /无法创建独立的临时隔离上下文.*已拒绝降级到持久 Profile/,
    );
    assert.equal((await engine.getStatus()).spaces.length, 0);

    // 3. Non-default persistent profileId -> MUST fail closed instead of pretending unisolated label is separate profile
    pool.createContextMode = "ok";
    await assert.rejects(
      () =>
        engine.act({
          op: "open",
          url: "https://example.com/custom-profile",
          agentKey: "agent-a",
          explicitCreate: true,
          profileMode: "persistent",
          profileId: "work-unisolated",
        }),
      /当前仅支持 default 持久 Profile 或 profileMode=ephemeral 临时隔离/,
    );
    assert.equal((await engine.getStatus()).spaces.length, 0);
  } finally {
    engine.shutdown();
  }
});

test("HP-B01 adversarial MINOR 9 & 10: concurrent createKey single-flight produces strictly 1 space; tabs close & finish serialize with in-flight page writes", async () => {
  const { pool, engine } = makeFakeEngine();
  try {
    // MINOR 9: Two concurrent opens with identical createKey + slow async createBrowserContext -> strictly 1 space & 1 context
    pool.createContextDelayMs = 40;
    const [o1, o2] = await Promise.all([
      engine.act({
        op: "open",
        url: "https://example.com/race",
        agentKey: "agent-race",
        createKey: "same-key",
        profileMode: "ephemeral",
      }),
      engine.act({
        op: "open",
        url: "https://example.com/race",
        agentKey: "agent-race",
        createKey: "same-key",
        profileMode: "ephemeral",
      }),
    ]);
    assert.equal(o1.ok, true);
    assert.equal(o2.ok, true);
    assert.equal(o1.spaceId, o2.spaceId);
    assert.equal(pool.createdContexts.length, 1);
    assert.equal((await engine.getStatus()).spaces.length, 1);

    // MINOR 10: tabs close and finish serialize against in-flight navigate on the same page
    const spId = o1.spaceId;
    const tab2 = await engine.act({
      op: "tabs",
      tabAction: "open",
      spaceId: spId,
      url: "https://example.com/p2",
      agentKey: "agent-race",
    });
    assert.equal(tab2.ok, true);
    const sessP2 = engine.getActiveSession(spId, tab2.page) as unknown as FakeCdpSession;
    sessP2.navDelayMs = 45;

    const order: string[] = [];
    const navPromise = engine
      .act({
        op: "navigate",
        spaceId: spId,
        page: tab2.page,
        url: "https://example.com/p2-after",
        agentKey: "agent-race",
      })
      .then((res) => {
        order.push(`nav:${res.ok}`);
        return res;
      });

    await new Promise((r) => setTimeout(r, 10));
    const closePromise = engine
      .act({
        op: "tabs",
        tabAction: "close",
        spaceId: spId,
        page: tab2.page,
        agentKey: "agent-race",
      })
      .then((res) => {
        order.push(`close:${res.ok}`);
        return res;
      });

    const [navRes, closeRes] = await Promise.all([navPromise, closePromise]);
    assert.equal(navRes.ok, true);
    assert.equal(closeRes.ok, true);
    assert.deepEqual(order, ["nav:true", "close:true"]);

    // Also verify finish waits for in-flight navigate on p1 before closing the space
    const sessP1 = engine.getActiveSession(spId, "p1") as unknown as FakeCdpSession;
    sessP1.navDelayMs = 45;
    const finOrder: string[] = [];
    const navP1 = engine
      .act({
        op: "navigate",
        spaceId: spId,
        page: "p1",
        url: "https://example.com/p1-final",
        agentKey: "agent-race",
      })
      .then((res) => {
        finOrder.push(`nav:${res.ok}`);
        return res;
      });
    await new Promise((r) => setTimeout(r, 10));
    const finP = engine
      .act({
        op: "finish",
        spaceId: spId,
        agentKey: "agent-race",
      })
      .then((res) => {
        finOrder.push(`finish:${res.ok}`);
        return res;
      });
    const [navP1Res, finRes] = await Promise.all([navP1, finP]);
    assert.equal(navP1Res.ok, true);
    assert.equal(finRes.ok, true);
    assert.deepEqual(finOrder, ["nav:true", "finish:true"]);
    assert.equal((await engine.getStatus()).spaces.length, 0);
  } finally {
    engine.shutdown();
  }
});

test("HP-B01 adversarial R2: ephemeral open never reuses persistent user space, rejects mismatched spaceId, single-flights spaceId, and enforces takeover lease", async () => {
  const { pool, engine } = makeFakeEngine();
  pool.createContextDelayMs = 30;
  try {
    // 1. Create a persistent default user space first
    const base = await engine.act({
      op: "open",
      url: "https://example.com/user-cookies",
      actor: "user",
      explicitCreate: true,
    });
    assert.equal(base.ok, true);
    assert.equal(base.profileId, "default");
    const persistentId = base.spaceId;

    // 2. Default open({ profileMode: "ephemeral" }) WITHOUT explicitCreate MUST allocate an isolated ephemeral space (never reuse persistentId!)
    const ephem = await engine.act({
      op: "open",
      url: "https://example.com/isolated-task",
      agentKey: "agent-iso",
      profileMode: "ephemeral",
    });
    assert.equal(ephem.ok, true);
    assert.notEqual(ephem.spaceId, persistentId);
    assert.notEqual(ephem.profileId, "default");
    assert.equal(pool.createdContexts.length, 1);

    // 3. Targeting an existing persistent space with profileMode: "ephemeral" MUST fail closed with PROFILE_MISMATCH
    const mismatch = await engine.act({
      op: "open",
      spaceId: persistentId,
      url: "https://example.com/try-mix",
      agentKey: "agent-iso",
      profileMode: "ephemeral",
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, "PROFILE_MISMATCH");

    // 4. Concurrent open({ spaceId: "ephem-race", profileMode: "ephemeral" }) MUST single-flight (1 context, 0 leaked contexts)
    const beforeCtxCount = pool.createdContexts.length;
    const [r1, r2] = await Promise.all([
      engine.act({
        op: "open",
        spaceId: "ephem-race",
        url: "https://example.com/r1",
        agentKey: "agent-r",
        profileMode: "ephemeral",
      }),
      engine.act({
        op: "open",
        spaceId: "ephem-race",
        url: "https://example.com/r2",
        agentKey: "agent-r",
        profileMode: "ephemeral",
      }),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r1.spaceId, "ephem-race");
    assert.equal(r2.spaceId, "ephem-race");
    assert.equal(pool.createdContexts.length - beforeCtxCount, 1, "must allocate strictly one ephemeral context");

    // 5. Rogue agent cannot call takeover on another agent's leased space, while actor="user" can
    const rogueTakeover = await engine.act({
      op: "takeover",
      spaceId: ephem.spaceId,
      agentKey: "agent-rogue",
    });
    assert.equal(rogueTakeover.ok, false);
    assert.equal(rogueTakeover.code, "SPACE_LEASE_CONFLICT");

    const userTakeover = await engine.act({
      op: "takeover",
      spaceId: ephem.spaceId,
      actor: "user",
    });
    assert.equal(userTakeover.ok, true);
    assert.equal(userTakeover.ownership, "user");

    // 6. browser.run (runScript) with profileMode:"ephemeral" MUST also reject persistent spaces across ALL 3 reuse paths
    const ckBase = await engine.act({
      op: "open",
      url: "https://example.com/ck-persistent",
      agentKey: "agent-run",
      createKey: "persist-ck",
      profileMode: "persistent",
    });
    assert.equal(ckBase.ok, true);

    const run1 = await engine.runScript({
      agentKey: "agent-run",
      profileMode: "ephemeral",
      script: `await taskSpace(${JSON.stringify(persistentId)}); return "leaked";`,
    });
    assert.equal(run1.ok, false);
    assert.match(run1.error ?? "", /PROFILE_MISMATCH/);

    const run2 = await engine.runScript({
      agentKey: "agent-run",
      spaceId: persistentId,
      profileMode: "ephemeral",
      script: `await taskSpace(); return "leaked";`,
    });
    assert.equal(run2.ok, false);
    assert.match(run2.error ?? "", /PROFILE_MISMATCH/);

    const run3 = await engine.runScript({
      agentKey: "agent-run",
      createKey: "persist-ck",
      profileMode: "ephemeral",
      script: `await taskSpace(); return "leaked";`,
    });
    assert.equal(run3.ok, false);
    assert.match(run3.error ?? "", /PROFILE_MISMATCH/);
  } finally {
    engine.shutdown();
  }
});

test("dispatchPortalInput protects agentWorking viewport, auto-transfers ownership on active input, and suppresses event storms on move/wheel/viewport", async () => {
  const pool = new FakeCdpBrowserPool();
  let changeEvents = 0;
  const engine = new AiBrowserEngine({
    pool: pool as unknown as NonNullable<ConstructorParameters<typeof AiBrowserEngine>[0]>["pool"],
    hooks: {
      onSpaceChanged: () => {
        changeEvents += 1;
      },
    },
  });
  try {
    const opened = await engine.act({
      op: "open",
      url: "https://example.com/live",
      agentKey: "agent-smooth",
    });
    assert.equal(opened.ok, true);
    assert.equal(opened.ownership, "agentWorking");
    const spaceId = opened.spaceId;
    const sess = engine.getActiveSession(spaceId, "p1") as unknown as FakeCdpSession;
    const beforeEvents = changeEvents;

    // 1. Viewport resize while agentWorking is ignored so AI coordinates remain stable
    await engine.dispatchPortalInput(spaceId, { type: "viewport", width: 920, height: 610, dpr: 2 });
    assert.equal(
      sess.calls.some((c) => c.method === "dispatchInput" && (c.args[0] as { type?: string })?.type === "viewport"),
      false,
      "viewport resize must not mutate active AI layout",
    );
    assert.equal(changeEvents, beforeEvents);

    // 2. Passive pointer move / wheel must NOT spam onSpaceChanged or steal ownership
    await engine.dispatchPortalInput(spaceId, { type: "pointer", action: "move", nx: 0.4, ny: 0.4 });
    await engine.dispatchPortalInput(spaceId, { type: "wheel", nx: 0.4, ny: 0.4, deltaX: 0, deltaY: 120 });
    assert.equal(changeEvents, beforeEvents, "mousemove and wheel must not trigger spaceChanged broadcasts");
    assert.equal((await engine.getStatus()).spaces[0]?.ownership, "agentWorking");

    // 3. Active human click auto-transfers ownership to user (freezing agent) and emits exactly one spaceChanged
    await engine.dispatchPortalInput(spaceId, { type: "pointer", action: "down", nx: 0.5, ny: 0.5, button: "left" });
    assert.equal((await engine.getStatus()).spaces[0]?.ownership, "user");
    assert.equal(changeEvents, beforeEvents + 1);

    // 4. Now under user ownership, viewport resize dispatches to CDP cleanly with zero extra spaceChanged storm
    const eventsAfterTakeover = changeEvents;
    await engine.dispatchPortalInput(spaceId, { type: "viewport", width: 920, height: 610, dpr: 2 });
    assert.equal(sess.viewportW, 920);
    assert.equal(sess.viewportH, 610);
    await engine.dispatchPortalInput(spaceId, { type: "pointer", action: "move", nx: 0.6, ny: 0.6 });
    await engine.dispatchPortalInput(spaceId, { type: "wheel", nx: 0.6, ny: 0.6, deltaX: 0, deltaY: -80 });
    assert.equal(changeEvents, eventsAfterTakeover);
  } finally {
    engine.shutdown();
  }
});


// ---------------------------------------------------------------------------------------------
// v0.2.67 browser parity: help, downloads, file chooser, events, select, pointer/keyboard halves,
// adopt/release/waitForControl, CLI --help. Takeover protection must stay intact.

async function openAgentSpace(engine: AiBrowserEngine, agentKey = "agent-a") {
  const opened = await engine.act({ op: "open", url: "https://example.com/start", agentKey, explicitCreate: true });
  assert.equal(opened.ok, true);
  return opened.spaceId;
}

test("browser run: help() prints into stdout by itself, topics resolve", async () => {
  const { engine } = makeFakeEngine();
  try {
    const res = await engine.runScript({ agentKey: "agent-a", script: `help(); help("downloads");` });
    assert.equal(res.ok, true, res.error);
    assert.match(res.stdout, /TaskSpace: .*adopt/);
    assert.match(res.stdout, /waitForEvent\('download'/);
    assert.match(browserScriptHelp("page.selectOption"), /null or \[\] clears/);
    assert.match(browserScriptHelp("nonsense-topic"), /No help/);
  } finally {
    engine.shutdown();
  }
});

test("browser run: screenshot rejects relative paths and auto-writes to a temp file when omitted", async () => {
  const { engine } = makeFakeEngine();
  try {
    const spaceId = await openAgentSpace(engine);
    const rel = await engine.runScript({ spaceId, agentKey: "agent-a", script: `await (await taskSpace()).page("p1").screenshot({ path: "shot.png" });` });
    assert.equal(rel.ok, false);
    assert.match(rel.error ?? "", /绝对路径/);
    const auto = await engine.runScript({ spaceId, agentKey: "agent-a", script: `return await (await taskSpace()).page("p1").screenshot();` });
    assert.equal(auto.ok, true, auto.error);
    assert.match(String(auto.result), /hp-shot-.*\.png$/);
    assert.ok(String(auto.result).startsWith("/") || /^[A-Za-z]:\\/.test(String(auto.result)));
  } finally {
    engine.shutdown();
  }
});

test("browser run: waitForEvent('download') saves to an absolute path, creates parents, cleans the round dir", async () => {
  const { engine, pool } = makeFakeEngine();
  const outRoot = mkdtempSync(join(tmpdir(), "hp-dl-test-"));
  try {
    const spaceId = await openAgentSpace(engine);
    const dest = join(outRoot, "nested", "deeper", "report.csv");
    const run = engine.runScript({
      spaceId,
      agentKey: "agent-a",
      script: `
        const page = (await taskSpace()).page("p1");
        const d = await page.waitForEvent("download", { timeout: 5000 });
        const saved = await d.saveAs(${JSON.stringify(dest)});
        let rel = null; try { await d.saveAs("relative.csv"); } catch (e) { rel = e.message; }
        return { url: d.url(), name: d.suggestedFilename(), saved, failure: await d.failure(), rel };
      `,
    });
    let dir = "";
    for (let i = 0; i < 100 && !dir; i++) {
      await new Promise((r) => setTimeout(r, 10));
      const call = pool.browserCdpCalls.find((c) => c.method === "Browser.setDownloadBehavior" && c.params.behavior === "allowAndName");
      dir = String(call?.params.downloadPath ?? "");
    }
    assert.ok(dir, "download behaviour armed with a temp dir");
    const sess = engine.getActiveSession(spaceId) as unknown as FakeCdpSession;
    pool.emitBrowser("Browser.downloadWillBegin", { guid: "g-1", url: "https://example.com/r.csv", suggestedFilename: "r.csv", frameId: sess.targetId });
    writeFileSync(join(dir, "g-1"), "a,b\n1,2\n");
    pool.emitBrowser("Browser.downloadProgress", { guid: "g-1", state: "completed" });
    const res = await run;
    assert.equal(res.ok, true, res.error);
    const r = res.result as { url: string; name: string; saved: string; failure: unknown; rel: string };
    assert.equal(r.url, "https://example.com/r.csv");
    assert.equal(r.name, "r.csv");
    assert.equal(r.failure, null);
    assert.match(r.rel, /绝对路径/);
    assert.equal(readFileSync(dest, "utf8"), "a,b\n1,2\n");
    assert.equal(existsSync(dir), false, "round-local download dir removed");
    assert.ok(pool.browserCdpCalls.some((c) => c.method === "Browser.setDownloadBehavior" && c.params.behavior === "default"));
  } finally {
    rmSync(outRoot, { recursive: true, force: true });
    engine.shutdown();
  }
});

test("browser run: waitForFileChooser intercepts the chooser and sets absolute files by backend node", async () => {
  const { engine } = makeFakeEngine();
  const root = mkdtempSync(join(tmpdir(), "hp-fc-"));
  try {
    const file = join(root, "a.pdf");
    writeFileSync(file, "%PDF");
    const spaceId = await openAgentSpace(engine);
    const sess = engine.getActiveSession(spaceId) as unknown as FakeCdpSession;
    const run = engine.runScript({
      spaceId,
      agentKey: "agent-a",
      script: `
        const page = (await taskSpace()).page("p1");
        const fc = await page.waitForFileChooser({ timeout: 3000 });
        let rel = null; try { await fc.setFiles("a.pdf"); } catch (e) { rel = e.message; }
        const r = await fc.setFiles(${JSON.stringify(file)});
        return { multiple: fc.isMultiple(), ok: r.ok, rel };
      `,
    });
    for (let i = 0; i < 100 && !sess.calls.some((c) => c.method === "rawCdp" && (c.args[0] as string) === "Page.setInterceptFileChooserDialog"); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    sess.emitCdp("Page.fileChooserOpened", { backendNodeId: 77, mode: "selectSingle" });
    const res = await run;
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.result, { multiple: false, ok: true, rel: (res.result as { rel: string }).rel });
    assert.match((res.result as { rel: string }).rel, /绝对路径/);
    const set = sess.calls.find((c) => c.method === "rawCdp" && c.args[0] === "DOM.setFileInputFiles");
    assert.deepEqual(set?.args[1], { files: [file], backendNodeId: 77 });
  } finally {
    rmSync(root, { recursive: true, force: true });
    engine.shutdown();
  }
});

test("browser run: console()/events()/waitForEvent('dialog') expose page events", async () => {
  const { engine } = makeFakeEngine();
  try {
    const spaceId = await openAgentSpace(engine);
    const sess = engine.getActiveSession(spaceId) as unknown as FakeCdpSession;
    sess.pageEvents = [
      { seq: 1, at: 1, kind: "console", level: "log", text: "hello" },
      { seq: 2, at: 2, kind: "pageerror", level: "error", text: "TypeError: x is undefined" },
      { seq: 3, at: 3, kind: "dialog", level: "confirm", text: "Delete?" },
    ];
    const run = engine.runScript({
      spaceId,
      agentKey: "agent-a",
      script: `
        const page = (await taskSpace()).page("p1");
        const consoleOnly = await page.console();
        const newer = await page.console({ since: 1 });
        const dialogs = await page.events({ kinds: ["dialog"] });
        const d = await page.waitForEvent("dialog", { timeout: 2000 });
        return { consoleOnly: consoleOnly.length, newer: newer.map((e) => e.text), dialogs: dialogs.length, d };
      `,
    });
    for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 5));
    sess.emitCdp("Page.javascriptDialogOpening", { type: "prompt", message: "Name?", defaultPrompt: "x" });
    const res = await run;
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.result, {
      consoleOnly: 2,
      newer: ["TypeError: x is undefined"],
      dialogs: 1,
      d: { type: "prompt", message: "Name?", defaultPrompt: "x" },
    });
  } finally {
    engine.shutdown();
  }
});

test("CdpSession records console, uncaught errors and dialogs into a bounded ring", () => {
  const s = new CdpSession("portal-x", "target-x", "about:blank");
  const rec = (m: string, p: unknown) => (s as unknown as { recordPageEvent: (m: string, p: unknown) => void }).recordPageEvent(m, p);
  rec("Runtime.consoleAPICalled", { type: "warning", args: [{ type: "string", value: "careful" }, { type: "number", value: 3 }] });
  rec("Runtime.exceptionThrown", { exceptionDetails: { text: "Uncaught", exception: { description: "Error: boom" } } });
  rec("Page.javascriptDialogOpening", { type: "alert", message: "hi" });
  rec("Network.requestWillBeSent", {});
  const ev = s.getPageEvents();
  assert.deepEqual(ev.map((e) => [e.kind, e.level, e.text]), [
    ["console", "warning", "careful 3"],
    ["pageerror", "error", "Error: boom"],
    ["dialog", "alert", "hi"],
  ]);
  for (let i = 0; i < 400; i++) rec("Runtime.consoleAPICalled", { type: "log", args: [{ value: i }] });
  assert.equal(s.getPageEvents({ limit: 1000 }).length, 300);
  assert.equal(formatConsoleArgs([{ type: "object", description: "Object" }, { unserializableValue: "NaN" }]), "Object NaN");
  s.close();
});

test("page helper selectOption: value/label/index, multi-select arrays, and null/[] clear", () => {
  const mkOpt = (value: string, label: string) => ({ value, label, text: label, selected: false });
  const makeSelect = (multiple: boolean) => {
    const options = [mkOpt("9", "September"), mkOpt("10", "October"), mkOpt("11", "November")];
    const el = {
      tagName: "SELECT", multiple, options, selectedIndex: 0, isConnected: true, events: [] as string[],
      getAttribute: () => null, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 20, right: 100, bottom: 20 }),
      dispatchEvent(e: { type: string }) { this.events.push(e.type); return true; },
      querySelectorAll: () => [],
    };
    return el;
  };
  const run = (el: ReturnType<typeof makeSelect>, specs: unknown) => {
    const doc = { title: "t", activeElement: null, querySelectorAll: (sel: string) => (sel === "select" ? [el] : []) };
    const fn = new Function("window", "document", "location", "getComputedStyle", "Event",
      `return (${buildPageHelperBootstrap()}).selectOption("select", "", ${JSON.stringify(specs)});`);
    return fn({ innerWidth: 1280, innerHeight: 820 }, doc, { href: "https://example.com/" },
      () => ({ display: "block", visibility: "visible", opacity: "1" }), class { type: string; constructor(t: string) { this.type = t; } });
  };
  const single = makeSelect(false);
  assert.deepEqual(run(single, [{ label: "October" }]).values, ["10"]);
  assert.deepEqual(run(single, [{ index: 2 }]).values, ["11"]);
  assert.deepEqual(run(single, ["9"]).values, ["9"]);
  assert.match(run(single, ["9", "10"]).error, /不支持多选/);
  assert.match(run(single, [{ label: "Nope" }]).error, /未找到匹配选项/);
  assert.ok(single.events.includes("change"));
  const multi = makeSelect(true);
  assert.deepEqual(run(multi, ["September", { value: "11" }]).values, ["9", "11"]);
  assert.deepEqual(run(multi, []).values, [], "[] clears");
});

test("browser run: mouse.wheel uses the pointer position and honours deltaY 0; down/up and keyboard halves dispatch", async () => {
  const { engine } = makeFakeEngine();
  try {
    const spaceId = await openAgentSpace(engine);
    const sess = engine.getActiveSession(spaceId) as unknown as FakeCdpSession;
    const res = await engine.runScript({
      spaceId,
      agentKey: "agent-a",
      script: `
        const page = (await taskSpace()).page("p1");
        await page.mouse.move(300, 200, { label: "over the board" });
        await page.mouse.wheel(120, 0, { label: "scroll sideways" });
        await page.mouse.down(); await page.mouse.move(340, 220); await page.mouse.up({ button: "left" });
        await page.keyboard.down("Shift"); await page.keyboard.up("Shift");
      `,
    });
    assert.equal(res.ok, true, res.error);
    const wheel = sess.calls.find((c) => c.method === "wheelAt");
    assert.deepEqual(wheel?.args, [300, 200, 120, 0]);
    assert.deepEqual(sess.calls.filter((c) => c.method === "mouseButton").map((c) => c.args), [
      ["down", 300, 200, "left"],
      ["up", 340, 220, "left"],
    ]);
    assert.deepEqual(sess.calls.filter((c) => c.method === "keyHalf").map((c) => c.args), [["down", "Shift"], ["up", "Shift"]]);
  } finally {
    engine.shutdown();
  }
});

test("browser run: adopt({as}) relabels, release() keeps the tab through finish, waitForControl never steals control", async () => {
  const { engine } = makeFakeEngine();
  try {
    const spaceId = await openAgentSpace(engine);
    const res = await engine.runScript({
      spaceId,
      agentKey: "agent-a",
      script: `
        const task = await taskSpace();
        const p2 = await task.newPage("https://example.com/two");
        const adopted = await task.adopt(p2.label, { as: "report" });
        await task.release("report");
        const tabs = await task.tabs();
        await task.finish({ keep: [] });
        return { adopted: adopted.label, released: tabs.find((t) => t.label === "report").openedBy, user: task.userPage().label };
      `,
    });
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.result, { adopted: "report", released: "user", user: "report" });
    const after = await engine.getStatus();
    const sp = after.spaces.find((x) => x.id === spaceId);
    assert.deepEqual(sp?.pages.map((p) => p.label), ["report"], "released tab survives finish({ keep: [] })");

    const spaceB = await openAgentSpace(engine, "agent-b");
    const tk = await engine.act({ op: "takeover", spaceId: spaceB, actor: "user" });
    assert.equal(tk.ownership, "user");
    const waiting = await engine.runScript({
      agentKey: "agent-b",
      script: `
        const all = await listTaskSpaces();
        const sp = all.find((s) => s.id === ${JSON.stringify(spaceB)});
        try { await claimTaskSpace(sp.id); return "claimed"; } catch (e) { return e.message; }
      `,
    });
    assert.match(String(waiting.result), /TAKEN_OVER/, "claim still refused while the user controls the space");
    assert.equal((await engine.getStatus()).spaces.find((x) => x.id === spaceB)?.ownership, "user", "ownership untouched");
  } finally {
    engine.shutdown();
  }
});

test("herdr-pocket browser --help / <sub> --help print usage instead of crashing", () => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.ts");
  const top = execFileSync(process.execPath, [cli, "browser", "--help"], { encoding: "utf8" });
  assert.match(top, /usage: herdr-pocket browser <command>/);
  assert.match(top, /browser mouse click\|move/);
  const sub = execFileSync(process.execPath, [cli, "browser", "keyboard", "-h"], { encoding: "utf8" });
  assert.match(sub, /usage: herdr-pocket browser keyboard press\|down\|up/);
  const viaHelp = execFileSync(process.execPath, [cli, "browser", "help", "download"], { encoding: "utf8" });
  assert.match(viaHelp, /--save-as/);
  const guide = execFileSync(process.execPath, [cli, "browser", "skill"], { encoding: "utf8" });
  assert.match(guide.trim(), /\[herdr-pocket:browser:skill\] end of guide$/);
});

test("pool.open learns which browser space a page belongs to, so the shared CEF tab is filed under that space", async () => {
  const { pool, engine } = makeFakeEngine();
  try {
    const res = await engine.act({ op: "open", url: "https://example.com/", agentKey: "agent-a", explicitCreate: true, label: "Shared" });
    assert.equal(res.ok, true);
    const call = pool.openCalls.find((c) => c.portalId === `ai-${res.spaceId}-${res.page}`);
    assert.ok(call, JSON.stringify(pool.openCalls));
    assert.equal(call.spaceId, res.spaceId);
  } finally {
    engine.shutdown();
  }
});
