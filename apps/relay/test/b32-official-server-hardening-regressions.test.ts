/**
 * Regression Tests for B-32 Cross-QA Blockers (`#225` / `#227`).
 *
 * 1. [P0] Mid-stream errors in `GET /v1/files-fast/stream` after `200 OK` headers are sent
 *    (`409 file_modified` or `503 host_offline`) MUST destroy the response stream promptly,
 *    never throw `ERR_HTTP_HEADERS_SENT`, never hang the HTTP client, and never leak sockets.
 * 2. [P1] Per-IP WebSocket connection limiter (`RELAY_MAX_CONNECTIONS_PER_IP`) MUST NOT leak
 *    connection slots on `403`/`503` rejections under `allowHalfOpen: true` TCP peers or on
 *    already-destroyed sockets, and must still reject genuine excess concurrent upgrades with `429`.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import { Relay, type RelayOptions } from "../src/server.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startTestRelay(opts?: Partial<RelayOptions>) {
  const dir = mkdtempSync(join(tmpdir(), "hp-b32-qa-reg-"));
  const dbPath = join(dir, "relay.db");
  const logs: string[] = [];
  const relay = new Relay({
    dbPath,
    log: (msg) => logs.push(msg),
    releasePollIntervalMs: 0,
    ...opts,
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  relay.setPublicUrl(baseUrl);
  cleanups.push(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { relay, port, baseUrl, wsBaseUrl: `ws://127.0.0.1:${port}`, logs };
}

function createOAuthSession(relay: Relay, providerUserId: string) {
  const { account } = relay.official.oauthStore.upsertAccountForIdentity({
    provider: "github",
    providerUserId,
    displayName: `User ${providerUserId}`,
    email: `${providerUserId}@tenant.example`,
    emailVerified: true,
    username: `u_${providerUserId}`,
  });
  const { sessionToken } = relay.official.oauthStore.issueSession(account, "github", 3600);
  return { account, sessionToken };
}

async function openWs(wsUrl: string, token: string): Promise<WebSocket> {
  const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`WS open timeout: ${wsUrl}`)), 5_000);
    t.unref?.();
    ws.once("open", () => {
      clearTimeout(t);
      resolve();
    });
    ws.once("error", (err) => {
      clearTimeout(t);
      reject(err);
    });
  });
  cleanups.push(
    () =>
      new Promise<void>((done) => {
        if (ws.readyState === WebSocket.CLOSED) return done();
        ws.once("close", () => done());
        ws.close();
      }),
  );
  return ws;
}

/** Sends a raw HTTP/1.1 WebSocket upgrade over an `allowHalfOpen: true` TCP socket without sending client FIN. */
async function sendHalfOpenUpgrade(
  port: number,
  path: string,
  token: string,
): Promise<{ statusLine: string; headersText: string; socket: Socket; serverSentFin: boolean }> {
  return new Promise((resolve, reject) => {
    const sock = netConnect({ port, host: "127.0.0.1", allowHalfOpen: true });
    cleanups.push(() => {
      if (!sock.destroyed) sock.destroy();
    });
    let raw = "";
    let serverSentFin = false;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const headerEnd = raw.indexOf("\r\n\r\n");
      const head = headerEnd >= 0 ? raw.slice(0, headerEnd) : raw;
      const lines = head.split("\r\n");
      resolve({
        statusLine: lines[0] ?? "",
        headersText: lines.slice(1).join("\r\n"),
        socket: sock,
        serverSentFin,
      });
    };

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`Half-open upgrade timeout for ${path}; received=${JSON.stringify(raw)}`));
      }
    }, 5_000);
    timer.unref?.();

    sock.once("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    sock.on("data", (chunk) => {
      raw += chunk.toString("utf8");
    });
    sock.once("end", () => {
      serverSentFin = true;
      // Deliberately do NOT call sock.end() here so the TCP connection stays half-open from client perspective.
      finish();
    });
    sock.once("connect", () => {
      const wsKey = randomBytes(16).toString("base64");
      sock.write(
        [
          `GET ${path} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${wsKey}`,
          "Sec-WebSocket-Version: 13",
          `Authorization: Bearer ${token}`,
          "",
          "",
        ].join("\r\n"),
      );
    });
  });
}

/** Issues an HTTP GET and resolves when the stream ends OR aborts, bounded by a short timeout (detects hangs). */
async function readRawHttpStream(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ statusCode: number; bytesReceived: number; truncatedOrAborted: boolean }> {
  return new Promise((resolve, reject) => {
    let statusCode = 0;
    let bytesReceived = 0;
    let declaredLength = -1;
    let settled = false;

    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
      statusCode = res.statusCode ?? 0;
      const cl = Number(res.headers["content-length"] ?? "");
      if (Number.isFinite(cl) && cl >= 0) declaredLength = cl;

      res.on("data", (chunk: Buffer) => {
        bytesReceived += chunk.byteLength;
      });
      res.once("aborted", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ statusCode, bytesReceived, truncatedOrAborted: true });
        }
      });
      res.once("error", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ statusCode, bytesReceived, truncatedOrAborted: true });
        }
      });
      res.once("end", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const truncated = declaredLength > 0 && bytesReceived < declaredLength;
          resolve({ statusCode, bytesReceived, truncatedOrAborted: truncated });
        }
      });
    });

    req.once("error", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ statusCode, bytesReceived, truncatedOrAborted: true });
      }
    });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        req.destroy();
        reject(new Error(`HTTP stream hung after ${bytesReceived} bytes (status=${statusCode})`));
      }
    }, 5_000);
    timer.unref?.();

    req.end();
  });
}

describe("B-32 Cross-QA P0/P1 Hardening Regressions", () => {
  it("P0: destroys /v1/files-fast/stream immediately on mid-stream 409 file_modified or 503 host disconnect with zero ERR_HTTP_HEADERS_SENT and zero hang", async () => {
    const adminToken = `adm_${randomBytes(24).toString("hex")}`;
    const { relay, port, baseUrl, wsBaseUrl, logs } = await startTestRelay({ adminToken });

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUncaught);
    cleanups.push(() => {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUncaught);
    });

    const alice = createOAuthSession(relay, "alice-stream-err");
    const pairCodeRes = await fetch(`${baseUrl}/v1/auth/pair-code`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "host" }),
    });
    const { code } = (await pairCodeRes.json()) as { code: string };
    const hostPair = (await (
      await fetch(`${baseUrl}/v1/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, kind: "host", name: "Stream Host", platform: "linux" }),
      })
    ).json()) as { device: { id: string }; token: string };

    const totalSize = 512 * 1024;
    const chunk0 = randomBytes(256 * 1024);
    let mode: "modify_chunk2" | "drop_chunk2" = "modify_chunk2";

    const attachHostHandler = (ws: WebSocket) => {
      ws.on("message", (raw, isBinary) => {
        if (isBinary) return;
        const frame = JSON.parse(raw.toString("utf8")) as {
          type?: string;
          id?: string;
          method?: string;
          params?: { path?: string; offset?: number };
        };
        if (frame.type !== "rpc" || frame.method !== "files.readChunk" || !frame.id) return;
        const offset = Number(frame.params?.offset ?? 0);
        if (offset === 0) {
          ws.send(
            JSON.stringify({
              type: "rpc_result",
              id: frame.id,
              result: {
                path: frame.params?.path ?? "big.bin",
                size: totalSize,
                mtime: 1_760_000_000_000,
                offset: 0,
                bytes: chunk0.length,
                eof: false,
                mime: "application/octet-stream",
                base64: chunk0.toString("base64"),
              },
            }),
          );
          return;
        }
        if (mode === "modify_chunk2") {
          // Mutated mtime triggers 409 file_modified AFTER 200 OK headers & chunk 0 were already sent.
          ws.send(
            JSON.stringify({
              type: "rpc_result",
              id: frame.id,
              result: {
                path: frame.params?.path ?? "big.bin",
                size: totalSize,
                mtime: 1_760_000_009_999,
                offset,
                bytes: 0,
                eof: true,
                mime: "application/octet-stream",
                base64: "",
              },
            }),
          );
        } else {
          // Drop host WS mid-stream to trigger host offline (503) after headers sent.
          ws.terminate();
        }
      });
    };

    const hostWs1 = await openWs(`${wsBaseUrl}/v1/ws`, hostPair.token);
    attachHostHandler(hostWs1);

    // Case 1: 409 file_modified mid-stream
    const res409 = await readRawHttpStream(
      port,
      `/v1/files-fast/stream?deviceId=${encodeURIComponent(hostPair.device.id)}&path=big.bin`,
      { Authorization: `Bearer ${alice.sessionToken}` },
    );
    assert.equal(res409.statusCode, 200);
    assert.equal(res409.truncatedOrAborted, true, "client must receive prompt stream abort instead of hanging");
    assert.ok(res409.bytesReceived < totalSize);

    // Case 2: host drops mid-stream (503)
    mode = "drop_chunk2";
    const res503 = await readRawHttpStream(
      port,
      `/v1/files-fast/stream?deviceId=${encodeURIComponent(hostPair.device.id)}&path=big.bin`,
      { Authorization: `Bearer ${alice.sessionToken}` },
    );
    assert.equal(res503.statusCode, 200);
    assert.equal(res503.truncatedOrAborted, true, "client must terminate promptly when host drops mid-stream");

    // Relay stays healthy with ZERO ERR_HTTP_HEADERS_SENT in logs or uncaught errors
    const health = await fetch(`${baseUrl}/v1/health`);
    assert.equal(health.status, 200);
    assert.equal(uncaught.length, 0, `expected zero uncaught errors, got ${uncaught.length}`);
    assert.equal(
      logs.some((line) => line.includes("ERR_HTTP_HEADERS_SENT")),
      false,
      `relay logs must never contain ERR_HTTP_HEADERS_SENT: ${logs.join("\n")}`,
    );
  });

  it("P1: per-IP WS connection limiter never leaks on 403/503 half-open TCP rejections and still caps genuine concurrent WS at 429", async () => {
    const adminToken = `adm_${randomBytes(24).toString("hex")}`;
    // `live` is intentionally unset so /v1/assistant/live returns 503 Service Unavailable.
    const { relay, port, baseUrl, wsBaseUrl } = await startTestRelay({
      adminToken,
      official: { maxConnectionsPerIp: 2 },
    });

    const alice = createOAuthSession(relay, "alice-ws-cap");
    const viewerRes = await fetch(`${baseUrl}/v1/auth/device`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "viewer", name: "Viewer Cap", platform: "macos" }),
    });
    const viewer = (await viewerRes.json()) as { device: { id: string }; token: string };

    const hostCode = ((await (
      await fetch(`${baseUrl}/v1/auth/pair-code`, {
        method: "POST",
        headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "host" }),
      })
    ).json()) as { code: string }).code;
    const host = (await (
      await fetch(`${baseUrl}/v1/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: hostCode, kind: "host", name: "Host Cap", platform: "linux" }),
      })
    ).json()) as { device: { id: string }; token: string };

    // 1. Trigger 3 half-open 403 Forbidden upgrades (host token on viewer-only /v1/notify)
    for (let i = 0; i < 3; i += 1) {
      const r = await sendHalfOpenUpgrade(port, "/v1/notify", host.token);
      assert.match(r.statusLine, /^HTTP\/1\.1 403 Forbidden/);
      assert.match(r.headersText, /Connection:\s*close/i);
      assert.equal(r.serverSentFin, true);
    }

    // 2. Trigger 3 half-open 503 Service Unavailable upgrades (viewer token on unconfigured /v1/assistant/live)
    for (let i = 0; i < 3; i += 1) {
      const r = await sendHalfOpenUpgrade(port, "/v1/assistant/live", viewer.token);
      assert.match(r.statusLine, /^HTTP\/1\.1 503 Service Unavailable/);
      assert.match(r.headersText, /Connection:\s*close/i);
      assert.equal(r.serverSentFin, true);
    }

    // Active per-IP count MUST remain 0 even while all 6 half-open client sockets remain unclosed!
    assert.equal(relay.official.ipConnTracker.activeCount("127.0.0.1"), 0);

    // 3. Two legitimate concurrent WS connections MUST succeed (not mis-rejected as 429)
    const ws1 = await openWs(`${wsBaseUrl}/v1/ws`, host.token);
    const ws2 = await openWs(`${wsBaseUrl}/v1/ws`, viewer.token);
    assert.equal(relay.official.ipConnTracker.activeCount("127.0.0.1"), 2);

    // 4. A 3rd concurrent WS from the same IP IS rejected with 429 Too Many Requests
    const thirdStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const ws3 = new WebSocket(`${wsBaseUrl}/v1/ws`, {
        headers: { Authorization: `Bearer ${viewer.token}` },
      });
      ws3.once("unexpected-response", (_req, res) => {
        res.resume();
        resolveStatus(res.statusCode ?? 0);
      });
      ws3.once("open", () => {
        ws3.close();
        resolveStatus(101);
      });
      ws3.once("error", () => {});
      setTimeout(() => rejectStatus(new Error("timeout waiting for 429")), 5_000).unref?.();
    });
    assert.equal(thirdStatus, 429);

    // Closing both sockets returns activeCount to 0 cleanly
    const waitZeroActive = async (maxTurns = 50): Promise<number> => {
      for (let i = 0; i < maxTurns; i += 1) {
        if (relay.official.ipConnTracker.activeCount("127.0.0.1") === 0) return 0;
        await new Promise((r) => setImmediate(r));
      }
      return relay.official.ipConnTracker.activeCount("127.0.0.1");
    };
    await Promise.all([
      new Promise<void>((done) => {
        ws1.once("close", () => done());
        ws1.close();
      }),
      new Promise<void>((done) => {
        ws2.once("close", () => done());
        ws2.close();
      }),
    ]);
    assert.equal(await waitZeroActive(), 0);
  });
});
