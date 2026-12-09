import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), "../..");
const DESKTOP_ROOT = path.resolve(REPO_ROOT, "apps/desktop");
const DESKTOP_PKG_PATH = path.resolve(DESKTOP_ROOT, "package.json");
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");
const React = desktopRequire("react") as typeof import("react");
const { renderToStaticMarkup } = desktopRequire("react-dom/server") as typeof import("react-dom/server");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: PROTO_URL, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") return { url: UPDATE_URL, shortCircuit: true };
    if (specifier === "@tauri-apps/api/core") return { url: "herdr-v0313-stable:tauri-core", shortCircuit: true };
    if (specifier === "@tauri-apps/api/event") return { url: "herdr-v0313-stable:tauri-event", shortCircuit: true };
    if (specifier.startsWith("@tauri-apps/")) return { url: "herdr-v0313-stable:tauri-noop", shortCircuit: true };
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-v0313-stable:asset", shortCircuit: true };
    }
    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");
    if (
      parentIsRepo &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+(?:\?.*)?$/i.test(specifier)
    ) {
      const [baseSpec, queryPart] = specifier.split("?");
      const suffix = queryPart ? `?${queryPart}` : "";
      const baseFs = fileURLToPath(new URL(baseSpec!, context.parentURL));
      for (const candidate of [
        `${baseFs}.ts`,
        `${baseFs}.tsx`,
        path.join(baseFs, "index.ts"),
        path.join(baseFs, "index.tsx"),
      ]) {
        if (existsSync(candidate)) {
          return { url: `${pathToFileURL(candidate).href}${suffix}`, shortCircuit: true };
        }
      }
    }
    if (
      parentIsRepo &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("./") &&
      !specifier.startsWith("../") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("herdr-v0313-stable:")
    ) {
      try {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      } catch {
        // fall through
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "herdr-v0313-stable:asset") return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (url === "herdr-v0313-stable:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: 'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-v0313-stable:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-v0313-stable:tauri-noop") return { format: "module", shortCircuit: true, source: "export default {};" };
    if (url.startsWith("file://") && !url.includes("/node_modules/")) {
      const cleanUrl = url.split("?")[0]!.split("#")[0]!;
      if (cleanUrl.endsWith(".tsx")) {
        const fsPath = path.resolve(fileURLToPath(cleanUrl));
        const out = ts.transpileModule(readFileSync(fsPath, "utf8"), {
          fileName: fsPath,
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
          },
        });
        return { format: "module", shortCircuit: true, source: out.outputText };
      }
    }
    return nextLoad(url, context);
  },
});

function readRepo(rel: string): string {
  return readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

function waitMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("B-313-UI-01: Floating composer overlays (zero shoving) & unlimited-FPS task bar motion", () => {
  test("Context Window usage-card and expanded task drawer float via position:absolute without pushing chat prose", () => {
    const chatToolsCss = readRepo("apps/desktop/src/styles/chat-tools.css");
    const appCss = readRepo("apps/desktop/src/styles/app.css");
    const dockCss = readRepo("apps/desktop/src/styles/runtime-dock.css");
    const usageCardSrc = readRepo("apps/desktop/src/components/AgentUsageCard.tsx");

    assert.match(
      chatToolsCss,
      /\.t3-composer-shell\s*\{[^}]*position:\s*relative;/,
      ".t3-composer-shell must be a positioning context for floating overlays",
    );
    assert.match(
      appCss,
      /\.t3-composer-shell\s*>\s*\.usage-card\s*\{[^}]*position:\s*absolute;[^}]*bottom:\s*calc\(100%\s*\+\s*4px\);/s,
      ".t3-composer-shell > .usage-card must float above the composer without shoving chat text or task bar",
    );
    assert.match(
      dockCss,
      /\.rt-pin-wrap\s*\{[^}]*position:\s*relative;[^}]*overflow:\s*visible;/s,
      ".rt-pin-wrap must allow .rt-pin-drawer to float above the bar cleanly",
    );
    assert.match(
      dockCss,
      /\.rt-pin-drawer\s*\{[^}]*position:\s*absolute;[^}]*bottom:\s*calc\(100%\s*\+\s*6px\);/s,
      ".rt-pin-drawer must float over chat prose instead of shifting messages upward",
    );
    assert.match(
      usageCardSrc,
      /pointerdown/,
      "AgentUsageCard must dismiss cleanly on outside pointerdown clicks",
    );
    assert.match(
      usageCardSrc,
      /Escape/,
      "AgentUsageCard must dismiss cleanly on Escape key",
    );
  });

  test("ChatRuntimePinBar defaults collapsed, renders GPU vertical roll + silk-aurora indeterminate wave at 0/N and determinate fill", async () => {
    const mod = await import(path.join(REPO_ROOT, "apps/desktop/src/components/ChatRuntimePinBar.tsx"));
    const dockCss = readRepo("apps/desktop/src/styles/runtime-dock.css");

    // Verify GPU-composited unlimited-FPS keyframes exist with zero hardcoded hex white/black.
    assert.match(dockCss, /@keyframes\s+rtPinSpin\s*\{[^}]*rotate3d/s);
    assert.match(dockCss, /@keyframes\s+rtPinRollIn\s*\{[^}]*translate3d/s);
    assert.match(dockCss, /@keyframes\s+rtPinProgressSheen\s*\{[^}]*translate3d/s);
    assert.match(dockCss, /@keyframes\s+rtPinProgressIndeterminate\s*\{[^}]*translate3d/s);
    assert.doesNotMatch(dockCss, /#(?:fff|ffffff|000|000000)\b/i);

    const baseAgent = {
      key: "host-1/hc:t1",
      deviceId: "host-1",
      localId: "t1",
      source: "hc" as const,
      harness: "claude",
      name: "Agent",
      status: "working" as const,
    };

    // 1. Live 0/4 task list: default collapsed, shows indeterminate silk aurora progress & GPU roll viewport.
    const htmlZeroOfFour = renderToStaticMarkup(
      React.createElement(mod.ChatRuntimePinBar, {
        agent: baseAgent as never,
        fallbackTodoList: {
          source: "TodoWrite",
          harness: "claude",
          updatedAt: Date.now(),
          summary: { total: 4, completed: 0, inProgress: 1, pending: 3 },
          items: [
            { id: "1", content: "Inspect layout", status: "in_progress", activeForm: "Inspecting layout" },
            { id: "2", content: "Fix overlay", status: "pending" },
            { id: "3", content: "Add tests", status: "pending" },
            { id: "4", content: "Release", status: "pending" },
          ],
        },
      }),
    );
    assert.match(htmlZeroOfFour, /aria-expanded="false"/, "ChatRuntimePinBar must default collapsed to avoid occluding prose");
    assert.match(htmlZeroOfFour, /rt-pin-spin/, "Live in-progress bar must render GPU-accelerated spinner");
    assert.match(htmlZeroOfFour, /rt-pin-roll-viewport/, "Progress counter & headline must animate inside vertical roll viewports");
    assert.match(htmlZeroOfFour, /rt-pin-roll-item/, "Vertical roll item must render");
    assert.match(
      htmlZeroOfFour,
      /rt-pin-bar-progress-fill is-live is-indeterminate/,
      "0/4 live progress must render an indeterminate silk aurora wave instead of an empty bar",
    );

    // 2. Partial 2/4 progress: determinate 50% live sheen (NOT indeterminate).
    const htmlPartial = renderToStaticMarkup(
      React.createElement(mod.ChatRuntimePinBar, {
        agent: baseAgent as never,
        fallbackTodoList: {
          source: "TodoWrite",
          harness: "claude",
          updatedAt: Date.now(),
          summary: { total: 4, completed: 2, inProgress: 1, pending: 1 },
          items: [
            { id: "1", content: "Inspect layout", status: "completed" },
            { id: "2", content: "Fix overlay", status: "completed" },
            { id: "3", content: "Add tests", status: "in_progress" },
            { id: "4", content: "Release", status: "pending" },
          ],
        },
      }),
    );
    assert.match(htmlPartial, /rt-pin-bar-progress-fill is-live"/);
    assert.match(htmlPartial, /width:50%/);

    // 3. Expanded drawer preserves task progress rail & rows cleanly.
    const htmlExpanded = renderToStaticMarkup(
      React.createElement(mod.ChatRuntimePinBar, {
        agent: baseAgent as never,
        defaultExpanded: true,
        fallbackTodoList: {
          source: "TodoWrite",
          harness: "claude",
          updatedAt: Date.now(),
          summary: { total: 2, completed: 2, inProgress: 0, pending: 0 },
          items: [
            { id: "1", content: "Done 1", status: "completed" },
            { id: "2", content: "Done 2", status: "completed" },
          ],
        },
      }),
    );
    assert.match(htmlExpanded, /rt-pin-drawer/);
    assert.match(htmlExpanded, /rt-pin-progress-fill is-done/);
    assert.match(htmlExpanded, /rt-pin-todo-row/);
  });
});

describe("B-313-SHARP-01: Razor-sharp AI Browser PNG settle, multi-watcher quality preservation & high-quality stage blit", () => {
  test("CdpSession emits lossless 2x Retina PNG settle frame on high-quality local stream without blocking updateScreencastConfig", async (t) => {
    const cdpMod = await import(path.join(REPO_ROOT, "apps/hostd/src/portal/cdpBrowser.ts"));
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const fakePngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString("base64");
    const fakeJpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8]).toString("base64");

    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const addr = wss.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
        calls.push({ method: msg.method, params: msg.params ?? {} });
        if (msg.method === "Page.captureScreenshot") {
          const isPng = msg.params?.format === "png";
          ws.send(JSON.stringify({ id: msg.id, result: { data: isPng ? fakePngB64 : fakeJpegB64 } }));
        } else {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });
    t.after(async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    });

    const session = new cdpMod.CdpSession("ptl-sharp", "tgt-sharp", "https://example.com", undefined, false, {
      width: 1280,
      height: 800,
      dpr: 1,
    });
    const frames: Array<{ mime: string; width: number; height: number }> = [];
    const unsub = session.onFrame((f: { mime: string; width: number; height: number }) => frames.push(f));
    t.after(() => {
      unsub();
      session.close();
    });
    await session.connect(`ws://127.0.0.1:${port}`, { skipInitialNavigate: true });

    calls.length = 0;
    frames.length = 0;

    // Upgrade from default -> expanded local Retina stream (quality 88, maxWidth 3840).
    await session.updateScreencastConfig({ maxWidth: 3840, quality: 88 });
    assert.equal(
      calls.filter((c) => c.method === "Page.captureScreenshot").length,
      0,
      "updateScreencastConfig must remain non-blocking (0 synchronous captureScreenshot calls)",
    );

    // Wait for deferred idle sharp PNG settle (~220ms).
    await waitMs(360);
    const pngShot = calls.find((c) => c.method === "Page.captureScreenshot" && c.params.format === "png");
    assert.ok(pngShot, "High-quality local stream must emit a lossless PNG idle settle frame");
    assert.deepEqual(
      pngShot.params.clip,
      { x: 0, y: 0, width: 1280, height: 800, scale: 2 },
      "Local HiDPI settle PNG must rasterize at 2x Retina clip scale on 1x headless viewport",
    );
    const pngFrame = frames.find((f) => f.mime === "image/png");
    assert.ok(pngFrame, "Viewers must receive the image/png frame");
    assert.equal(pngFrame.width, 1280, "Logical frame width must stay 1280 for exact pointer coordinate mapping");
    assert.equal(pngFrame.height, 800, "Logical frame height must stay 800 for exact pointer coordinate mapping");
  });

  test("PortalManager negotiates MAX quality/width across concurrent watchers so PiP never downgrades expanded AI Browser tab", async () => {
    const portalMod = await import(path.join(REPO_ROOT, "apps/hostd/src/portal/index.ts"));
    const pm = new portalMod.PortalManager({
      hostId: () => "host-local",
      getAgents: () => [],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({}),
      getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
      hasRemoteViewers: () => false,
      onPortalEvent: () => {},
    });

    const appliedConfigs: Array<{ maxWidth?: number; quality?: number }> = [];
    const fakeSession = {
      updateScreencastConfig: async (cfg: { maxWidth?: number; quality?: number }) => {
        appliedConfigs.push(cfg);
      },
      onFrame: () => () => {},
      getLatestFrame: () => null,
      captureOnce: async () => null,
    };
    const pmAny = pm as unknown as {
      items: Map<string, Record<string, unknown>>;
      resolveBrowserSession: (id: string) => unknown;
    };
    pmAny.items.set("ptl-aib-1", {
      id: "ptl-aib-1",
      kind: "browser",
      title: "AI Browser",
      aiBrowserSpaceId: "ai-1",
      updatedAt: Date.now(),
    });
    pmAny.resolveBrowserSession = () => fakeSession;

    // 1. Expanded full-tab subscribes at 3840 / q=88
    const stopExpanded = pm.subscribe(
      "stream-expanded",
      { portalId: "ptl-aib-1", fps: 60, maxWidth: 3840, quality: 88 },
      () => {},
    );
    assert.deepEqual(appliedConfigs.at(-1), { maxWidth: 3840, quality: 88 });

    // 2. Smaller PiP subscribes concurrently at 960 / q=72 — MUST NOT downgrade expanded tab!
    const stopPip = pm.subscribe(
      "stream-pip",
      { portalId: "ptl-aib-1", fps: 15, maxWidth: 960, quality: 72 },
      () => {},
    );
    assert.deepEqual(
      appliedConfigs.at(-1),
      { maxWidth: 3840, quality: 88 },
      "PiP watcher must NEVER downgrade an active expanded AI Browser tab stream",
    );

    // 3. Once expanded tab unsubscribes, remaining PiP cleanly steps down to 960 / q=72.
    stopExpanded();
    assert.deepEqual(appliedConfigs.at(-1), { maxWidth: 960, quality: 72 });
    stopPip();
    pm.closeAll?.();
  });

  test("PortalRemoteStage uses 1:1 physical pixel-exact blit or high-quality interpolation (never blurry low-quality upscale)", () => {
    const stageSrc = readRepo("apps/desktop/src/components/PortalRemoteStage.tsx");
    assert.match(stageSrc, /isPixelExact/);
    assert.match(stageSrc, /ctx\.imageSmoothingEnabled\s*=\s*false/);
    assert.match(stageSrc, /ctx\.imageSmoothingQuality\s*=\s*"high"/);
    assert.doesNotMatch(stageSrc, /ctx\.imageSmoothingQuality\s*=\s*isNativeFit\s*\?\s*"low"/);
  });
});

describe("B-313-EGO-01: Ego-grade AI Browser extractors (text, links, forms) & skill guide", () => {
  test("page.text(), page.links() (redacted), and page.forms() work inside runScript and are documented in help/skill guide", async () => {
    const engineMod = await import(path.join(REPO_ROOT, "apps/hostd/src/aiBrowserEngine.ts"));

    assert.match(engineMod.browserScriptHelp("extract"), /page\.text/);
    assert.match(engineMod.browserScriptHelp("extract"), /page\.links/);
    assert.match(engineMod.browserScriptHelp("extract"), /page\.forms/);
    assert.match(engineMod.AI_BROWSER_SKILL_GUIDE, /describe\(target\)/);
    assert.match(engineMod.AI_BROWSER_SKILL_GUIDE, /--profile-id/);
    assert.match(engineMod.AI_BROWSER_SKILL_GUIDE, /tryClick/);

    // Verify runScript dispatches read-only evals for text(), links() with secret redaction, and forms().
    const engine = new engineMod.AiBrowserEngine({
      open: async () => {
        throw new Error("unexpected pool open");
      },
      get: () => undefined,
      close: () => {},
      closeAll: () => {},
      onPopup: () => () => {},
      onTargetDestroyed: () => () => {},
    } as never);

    const evalCalls: Array<{ op: string; readOnly?: boolean; expression?: string }> = [];
    const fakeSess = {
      targetId: "tgt-ego",
      url: "https://example.com/app",
      title: "App",
      viewportW: 1280,
      viewportH: 800,
      setCursorOverlay: () => {},
      getDialog: () => null,
      getNetworkCount: () => 0,
      refreshNavState: async () => {},
      close: () => {},
    };
    const engAny = engine as unknown as {
      spaces: Map<string, Record<string, unknown>>;
      act: (p: Record<string, unknown>) => Promise<Record<string, unknown>>;
      getActiveSession: () => unknown;
    };
    engAny.spaces.set("ai-1", {
      id: "ai-1",
      name: "Demo",
      kind: "ai",
      ownership: "agentWorking",
      activePage: "p1",
      profileId: "default",
      profileLabel: "默认共享会话",
      pool: { get: () => fakeSess, closeAll: () => {} },
      authState: "anonymous",
      authBlackout: false,
      timeline: [],
      nextActionSeq: 1,
      revision: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pages: [{ label: "p1", pageId: "pg1", portalKey: "k1", targetId: "tgt-ego", title: "App", url: "https://example.com/app", openedBy: "agent", snapshotSeq: 0, documentGeneration: 1 }],
      nextPageNum: 2,
    });
    engAny.getActiveSession = () => fakeSess;
    engAny.act = async (p: Record<string, unknown>) => {
      evalCalls.push({
        op: String(p.op),
        readOnly: p.readOnly as boolean | undefined,
        expression: typeof p.expression === "string" ? p.expression : undefined,
      });
      const expr = String(p.expression ?? "");
      if (expr.includes("a[href]")) {
        return {
          ok: true,
          spaceId: "ai-1",
          page: "p1",
          ownership: "agentWorking",
          value: [
            { text: "Docs", href: "https://example.com/docs?token=super-secret-jwt&tab=1" },
          ],
        };
      }
      if (expr.includes("textarea, select")) {
        return {
          ok: true,
          spaceId: "ai-1",
          page: "p1",
          ownership: "agentWorking",
          value: [
            { tag: "input", type: "password", name: "pwd", id: "pwd", label: "Password", placeholder: "", value: "[REDACTED]", disabled: false, required: true },
          ],
        };
      }
      return {
        ok: true,
        spaceId: "ai-1",
        page: "p1",
        ownership: "agentWorking",
        value: "Clean visible body text",
      };
    };

    const res = await engine.runScript({
      spaceId: "ai-1",
      script: `
        const sp = await taskSpace("ai-1");
        const page = sp.page("p1");
        const txt = await page.text("main");
        const links = await page.links({ limit: 10 });
        const forms = await page.forms({ limit: 10 });
        return { txt, links, forms };
      `,
    });
    assert.equal(res.ok, true, `runScript failed: ${res.error}`);
    const out = res.result as {
      txt: string;
      links: Array<{ text: string; href: string }>;
      forms: Array<{ type: string; value: string }>;
    };
    assert.equal(out.txt, "Clean visible body text");
    assert.equal(out.links.length, 1);
    assert.doesNotMatch(out.links[0]!.href, /super-secret-jwt/, "page.links() MUST redact sensitive query tokens");
    assert.match(out.links[0]!.href, /tab=1/);
    assert.equal(out.forms[0]!.value, "[REDACTED]");
    assert.equal(evalCalls.every((c) => c.op === "eval" && c.readOnly === true), true, "Extractors must execute as read-only evals");
    engine.shutdown();
  });
});

describe("B-313-OCU-01: OpenCU auto-setup, macOS permission guidance & viewer-only security boundary", () => {
  test("runOpenCuSetup launches upstream OpenCU.app --setup on macOS and opens exact Privacy panes on targeted actions", async (t) => {
    const rtMod = await import(path.join(REPO_ROOT, "apps/hostd/src/computerUseRuntime.ts"));
    const tmp = mkdtempSync(path.join(tmpdir(), "hp-ocu-setup-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    const appDir = path.join(tmp, ".build", "OpenCU.app");
    const engineBin = path.join(appDir, "Contents", "MacOS", "opencu-engine");
    const binCli = path.join(tmp, "bin", "opencu");
    const serverMjs = path.join(tmp, "src", "server.mjs");
    mkdirSync(path.dirname(engineBin), { recursive: true });
    mkdirSync(path.dirname(binCli), { recursive: true });
    mkdirSync(path.dirname(serverMjs), { recursive: true });
    writeFileSync(engineBin, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(binCli, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(serverMjs, "// fake server\n");
    writeFileSync(path.join(tmp, "LICENSE"), "MIT License\n");
    writeFileSync(path.join(tmp, ".engine-version"), "0.9.2\n");

    const invoked: Array<{ cmd: string; args: string[] }> = [];
    const deps = {
      platform: "darwin" as const,
      arch: "arm64",
      installDir: tmp,
      skipCodesignVerify: true,
      execBin: async (cmd: string, args: string[]) => {
        invoked.push({ cmd, args });
        if (cmd === engineBin && args.includes("--doctor")) {
          return {
            code: 0,
            stdout: JSON.stringify({ accessibility: false, screenRecording: false, ownPermissions: false }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const resAll = await rtMod.runOpenCuSetup({ action: "all", openSettings: true, enabled: true, deps });
    assert.equal(resAll.ok, true);
    assert.equal(resAll.installed, true);
    assert.equal(resAll.needsSetup, true);
    assert.deepEqual(resAll.openedSettings, ["opencu_setup_wizard"]);
    assert.ok(
      invoked.some((c) => c.cmd === "/usr/bin/open" && c.args[0] === "-n" && c.args[1] === appDir && c.args.includes("--setup")),
      "macOS default setup must invoke /usr/bin/open -n OpenCU.app --args --setup",
    );

    invoked.length = 0;
    const resAx = await rtMod.runOpenCuSetup({ action: "accessibility", openSettings: true, enabled: true, deps });
    assert.deepEqual(resAx.openedSettings, ["Privacy_Accessibility"]);
    assert.ok(invoked.some((c) => c.cmd === "/usr/bin/open" && c.args[0]?.includes("Privacy_Accessibility")));

    invoked.length = 0;
    const resSr = await rtMod.runOpenCuSetup({ action: "screen_recording", openSettings: true, enabled: true, deps });
    assert.deepEqual(resSr.openedSettings, ["Privacy_ScreenCapture"]);
    assert.ok(invoked.some((c) => c.cmd === "/usr/bin/open" && c.args[0]?.includes("Privacy_ScreenCapture")));

    invoked.length = 0;
    const resRev = await rtMod.runOpenCuSetup({ action: "reveal_app", openSettings: true, enabled: true, deps });
    assert.deepEqual(resRev.openedSettings, ["reveal_app"]);
    assert.ok(invoked.some((c) => c.cmd === "/usr/bin/open" && c.args[0] === "-R" && c.args[1] === appDir));
  });

  test("cu.setup strictly enforces actor='user' and is blocked (403) on agent loopback HTTP bridge and non-viewer RPC callers", async (t) => {
    const plugMod = await import(path.join(REPO_ROOT, "apps/hostd/src/computerUsePlugin.ts"));
    await assert.rejects(
      () => plugMod.runComputerUseSetup({ actor: "agent" as unknown as "user" }),
      (err: unknown) => (err as { code?: string })?.code === "forbidden",
      "runComputerUseSetup must reject non-user actor with forbidden",
    );

    const tmp = mkdtempSync(path.join(tmpdir(), "hp-cu-bridge-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const bridgePath = path.join(tmp, "hostd-cu.json");
    const bridge = await plugMod.startResidentComputerUseBridge({
      bridgePath,
      enabledOverride: true,
    });
    t.after(async () => {
      await plugMod.stopResidentComputerUseBridge();
    });

    const resp = await fetch(`http://127.0.0.1:${bridge.port}/v1/cu/setup`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify({ actor: "user", action: "all" }),
    });
    assert.equal(resp.status, 403, "Agent loopback bridge MUST block /v1/cu/setup with HTTP 403 forbidden");

    // Host RPC cu.setup MUST reject non-viewer callers (e.g. another host device) with forbidden.
    const hostMod = await import(path.join(REPO_ROOT, "apps/hostd/src/host.ts"));
    const h = new hostMod.Host({
      config: { server: "http://127.0.0.1:1", deviceId: "d-cu-sec", token: "tok", name: "sec" },
      readOnly: false,
    });
    h.devices.set("other-host", { id: "other-host", kind: "host", name: "Other", online: true } as never);
    const x = h as unknown as { handlers: Record<string, (p: unknown, from: string) => Promise<unknown>> };
    await assert.rejects(
      () => x.handlers["cu.setup"]!({ actor: "user", action: "all" }, "other-host"),
      (err: unknown) => (err as { code?: string })?.code === "forbidden",
      "Host cu.setup RPC must reject non-viewer callers with forbidden",
    );
    h.stop();

    // Verify PluginsPane wires automatic post-install setup & live permission polling.
    const pluginsPaneSrc = readRepo("apps/desktop/src/views/settings/PluginsPane.tsx");
    assert.match(pluginsPaneSrc, /"cu\.setup"/);
    assert.match(pluginsPaneSrc, /CU_PERMISSION_POLL_INTERVAL_MS/);
    assert.match(pluginsPaneSrc, /opencu-setup-card/);
  });
});

describe("B-313-PERF-01: Hostd RPC coalescing/SWR & Rust warm-pool pre-warming", () => {
  test("Host coalesces concurrent spaces.list, session.children, and portal.list({includeWindows}) without forced capabilities(true)", async () => {
    const hostMod = await import(path.join(REPO_ROOT, "apps/hostd/src/host.ts"));
    const h = new hostMod.Host({
      config: { server: "http://127.0.0.1:1", deviceId: "d-perf", token: "tok", name: "perf" },
      readOnly: false,
    });
    const x = h as unknown as {
      handlers: Record<string, (p: unknown, from: string) => Promise<unknown>>;
      app: { spaces: (terms: unknown) => Promise<unknown[]> };
      uniflo: { children: (k: string) => Promise<unknown[]> };
      portal: {
        listWindows: () => Promise<unknown[]>;
        capabilities: (force?: boolean) => Promise<Record<string, unknown>>;
        capture: { listWindows: () => Promise<unknown[]> };
      };
      sessionOf: (agent: string, sub?: string) => Promise<string | null>;
    };
    h.sources = ["hc", "uniflo"];
    h.hc.list = async () => {};
    h.hc.terminals.set("t1", { address: "t1", cwd: "/tmp/proj", state: "live" } as never);

    // 1. 20 concurrent spaces.list RPCs must execute app.spaces() EXACTLY ONCE.
    let appSpacesCalls = 0;
    x.app.spaces = async () => {
      appSpacesCalls += 1;
      await waitMs(25);
      return [{ id: "sp-1", name: "Proj", folder: "/tmp/proj", tabs: 1, terminals: 1 }];
    };
    const spaceResults = await Promise.all(
      Array.from({ length: 20 }, () => x.handlers["spaces.list"]!({}, "viewer-1")),
    );
    assert.equal(appSpacesCalls, 1, `Expected 1 coalesced app.spaces() call under 20x burst, got ${appSpacesCalls}`);
    assert.equal(spaceResults.length, 20);

    // Terminal set mutation changes key -> fresh read without serving stale cache.
    h.hc.terminals.set("t2", { address: "t2", cwd: "/tmp/proj2", state: "live" } as never);
    await x.handlers["spaces.list"]!({}, "viewer-1");
    assert.equal(appSpacesCalls, 2, "Mutating hc.terminals must bypass stale appSpacesReads cache");

    // 2. 20 concurrent session.children RPCs must execute uniflo.children() EXACTLY ONCE.
    let childrenCalls = 0;
    x.sessionOf = async () => "claude:sess-1";
    x.uniflo.children = async () => {
      childrenCalls += 1;
      await waitMs(20);
      return [{ key: "claude:sub-1", title: "Worker" }];
    };
    await Promise.all(
      Array.from({ length: 20 }, () => x.handlers["session.children"]!({ agent: "d-perf/hc:t1" }, "viewer-1")),
    );
    assert.equal(childrenCalls, 1, `Expected 1 coalesced uniflo.children() call under 20x burst, got ${childrenCalls}`);

    // 3. 20 concurrent portal.list({ includeWindows: true }) MUST pass force=false to capabilities()
    //    and coalesce capture.listWindows() into 1 call.
    const capForces: Array<boolean | undefined> = [];
    let captureListWinCalls = 0;
    x.portal.capabilities = async (force?: boolean) => {
      capForces.push(force);
      return { platform: "macos", browser: true, window: true };
    };
    x.portal.capture.listWindows = async () => {
      captureListWinCalls += 1;
      await waitMs(20);
      return [{ id: "w1", appName: "Demo", title: "Demo", width: 800, height: 600 }];
    };
    await Promise.all(
      Array.from({ length: 20 }, () => x.handlers["portal.list"]!({ includeWindows: true }, "viewer-1")),
    );
    assert.equal(
      capForces.every((f) => f === false),
      true,
      `portal.list({includeWindows:true}) must NEVER pass force=true to portal.capabilities (got ${JSON.stringify(capForces)})`,
    );
    assert.equal(
      captureListWinCalls,
      1,
      `Expected 1 coalesced listWindows() OS capture call under 20x burst, got ${captureListWinCalls}`,
    );

    h.stop();
  });

  test("DesktopShellLiveSync subscribes to localHostIdStore and local_term.rs uses Utility QoS with mid-refill warm_hint re-check", () => {
    const shellSrc = readRepo("apps/desktop/src/shell/DesktopShell.tsx");
    const syncStart = shellSrc.indexOf("const DesktopShellLiveSync = memo(");
    assert.ok(syncStart > 0);
    const syncSlice = shellSrc.slice(syncStart, syncStart + 2200);
    assert.match(
      syncSlice,
      /localHostIdStore\.use\(/,
      "DesktopShellLiveSync must subscribe to localHostIdStore so startup workspace CWD pre-warming never misses async hostId resolution",
    );

    const localTermSrc = readRepo("apps/desktop/src-tauri/src/local_term.rs");
    const refillStart = localTermSrc.indexOf("fn spawn_warm_pool_refill(");
    assert.ok(refillStart > 0);
    const refillSlice = localTermSrc.slice(refillStart, refillStart + 2800);
    assert.match(refillSlice, /QosClass::Utility/, "spawn_warm_pool_refill must use Utility QoS instead of throttled Background QoS");
    assert.match(refillSlice, /MAX_REFILL_PASSES/, "spawn_warm_pool_refill must re-check mid-refill warm_hint updates");
  });
});
