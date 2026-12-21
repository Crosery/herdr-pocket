/**
 * Permanent unit, 200-trial seeded PBT, store-integration, and real Headless Chrome CDP
 * acceptance suite for v0.3.46-beta.2 Track 3:
 * Mandatory close confirmation guard for tabs/panes hosting live non-bare-shell Agents
 * (working / blocked / idle / done) and busy bare Shells, plus clean synergy with
 * unsaved dirty-file protection (`dirtyFilePanesStore`).
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import ts from "typescript";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import type { Agent, AgentSource, AgentStatus } from "@herdr-pocket/protocol";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import { scanBrandText } from "../../../scripts/verify/brand-hygiene-watchdog.mjs";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) {
      return { url: `virtual-xterm:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-xterm:")) {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export class Terminal {} export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class CanvasAddon {} export class ImageAddon {} export default {};",
      };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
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

const { liveStore } = await import("../src/lib/store.ts");
const {
  openAgentTab,
  openDiffTab,
  openFileTab,
  openWebTab,
  setSelectedSpace,
  shellStore,
  splitTabPane,
  tabLeaves,
} = await import("../src/shell/shellStore.ts");
const { dirtyFilePanesStore, setDirtyFilePaneState } = await import("../src/views/WorkbenchView.tsx");
const {
  buildTabCloseConfirmCopy,
  closeConfirmStore,
  collectPaneCloseGuards,
  collectProtectedCloseAgents,
  collectTabCloseGuards,
  isLiveTerminalAgent,
  requestClosePane,
  requestCloseShellTab,
  requestCloseShellTabs,
  requestHideShellTab,
  shouldConfirmClosingAgentTab,
} = await import("../src/shell/ShellWork.tsx");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 25_000;
const CDP_STEP_TIMEOUT_MS = 25_000;
const CDP_POLL_INTERVAL_MS = 50;
const CHROME_CLOSE_GRACE_MS = 1_500;
const TEMP_RM_MAX_RETRIES = 15;
const TEMP_RM_RETRY_DELAY_MS = 100;

function makeAgent(
  id: string,
  overrides: Partial<Agent> & { source?: AgentSource; status?: AgentStatus } = {},
): Agent {
  const source: AgentSource = overrides.source ?? "hc";
  const deviceId = overrides.deviceId ?? "host-1";
  const localId = overrides.localId ?? id;
  return {
    key: overrides.key ?? `${deviceId}/${source}:${localId}`,
    deviceId,
    source,
    localId,
    harness: overrides.harness ?? (overrides.isShell ? "zsh" : "claude-code"),
    title: overrides.title ?? id,
    name: overrides.name,
    where: overrides.where ?? "demo",
    cwd: overrides.cwd ?? "/workspace/demo",
    status: overrides.status ?? "idle",
    isShell: overrides.isShell ?? false,
    exitedToShell: overrides.exitedToShell ?? false,
    updatedAt: overrides.updatedAt ?? 1_700_000_000_000,
    ...overrides,
  };
}

function resetAllStores(): void {
  closeConfirmStore.set(null);
  dirtyFilePanesStore.set({});
  shellStore.set({
    tabs: [],
    active: null,
    selectedSpace: null,
    activeBySpace: {},
    navHistoryBySpace: {},
    peekReturnByTab: {},
    panel: null,
    panelBySpace: {},
    panelWidth: 368,
    subagentAside: null,
    settings: null,
    palette: false,
    peek: null,
  });
  liveStore.set({
    link: "online",
    devices: {
      "host-1": {
        id: "host-1",
        name: "Demo Host",
        kind: "host",
        platform: "darwin",
        online: true,
        createdAt: 1,
        lastSeenAt: 1,
      },
    },
    agents: { "host-1": [] },
    spaces: {
      "host-1": [{ id: "sp-demo", name: "demo", folder: "/workspace/demo", tabs: 0, terminals: 0, active: true }],
    },
    direct: {},
    rev: 1,
  });
}

afterEach(() => {
  resetAllStores();
});

async function reserveLoopbackPort(): Promise<number> {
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

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  );
  const home = os.homedir();
  const pwCacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ].filter((p): p is string => Boolean(p));

  for (const root of pwCacheRoots) {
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
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  );
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

class HeadlessCdpSession {
  private proc: ChildProcess;
  private exitPromise: Promise<void>;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  public readonly pageErrors: string[] = [];
  public readonly consoleErrors: string[] = [];

  private constructor(proc: ChildProcess, exitPromise: Promise<void>, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.exitPromise = exitPromise;
    this.ws = ws;
    this.userDataDir = userDataDir;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message?: string };
      };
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
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(details?.exception?.description || details?.text || "Uncaught page exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params.args)
          ? (msg.params.args as Array<{ value?: unknown; description?: string }>)
              .map((a) => String(a.value ?? a.description ?? ""))
              .join(" ")
          : "console.error";
        this.consoleErrors.push(args);
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-b2-t3-tab-guard-cdp-"));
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

    const exitPromise = new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        resolve();
        return;
      }
      proc.once("exit", () => resolve());
      proc.once("close", () => resolve());
    });

    const wsBrowserUrl = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error(`Chrome did not expose DevTools endpoint within ${CHROME_BOOT_TIMEOUT_MS}ms:\n${buf}`));
      }, CHROME_BOOT_TIMEOUT_MS);
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          proc.stderr?.off("data", onData);
          resolve(m[1]!);
        }
      };
      proc.stderr?.on("data", onData);
      proc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early (${code}):\n${buf}`));
      });
    });

    const httpBase = wsBrowserUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "");
    let pageWsUrl: string | null = null;
    const deadline = Date.now() + 8_000;
    while (!pageWsUrl && Date.now() < deadline) {
      try {
        const res = await fetch(`${httpBase}/json/list`);
        const targets = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        pageWsUrl = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? null;
      } catch {
        // retry
      }
      if (!pageWsUrl) await new Promise((r) => setTimeout(r, 60));
    }
    if (!pageWsUrl) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      await exitPromise;
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: TEMP_RM_MAX_RETRIES, retryDelay: TEMP_RM_RETRY_DELAY_MS });
      throw new Error("Unable to locate DevTools page target");
    }

    const ws = new WebSocket(pageWsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket open failed")), { once: true });
    });

    const session = new HeadlessCdpSession(proc, exitPromise, ws, userDataDir);
    await session.send("Page.enable");
    await session.send("Runtime.enable");
    return session;
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  async goto(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await this.waitFor("document.readyState === 'complete'");
  }

  async evalJson<T>(expr: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error");
    }
    return res.result?.value as T;
  }

  async waitFor(predicateExpr: string, timeoutMs = CDP_STEP_TIMEOUT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.evalJson<boolean>(`Boolean(${predicateExpr})`);
      if (ok) return;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    const domPreview = await this.evalJson<string>(`(document.body?.innerText || '').slice(0, 500)`).catch(() => "");
    throw new Error(
      `Timed out waiting for: ${predicateExpr} (consoleErrors=${JSON.stringify(this.consoleErrors)}, pageErrors=${JSON.stringify(this.pageErrors)}, body=${JSON.stringify(domPreview)})`,
    );
  }

  async dispatchShortcut(key: string, code: string, modifiers: number): Promise<void> {
    const vk = key.length === 1 ? key.toUpperCase().charCodeAt(0) : key === "Escape" ? 27 : 0;
    await this.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key,
      code,
      modifiers,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      modifiers,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
    });
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    try {
      this.proc.stderr?.removeAllListeners();
      this.proc.stderr?.destroy();
      this.proc.stdout?.removeAllListeners();
      this.proc.stdout?.destroy();
    } catch {
      // ignore
    }
    try {
      this.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    let escalated = false;
    const graceTimer = setTimeout(() => {
      escalated = true;
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, CHROME_CLOSE_GRACE_MS);
    await this.exitPromise;
    clearTimeout(graceTimer);
    if (escalated) {
      await new Promise((r) => setTimeout(r, 50));
    }
    fs.rmSync(this.userDataDir, {
      recursive: true,
      force: true,
      maxRetries: TEMP_RM_MAX_RETRIES,
      retryDelay: TEMP_RM_RETRY_DELAY_MS,
    });
  }
}

describe("v0.3.46-beta.2 Track 3: Live Agent Tab/Split Close Confirmation Guard", () => {
  test("shouldConfirmClosingAgentTab covers full status × shell × exitedToShell × source matrix", () => {
    const statuses: AgentStatus[] = ["working", "blocked", "idle", "done", "unknown"];
    const liveSources: AgentSource[] = ["hc", "herdr"];

    // 1. Live non-bare-shell Agents MUST ALWAYS confirm in every status (including idle & done!)
    for (const source of liveSources) {
      for (const status of statuses) {
        const agent = makeAgent(`${source}-${status}`, {
          source,
          status,
          isShell: false,
          exitedToShell: false,
        });
        assert.equal(isLiveTerminalAgent(agent), true);
        assert.equal(
          shouldConfirmClosingAgentTab(agent),
          true,
          `Live non-shell agent (${source}, ${status}) MUST require close confirmation`,
        );
      }
    }

    // 2. Live bare Shells confirm ONLY when working or blocked; idle/done/unknown close directly
    for (const source of liveSources) {
      for (const status of statuses) {
        const expected = status === "working" || status === "blocked";
        const plainShell = makeAgent(`shell-${source}-${status}`, {
          source,
          status,
          isShell: true,
          exitedToShell: false,
        });
        assert.equal(
          shouldConfirmClosingAgentTab(plainShell),
          expected,
          `Plain bare shell (${source}, ${status}) expected confirm=${expected}`,
        );

        const exitedShell = makeAgent(`exited-${source}-${status}`, {
          source,
          status,
          isShell: false,
          exitedToShell: true,
        });
        assert.equal(
          shouldConfirmClosingAgentTab(exitedShell),
          expected,
          `Exited-to-shell agent (${source}, ${status}) expected confirm=${expected}`,
        );
      }
    }

    // 3. Read-only Uniflo history sessions NEVER require confirmation regardless of status
    for (const status of statuses) {
      for (const isShell of [false, true]) {
        const history = makeAgent(`uniflo-${status}-${isShell}`, {
          source: "uniflo",
          status,
          isShell,
          exitedToShell: false,
        });
        assert.equal(isLiveTerminalAgent(history), false);
        assert.equal(
          shouldConfirmClosingAgentTab(history),
          false,
          `Read-only uniflo history (${status}, isShell=${isShell}) must NEVER confirm`,
        );
      }
    }

    // 4. Missing / ended agents never confirm
    assert.equal(shouldConfirmClosingAgentTab(undefined), false);
    assert.equal(shouldConfirmClosingAgentTab(null), false);
  });

  test("seeded 200-trial PBT verifies close guard invariants, shared-pane exemption, dirty-file non-swallowing & brand purity", () => {
    const statuses: AgentStatus[] = ["working", "blocked", "idle", "done", "unknown"];
    const sources: AgentSource[] = ["hc", "herdr", "uniflo"];
    const gen = makeGen((rng) => {
      const count = rng.int(1, 6);
      const agents: Agent[] = [];
      for (let i = 0; i < count; i += 1) {
        const source = rng.pick(sources);
        const status = rng.pick(statuses);
        const isShell = rng.bool(0.35);
        const exitedToShell = !isShell && rng.bool(0.25);
        agents.push(
          makeAgent(`ag-${i}`, {
            source,
            status,
            isShell,
            exitedToShell,
            title: `Session ${i}`,
          }),
        );
      }
      const shareFirst = rng.bool(0.4);
      const hasDirty = rng.bool(0.5);
      const closeMask = agents.map(() => rng.bool(0.6));
      return {
        value: { agents, shareFirst, hasDirty, closeMask },
        children: () => [],
      };
    });

    assertProperty(
      gen,
      ({ agents, shareFirst, hasDirty, closeMask }) => {
        resetAllStores();
        liveStore.set({
          ...liveStore.get(),
          agents: { "host-1": agents },
        });
        const agentMap = new Map(agents.map((a) => [a.key, a]));

        const openedTabs = [];
        for (const a of agents) {
          openAgentTab(a.key, "term", { followSpace: false });
          const created = shellStore.get().tabs[shellStore.get().tabs.length - 1]!;
          openedTabs.push(created);
        }

        // Optionally mirror agents[0] into a second split pane on another tab (or a dedicated extra tab)
        let extraSharedTabId: string | null = null;
        if (shareFirst && openedTabs.length >= 2) {
          splitTabPane(openedTabs[openedTabs.length - 1]!.id, null, "right", {
            kind: "agent",
            agentKey: agents[0]!.key,
            mode: "term",
          });
          extraSharedTabId = openedTabs[openedTabs.length - 1]!.id;
        }

        // Optionally open a dirty file tab
        let dirtyTabId: string | null = null;
        if (hasDirty) {
          openFileTab(agents[0]!.key, "src/edited.ts", "edited.ts");
          const fileTab = shellStore.get().tabs[shellStore.get().tabs.length - 1]!;
          dirtyTabId = fileTab.id;
          const fileLeaf = tabLeaves(fileTab)[0]!;
          setDirtyFilePaneState(fileLeaf.id, {
            title: "edited.ts",
            path: "src/edited.ts",
            saveEdit: async () => true,
          });
        }

        const allTabs = shellStore.get().tabs;
        const closingTabs = openedTabs.filter((_, idx) => closeMask[idx]);
        if (dirtyTabId) {
          const dt = allTabs.find((t) => t.id === dirtyTabId);
          if (dt) closingTabs.push(dt);
        }
        if (closingTabs.length === 0) return;

        const closingIds = new Set(closingTabs.map((t) => t.id));
        const { protectedAgents, dirtyFiles } = collectTabCloseGuards(closingTabs, {
          allTabs,
          findAgentByKey: (k) => agentMap.get(k),
          dirtyFilesByPaneId: dirtyFilePanesStore.get(),
        });

        // Dirty file is NEVER swallowed by agent guard
        assert.equal(dirtyFiles.length, hasDirty ? 1 : 0);

        // Protected agents must be deduplicated and match exact oracle
        const expectedKeys = new Set<string>();
        for (const tab of closingTabs) {
          for (const leaf of tabLeaves(tab)) {
            if (leaf.content.kind !== "agent") continue;
            const k = leaf.content.agentKey;
            const openOutside = allTabs
              .filter((t) => !closingIds.has(t.id))
              .some((t) => tabLeaves(t).some((l) => l.content.kind === "agent" && l.content.agentKey === k));
            if (openOutside) continue;
            const a = agentMap.get(k);
            const oracleConfirm = Boolean(
              a &&
                (a.source === "hc" || a.source === "herdr") &&
                ((!a.isShell && !a.exitedToShell) || a.status === "working" || a.status === "blocked"),
            );
            if (oracleConfirm) expectedKeys.add(k);
          }
        }
        assert.deepEqual(
          new Set(protectedAgents.map((a) => a.key)),
          expectedKeys,
          `Protected set mismatch (extraSharedTabId=${extraSharedTabId})`,
        );

        // Confirmation copy must accurately reflect state and contain 0 forbidden brand mentions
        if (protectedAgents.length > 0 || dirtyFiles.length > 0) {
          const copy = buildTabCloseConfirmCopy({
            kind: "tabs",
            tabs: closingTabs,
            protectedAgents,
            dirtyFiles,
            closeMode: "killLive",
          });
          assert.ok(copy.title.length > 0);
          assert.ok(copy.subtitle.length > 0);
          if (dirtyFiles.length > 0) {
            assert.match(copy.title + copy.subtitle, /未保存/);
          }
          if (protectedAgents.length === 1 && dirtyFiles.length === 0) {
            const st = protectedAgents[0]!.status;
            if (st === "blocked") assert.match(copy.title + copy.subtitle, /正在等待确认/);
            else if (st === "working") assert.match(copy.title + copy.subtitle, /正在运行/);
            else assert.match(copy.subtitle, /当前会话仍在后台存活/);
          }
          const findings = scanBrandText("apps/desktop/src/shell/tabCloseGuard.ts", `${copy.title}\n${copy.subtitle}\n${copy.hideLabel}`);
          assert.deepEqual(findings, [], `Brand hygiene violations in modal copy: ${JSON.stringify(findings)}`);
        }
      },
      { name: "b2-t3-tab-close-confirm-guard-pbt", runs: 200, seed: 20261221 },
    );
  });

  test("store integration: live idle/done/working/blocked agents, split panes, shared panes, uniflo, bare shells, hideOnly, and dirty-file synergy", () => {
    const liveIdle = makeAgent("live-idle", { status: "idle", title: "Idle Claude" });
    const liveDone = makeAgent("live-done", { status: "done", title: "Done Codex" });
    const liveWorking = makeAgent("live-working", { status: "working", title: "Working Agent" });
    const liveBlocked = makeAgent("live-blocked", { status: "blocked", title: "Blocked Agent" });
    const shellIdle = makeAgent("shell-idle", { status: "idle", isShell: true, title: "zsh" });
    const shellBusy = makeAgent("shell-busy", { status: "working", isShell: true, title: "cargo test" });
    const exitedIdle = makeAgent("exited-idle", { status: "idle", isShell: false, exitedToShell: true, title: "exited-shell" });
    const exitedBlocked = makeAgent("exited-blocked", { status: "blocked", isShell: false, exitedToShell: true, title: "sudo prompt" });
    const unifloHist = makeAgent("uniflo-hist", { source: "uniflo", status: "working", isShell: false, title: "Past Session" });

    liveStore.set({
      ...liveStore.get(),
      agents: {
        "host-1": [
          liveIdle,
          liveDone,
          liveWorking,
          liveBlocked,
          shellIdle,
          shellBusy,
          exitedIdle,
          exitedBlocked,
          unifloHist,
        ],
      },
    });
    setSelectedSpace("host-1\u0000demo");

    // 1. Live non-shell idle & done agents trigger TabCloseConfirmModal with "当前会话仍在后台存活"
    openAgentTab(liveIdle.key, "term", { followSpace: false });
    const idleTab = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === liveIdle.key)!;
    requestCloseShellTab(idleTab);
    let confirm = closeConfirmStore.get();
    assert.ok(confirm && confirm.kind === "tabs");
    assert.deepEqual(confirm.protectedAgents.map((a) => a.key), [liveIdle.key]);
    assert.match(buildTabCloseConfirmCopy(confirm).subtitle, /当前会话仍在后台存活/);
    closeConfirmStore.set(null);

    openAgentTab(liveDone.key, "term", { followSpace: false });
    const doneTab = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === liveDone.key)!;
    requestCloseShellTab(doneTab);
    confirm = closeConfirmStore.get();
    assert.ok(confirm && confirm.kind === "tabs");
    assert.deepEqual(confirm.protectedAgents.map((a) => a.key), [liveDone.key]);
    assert.match(buildTabCloseConfirmCopy(confirm).subtitle, /当前会话仍在后台存活/);
    closeConfirmStore.set(null);

    // 2. Right-click 「仅从标签栏收起」 (`requestHideShellTab`) closes UI immediately without modal or killing live agent
    requestHideShellTab(doneTab);
    assert.equal(closeConfirmStore.get(), null);
    assert.equal(shellStore.get().tabs.some((t) => t.id === doneTab.id), false);
    assert.equal(
      liveStore.get().agents["host-1"]!.some((a) => a.key === liveDone.key),
      true,
      "requestHideShellTab must keep live agent alive in liveStore",
    );

    // 3. Busy bare shell & exited-to-shell blocked MUST confirm; idle bare shell, exited-to-shell idle, uniflo, clean file/diff/web close directly
    openAgentTab(shellBusy.key, "term", { followSpace: false });
    const busyShellTab = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === shellBusy.key)!;
    requestCloseShellTab(busyShellTab);
    confirm = closeConfirmStore.get();
    assert.ok(confirm && confirm.kind === "tabs");
    assert.deepEqual(confirm.protectedAgents.map((a) => a.key), [shellBusy.key]);
    assert.match(buildTabCloseConfirmCopy(confirm).title, /正在运行/);
    closeConfirmStore.set(null);

    openAgentTab(exitedBlocked.key, "term", { followSpace: false });
    const exitedBlockedTab = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === exitedBlocked.key)!;
    requestCloseShellTab(exitedBlockedTab);
    confirm = closeConfirmStore.get();
    assert.ok(confirm && confirm.kind === "tabs");
    assert.deepEqual(confirm.protectedAgents.map((a) => a.key), [exitedBlocked.key]);
    assert.match(buildTabCloseConfirmCopy(confirm).title, /正在等待确认/);
    closeConfirmStore.set(null);

    openAgentTab(unifloHist.key, "chat", { followSpace: false });
    const unifloTab = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === unifloHist.key)!;
    requestCloseShellTab(unifloTab);
    assert.equal(closeConfirmStore.get(), null, "uniflo history must close directly without modal");
    assert.equal(shellStore.get().tabs.some((t) => t.id === unifloTab.id), false);

    openFileTab(liveIdle.key, "README.md", "README.md");
    const cleanFileTab = shellStore.get().tabs.find((t) => t.kind === "file" && t.path === "README.md")!;
    requestCloseShellTab(cleanFileTab);
    assert.equal(closeConfirmStore.get(), null, "clean file tab must close directly");
    assert.equal(shellStore.get().tabs.some((t) => t.id === cleanFileTab.id), false);

    openDiffTab({
      deviceId: "host-1",
      agentKey: liveIdle.key,
      cwd: "/workspace/demo",
      path: "src/a.ts",
      staged: false,
    });
    const diffTab = shellStore.get().tabs.find((t) => t.kind === "diff")!;
    requestCloseShellTab(diffTab);
    assert.equal(closeConfirmStore.get(), null, "diff tab must close directly");
    assert.equal(shellStore.get().tabs.some((t) => t.id === diffTab.id), false);

    openWebTab("https://pocket.example.com", "Docs");
    const webTab = shellStore.get().tabs.find((t) => t.kind === "web")!;
    requestCloseShellTab(webTab);
    assert.equal(closeConfirmStore.get(), null, "web tab must close directly");
    assert.equal(shellStore.get().tabs.some((t) => t.id === webTab.id), false);

    // 4. Shared live Agent across split panes: closing 1 pane closes directly (0 modal), closing whole split tab confirms!
    splitTabPane(idleTab.id, null, "right", { kind: "agent", agentKey: liveIdle.key, mode: "chat" });
    let splitIdleTab = shellStore.get().tabs.find((t) => t.id === idleTab.id)!;
    const [paneA, paneB] = tabLeaves(splitIdleTab);
    assert.ok(paneA && paneB);
    // Closing the entire split tab STILL confirms because BOTH panes of liveIdle are inside the closing tab!
    const wholeSplitProtected = collectProtectedCloseAgents([splitIdleTab], {
      allTabs: shellStore.get().tabs,
      findAgentByKey: (k) => liveStore.get().agents["host-1"]!.find((a) => a.key === k),
    });
    assert.deepEqual(wholeSplitProtected.map((a) => a.key), [liveIdle.key]);
    // Closing ONLY paneB closes directly without modal because paneA still hosts liveIdle
    requestClosePane(splitIdleTab.id, paneB.id);
    assert.equal(closeConfirmStore.get(), null, "Closing duplicate pane of shared live agent must not confirm");
    splitIdleTab = shellStore.get().tabs.find((t) => t.id === idleTab.id)!;
    assert.equal(tabLeaves(splitIdleTab).length, 1);

    // 5. Split tab with [Live Idle Agent | Dirty File]: neither guard swallows the other!
    splitTabPane(splitIdleTab.id, null, "right", {
      kind: "file",
      agentKey: liveIdle.key,
      path: "src/unsaved.ts",
      title: "unsaved.ts",
    });
    const mixedSplitTab = shellStore.get().tabs.find((t) => t.id === splitIdleTab.id)!;
    const leaves = tabLeaves(mixedSplitTab);
    const agentLeaf = leaves.find((l) => l.content.kind === "agent")!;
    const fileLeaf = leaves.find((l) => l.content.kind === "file")!;
    setDirtyFilePaneState(fileLeaf.id, {
      title: "unsaved.ts",
      path: "src/unsaved.ts",
      saveEdit: async () => true,
    });

    // Closing only agentLeaf guards agent only
    const agentOnlyGuard = collectPaneCloseGuards(mixedSplitTab, agentLeaf.id, {
      allTabs: shellStore.get().tabs,
      findAgentByKey: (k) => liveStore.get().agents["host-1"]!.find((a) => a.key === k),
      dirtyFilesByPaneId: dirtyFilePanesStore.get(),
    });
    assert.equal(agentOnlyGuard.protectedAgent?.key, liveIdle.key);
    assert.equal(agentOnlyGuard.dirtyFile, undefined);

    // Closing only fileLeaf guards dirty file only
    const fileOnlyGuard = collectPaneCloseGuards(mixedSplitTab, fileLeaf.id, {
      allTabs: shellStore.get().tabs,
      findAgentByKey: (k) => liveStore.get().agents["host-1"]!.find((a) => a.key === k),
      dirtyFilesByPaneId: dirtyFilePanesStore.get(),
    });
    assert.equal(fileOnlyGuard.protectedAgent, undefined);
    assert.equal(fileOnlyGuard.dirtyFile?.title, "unsaved.ts");

    // Closing entire split tab collects BOTH live agent AND dirty file (never swallowed!)
    requestCloseShellTab(mixedSplitTab);
    confirm = closeConfirmStore.get();
    assert.ok(confirm && confirm.kind === "tabs");
    assert.deepEqual(confirm.protectedAgents.map((a) => a.key), [liveIdle.key]);
    assert.deepEqual(confirm.dirtyFiles.map((d) => d.title), ["unsaved.ts"]);
    const mixedCopy = buildTabCloseConfirmCopy(confirm);
    assert.match(mixedCopy.title, /1 个存活会话.*1 个未保存文件/);
    assert.match(mixedCopy.subtitle, /当前会话仍在后台存活/);
    assert.match(mixedCopy.subtitle, /unsaved\.ts/);
    closeConfirmStore.set(null);

    // Right-click 「仅从标签栏收起」 on split tab with dirty file still guards dirty file in hideOnly mode!
    requestHideShellTab(mixedSplitTab);
    confirm = closeConfirmStore.get();
    assert.ok(confirm && confirm.kind === "tabs");
    assert.equal(confirm.closeMode, "hideOnly");
    assert.equal(confirm.protectedAgents.length, 0);
    assert.deepEqual(confirm.dirtyFiles.map((d) => d.title), ["unsaved.ts"]);
    closeConfirmStore.set(null);

    // 6. Batch close (关闭其他 / 关闭右侧 / 关闭全部) across multiple tabs collects ALL live agents + dirty files
    openAgentTab(liveWorking.key, "term", { followSpace: false });
    openAgentTab(liveBlocked.key, "term", { followSpace: false });
    requestCloseShellTabs(shellStore.get().tabs);
    confirm = closeConfirmStore.get();
    assert.ok(confirm && confirm.kind === "tabs");
    assert.ok(confirm.protectedAgents.some((a) => a.key === liveIdle.key));
    assert.ok(confirm.protectedAgents.some((a) => a.key === liveWorking.key));
    assert.ok(confirm.protectedAgents.some((a) => a.key === liveBlocked.key));
    assert.ok(confirm.protectedAgents.some((a) => a.key === shellBusy.key));
    assert.equal(confirm.dirtyFiles.length, 1);
    const batchCopy = buildTabCloseConfirmCopy(confirm);
    assert.match(batchCopy.subtitle, /正在运行/);
    assert.match(batchCopy.subtitle, /正在等待确认/);
    assert.match(batchCopy.subtitle, /当前会话仍在后台存活/);
    assert.match(batchCopy.subtitle, /unsaved\.ts/);
  });

  test("runtime shortcut mapping distinguishes Cmd+W/Ctrl+W (closeTab) from Cmd+Shift+W/Ctrl+Alt+W (closeWholeTab) across macOS & Linux", async () => {
    const { matchShortcut } = await import("../src/shell/shortcuts.ts");
    const fakeKeyEvent = (
      key: string,
      opts: { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean },
    ) =>
      ({
        key,
        code: `Key${key.toUpperCase()}`,
        metaKey: Boolean(opts.metaKey),
        ctrlKey: Boolean(opts.ctrlKey),
        altKey: Boolean(opts.altKey),
        shiftKey: Boolean(opts.shiftKey),
      }) as unknown as KeyboardEvent;

    // macOS shortcut table
    assert.equal(matchShortcut(fakeKeyEvent("w", { metaKey: true }), true), "closeTab");
    assert.equal(matchShortcut(fakeKeyEvent("w", { metaKey: true, shiftKey: true }), true), "closeWholeTab");
    // Linux / Windows shortcut table (works regardless of runner OS!)
    assert.equal(matchShortcut(fakeKeyEvent("w", { ctrlKey: true, shiftKey: true }), false), "closeTab");
    assert.equal(matchShortcut(fakeKeyEvent("w", { ctrlKey: true }), false), "closeTab");
    assert.equal(matchShortcut(fakeKeyEvent("w", { ctrlKey: true, altKey: true }), false), "closeWholeTab");
    assert.equal(typeof requestCloseShellTab, "function");
    assert.equal(typeof requestCloseShellTabs, "function");
    assert.equal(typeof requestHideShellTab, "function");
    assert.equal(typeof requestClosePane, "function");
  });

  test("real Headless Chrome CDP: x / middle-click / Cmd+W / Cmd+Shift+W / context-menu / hideOnly vs kill / Light+Dark 0 clip & 0 occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for real browser acceptance");

    const harnessEntry = `
      import React, { useEffect } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/shell.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import { DEMO_URL, mockApi } from "./src/lib/mock";
      import { liveStore, settingsStore } from "./src/lib/store";
      import { matchShortcut } from "./src/shell/shortcuts";
      import {
        focusTabPane,
        focusedLeafOfTab,
        openAgentTab,
        openFileTab,
        setActiveTab,
        setSelectedSpace,
        shellStore,
        splitTabPane,
        tabLeaves,
      } from "./src/shell/shellStore";
      import {
        ShellTabs,
        closeConfirmStore,
        requestClosePane,
        requestCloseShellTab,
      } from "./src/shell/ShellWork";
      import { dirtyFilePanesStore, setDirtyFilePaneState } from "./src/views/WorkbenchView";

      settingsStore.set({
        ...settingsStore.get(),
        server: DEMO_URL,
        deviceId: "viewer-test",
        deviceName: "Test Viewer",
      });

      const killCalls: string[] = [];
      let dirtySaveCalls = 0;

      const origMockCall = mockApi.call.bind(mockApi);
      mockApi.call = (async (to: string, method: string, params: Record<string, unknown>) => {
        if (method === "terminal.kill") {
          killCalls.push(String(params?.agent ?? ""));
          return { ok: true };
        }
        return origMockCall(to, method, params);
      }) as typeof mockApi.call;

      const DEMO_AGENTS = [
        { key: "h1/hc:idle-1", deviceId: "h1", source: "hc", localId: "idle-1", harness: "claude-code", title: "Claude Idle", where: "demo", cwd: "/workspace/demo", status: "idle", isShell: false, exitedToShell: false, updatedAt: 10 },
        { key: "h1/hc:done-1", deviceId: "h1", source: "hc", localId: "done-1", harness: "codex", title: "Codex Done", where: "demo", cwd: "/workspace/demo", status: "done", isShell: false, exitedToShell: false, updatedAt: 9 },
        { key: "h1/hc:work-1", deviceId: "h1", source: "hc", localId: "work-1", harness: "claude-code", title: "Claude Working", where: "demo", cwd: "/workspace/demo", status: "working", isShell: false, exitedToShell: false, updatedAt: 8 },
        { key: "h1/hc:block-1", deviceId: "h1", source: "hc", localId: "block-1", harness: "claude-code", title: "Claude Blocked", where: "demo", cwd: "/workspace/demo", status: "blocked", isShell: false, exitedToShell: false, updatedAt: 7 },
        { key: "h1/hc:shell-idle", deviceId: "h1", source: "hc", localId: "shell-idle", harness: "zsh", title: "Idle Shell", where: "demo", cwd: "/workspace/demo", status: "idle", isShell: true, exitedToShell: false, updatedAt: 6 },
        { key: "h1/hc:shell-busy", deviceId: "h1", source: "hc", localId: "shell-busy", harness: "zsh", title: "Busy Shell", where: "demo", cwd: "/workspace/demo", status: "working", isShell: true, exitedToShell: false, updatedAt: 5 },
        { key: "h1/hc:exited-idle", deviceId: "h1", source: "hc", localId: "exited-idle", harness: "claude-code", title: "Exited Shell", where: "demo", cwd: "/workspace/demo", status: "idle", isShell: false, exitedToShell: true, updatedAt: 4 },
        { key: "h1/uniflo:hist-1", deviceId: "h1", source: "uniflo", localId: "hist-1", harness: "claude-code", title: "History Session", where: "demo", cwd: "/workspace/demo", status: "idle", isShell: false, exitedToShell: false, updatedAt: 3 },
        { key: "h1/hc:shared-1", deviceId: "h1", source: "hc", localId: "shared-1", harness: "claude-code", title: "Shared Agent", where: "demo", cwd: "/workspace/demo", status: "idle", isShell: false, exitedToShell: false, updatedAt: 2 },
        { key: "h1/hc:split-mix", deviceId: "h1", source: "hc", localId: "split-mix", harness: "claude-code", title: "Split Agent", where: "demo", cwd: "/workspace/demo", status: "idle", isShell: false, exitedToShell: false, updatedAt: 1 },
      ] as const;

      function seedScenario() {
        killCalls.length = 0;
        dirtySaveCalls = 0;
        closeConfirmStore.set(null);
        dirtyFilePanesStore.set({});
        shellStore.set({
          tabs: [],
          active: null,
          selectedSpace: "h1\\u0000demo",
          activeBySpace: {},
          navHistoryBySpace: {},
          peekReturnByTab: {},
          panel: null,
          panelBySpace: {},
          panelWidth: 368,
          subagentAside: null,
          settings: null,
          palette: false,
          peek: null,
        });
        liveStore.set({
          link: "online",
          hasSnapshot: true,
          devices: {
            h1: { id: "h1", name: "Demo Mac", kind: "host", platform: "darwin", online: true, createdAt: 1, lastSeenAt: 1 },
          },
          agents: { h1: DEMO_AGENTS.map((a) => ({ ...a })) },
          spaces: { h1: [{ id: "sp-demo", name: "demo", folder: "/workspace/demo", tabs: 10, terminals: 10, active: true }] },
          direct: {},
          rev: 1,
        });
        setSelectedSpace("h1\\u0000demo");
        for (const a of DEMO_AGENTS) {
          openAgentTab(a.key, "term", { followSpace: false });
        }
        // Duplicate shared-1 into a split pane on its own tab so closing 1 pane is direct, while closing whole tab confirms
        const sharedTab = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === "h1/hc:shared-1")!;
        splitTabPane(sharedTab.id, null, "right", { kind: "agent", agentKey: "h1/hc:shared-1", mode: "chat" });

        // Add a dirty file split pane beside split-mix
        const mixTab = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === "h1/hc:split-mix")!;
        splitTabPane(mixTab.id, null, "right", {
          kind: "file",
          agentKey: "h1/hc:split-mix",
          path: "src/draft.ts",
          title: "draft.ts",
        });
        const refreshedMixTab = shellStore.get().tabs.find((t) => t.id === mixTab.id)!;
        const dirtyLeaf = tabLeaves(refreshedMixTab).find((l) => l.content.kind === "file")!;
        setDirtyFilePaneState(dirtyLeaf.id, {
          title: "draft.ts",
          path: "src/draft.ts",
          saveEdit: async () => {
            dirtySaveCalls += 1;
            return true;
          },
        });

        // Add a clean file tab
        openFileTab("h1/hc:idle-1", "README.md", "README.md");

        // Activate idle-1 initially
        setActiveTab("a:h1/hc:idle-1");
      }

      seedScenario();

      function HarnessApp() {
        useEffect(() => {
          const onKeyDown = (e: KeyboardEvent) => {
            const id = matchShortcut(e);
            if (!id) return;
            const dialogUp = Boolean(document.querySelector('[role="dialog"]:not([data-state="closed"])'));
            if (dialogUp) return;
            if (id === "closeTab") {
              e.preventDefault();
              const s = shellStore.get();
              const tab = s.tabs.find((t) => t.id === s.active);
              if (tab) {
                const leaf = focusedLeafOfTab(tab);
                requestClosePane(tab.id, leaf.id);
              }
            } else if (id === "closeWholeTab") {
              e.preventDefault();
              const s = shellStore.get();
              const tab = s.tabs.find((t) => t.id === s.active);
              if (tab) requestCloseShellTab(tab);
            }
          };
          window.addEventListener("keydown", onKeyDown);
          return () => window.removeEventListener("keydown", onKeyDown);
        }, []);

        useEffect(() => {
          (window as any).__tabGuardHarness = {
            getKillCalls: () => [...killCalls],
            getDirtySaveCalls: () => dirtySaveCalls,
            getTabIds: () => shellStore.get().tabs.map((t) => t.id),
            getActiveTabId: () => shellStore.get().active,
            getLiveAgentKeys: () => (liveStore.get().agents.h1 ?? []).map((a) => a.key),
            selectTab: (id: string) => setActiveTab(id),
            closeActivePane: () => {
              const s = shellStore.get();
              const tab = s.tabs.find((t) => t.id === s.active);
              if (!tab) return;
              requestClosePane(tab.id, focusedLeafOfTab(tab).id);
            },
            focusPaneByKind: (tabId: string, kind: "agent" | "file") => {
              const tab = shellStore.get().tabs.find((t) => t.id === tabId);
              if (!tab) return;
              const leaf = tabLeaves(tab).find((l) => l.content.kind === kind);
              if (leaf) focusTabPane(tabId, leaf.id);
            },
            reseed: () => seedScenario(),
            setTheme: (theme: "light" | "dark") => {
              document.documentElement.setAttribute("data-theme", theme);
            },
          };
        }, []);

        return (
          <ToastProvider>
            <div style={{ width: "100vw", height: "100vh", display: "flex", flexDirection: "column", background: "var(--page)" }}>
              <ShellTabs onNewTerminal={() => {}} onNewAgent={() => {}} padForLights={false} />
              <div style={{ flex: 1, padding: 16, color: "var(--ink)" }} data-testid="stage-placeholder">
                Active Workbench Stage
              </div>
            </div>
          </ToastProvider>
        );
      }

      document.documentElement.setAttribute("data-theme", "light");
      createRoot(document.getElementById("root")!).render(<HarnessApp />);
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__b2_t3_tab_guard_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "b2-t3-tab-guard-harness",
      resolveId(id) {
        if (id === "/__b2_t3_tab_guard_harness.tsx" || id === virtualHarnessFile) return virtualHarnessFile;
        return null;
      },
      load(id) {
        if (id === virtualHarnessFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__b2_t3_tab_guard_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8" /><title>Tab Close Guard Harness</title></head><body style="margin:0"><div id="root"></div><script type="module" src="/__b2_t3_tab_guard_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__b2_t3_tab_guard_harness.html", rawHtml)
              .then((html) => {
                res.setHeader("content-type", "text/html; charset=utf-8");
                res.end(html);
              })
              .catch((err) => {
                res.statusCode = 500;
                res.end(String(err));
              });
            return;
          }
          next();
        });
      },
    };

    const port = await reserveLoopbackPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-b2-t3-vite-cache-"));
    const vite: ViteDevServer = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      configFile: false,
      plugins: [react(), virtualPlugin],
      resolve: {
        dedupe: ["react", "react-dom"],
        alias: {
          "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts"),
        },
      },
      server: {
        host: "127.0.0.1",
        port,
        strictPort: true,
        hmr: false,
      },
      optimizeDeps: {
        noDiscovery: true,
        include: [
          "react",
          "react-dom",
          "react-dom/client",
          "react/jsx-runtime",
          "react/jsx-dev-runtime",
          "lucide-react",
          "@radix-ui/react-dialog",
          "@radix-ui/react-select",
          "@radix-ui/react-tooltip",
        ],
      },
      logLevel: "error",
    });
    await vite.listen();

    const cdp = await HeadlessCdpSession.launch(chromeBin);
    t.after(async () => {
      await cdp.close();
      (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
      await vite.close();
      fs.rmSync(viteCacheDir, {
        recursive: true,
        force: true,
        maxRetries: TEMP_RM_MAX_RETRIES,
        retryDelay: TEMP_RM_RETRY_DELAY_MS,
      });
    });

    await cdp.setViewport(1280, 800);
    await cdp.goto(`http://127.0.0.1:${port}/__b2_t3_tab_guard_harness.html`);
    await cdp.waitFor(`document.querySelectorAll('.v3-tab').length >= 11`);

    const readModalState = () =>
      cdp.evalJson<{ open: boolean; title: string; subtitle: string; buttons: string[] }>(`(() => {
        const dlg = document.querySelector('.pk-dialog.tab-close-confirm-modal');
        if (!dlg) return { open: false, title: '', subtitle: '', buttons: [] };
        const title = (dlg.querySelector('.pk-dialog-title')?.textContent || '').trim();
        const subtitle = (dlg.querySelector('.pk-dialog-subtitle')?.textContent || '').trim();
        const buttons = Array.from(dlg.querySelectorAll('[data-testid="tab-close-confirm-actions"] button')).map((b) => (b.textContent || '').trim());
        return { open: true, title, subtitle, buttons };
      })()`);

    // 1. Click × on LIVE IDLE Agent -> MUST open modal with 3 actions & "当前会话仍在后台存活"
    await cdp.evalJson(`(() => {
      const btn = document.querySelector('.v3-tab-x[aria-label="关闭 Claude Idle"]');
      btn?.click();
    })()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') !== null`);
    let modal = await readModalState();
    assert.equal(modal.open, true);
    assert.match(modal.subtitle, /当前会话仍在后台存活/);
    assert.deepEqual(modal.buttons, ["取消", "仅收起标签", "关闭并结束"]);

    // Click 「仅收起标签」 -> closes tab, ZERO terminal.kill calls, agent remains alive in liveStore!
    await cdp.evalJson(`document.querySelector('[data-testid="tab-close-hide-only"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') === null`);
    assert.deepEqual(await cdp.evalJson<string[]>(`window.__tabGuardHarness.getKillCalls()`), []);
    assert.equal(
      (await cdp.evalJson<string[]>(`window.__tabGuardHarness.getTabIds()`)).includes("a:h1/hc:idle-1"),
      false,
    );
    assert.equal(
      (await cdp.evalJson<string[]>(`window.__tabGuardHarness.getLiveAgentKeys()`)).includes("h1/hc:idle-1"),
      true,
    );

    // 2. Middle-click on LIVE DONE Agent -> MUST open modal; click 「关闭并结束」 -> EXACTLY 1 terminal.kill!
    await cdp.evalJson(`(() => {
      const tab = Array.from(document.querySelectorAll('.v3-tab')).find((el) => (el.textContent || '').includes('Codex Done'));
      tab?.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
    })()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') !== null`);
    modal = await readModalState();
    assert.match(modal.subtitle, /当前会话仍在后台存活/);
    assert.deepEqual(modal.buttons, ["取消", "仅收起标签", "关闭并结束"]);

    await cdp.evalJson(`document.querySelector('[data-testid="tab-close-kill"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') === null`);
    assert.deepEqual(await cdp.evalJson<string[]>(`window.__tabGuardHarness.getKillCalls()`), ["h1/hc:done-1"]);
    assert.equal(
      (await cdp.evalJson<string[]>(`window.__tabGuardHarness.getTabIds()`)).includes("a:h1/hc:done-1"),
      false,
    );

    // 3. Cmd+W / Ctrl+W on working & blocked live Agents -> modal opens with accurate status copy
    // Dispatch real DOM window keydown inside Chrome so Linux Chrome browser chrome never intercepts Ctrl+W and closes the CDP tab!
    const dispatchPageShortcut = async (
      key: string,
      code: string,
      opts: { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean },
    ) => {
      await cdp.evalJson(`(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", {
          key: ${JSON.stringify(key)},
          code: ${JSON.stringify(code)},
          metaKey: ${Boolean(opts.metaKey)},
          ctrlKey: ${Boolean(opts.ctrlKey)},
          altKey: ${Boolean(opts.altKey)},
          shiftKey: ${Boolean(opts.shiftKey)},
          bubbles: true,
          cancelable: true,
        }));
      })()`);
    };
    const isMacPage = await cdp.evalJson<boolean>(
      `Boolean(/mac/i.test(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent) && !/iphone|ipad|ipod|android/i.test(navigator.userAgent))`,
    );
    const closeTabCombo = isMacPage ? { metaKey: true } : { ctrlKey: true };
    const closeWholeTabCombo = isMacPage ? { metaKey: true, shiftKey: true } : { ctrlKey: true, altKey: true };

    await cdp.evalJson(`window.__tabGuardHarness.selectTab('a:h1/hc:work-1')`);
    await dispatchPageShortcut("w", "KeyW", closeTabCombo);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') !== null`);
    modal = await readModalState();
    assert.match(modal.title + modal.subtitle, /正在运行/);
    await cdp.evalJson(`document.querySelector('[data-testid="tab-close-cancel"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') === null`);

    await cdp.evalJson(`window.__tabGuardHarness.selectTab('a:h1/hc:block-1')`);
    await dispatchPageShortcut("w", "KeyW", closeTabCombo);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') !== null`);
    modal = await readModalState();
    assert.match(modal.title + modal.subtitle, /正在等待确认/);
    await cdp.evalJson(`document.querySelector('[data-testid="tab-close-cancel"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') === null`);

    // 4. Direct 1-click close (0 modal): idle bare shell, exitedToShell idle, uniflo history, clean file, shared pane
    for (const [ariaLabel, tabId] of [
      ["关闭 Idle Shell", "a:h1/hc:shell-idle"],
      ["关闭 Exited Shell", "a:h1/hc:exited-idle"],
      ["关闭 History Session", "a:h1/uniflo:hist-1"],
      ["关闭 README.md", "f:h1/hc:idle-1:README.md"],
    ] as const) {
      await cdp.evalJson(`document.querySelector('.v3-tab-x[aria-label="${ariaLabel}"]')?.click()`);
      await cdp.waitFor(`!window.__tabGuardHarness.getTabIds().includes(${JSON.stringify(tabId)})`);
      assert.equal((await readModalState()).open, false, `${ariaLabel} must close directly without modal`);
    }
    // Verify uniflo history NEVER triggered terminal.kill
    const killsAfterDirect = await cdp.evalJson<string[]>(`window.__tabGuardHarness.getKillCalls()`);
    assert.equal(killsAfterDirect.includes("h1/uniflo:hist-1"), false);

    // Busy bare shell MUST confirm
    await cdp.evalJson(`document.querySelector('.v3-tab-x[aria-label="关闭 Busy Shell"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') !== null`);
    modal = await readModalState();
    assert.match(modal.title + modal.subtitle, /正在运行/);
    await cdp.evalJson(`document.querySelector('[data-testid="tab-close-cancel"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') === null`);

    // Shared live Agent in 2 panes: closing 1 pane closes directly (0 modal, 0 kill); closing remaining pane confirms!
    await cdp.evalJson(`window.__tabGuardHarness.selectTab('a:h1/hc:shared-1'); window.__tabGuardHarness.closeActivePane();`);
    assert.equal((await readModalState()).open, false, "Closing 1 pane of duplicated live agent must close directly");
    assert.equal(
      (await cdp.evalJson<string[]>(`window.__tabGuardHarness.getKillCalls()`)).includes("h1/hc:shared-1"),
      false,
    );
    await cdp.evalJson(`window.__tabGuardHarness.closeActivePane()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') !== null`);
    modal = await readModalState();
    assert.match(modal.subtitle, /当前会话仍在后台存活/);
    await cdp.evalJson(`document.querySelector('[data-testid="tab-close-cancel"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') === null`);

    // 5. Right-click context menu: 「关闭其他」 / 「关闭右侧」 / 「关闭全部」 / 「仅从标签栏收起」
    const openContextMenuForTab = async (labelSubstr: string) => {
      await cdp.evalJson(`(() => {
        const tab = Array.from(document.querySelectorAll('.v3-tab')).find((el) => (el.textContent || '').includes(${JSON.stringify(labelSubstr)}));
        const r = tab.getBoundingClientRect();
        tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 }));
      })()`);
      await cdp.waitFor(`document.querySelector('.v3-popup[role="menu"]') !== null`);
    };

    const clickMenuItem = async (exactLabel: string) => {
      await cdp.evalJson(`(() => {
        const btn = Array.from(document.querySelectorAll('.v3-popup [role="menuitem"]')).find((el) => (el.textContent || '').trim() === ${JSON.stringify(exactLabel)});
        btn?.click();
      })()`);
    };

    await openContextMenuForTab("Claude Working");
    const menuItems = await cdp.evalJson<string[]>(
      `Array.from(document.querySelectorAll('.v3-popup [role="menuitem"]')).map((el) => (el.textContent || '').trim())`,
    );
    assert.ok(menuItems.some((m) => m.includes("关闭其他")));
    assert.ok(menuItems.some((m) => m.includes("关闭右侧")));
    assert.ok(menuItems.some((m) => m.includes("关闭全部")));
    assert.ok(menuItems.some((m) => m.includes("仅从标签栏收起")));

    // Click 「关闭全部」 -> confirms across all live agents + dirty file
    await clickMenuItem("关闭全部");
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') !== null`);
    modal = await readModalState();
    assert.match(modal.title, /存活会话.*未保存文件/);
    assert.match(modal.subtitle, /draft\.ts/);
    assert.deepEqual(modal.buttons, ["取消", "保存文件并收起", "仅收起标签", "关闭并结束"]);

    // 6. Light & Dark Theme + Wide (1280x800) & Narrow (420x720) 0-clipping & 0-occlusion hit-test on mixed 4-button modal
    const assertModalGeometryClean = async (label: string) => {
      for (const theme of ["light", "dark"] as const) {
        await cdp.evalJson(`window.__tabGuardHarness.setTheme('${theme}')`);
        for (const [w, h] of [[1280, 800], [420, 720]] as const) {
          await cdp.setViewport(w, h);
          await cdp.evalJson(`(async () => {
            const dlg = document.querySelector('.pk-dialog.tab-close-confirm-modal');
            const anims = dlg && typeof dlg.getAnimations === 'function' ? dlg.getAnimations({ subtree: true }) : [];
            const finiteAnims = anims.filter((a) => {
              const timing = a.effect && typeof a.effect.getComputedTiming === 'function' ? a.effect.getComputedTiming() : null;
              return timing && Number.isFinite(timing.endTime);
            });
            if (finiteAnims.length > 0) {
              await Promise.race([
                Promise.allSettled(finiteAnims.map((a) => a.finished)),
                new Promise((r) => setTimeout(r, 250)),
              ]);
            }
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            return true;
          })()`);
          const geo = await cdp.evalJson<{
            modalClipped: boolean;
            clipped: string[];
            occluded: string[];
            overlaps: string[];
          }>(`(() => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const dlg = document.querySelector('.pk-dialog.tab-close-confirm-modal');
            if (!dlg) return { modalClipped: true, clipped: ['missing'], occluded: [], overlaps: [] };
            const dr = dlg.getBoundingClientRect();
            const modalClipped = dr.left < -0.5 || dr.top < -0.5 || dr.right > vw + 0.5 || dr.bottom > vh + 0.5;
            const clipped = [];
            const occluded = [];
            const overlaps = [];
            const btns = Array.from(dlg.querySelectorAll('button'));
            const rects = [];
            for (const btn of btns) {
              const r = btn.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              const name = (btn.textContent || btn.getAttribute('aria-label') || 'btn').trim();
              rects.push({ name, r });
              if (
                r.left < -0.5 ||
                r.top < -0.5 ||
                r.right > vw + 0.5 ||
                r.bottom > vh + 0.5 ||
                r.left < dr.left - 0.5 ||
                r.right > dr.right + 0.5 ||
                r.top < dr.top - 0.5 ||
                r.bottom > dr.bottom + 0.5
              ) {
                clipped.push(name);
                continue;
              }
              const cx = Math.min(vw - 1, Math.max(1, r.left + r.width / 2));
              const cy = Math.min(vh - 1, Math.max(1, r.top + r.height / 2));
              const hit = document.elementFromPoint(cx, cy);
              if (!hit || (hit !== btn && !btn.contains(hit))) {
                occluded.push(name);
              }
            }
            for (let i = 0; i < rects.length; i += 1) {
              for (let j = i + 1; j < rects.length; j += 1) {
                const a = rects[i].r;
                const b = rects[j].r;
                if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) {
                  overlaps.push(rects[i].name + '<->' + rects[j].name);
                }
              }
            }
            return { modalClipped, clipped, occluded, overlaps };
          })()`);
          assert.equal(geo.modalClipped, false, `[${label}] Modal clipped in ${theme} @ ${w}x${h}`);
          assert.deepEqual(geo.clipped, [], `[${label}] Clipped buttons in ${theme} @ ${w}x${h}`);
          assert.deepEqual(geo.occluded, [], `[${label}] Occluded buttons in ${theme} @ ${w}x${h}`);
          assert.deepEqual(geo.overlaps, [], `[${label}] Overlapping buttons in ${theme} @ ${w}x${h}`);
        }
      }
      await cdp.evalJson(`window.__tabGuardHarness.setTheme('light')`);
      await cdp.setViewport(1280, 800);
    };

    await assertModalGeometryClean("mixed-4-button");
    await cdp.evalJson(`document.querySelector('[data-testid="tab-close-cancel"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') === null`);

    // Right-click 「关闭其他」 & 「关闭右侧」 both trigger confirm modal when live agents / dirty files exist
    await openContextMenuForTab("Claude Working");
    await clickMenuItem("关闭其他");
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') !== null`);
    modal = await readModalState();
    assert.match(modal.title, /存活会话.*未保存文件/);
    await cdp.evalJson(`document.querySelector('[data-testid="tab-close-cancel"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') === null`);

    await openContextMenuForTab("Claude Working");
    await clickMenuItem("关闭右侧");
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') !== null`);
    modal = await readModalState();
    assert.match(modal.title, /存活会话.*未保存文件/);
    await cdp.evalJson(`document.querySelector('[data-testid="tab-close-cancel"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') === null`);

    // Right-click 「仅从标签栏收起」 on Claude Blocked -> 0 modal, tab removed, 0 terminal.kill, agent remains alive!
    await openContextMenuForTab("Claude Blocked");
    await clickMenuItem("仅从标签栏收起");
    await cdp.waitFor(`!window.__tabGuardHarness.getTabIds().includes('a:h1/hc:block-1')`);
    assert.equal((await readModalState()).open, false);
    assert.equal(
      (await cdp.evalJson<string[]>(`window.__tabGuardHarness.getKillCalls()`)).includes("h1/hc:block-1"),
      false,
      "仅从标签栏收起 must NEVER call terminal.kill",
    );
    assert.equal(
      (await cdp.evalJson<string[]>(`window.__tabGuardHarness.getLiveAgentKeys()`)).includes("h1/hc:block-1"),
      true,
    );

    // 7. Cmd+Shift+W / Ctrl+Alt+W on mixed split tab [Split Agent | draft.ts] -> click 「保存文件并收起」 saves draft & 0 terminal.kill!
    await cdp.evalJson(`window.__tabGuardHarness.selectTab('a:h1/hc:split-mix')`);
    await dispatchPageShortcut("w", "KeyW", closeWholeTabCombo);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') !== null`);
    modal = await readModalState();
    assert.match(modal.title, /1 个存活会话.*1 个未保存文件/);
    await cdp.evalJson(`document.querySelector('[data-testid="tab-close-save-and-hide"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') === null`);
    assert.equal(await cdp.evalJson<number>(`window.__tabGuardHarness.getDirtySaveCalls()`), 1);
    assert.equal(
      (await cdp.evalJson<string[]>(`window.__tabGuardHarness.getKillCalls()`)).includes("h1/hc:split-mix"),
      false,
      "保存文件并收起 must NOT kill the live agent",
    );

    // 8. Reseed and test BOTH split-pane guards on [Split Agent | draft.ts]:
    // 8a. Focused dirty-file pane -> shows dirty-file guard (`取消` / `放弃并关闭` / `保存并关闭`)
    await cdp.evalJson(`window.__tabGuardHarness.reseed(); window.__tabGuardHarness.selectTab('a:h1/hc:split-mix'); window.__tabGuardHarness.focusPaneByKind('a:h1/hc:split-mix', 'file'); window.__tabGuardHarness.closeActivePane();`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') !== null`);
    modal = await readModalState();
    assert.deepEqual(modal.buttons, ["取消", "放弃并关闭", "保存并关闭"]);
    await cdp.evalJson(`document.querySelector('[data-testid="tab-close-cancel"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') === null`);

    // 8b. Focused live-agent pane -> shows agent split guard (`取消` / `仅收起分屏` / `关闭并结束`) -> `仅收起分屏` keeps sibling dirty file open with 0 kill!
    await cdp.evalJson(`window.__tabGuardHarness.focusPaneByKind('a:h1/hc:split-mix', 'agent'); window.__tabGuardHarness.closeActivePane();`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') !== null`);
    modal = await readModalState();
    assert.deepEqual(modal.buttons, ["取消", "仅收起分屏", "关闭并结束"]);
    await cdp.evalJson(`document.querySelector('[data-testid="tab-close-hide-only"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') === null`);
    assert.equal(
      (await cdp.evalJson<string[]>(`window.__tabGuardHarness.getTabIds()`)).includes("a:h1/hc:split-mix"),
      true,
      "Closing only the live-agent pane inside split tab must keep sibling dirty file pane open",
    );
    assert.deepEqual(await cdp.evalJson<string[]>(`window.__tabGuardHarness.getKillCalls()`), []);

    // Standard 3-button modal Light+Dark geometry check
    await cdp.evalJson(`document.querySelector('.v3-tab-x[aria-label="关闭 Claude Working"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') !== null`);
    await assertModalGeometryClean("standard-3-button");
    await cdp.evalJson(`document.querySelector('[data-testid="tab-close-cancel"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.pk-dialog.tab-close-confirm-modal') === null`);

    assert.deepEqual(cdp.pageErrors, [], `Zero uncaught page errors: ${cdp.pageErrors.join("; ")}`);
    assert.deepEqual(cdp.consoleErrors, [], `Zero console errors: ${cdp.consoleErrors.join("; ")}`);
  });
});
