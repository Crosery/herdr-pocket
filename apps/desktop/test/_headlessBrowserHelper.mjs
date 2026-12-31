import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const CHROME_BOOT_TIMEOUT_MS = 25_000;
const CDP_STEP_TIMEOUT_MS = 25_000;
const CDP_POLL_INTERVAL_MS = 50;
const CHROME_CLOSE_GRACE_MS = 1_500;
const RM_MAX_RETRIES = 15;
const RM_RETRY_DELAY_MS = 100;
const TRANSIENT_CDP_NAV_ERROR_RE = /Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id/i;

export async function reserveLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to resolve ephemeral loopback port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export function findHeadlessChromeBinary() {
  const candidates = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  const home = os.homedir();
  const pwCacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ].filter(Boolean);

  for (const root of pwCacheRoots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root)) {
      if (entry.startsWith("chromium-")) {
        candidates.push(
          path.join(root, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
          path.join(root, entry, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
          path.join(root, entry, "chrome-linux/chrome"),
        );
      } else if (entry.startsWith("chromium_headless_shell-")) {
        candidates.push(
          path.join(root, entry, "chrome-headless-shell-mac-arm64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-mac-x64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-linux64/chrome-headless-shell"),
        );
      }
    }
  }
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  );
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export class HeadlessCdpSession {
  constructor(proc, exitPromise, ws, userDataDir) {
    this.proc = proc;
    this.exitPromise = exitPromise;
    this.ws = ws;
    this.userDataDir = userDataDir;
    this.nextId = 1;
    this.pending = new Map();
    this.pageErrors = [];
    this.consoleErrors = [];
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (slot) {
          this.pending.delete(msg.id);
          if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
          else slot.resolve(msg.result);
        }
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails;
        this.pageErrors.push(details?.exception?.description || details?.text || "Uncaught page exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params.args)
          ? msg.params.args.map((a) => String(a.value ?? a.description ?? "")).join(" ")
          : "console.error";
        this.consoleErrors.push(args);
      }
    });
    ws.addEventListener("close", () => {
      for (const [, slot] of this.pending) {
        slot.reject(new Error("CDP WebSocket closed"));
      }
      this.pending.clear();
    });
  }

  static async launch(bin) {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-desktop-cdp-"));
    const isHeadlessShell = path.basename(bin).includes("headless-shell");
    const proc = spawn(
      bin,
      [
        isHeadlessShell ? "--headless" : "--headless=new",
        "--disable-gpu",
        "--mute-audio",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--disable-extensions",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const exitPromise = new Promise((resolve) => {
      proc.once("exit", () => resolve());
      proc.once("error", () => resolve());
    });

    const wsBrowserUrl = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
        reject(new Error(`Chrome did not expose DevTools endpoint within ${CHROME_BOOT_TIMEOUT_MS}ms:\n${buf}`));
      }, CHROME_BOOT_TIMEOUT_MS);
      const onData = (chunk) => {
        buf += chunk.toString("utf8");
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          proc.stderr?.off("data", onData);
          resolve(m[1]);
        }
      };
      proc.stderr?.on("data", onData);
      proc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early (${code}):\n${buf}`));
      });
    });

    const httpBase = wsBrowserUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "");
    let pageWsUrl = null;
    const deadline = Date.now() + 8_000;
    while (!pageWsUrl && Date.now() < deadline) {
      try {
        const res = await fetch(`${httpBase}/json/list`);
        const targets = await res.json();
        pageWsUrl = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? null;
      } catch {
        // retry
      }
      if (!pageWsUrl) await new Promise((r) => setTimeout(r, 60));
    }
    if (!pageWsUrl) {
      try { proc.kill("SIGKILL"); } catch {}
      throw new Error("Unable to locate DevTools page target");
    }

    const ws = new WebSocket(pageWsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket open failed")), { once: true });
    });

    const session = new HeadlessCdpSession(proc, exitPromise, ws, userDataDir);
    await session.send("Page.enable");
    await session.send("Runtime.enable");
    return session;
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setViewport(width, height) {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  async goto(url) {
    await this.send("Page.navigate", { url });
    await this.waitFor("document.readyState === 'complete'");
  }

  async evalJson(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Evaluation failed");
    }
    return res.result?.value;
  }

  async waitFor(predicateJs, timeoutMs = CDP_STEP_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (await this.evalJson(`Boolean(${predicateJs})`)) return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const targetAlive = this.ws.readyState === WebSocket.OPEN && this.proc.exitCode === null && !this.proc.killed;
        if (!targetAlive || !TRANSIENT_CDP_NAV_ERROR_RE.test(msg)) throw err;
      }
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    throw new Error(`Timed out waiting for: ${predicateJs} | pageErrors=${JSON.stringify(this.pageErrors)} | consoleErrors=${JSON.stringify(this.consoleErrors)}`);
  }

  async close() {
    try { this.ws.close(); } catch {}
    try { this.proc.kill("SIGTERM"); } catch {}
    await Promise.race([this.exitPromise, new Promise((r) => setTimeout(r, CHROME_CLOSE_GRACE_MS))]);
    try { this.proc.kill("SIGKILL"); } catch {}
    await this.exitPromise;
    for (let i = 0; i < RM_MAX_RETRIES; i += 1) {
      try {
        fs.rmSync(this.userDataDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, RM_RETRY_DELAY_MS));
      }
    }
  }
}
