import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if ((url.endsWith(".tsx") || url.endsWith(".ts")) && !url.includes("/node_modules/") && !url.endsWith("html-click-utf8-preview.test.ts")) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { normalizeFileUriPath } = await import("../src/lib/chatImages.ts");
const { resolveHtmlSrcDoc } = await import("../src/lib/fileFullLoad.ts");
const { canActOnLocalFile, resolveLocalActionTarget } = await import("../src/lib/localFileActions.ts");
const { RichMarkdown } = await import("../src/lib/markdown.tsx");
const { native } = await import("../src/lib/native.ts");
const { looksLikeClickableFilePath, openAgentFileTarget, parseFileTarget } = await import("../src/lib/openFileTarget.ts");
const { buildPortalP2pUrl } = await import("../src/lib/portalClient.ts");
const { findTerminalLinksForBufferLine, resolveBareTerminalFileLink } = await import("../src/lib/terminalLinks.ts");
const { shellStore } = await import("../src/shell/shellStore.ts");
const { parseClickableFileTarget } = await import("../../mobile/src/lib/fileLinks.ts");

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [];
  const home = os.homedir();
  const pwRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ].filter((p): p is string => Boolean(p));

  for (const root of pwRoots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root)) {
      if (entry.startsWith("chromium_headless_shell-")) {
        candidates.push(
          path.join(root, entry, "chrome-headless-shell-mac-arm64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-mac-x64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-linux64/chrome-headless-shell"),
        );
      } else if (entry.startsWith("chromium-")) {
        candidates.push(
          path.join(root, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
          path.join(root, entry, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
          path.join(root, entry, "chrome-linux/chrome"),
        );
      }
    }
  }
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  );
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

class MinimalCdpBrowser {
  private proc: ChildProcess;
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(proc: ChildProcess, ws: WebSocket) {
    this.proc = proc;
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (slot) {
          this.pending.delete(msg.id);
          if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
          else slot.resolve(msg.result);
        }
      }
    });
  }

  static async launch(bin: string): Promise<MinimalCdpBrowser> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-html-preview-cdp-"));
    const proc = spawn(
      bin,
      [
        "--headless",
        "--disable-gpu",
        "--no-sandbox",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const wsUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for headless Chrome DevTools URL")), 10_000);
      let stderr = "";
      proc.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (m?.[1]) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      proc.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Headless Chrome exited early (${code}): ${stderr.slice(0, 300)}`));
      });
    });

    const listUrl = wsUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "/json/list");
    let pageWs: string | undefined;
    for (let i = 0; i < 40 && !pageWs; i++) {
      const listRes = await fetch(listUrl);
      const targets = (await listRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
      pageWs = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
      if (!pageWs) await new Promise((r) => setTimeout(r, 50));
    }
    if (!pageWs) {
      proc.kill("SIGKILL");
      throw new Error("No DevTools page target found");
    }

    const ws = new WebSocket(pageWs);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket failed to open")));
    });

    const browser = new MinimalCdpBrowser(proc, ws);
    (browser as unknown as { userDataDir: string }).userDataDir = userDataDir;
    return browser;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || "Runtime.evaluate exception");
    }
    return res.result?.value as T;
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    this.proc.kill("SIGKILL");
    const dir = (this as unknown as { userDataDir?: string }).userDataDir;
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

test("Desktop Chat / FileTree / Terminal UTF-8 CJK & emoji HTML link clicks open cleanly without exceptions", () => {
  const cwd = "/work/app";
  const cjkRel = "测试骑行-20261207.html";
  const byte10Rel = "设计稿件-交互设计稿.html";
  const absCjk = "/work/app/docs/测试骑行-20261207.html";
  const encodedFileUri = "file:///work/app/docs/%E6%B5%8B%E8%AF%95%E9%AA%91%E8%A1%8C-20261207.html";
  const specialFileUri = "file:///work/app/%E6%B5%8B%E8%AF%95%20%231%20(50%25)%20%F0%9F%8E%89.html";
  const queryFileUri = "file:///work/app/docs/测试骑行-20261207.html?v=1#section";
  const malformedFileUri = "file:///work/app/测试骑行%zz.html";

  assert.equal(looksLikeClickableFilePath(cjkRel), true);
  assert.equal(looksLikeClickableFilePath(byte10Rel), true);
  assert.equal(looksLikeClickableFilePath(encodedFileUri), true);

  assert.deepEqual(parseFileTarget(cjkRel, cwd), {
    path: cjkRel,
    title: cjkRel,
    absPath: `${cwd}/${cjkRel}`,
  });
  assert.deepEqual(parseFileTarget(absCjk, cwd), {
    path: "docs/测试骑行-20261207.html",
    title: "测试骑行-20261207.html",
    absPath: absCjk,
  });
  assert.deepEqual(parseFileTarget(encodedFileUri, cwd), {
    path: "docs/测试骑行-20261207.html",
    title: "测试骑行-20261207.html",
    absPath: absCjk,
  });
  assert.deepEqual(parseFileTarget(specialFileUri, cwd), {
    path: "测试 #1 (50%) 🎉.html",
    title: "测试 #1 (50%) 🎉.html",
    absPath: "/work/app/测试 #1 (50%) 🎉.html",
  });
  assert.deepEqual(parseFileTarget(queryFileUri, cwd), {
    path: "docs/测试骑行-20261207.html",
    title: "测试骑行-20261207.html",
    absPath: absCjk,
  });
  assert.deepEqual(parseFileTarget(malformedFileUri, cwd), {
    path: "测试骑行%zz.html",
    title: "测试骑行%zz.html",
    absPath: "/work/app/测试骑行%zz.html",
  });

  // Open via openAgentFileTarget into shellStore
  shellStore.set({ tabs: [], active: null });
  assert.equal(openAgentFileTarget({ key: "h1/hc:1", cwd }, cjkRel), true);
  assert.equal(openAgentFileTarget({ key: "h1/hc:1", cwd }, encodedFileUri), true);
  const st = shellStore.get();
  assert.equal(st.tabs.length, 2);
  assert.equal(st.tabs[0]?.kind, "file");
  assert.equal((st.tabs[0] as { path: string }).path, cjkRel);
  assert.equal((st.tabs[1] as { path: string }).path, "docs/测试骑行-20261207.html");

  // Chat RichMarkdown renders clickable file chips for CJK/percent-encoded HTML links
  const mdHtml = renderToStaticMarkup(
    createElement(RichMarkdown, {
      text: `请查看 [${cjkRel}](${cjkRel}) 或 \`${byte10Rel}\` 以及 ${encodedFileUri}`,
      onOpenFile: () => {},
    }),
  );
  assert.match(mdHtml, /测试骑行-20261207\.html/);
  assert.match(mdHtml, /设计稿件-交互设计稿\.html/);
  assert.match(mdHtml, /md-file-chip|md-file-link/);

  // Terminal link extraction & bare-filename scrollback lookup with CJK .html
  const termLines = [
    "written docs/测试骑行-20261207.html",
    "open 测试骑行-20261207.html",
  ];
  const mockBuf = {
    length: termLines.length,
    getNullCell: () => ({ getChars: () => "", getWidth: () => 1 }),
    getLine: (y: number) => {
      const txt = termLines[y];
      if (txt === undefined) return undefined;
      const chars = [...txt];
      return {
        isWrapped: false,
        length: chars.length,
        getCell: (x: number) => (x >= 0 && x < chars.length ? { getChars: () => chars[x]!, getWidth: () => 1 } : undefined),
      };
    },
  };
  const foundLinks = findTerminalLinksForBufferLine(mockBuf, 2);
  assert.ok(foundLinks.some((l) => l.kind === "file" && l.text === cjkRel));
  assert.equal(resolveBareTerminalFileLink(mockBuf, cjkRel, 1), "docs/测试骑行-20261207.html");
});

test("Desktop native HTML preview helpers + remote >1MB mem-HTML + P2P URL + Mobile link parity", async () => {
  const prevWin = (globalThis as { window?: unknown }).window;
  const invokeCalls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  (globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: Record<string, unknown>) => {
        invokeCalls.push({ cmd, args });
        if (cmd === "register_local_preview_token") {
          return `pocket-local://localhost/cap/deadbeef00/${encodeURIComponent(String(args.path))}`;
        }
        if (cmd === "register_mem_html_preview") {
          return `pocket-local://localhost/cap/mem-deadbeef00/${encodeURIComponent(String(args.fileName))}`;
        }
        return "";
      },
    },
  };

  try {
    assert.equal(normalizeFileUriPath("file:///work/app/%E6%B5%8B%E8%AF%95%E9%AA%91%E8%A1%8C.html"), "/work/app/测试骑行.html");

    const localUrl = await native.registerLocalPreviewUrl("file:///work/app/%E6%B5%8B%E8%AF%95%E9%AA%91%E8%A1%8C-20261207.html", "/work/app");
    assert.ok(localUrl?.startsWith("pocket-local://localhost/cap/"));

    const bigBody = `<div>测试骑行 🎉</div>`.repeat(50_000);
    const bigHtml = `<!doctype html><html><head><style>body{color:#ff4d94}</style></head><body>${bigBody}<script>window.__OK=1;</script></body></html>`;
    assert.ok(Buffer.byteLength(bigHtml, "utf8") > 1024 * 1024);

    const memUrl = await native.registerMemHtmlPreview("设计稿件 #1 🎉.html", bigHtml);
    assert.ok(memUrl?.startsWith("pocket-local://localhost/cap/mem-"));
    assert.equal(invokeCalls.length, 2);
    assert.equal(invokeCalls[0]?.cmd, "register_local_preview_token");
    assert.equal(invokeCalls[0]?.args.path, "/work/app/测试骑行-20261207.html");
    assert.equal(invokeCalls[1]?.cmd, "register_mem_html_preview");
    assert.equal(invokeCalls[1]?.args.fileName, "设计稿件 #1 🎉.html");

    assert.equal(
      resolveHtmlSrcDoc({ bundledHtml: null, text: bigHtml, textComplete: true }),
      bigHtml,
    );

    assert.equal(
      canActOnLocalFile({
        nativeAvailable: true,
        agentDeviceId: "host-1",
        agentCwd: "/work/app",
        localHostId: "host-1",
        path: "测试骑行-20261207.html",
      }),
      true,
    );
    assert.deepEqual(
      resolveLocalActionTarget({ path: "测试骑行-20261207.html", agentCwd: "/work/app" }),
      { path: "测试骑行-20261207.html", cwd: "/work/app" },
    );

    const p2pUrl = buildPortalP2pUrl(
      "remote-host",
      { token: "tok123", entryPath: "docs/测试 #1 (50%) 🎉.html", port: 8443, addrs: ["127.0.0.1"] },
      { addr: "127.0.0.1", port: 8443 },
    );
    assert.ok(p2pUrl?.includes("/tok123/docs/%E6%B5%8B%E8%AF%95%20%231%20(50%25)%20%F0%9F%8E%89.html"));
  } finally {
    if (prevWin === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWin;
    }
  }

  // Mobile fileLinks parity: preserve '#1' in filenames and decode CJK file:// URIs
  assert.deepEqual(parseClickableFileTarget("测试骑行-20261207.html"), {
    path: "测试骑行-20261207.html",
    displayName: "测试骑行-20261207.html",
    dirPath: "",
    isAbsolute: false,
  });
  assert.deepEqual(parseClickableFileTarget("file:///work/app/%E6%B5%8B%E8%AF%95%20%231%20%F0%9F%8E%89.html"), {
    path: "/work/app/测试 #1 🎉.html",
    displayName: "测试 #1 🎉.html",
    dirPath: "/work/app",
    isAbsolute: true,
  });
  assert.deepEqual(parseClickableFileTarget("docs/测试骑行.html#section"), {
    path: "docs/测试骑行.html",
    displayName: "测试骑行.html",
    dirPath: "docs",
    isAbsolute: false,
  });
});

test("Headless Chromium renders UTF-8 CJK/emoji HTML preview frame with zero JS errors", async (t) => {
  const chromeBin = findHeadlessChromeBinary();
  if (!chromeBin) {
    t.skip("No local headless Chromium binary available in CI/container");
    return;
  }

  const encodedName = encodeURIComponent("测试骑行-20261207 🎉.html");
  const server = http.createServer((req, res) => {
    const reqPath = req.url ?? "/";
    if (reqPath === "/host") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><body><iframe id="pv" class="viewer-html-frame" sandbox="allow-scripts allow-same-origin" src="/cap/tok1/${encodedName}" title="测试骑行-20261207 🎉.html"></iframe></body></html>`,
      );
      return;
    }
    if (reqPath === `/cap/tok1/${encodedName}`) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><style>h1{color:#ff4d94}</style></head><body><h1 id="title">测试骑行预览 🎉</h1><script>window.__HTML_PREVIEW_OK__ = document.getElementById("title").textContent;</script></body></html>`,
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const browser = await MinimalCdpBrowser.launch(chromeBin);
  try {
    await browser.send("Page.enable");
    await browser.send("Runtime.enable");
    await browser.send("Page.navigate", { url: `${baseUrl}/host` });

    const rendered = await browser.evalJs<{ text: string | null; title: string | null }>(`
      new Promise((resolve) => {
        const check = () => {
          const frame = document.getElementById("pv");
          const doc = frame && frame.contentDocument;
          const win = frame && frame.contentWindow;
          if (doc && win && win.__HTML_PREVIEW_OK__) {
            resolve({ text: win.__HTML_PREVIEW_OK__, title: frame.getAttribute("title") });
            return true;
          }
          return false;
        };
        if (!check()) {
          const timer = setInterval(() => {
            if (check()) clearInterval(timer);
          }, 25);
          setTimeout(() => {
            clearInterval(timer);
            resolve({ text: null, title: null });
          }, 5000);
        }
      })
    `);
    assert.equal(rendered.text, "测试骑行预览 🎉");
    assert.equal(rendered.title, "测试骑行-20261207 🎉.html");
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
