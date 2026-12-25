/**
 * Permanent P0 Regression & Adversarial Suite (Track 7 - Global IPv6, UPnP 725/718 & Firewall Diag):
 * 1. Global IPv6 `2000::/3` discovery collects up to 4 global unicast addresses on physical NICs
 *    while strictly excluding `fe80::`, `fc00::/7`, `::1`, `::`, `ff00::/8`, IPv4-mapped, and virtual/VPN NICs.
 * 2. Dual-stack `DirectServer` accepts real IPv6 `[::1]` WebSocket direct links with AEAD sealing.
 * 3. UPnP error `725` (`OnlyPermanentLeasesSupported`) automatically retries with `NewLeaseDuration = 0`.
 * 4. UPnP error `718` (`ConflictInMappingEntry`) queries `GetSpecificPortMappingEntry` to reuse own
 *    mapping or move to an alternate port when owned by a different LAN client.
 * 5. OS firewall diagnostics across macOS / Linux / Windows produce pure-Chinese actionable summaries
 *    with zero external mentions and zero "P2P" wording.
 */
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { createServer as createHttpServer } from "node:http";
import { describe, test } from "node:test";
import { WebSocket } from "ws";
import {
  DIRECT_FROM_PHONE,
  DIRECT_PATH,
  DirectCipher,
  formatDirectWsHost,
} from "@herdr-pocket/protocol";
import { DirectServer, nodeAead } from "../src/direct.ts";
import {
  buildIpv6DirectEndpoints,
  collectGlobalIpv6Addrs,
  diagnoseOsFirewall,
  isGlobalUnicastIpv6,
  parseFirewallDiagnosticOutput,
} from "../src/directIpv6.ts";
import {
  RouterPortMapper,
  UPNP_ERR_CONFLICT_IN_MAPPING,
  UPNP_ERR_ONLY_PERMANENT_LEASES,
} from "../src/portMap.ts";

async function startMockUpnpRouter(opts: {
  externalIp: string;
  onAddPortMapping: (fields: { extPort: number; proto: string; lease: number; client: string }) => {
    status: number;
    body: string;
  };
  onGetSpecific?: (fields: { extPort: number; proto: string }) => { status: number; body: string };
}) {
  const http = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (req.method === "GET" && req.url === "/rootDesc.xml") {
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(`<root><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/ctl/IPConn</controlURL></service></serviceList></device></root>`);
        return;
      }
      const soapAction = String(req.headers.soapaction ?? "");
      if (soapAction.includes("GetExternalIPAddress")) {
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(`<s:Envelope><s:Body><u:GetExternalIPAddressResponse><NewExternalIPAddress>${opts.externalIp}</NewExternalIPAddress></u:GetExternalIPAddressResponse></s:Body></s:Envelope>`);
        return;
      }
      if (soapAction.includes("AddPortMapping")) {
        const extPort = Number(/<NewExternalPort>(\d+)<\/NewExternalPort>/.exec(body)?.[1] ?? "0");
        const proto = /<NewProtocol>([^<]+)<\/NewProtocol>/.exec(body)?.[1] ?? "TCP";
        const lease = Number(/<NewLeaseDuration>(\d+)<\/NewLeaseDuration>/.exec(body)?.[1] ?? "0");
        const client = /<NewInternalClient>([^<]+)<\/NewInternalClient>/.exec(body)?.[1] ?? "";
        const reply = opts.onAddPortMapping({ extPort, proto, lease, client });
        res.writeHead(reply.status, { "Content-Type": "text/xml" });
        res.end(reply.body);
        return;
      }
      if (soapAction.includes("GetSpecificPortMappingEntry") && opts.onGetSpecific) {
        const extPort = Number(/<NewExternalPort>(\d+)<\/NewExternalPort>/.exec(body)?.[1] ?? "0");
        const proto = /<NewProtocol>([^<]+)<\/NewProtocol>/.exec(body)?.[1] ?? "TCP";
        const reply = opts.onGetSpecific({ extPort, proto });
        res.writeHead(reply.status, { "Content-Type": "text/xml" });
        res.end(reply.body);
        return;
      }
      if (soapAction.includes("DeletePortMapping")) {
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end("<ok/>");
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const httpPort = (http.address() as { port: number }).port;

  const ssdp = createSocket("udp4");
  ssdp.on("message", (_msg, rinfo) => {
    const resp = `HTTP/1.1 200 OK\r\nLOCATION: http://127.0.0.1:${httpPort}/rootDesc.xml\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n`;
    ssdp.send(Buffer.from(resp), rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => ssdp.bind(0, "127.0.0.1", resolve));
  const ssdpPort = ssdp.address().port;

  return {
    httpPort,
    ssdpPort,
    close: async () => {
      ssdp.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

describe("P0 Track 7: Global IPv6 Direct, UPnP 725/718 Recovery & OS Firewall Diagnostics", () => {
  test("1. Global IPv6 (2000::/3) filtering excludes link-local/ULA/loopback/virtual NICs and caps at 4", () => {
    assert.equal(isGlobalUnicastIpv6("240e:3b7:1234:5678::1"), true);
    assert.equal(isGlobalUnicastIpv6("2001:db8::42"), true);
    assert.equal(isGlobalUnicastIpv6("3ffe:1900:4545:3::1"), true);
    assert.equal(isGlobalUnicastIpv6("fe80::1%en0"), false);
    assert.equal(isGlobalUnicastIpv6("fc00::1"), false);
    assert.equal(isGlobalUnicastIpv6("fd7a:115c:a1e0::1"), false);
    assert.equal(isGlobalUnicastIpv6("::1"), false);
    assert.equal(isGlobalUnicastIpv6("::"), false);
    assert.equal(isGlobalUnicastIpv6("ff02::1"), false);
    assert.equal(isGlobalUnicastIpv6("::ffff:198.51.100.1"), false);
    assert.equal(isGlobalUnicastIpv6("2001:::1"), false, "malformed triple-colon IPv6 must be rejected by isIPv6");
    assert.equal(isGlobalUnicastIpv6("2001:db8"), false, "truncated non-IPv6 string must be rejected by isIPv6");
    assert.equal(isGlobalUnicastIpv6("2001:gggg::1"), false, "non-hex IPv6 string must be rejected by isIPv6");

    const fakeNets = {
      lo0: [{ address: "::1", family: "IPv6", internal: true }],
      bridge100: [{ address: "240e:1111::99", family: "IPv6", internal: false }],
      docker0: [{ address: "240e:2222::99", family: "IPv6", internal: false }],
      utun4: [{ address: "240e:3333::99", family: "IPv6", internal: false }],
      tailscale0: [{ address: "fd7a:115c:a1e0::5", family: "IPv6", internal: false }],
      en0: [
        { address: "fe80::abc:def", family: "IPv6", internal: false },
        { address: "fc00::123", family: "IPv6", internal: false },
        { address: "240e:3b7:100::1", family: "IPv6", internal: false },
        { address: "240e:3b7:100::2", family: "IPv6", internal: false },
        { address: "2001:db8:1::3", family: "IPv6", internal: false },
        { address: "2001:db8:1::4", family: "IPv6", internal: false },
        { address: "2001:db8:1::5", family: "IPv6", internal: false },
      ],
    };

    const collected = collectGlobalIpv6Addrs(fakeNets);
    assert.equal(collected.length, 4, "must cap advertised global IPv6 addresses at 4");
    assert.deepEqual(collected, [
      "2001:db8:1::3",
      "2001:db8:1::4",
      "2001:db8:1::5",
      "240e:3b7:100::1",
    ]);

    const eps = buildIpv6DirectEndpoints(7421, fakeNets);
    assert.equal(eps.length, 4);
    assert.ok(eps.every((e) => e.port === 7421 && e.kind === "public"));
  });

  test("2. Dual-stack DirectServer accepts authenticated AEAD WebSocket over IPv6 [::1]", async (t) => {
    const server = new DirectServer({
      port: 0,
      hostId: () => "host-v6-dual",
      onFrame: () => {},
      onClose: () => {},
    });
    await server.start();
    t.after(() => server.stop());
    assert.ok(server.port && server.port > 0);

    const offer = server.offer("viewer-v6-1");
    const key = Buffer.from(offer.key, "base64");
    const cipher = new DirectCipher(nodeAead, key, DIRECT_FROM_PHONE);
    const url = `ws://${formatDirectWsHost("::1")}:${offer.port}${DIRECT_PATH}?ticket=${encodeURIComponent(offer.ticket)}`;
    const ws = new WebSocket(url);
    t.after(() => ws.close());

    const welcome = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("IPv6 direct welcome timeout")), 3_000);
      ws.once("error", (err) => { clearTimeout(timer); reject(err); });
      ws.once("message", (data, isBinary) => {
        clearTimeout(timer);
        if (!isBinary) return reject(new Error("expected binary AEAD frame"));
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : (data as Uint8Array);
        const text = cipher.open(bytes);
        if (!text) return reject(new Error("AEAD open failed"));
        resolve(JSON.parse(text) as Record<string, unknown>);
      });
    });

    assert.equal(welcome.type, "welcome");
    assert.equal(welcome.device, "host-v6-dual");
  });

  test("3. UPnP error 725 (OnlyPermanentLeasesSupported) falls back to NewLeaseDuration=0 and maps cleanly", async (t) => {
    const seenLeases: number[] = [];
    const router = await startMockUpnpRouter({
      externalIp: "203.0.113.55",
      onAddPortMapping: ({ lease }) => {
        seenLeases.push(lease);
        if (lease > 0) {
          return {
            status: 500,
            body: `<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>${UPNP_ERR_ONLY_PERMANENT_LEASES}</errorCode><errorDescription>OnlyPermanentLeasesSupported</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>`,
          };
        }
        return { status: 200, body: "<u:AddPortMappingResponse/>" };
      },
    });
    t.after(() => router.close());

    const mapper = new RouterPortMapper({
      tcpPort: 7421,
      gatewayIp: "127.0.0.1",
      localIp: "127.0.0.1",
      natPmpPort: 1,
      pcpPort: 1,
      ssdpHost: "127.0.0.1",
      ssdpPort: router.ssdpPort,
      udpTimeoutMs: 120,
      ssdpTimeoutMs: 600,
      allowTestLoopback: true,
      allowNonPublicExternalIpForTest: true,
    });
    t.after(() => mapper.stop());

    const status = await mapper.start();
    assert.equal(status.protocol, "upnp");
    assert.equal(status.externalIp, "203.0.113.55");
    assert.equal(status.externalPort, 7421);
    assert.ok(seenLeases.includes(3600), "first attempt must request normal timed lease");
    assert.ok(seenLeases.includes(0), "725 error must automatically retry with permanent lease (0)");
  });

  test("4. UPnP error 718 (ConflictInMappingEntry) reuses own mapping and shifts port on foreign host conflict", async (t) => {
    // 4a. Conflict owned by THIS host -> verify via GetSpecificPortMappingEntry and reuse 7421
    const ownRouter = await startMockUpnpRouter({
      externalIp: "203.0.113.66",
      onAddPortMapping: () => ({
        status: 500,
        body: `<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>${UPNP_ERR_CONFLICT_IN_MAPPING}</errorCode></UPnPError></detail></s:Fault></s:Body></s:Envelope>`,
      }),
      onGetSpecific: () => ({
        status: 200,
        body: `<u:GetSpecificPortMappingEntryResponse><NewInternalClient>127.0.0.1</NewInternalClient><NewInternalPort>7421</NewInternalPort></u:GetSpecificPortMappingEntryResponse>`,
      }),
    });
    t.after(() => ownRouter.close());

    const ownMapper = new RouterPortMapper({
      tcpPort: 7421,
      gatewayIp: "127.0.0.1",
      localIp: "127.0.0.1",
      natPmpPort: 1,
      pcpPort: 1,
      ssdpHost: "127.0.0.1",
      ssdpPort: ownRouter.ssdpPort,
      udpTimeoutMs: 120,
      ssdpTimeoutMs: 600,
      allowTestLoopback: true,
      allowNonPublicExternalIpForTest: true,
    });
    t.after(() => ownMapper.stop());

    const ownStatus = await ownMapper.start();
    assert.equal(ownStatus.protocol, "upnp");
    assert.equal(ownStatus.externalPort, 7421, "718 owned by same localIp+internalPort must reuse 7421");

    // 4b. Conflict owned by ANOTHER LAN host -> move cleanly to alternate port 7422
    const foreignRouter = await startMockUpnpRouter({
      externalIp: "203.0.113.77",
      onAddPortMapping: ({ extPort }) => {
        if (extPort === 7421) {
          return {
            status: 500,
            body: `<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>${UPNP_ERR_CONFLICT_IN_MAPPING}</errorCode></UPnPError></detail></s:Fault></s:Body></s:Envelope>`,
          };
        }
        return { status: 200, body: "<u:AddPortMappingResponse/>" };
      },
      onGetSpecific: () => ({
        status: 200,
        body: `<u:GetSpecificPortMappingEntryResponse><NewInternalClient>198.51.100.88</NewInternalClient><NewInternalPort>7421</NewInternalPort></u:GetSpecificPortMappingEntryResponse>`,
      }),
    });
    t.after(() => foreignRouter.close());

    const foreignMapper = new RouterPortMapper({
      tcpPort: 7421,
      gatewayIp: "127.0.0.1",
      localIp: "127.0.0.1",
      natPmpPort: 1,
      pcpPort: 1,
      ssdpHost: "127.0.0.1",
      ssdpPort: foreignRouter.ssdpPort,
      udpTimeoutMs: 120,
      ssdpTimeoutMs: 600,
      allowTestLoopback: true,
      allowNonPublicExternalIpForTest: true,
    });
    t.after(() => foreignMapper.stop());

    const foreignStatus = await foreignMapper.start();
    assert.equal(foreignStatus.protocol, "upnp");
    assert.equal(foreignStatus.externalPort, 7422, "718 owned by foreign host must map alternate port 7422");

    // 4c. Conflict owned by THIS host but disabled (NewEnabled === "0") -> refuse reuse and shift to 7422
    const disabledRouter = await startMockUpnpRouter({
      externalIp: "203.0.113.78",
      onAddPortMapping: ({ extPort }) => {
        if (extPort === 7421) {
          return {
            status: 500,
            body: `<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>${UPNP_ERR_CONFLICT_IN_MAPPING}</errorCode></UPnPError></detail></s:Fault></s:Body></s:Envelope>`,
          };
        }
        return { status: 200, body: "<u:AddPortMappingResponse/>" };
      },
      onGetSpecific: () => ({
        status: 200,
        body: `<u:GetSpecificPortMappingEntryResponse><NewInternalClient>127.0.0.1</NewInternalClient><NewInternalPort>7421</NewInternalPort><NewEnabled>0</NewEnabled></u:GetSpecificPortMappingEntryResponse>`,
      }),
    });
    t.after(() => disabledRouter.close());

    const disabledMapper = new RouterPortMapper({
      tcpPort: 7421,
      gatewayIp: "127.0.0.1",
      localIp: "127.0.0.1",
      natPmpPort: 1,
      pcpPort: 1,
      ssdpHost: "127.0.0.1",
      ssdpPort: disabledRouter.ssdpPort,
      udpTimeoutMs: 120,
      ssdpTimeoutMs: 600,
      allowTestLoopback: true,
      allowNonPublicExternalIpForTest: true,
    });
    t.after(() => disabledMapper.stop());
    const disabledStatus = await disabledMapper.start();
    assert.equal(disabledStatus.protocol, "upnp");
    assert.equal(disabledStatus.externalPort, 7422, "718 with NewEnabled=0 must not be reused and must allocate 7422");
  });

  test("5. OS firewall diagnostics detect macOS block/stealth, Linux UFW deny, Windows Defender ON with pure-Chinese copy", async () => {
    const macBlock = parseFirewallDiagnosticOutput("darwin", {
      primary: "Firewall is enabled. (State = 2) Block all incoming connections",
      secondary: "Stealth mode enabled",
    });
    assert.equal(macBlock.status, "blocking");
    assert.equal(macBlock.blockingInbound, true);
    assert.equal(macBlock.stealthMode, true);
    assert.doesNotMatch(macBlock.summaryZh + macBlock.adviceZh, /P2P/i);

    const macStealth = await diagnoseOsFirewall({
      platform: "darwin",
      runCmd: async (_cmd, args) =>
        args.includes("--getstealthmode") ? "Stealth mode enabled" : "Firewall is enabled. (State = 1)",
    });
    assert.equal(macStealth.status, "stealth");
    assert.equal(macStealth.stealthMode, true);

    const linuxDeny = await diagnoseOsFirewall({
      platform: "linux",
      runCmd: async (cmd) => (cmd === "ufw" ? "Status: active\nDefault: deny (incoming)" : "not running"),
    });
    assert.equal(linuxDeny.status, "blocking");
    assert.equal(linuxDeny.blockingInbound, true);

    const winOn = await diagnoseOsFirewall({
      platform: "win32",
      runCmd: async () => "Domain Profile Settings:\nState ON",
    });
    assert.equal(winOn.status, "blocking");
    assert.doesNotMatch(winOn.summaryZh + winOn.adviceZh, /P2P/i);

    const server = new DirectServer({ port: 0, hostId: () => "host-fw-diag", onFrame: () => {}, onClose: () => {} });
    const liveDiag = await server.diagnoseFirewall();
    assert.ok(["open", "blocking", "stealth", "unknown"].includes(liveDiag.status));
    assert.doesNotMatch(liveDiag.summaryZh + liveDiag.adviceZh, /P2P/i);
  });
});
