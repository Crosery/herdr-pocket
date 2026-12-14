/**
 * Executable failing-first TDD regression tests for co-upgrade and release-coupling
 * bugs across `apps/hostd`, `apps/desktop`, `apps/mobile`, `apps/relay`, and
 * `scripts/detect-release-channels.mjs`.
 *
 * Every test asserts the TRUE desired co-upgrade invariant and MUST FAIL strictly
 * on assertions against unmodified production code (zero syntax/import/setup crashes).
 * Paired bug ledger: `tests/bugs/upgrade-coupling-bugs.md`.
 *
 * Run from repository root (no extra loader flags required):
 *   node --test tests/bugs/upgrade-coupling-bugs.test.ts
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createRequire, registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { WebSocket as WsType, WebSocketServer as WssType } from "ws";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PROTOCOL_URL = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;

// Self-contained module resolver so Desktop & Mobile pure TS modules load cleanly
// under plain `node --test tests/bugs/upgrade-coupling-bugs.test.ts` and
// `pnpm verify:pr -- --bugs-only` without external JSX/Vite loaders or sub-app node_modules.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTOCOL_URL, context);
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const ext of [".ts", ".tsx"]) {
        const candidate = new URL(base.href + ext);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ERR_MODULE_NOT_FOUND" && specifier === "react") {
        return { url: "herdr-upg-stub:react", shortCircuit: true };
      }
      if (code === "ERR_MODULE_NOT_FOUND" && specifier === "@tauri-apps/api/core") {
        return { url: "herdr-upg-stub:tauri-core", shortCircuit: true };
      }
      if (code === "ERR_MODULE_NOT_FOUND" && specifier === "@tauri-apps/api/event") {
        return { url: "herdr-upg-stub:tauri-event", shortCircuit: true };
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url === "herdr-upg-stub:react") {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }",
          "export function useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; }",
          "export function useEffect() {}",
          "export function useLayoutEffect() {}",
          "export function useRef(init) { return { current: init }; }",
          "export function useCallback(fn) { return fn; }",
          "export function useMemo(fn) { return fn(); }",
          "export default { useSyncExternalStore, useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo };",
        ].join("\n"),
      };
    }
    if (url === "herdr-upg-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "export async function invoke(cmd) {",
          "  if (cmd === 'local_host_device_id') return globalThis.__hpUpgTestLocalHostId ?? null;",
          "  if (cmd === 'local_direct_bootstrap') return null;",
          "  throw new Error(`stubbed tauri invoke: ${cmd}`);",
          "}",
        ].join("\n"),
      };
    }
    if (url === "herdr-upg-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; }",
      };
    }
    return nextLoad(url, context);
  },
});

const relayRequire = createRequire(new URL("../../apps/relay/package.json", import.meta.url));
const { WebSocketServer } = relayRequire("ws") as { WebSocketServer: typeof WssType };

const {
  PROTOCOL_VERSION,
  buildReleaseManifest,
} = await import("../../packages/protocol/src/index.ts");
const { Host, HOSTD_VERSION } = await import("../../apps/hostd/src/host.ts");
const { ReleaseCache } = await import("../../apps/relay/src/releases.ts");
const {
  detectReleaseChannels,
  groupMatchesPath,
} = await import("../../scripts/detect-release-channels.mjs");

const desktopRelayMod = await import("../../apps/desktop/src/lib/relay.ts");
const desktopStoreMod = await import("../../apps/desktop/src/lib/store.ts");
const desktopFontsMod = await import("../../apps/desktop/src/lib/fonts.ts");
const desktopHostUpgradeMod = await import("../../apps/desktop/src/lib/hostUpgrade.ts");
const desktopConfigMod = await import("../../apps/desktop/src/lib/config.ts");

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

async function until(check: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function buildTarGz(files: Array<{ name: string; content: string | Buffer; mode?: number }>): Buffer {
  const blocks: Buffer[] = [];
  const seenDirs = new Set<string>();

  const writeOctal = (buf: Buffer, off: number, len: number, val: number) => {
    const s = val.toString(8).padStart(len - 1, "0");
    buf.write(s, off, len - 1, "ascii");
    buf[off + len - 1] = 0;
  };

  const makeHeader = (name: string, typeflag: "0" | "5", size: number, mode: number) => {
    const h = Buffer.alloc(512, 0);
    const nameBytes = Buffer.from(name, "utf8");
    assert.ok(nameBytes.length <= 100, `tar entry path exceeds 100 bytes: ${name}`);
    nameBytes.copy(h, 0);
    writeOctal(h, 100, 8, mode);
    writeOctal(h, 108, 8, 0);
    writeOctal(h, 116, 8, 0);
    writeOctal(h, 124, 12, size);
    writeOctal(h, 136, 12, 1_700_000_000);
    h.fill(0x20, 148, 156);
    h.write(typeflag, 156, 1, "ascii");
    h.write("ustar\0", 257, 6, "ascii");
    h.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += h[i]!;
    writeOctal(h, 148, 7, sum);
    h[155] = 0x20;
    return h;
  };

  const ensureDir = (dir: string) => {
    if (!dir || dir === ".") return;
    const parts = dir.split("/").filter(Boolean);
    let acc = "";
    for (const p of parts) {
      acc += `${p}/`;
      if (seenDirs.has(acc)) continue;
      seenDirs.add(acc);
      blocks.push(makeHeader(acc, "5", 0, 0o755));
    }
  };

  for (const f of files) {
    const rel = f.name.replace(/^\/+/, "");
    const d = dirname(rel);
    if (d && d !== ".") ensureDir(d);
    const data = Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content, "utf8");
    blocks.push(makeHeader(rel, "0", data.length, f.mode ?? 0o644));
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

async function createMockRelayWs(onConnection: (ws: WsType, req: IncomingMessage) => void) {
  const wss = new WebSocketServer({ noServer: true });
  const server: Server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/logs" && req.method === "POST") {
      res.writeHead(200).end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end(JSON.stringify({ error: { code: "not_found", message: "not found" } }));
  });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      onConnection(ws, req);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    baseUrl,
    async close(): Promise<void> {
      for (const c of wss.clients) c.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function runHostdCli(
  home: string,
  args: string[],
  timeoutMs = 10_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cliPath = join(REPO_ROOT, "apps/hostd/src/cli.ts");
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ["--no-warnings", cliPath, ...args],
      {
        cwd: REPO_ROOT,
        timeout: timeoutMs,
        env: {
          ...process.env,
          HERDR_POCKET_HOME: home,
          POCKET_ADMIN_TOKEN: "",
        },
      },
      (err, stdout, stderr) => {
        const rawCode = err ? (err as { code?: number | string }).code : 0;
        resolve({
          code: typeof rawCode === "number" ? rawCode : err ? 1 : 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
    child.stdin?.end();
  });
}

describe("Co-Upgrade & Release-Coupling Bug Reproductions (Failing-First TDD)", () => {
  test("BUG-UPG-01: hostd propagates welcome.latestRelease and release_update into tools.latest.hostd", async () => {
    let relaySocket: WsType | null = null;
    const rpcReplies = new Map<string, { result?: any; error?: any }>();

    const relay = await createMockRelayWs((ws) => {
      relaySocket = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type?: string; id?: string; result?: any; error?: any };
        if (msg.type === "rpc_result" && msg.id) {
          rpcReplies.set(msg.id, { result: msg.result, error: msg.error });
        }
      });
      ws.send(
        JSON.stringify({
          type: "welcome",
          version: PROTOCOL_VERSION,
          serverVersion: "99.1.0",
          latestRelease: "99.1.0",
          device: {
            id: "host-a",
            name: "host-a",
            kind: "host",
            online: true,
            createdAt: 1,
            lastSeenAt: 1,
          },
          seq: 1,
        }),
      );
      ws.send(
        JSON.stringify({
          type: "snapshot",
          seq: 1,
          devices: [
            { id: "host-a", name: "host-a", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 },
          ],
          agents: [],
        }),
      );
    });

    const tmp = makeTempDir("hp-upg-01-");
    const host = new Host({
      config: { server: relay.baseUrl, token: "test-token", deviceId: "host-a", name: "host-a", direct: false },
      directBootstrapPath: null,
      restoreStatePath: join(tmp, "restore.json"),
      autoUpgrade: false,
      log: () => {},
    } as ConstructorParameters<typeof Host>[0] & Record<string, unknown>);
    (host as unknown as { checkUpstream: () => Promise<void> }).checkUpstream = async () => {};

    try {
      (host as unknown as { connect(): void }).connect();
      await until(() => host.connected && host.devices.has("host-a"), 4_000, "welcome + snapshot processed");

      assert.equal(
        host.tools().latest?.hostd,
        "99.1.0",
        "hostd must populate tools.latest.hostd from Relay welcome.latestRelease",
      );

      // Push a live release_update frame followed by a deterministic fence frame.
      assert.ok(relaySocket, "mock relay socket must be open");
      relaySocket!.send(
        JSON.stringify({
          type: "release_update",
          version: "99.2.0",
          ts: Date.now(),
        }),
      );
      relaySocket!.send(
        JSON.stringify({
          type: "device",
          seq: 2,
          device: { id: "host-fence", name: "host-fence", kind: "host", online: true, createdAt: 1, lastSeenAt: 2 },
        }),
      );
      await until(() => host.devices.has("host-fence"), 4_000, "release_update + fence processed");

      assert.equal(
        host.tools().latest?.hostd,
        "99.2.0",
        "hostd must update tools.latest.hostd when Relay broadcasts release_update",
      );

      // Verify host.info RPC exposes the updated tools.latest.hostd over the wire.
      relaySocket!.send(
        JSON.stringify({
          type: "rpc",
          id: "info-1",
          from: "viewer-1",
          method: "host.info",
          params: {},
        }),
      );
      await until(() => rpcReplies.has("info-1"), 4_000, "host.info rpc_result");
      const infoRes = rpcReplies.get("info-1")!;
      assert.equal(infoRes.error, undefined);
      assert.equal(
        infoRes.result?.tools?.latest?.hostd,
        "99.2.0",
        "host.info RPC must report tools.latest.hostd updated from Relay release_update",
      );
    } finally {
      host.stop();
      await relay.close();
    }
  });

  test("BUG-UPG-02: hostd managed co-upgrade triggers self-update once per target version and safely skips git checkouts", async () => {
    const tmp = makeTempDir("hp-upg-02-");

    // 1) Managed (non-git-checkout) host: triggers once per target version (deduped).
    let managedSocket: WsType | null = null;
    const managedRelay = await createMockRelayWs((ws) => {
      managedSocket = ws;
      ws.send(
        JSON.stringify({
          type: "welcome",
          version: PROTOCOL_VERSION,
          serverVersion: "99.1.0",
          latestRelease: "99.1.0",
          device: { id: "host-a", name: "host-a", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 },
          seq: 1,
        }),
      );
      ws.send(
        JSON.stringify({
          type: "snapshot",
          seq: 1,
          devices: [{ id: "host-a", name: "host-a", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 }],
          agents: [],
        }),
      );
    });

    const managedCalls: string[] = [];
    const managedHost = new Host({
      config: { server: managedRelay.baseUrl, token: "test-token", deviceId: "host-a", name: "host-a", direct: false },
      directBootstrapPath: null,
      restoreStatePath: join(tmp, "restore-managed.json"),
      autoUpgrade: true,
      isManagedInstall: () => true,
      updateHostd: async () => {
        const target = managedHost.tools().latest?.hostd ?? "unknown";
        managedCalls.push(target);
        return {
          id: "hostd",
          ok: true,
          status: "restarting",
          fromVersion: HOSTD_VERSION,
          toVersion: target,
          message: `restarting to ${target}`,
        };
      },
      log: () => {},
    } as ConstructorParameters<typeof Host>[0] & Record<string, unknown>);
    (managedHost as unknown as { checkUpstream: () => Promise<void> }).checkUpstream = async () => {};

    try {
      (managedHost as unknown as { connect(): void }).connect();
      await until(() => managedHost.connected && managedHost.devices.has("host-a"), 4_000, "managed host welcome");
      await new Promise((r) => setTimeout(r, 80));

      assert.deepEqual(
        managedCalls,
        ["99.1.0"],
        "managed hostd with co-upgrade enabled must invoke self-update hook once on newer welcome.latestRelease",
      );

      // Duplicate release_update for same version 99.1.0 must be deduplicated.
      managedSocket!.send(JSON.stringify({ type: "release_update", version: "99.1.0", ts: Date.now() }));
      managedSocket!.send(
        JSON.stringify({
          type: "device",
          seq: 2,
          device: { id: "fence-dup", name: "fence-dup", kind: "host", online: true, createdAt: 1, lastSeenAt: 2 },
        }),
      );
      await until(() => managedHost.devices.has("fence-dup"), 4_000, "duplicate release_update fence");
      await new Promise((r) => setTimeout(r, 80));

      assert.deepEqual(
        managedCalls,
        ["99.1.0"],
        "duplicate release_update for the same target version must not re-invoke hostd self-update",
      );

      // Strictly newer release_update 99.2.0 triggers exactly one new self-update.
      managedSocket!.send(JSON.stringify({ type: "release_update", version: "99.2.0", ts: Date.now() }));
      managedSocket!.send(
        JSON.stringify({
          type: "device",
          seq: 3,
          device: { id: "fence-next", name: "fence-next", kind: "host", online: true, createdAt: 1, lastSeenAt: 3 },
        }),
      );
      await until(() => managedHost.devices.has("fence-next"), 4_000, "next release_update fence");
      await new Promise((r) => setTimeout(r, 80));

      assert.deepEqual(
        managedCalls,
        ["99.1.0", "99.2.0"],
        "strictly newer release_update must invoke hostd self-update once for the new target version",
      );
    } finally {
      managedHost.stop();
      await managedRelay.close();
    }

    // 2) Git-checkout (non-managed) host: safely skips self-update with zero error loops.
    let gitSocket: WsType | null = null;
    const gitRelay = await createMockRelayWs((ws) => {
      gitSocket = ws;
      ws.send(
        JSON.stringify({
          type: "welcome",
          version: PROTOCOL_VERSION,
          serverVersion: "99.1.0",
          latestRelease: "99.1.0",
          device: { id: "host-git", name: "host-git", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 },
          seq: 1,
        }),
      );
      ws.send(
        JSON.stringify({
          type: "snapshot",
          seq: 1,
          devices: [{ id: "host-git", name: "host-git", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 }],
          agents: [],
        }),
      );
    });

    const gitCalls: string[] = [];
    const gitLogs: string[] = [];
    const gitHost = new Host({
      config: { server: gitRelay.baseUrl, token: "test-token", deviceId: "host-git", name: "host-git", direct: false },
      directBootstrapPath: null,
      restoreStatePath: join(tmp, "restore-git.json"),
      autoUpgrade: true,
      isManagedInstall: () => false,
      updateHostd: async () => {
        gitCalls.push("unexpected");
        return { id: "hostd", ok: false, status: "failed", message: "git checkout" };
      },
      log: (m) => gitLogs.push(m),
    } as ConstructorParameters<typeof Host>[0] & Record<string, unknown>);
    (gitHost as unknown as { checkUpstream: () => Promise<void> }).checkUpstream = async () => {};

    try {
      (gitHost as unknown as { connect(): void }).connect();
      await until(() => gitHost.connected && gitHost.devices.has("host-git"), 4_000, "git host welcome");
      gitSocket!.send(JSON.stringify({ type: "release_update", version: "99.2.0", ts: Date.now() }));
      gitSocket!.send(
        JSON.stringify({
          type: "device",
          seq: 2,
          device: { id: "fence-git", name: "fence-git", kind: "host", online: true, createdAt: 1, lastSeenAt: 2 },
        }),
      );
      await until(() => gitHost.devices.has("fence-git"), 4_000, "git host fence");
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(gitCalls.length, 0, "git-checkout host must skip managed self-update without invoking updateHostd");
      assert.equal(gitHost.tools().latest?.hostd, "99.2.0", "git-checkout host must still record tools.latest.hostd");
      const errorLogs = gitLogs.filter((line) => /\b(error|failed|unsupported)\b/i.test(line));
      assert.deepEqual(errorLogs, [], `git-checkout host must not emit error loops: ${errorLogs.join("; ")}`);
    } finally {
      gitHost.stop();
      await gitRelay.close();
    }
  });

  test("BUG-UPG-03: herdr-pocket update --host and --all-hosts upgrade online outdated hosts over Relay RPC without SSH", async () => {
    const rpcCalls: Array<{ to: string; method: string; params: any }> = [];
    let hostAVersion = "0.2.74";

    const currentDevices = () => [
      { id: "cli-host", name: "cli-host", kind: "host", platform: "darwin", online: true, version: "99.1.0", createdAt: 1, lastSeenAt: 1 },
      { id: "host-a-id", name: "host-a", kind: "host", platform: "darwin", online: true, version: hostAVersion, createdAt: 1, lastSeenAt: 1 },
      { id: "host-b-id", name: "host-b", kind: "host", platform: "linux", online: true, version: "99.1.0", createdAt: 1, lastSeenAt: 1 },
      { id: "host-off-id", name: "host-offline", kind: "host", platform: "darwin", online: false, version: "0.2.70", createdAt: 1, lastSeenAt: 1 },
      { id: "viewer-1", name: "phone-a", kind: "viewer", platform: "ios", online: true, version: "0.2.74", createdAt: 1, lastSeenAt: 1 },
    ];

    const wss = new WebSocketServer({ noServer: true });
    const server: Server = createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/v1/health") {
        const list = currentDevices();
        res.writeHead(200).end(
          JSON.stringify({ ok: true, version: "99.1.0", latestRelease: "99.1.0", online: list.filter((d) => d.online).length, devices: list.length }),
        );
        return;
      }
      if (req.url === "/v1/devices") {
        res.writeHead(200).end(JSON.stringify({ devices: currentDevices() }));
        return;
      }
      if (req.url === "/v1/logs" && req.method === "POST") {
        res.writeHead(200).end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: { code: "not_found", message: "not found" } }));
    });

    server.on("upgrade", (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (raw) => {
          const f = JSON.parse(raw.toString()) as { type?: string; id?: string; to?: string; method?: string; params?: any };
          if (f.type !== "rpc" || !f.id || !f.to || !f.method) return;
          rpcCalls.push({ to: f.to, method: f.method, params: f.params });

          if (f.method === "tools.update") {
            const dev = currentDevices().find((d) => d.id === f.to);
            const fromVer = dev?.version ?? "0.2.74";
            if (f.to === "host-a-id") {
              hostAVersion = "99.1.0";
            }
            ws.send(
              JSON.stringify({
                type: "rpc_result",
                id: f.id,
                result: {
                  jobId: `job-${f.to}`,
                  running: false,
                  targets: f.params?.targets ?? ["hostd"],
                  completed: [
                    {
                      id: "hostd",
                      ok: true,
                      status: "restarting",
                      fromVersion: fromVer,
                      toVersion: "99.1.0",
                      message: "已安装 v99.1.0，正在重启并自动重连…",
                    },
                  ],
                  tools: { latest: { hostd: "99.1.0" } },
                  hostVersion: fromVer,
                  startedAt: Date.now(),
                  finishedAt: Date.now(),
                },
              }),
            );
            setTimeout(() => {
              if (ws.readyState !== ws.OPEN) return;
              const updated = currentDevices().find((d) => d.id === f.to);
              if (updated) {
                ws.send(JSON.stringify({ type: "device", seq: 2, device: updated }));
              }
            }, 25);
            return;
          }

          if (f.method === "tools.updateStatus") {
            ws.send(JSON.stringify({ type: "rpc_result", id: f.id, result: null }));
            return;
          }

          if (f.method === "host.info") {
            const dev = currentDevices().find((d) => d.id === f.to);
            ws.send(
              JSON.stringify({
                type: "rpc_result",
                id: f.id,
                result: {
                  name: dev?.name ?? f.to,
                  platform: dev?.platform ?? "darwin",
                  sources: [],
                  version: dev?.version ?? "99.1.0",
                  tools: { latest: { hostd: "99.1.0" } },
                },
              }),
            );
          }
        });

        ws.send(
          JSON.stringify({
            type: "welcome",
            version: PROTOCOL_VERSION,
            serverVersion: "99.1.0",
            latestRelease: "99.1.0",
            device: currentDevices()[0],
            seq: 1,
          }),
        );
        ws.send(JSON.stringify({ type: "snapshot", seq: 1, devices: currentDevices(), agents: [] }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const relayUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const home = makeTempDir("hp-upg-03-home-");
    writeFileSync(
      join(home, "hostd.json"),
      JSON.stringify({ server: relayUrl, token: "cli-test-token", deviceId: "cli-host", name: "cli-host" }),
      { mode: 0o600 },
    );

    try {
      // 1) Targeted remote upgrade by device name (`--host host-a`) and by device id (`--host host-a-id`)
      const single = await runHostdCli(home, ["update", "--host", "host-a"]);
      assert.equal(
        single.code,
        0,
        `herdr-pocket update --host host-a must succeed over Relay RPC (stderr: ${single.stderr.trim()})`,
      );
      const singleUpdates = rpcCalls.filter((c) => c.method === "tools.update");
      assert.equal(singleUpdates.length, 1, "expected exactly 1 tools.update RPC for --host host-a");
      assert.equal(singleUpdates[0]!.to, "host-a-id");
      assert.deepEqual(singleUpdates[0]!.params?.targets, ["hostd"]);

      rpcCalls.length = 0;
      hostAVersion = "0.2.74";
      const byId = await runHostdCli(home, ["update", "--host", "host-a-id"]);
      assert.equal(
        byId.code,
        0,
        `herdr-pocket update --host host-a-id must succeed over Relay RPC (stderr: ${byId.stderr.trim()})`,
      );
      const byIdUpdates = rpcCalls.filter((c) => c.method === "tools.update");
      assert.equal(byIdUpdates.length, 1, "expected exactly 1 tools.update RPC for --host host-a-id");
      assert.equal(byIdUpdates[0]!.to, "host-a-id");
      assert.deepEqual(byIdUpdates[0]!.params?.targets, ["hostd"]);

      // 2) Fleet upgrade (`--all-hosts`) across online outdated hosts only
      rpcCalls.length = 0;
      hostAVersion = "0.2.74";

      const fleet = await runHostdCli(home, ["update", "--all-hosts"]);
      assert.equal(
        fleet.code,
        0,
        `herdr-pocket update --all-hosts must succeed over Relay RPC (stderr: ${fleet.stderr.trim()})`,
      );
      const fleetUpdates = rpcCalls.filter((c) => c.method === "tools.update");
      assert.equal(
        fleetUpdates.length,
        1,
        `--all-hosts must upgrade only online outdated hosts (host-a-id), got: ${JSON.stringify(fleetUpdates)}`,
      );
      assert.equal(fleetUpdates[0]!.to, "host-a-id");
      assert.deepEqual(fleetUpdates[0]!.params?.targets, ["hostd"]);
      assert.equal(
        fleetUpdates.some((c) => c.to === "host-off-id" || c.to === "viewer-1" || c.to === "host-b-id"),
        false,
        "--all-hosts must skip offline hosts, viewers, and already up-to-date hosts",
      );
    } finally {
      for (const c of wss.clients) c.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("BUG-UPG-04a: Desktop co-located hostd co-upgrade triggers once per (hostId, targetVersion) and skips offline/up-to-date hosts", async () => {
    const g = globalThis as Record<string, unknown>;
    const origWebSocket = globalThis.WebSocket;
    const origFetch = globalThis.fetch;
    const origWindow = g.window;
    const origDocument = g.document;
    const origLocalHostId = g.__hpUpgTestLocalHostId;
    const prevSettings = desktopStoreMod.settingsStore.get();
    const prevLive = desktopStoreMod.liveStore.get();
    const prevLocalId = desktopFontsMod.localHostIdStore.get();
    const prevConfig = desktopConfigMod.clientConfigStore.get();

    const rpcSent: Array<{ to: string; method: string; params: any }> = [];
    let currentVersion = "0.2.74";
    let handoffSeq = 0;
    let hostdReceipt:
      | { id: string; fromVersion: string; toVersion: string; status: "healthy" }
      | undefined;
    let relayWs: FakeDesktopRelayWs | null = null;
    let resolveWelcomed!: () => void;
    const welcomed = new Promise<void>((r) => {
      resolveWelcomed = r;
    });

    class FakeDesktopRelayWs {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSING = 2;
      readonly CLOSED = 3;
      readyState = FakeDesktopRelayWs.CONNECTING;
      binaryType = "blob";
      url: string;
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;

      constructor(url: string) {
        this.url = url;
        if (url.includes("/v1/ws")) {
          relayWs = this;
          queueMicrotask(() => {
            if (this.readyState !== FakeDesktopRelayWs.CONNECTING) return;
            this.readyState = FakeDesktopRelayWs.OPEN;
            this.onopen?.(new Event("open"));
            this.emit({
              type: "welcome",
              version: PROTOCOL_VERSION,
              serverVersion: "0.2.76",
              latestRelease: "0.2.76",
              device: { id: "viewer-desktop", name: "desktop-a", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 1 },
              seq: 1,
            });
            resolveWelcomed();
          });
        }
      }

      emit(frame: unknown): void {
        this.onmessage?.({ data: JSON.stringify(frame) });
      }

      send(raw: string | Uint8Array | ArrayBuffer): void {
        if (typeof raw !== "string") return;
        const msg = JSON.parse(raw) as { type?: string; id?: string; to?: string; method?: string; params?: any };
        if (msg.type !== "rpc" || !msg.id || !msg.to || !msg.method) return;
        rpcSent.push({ to: msg.to, method: msg.method, params: msg.params });

        if (msg.method === "spaces.list") {
          queueMicrotask(() => this.emit({ type: "rpc_result", id: msg.id, result: { spaces: [] } }));
          return;
        }
        if (msg.method === "direct.offer") {
          queueMicrotask(() =>
            this.emit({
              type: "rpc_result",
              id: msg.id,
              error: { code: "unsupported", message: "direct disabled in test" },
            }),
          );
          return;
        }
        if (msg.method === "host.info") {
          const version = currentVersion;
          const guard = {
            autoInstall: true,
            staged: {},
            deferred: [],
            ...(hostdReceipt ? { hostd: { ...hostdReceipt } } : {}),
          };
          queueMicrotask(() =>
            this.emit({
              type: "rpc_result",
              id: msg.id,
              result: {
                version,
                tools: { guard },
              },
            }),
          );
          return;
        }
        if (msg.method === "tools.update") {
          const fromVersion = currentVersion;
          const targetVer = String((g.window as { __POCKET_APP_VERSION__?: string } | undefined)?.__POCKET_APP_VERSION__ ?? "0.2.76");
          const handoffId = `handoff-${++handoffSeq}`;
          queueMicrotask(() => {
            this.emit({
              type: "rpc_result",
              id: msg.id,
              result: {
                jobId: `job-${rpcSent.length}`,
                handoffId,
                running: false,
                targets: msg.params?.targets ?? ["hostd"],
                completed: [
                  {
                    id: "hostd",
                    ok: true,
                    status: "restarting",
                    handoffId,
                    fromVersion,
                    toVersion: targetVer,
                    message: `restarting to ${targetVer}`,
                  },
                ],
                tools: { guard: { autoInstall: true, staged: {}, deferred: [] } },
                hostVersion: fromVersion,
                startedAt: Date.now(),
                finishedAt: Date.now(),
              },
            });
            currentVersion = targetVer;
            hostdReceipt = { id: handoffId, fromVersion, toVersion: targetVer, status: "healthy" };
          });
        }
      }

      close(code = 1000, reason = ""): void {
        if (this.readyState === FakeDesktopRelayWs.CLOSED) return;
        this.readyState = FakeDesktopRelayWs.CLOSED;
        this.onclose?.({ code, reason });
      }
    }

    try {
      g.window = {
        __TAURI_INTERNALS__: {},
        __POCKET_APP_VERSION__: "0.2.76",
        addEventListener() {},
        removeEventListener() {},
      };
      g.document = {
        visibilityState: "visible",
        addEventListener() {},
        removeEventListener() {},
      };
      globalThis.WebSocket = FakeDesktopRelayWs as unknown as typeof WebSocket;
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch;

      desktopStoreMod.settingsStore.set({
        server: "https://pocket.example.com",
        token: "desktop-test-token",
        deviceId: "viewer-desktop",
        deviceName: "desktop-a",
      });
      desktopConfigMod.clientConfigStore.set({
        ...prevConfig,
        loaded: true,
        error: null,
        problems: [],
        config: {
          ...prevConfig.config,
          update: {
            ...prevConfig.config.update,
            autoCheck: true,
            autoInstall: true,
          },
        },
      });

      desktopRelayMod.startRelayLink("https://pocket.example.com", "desktop-test-token");
      await welcomed;
      assert.ok(relayWs, "FakeDesktopRelayWs must connect");

      // Case 1: offline co-located host -> must skip safely (0 RPCs).
      g.__hpUpgTestLocalHostId = "host-offline";
      desktopFontsMod.localHostIdStore.set("host-offline");
      relayWs!.emit({
        type: "snapshot",
        seq: 2,
        devices: [
          { id: "host-offline", name: "host-offline", kind: "host", online: false, version: "0.2.74", createdAt: 1, lastSeenAt: 1 },
        ],
        agents: [],
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(
        rpcSent.filter((c) => c.method === "tools.update").length,
        0,
        "offline co-located host must not receive tools.update",
      );

      // Case 2: already up-to-date co-located host -> must skip safely (0 RPCs).
      g.__hpUpgTestLocalHostId = "host-current";
      desktopFontsMod.localHostIdStore.set("host-current");
      relayWs!.emit({
        type: "snapshot",
        seq: 3,
        devices: [
          { id: "host-current", name: "host-current", kind: "host", online: true, version: "0.2.76", createdAt: 1, lastSeenAt: 2 },
        ],
        agents: [],
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(
        rpcSent.filter((c) => c.method === "tools.update").length,
        0,
        "up-to-date co-located host must not receive tools.update",
      );

      // Case 3: online outdated co-located host -> must co-upgrade ONCE for (host-local, 0.2.76)
      // and ignore unrelated remote outdated hosts.
      g.__hpUpgTestLocalHostId = "host-local";
      desktopFontsMod.localHostIdStore.set("host-local");
      relayWs!.emit({
        type: "snapshot",
        seq: 4,
        devices: [
          { id: "host-local", name: "host-local", kind: "host", online: true, version: "0.2.74", createdAt: 1, lastSeenAt: 3 },
          { id: "host-remote", name: "host-remote", kind: "host", online: true, version: "0.2.74", createdAt: 1, lastSeenAt: 3 },
        ],
        agents: [],
      });
      await new Promise((r) => setTimeout(r, 60));

      const localUpdates = rpcSent.filter((c) => c.method === "tools.update");
      assert.equal(
        localUpdates.length,
        1,
        "Desktop must trigger co-located hostd upgrade when appVersion > co-located online host.version",
      );
      assert.equal(localUpdates[0]!.to, "host-local");
      assert.deepEqual(localUpdates[0]!.params?.targets, ["hostd"]);
      assert.ok(
        desktopHostUpgradeMod.hostUpgradeStore.get().byHost["host-local"],
        "co-located hostd co-upgrade must register tracking state in hostUpgradeStore",
      );

      // Duplicate snapshot for the same (host-local, 0.2.76) must be deduplicated.
      relayWs!.emit({
        type: "device",
        seq: 5,
        device: { id: "host-local", name: "host-local", kind: "host", online: true, version: "0.2.74", createdAt: 1, lastSeenAt: 4 },
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(
        rpcSent.filter((c) => c.method === "tools.update").length,
        1,
        "repeated snapshots for the same (hostId, targetVersion) must not re-trigger hostd upgrade",
      );

      // Host finishes restart at 0.2.76, then Desktop advances to 0.2.77 -> triggers once for 0.2.77.
      relayWs!.emit({
        type: "device",
        seq: 6,
        device: { id: "host-local", name: "host-local", kind: "host", online: true, version: "0.2.76", createdAt: 1, lastSeenAt: 5 },
      });
      assert.equal(desktopHostUpgradeMod.hostUpgradeStore.get().byHost["host-local"]?.phase, "done");

      (g.window as { __POCKET_APP_VERSION__: string }).__POCKET_APP_VERSION__ = "0.2.77";
      relayWs!.emit({
        type: "device",
        seq: 7,
        device: { id: "host-local", name: "host-local", kind: "host", online: true, version: "0.2.76", createdAt: 1, lastSeenAt: 6 },
      });
      await new Promise((r) => setTimeout(r, 60));
      const allLocalUpdates = rpcSent.filter((c) => c.method === "tools.update");
      assert.equal(
        allLocalUpdates.length,
        2,
        "advancing Desktop appVersion to a newer targetVersion must allow one new co-located hostd upgrade",
      );
      assert.equal(allLocalUpdates[1]!.to, "host-local");
    } finally {
      desktopRelayMod.stopRelayLink();
      desktopHostUpgradeMod.dismissHostUpgrade("host-local");
      desktopHostUpgradeMod.dismissHostUpgrade("host-offline");
      desktopHostUpgradeMod.dismissHostUpgrade("host-current");
      desktopFontsMod.localHostIdStore.set(prevLocalId);
      desktopConfigMod.clientConfigStore.set(prevConfig);
      desktopStoreMod.liveStore.set(prevLive);
      desktopStoreMod.settingsStore.set(prevSettings);
      globalThis.WebSocket = origWebSocket;
      globalThis.fetch = origFetch;
      if (origWindow === undefined) delete g.window;
      else g.window = origWindow;
      if (origDocument === undefined) delete g.document;
      else g.document = origDocument;
      if (origLocalHostId === undefined) delete g.__hpUpgTestLocalHostId;
      else g.__hpUpgTestLocalHostId = origLocalHostId;
    }
  });

  test("BUG-UPG-04b: Desktop batch ToolVersions update containing tools + hostd routes hostd through hostUpgradeStore", async () => {
    const toolVersionsPath = join(REPO_ROOT, "apps/desktop/src/views/settings/ToolVersions.tsx");
    const toolVersionsSrc = readFileSync(toolVersionsPath, "utf8");

    assert.equal(
      /targets\.length\s*===\s*1\s*&&\s*targets\[0\]\s*===\s*["']hostd["']/.test(toolVersionsSrc),
      false,
      "ToolVersions.tsx must not restrict hostUpgradeStore tracking to single-target ['hostd'] updates",
    );

    const dispatch = (desktopHostUpgradeMod as Record<string, unknown>).dispatchHostToolUpdate as
      | ((opts: {
          hostId: string;
          hostName: string;
          targets: Array<"app" | "herdr" | "hc" | "uniflo" | "hostd">;
          fromVersion?: string;
          targetVersion?: string;
          onToast?: (text: string, isError?: boolean) => void;
          runNonHostd?: (targets: Array<"app" | "herdr" | "hc" | "uniflo">) => Promise<void>;
          runHostd?: (
            hostId: string,
            hostName: string,
            opts: { fromVersion?: string; targetVersion?: string; onToast?: (text: string, isError?: boolean) => void },
          ) => Promise<void>;
        }) => Promise<{ nonHostdTargets: string[]; routedHostdToUpgradeStore: boolean }>)
      | undefined;

    assert.equal(
      typeof dispatch,
      "function",
      "apps/desktop/src/lib/hostUpgrade.ts must export dispatchHostToolUpdate for batch ToolVersions routing",
    );
    assert.equal(
      /\bdispatchHostToolUpdate\s*\(/.test(toolVersionsSrc),
      true,
      "ToolVersions.tsx must route batch runUpdate calls through dispatchHostToolUpdate",
    );

    // 1) Ordering & tracking for mixed batch ["app", "hostd"]: non-hostd runs first, then hostd.
    const order: string[] = [];
    const mixed = await dispatch!({
      hostId: "host-a",
      hostName: "host-a",
      targets: ["app", "hostd"],
      fromVersion: "0.2.74",
      targetVersion: "0.2.76",
      runNonHostd: async (nonHostd) => {
        order.push(`tools:${nonHostd.join(",")}`);
      },
      runHostd: async (hostId, _hostName, opts) => {
        order.push(`hostd:${hostId}:${opts.fromVersion}->${opts.targetVersion}`);
      },
    });
    assert.deepEqual(mixed.nonHostdTargets, ["app"]);
    assert.equal(mixed.routedHostdToUpgradeStore, true);
    assert.deepEqual(order, ["tools:app", "hostd:host-a:0.2.74->0.2.76"]);

    // 2) Single-target ["hostd"] skips non-hostd path and routes straight to hostd tracking.
    const hostdOnlyOrder: string[] = [];
    const hostdOnly = await dispatch!({
      hostId: "host-a",
      hostName: "host-a",
      targets: ["hostd"],
      fromVersion: "0.2.74",
      targetVersion: "0.2.76",
      runNonHostd: async (nonHostd) => {
        hostdOnlyOrder.push(`tools:${nonHostd.join(",")}`);
      },
      runHostd: async (hostId) => {
        hostdOnlyOrder.push(`hostd:${hostId}`);
      },
    });
    assert.deepEqual(hostdOnly.nonHostdTargets, []);
    assert.equal(hostdOnly.routedHostdToUpgradeStore, true);
    assert.deepEqual(hostdOnlyOrder, ["hostd:host-a"]);

    // 3) Tools-only batch ["app", "hc"] does NOT trigger hostd upgrade tracking.
    const toolsOnlyOrder: string[] = [];
    const toolsOnly = await dispatch!({
      hostId: "host-a",
      hostName: "host-a",
      targets: ["app", "hc"],
      runNonHostd: async (nonHostd) => {
        toolsOnlyOrder.push(`tools:${nonHostd.join(",")}`);
      },
      runHostd: async () => {
        toolsOnlyOrder.push("unexpected-hostd");
      },
    });
    assert.deepEqual(toolsOnly.nonHostdTargets, ["app", "hc"]);
    assert.equal(toolsOnly.routedHostdToUpgradeStore, false);
    assert.deepEqual(toolsOnlyOrder, ["tools:app,hc"]);

    // 4) Default runHostd (omitted) routes through real startHostdUpgrade into hostUpgradeStore.
    const origWebSocket = globalThis.WebSocket;
    const origFetch = globalThis.fetch;
    const prevLive = desktopStoreMod.liveStore.get();
    let resolveOpen!: () => void;
    const opened = new Promise<void>((r) => {
      resolveOpen = r;
    });
    const batchRpcs: Array<{ to: string; method: string; params: any }> = [];

    class FakeBatchWs {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSING = 2;
      readonly CLOSED = 3;
      readyState = FakeBatchWs.CONNECTING;
      binaryType = "blob";
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      constructor(url: string) {
        if (url.includes("/v1/ws")) {
          queueMicrotask(() => {
            if (this.readyState !== FakeBatchWs.CONNECTING) return;
            this.readyState = FakeBatchWs.OPEN;
            this.onopen?.(new Event("open"));
            this.onmessage?.({
              data: JSON.stringify({
                type: "welcome",
                version: PROTOCOL_VERSION,
                serverVersion: "0.2.76",
                device: { id: "viewer-batch", name: "desktop-b", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 1 },
                seq: 1,
              }),
            });
            resolveOpen();
          });
        }
      }
      send(raw: string | Uint8Array | ArrayBuffer): void {
        if (typeof raw !== "string") return;
        const msg = JSON.parse(raw) as { type?: string; id?: string; to?: string; method?: string; params?: any };
        if (msg.type !== "rpc" || !msg.id || !msg.to || !msg.method) return;
        batchRpcs.push({ to: msg.to, method: msg.method, params: msg.params });
        if (msg.method === "tools.update") {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: "rpc_result",
                id: msg.id,
                result: {
                  jobId: "job-batch-hostd",
                  running: false,
                  targets: ["hostd"],
                  completed: [
                    { id: "hostd", ok: true, status: "restarting", fromVersion: "0.2.74", toVersion: "0.2.76", message: "restarting" },
                  ],
                  tools: {},
                  hostVersion: "0.2.74",
                  startedAt: Date.now(),
                  finishedAt: Date.now(),
                },
              }),
            });
          });
        }
      }
      close(code = 1000, reason = ""): void {
        if (this.readyState === FakeBatchWs.CLOSED) return;
        this.readyState = FakeBatchWs.CLOSED;
        this.onclose?.({ code, reason });
      }
    }

    try {
      globalThis.WebSocket = FakeBatchWs as unknown as typeof WebSocket;
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
      desktopRelayMod.startRelayLink("https://pocket.example.com", "batch-token");
      await opened;
      desktopStoreMod.liveStore.set({
        devices: {
          "host-batch": { id: "host-batch", name: "host-batch", kind: "host", online: true, version: "0.2.74", createdAt: 1, lastSeenAt: 1 },
        },
      });

      let nonHostdRan = false;
      const liveBatch = await dispatch!({
        hostId: "host-batch",
        hostName: "host-batch",
        targets: ["app", "hostd"],
        fromVersion: "0.2.74",
        targetVersion: "0.2.76",
        runNonHostd: async (nonHostd) => {
          assert.deepEqual(nonHostd, ["app"]);
          nonHostdRan = true;
        },
      });
      assert.equal(nonHostdRan, true);
      assert.equal(liveBatch.routedHostdToUpgradeStore, true);
      const entry = desktopHostUpgradeMod.hostUpgradeStore.get().byHost["host-batch"];
      assert.ok(entry, "default dispatchHostToolUpdate must populate hostUpgradeStore for hostd restart tracking");
      assert.equal(entry!.phase, "restarting");
      assert.equal(entry!.targetVersion, "0.2.76");
      assert.equal(entry!.sawOffline, false);
      assert.equal(
        batchRpcs.some((r) => r.to === "host-batch" && r.method === "tools.update" && r.params?.targets?.[0] === "hostd"),
        true,
      );
    } finally {
      desktopRelayMod.stopRelayLink();
      desktopHostUpgradeMod.dismissHostUpgrade("host-batch");
      desktopStoreMod.liveStore.set(prevLive);
      globalThis.WebSocket = origWebSocket;
      globalThis.fetch = origFetch;
    }
  });

  test("BUG-UPG-05: Mobile HostToolsSheet detects outdated hostd (with relay/app fallback) and includes hostd in batch updateTargets", async () => {
    const sheetPath = join(REPO_ROOT, "apps/mobile/src/components/HostToolsSheet.tsx");
    const sheetSrc = readFileSync(sheetPath, "utf8");

    const hostToolsPath = join(REPO_ROOT, "apps/mobile/src/lib/hostTools.ts");
    let hostToolsMod: Record<string, unknown> | null = null;
    if (existsSync(hostToolsPath)) {
      hostToolsMod = (await import("../../apps/mobile/src/lib/hostTools.ts")) as Record<string, unknown>;
    }

    const computeHostToolUpdates = hostToolsMod?.computeHostToolUpdates as
      | ((params: {
          tools: Record<string, unknown> | null | undefined;
          hostVersion: string | null | undefined;
          fallbackVersion?: string | null;
        }) => {
          hostdLatest: string | null;
          hostdUpdatable: boolean;
          updateTargets: string[];
        })
      | undefined;

    assert.equal(
      typeof computeHostToolUpdates,
      "function",
      "apps/mobile/src/lib/hostTools.ts must export computeHostToolUpdates backing HostToolsSheet.tsx",
    );
    assert.equal(
      /\bcomputeHostToolUpdates\s*\(/.test(sheetSrc),
      true,
      "apps/mobile/src/components/HostToolsSheet.tsx must delegate target computation to computeHostToolUpdates",
    );
    assert.equal(
      /computeHostToolUpdates\s*\(\s*\{[\s\S]*?fallbackVersion\b/.test(sheetSrc),
      true,
      "apps/mobile/src/components/HostToolsSheet.tsx must pass fallbackVersion (relay/app version) into computeHostToolUpdates",
    );

    // 1) Explicit tools.latest.hostd + outdated app -> both included in batch updateTargets, hostd last.
    const explicit = computeHostToolUpdates!({
      hostVersion: "0.2.74",
      tools: {
        app: "0.1.17",
        hc: "0.1.22",
        latest: { app: "0.1.18", hc: "0.1.22", hostd: "0.2.76" },
      },
      fallbackVersion: "0.2.76",
    });
    assert.equal(explicit.hostdLatest, "0.2.76");
    assert.equal(explicit.hostdUpdatable, true);
    assert.deepEqual(explicit.updateTargets, ["app", "hostd"]);

    // 2) Missing tools.latest.hostd -> falls back to relay/app version and includes hostd in updateTargets.
    const fallback = computeHostToolUpdates!({
      hostVersion: "0.2.74",
      tools: {
        hc: "0.1.22",
        latest: { hc: "0.1.22" },
      },
      fallbackVersion: "0.2.76",
    });
    assert.equal(fallback.hostdLatest, "0.2.76");
    assert.equal(fallback.hostdUpdatable, true);
    assert.deepEqual(fallback.updateTargets, ["hostd"]);

    // 3) Up-to-date hostd -> hostdUpdatable=false and excluded from updateTargets.
    const current = computeHostToolUpdates!({
      hostVersion: "0.2.76",
      tools: {
        hc: "0.1.22",
        latest: { hc: "0.1.22", hostd: "0.2.76" },
      },
      fallbackVersion: "0.2.76",
    });
    assert.equal(current.hostdUpdatable, false);
    assert.deepEqual(current.updateTargets, []);

    // 4) Newer fallbackVersion overrides stale tools.latest.hostd.
    const newerFallback = computeHostToolUpdates!({
      hostVersion: "0.2.75",
      tools: {
        latest: { hostd: "0.2.75" },
      },
      fallbackVersion: "0.2.76",
    });
    assert.equal(newerFallback.hostdLatest, "0.2.76");
    assert.equal(newerFallback.hostdUpdatable, true);
    assert.deepEqual(newerFallback.updateTargets, ["hostd"]);

    // 5) Version strings with leading 'v' or tool labels still detect updates and keep hostd last.
    const labeled = computeHostToolUpdates!({
      hostVersion: "v0.2.74",
      tools: {
        hc: "hc 0.1.21",
        app: "0.1.17",
        latest: { hc: "0.1.22", app: "0.1.18", hostd: "v0.2.76" },
      },
    });
    assert.equal(labeled.hostdUpdatable, true);
    assert.equal(labeled.updateTargets.at(-1), "hostd");
    assert.deepEqual([...labeled.updateTargets].sort(), ["app", "hc", "hostd"]);
  });

  test("BUG-UPG-06: ReleaseCache hot-syncs carried-forward bundle channel and never retries 404 releaseVersion tarball", async () => {
    const h5Html = "<!doctype html><html><body>h5-carried-99.3.0</body></html>";
    const adminHtml = "<!doctype html><html><body>admin-carried-99.3.0</body></html>";
    const bundle993Name = "herdr-pocket-99.3.0.tar.gz";
    const bundle993 = buildTarGz([
      { name: "herdr-pocket-99.3.0/apps/relay/src/web/dist/index.html", content: h5Html },
      { name: "herdr-pocket-99.3.0/apps/relay/src/admin/dist/index.html", content: adminHtml },
    ]);
    const sha993 = sha256Hex(bundle993);
    const sums993 = `${sha993}  ${bundle993Name}\n`;

    const prevManifest = buildReleaseManifest({
      releaseVersion: "99.3.0",
      sums: { [bundle993Name]: sha993 },
    });
    const apk994Name = "herdr-pocket-99.4.0-android-arm64.apk";
    const apk994Sha = "b".repeat(64);
    const manifest994 = buildReleaseManifest({
      releaseVersion: "99.4.0",
      sums: { [apk994Name]: apk994Sha },
      previous: prevManifest,
    });
    const manifest994Json = JSON.stringify(manifest994);
    const sums994 = `${apk994Sha}  ${apk994Name}\n`;

    const requests: string[] = [];
    const upstream = createServer((req, res) => {
      const u = req.url ?? "";
      requests.push(u);
      if (u === "/latest/RELEASE-MANIFEST.json" || u === "/v99.4.0/RELEASE-MANIFEST.json") {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(manifest994Json) }).end(manifest994Json);
        return;
      }
      if (u === "/v99.3.0/SHA256SUMS") {
        res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": Buffer.byteLength(sums993) }).end(sums993);
        return;
      }
      if (u === `/v99.3.0/${bundle993Name}`) {
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": bundle993.length }).end(bundle993);
        return;
      }
      if (u === "/v99.4.0/SHA256SUMS" || u === "/latest/SHA256SUMS") {
        res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": Buffer.byteLength(sums994) }).end(sums994);
        return;
      }
      // Explicitly 404 for /v99.4.0/herdr-pocket-99.4.0.tar.gz because bundle was carried forward from v99.3.0.
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upPort = (upstream.address() as AddressInfo).port;
    const cacheDir = makeTempDir("hp-upg-06-cache-");
    const synced: Array<{ version: string; webDir: string; adminDir: string }> = [];

    const cache = new ReleaseCache({
      dbPath: ":memory:",
      cacheDir,
      upstreamBases: [`http://127.0.0.1:${upPort}`],
      serverVersion: "99.1.0",
      pollIntervalMs: 0,
      autoSyncUiBundles: true,
      onUiBundleSynced: (info) => synced.push(info),
      log: () => {},
    });

    try {
      const snap1 = await cache.checkLatestRelease(true);
      assert.equal(snap1.latest, "99.4.0");
      assert.equal(
        cache.activeUiVersion(),
        "99.3.0",
        "ReleaseCache must resolve carried-forward channels.bundle and hot-sync UI to 99.3.0",
      );
      assert.equal(synced.length, 1);
      assert.equal(synced[0]!.version, "99.3.0");
      assert.equal(readFileSync(join(synced[0]!.webDir, "index.html"), "utf8"), h5Html);
      assert.equal(readFileSync(join(synced[0]!.adminDir, "index.html"), "utf8"), adminHtml);
      assert.deepEqual(
        requests.filter((u) => u.includes("herdr-pocket-99.4.0.tar.gz")),
        [],
        "ReleaseCache must not request nonexistent v99.4.0/herdr-pocket-99.4.0.tar.gz when channels.bundle points to v99.3.0",
      );

      // Next forced poll must NOT re-fetch the 404 99.4.0 tarball or redundantly re-download 99.3.0.
      requests.length = 0;
      const snap2 = await cache.checkLatestRelease(true);
      assert.equal(snap2.latest, "99.4.0");
      assert.equal(cache.activeUiVersion(), "99.3.0");
      assert.deepEqual(
        requests.filter((u) => u.includes("herdr-pocket-99.4.0.tar.gz")),
        [],
        "subsequent poll must not re-fetch nonexistent 99.4.0 tarball",
      );
      assert.deepEqual(
        requests.filter((u) => u.includes(bundle993Name)),
        [],
        "subsequent poll must not re-download already-active 99.3.0 UI bundle",
      );
    } finally {
      cache.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  test("BUG-UPG-07a: detect-release-channels.mjs matches desktop public assets and lockfile for harmony builds", () => {
    assert.equal(
      groupMatchesPath("harmony", "apps/desktop/public/assets/mascot/hello.webp"),
      true,
      "harmony channel must rebuild when apps/desktop/public/** assets change",
    );
    assert.equal(
      groupMatchesPath("harmony", "apps/desktop/pnpm-lock.yaml"),
      true,
      "harmony channel must rebuild when apps/desktop/pnpm-lock.yaml changes",
    );
  });

  test("BUG-UPG-07b: detect-release-channels.mjs rebuilds multi-channel group when target tags lag behind tags[0]", () => {
    const sha = "a".repeat(64);
    const detected = detectReleaseChannels({
      tag: "v0.2.76",
      channels: "auto",
      prevManifest: {
        schema: 1,
        releaseVersion: "0.2.76",
        updatedAt: "2026-12-01T00:00:00Z",
        channels: {
          bundle: { version: "0.2.76", tag: "v0.2.76", fileName: "herdr-pocket-0.2.76.tar.gz", sha256: sha },
          "android-arm64": { version: "0.2.76", tag: "v0.2.76", fileName: "herdr-pocket-0.2.76-android-arm64.apk", sha256: sha },
          "ios-arm64": { version: "0.2.76", tag: "v0.2.76", fileName: "herdr-pocket-0.2.76-ios-arm64.ipa", sha256: sha },
          "harmonyos-arm64": { version: "0.2.76", tag: "v0.2.76", fileName: "herdr-pocket-0.2.76-harmonyos-arm64.hap", sha256: sha },
          "macos-arm64": { version: "0.2.76", tag: "v0.2.76", fileName: "herdr-pocket-0.2.76-macos-arm64.dmg", sha256: sha },
          "macos-x64": { version: "0.2.76", tag: "v0.2.76", fileName: "herdr-pocket-0.2.76-macos-x64.dmg", sha256: sha },
          "windows-x64-setup": { version: "0.2.74", tag: "v0.2.74", fileName: "herdr-pocket-0.2.74-windows-x64-setup.exe", sha256: sha },
          "windows-x64-msi": { version: "0.2.76", tag: "v0.2.76", fileName: "herdr-pocket-0.2.76-windows-x64.msi", sha256: sha },
          "linux-x64-appimage": { version: "0.2.76", tag: "v0.2.76", fileName: "herdr-pocket-0.2.76-linux-x64.AppImage", sha256: sha },
          "linux-x64-deb": { version: "0.2.76", tag: "v0.2.76", fileName: "herdr-pocket-0.2.76-linux-x64.deb", sha256: sha },
        },
      },
    });

    assert.equal(detected.bundle, false, "sanity check: unchanged v0.2.76 bundle channel must remain false");
    assert.equal(
      detected.desktop,
      true,
      "desktop group must rebuild when windows-x64-setup lags at v0.2.74 while macos-arm64 (tags[0]) is at v0.2.76",
    );
  });
});
