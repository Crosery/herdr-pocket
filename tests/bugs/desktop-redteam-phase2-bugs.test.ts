/**
 * Adversarial Red-Team Phase 2 Attack Suite (Desktop + Mobile — post-merge v0.2.88).
 *
 * ZERO fake static-regex theater. Every test executes REAL `apps/desktop/src`
 * and `apps/mobile/src` modules (plus REAL Headless Chromium DOM/CSS geometry)
 * to attack edge cases missed by the Phase 1 v0.2.88 fixes:
 *
 * - B-RT2-03 (CRACK): `setCachedSessionEvents` fixed-count tail clamping
 *   (`events.slice(-160)`) cuts through the middle of a shared-`pos` Uniflo step
 *   group and sets `olderCursor = clamped[0].pos`. Because Uniflo `/events?before=<pos>`
 *   uses strict `<`, every trimmed sibling event sharing `clamped[0].pos` is
 *   PERMANENTLY LOST on scroll-up!
 * - B-RT2-04 (CRACK): `closeBrowserHub("explicit")` (card click, `X` close, or
 *   `Esc`) unconditionally arms the 260ms Radix dismiss-debounce timer, causing
 *   an immediate intentional `toggleBrowserHub()` (`Cmd+Opt+B`) to be silently
 *   swallowed!
 * - B-RT2-05 (CRACK): Splitting a native browser beside an Agent tab via
 *   `openNativeBrowserSpaceTab(..., { splitBesideActive: true })` keeps
 *   `tab.kind === "agent"` while placing `{ kind: "web" }` inside `tabLeaves(tab)`.
 *   `App.tsx` checks only top-level `tabs.some((t) => t.kind === "web")`, silently
 *   killing focus cookie sync for split-pane native browsers!
 * - B-RT2-06a & B-RT2-06b (CRACK): Local video paths containing `#` (e.g.
 *   `/Users/demo/Movies/Screen Recording #1.mp4`, `/Users/demo/C# demos/bug #42.mov`)
 *   are silently truncated by `.replace(/[?#].*$/, "")` in BOTH Desktop
 *   `chatImages.ts` (`cleanVideoTarget`) and Mobile `videoAttachments.ts`
 *   (`cleanMobileAttachmentLine`), rendering ZERO `<video>` preview cards!
 * - B-RT2-07 (CRACK): `uploadRemoteFile` reads `localHostIdStore.get()`
 *   synchronously without awaiting `ensureLocalHostDeviceId()`. When triggered
 *   before startup async hydration settles, a local Mac fallback upload is
 *   misclassified as remote (`local: false`, allowing WebRTC/P2P)!
 * - B-RT2-08 (REAL HEADLESS CHROME CHAOS): Measures real rendered DOM/CSS
 *   geometry for 4K portrait video (`2160×3840`) containment in `.chat-video-card`,
 *   500 tool-only events collapsing into 1 `activity_group` row + `evaluateChatLayoutGap`,
 *   genuinely short 2-message chat (zero false alarm), and hostile/XSS video target
 *   rejection (`javascript:`, `https://`, `/api/`).
 *
 * Paired ledger: `tests/bugs/desktop-redteam-phase2-bugs.md`.
 *
 * Run:
 *   node --test tests/bugs/desktop-redteam-phase2-bugs.test.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path, { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ConvEvent } from "@herdr-pocket/protocol";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = process.env.HERDR_POCKET_ROOT
  ? resolve(process.env.HERDR_POCKET_ROOT)
  : resolve(TEST_DIR, "../..");
const DESKTOP_ROOT = resolve(REPO_ROOT, "apps/desktop");
const MOBILE_ROOT = resolve(REPO_ROOT, "apps/mobile");
const PROTO_URL = pathToFileURL(resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;

let mainRepoRoot = REPO_ROOT;
if (!existsSync(resolve(DESKTOP_ROOT, "node_modules"))) {
  try {
    const dotGit = resolve(REPO_ROOT, ".git");
    if (existsSync(dotGit) && statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (m?.[1]) {
        const gitDir = resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const candidate = existsSync(commonDirFile)
          ? resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : resolve(gitDir, "..", "..", "..");
        if (existsSync(resolve(candidate, "apps/desktop/node_modules"))) {
          mainRepoRoot = candidate;
        }
      }
    }
  } catch {
    // Fall back to REPO_ROOT.
  }
}

const desktopRequire = createRequire(resolve(mainRepoRoot, "apps/desktop/package.json"));
const hostdRequire = createRequire(resolve(mainRepoRoot, "apps/hostd/package.json"));
const ts = desktopRequire("typescript") as typeof import("typescript");
const React = desktopRequire("react") as typeof import("react");
const ReactDomServer = desktopRequire("react-dom/server") as typeof import("react-dom/server");
const WebSocketCtor = (hostdRequire("ws") as typeof import("ws")).WebSocket;

const memoryStore = new Map<string, string>();
const stubStorage = {
  get length() {
    return memoryStore.size;
  },
  clear: () => memoryStore.clear(),
  getItem: (k: string) => memoryStore.get(k) ?? null,
  key: (i: number) => [...memoryStore.keys()][i] ?? null,
  removeItem: (k: string) => {
    memoryStore.delete(k);
  },
  setItem: (k: string, v: string) => {
    memoryStore.set(k, String(v));
  },
};

const g = globalThis as Record<string, unknown>;
if (!g.localStorage) g.localStorage = stubStorage;
if (!g.document) {
  g.document = {
    visibilityState: "visible",
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
    documentElement: { style: { setProperty: () => {} }, dataset: {} },
  };
}
if (!g.window) {
  g.window = {
    localStorage: stubStorage,
    location: { protocol: "http:", host: "127.0.0.1", hostname: "127.0.0.1", href: "http://127.0.0.1/" },
    navigator: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_8_1)", platform: "MacIntel" },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    setTimeout: (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const t = setTimeout(fn, ms, ...args);
      t.unref?.();
      return t;
    },
    clearTimeout,
    setInterval: (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const t = setInterval(fn, ms, ...args);
      t.unref?.();
      return t;
    },
    clearInterval,
    requestAnimationFrame: (cb: (t: number) => void) => {
      const t = setTimeout(() => cb(Date.now()), 0);
      t.unref?.();
      return t;
    },
    cancelAnimationFrame: clearTimeout,
  };
}
if (!g.navigator) g.navigator = (g.window as { navigator: unknown }).navigator;

const desktopPkgUrl = pathToFileURL(resolve(mainRepoRoot, "apps/desktop/package.json")).href;
const CSS_STUB_PREFIX = "data:text/javascript,export default {};/*css:";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier.endsWith(".css")) {
      return { url: `${CSS_STUB_PREFIX}${encodeURIComponent(specifier)}*/`, shortCircuit: true };
    }
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      const base = resolve(dirname(fileURLToPath(context.parentURL)), specifier);
      for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}/index.ts`, `${base}/index.tsx`]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (!specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("node:")) {
        return nextResolve(specifier, { ...context, parentURL: desktopPkgUrl });
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && (url.endsWith(".tsx") || url.endsWith(".ts"))) {
      const filePath = fileURLToPath(url);
      if (filePath.startsWith(DESKTOP_ROOT) || filePath.startsWith(MOBILE_ROOT)) {
        const raw = readFileSync(filePath, "utf8");
        const out = ts.transpileModule(raw, {
          fileName: filePath,
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
          },
        });
        return { format: "module", source: out.outputText, shortCircuit: true };
      }
    }
    return nextLoad(url, context);
  },
});

const {
  setCachedSessionEvents,
  getCachedSessionEvents,
  clearSessionEventsCache,
} = await import(pathToFileURL(resolve(DESKTOP_ROOT, "src/lib/sessionEventsCache.ts")).href);

const {
  shellStore,
  openAgentTab,
  openNativeBrowserSpaceTab,
  openBrowserHub,
  closeBrowserHub,
  toggleBrowserHub,
  resetBrowserHubDismissGuardForTest,
  tabLeaves,
} = await import(pathToFileURL(resolve(DESKTOP_ROOT, "src/shell/shellStore.ts")).href);

const {
  extractVideoTargets,
  parseMessageVideoSegments,
  parseOutgoingMessageSegments,
} = await import(pathToFileURL(resolve(DESKTOP_ROOT, "src/lib/chatImages.ts")).href);

const {
  isMobileVideoPath,
  extractMobileVideoAttachment,
  classifyMobileAttachmentLines,
} = await import(pathToFileURL(resolve(MOBILE_ROOT, "src/lib/videoAttachments.ts")).href);

const { ChatTimelineRows } = await import(
  pathToFileURL(resolve(DESKTOP_ROOT, "src/components/ChatTimeline.tsx")).href
);
const { foldConvEvents } = await import(
  pathToFileURL(resolve(DESKTOP_ROOT, "src/lib/chatFold.ts")).href
);
const { evaluateChatLayoutGap } = await import(
  pathToFileURL(resolve(DESKTOP_ROOT, "src/lib/chatLayoutTelemetry.ts")).href
);
const { localHostIdStore } = await import(
  pathToFileURL(resolve(DESKTOP_ROOT, "src/lib/fonts.ts")).href
);
const { logStore } = await import(
  pathToFileURL(resolve(DESKTOP_ROOT, "src/lib/log.ts")).href
);
const { uploadRemoteFile } = await import(
  pathToFileURL(resolve(DESKTOP_ROOT, "src/lib/uploadLargeFile.ts")).href
);

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].filter((x): x is string => Boolean(x));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

async function runInHeadlessChrome<T>(
  html: string,
  viewport: { width: number; height: number },
  evalExpr: string,
): Promise<T> {
  const chromeBin = findChromeBinary();
  assert.ok(chromeBin, "Headless Chrome binary is required for real DOM/CSS geometry tests");

  const srv = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const pageUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
  const userDataDir = mkdtempSync(path.join(tmpdir(), "hp-rt2-chrome-"));

  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      `--window-size=${viewport.width},${viewport.height}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  try {
    const wsBrowserUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      let stderrBuf = "";
      const timer = setTimeout(() => rejectUrl(new Error(`Chrome DevTools timeout: ${stderrBuf}`)), 15_000);
      proc.stderr.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
        if (m?.[1]) {
          clearTimeout(timer);
          resolveUrl(m[1]);
        }
      });
      proc.once("exit", (code) => {
        clearTimeout(timer);
        rejectUrl(new Error(`Chrome exited early (${code}): ${stderrBuf}`));
      });
    });

    const dbgPort = new URL(wsBrowserUrl).port;
    const targetsRes = await fetch(`http://127.0.0.1:${dbgPort}/json/list`);
    const targets = (await targetsRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find((x) => x.type === "page" && x.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, "Chrome page target missing");

    const ws = new WebSocketCtor(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((res, rej) => {
      ws.once("open", () => res());
      ws.once("error", rej);
    });

    let seq = 0;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const waiters: Array<() => void> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as { id?: number; method?: string; result?: unknown; error?: { message: string } };
      if (msg.id !== undefined) {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message));
          else p.resolve(msg.result);
        }
      } else if (msg.method === "Page.loadEventFired") {
        for (const w of waiters.splice(0)) w();
      }
    });

    const cdp = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<unknown>((res, rej) => {
        const id = ++seq;
        pending.set(id, { resolve: res, reject: rej });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await cdp("Page.enable");
    await cdp("Runtime.enable");
    await cdp("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const loaded = new Promise<void>((res) => waiters.push(res));
    await cdp("Page.navigate", { url: pageUrl });
    await Promise.race([loaded, new Promise<void>((r) => setTimeout(r, 8_000))]);

    const out = (await cdp("Runtime.evaluate", {
      expression: evalExpr,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string } };

    ws.close();
    if (out.exceptionDetails) {
      throw new Error(`Chrome eval exception: ${out.exceptionDetails.text ?? JSON.stringify(out.exceptionDetails)}`);
    }
    return out.result?.value as T;
  } finally {
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    await new Promise<void>((r) => srv.close(() => r()));
    rmSync(userDataDir, { recursive: true, force: true });
  }
}

test("B-RT2-03: setCachedSessionEvents shared-pos tail clamp must NOT permanently lose trimmed events sharing olderCursor pos under strict-< Uniflo pagination", () => {
  clearSessionEventsCache();

  // Reproduce real Uniflo multi-event step structure: multiple events share the same byte-offset `pos`,
  // and Uniflo `/events?before=<pos>` filters with STRICT `<` (`event.pos < before`).
  const events: ConvEvent[] = [];
  const baseTs = 1_760_000_000_000;
  // Indices 0..3: older steps with pos 1000..1003
  for (let i = 0; i < 4; i += 1) {
    events.push({
      id: `s${i}:u`,
      kind: "user_message",
      text: `Earlier message ${i}`,
      ts: baseTs + i * 1000,
      pos: String(1000 + i),
    });
  }
  // Indices 4, 5, 6: ONE Uniflo step sharing identical pos="19605499"!
  // Index 4 (`s5:r`) sits at -161 from the tail of 165 events, while index 5 (`s5:c0`) sits at -160!
  events.push(
    {
      id: "s5:r",
      kind: "reasoning",
      text: "Critical reasoning step that MUST NOT be lost on scroll-up",
      ts: baseTs + 5000,
      pos: "19605499",
    },
    {
      id: "s5:c0",
      kind: "tool_call",
      call_id: "c5",
      name: "Read",
      input: { path: "README.md" },
      ts: baseTs + 5000,
      pos: "19605499",
    },
    {
      id: "s5:t0",
      kind: "tool_result",
      call_id: "c5",
      output: "ok",
      is_error: false,
      ts: baseTs + 5000,
      pos: "19605499",
    },
  );
  // Indices 7..164 (158 events) -> total = 165 events (> 160 cache clamp)
  for (let i = 7; i < 165; i += 1) {
    events.push({
      id: `s${i}:a`,
      kind: "assistant_message",
      text: `Message ${i}`,
      ts: baseTs + i * 1000,
      pos: String(19605500 + i),
    });
  }
  assert.equal(events.length, 165);

  setCachedSessionEvents("dev-local/hc:t1", "sess-shared-pos", events, null);
  const cached = getCachedSessionEvents("dev-local/hc:t1", "sess-shared-pos");
  assert.ok(cached, "cached entry must exist");
  assert.ok(cached.olderCursor, "olderCursor must be populated when events were trimmed");

  // Simulate strict-`<` Uniflo `/events?before=<olderCursor>` pagination
  const cursorBig = BigInt(cached.olderCursor);
  const olderReturnedByUniflo = events.filter((e) => BigInt(e.pos!) < cursorBig);
  const recoverableIds = new Set([
    ...olderReturnedByUniflo.map((e) => e.id),
    ...cached.events.map((e) => e.id),
  ]);

  const missingIds = events.filter((e) => !recoverableIds.has(e.id)).map((e) => `${e.id}@${e.pos}`);
  assert.deepEqual(
    missingIds,
    [],
    `SILENT PERMANENT EVENT LOSS on shared-pos tail clamp! ` +
      `olderCursor=${cached.olderCursor}, cached[0]=${cached.events[0]?.id}@${cached.events[0]?.pos}, ` +
      `permanently lost events: ${missingIds.join(", ")}`,
  );
});

test("B-RT2-04: closeBrowserHub('explicit') must NOT swallow an immediate intentional toggleBrowserHub() (Cmd+Opt+B), while 'dismiss' still absorbs Radix outside-click bounce", () => {
  resetBrowserHubDismissGuardForTest();
  shellStore.set((s: Record<string, unknown>) => ({ ...s, browserHubOpen: false }));

  // 1. Radix pointerdown-outside ("dismiss") -> trailing topbar button click MUST keep Hub closed.
  openBrowserHub();
  assert.equal(shellStore.get().browserHubOpen, true);
  closeBrowserHub("dismiss");
  assert.equal(shellStore.get().browserHubOpen, false);
  toggleBrowserHub();
  assert.equal(shellStore.get().browserHubOpen, false, "dismiss must absorb trailing outside-click toggle");

  // 2. Explicit close (card click / X button / Esc) -> immediate Cmd+Opt+B toggle MUST re-open Hub!
  resetBrowserHubDismissGuardForTest();
  openBrowserHub();
  assert.equal(shellStore.get().browserHubOpen, true);
  closeBrowserHub("explicit");
  assert.equal(shellStore.get().browserHubOpen, false);
  toggleBrowserHub();
  assert.equal(
    shellStore.get().browserHubOpen,
    true,
    "closeBrowserHub('explicit') wrongly armed the 260ms Radix dismiss guard and swallowed Cmd+Opt+B toggleBrowserHub()!",
  );
});

test("B-RT2-05: App.tsx focus cookie sync must detect native 'web' panes split inside an 'agent' tab (not only top-level t.kind === 'web')", () => {
  shellStore.set((s: Record<string, unknown>) => ({
    ...s,
    tabs: [],
    active: null,
    selectedSpace: "dev-local\u0000work",
  }));

  openAgentTab("dev-local/hc:t1", "chat", {
    lookupAgent: () => ({ deviceId: "dev-local", where: "work" }),
  });
  openNativeBrowserSpaceTab("sp-native-1", "https://example.com", "Docs", {
    spaceKey: "dev-local\u0000work",
    splitBesideActive: true,
  });

  const tabs = shellStore.get().tabs;
  assert.equal(tabs.length, 1, "expected 1 split tab combining agent + native web pane");
  const hasTopLevelWeb = tabs.some((t: { kind: string }) => t.kind === "web");
  const hasAnyWebLeaf = tabs.some((t: unknown) =>
    tabLeaves(t).some((leaf: { content: { kind: string } }) => leaf.content.kind === "web"),
  );
  assert.equal(hasTopLevelWeb, false, "split tab keeps top-level kind === 'agent'");
  assert.equal(hasAnyWebLeaf, true, "split tab DOES contain a live native web leaf pane");

  // Verify App.tsx's focus cookie refresh guard checks leaves (not broken top-level `t.kind === "web"`).
  const appSrc = readFileSync(resolve(DESKTOP_ROOT, "src/App.tsx"), "utf8");
  const onFocusBlock = appSrc.slice(
    appSrc.indexOf("const onAutoCookieRefresh"),
    appSrc.indexOf("window.addEventListener(\"focus\", onAutoCookieRefresh)"),
  );
  assert.ok(onFocusBlock.length > 0, "onAutoCookieRefresh handler must exist in App.tsx");
  assert.equal(
    /shellStore\.get\(\)\.tabs\.some\(\(t\)\s*=>\s*t\.kind\s*===\s*["']web["']\)/.test(onFocusBlock),
    false,
    "App.tsx onAutoCookieRefresh checks top-level `t.kind === 'web'` only, completely missing split-pane native web tabs!",
  );
});

test("B-RT2-06a: Desktop chatImages & ChatTimelineRows must preserve local video paths containing '#' (legal macOS/Linux filename character)", () => {
  const hashVideoPaths = [
    "/Users/demo/Movies/Screen Recording #1.mp4",
    "/Users/demo/C# demos/bug #42.mov",
    "/Users/demo/Movies/clip#2.webm",
  ];

  for (const vp of hashVideoPaths) {
    const extracted = extractVideoTargets(vp);
    assert.deepEqual(
      extracted,
      [vp],
      `extractVideoTargets destroyed '#' video path: input=${JSON.stringify(vp)}, got=${JSON.stringify(extracted)}`,
    );

    const parsed = parseMessageVideoSegments(vp, { respectCodeFences: true, splitInlinePaths: true });
    assert.equal(parsed.hasInlineVideos, true, `parseMessageVideoSegments missed ${vp}`);
    assert.deepEqual(parsed.targets, [vp]);
  }

  // Real React SSR of ChatTimelineRows on a message referencing a '#' video path.
  localHostIdStore.set("dev-local");
  const html = ReactDomServer.renderToStaticMarkup(
    React.createElement(ChatTimelineRows, {
      rows: [
        {
          kind: "user",
          id: "u-hash-vid",
          text: "看看这个录屏",
          ts: 1_760_000_000_000,
          attachedLines: ["/Users/demo/Movies/Screen Recording #1.mp4"],
          attachedCount: 1,
        },
      ],
      agentKey: "dev-local/hc:t1",
      deviceId: "dev-local",
      cwd: "/Users/demo/work",
      subs: [],
      onOpenSub: () => {},
      onCopy: () => {},
      onOpenFile: () => {},
      isWorking: false,
      chatDisplayMode: "compact",
    }),
  );
  assert.ok(html.includes("<video"), `ChatTimelineRows failed to render <video> for '#' filename: ${html}`);
  assert.ok(html.includes("Screen Recording #1.mp4"), "rendered video card must display full filename including '#'");
});

test("B-RT2-06b: Mobile videoAttachments must preserve local video paths containing '#'", () => {
  const vp = "/Users/demo/Movies/Screen Recording #1.mp4";
  assert.equal(isMobileVideoPath(vp), true, `isMobileVideoPath dropped '#' video path: ${vp}`);
  const extracted = extractMobileVideoAttachment(`[Video #1] ${vp}`);
  assert.ok(extracted, `extractMobileVideoAttachment returned null for ${vp}`);
  assert.equal(extracted.path, vp);
  assert.equal(extracted.name, "Screen Recording #1.mp4");

  const classified = classifyMobileAttachmentLines(["[Video #1]", vp]);
  assert.equal(classified.videos.length, 1);
  assert.equal(classified.videos[0]?.path, vp);
});

test("B-RT2-07: uploadRemoteFile must await ensureLocalHostDeviceId() when localHostIdStore is uncached so local Mac uploads are never misclassified as remote P2P", async (t) => {
  const win = g.window as Record<string, unknown>;
  const prevTauri = win.__TAURI_INTERNALS__;
  const prevLocalId = localHostIdStore.get();
  localHostIdStore.set(null);
  logStore.set({ entries: [] });

  let localHostIdQueried = 0;
  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string) => {
      if (cmd === "local_host_device_id") {
        localHostIdQueried += 1;
        await new Promise((r) => setTimeout(r, 5));
        return "dev-local-uncached";
      }
      throw new Error(`stubbed tauri cmd: ${cmd}`);
    },
  };
  t.after(() => {
    win.__TAURI_INTERNALS__ = prevTauri;
    localHostIdStore.set(prevLocalId);
  });

  const dummyFile = new File([new Uint8Array([1, 2, 3, 4])], "demo.mp4", { type: "video/mp4" });
  await uploadRemoteFile("dev-local-uncached", "dev-local-uncached/hc:t1", dummyFile).catch(() => {});

  const startEntry = logStore
    .get()
    .entries.find((e: { scope: string; msg: string }) => e.scope === "files" && e.msg === "files.upload.start") as
    | { data?: { local?: boolean } }
    | undefined;

  assert.ok(startEntry, "uploadRemoteFile must log files.upload.start");
  assert.ok(localHostIdQueried >= 1, "uploadRemoteFile must await ensureLocalHostDeviceId() when store is null");
  assert.equal(
    startEntry.data?.local,
    true,
    `uploadRemoteFile misclassified uncached local Mac as remote (local=${String(startEntry.data?.local)})!`,
  );
});

test("B-RT2-08: REAL Headless Chrome chaos — 4K portrait video containment, 500 tool-only event collapse & short 2-message zero-false-alarm, and hostile URL rejection", async () => {
  // 1. Hostile / non-local video URLs must NEVER render <video> cards.
  const hostile = [
    "javascript:alert(1).mp4",
    "https://evil.example.com/payload.mp4",
    "/api/v1/stream.mp4",
    ".../elided/clip.mp4",
    "```bash\nffmpeg -i /tmp/fenced-only.mp4 /tmp/out.mp4\n```",
  ];
  for (const h of hostile) {
    assert.deepEqual(extractVideoTargets(h), [], `hostile/fenced video target must be ignored: ${h}`);
  }

  // 2. 500 tool-only events collapse in compact mode into 1 activity_group row!
  const toolOnlyEvents: ConvEvent[] = [];
  for (let i = 0; i < 250; i += 1) {
    toolOnlyEvents.push(
      {
        id: `t${i}:c`,
        kind: "tool_call",
        call_id: `call-${i}`,
        name: "Read",
        input: { path: `src/file-${i}.ts` },
        ts: 1_760_000_000_000 + i * 10,
        pos: String(10_000 + i * 2),
      },
      {
        id: `t${i}:r`,
        kind: "tool_result",
        call_id: `call-${i}`,
        output: "ok",
        is_error: false,
        ts: 1_760_000_000_000 + i * 10 + 5,
        pos: String(10_000 + i * 2 + 1),
      },
    );
  }
  const folded500 = foldConvEvents(toolOnlyEvents, "compact");
  assert.equal(folded500.length, 1, "500 consecutive tool-only events fold into 1 compact activity_group");

  const short2Rows = foldConvEvents(
    [
      { id: "u1", kind: "user_message", text: "你好", ts: 1000, pos: "1" },
      { id: "a1", kind: "assistant_message", text: "你好，有什么可以帮你？", ts: 2000, pos: "2" },
    ],
    "compact",
  );

  localHostIdStore.set("dev-local");
  const portraitVideoHtml = ReactDomServer.renderToStaticMarkup(
    React.createElement(ChatTimelineRows, {
      rows: [
        {
          kind: "user",
          id: "u-4k",
          text: "4K 竖屏测试",
          ts: 1_760_000_000_000,
          attachedLines: ["/Users/demo/Movies/portrait-4k.mp4"],
          attachedCount: 1,
        },
      ],
      agentKey: "dev-local/hc:t1",
      deviceId: "dev-local",
      cwd: "/Users/demo/work",
      subs: [],
      onOpenSub: () => {},
      onCopy: () => {},
      onOpenFile: () => {},
      isWorking: false,
      chatDisplayMode: "compact",
    }),
  );
  const short2Html = ReactDomServer.renderToStaticMarkup(
    React.createElement(ChatTimelineRows, {
      rows: short2Rows,
      agentKey: "dev-local/hc:t1",
      deviceId: "dev-local",
      cwd: "/Users/demo/work",
      subs: [],
      onOpenSub: () => {},
      onCopy: () => {},
      onOpenFile: () => {},
      isWorking: false,
      chatDisplayMode: "compact",
    }),
  );
  const tool500Html = ReactDomServer.renderToStaticMarkup(
    React.createElement(ChatTimelineRows, {
      rows: folded500,
      agentKey: "dev-local/hc:t1",
      deviceId: "dev-local",
      cwd: "/Users/demo/work",
      subs: [],
      onOpenSub: () => {},
      onCopy: () => {},
      onOpenFile: () => {},
      isWorking: false,
      chatDisplayMode: "compact",
    }),
  );

  const appCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/app.css"), "utf8");
  const chatToolsCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/chat-tools.css"), "utf8");
  const chatVideoCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/chat-video.css"), "utf8");

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
${appCss}
${chatToolsCss}
${chatVideoCss}
body { margin: 0; padding: 0; }
.case-narrow { width: 360px; overflow-x: hidden; padding: 12px; box-sizing: border-box; }
.case-1440 { width: 1280px; height: 1200px; overflow-y: auto; border: 1px solid #ccc; box-sizing: border-box; }
</style></head><body>
  <div id="portrait-wrap" class="case-narrow"><div class="t3-chat-column">${portraitVideoHtml}</div></div>
  <div id="short-scroll" class="chat-scroll case-1440"><div id="short-col" class="t3-chat-column">${short2Html}</div></div>
  <div id="tool500-scroll" class="chat-scroll case-1440"><div id="tool500-col" class="t3-chat-column">${tool500Html}</div></div>
</body></html>`;

  const geom = await runInHeadlessChrome<{
    cardW: number;
    stageH: number;
    videoW: number;
    videoH: number;
    narrowOverflow: boolean;
    shortMetrics: { clientHeight: number; scrollHeight: number; viewportBottom: number; contentBottom: number };
    tool500Metrics: { clientHeight: number; scrollHeight: number; viewportBottom: number; contentBottom: number };
  }>(
    html,
    { width: 1440, height: 1400 },
    `(() => {
      // Force intrinsic 4K portrait 2160x3840 poster onto the <video> element to verify CSS containment.
      const v = document.querySelector("#portrait-wrap video");
      const c = document.createElement("canvas");
      c.width = 540; c.height = 960;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#c04080"; ctx.fillRect(0, 0, 540, 960);
      v.setAttribute("poster", c.toDataURL("image/png"));
      v.setAttribute("width", "2160");
      v.setAttribute("height", "3840");
      const wrap = document.getElementById("portrait-wrap");
      const card = wrap.querySelector(".chat-video-card").getBoundingClientRect();
      const stage = wrap.querySelector(".chat-video-stage").getBoundingClientRect();
      const vr = v.getBoundingClientRect();
      const ss = document.getElementById("short-scroll");
      const sc = document.getElementById("short-col");
      const ts = document.getElementById("tool500-scroll");
      const tc = document.getElementById("tool500-col");
      return {
        cardW: Math.round(card.width),
        stageH: Math.round(stage.height),
        videoW: Math.round(vr.width),
        videoH: Math.round(vr.height),
        narrowOverflow: wrap.scrollWidth > wrap.clientWidth + 1,
        shortMetrics: {
          clientHeight: ss.clientHeight,
          scrollHeight: ss.scrollHeight,
          viewportBottom: ss.getBoundingClientRect().bottom,
          contentBottom: sc.getBoundingClientRect().bottom,
        },
        tool500Metrics: {
          clientHeight: ts.clientHeight,
          scrollHeight: ts.scrollHeight,
          viewportBottom: ts.getBoundingClientRect().bottom,
          contentBottom: tc.getBoundingClientRect().bottom,
        },
      };
    })()`,
  );

  // 4K portrait video MUST stay strictly contained within max 340px width & 224px stage height!
  assert.ok(geom.cardW <= 340, `4K portrait video card width overflowed 340px: ${geom.cardW}`);
  assert.ok(geom.stageH <= 224, `4K portrait video stage height overflowed 224px: ${geom.stageH}`);
  assert.ok(geom.videoH <= 224, `4K portrait <video> height overflowed 224px: ${geom.videoH}`);
  assert.equal(geom.narrowOverflow, false, "4K portrait video caused horizontal overflow in 360px chat pane");

  // Genuinely short 2-message chat with hasMore=false MUST produce ZERO false-positive gap report.
  const shortGap = evaluateChatLayoutGap({
    ...geom.shortMetrics,
    scrollTop: 0,
    hasMore: false,
    loadingOlder: false,
    stickToBottom: true,
    rowCount: short2Rows.length,
    eventCount: 2,
  });
  assert.equal(shortGap, null, `short 2-message chat must not false-alarm: ${JSON.stringify(shortGap)}`);

  // 500 tool-only events folded into 1 row with hasMore=true MUST flag `underfilled_with_more`.
  const toolGap = evaluateChatLayoutGap({
    ...geom.tool500Metrics,
    scrollTop: 0,
    hasMore: true,
    loadingOlder: false,
    stickToBottom: true,
    rowCount: folded500.length,
    eventCount: toolOnlyEvents.length,
  });
  assert.equal(toolGap?.anomaly, "underfilled_with_more", "underfilled 500-tool view with more history must trigger gap telemetry");
});
