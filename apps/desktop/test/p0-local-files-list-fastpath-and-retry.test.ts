/**
 * Permanent P0 Regression & Real Headless Chrome Acceptance Suite (`TICK-B6-6`):
 *  1. Verifies `fetchFileTreeListing` & `createFileTreeLoadController` contracts inside real Vite
 *     runtime: local host (`isTauri && deviceId === localHostId && cwd && !mock`) calls
 *     `native.localListFiles` directly (0 `rpcCall("files.list")`), unsupported error falls back
 *     to RPC, genuine `forbidden`/`not_found` propagates without fallback, mock mode skips native,
 *     and remote host routes directly to `rpcCall("files.list")`.
 *  2. Mounts the real `<FileTree />` React component in real Headless Chrome (with real `app.css`
 *     and a real loopback WebSocket Relay) across Light + Dark themes and verifies:
 *     - Local agent invokes Tauri `local_list_files` and renders entries with `0` `files.list` RPCs;
 *     - Unsupported native command falls back cleanly to `files.list` RPC;
 *     - Remote agent uses `files.list` RPC (`0` `local_list_files` calls);
 *     - Remote cold timeout shows clear Chinese error + visible, unclipped, unoccluded「重新加载」
 *       button (`elementFromPoint` hit-test passes) instead of sticking on blank「读取中…」, and
 *       recovers cleanly on real click;
 *     - Remote refresh timeout after SWR cache is loaded preserves existing cached file rows while
 *       showing an inline non-blocking error +「重新加载」button, and updates cleanly on retry;
 *     - Zero uncaught page errors and zero console errors.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import { PROTOCOL_VERSION, type Agent, type Device, type RpcResult } from "@herdr-pocket/protocol";
import {
  HeadlessCdpSession,
  findHeadlessChromeBinary,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const HARNESS_HTML_PATH = "/__test_file_tree_harness.html";
const HARNESS_MODULE_ID = "/__test_file_tree_harness.tsx";
const HARNESS_RESOLVED_ID = path.join(DESKTOP_ROOT, "__test_file_tree_harness.tsx");

interface RecordedRpc {
  to: string;
  method: string;
  params: Record<string, unknown>;
}

type RemoteListResponse =
  | { ok: true; result: RpcResult<"files.list"> }
  | { ok: false; code: string; message: string };

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  if (len < 126) {
    return Buffer.concat([Buffer.from([0x81, len]), payload]);
  }
  if (len < 65536) {
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x81;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
    return Buffer.concat([hdr, payload]);
  }
  const hdr = Buffer.alloc(10);
  hdr[0] = 0x81;
  hdr[1] = 127;
  hdr.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([hdr, payload]);
}

function attachWsDecoder(
  socket: import("node:net").Socket,
  onMessage: (text: string) => void,
): void {
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0]!;
      const b1 = buf[1]!;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const need = offset + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      let payload = buf.subarray(offset + (masked ? 4 : 0), need);
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        const unmasked = Buffer.alloc(len);
        for (let i = 0; i < len; i += 1) {
          unmasked[i] = payload[i]! ^ mask[i % 4]!;
        }
        payload = unmasked;
      }
      buf = buf.subarray(need);
      if (opcode === 0x08) {
        socket.end();
        return;
      }
      if (opcode === 0x09) {
        // Pong
        socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
        continue;
      }
      if (opcode === 0x01) {
        onMessage(payload.toString("utf8"));
      }
    }
  });
}

async function startLoopbackRelay(
  devices: Device[],
  agents: Agent[],
): Promise<{
  baseUrl: string;
  recordedRpcs: RecordedRpc[];
  queueResponse: (resp: RemoteListResponse) => void;
  close: () => Promise<void>;
}> {
  const recordedRpcs: RecordedRpc[] = [];
  const responseQueue: RemoteListResponse[] = [];
  const sockets = new Set<import("node:net").Socket>();

  const server = http.createServer((req, res) => {
    const cors = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
      "access-control-allow-headers": "authorization,content-type",
      "content-type": "application/json",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors).end();
      return;
    }
    const url = req.url ?? "/";
    if (url.startsWith("/v1/assistant/thread")) {
      res.writeHead(200, cors).end(JSON.stringify({ thread: [], active: null }));
      return;
    }
    if (url.startsWith("/v1/assistant/settings")) {
      res.writeHead(200, cors).end(JSON.stringify({ settings: {} }));
      return;
    }
    if (url.startsWith("/v1/tasks")) {
      res.writeHead(200, cors).end(JSON.stringify({ tasks: [], version: 1 }));
      return;
    }
    res.writeHead(200, cors).end(JSON.stringify({ ok: true }));
  });

  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    const reqUrl = req.url ?? "";
    const sendFrame = (obj: unknown) => {
      if (!socket.destroyed) socket.write(encodeWsTextFrame(JSON.stringify(obj)));
    };

    attachWsDecoder(socket, (text) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      if (frame.type === "ping") {
        sendFrame({ type: "pong", t: frame.t });
        return;
      }
      if (!reqUrl.includes("/v1/ws")) return;
      if (frame.type === "hello") {
        sendFrame({
          type: "welcome",
          version: PROTOCOL_VERSION,
          serverVersion: "0.3.46-beta.6",
          device: {
            id: "viewer-test",
            name: "Desktop Test",
            kind: "viewer",
            platform: "macos",
            online: true,
            createdAt: 1,
            lastSeenAt: 1,
          },
          seq: 1,
        });
        sendFrame({
          type: "snapshot",
          seq: 2,
          devices,
          agents,
        });
        return;
      }
      if (frame.type === "rpc") {
        const id = String(frame.id ?? "");
        const to = String(frame.to ?? "");
        const method = String(frame.method ?? "");
        const params = (frame.params ?? {}) as Record<string, unknown>;
        recordedRpcs.push({ to, method, params });

        if (method === "files.list") {
          const next = responseQueue.shift();
          if (!next) {
            sendFrame({
              type: "rpc_result",
              id,
              error: { code: "timeout", message: "电脑久久没有响应" },
            });
            return;
          }
          if (next.ok) {
            sendFrame({ type: "rpc_result", id, result: next.result });
          } else {
            sendFrame({
              type: "rpc_result",
              id,
              error: { code: next.code, message: next.message },
            });
          }
          return;
        }
        if (method === "spaces.list") {
          sendFrame({ type: "rpc_result", id, result: { spaces: [], launchers: [] } });
          return;
        }
        sendFrame({ type: "rpc_result", id, result: {} });
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    recordedRpcs,
    queueResponse: (resp) => {
      responseQueue.push(resp);
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function createHarnessPlugin(): Plugin {
  const virtualSource = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/app.css";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import {
  FileTree,
  createFileTreeLoadController,
  createFileTreeSwrCache,
  fetchFileTreeListing,
} from "/src/views/WorkbenchView.tsx";
import { startRelayLink, stopRelayLink, RelayError } from "/src/lib/relay.ts";
import { localHostIdStore } from "/src/lib/fonts.ts";
import { liveStore, settingsStore } from "/src/lib/store.ts";

const w = window as any;

w.__TEST_API__ = {
  connect(serverUrl: string, localHostId: string) {
    localHostIdStore.set(localHostId);
    settingsStore.set({
      ...settingsStore.get(),
      server: serverUrl,
      token: "test-token-b6-6",
      deviceId: "viewer-test",
    });
    startRelayLink(serverUrl, "test-token-b6-6");
  },
  disconnect() {
    stopRelayLink();
  },
  async waitOnline(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (liveStore.get().link === "online") return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  },
  async runUnitMatrix() {
    const calls: string[] = [];
    const sampleListing = (root: string, name: string) => ({
      root,
      path: "",
      entries: [{ name, path: name, kind: "file" as const, size: 12 }],
      truncated: false,
    });

    // 1. Local Tauri host uses native.localListFiles -> 0 rpc calls
    let rpcCount = 0;
    let nativeCount = 0;
    const localRes = await fetchFileTreeListing(
      "host-local-mac",
      "/workspace/local-app",
      { agent: "host-local-mac/hc:t1", path: "", hidden: false, all: false },
      {
        isTauri: () => true,
        isMockMode: () => false,
        getLocalHostId: () => "host-local-mac",
        localListFiles: async (p) => {
          nativeCount += 1;
          calls.push("native:" + p.cwd);
          return sampleListing(p.cwd, "local-fast.ts");
        },
        rpcListFiles: async () => {
          rpcCount += 1;
          throw new Error("rpc must not be called on local fast path");
        },
      },
    );

    // 2. Native unsupported error falls back cleanly to RPC
    let fallbackRpcCount = 0;
    const fallbackRes = await fetchFileTreeListing(
      "host-local-mac",
      "/workspace/local-app",
      { agent: "host-local-mac/hc:t1", path: "", hidden: false, all: false },
      {
        isTauri: () => true,
        isMockMode: () => false,
        getLocalHostId: () => "host-local-mac",
        localListFiles: async () => {
          const e = new Error("Command local_list_files not found") as Error & { code?: string };
          e.code = "unsupported";
          throw e;
        },
        rpcListFiles: async () => {
          fallbackRpcCount += 1;
          return sampleListing("/workspace/local-app", "rpc-fallback.ts");
        },
      },
    );

    // 3. Genuine forbidden error does NOT fall back to RPC
    let forbiddenRpcCount = 0;
    let forbiddenCaughtCode = "";
    try {
      await fetchFileTreeListing(
        "host-local-mac",
        "/workspace/local-app",
        { agent: "host-local-mac/hc:t1", path: "../secret", hidden: false, all: false },
        {
          isTauri: () => true,
          isMockMode: () => false,
          getLocalHostId: () => "host-local-mac",
          localListFiles: async () => {
            const e = new Error("不能看工作目录以外的文件") as Error & { code?: string };
            e.code = "forbidden";
            throw e;
          },
          rpcListFiles: async () => {
            forbiddenRpcCount += 1;
            return sampleListing("/workspace/local-app", "unexpected.ts");
          },
        },
      );
    } catch (e: any) {
      forbiddenCaughtCode = e?.code ?? "";
    }

    // 4. Remote host skips native completely (0 native calls)
    let remoteNativeCount = 0;
    let remoteRpcCount = 0;
    const remoteRes = await fetchFileTreeListing(
      "host-remote-linux",
      "/workspace/remote-app",
      { agent: "host-remote-linux/hc:r1", path: "", hidden: false, all: false },
      {
        isTauri: () => true,
        isMockMode: () => false,
        getLocalHostId: () => "host-local-mac",
        localListFiles: async () => {
          remoteNativeCount += 1;
          return sampleListing("/workspace/remote-app", "wrong.ts");
        },
        rpcListFiles: async () => {
          remoteRpcCount += 1;
          return sampleListing("/workspace/remote-app", "remote-ok.ts");
        },
      },
    );

    // 5. Mock mode skips native completely
    let mockNativeCount = 0;
    let mockRpcCount = 0;
    await fetchFileTreeListing(
      "host-local-mac",
      "/workspace/local-app",
      { agent: "host-local-mac/hc:t1", path: "", hidden: false, all: false },
      {
        isTauri: () => true,
        isMockMode: () => true,
        getLocalHostId: () => "host-local-mac",
        localListFiles: async () => {
          mockNativeCount += 1;
          return null;
        },
        rpcListFiles: async () => {
          mockRpcCount += 1;
          return sampleListing("/workspace/local-app", "mock.ts");
        },
      },
    );

    // 6. Controller preserves SWR cached listing across transient timeout and clears on retry
    const swr = createFileTreeSwrCache();
    let step = 0;
    const remoteAgent = {
      key: "host-remote-linux/hc:r1",
      deviceId: "host-remote-linux",
      source: "hc" as const,
      localId: "r1",
      harness: "claude-code",
      cwd: "/workspace/remote-app",
      status: "idle" as const,
      isShell: false,
      updatedAt: Date.now(),
    };
    const ctrl = createFileTreeLoadController(remoteAgent, false, false, {
      swrCache: swr,
      callFilesList: async () => {
        step += 1;
        if (step === 1) return sampleListing("/workspace/remote-app", "cached-v1.ts");
        if (step === 2) throw new RelayError("timeout", "电脑久久没有响应");
        return sampleListing("/workspace/remote-app", "recovered-v2.ts");
      },
      onStateChange: () => {},
    });
    ctrl.activate();
    ctrl.syncTarget(remoteAgent, false, false);
    await new Promise((r) => setTimeout(r, 10));
    const afterLoad1 = ctrl.getState();
    await ctrl.load("", { silent: true });
    const afterTimeout = ctrl.getState();
    await ctrl.load("", { silent: true });
    const afterRecover = ctrl.getState();
    ctrl.deactivate();

    return {
      localName: localRes.entries[0]?.name,
      nativeCount,
      rpcCount,
      fallbackName: fallbackRes.entries[0]?.name,
      fallbackRpcCount,
      forbiddenCaughtCode,
      forbiddenRpcCount,
      remoteName: remoteRes.entries[0]?.name,
      remoteNativeCount,
      remoteRpcCount,
      mockNativeCount,
      mockRpcCount,
      swrFirst: (afterLoad1.lists[""] as any)?.entries?.[0]?.name,
      swrKeptOnTimeout: (afterTimeout.lists[""] as any)?.entries?.[0]?.name,
      swrRefreshErr: afterTimeout.refreshErrors?.[""] ?? null,
      swrRecovered: (afterRecover.lists[""] as any)?.entries?.[0]?.name,
      swrClearedErr: afterRecover.refreshErrors?.[""] ?? null,
    };
  },
};

function Harness() {
  const [agent, setAgent] = useState<any>(null);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  w.__setHarnessAgent = (next: any) => setAgent(next);
  w.__setHarnessTheme = (next: "light" | "dark") => setTheme(next);
  return (
    <ToastProvider>
      <div
        data-theme={theme}
        style={{
          width: 360,
          minHeight: 520,
          padding: 12,
          boxSizing: "border-box",
          background: theme === "dark" ? "#16121b" : "#fff7fa",
          color: theme === "dark" ? "#f5eef7" : "#241926",
        }}
      >
        {agent ? <FileTree agent={agent} onOpen={() => {}} /> : <div id="idle">idle</div>}
      </div>
    </ToastProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
w.__HARNESS_MOUNTED__ = true;
`;

  return {
    name: "pocket-file-tree-harness",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === HARNESS_HTML_PATH) {
          res.statusCode = 200;
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.end(
            `<!doctype html><html><head><meta charset="utf-8" /></head><body><div id="root"></div><script type="module" src="${HARNESS_MODULE_ID}"></script></body></html>`,
          );
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === HARNESS_MODULE_ID) return HARNESS_RESOLVED_ID;
      return null;
    },
    load(id) {
      if (id === HARNESS_RESOLVED_ID) return virtualSource;
      return null;
    },
  };
}

describe("TICK-B6-6 Desktop: local_list_files fast path + remote timeout retry & SWR preservation (Real Vite + Chrome)", () => {
  test("verifies local fast path (0 files.list RPC), remote RPC path, timeout retry UX & SWR retention across Light + Dark themes", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No headless Chromium binary found in environment");
      return;
    }

    const localHostId = "host-local-mac";
    const remoteHostId = "host-remote-linux";
    const localAgent: Agent = {
      key: `${localHostId}/hc:t1`,
      deviceId: localHostId,
      source: "hc",
      localId: "t1",
      harness: "claude-code",
      title: "Local Agent",
      cwd: "/workspace/local-app",
      status: "idle",
      isShell: false,
      updatedAt: 1_700_000_000_000,
    };
    const remoteAgent: Agent = {
      key: `${remoteHostId}/hc:r1`,
      deviceId: remoteHostId,
      source: "hc",
      localId: "r1",
      harness: "claude-code",
      title: "Remote Agent",
      cwd: "/workspace/remote-app",
      status: "idle",
      isShell: false,
      updatedAt: 1_700_000_000_000,
    };
    const devices: Device[] = [
      {
        id: localHostId,
        name: "Local Mac",
        kind: "host",
        platform: "macos",
        online: true,
        createdAt: 1,
        lastSeenAt: 1,
      },
      {
        id: remoteHostId,
        name: "Remote Linux",
        kind: "host",
        platform: "linux",
        online: true,
        createdAt: 1,
        lastSeenAt: 1,
      },
    ];

    const relay = await startLoopbackRelay(devices, [localAgent, remoteAgent]);
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-filetree-"));
    const vitePort = await reserveLoopbackPort();
    let viteServer: ViteDevServer | null = null;
    let cdp: HeadlessCdpSession | null = null;

    try {
      viteServer = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir: viteCacheDir,
        server: { host: "127.0.0.1", port: vitePort, strictPort: true, hmr: false },
        logLevel: "silent",
        plugins: [createHarnessPlugin()],
      });
      await viteServer.listen();

      cdp = await HeadlessCdpSession.launch(chromeBin);
      await cdp.setViewport(1024, 720);

      // Stub Tauri IPC before page scripts run so `isTauri()` is true and `local_list_files` is captured.
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `
          window.__POCKET_LOCAL_HOST_ID__ = ${JSON.stringify(localHostId)};
          window.__TAURI_CALLS__ = [];
          window.__TAURI_LOCAL_LIST_MODE__ = "ok";
          window.__TAURI_INTERNALS__ = {
            invoke: async (cmd, args) => {
              window.__TAURI_CALLS__.push({ cmd, args });
              if (cmd === "local_host_device_id") return ${JSON.stringify(localHostId)};
              if (cmd === "config_load") return { path: "/tmp/config.json", exists: false, raw: {} };
              if (cmd === "local_list_files") {
                if (window.__TAURI_LOCAL_LIST_MODE__ === "unsupported") {
                  throw "Command local_list_files not found";
                }
                return {
                  root: args.cwd,
                  path: args.path || "",
                  entries: [
                    { name: "src", path: "src", kind: "dir" },
                    { name: "README.md", path: "README.md", kind: "file", size: 42 },
                  ],
                  truncated: false,
                };
              }
              return null;
            },
            transformCallback: () => 0,
            convertFileSrc: (p) => p,
          };
        `,
      });

      await cdp.goto(`http://127.0.0.1:${vitePort}${HARNESS_HTML_PATH}`);
      await cdp.waitFor("Boolean(window.__HARNESS_MOUNTED__ && window.__TEST_API__)");

      // 1. Run exported fetchFileTreeListing + FileTreeLoadController contract matrix inside Vite runtime
      const matrix = (await cdp.evalJson("window.__TEST_API__.runUnitMatrix()")) as {
        localName: string;
        nativeCount: number;
        rpcCount: number;
        fallbackName: string;
        fallbackRpcCount: number;
        forbiddenCaughtCode: string;
        forbiddenRpcCount: number;
        remoteName: string;
        remoteNativeCount: number;
        remoteRpcCount: number;
        mockNativeCount: number;
        mockRpcCount: number;
        swrFirst: string;
        swrKeptOnTimeout: string;
        swrRefreshErr: string | null;
        swrRecovered: string;
        swrClearedErr: string | null;
      };

      assert.equal(matrix.localName, "local-fast.ts");
      assert.equal(matrix.nativeCount, 1);
      assert.equal(matrix.rpcCount, 0, "local fast path must make 0 rpcCall('files.list')");
      assert.equal(matrix.fallbackName, "rpc-fallback.ts");
      assert.equal(matrix.fallbackRpcCount, 1);
      assert.equal(matrix.forbiddenCaughtCode, "forbidden");
      assert.equal(matrix.forbiddenRpcCount, 0, "forbidden native error must not fall back to RPC");
      assert.equal(matrix.remoteName, "remote-ok.ts");
      assert.equal(matrix.remoteNativeCount, 0, "remote host must make 0 localListFiles calls");
      assert.equal(matrix.remoteRpcCount, 1);
      assert.equal(matrix.mockNativeCount, 0, "mock mode must make 0 localListFiles calls");
      assert.equal(matrix.mockRpcCount, 1);
      assert.equal(matrix.swrFirst, "cached-v1.ts");
      assert.equal(matrix.swrKeptOnTimeout, "cached-v1.ts", "SWR cached listing must survive transient timeout");
      assert.match(matrix.swrRefreshErr ?? "", /电脑久久没有响应/);
      assert.equal(matrix.swrRecovered, "recovered-v2.ts");
      assert.equal(matrix.swrClearedErr, null);

      // Connect real RelayClient to loopback WS relay
      await cdp.evalJson(`window.__TEST_API__.connect(${JSON.stringify(relay.baseUrl)}, ${JSON.stringify(localHostId)})`);
      const online = (await cdp.evalJson("window.__TEST_API__.waitOnline()")) as boolean;
      assert.equal(online, true, "loopback relay must reach online state");

      // 2. Real <FileTree /> on LOCAL agent -> calls Tauri local_list_files, 0 files.list RPCs!
      const filesListRpcCount = () => relay.recordedRpcs.filter((r) => r.method === "files.list").length;
      assert.equal(filesListRpcCount(), 0);

      await cdp.evalJson(`window.__setHarnessAgent(${JSON.stringify(localAgent)})`);
      await cdp.waitFor(`document.body.innerText.includes("README.md")`);

      const localTauriCalls = (await cdp.evalJson(
        `window.__TAURI_CALLS__.filter((c) => c.cmd === "local_list_files")`,
      )) as Array<{ cmd: string; args: Record<string, unknown> }>;
      assert.equal(localTauriCalls.length, 1, "local agent must invoke Tauri local_list_files once");
      assert.equal(localTauriCalls[0]?.args?.cwd, "/workspace/local-app");
      assert.equal(filesListRpcCount(), 0, "local agent must make strictly 0 files.list RPC calls");

      // 3. Real <FileTree /> on LOCAL agent when Tauri command is unsupported -> falls back cleanly to RPC!
      relay.queueResponse({
        ok: true,
        result: {
          root: "/workspace/local-fallback",
          path: "",
          entries: [{ name: "fallback-via-rpc.ts", path: "fallback-via-rpc.ts", kind: "file", size: 8 }],
          truncated: false,
        },
      });
      await cdp.evalJson(`window.__TAURI_LOCAL_LIST_MODE__ = "unsupported"`);
      await cdp.evalJson(
        `window.__setHarnessAgent(${JSON.stringify({ ...localAgent, cwd: "/workspace/local-fallback" })})`,
      );
      await cdp.waitFor(`document.body.innerText.includes("fallback-via-rpc.ts")`);
      assert.equal(filesListRpcCount(), 1, "unsupported native local_list_files must fall back to files.list RPC");

      // Restore native ok mode and record baseline native calls before testing remote host
      await cdp.evalJson(`window.__TAURI_LOCAL_LIST_MODE__ = "ok"`);
      const nativeCallsBeforeRemote = (await cdp.evalJson(
        `window.__TAURI_CALLS__.filter((c) => c.cmd === "local_list_files").length`,
      )) as number;

      // 4. Real <FileTree /> on REMOTE host:
      //    4a. First load times out -> shows Chinese error + visible「重新加载」button (never blank 读取中…)
      relay.queueResponse({ ok: false, code: "timeout", message: "电脑久久没有响应" });
      await cdp.evalJson(`window.__setHarnessAgent(${JSON.stringify(remoteAgent)})`);
      await cdp.waitFor(`Boolean(document.querySelector('[data-testid="file-tree-retry-btn"]'))`);

      // Verify zero native local_list_files calls for remote host
      const nativeCallsAfterRemote = (await cdp.evalJson(
        `window.__TAURI_CALLS__.filter((c) => c.cmd === "local_list_files").length`,
      )) as number;
      assert.equal(nativeCallsAfterRemote, nativeCallsBeforeRemote, "remote host must never invoke local_list_files");

      // Verify error text, zero blank 读取中…, and Light + Dark geometry + elementFromPoint hit-test!
      for (const theme of ["light", "dark"] as const) {
        await cdp.evalJson(`window.__setHarnessTheme(${JSON.stringify(theme)})`);
        await new Promise((r) => setTimeout(r, 30));
        const geom = (await cdp.evalJson(`(() => {
          const errEl = document.querySelector('[data-testid="file-tree-error"]');
          const btn = document.querySelector('[data-testid="file-tree-retry-btn"]');
          const r = btn.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const topEl = document.elementFromPoint(cx, cy);
          return {
            errText: errEl ? errEl.textContent || "" : "",
            hasLoadingText: document.body.innerText.includes("读取中…"),
            btnText: btn ? btn.textContent.trim() : "",
            inViewport: r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
            hitOk: Boolean(topEl && (topEl === btn || btn.contains(topEl))),
          };
        })()`)) as {
          errText: string;
          hasLoadingText: boolean;
          btnText: string;
          inViewport: boolean;
          hitOk: boolean;
        };
        assert.match(geom.errText, /电脑久久没有响应：那台电脑可能离线了/);
        assert.equal(geom.hasLoadingText, false, `${theme}: must not stay stuck on blank 读取中…`);
        assert.equal(geom.btnText, "重新加载");
        assert.equal(geom.inViewport, true, `${theme}: 重新加载 button must not clip outside viewport`);
        assert.equal(geom.hitOk, true, `${theme}: 重新加载 button must pass elementFromPoint hit-test`);
      }

      //    4b. Click「重新加载」-> recovers cleanly and renders remote entries!
      relay.queueResponse({
        ok: true,
        result: {
          root: "/workspace/remote-app",
          path: "",
          entries: [
            { name: "docs", path: "docs", kind: "dir" },
            { name: "alpha.ts", path: "alpha.ts", kind: "file", size: 128 },
          ],
          truncated: false,
        },
      });
      await cdp.evalJson(`document.querySelector('[data-testid="file-tree-retry-btn"]').click()`);
      await cdp.waitFor(`document.body.innerText.includes("alpha.ts")`);
      const errAfterRecovery = (await cdp.evalJson(
        `Boolean(document.querySelector('[data-testid="file-tree-error"]'))`,
      )) as boolean;
      assert.equal(errAfterRecovery, false, "error banner must clear after successful retry");

      //    4c. Trigger manual refresh while SWR cache is loaded and remote times out again ->
      //        MUST preserve existing cached rows (`alpha.ts`, `docs`) + show inline error &「重新加载」!
      relay.queueResponse({ ok: false, code: "timeout", message: "电脑久久没有响应" });
      await cdp.evalJson(`document.querySelector('button[aria-label="刷新文件与 Git 状态"]').click()`);
      await cdp.waitFor(`Boolean(document.querySelector('[data-testid="file-tree-stale-error"]'))`);

      const swrDom = (await cdp.evalJson(`(() => {
        const txt = document.body.innerText;
        const banner = document.querySelector('[data-testid="file-tree-stale-error"]');
        const btn = document.querySelector('[data-testid="file-tree-retry-btn"]');
        return {
          hasAlpha: txt.includes("alpha.ts"),
          hasDocs: txt.includes("docs"),
          hasLoading: txt.includes("读取中…"),
          staleBannerText: banner ? banner.textContent || "" : "",
          retryBtnText: btn ? btn.textContent.trim() : "",
        };
      })()`)) as {
        hasAlpha: boolean;
        hasDocs: boolean;
        hasLoading: boolean;
        staleBannerText: string;
        retryBtnText: string;
      };
      assert.equal(swrDom.hasAlpha, true, "SWR cached file alpha.ts must remain visible during refresh timeout");
      assert.equal(swrDom.hasDocs, true, "SWR cached dir docs must remain visible during refresh timeout");
      assert.equal(swrDom.hasLoading, false, "must not replace SWR cached listing with blank 读取中…");
      assert.match(swrDom.staleBannerText, /刷新失败，已保留上次列表/);
      assert.equal(swrDom.retryBtnText, "重新加载");

      //    4d. Click「重新加载」on the preserved-SWR banner -> recovers to v2 (`beta.ts`) and clears banner!
      relay.queueResponse({
        ok: true,
        result: {
          root: "/workspace/remote-app",
          path: "",
          entries: [
            { name: "docs", path: "docs", kind: "dir" },
            { name: "beta.ts", path: "beta.ts", kind: "file", size: 256 },
          ],
          truncated: false,
        },
      });
      await cdp.evalJson(`document.querySelector('[data-testid="file-tree-retry-btn"]').click()`);
      await cdp.waitFor(`document.body.innerText.includes("beta.ts")`);
      const staleBannerAfter = (await cdp.evalJson(
        `Boolean(document.querySelector('[data-testid="file-tree-stale-error"]'))`,
      )) as boolean;
      assert.equal(staleBannerAfter, false, "stale refresh error banner must clear after successful reload");

      await cdp.evalJson("window.__TEST_API__.disconnect()");
      assert.deepEqual(cdp.pageErrors, [], `Expected 0 uncaught page errors, got ${JSON.stringify(cdp.pageErrors)}`);
      assert.deepEqual(
        cdp.consoleErrors,
        [],
        `Expected 0 console errors, got ${JSON.stringify(cdp.consoleErrors)}`,
      );
    } finally {
      if (cdp) await cdp.close();
      if (viteServer) await viteServer.close();
      await relay.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true });
    }
  });
});
