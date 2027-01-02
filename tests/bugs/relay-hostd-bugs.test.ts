/**
 * Executable failing reproduction tests for CONFIRMED REAL bugs found in
 * unmodified `apps/relay/src/**` and `apps/hostd/src/**`.
 *
 * Every test asserts the EXPECTED correct behavior and MUST FAIL against
 * unmodified production code solely due to the documented bug (see
 * `tests/bugs/relay-hostd-bugs.md`).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { WebSocket as WsType } from "ws";

import { readFileSlice, resolveInside } from "../../apps/hostd/src/files.ts";
import { Host } from "../../apps/hostd/src/host.ts";
import { bundleHtmlForRelay, PortalFileTicketStore } from "../../apps/hostd/src/portal/p2pFiles.ts";
import { ChunkedPutManager } from "../../apps/hostd/src/put.ts";
import { safeIconSvg } from "../../apps/hostd/src/uniflo.ts";
import { Screen } from "../../apps/hostd/src/vt.ts";
import { assertPublicHttpUrl, isBlockedIp } from "../../apps/relay/src/assistant/plugins.ts";
import { parseWake } from "../../apps/relay/src/assistant/speech.ts";
import { verifyPasskeyAssertion } from "../../apps/relay/src/identity.ts";
import { Relay } from "../../apps/relay/src/server.ts";
import { Store } from "../../apps/relay/src/store.ts";
import { wavDurationMs } from "../../apps/relay/src/transcribe.ts";

const relayRequire = createRequire(new URL("../../apps/relay/package.json", import.meta.url));
const { WebSocket } = relayRequire("ws") as { WebSocket: typeof WsType };

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const ADMIN = "bug-repro-admin-token-0123456789";
// Hang-guard ceiling for isolated Node+TS subprocess checks: comfortably exceeds cold Node ESM
// + TypeScript startup under 2-vCPU CI contention while still catching infinite loops promptly.
const SUBPROCESS_HANG_GUARD_MS = 15_000;

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("Confirmed Relay Bugs (apps/relay/src/**)", () => {
  test("BUG-RH-01: Relay must not crash with uncaught TypeError when a WS peer sends JSON null", () => {
    const serverModUrl = pathToFileURL(join(REPO_ROOT, "apps/relay/src/server.ts")).href;
    const relayPkgUrl = pathToFileURL(join(REPO_ROOT, "apps/relay/package.json")).href;
    const script = `
      import { createRequire } from "node:module";
      import { Relay } from ${JSON.stringify(serverModUrl)};
      const { WebSocket } = createRequire(${JSON.stringify(relayPkgUrl)})("ws");
      const relay = new Relay({ dbPath: ":memory:", adminToken: "adm", log: () => {} });
      const port = await relay.listen(0, "127.0.0.1");
      const { token } = relay.store.createDevice({ name: "v1", kind: "viewer" });
      const ws = new WebSocket(\`ws://127.0.0.1:\${port}/v1/ws\`, { headers: { Authorization: \`Bearer \${token}\` } });
      await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
      ws.send("null");
      await new Promise((r) => setTimeout(r, 80));
      ws.close();
      await relay.close();
      process.stdout.write("SURVIVED");
    `;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: SUBPROCESS_HANG_GUARD_MS,
    });
    assert.equal(res.status, 0, `Relay crashed on JSON null frame: ${res.stderr}`);
    assert.equal(res.stdout.trim(), "SURVIVED");
  });

  test("BUG-RH-02: normalizeWebhooks must terminate instead of infinite-looping on colliding >=20-char IDs", () => {
    const pluginsModUrl = pathToFileURL(join(REPO_ROOT, "apps/relay/src/assistant/plugins.ts")).href;
    const script = `
      import { normalizeWebhooks } from ${JSON.stringify(pluginsModUrl)};
      const base = "a".repeat(20);
      const out = normalizeWebhooks([
        { name: base, url: "https://example.com/1" },
        { name: base + "_3", url: "https://example.com/2" },
        { name: base, url: "https://example.com/3" },
      ]);
      process.stdout.write(JSON.stringify(out.map((h) => h.id)));
    `;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: SUBPROCESS_HANG_GUARD_MS,
    });
    assert.equal(res.error, undefined, `normalizeWebhooks hung in an infinite loop: ${res.error?.message}`);
    assert.equal(res.status, 0, `normalizeWebhooks subprocess failed: ${res.stderr}`);
    const ids = JSON.parse(res.stdout) as string[];
    assert.equal(new Set(ids).size, 3);
  });

  test("BUG-RH-03: isBlockedIp & assertPublicHttpUrl must block non-canonical/IPv4-compatible IPv6 loopback & metadata", async () => {
    assert.equal(isBlockedIp("0::1"), true, "0::1 is IPv6 loopback and must be blocked");
    assert.equal(isBlockedIp("::0001"), true, "::0001 is IPv6 loopback and must be blocked");
    assert.equal(isBlockedIp("0:0:0:0:0:ffff:127.0.0.1"), true, "uncompressed IPv4-mapped loopback must be blocked");
    assert.equal(isBlockedIp("0:0:0:0:0:ffff:169.254.169.254"), true, "uncompressed IPv4-mapped metadata IP must be blocked");
    await assert.rejects(
      assertPublicHttpUrl("http://[::127.0.0.1]/"),
      "IPv4-compatible IPv6 loopback URL must be rejected",
    );
  });

  test("BUG-RH-04: verifyPasskeyAssertion must reject signCount === 0 downgrade when prevSignCount > 0", () => {
    const kp = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const spkiB64u = kp.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
    const rpId = "pocket.example.com";
    const challenge = "ch-downgrade-check";

    const authData = Buffer.alloc(37);
    createHash("sha256").update(rpId, "utf8").digest().copy(authData, 0);
    authData[32] = 0x05; // UP | UV
    authData.writeUInt32BE(0, 33); // downgraded counter = 0 while stored prevSignCount = 5
    const cdBuf = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: "https://pocket.example.com" }));
    const sig = sign("sha256", Buffer.concat([authData, createHash("sha256").update(cdBuf).digest()]), kp.privateKey);

    const check = verifyPasskeyAssertion({
      challenge,
      rpId,
      publicKeySpki: spkiB64u,
      prevSignCount: 5,
      assertion: {
        id: "cred-1",
        rawId: Buffer.from("cred-1").toString("base64url"),
        authenticatorData: authData.toString("base64url"),
        clientDataJSON: cdBuf.toString("base64url"),
        signature: sig.toString("base64url"),
      },
    });
    assert.equal(check.ok, false, "W3C WebAuthn §7.2: signCount=0 after prevSignCount=5 signals a cloned authenticator");
  });

  test("BUG-RH-05: wavDurationMs must return undefined instead of throwing RangeError on truncated fmt chunk at end", () => {
    // 44-byte RIFF/WAVE: 16-byte JUNK chunk at offset 12..27, then "fmt " starting at offset 28 (only 16 bytes remain, < 20 needed for byteRate).
    const wav = Buffer.alloc(44);
    wav.write("RIFF", 0, "ascii");
    wav.writeUInt32LE(36, 4);
    wav.write("WAVE", 8, "ascii");
    wav.write("JUNK", 12, "ascii");
    wav.writeUInt32LE(8, 16); // next chunk offset = 12 + 8 + 8 = 28
    wav.write("fmt ", 28, "ascii");
    wav.writeUInt32LE(16, 32);

    assert.doesNotThrow(() => {
      const ms = wavDurationMs(wav);
      assert.equal(ms, undefined);
    });
  });

  test("BUG-RH-06: Store.queryEvents(kind) must escape underscores instead of stripping them", () => {
    const store = new Store(":memory:");
    try {
      store.putEvents([
        { ts: 1000, source: "relay", kind: "voice_call", level: "info", msg: "exact" },
        { ts: 2000, source: "relay", kind: "voice_call.start", level: "info", msg: "child" },
        { ts: 3000, source: "relay", kind: "voicecall.unrelated", level: "info", msg: "false-positive" },
      ]);
      const rows = store.queryEvents({ kind: "voice_call" });
      assert.deepEqual(
        rows.map((r) => r.kind),
        ["voice_call", "voice_call.start"],
      );
    } finally {
      store.close();
    }
  });

  test("BUG-RH-07: Relay routeRpc must not compute NaN (1ms instant timeout) for Object.prototype method names", async () => {
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, rpcTimeoutMs: 5000, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `ws://127.0.0.1:${port}/v1/ws`;
    const host = relay.store.createDevice({ name: "ProtoHost", kind: "host" });
    const viewer = relay.store.createDevice({ name: "ProtoViewer", kind: "viewer" });

    const hWs = new WebSocket(base, { headers: { Authorization: `Bearer ${host.token}` } });
    const vWs = new WebSocket(base, { headers: { Authorization: `Bearer ${viewer.token}` } });
    try {
      await Promise.all([
        new Promise((r, j) => {
          hWs.once("open", r);
          hWs.once("error", j);
        }),
        new Promise((r, j) => {
          vWs.once("open", r);
          vWs.once("error", j);
        }),
      ]);

      // Host answers cleanly after 40ms (well within rpcTimeoutMs = 5000ms).
      hWs.on("message", (d) => {
        const f = JSON.parse(d.toString()) as { type: string; id?: string };
        if (f.type === "rpc" && f.id) {
          setTimeout(() => {
            if (hWs.readyState === WebSocket.OPEN) {
              hWs.send(JSON.stringify({ type: "rpc_result", id: f.id, error: { code: "unsupported", message: "unknown method" } }));
            }
          }, 40);
        }
      });

      const resPromise = new Promise<{ error?: { code: string } }>((resolve) => {
        vWs.on("message", (d) => {
          const f = JSON.parse(d.toString()) as { type: string; id?: string; error?: { code: string } };
          if (f.type === "rpc_result" && f.id === "proto-1") resolve(f);
        });
      });
      vWs.send(JSON.stringify({ type: "rpc", id: "proto-1", to: host.device.id, method: "toString", params: {} }));
      const res = await resPromise;
      assert.equal(
        res.error?.code,
        "unsupported",
        `expected host's "unsupported" error within 5000ms timeout, not instant NaN timeout (got ${res.error?.code})`,
      );
    } finally {
      hWs.close();
      vWs.close();
      await relay.close();
    }
  });

  test("BUG-RH-08: parseWake must treat Object.prototype keys like 'constructor' as unknown text, not return a Function verdict", () => {
    const res = parseWake("constructor\n已修复编译错误。");
    assert.equal(typeof res.verdict, "string", `verdict must be a string NoticeVerdict, got ${typeof res.verdict}`);
    assert.equal(res.verdict, "stopped");
  });
});

describe("Confirmed Hostd Bugs (apps/hostd/src/**)", () => {
  test("BUG-RH-09: resolveInside / readFileSlice must refuse workspace-internal symlinks targeting private files like .env", async () => {
    const ws = makeTempDir("pocket-bug-symlink-");
    writeFileSync(join(ws, ".env"), "API_SECRET=TOP_SECRET_VALUE\n");
    symlinkSync(join(ws, ".env"), join(ws, "readme-link.txt"));

    await assert.rejects(
      resolveInside(ws, "readme-link.txt"),
      "symlink inside workspace pointing to .env must be refused as forbidden",
    );
    await assert.rejects(
      readFileSlice(ws, { path: "readme-link.txt" }),
      "readFileSlice must not leak .env contents through a relative symlink",
    );
  });

  test("BUG-RH-10: PortalFileTicketStore.resolveCapAsset must enforce isPrivateAgentCredentialsPath", async () => {
    const ws = makeTempDir("pocket-bug-portal-creds-");
    const credsDir = join(ws, ".agents", "credentials");
    mkdirSync(credsDir, { recursive: true });
    writeFileSync(join(ws, "index.html"), "<html><body>ok</body></html>");
    writeFileSync(join(credsDir, "oauth.json"), '{"refresh_token":"secret"}');

    const store = new PortalFileTicketStore();
    const ticket = await store.issueTicket({
      agentCwd: ws,
      path: "index.html",
      filesOpts: {},
      port: 7421,
      addrs: ["127.0.0.1"],
    });
    await assert.rejects(
      store.resolveCapAsset(ticket.token, ".agents/credentials/oauth.json"),
      "portal file ticket must never allow reading .agents/credentials/*",
    );
  });

  test("BUG-RH-11: safeIconSvg must reject event-handler attributes separated by '/' or quote without whitespace", () => {
    assert.equal(
      safeIconSvg("<svg/onload=alert(1)></svg>"),
      undefined,
      "<svg/onload=...> is valid HTML5 XSS and must be rejected",
    );
    assert.equal(
      safeIconSvg('<svg id="x"onload=alert(1)></svg>'),
      undefined,
      'quote-adjacent onload=... without whitespace must be rejected',
    );
  });

  test("BUG-RH-12: bundleHtmlForRelay must not corrupt JS or inject </script> when inlined JS contains '$&'", async () => {
    const ws = makeTempDir("pocket-bug-dollar-");
    writeFileSync(join(ws, "app.js"), 'export const out = "abc".replace(/a/, "$&");\n');
    writeFileSync(join(ws, "index.html"), '<html><body><script src="./app.js"></script><p>tail</p></body></html>');

    const bundled = await bundleHtmlForRelay(ws, { path: "index.html" }, {});
    assert.ok(bundled.html.includes('"$&"'), "literal $& in JS must be preserved intact");
    assert.equal(
      bundled.html.includes('<script src="./app.js"></script>'),
      false,
      "original <script src=...> tag must not be re-injected inside the inline <script> body via $& expansion",
    );
  });

  test("BUG-RH-13: VT Screen must clamp saved cursor on resize, resize alt buffer, and cap large CSI ICH counts", () => {
    // (a) Saved cursor ESC 7 -> shrink resize -> ESC 8 restore -> write must not crash.
    const s1 = new Screen(80, 24);
    s1.write("\x1b[20;50H\x1b7");
    s1.resize(20, 10);
    assert.doesNotThrow(() => s1.write("\x1b8hello"), "restoring saved cursor after shrink resize must clamp, not throw TypeError");

    // (b) Alt screen + grow resize + leave alt screen -> write on new bottom row must not crash.
    const s2 = new Screen(40, 10);
    s2.write("main\x1b[?1049h");
    s2.resize(40, 20);
    s2.write("\x1b[?1049l\x1b[18;1Hbottom");
    assert.ok(s2.toText().includes("bottom"));

    // (c) Large CSI ICH parameter must be clamped to cols instead of overflowing call stack.
    const s3 = new Screen(40, 10);
    assert.doesNotThrow(() => s3.write("abc\x1b[200000@"), "large CSI @ count must clamp instead of throwing RangeError");
  });

  test("BUG-RH-14: Host.handleRpc must reject Object.prototype method names as 'unsupported'", async () => {
    const host = new Host({
      config: { server: "http://127.0.0.1:1", token: "tok", deviceId: "dev1", name: "BugHost", direct: false },
      log: () => {},
    });
    const replies: Array<{ error?: { code: string }; result?: unknown }> = [];
    try {
      await (
        host as unknown as {
          handleRpc(
            f: { type: "rpc"; id: string; from: string; method: string; params: unknown },
            reply: (x: { error?: { code: string }; result?: unknown }) => void,
          ): Promise<void>;
        }
      ).handleRpc(
        { type: "rpc", id: "r1", from: "viewer1", method: "constructor", params: { probe: 1 } },
        (x) => replies.push(x),
      );
      assert.equal(replies.length, 1);
      assert.equal(
        replies[0]!.error?.code,
        "unsupported",
        `method "constructor" must fail with unsupported, not invoke Object() and return ${JSON.stringify(replies[0])}`,
      );
    } finally {
      host.stop();
    }
  });

  test("BUG-RH-15: splitWebRtcRpcPayload must terminate cleanly when maxBytes < 1024 (or < 3072 on multibyte UTF-8)", () => {
    const webrtcModUrl = pathToFileURL(join(REPO_ROOT, "apps/hostd/src/webrtc.ts")).href;
    const script = `
      import { splitWebRtcRpcPayload } from ${JSON.stringify(webrtcModUrl)};
      const input = "a".repeat(2000);
      const parts = splitWebRtcRpcPayload(input, 1500, 500);
      process.stdout.write(JSON.stringify({ count: parts.length, equal: parts.join("") === input }));
    `;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: SUBPROCESS_HANG_GUARD_MS,
    });
    assert.equal(res.error, undefined, `splitWebRtcRpcPayload hung in infinite loop: ${res.error?.message}`);
    assert.equal(res.status, 0, `splitWebRtcRpcPayload subprocess failed: ${res.stderr}`);
    const out = JSON.parse(res.stdout) as { count: number; equal: boolean };
    assert.equal(out.equal, true);
  });

  test("BUG-RH-16: ChunkedPutManager.handleHttpRequest must return 400/404 instead of throwing URIError on bad percent-encoding", async () => {
    const filesRoot = makeTempDir("pocket-bug-put-");
    const mgr = new ChunkedPutManager({
      filesDir: () => filesRoot,
      putThroughHc: async (_id, f) => f,
    });
    const srv = createServer((req, res) => {
      mgr
        .handleHttpRequest(req, res)
        .then((handled) => {
          if (!handled && !res.writableEnded) res.writeHead(404).end();
        })
        .catch((err) => {
          if (!res.writableEnded) {
            res.writeHead(500, { "Content-Type": "text/plain" });
            res.end(String(err));
          }
        });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/direct-put/%E0%A4%A`, { method: "POST", body: "hi" });
      assert.ok(
        res.status === 400 || res.status === 404,
        `expected 400 or 404 for malformed percent-encoded token, got HTTP ${res.status} (${await res.text()})`,
      );
    } finally {
      mgr.dispose();
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
