/**
 * Permanent P0 Security Regression Suite (`v0.3.46-beta.11` / Issue #110):
 *
 * Covers:
 *   #1 Federation outbound SSRF DNS Rebinding TOCTOU defense via IP-pinned HTTP(S) transport
 *   #3 Strict Bearer-only `adminToken` authentication (URL `?token=<adminToken>` always returns 401)
 *   #4 Tightened `PUT /v1/tea/federation/config` authorization (admin or primary/owner viewer only;
 *      secondary viewer strictly 403 forbidden without mutating global Hub URL)
 *   #8 Full-lifecycle federation outbound timeout covering headers + response body read
 *      with zero leaked `activeControllers` or hanging sockets
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import http, { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { WebSocket } from "ws";
import { Relay } from "../src/server.ts";
import { authenticateAdminBearerOnly, authenticateRequest } from "../src/httpAuth.ts";
import {
  createPinnedLookup,
  pinnedFederationRequest,
  resolvePinnedFederationAddresses,
} from "../src/pinnedFederationHttp.ts";
import { isBlockedIp } from "../src/assistant/plugins.ts";
import {
  federationFetchJson,
  isLoopbackIpAddress,
  validateFederationRelayUrl,
} from "../src/teaFederation.ts";

async function startRelay(dir: string, name: string, adminToken: string) {
  const dbPath = path.join(dir, `${name}.db`);
  const relay = new Relay({
    dbPath,
    adminToken,
    log: () => {},
    releasePollIntervalMs: 0,
    federationAllowLoopback: true,
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  relay.setPublicUrl(baseUrl);
  return { relay, port, baseUrl };
}

async function listenHttp(
  handler: http.RequestListener,
): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  const server = createServer(handler);
  const sockets = new Set<import("node:net").Socket>();
  server.on("connection", (sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve(addr.port);
    });
  });
  return {
    server,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

describe("P0 Issue #110: Federation SSRF Pinning, Bearer-Only Admin Auth, Config Owner Gate & Body Timeout", () => {
  test("#1 DNS Rebinding TOCTOU: single SSRF lookup pins TCP socket, preserves Host/SNI, and never performs a second lookup", async (t) => {
    let observedHostHeader = "";
    const srv = await listenHttp((req, res) => {
      observedHostHeader = String(req.headers.host ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, pinned: true }));
    });
    t.after(() => srv.close());

    // 1a. Live loopback federationFetchJson with hostname "localhost" (not IP literal):
    // Call 1 returns 127.0.0.1; Call 2 would rebind to cloud metadata 169.254.169.254!
    let lookupCalls = 0;
    const rebindingLookup = async (host: string) => {
      lookupCalls += 1;
      assert.equal(host, "localhost");
      if (lookupCalls === 1) {
        return [{ address: "127.0.0.1", family: 4 }];
      }
      return [{ address: "169.254.169.254", family: 4 }];
    };

    const result = await federationFetchJson<{ ok: boolean; pinned: boolean }>({
      targetRelayUrl: `http://localhost:${srv.port}`,
      method: "GET",
      pathWithQuery: "/v1/tea/federation/info",
      allowLoopbackForTest: true,
      lookup: rebindingLookup,
    });

    assert.deepEqual(result, { ok: true, pinned: true });
    assert.equal(lookupCalls, 1, "DNS lookup MUST execute strictly once (zero TOCTOU re-resolution)");
    assert.equal(observedHostHeader, `localhost:${srv.port}`);

    // 1b. Live TCP pinnedFederationRequest with unresolvable RFC 2606 `.test` domain proves
    // Node's TCP socket connects strictly to pinnedAddresses without touching OS DNS!
    const pinnedRes = await pinnedFederationRequest({
      url: new URL(`http://rebind-nxdomain.example.test:${srv.port}/v1/tea/federation/info`),
      pinnedAddresses: [{ address: "127.0.0.1", family: 4 }],
      method: "GET",
      headers: { accept: "application/json" },
      maxResponseBytes: 64 * 1024,
    });
    assert.equal(pinnedRes.status, 200);
    assert.deepEqual(JSON.parse(pinnedRes.text), { ok: true, pinned: true });
    assert.equal(observedHostHeader, `rebind-nxdomain.example.test:${srv.port}`);

    // Production HTTPS mode: verify TLS SNI servername, rejectUnauthorized, agent:false, and pinned lookup IP
    let prodLookupCalls = 0;
    let capturedProtocol = "";
    let capturedOptions: (http.RequestOptions & { servername?: string; rejectUnauthorized?: boolean }) | null = null;
    const prodRebindingLookup = async () => {
      prodLookupCalls += 1;
      if (prodLookupCalls === 1) return [{ address: "203.0.113.42", family: 4 }];
      return [{ address: "169.254.169.254", family: 4 }];
    };

    const prodResult = await federationFetchJson<{ prod: boolean }>({
      targetRelayUrl: "https://relay-peer.example.com",
      method: "GET",
      pathWithQuery: "/v1/tea/federation/info",
      allowLoopbackForTest: false,
      lookup: prodRebindingLookup,
      requestImpl: (protocol, options, onResponse) => {
        capturedProtocol = protocol;
        capturedOptions = options as http.RequestOptions & { servername?: string; rejectUnauthorized?: boolean };
        const fakeReq = Object.assign(new EventEmitter(), {
          destroyed: false,
          destroy() {
            fakeReq.destroyed = true;
            return fakeReq;
          },
          end() {
            const fakeRes = Object.assign(new EventEmitter(), {
              destroyed: false,
              complete: true,
              statusCode: 200,
              destroy() {
                fakeRes.destroyed = true;
                return fakeRes;
              },
            });
            queueMicrotask(() => {
              onResponse(fakeRes as unknown as http.IncomingMessage);
              fakeRes.emit("data", Buffer.from(JSON.stringify({ prod: true }), "utf8"));
              fakeRes.emit("end");
            });
            return fakeReq;
          },
        });
        return fakeReq as unknown as http.ClientRequest;
      },
    });

    assert.deepEqual(prodResult, { prod: true });
    assert.equal(prodLookupCalls, 1);
    assert.equal(capturedProtocol, "https:");
    assert.equal(capturedOptions!.servername, "relay-peer.example.com");
    assert.equal(capturedOptions!.rejectUnauthorized, true);
    assert.equal(capturedOptions!.agent, false);
    assert.equal(typeof capturedOptions!.lookup, "function");

    // Probe the pinned lookup callback directly in both single and `{ all: true }` modes
    const pinnedLookup = capturedOptions!.lookup!;
    const singleResolved = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      pinnedLookup("relay-peer.example.com", {}, (err, address, family) => {
        if (err) reject(err);
        else resolve({ address: String(address), family: Number(family) });
      });
    });
    assert.deepEqual(singleResolved, { address: "203.0.113.42", family: 4 });

    const allResolved = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
      pinnedLookup("relay-peer.example.com", { all: true }, (err, addresses) => {
        if (err) reject(err);
        else resolve(addresses as unknown as Array<{ address: string; family: number }>);
      });
    });
    assert.deepEqual(allResolved, [{ address: "203.0.113.42", family: 4 }]);

    // Mismatched hostname MUST be rejected by pinned lookup
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          createPinnedLookup("relay-peer.example.com", [{ address: "203.0.113.42", family: 4 }])(
            "evil.example.com",
            {},
            (err, addr) => (err ? reject(err) : resolve(addr)),
          );
        }),
      /unexpected hostname/,
    );

    // Requested address family mismatch (IPv6 requested on IPv4-only pinned set) MUST fail with ENOTFOUND (never wrong-family fallback)
    const ipv4OnlyLookup = createPinnedLookup("relay-peer.example.com", [{ address: "203.0.113.42", family: 4 }]);
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          ipv4OnlyLookup("relay-peer.example.com", { family: 6 }, (err, addr) => (err ? reject(err) : resolve(addr)));
        }),
      (err: NodeJS.ErrnoException) => {
        assert.equal(err.code, "ENOTFOUND");
        return true;
      },
    );
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          ipv4OnlyLookup("relay-peer.example.com", { family: 6, all: true }, (err, addrs) =>
            err ? reject(err) : resolve(addrs),
          );
        }),
      (err: NodeJS.ErrnoException) => {
        assert.equal(err.code, "ENOTFOUND");
        return true;
      },
    );

    // Layer 1 defense-in-depth: resolvePinnedFederationAddresses itself rejects literal private/link-local IPs
    await assert.rejects(
      () =>
        resolvePinnedFederationAddresses({
          host: "169.254.169.254",
          loopback: false,
          allowLoopback: false,
          lookup: async () => [],
          hasCustomLookup: true,
          isBlockedIp,
          isLoopbackIp: isLoopbackIpAddress,
          invalidMsg: "blocked private IP",
          dnsFailedMsg: "dns failed",
          emptyDnsMsg: "empty dns",
        }),
      (err: Error & { code?: string }) => {
        assert.equal(err.code, "private_relay_unreachable");
        return true;
      },
    );

    // Production mode rejects private/NAT64/metadata DNS records before creating any socket
    for (const badIp of ["127.0.0.1", "169.254.169.254", "10.0.0.8", "::ffff:127.0.0.1", "64:ff9b::127.0.0.1"]) {
      await assert.rejects(
        () =>
          validateFederationRelayUrl("https://evil-dns.example.com", {
            allowLoopbackForTest: false,
            lookup: async () => [{ address: badIp, family: badIp.includes(":") ? 6 : 4 }],
          }),
        /本机或内网/,
        `Prod validation must reject DNS record ${badIp}`,
      );
    }
  });

  test("#3 Forbid adminToken via URL ?token= across admin, device, and federation endpoints (Bearer-only)", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-issue110-admin-auth-"));
    const adminToken = "admin-secret-issue110-9876543210";
    const node = await startRelay(dir, "admin-auth", adminToken);
    const sockets: WebSocket[] = [];
    t.after(async () => {
      for (const s of sockets) s.terminate();
      await node.relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const viewer = node.relay.store.createDevice({ kind: "viewer", name: "Owner Phone" });

    // Unit check: authenticateAdminBearerOnly & authenticateRequest physically forbid query adminToken
    const queryReq = { headers: {} } as http.IncomingMessage;
    const queryUrl = new URL(`${node.baseUrl}/v1/admin/overview?token=${encodeURIComponent(adminToken)}`);
    assert.equal(authenticateAdminBearerOnly(queryReq, adminToken), null);
    assert.deepEqual(
      authenticateRequest(queryReq, queryUrl, {
        adminToken,
        deviceByToken: (tok) => node.relay.store.deviceByToken(tok),
      }),
      { kind: "none" },
    );

    // Bearer header with wrong token + valid query device token MUST NOT fall back to query token
    const badBearerWithValidQuery = { headers: { authorization: "Bearer wrong-token" } } as http.IncomingMessage;
    const devQueryUrl = new URL(`${node.baseUrl}/v1/devices?token=${encodeURIComponent(viewer.token)}`);
    assert.deepEqual(
      authenticateRequest(badBearerWithValidQuery, devQueryUrl, {
        adminToken,
        deviceByToken: (tok) => node.relay.store.deviceByToken(tok),
      }),
      { kind: "none" },
    );

    // Live HTTP routes with ?token=<adminToken> -> ALL strictly 401
    const q = encodeURIComponent(adminToken);
    const adminQueryEndpoints: Array<{ method: string; path: string; body?: string }> = [
      { method: "GET", path: `/v1/admin/overview?token=${q}` },
      { method: "GET", path: `/v1/devices?token=${q}` },
      { method: "GET", path: `/v1/tea/federation/config?token=${q}` },
      {
        method: "PUT",
        path: `/v1/tea/federation/config?token=${q}`,
        body: JSON.stringify({ federationHubUrl: "" }),
      },
    ];
    for (const ep of adminQueryEndpoints) {
      const res = await fetch(`${node.baseUrl}${ep.path}`, {
        method: ep.method,
        ...(ep.body ? { headers: { "content-type": "application/json" }, body: ep.body } : {}),
      });
      assert.equal(
        res.status,
        401,
        `${ep.method} ${ep.path.split("?")[0]} with ?token=<adminToken> MUST return 401, got ${res.status}`,
      );
    }

    // Same endpoints with Authorization: Bearer <adminToken> -> ALL strictly 200
    const bearerHeaders = { authorization: `Bearer ${adminToken}` };
    assert.equal((await fetch(`${node.baseUrl}/v1/admin/overview`, { headers: bearerHeaders })).status, 200);
    assert.equal((await fetch(`${node.baseUrl}/v1/devices`, { headers: bearerHeaders })).status, 200);
    assert.equal((await fetch(`${node.baseUrl}/v1/tea/federation/config`, { headers: bearerHeaders })).status, 200);
    assert.equal(
      (
        await fetch(`${node.baseUrl}/v1/tea/federation/config`, {
          method: "PUT",
          headers: { ...bearerHeaders, "content-type": "application/json" },
          body: JSON.stringify({ federationHubUrl: "" }),
        })
      ).status,
      200,
    );

    // Existing viewer WebSocket `?token=<deviceToken>` compatibility remains intact
    const ws = new WebSocket(`${node.baseUrl.replace(/^http/, "ws")}/v1/ws?token=${encodeURIComponent(viewer.token)}`);
    sockets.push(ws);
    const welcomed = await new Promise<boolean>((resolve, reject) => {
      ws.once("error", reject);
      ws.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as { type?: string };
        if (frame.type === "welcome") resolve(true);
      });
    });
    assert.equal(welcomed, true);
  });

  test("#4 PUT /v1/tea/federation/config permits only admin (Bearer) or primary/first-paired viewer; secondary viewer gets 403", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-issue110-fed-cfg-auth-"));
    const adminToken = "admin-fed-cfg-1122334455";
    const node = await startRelay(dir, "fed-cfg", adminToken);
    const hub = await startRelay(dir, "fed-hub", "admin-hub-9988776655");
    t.after(async () => {
      await node.relay.close();
      await hub.relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Create owner viewer first, then secondary viewer whose name sorts alphabetically earlier ("AAA...")
    // in the same millisecond to prove ordering uses `(created_at ASC, rowid ASC)`, NOT alphabetical name!
    const owner = node.relay.store.createDevice({ kind: "viewer", name: "ZZZ Owner Mac" });
    const secondary = node.relay.store.createDevice({ kind: "viewer", name: "AAA Secondary Viewer" });
    const hostDev = node.relay.store.createDevice({ kind: "host", name: "Build Host" });

    assert.equal(node.relay.store.getPrimaryViewerDeviceId(), owner.device.id);

    // Secondary viewer MUST receive 403 forbidden and MUST NOT mutate global federationHubUrl
    const secPut = await fetch(`${node.baseUrl}/v1/tea/federation/config`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secondary.token}`,
      },
      body: JSON.stringify({ federationHubUrl: hub.baseUrl }),
    });
    assert.equal(secPut.status, 403);
    const secErr = (await secPut.json()) as { error?: { code?: string } };
    assert.equal(secErr.error?.code, "forbidden");

    // Verify setting was NOT mutated
    const afterSecGet = (await (
      await fetch(`${node.baseUrl}/v1/tea/federation/config`, {
        headers: { authorization: `Bearer ${owner.token}` },
      })
    ).json()) as { federationHubUrl?: string };
    assert.equal(afterSecGet.federationHubUrl, "");

    // Host device MUST be rejected (401)
    const hostPut = await fetch(`${node.baseUrl}/v1/tea/federation/config`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${hostDev.token}`,
      },
      body: JSON.stringify({ federationHubUrl: hub.baseUrl }),
    });
    assert.equal(hostPut.status, 401);

    // Owner (primary/first-paired viewer) succeeds with 200
    const ownerPut = await fetch(`${node.baseUrl}/v1/tea/federation/config`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${owner.token}`,
      },
      body: JSON.stringify({ federationHubUrl: hub.baseUrl }),
    });
    assert.equal(ownerPut.status, 200);
    const ownerJson = (await ownerPut.json()) as { federationHubUrl?: string };
    assert.equal(ownerJson.federationHubUrl, hub.baseUrl);

    // Admin via Bearer succeeds with 200 and clears hub URL
    const adminPut = await fetch(`${node.baseUrl}/v1/tea/federation/config`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ federationHubUrl: "" }),
    });
    assert.equal(adminPut.status, 200);
    const adminJson = (await adminPut.json()) as { federationHubUrl?: string };
    assert.equal(adminJson.federationHubUrl, "");
  });

  test("#8 Federation outbound timeout covers response body read (slow-drip abort + zero leaked activeControllers)", async (t) => {
    const timers: Array<ReturnType<typeof setInterval>> = [];
    let serverSawClose = false;
    const slowDripServer = await listenHttp((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"partial":"');
      const iv = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.write("a");
        }
      }, 40);
      timers.push(iv);
      res.on("close", () => {
        serverSawClose = true;
        clearInterval(iv);
      });
    });
    t.after(async () => {
      for (const iv of timers) clearInterval(iv);
      await slowDripServer.close();
    });

    const activeControllers = new Set<AbortController>();
    const startedAt = Date.now();
    await assert.rejects(
      () =>
        federationFetchJson({
          targetRelayUrl: `http://127.0.0.1:${slowDripServer.port}`,
          method: "GET",
          pathWithQuery: "/v1/tea/federation/info",
          allowLoopbackForTest: true,
          timeoutMs: 140,
          activeControllers,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /无法连接到对方中继/);
        return true;
      },
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs >= 100 && elapsedMs < 2_000, `Expected prompt body-read timeout around 140ms, got ${elapsedMs}ms`);
    assert.equal(activeControllers.size, 0, "activeControllers MUST be cleaned up with zero leaks");

    // Give TCP FIN a brief tick to reach the local server
    for (let i = 0; i < 20 && !serverSawClose; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(serverSawClose, true, "Underlying response socket must be destroyed when body read times out");

    // Also verify injected fetchImpl path honors timeout across slow-drip ReadableStream body
    let streamCancelled = false;
    const mockFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"hang":'));
          },
          cancel() {
            streamCancelled = true;
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const mockControllers = new Set<AbortController>();
    const mockStart = Date.now();
    await assert.rejects(
      () =>
        federationFetchJson({
          targetRelayUrl: `http://127.0.0.1:${slowDripServer.port}`,
          method: "GET",
          pathWithQuery: "/v1/tea/federation/info",
          allowLoopbackForTest: true,
          timeoutMs: 120,
          activeControllers: mockControllers,
          fetchImpl: mockFetch,
        }),
      /无法连接到对方中继/,
    );
    assert.ok(Date.now() - mockStart < 2_000);
    assert.equal(mockControllers.size, 0);
    assert.equal(streamCancelled, true);
  });
});
