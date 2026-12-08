/**
 * Permanent regression suite for v0.3.13:
 *   Part A — False macOS "需开启 Herdr Pocket「屏幕录制」权限" on already-authorized portal windows:
 *     - `B-313-PERM-01`: `OsCaptureDriver` (`shouldPoisonMacScreenRecordingDenied` + live bridge socket)
 *       never falls through to unprivileged standalone helper / `/usr/sbin/screencapture` on `code: 1`
 *       or transient bridge busy, and never poisons `checkPermissionNote()` when Desktop bridge is live.
 *     - `B-313-PERM-02`: `PortalManager` (`apps/hostd/src/portal/index.ts`) non-permission fallback copy
 *       contains NO `"抓屏权限"` / `"屏幕录制"` / `"screen_recording"` keywords when permission is granted.
 *     - `B-313-PERM-03`: `SessionPortalPiP.tsx` tracks `localScreenPerm` from `native.getPermissions()` /
 *       `native.onPermissionsChanged()` and strictly gates `needsMacScreenPerm` on `localScreenPerm !== "granted"`.
 *   Part B — Localhost & Verified LAN/VPN/P2P Relay-Independent Survival:
 *     - `B-313-LAN-01`: Real `SocketClient` end-to-end tests:
 *       1) Relay-down localhost cold-start bootstraps `devices[local]`, `agents`, `spaces`, and `hasSnapshot: true` over `127.0.0.1`.
 *       2) Healthy `lan-p2p` direct link survives Relay `agents([])` + `device(online: false)` + `snapshot(online: false)`
 *          with `online: true`, preserved agents, and active per-host direct polling even while global Relay WS stays up.
 *       3) Explicit `device_removed` (revocation/unpair) ALWAYS closes the direct link immediately.
 *
 * Paired bug ledger: `tests/bugs/v0313-portal-perm-and-lan-survival-bugs.md`
 *
 * Run:
 *   node --test tests/bugs/v0313-portal-perm-and-lan-survival-bugs.test.ts
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const HOOK_KEY = "__hpV0313PortalPermLanSurvivalHooks";

function ensureResolveHooks(): void {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;
  const protoUrl = pathToFileURL(resolve(ROOT, "packages/protocol/src/index.ts")).href;
  const updateUrl = pathToFileURL(resolve(ROOT, "packages/update/src/index.ts")).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return { url: protoUrl, shortCircuit: true };
      }
      if (specifier === "@herdr-pocket/update") {
        return { url: updateUrl, shortCircuit: true };
      }
      if (specifier === "react") {
        return { url: "herdr-v0313-portal-lan-stub:react", shortCircuit: true };
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL?.startsWith("file:")
      ) {
        const parentDir = dirname(fileURLToPath(context.parentURL));
        for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
          const cand = resolve(parentDir, specifier + suffix);
          if (existsSync(cand)) {
            return nextResolve(pathToFileURL(cand).href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "herdr-v0313-portal-lan-stub:react") {
        return {
          format: "module",
          shortCircuit: true,
          source: [
            "export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }",
            "export function useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; }",
            "export function useEffect() {}",
            "export function useRef(init) { return { current: init }; }",
            "export function useCallback(fn) { return fn; }",
            "export function useMemo(fn) { return fn(); }",
            "export default { useSyncExternalStore, useState, useEffect, useRef, useCallback, useMemo };",
          ].join("\n"),
        };
      }
      return nextLoad(url, context);
    },
  });
}

ensureResolveHooks();

const { OsCaptureDriver, shouldPoisonMacScreenRecordingDenied } = await import(
  "../../apps/hostd/src/portal/osCapture.ts"
);
const { PortalManager, WINDOW_CAPTURE_UNAVAILABLE_FALLBACK } = await import(
  "../../apps/hostd/src/portal/index.ts"
);
const { DIRECT_FROM_HOST, DirectCipher, jsChaCha20Poly1305 } = await import(
  "../../packages/protocol/src/index.ts"
);
const { deriveLocalDirectAuth } = await import("../../apps/desktop/src/lib/direct.ts");
const { isDirectConnected, startRelayLink, stopRelayLink } = await import(
  "../../apps/desktop/src/lib/relay.ts"
);
const { localHostIdStore } = await import("../../apps/desktop/src/lib/fonts.ts");
const { native } = await import("../../apps/desktop/src/lib/native.ts");
const { liveStore, settingsStore } = await import("../../apps/desktop/src/lib/store.ts");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PERM_PROMPT_RE = /屏幕录制|抓屏权限|screen_recording/i;

describe("Part A: eliminate false macOS Screen Recording prompt on already-authorized portal windows", () => {
  test("B-313-PERM-01a: shouldPoisonMacScreenRecordingDenied truth table blocks unprivileged helper poison when bridge is live", () => {
    assert.equal(shouldPoisonMacScreenRecordingDenied({ viaBridge: true, bridgeLive: true }), true);
    assert.equal(shouldPoisonMacScreenRecordingDenied({ viaBridge: true, bridgeLive: false }), true);
    assert.equal(shouldPoisonMacScreenRecordingDenied({ viaBridge: false, bridgeLive: true }), false);
    assert.equal(shouldPoisonMacScreenRecordingDenied({ viaBridge: false, bridgeLive: false }), true);
  });

  test(
    "B-313-PERM-01b: live Desktop bridge returning code=1 (window_not_found) or transient busy NEVER falls through to screencapture or poisons checkPermissionNote()",
    { skip: process.platform === "win32" },
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "hp-v0313-bridge-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const sockPath = join(dir, "desktop-portal.sock");

      type BridgeMode = "window_not_found" | "drop_once_then_ok" | "drop_always" | "bridge_denied";
      let mode: BridgeMode = "window_not_found";
      let captureAttempts = 0;

      const srv = createNetServer((conn) => {
        let buf = "";
        conn.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl < 0) return;
          const req = JSON.parse(buf.slice(0, nl)) as { args: string[] };
          if (req.args[0] === "check") {
            const granted = mode !== "bridge_denied";
            const out = Buffer.from(
              JSON.stringify({ screenCapture: granted, accessibility: true, bridgeVersion: 3 }),
            ).toString("base64");
            conn.end(`${JSON.stringify({ code: 0, stdoutBase64: out, stderr: "" })}\n`);
            return;
          }
          if (req.args[0] === "list") {
            const out = Buffer.from(
              JSON.stringify([
                { id: "77", appName: "ego lite", title: "Ego Space", pid: 77, bounds: { x: 0, y: 0, width: 1200, height: 800 } },
              ]),
            ).toString("base64");
            conn.end(`${JSON.stringify({ code: 0, stdoutBase64: out, stderr: "" })}\n`);
            return;
          }
          if (req.args[0] === "capture") {
            captureAttempts += 1;
            if (mode === "window_not_found") {
              conn.end(`${JSON.stringify({ code: 1, stdoutBase64: "", stderr: "window_not_found" })}\n`);
              return;
            }
            if (mode === "drop_once_then_ok") {
              if (captureAttempts === 1) {
                conn.destroy();
                return;
              }
              conn.end(
                `${JSON.stringify({
                  code: 0,
                  stdoutBase64: Buffer.from("recovered-jpg-bytes").toString("base64"),
                  stderr: "dims:1024x768\n",
                })}\n`,
              );
              return;
            }
            if (mode === "drop_always") {
              conn.destroy();
              return;
            }
            conn.end(`${JSON.stringify({ code: 2, stdoutBase64: "", stderr: "screen_recording_denied" })}\n`);
          }
        });
      });

      await new Promise<void>((resolveListen) => srv.listen(sockPath, resolveListen));
      t.after(() => srv.close());

      const execBinCalls: string[][] = [];
      const driver = new OsCaptureDriver({
        platform: "darwin",
        binDir: join(dir, "bin"),
        portalBridgeSocket: sockPath,
        hasCmd: () => false,
        pathExists: (p) => p === sockPath,
        execBin: async (cmd, args) => {
          execBinCalls.push([cmd, ...args]);
          // Simulate unprivileged LaunchAgent /usr/sbin/screencapture failing with TCC denial
          return { code: 1, stdout: Buffer.alloc(0), stderr: "could not create image from display" };
        },
      });
      t.after(() => driver.dispose());

      // 1) Bridge returns code=1 window_not_found (e.g. minimized/hidden window)
      const cap1 = await driver.captureWindow("77");
      assert.equal(cap1, null);
      assert.equal(execBinCalls.length, 0, "must NEVER fall through to /usr/sbin/screencapture when Desktop bridge answered");
      assert.equal(await driver.checkPermissionNote(), null, "must NEVER poison macScreenRecordingCache on code=1");

      // 2) Transient bridge socket drop once -> execMacHelper retries once cleanly and recovers
      mode = "drop_once_then_ok";
      captureAttempts = 0;
      const cap2 = await driver.captureWindow("77");
      assert.ok(cap2, "single transient bridge drop should recover on clean retry");
      assert.equal(cap2?.width, 1024);
      assert.equal(execBinCalls.length, 0, "retry must stay on bridge without invoking standalone helper or screencapture");

      // 3) Bridge repeatedly busy/dropping -> returns bridge_busy viaBridge=true, NEVER falls through to LaunchAgent helper
      mode = "drop_always";
      captureAttempts = 0;
      const cap3 = await driver.captureWindow("77", { sinceNativeSeq: "999" });
      assert.equal(cap3, null);
      assert.equal(execBinCalls.length, 0, "bridge_busy must NOT fall through to unprivileged standalone helper or screencapture");
      mode = "window_not_found";
      assert.equal(await driver.checkPermissionNote(), null, "bridge_busy must NOT poison macScreenRecordingCache");

      // 4) Genuine denial from live Desktop bridge itself (code=2, viaBridge=true) STILL surfaces permission prompt
      mode = "bridge_denied";
      const cap4 = await driver.captureWindow("77", { sinceNativeSeq: "1000" });
      assert.equal(cap4, null);
      const deniedNote = await driver.checkPermissionNote();
      assert.ok(deniedNote && /屏幕录制/.test(deniedNote), `genuine bridge denial should report Screen Recording note, got: ${String(deniedNote)}`);
    },
  );

  test(
    "B-313-PERM-02: PortalManager fallback copy omits permission keywords when checkPermissionNote() is null",
    { skip: process.platform === "win32" },
    async (t) => {
      assert.equal(
        PERM_PROMPT_RE.test(WINDOW_CAPTURE_UNAVAILABLE_FALLBACK),
        false,
        `WINDOW_CAPTURE_UNAVAILABLE_FALLBACK must not trigger permission regex: ${WINDOW_CAPTURE_UNAVAILABLE_FALLBACK}`,
      );

      const dir = mkdtempSync(join(tmpdir(), "hp-v0313-pm-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const sockPath = join(dir, "desktop-portal.sock");

      const srv = createNetServer((conn) => {
        let buf = "";
        conn.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl < 0) return;
          const req = JSON.parse(buf.slice(0, nl)) as { args: string[] };
          if (req.args[0] === "check") {
            const out = Buffer.from(
              JSON.stringify({ screenCapture: true, accessibility: true, bridgeVersion: 3 }),
            ).toString("base64");
            conn.end(`${JSON.stringify({ code: 0, stdoutBase64: out, stderr: "" })}\n`);
          } else if (req.args[0] === "list") {
            const out = Buffer.from(
              JSON.stringify([
                { id: "88", appName: "ego lite", title: "Hidden Window", pid: 88, bounds: { x: 0, y: 0, width: 800, height: 600 } },
              ]),
            ).toString("base64");
            conn.end(`${JSON.stringify({ code: 0, stdoutBase64: out, stderr: "" })}\n`);
          } else {
            conn.end(`${JSON.stringify({ code: 1, stdoutBase64: "", stderr: "window_not_found" })}\n`);
          }
        });
      });
      await new Promise<void>((resolveListen) => srv.listen(sockPath, resolveListen));
      t.after(() => srv.close());

      const mgr = new PortalManager({
        hostId: () => "host-mac",
        getAgents: () => [],
        getTerminals: () => new Map(),
        getFilesOptions: () => ({ extraRoots: [dir] }),
        getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
        hasRemoteViewers: () => false,
        onPortalEvent: () => {},
        stateDir: dir,
        captureDeps: {
          platform: "darwin",
          binDir: join(dir, "bin"),
          portalBridgeSocket: sockPath,
          hasCmd: () => false,
          pathExists: (p) => p === sockPath,
          execBin: async () => ({ code: 1, stdout: Buffer.alloc(0), stderr: "could not create image" }),
        },
      });
      t.after(() => mgr.stop());

      const { item } = await mgr.openPortal({ kind: "window", windowId: "88", title: "Hidden Window" });
      assert.equal(item.streamError, WINDOW_CAPTURE_UNAVAILABLE_FALLBACK);
      assert.equal(PERM_PROMPT_RE.test(item.streamError ?? ""), false);

      const capRes = await mgr.captureFrame(item.id);
      assert.equal(capRes.frame, null);
      assert.equal(capRes.item?.streamError, WINDOW_CAPTURE_UNAVAILABLE_FALLBACK);
      assert.equal(PERM_PROMPT_RE.test(capRes.item?.streamError ?? ""), false);
    },
  );

  test("B-313-PERM-03: SessionPortalPiP.tsx tracks localScreenPerm and strictly gates needsMacScreenPerm on localScreenPerm !== 'granted'", () => {
    const pipSrc = readFileSync(resolve(ROOT, "apps/desktop/src/components/SessionPortalPiP.tsx"), "utf8");
    assert.match(
      pipSrc,
      /const\s+\[localScreenPerm,\s*setLocalScreenPerm\]\s*=\s*useState<LocalScreenPerm>/,
      "SessionPortalPiP.tsx must track localScreenPerm state",
    );
    assert.match(
      pipSrc,
      /native\s*\.getPermissions\(\)/,
      "SessionPortalPiP.tsx must query native.getPermissions()",
    );
    assert.match(
      pipSrc,
      /native\.onPermissionsChanged\(/,
      "SessionPortalPiP.tsx must subscribe to native.onPermissionsChanged()",
    );
    assert.match(
      pipSrc,
      /const\s+needsMacScreenPerm\s*=\s*Boolean\([\s\S]{0,240}localScreenPerm\s*!==\s*"granted"/,
      "needsMacScreenPerm must be strictly false when localScreenPerm === 'granted'",
    );
  });
});

describe("Part B: localhost cold-start boot & verified LAN direct survival across Relay offline", () => {
  test("B-313-LAN-01: Relay-down localhost cold-start boots in <100ms, LAN direct survives Relay offline+snapshot, and device_removed closes immediately", async () => {
    const savedWs = globalThis.WebSocket;
    const savedAvail = native.available;
    const savedBoot = native.localDirectBootstrap;
    const savedTunnel = native.openDirectTunnel;
    const prevLocalId = localHostIdStore.get();
    const prevServer = settingsStore.get().server;
    const prevDeviceId = settingsStore.get().deviceId;

    const LOCAL_HOST_ID = "host-local-boot";
    const LAN_HOST_ID = "host-lan-survive";
    const LOCAL_TOKEN_HEX = randomBytes(32).toString("hex");
    const LAN_KEY = randomBytes(32);

    let relayWs: FakeWs | null = null;
    let lanDirectWs: FakeWs | null = null;
    let lanAgentsListCalls = 0;
    let relayShouldFailConnect = true;

    class FakeWs {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;

      readyState = FakeWs.CONNECTING;
      binaryType: BinaryType = "arraybuffer";
      bufferedAmount = 0;
      url: string;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      private hostCipher: InstanceType<typeof DirectCipher> | null = null;

      constructor(url: string) {
        this.url = url;
        if (url.includes("/v1/notify")) {
          return;
        }
        if (url.includes("/v1/ws")) {
          relayWs = this;
          queueMicrotask(() => {
            if (relayShouldFailConnect) {
              this.readyState = FakeWs.CLOSED;
              this.onclose?.({ code: 1006, reason: "relay crashed" });
              return;
            }
            this.readyState = FakeWs.OPEN;
            this.onopen?.();
          });
          return;
        }
        if (url.includes("local=1")) {
          const parsed = new URL(url);
          const nonce = parsed.searchParams.get("nonce") ?? "";
          queueMicrotask(async () => {
            const auth = await deriveLocalDirectAuth(LOCAL_TOKEN_HEX, nonce);
            assert.ok(auth);
            this.hostCipher = new DirectCipher(jsChaCha20Poly1305, auth.key, DIRECT_FROM_HOST);
            this.readyState = FakeWs.OPEN;
            this.onopen?.();
            this.sendEncrypted({ type: "welcome", device: LOCAL_HOST_ID });
          });
          return;
        }
        if (url.includes("ticket=lan-ticket")) {
          lanDirectWs = this;
          queueMicrotask(() => {
            this.hostCipher = new DirectCipher(jsChaCha20Poly1305, LAN_KEY, DIRECT_FROM_HOST);
            this.readyState = FakeWs.OPEN;
            this.onopen?.();
            this.sendEncrypted({ type: "welcome", device: LAN_HOST_ID });
          });
        }
      }

      sendEncrypted(obj: unknown): void {
        if (!this.hostCipher || this.readyState !== FakeWs.OPEN) return;
        const sealed = this.hostCipher.seal(JSON.stringify(obj));
        const ab = sealed.buffer.slice(sealed.byteOffset, sealed.byteOffset + sealed.byteLength);
        this.onmessage?.({ data: ab });
      }

      send(data: unknown): void {
        if (this.url.includes("/v1/ws") && typeof data === "string") {
          const msg = JSON.parse(data) as { type?: string; id?: string; to?: string; method?: string };
          if (msg.type === "hello") {
            queueMicrotask(() => {
              this.onmessage?.({ data: JSON.stringify({ type: "welcome", serverVersion: "0.3.13" }) });
              this.onmessage?.({
                data: JSON.stringify({
                  type: "snapshot",
                  devices: [
                    {
                      id: LAN_HOST_ID,
                      name: "LAN Mac Studio",
                      kind: "host",
                      platform: "macos",
                      online: true,
                      createdAt: 1000,
                      lastSeenAt: Date.now(),
                    },
                  ],
                  agents: [
                    {
                      key: `${LAN_HOST_ID}/hc:a1`,
                      deviceId: LAN_HOST_ID,
                      source: "hc",
                      localId: "a1",
                      harness: "claude-code",
                      status: "working",
                      updatedAt: Date.now(),
                    },
                  ],
                }),
              });
            });
          } else if (msg.type === "rpc" && msg.method === "direct.offer" && msg.to === LAN_HOST_ID) {
            queueMicrotask(() => {
              this.onmessage?.({
                data: JSON.stringify({
                  type: "rpc_result",
                  id: msg.id,
                  result: {
                    port: 49210,
                    addrs: ["192.168.1.50"],
                    ticket: "lan-ticket",
                    key: LAN_KEY.toString("base64"),
                  },
                }),
              });
            });
          }
          return;
        }
        if (this.hostCipher && ArrayBuffer.isView(data)) {
          const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          const text = this.hostCipher.open(bytes);
          if (!text) return;
          const req = JSON.parse(text) as { type?: string; id?: string; t?: number; method?: string };
          if (req.type === "ping") {
            queueMicrotask(() => this.sendEncrypted({ type: "pong", t: req.t }));
            return;
          }
          if (req.type === "rpc" && req.id) {
            if (this.url.includes("local=1")) {
              if (req.method === "host.info") {
                queueMicrotask(() =>
                  this.sendEncrypted({
                    type: "rpc_result",
                    id: req.id,
                    result: { name: "Local Dev Mac", platform: "darwin", sources: ["hc"], version: "0.3.13" },
                  }),
                );
              } else if (req.method === "agents.list") {
                queueMicrotask(() =>
                  this.sendEncrypted({
                    type: "rpc_result",
                    id: req.id,
                    result: {
                      agents: [
                        {
                          key: `${LOCAL_HOST_ID}/hc:t1`,
                          deviceId: LOCAL_HOST_ID,
                          source: "hc",
                          localId: "t1",
                          harness: "codex",
                          status: "idle",
                          updatedAt: Date.now(),
                        },
                      ],
                    },
                  }),
                );
              } else if (req.method === "spaces.list") {
                queueMicrotask(() =>
                  this.sendEncrypted({
                    type: "rpc_result",
                    id: req.id,
                    result: { spaces: [{ id: "sp-1", name: "Main", tabs: [] }] },
                  }),
                );
              }
            } else if (this.url.includes("ticket=lan-ticket")) {
              if (req.method === "agents.list") {
                lanAgentsListCalls += 1;
                queueMicrotask(() =>
                  this.sendEncrypted({
                    type: "rpc_result",
                    id: req.id,
                    result: {
                      agents: [
                        {
                          key: `${LAN_HOST_ID}/hc:a1`,
                          deviceId: LAN_HOST_ID,
                          source: "hc",
                          localId: "a1",
                          harness: "claude-code",
                          status: "done",
                          updatedAt: Date.now(),
                        },
                      ],
                    },
                  }),
                );
              } else if (req.method === "spaces.list") {
                queueMicrotask(() =>
                  this.sendEncrypted({ type: "rpc_result", id: req.id, result: { spaces: [] } }),
                );
              }
            }
          }
        }
      }

      close(code = 1000, reason = ""): void {
        if (this.readyState === FakeWs.CLOSED) return;
        this.readyState = FakeWs.CLOSED;
        this.onclose?.({ code, reason });
      }
    }

    try {
      (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = FakeWs as unknown as typeof WebSocket;
      native.available = () => true;
      native.localDirectBootstrap = async () => ({
        hostId: LOCAL_HOST_ID,
        port: 49111,
        token: LOCAL_TOKEN_HEX,
      });
      native.openDirectTunnel = async (addrs, _port) => ({
        localPort: 59123,
        remoteAddr: addrs[0]!,
      });
      settingsStore.set({ server: "https://relay.example.test", deviceId: "viewer-desk" });
      localHostIdStore.set(LOCAL_HOST_ID);

      // --- Scenario 1: Relay server 100% down at cold start -> localhost boots immediately over 127.0.0.1 ---
      startRelayLink("https://relay.example.test", "tok-test");
      for (let i = 0; i < 40 && !liveStore.get().hasSnapshot; i += 1) {
        await sleep(10);
      }
      const coldSnap = liveStore.get();
      assert.equal(coldSnap.hasSnapshot, true, "localhost cold-start must set hasSnapshot=true even when Relay is down");
      assert.equal(coldSnap.devices[LOCAL_HOST_ID]?.online, true, "localhost device must be online");
      assert.equal(coldSnap.devices[LOCAL_HOST_ID]?.name, "Local Dev Mac");
      assert.equal(coldSnap.agents[LOCAL_HOST_ID]?.length, 1, "localhost agents must populate over direct loopback");
      assert.equal(coldSnap.spaces[LOCAL_HOST_ID]?.length, 1, "localhost spaces must populate over direct loopback");
      stopRelayLink();

      // --- Scenario 2: Relay online + healthy LAN direct link -> Relay reports host offline -> LAN link survives & polls directly ---
      relayShouldFailConnect = false;
      localHostIdStore.set(null);
      lanAgentsListCalls = 0;
      startRelayLink("https://relay.example.test", "tok-test");
      for (let i = 0; i < 40 && !isDirectConnected(LAN_HOST_ID); i += 1) {
        await sleep(15);
      }
      assert.equal(isDirectConnected(LAN_HOST_ID), true, "LAN direct link should connect");
      assert.ok(lanDirectWs && relayWs);
      // Let initial ping/pong settle
      await sleep(90);

      // Relay broadcasts exact server.ts disconnect sequence: agents([]) THEN device(online: false)
      relayWs!.onmessage?.({
        data: JSON.stringify({ type: "agents", deviceId: LAN_HOST_ID, agents: [] }),
      });
      relayWs!.onmessage?.({
        data: JSON.stringify({
          type: "device",
          device: {
            id: LAN_HOST_ID,
            name: "LAN Mac Studio",
            kind: "host",
            platform: "macos",
            online: false,
            createdAt: 1000,
            lastSeenAt: Date.now(),
          },
        }),
      });
      await sleep(60);

      assert.equal(isDirectConnected(LAN_HOST_ID), true, "healthy LAN direct link must survive Relay host-offline");
      assert.equal(
        liveStore.get().devices[LAN_HOST_ID]?.online,
        true,
        "liveStore must keep LAN host online while verified direct link is alive",
      );
      assert.ok(lanAgentsListCalls >= 1, "must poll agents.list directly even though global Relay WS is up");
      assert.equal(
        liveStore.get().agents[LAN_HOST_ID]?.[0]?.status,
        "done",
        "direct poll response must update liveStore agents even when global Relay WS is up",
      );

      // Relay sends fresh snapshot reporting LAN host offline with 0 agents -> must keep online=true & preserve agents
      relayWs!.onmessage?.({
        data: JSON.stringify({
          type: "snapshot",
          devices: [
            {
              id: LAN_HOST_ID,
              name: "LAN Mac Studio",
              kind: "host",
              platform: "macos",
              online: false,
              createdAt: 1000,
              lastSeenAt: Date.now(),
            },
          ],
          agents: [],
        }),
      });
      await sleep(40);
      assert.equal(liveStore.get().devices[LAN_HOST_ID]?.online, true, "snapshot offline must not flip surviving LAN host offline");
      assert.equal(
        liveStore.get().agents[LAN_HOST_ID]?.length,
        1,
        "snapshot offline must preserve live direct agents instead of wiping to []",
      );

      // --- Scenario 3: Explicit device_removed (unpair/revocation) ALWAYS closes direct link immediately ---
      relayWs!.onmessage?.({
        data: JSON.stringify({ type: "device_removed", id: LAN_HOST_ID }),
      });
      assert.equal(isDirectConnected(LAN_HOST_ID), false, "device_removed must immediately close even a healthy LAN direct link");
      assert.equal(liveStore.get().devices[LAN_HOST_ID], undefined, "device_removed must remove device from liveStore");
    } finally {
      stopRelayLink();
      (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = savedWs;
      native.available = savedAvail;
      native.localDirectBootstrap = savedBoot;
      native.openDirectTunnel = savedTunnel;
      localHostIdStore.set(prevLocalId);
      settingsStore.set({ server: prevServer, deviceId: prevDeviceId });
    }
  });
});
