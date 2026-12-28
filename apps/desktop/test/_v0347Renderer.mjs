import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createServer } from "vite";
import { join, basename, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { HeadlessCdpSession, findHeadlessChromeBinary, reserveLoopbackPort } from "./_headlessBrowserHelper.mjs";

// Unlike the DOM-only harness, leave GPU acceleration on and use an isolated
// test keychain. The system keychain prompt blocks Page.navigate on macOS.
export async function launchRenderer(bin) {
  const home = mkdtempSync(join(tmpdir(), "renderer-"));
  const child = spawn(bin, [
    basename(bin).includes("headless-shell") ? "--headless" : "--headless=new",
    ...(process.platform === "linux" && process.env.CI ? ["--no-sandbox"] : []),
    "--use-mock-keychain", "--password-store=basic", "--disable-background-networking",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
    "--no-first-run", "--disable-dev-shm-usage", "--disable-extensions",
    "--no-default-browser-check", "--mute-audio", "--remote-debugging-port=0",
    "--user-data-dir=" + home, "about:blank",
  ], {stdio:["ignore","ignore","pipe"]});
  const exit = new Promise(resolve => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  try {
    // Match the existing CDP bootstrap budget. No sleeps or fixed ports.
    const deadline = AbortSignal.timeout(25_000);
    const prefix = await new Promise((resolve,reject) => {
      let text = "";
      child.stderr.on("data", buf => {
        text = (text + buf).slice(-4096);
        const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(text)?.[1];
        if (port) resolve("http://127.0.0.1:" + port);
      });
      child.once("exit", () => reject(new Error("Browser closed before CDP was available")));
      child.once("error", reject);
      deadline.addEventListener("abort", () => reject(deadline.reason), {once:true});
    });
    const opts = {signal:deadline};
    const list = await (await fetch(prefix + "/json/list", opts)).json();
    const page = list.find(p => p.type === "page") ||
      await (await fetch(prefix + "/json/new?about:blank", {...opts, method:"PUT"})).json();
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await once(ws, "open", opts);
    const session = new HeadlessCdpSession(child,exit,ws,home);
    await session.send("Page.enable");
    await session.send("Runtime.enable");
    return session;
  } catch (error) {
    child.kill();
    await exit;
    rmSync(home, {recursive:true,force:true});
    throw error;
  }
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export async function runRendererProbe(t, {entry, entries, transport}, run) {
  const chrome = findHeadlessChromeBinary();
  if (!chrome) {
    assert.ok(!process.env.CI, "desktop CI must have a browser");
    t.skip("Chromium unavailable");
    return null;
  }
  const port = await reserveLoopbackPort();
  const cacheDir = mkdtempSync(join(tmpdir(), "probe-vite-"));

  const url = "http://127.0.0.1:" + port + "/";
  const server = await createServer({
    root, cacheDir, configFile: false, logLevel: "silent", esbuild: {jsx:"automatic"},
    define: {__POCKET_TARGET__: JSON.stringify("desktop"), __APP_VERSION__: JSON.stringify("test")},
    resolve: {alias: {"@herdr-pocket/protocol": resolve(root, "../../packages/protocol/src/index.ts")}},
    server: {host:"127.0.0.1", port, strictPort:true, hmr:false},
    optimizeDeps: {entries, include:["react-dom/client"]},
    plugins: [{
      name:"desktop-renderer-probe",
      enforce:"pre",
      resolveId(source, importer) {
        if(source === "/renderer-probe.js") return source;
        if(transport && importer?.endsWith("/TerminalSurface.tsx") && source === "../lib/relay") return "virtual:terminal-wire";
      },
      load(id) {
        if(id === "/renderer-probe.js") return entry;
        if(id === "virtual:terminal-wire") return transport;
      },
      configureServer(vite) {
        vite.middlewares.use((req,res,next)=>{
          if (req.url !== "/") return next();
          res.setHeader("Content-Type","text/html");
          res.end('<!doctype html><link rel="icon" href="data:,"><div id="test" style="display:flex;position:relative;height:90vh"></div><script type="module" src="/renderer-probe.js"></script>');
        });
      }
    }],
  });
  t.after(async () => { await server.close(); rmSync(cacheDir, {recursive:true, force:true}); });
  await server.listen();
  const page = await launchRenderer(chrome);
  try {
    await page.send("Page.navigate",{url});
    await page.waitFor('location.href === ' + JSON.stringify(url) + ' && !!window.run');
    await run(page);
    assert.deepEqual(page.pageErrors, []);
    assert.deepEqual(page.consoleErrors, []);
  } finally {
    await page.close();
  }
}
