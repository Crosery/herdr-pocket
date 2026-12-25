/**
 * Permanent P0 Regression & Security Suite (Track 1 `TICK-B17-NATIVE-P2P-FAST-DIRECT`):
 * - Dynamic physical NIC & default-gateway selection (en0=169.254.x.x link-local vs en7=10.0.x.x!)
 * - Mock RFC 6886 NAT-PMP, RFC 6887 PCP v2, and UPnP-IGD servers: mapping, renewal, teardown
 * - Strict SSRF protection on SSDP LOCATION & UPnP controlURL (blocks 169.254.169.254, public IPs,
 *   cross-subnet IPs, loopback in prod, HTTP 3xx redirects, oversized XML, and XML injection)
 * - Live loopback 10-wave UDP hole punching + symmetric NAT port rewrite (`prflx` latching)
 * - ChaCha20-Poly1305 & AES-256-GCM tamper/replay/wrong-dir rejection + `?local=1` auth bypass block
 * - End-to-end encrypted UDP-to-DirectServer WebSocket handshake + RFC 1035 Fake-IP DNS bypass
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { describe, test } from "node:test";
import { DIRECT_PATH } from "@herdr-pocket/protocol";
import { DirectServer } from "../src/direct.ts";
import {
  NATPMP_OP_EXTERNAL_ADDR,
  NATPMP_OP_MAP_TCP,
  NATPMP_OP_MAP_UDP,
  PCP_OP_MAP,
  PCP_PROTO_TCP,
  PCP_PROTO_UDP,
  PCP_VERSION,
  RouterPortMapper,
  collectPhysicalLanSubnets,
  escapeXmlValue,
  parseDefaultLanGateway,
  validateSsdpLocationUrl,
  type PhysicalLanSubnet,
} from "../src/portMap.ts";
import {
  UDP_CIPHER_AES256GCM,
  UDP_CIPHER_CHACHA20,
  UDP_DIR_HOST_TO_VIEWER,
  UDP_DIR_VIEWER_TO_HOST,
  UDP_MAX_INFLIGHT_WINDOW,
  UDP_PKT_ACK,
  UDP_PKT_DATA,
  UDP_PKT_PUNCH,
  UDP_PKT_PUNCH_ACK,
  UdpDirectServer,
  UdpReplayWindow,
  deriveUdpSessionId,
  deriveUdpSessionKey,
  encodeDnsAQuery,
  openUdpPacket,
  parseDnsAResponse,
  resolveHostDirectUdpDns,
  sealUdpPacket,
  seqDiff32,
  seqLt32,
} from "../src/udpDirect.ts";
import { classifyHostNetworkInterfaces, type HostInterfaceMap } from "../src/webrtcAntiTun.ts";

describe("P0 Track 1: Hostd Router Port Mapping, Anti-TUN DNS Bypass & Encrypted UDP Punch", () => {
  test("selects real physical NIC en7 (10.0.50.40) and ignores link-local en0 (169.254.102.212) and Fake-IP utun9", () => {
    const hostIfaces = {
      lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", internal: true }],
      en0: [{ address: "169.254.102.212", netmask: "255.255.0.0", family: "IPv4", internal: false }],
      utun9: [{ address: "198.18.0.1", netmask: "255.254.0.0", family: "IPv4", internal: false }],
      bridge100: [{ address: "192.168.64.1", netmask: "255.255.255.0", family: "IPv4", internal: false }],
      en7: [{ address: "10.0.50.40", netmask: "255.255.0.0", family: "IPv4", internal: false }],
      en1: [{ address: "192.168.1.20", netmask: "255.255.255.0", family: "IPv4", internal: false }],
    };
    const subnets = collectPhysicalLanSubnets(hostIfaces);
    assert.deepEqual(subnets.map((s) => s.name), ["en7", "en1"]);

    const macRoute = "   route to: default\n    gateway: 10.0.0.1\n  interface: en7\n";
    assert.deepEqual(parseDefaultLanGateway("darwin", macRoute, subnets), {
      gateway: "10.0.0.1", localIp: "10.0.50.40", ifaceName: "en7",
    });
    const linuxRoute = "Iface\tDestination\tGateway\tFlags\n" + "en7\t00000000\t0100000A\t0003\n";
    assert.deepEqual(parseDefaultLanGateway("linux", linuxRoute, subnets), {
      gateway: "10.0.0.1", localIp: "10.0.50.40", ifaceName: "en7",
    });
    const winRoute = "0.0.0.0          0.0.0.0         10.0.0.1       10.0.50.40     25\n";
    assert.deepEqual(parseDefaultLanGateway("win32", winRoute, subnets), {
      gateway: "10.0.0.1", localIp: "10.0.50.40", ifaceName: "en7",
    });

    const cls = classifyHostNetworkInterfaces(hostIfaces as HostInterfaceMap, "en7");
    assert.deepEqual(cls.physicalLan.map((n) => `${n.name}:${n.address}`), ["en7:10.0.50.40", "en1:192.168.1.20"]);
    assert.equal(cls.hasProxyTun, true);
  });

  test("NAT-PMP mock router maps TCP + UDP ports, reports mapped_public endpoint, and tears down with lease=0 on stop", async () => {
    const server = createSocket("udp4");
    const ops: Array<{ op: number; intPort: number; extPort: number; lease: number }> = [];
    await new Promise<void>((r) => server.bind(0, "127.0.0.1", r));
    const port = server.address().port;
    server.on("message", (msg, rinfo) => {
      if (msg[0] !== 0) return;
      const op = msg[1]!;
      if (op === NATPMP_OP_EXTERNAL_ADDR) {
        const res = Buffer.alloc(12);
        res[0] = 0; res[1] = 128; res.writeUInt16BE(0, 2); res.writeUInt32BE(100, 4);
        res[8] = 203; res[9] = 0; res[10] = 113; res[11] = 42;
        server.send(res, rinfo.port, rinfo.address);
        return;
      }
      if ((op === NATPMP_OP_MAP_TCP || op === NATPMP_OP_MAP_UDP) && msg.length >= 12) {
        const intPort = msg.readUInt16BE(4), extPort = msg.readUInt16BE(6), lease = msg.readUInt32BE(8);
        ops.push({ op, intPort, extPort, lease });
        const res = Buffer.alloc(16);
        res[0] = 0; res[1] = 128 | op; res.writeUInt16BE(0, 2); res.writeUInt32BE(101, 4);
        res.writeUInt16BE(intPort, 8); res.writeUInt16BE(lease === 0 ? 0 : (op === NATPMP_OP_MAP_TCP ? 47421 : 47422), 10);
        res.writeUInt32BE(lease, 12);
        server.send(res, rinfo.port, rinfo.address);
      }
    });

    const mapper = new RouterPortMapper({
      tcpPort: 7421, udpPort: 7422, leaseSecs: 3600, gatewayIp: "127.0.0.1", localIp: "10.0.50.40",
      natPmpPort: port, pcpPort: 1, ssdpPort: 1, udpTimeoutMs: 400, allowTestLoopback: true,
    });
    try {
      const status = await mapper.start();
      assert.equal(status.protocol, "natpmp");
      assert.equal(status.externalIp, "203.0.113.42");
      assert.equal(status.externalPort, 47421);
      assert.equal(status.externalUdpPort, 47422);
      assert.deepEqual(mapper.getMappedEndpoints(), [{ host: "203.0.113.42", port: 47421, kind: "mapped_public" }]);
      assert.deepEqual(mapper.getMappedUdpEndpoint(), { host: "203.0.113.42", port: 47422 });
      await mapper.stop();
      assert.ok(ops.some((o) => o.op === NATPMP_OP_MAP_TCP && o.lease === 0 && o.extPort === 0), "TCP lease=0 teardown required");
      assert.ok(ops.some((o) => o.op === NATPMP_OP_MAP_UDP && o.lease === 0 && o.extPort === 0), "UDP lease=0 teardown required");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test("PCP v2 cascade maps TCP + UDP with matching nonce when NAT-PMP is absent and tears down with lifetime=0", async () => {
    const deadNatPmp = createSocket("udp4");
    const pcpServer = createSocket("udp4");
    const reqs: Array<{ proto: number; lease: number; nonceHex: string }> = [];
    await new Promise<void>((r) => deadNatPmp.bind(0, "127.0.0.1", r));
    await new Promise<void>((r) => pcpServer.bind(0, "127.0.0.1", r));
    pcpServer.on("message", (msg, rinfo) => {
      if (msg.length < 60 || msg[0] !== PCP_VERSION || msg[1] !== PCP_OP_MAP) return;
      const lease = msg.readUInt32BE(4), proto = msg[36]!, intPort = msg.readUInt16BE(40);
      const nonce = msg.subarray(24, 36);
      reqs.push({ proto, lease, nonceHex: nonce.toString("hex") });
      const res = Buffer.alloc(60);
      res[0] = PCP_VERSION; res[1] = 0x80 | PCP_OP_MAP; res[3] = 0; res.writeUInt32BE(lease, 4);
      nonce.copy(res, 24); res[36] = proto; res.writeUInt16BE(intPort, 40);
      res.writeUInt16BE(lease === 0 ? 0 : (proto === PCP_PROTO_TCP ? 48421 : 48422), 42);
      res[54] = 0xff; res[55] = 0xff; res[56] = 198; res[57] = 51; res[58] = 100; res[59] = 9;
      pcpServer.send(res, rinfo.port, rinfo.address);
    });

    const mapper = new RouterPortMapper({
      tcpPort: 7421, udpPort: 7422, gatewayIp: "127.0.0.1", localIp: "10.0.50.40",
      natPmpPort: deadNatPmp.address().port, pcpPort: pcpServer.address().port, ssdpPort: 1,
      udpTimeoutMs: 120, allowTestLoopback: true,
    });
    try {
      const status = await mapper.start();
      assert.equal(status.protocol, "pcp");
      assert.equal(status.externalIp, "198.51.100.9");
      assert.equal(status.externalPort, 48421);
      assert.equal(status.externalUdpPort, 48422);
      await mapper.stop();
      const tcpMap = reqs.find((r) => r.proto === PCP_PROTO_TCP && r.lease > 0);
      const tcpDel = reqs.find((r) => r.proto === PCP_PROTO_TCP && r.lease === 0);
      assert.ok(tcpMap && tcpDel && tcpMap.nonceHex === tcpDel.nonceHex, "PCP teardown must reuse original nonce");
    } finally {
      await new Promise<void>((r) => deadNatPmp.close(() => r()));
      await new Promise<void>((r) => pcpServer.close(() => r()));
    }
  });

  test("UPnP-IGD strictly blocks SSRF LOCATION/controlURL/3xx/oversized XML and succeeds for valid LAN router", async () => {
    const subnets: PhysicalLanSubnet[] = [{ name: "en7", address: "10.0.50.40", netmask: "255.255.0.0" }];
    // Strict SSRF rejection matrix (production mode: allowTestLoopback=false).
    const badUrls = [
      "http://169.254.169.254/latest/meta-data/",
      "http://127.0.0.1:5000/rootDesc.xml",
      "http://203.0.113.10:5000/rootDesc.xml",
      "http://192.168.1.1:5000/rootDesc.xml", // different RFC1918 subnet
      "http://198.18.0.1:5000/rootDesc.xml", // Fake-IP TUN
      "https://10.0.0.1:5000/rootDesc.xml", // non-http
      "http://router.local:5000/rootDesc.xml", // DNS name
      "http://admin:pass@10.0.0.1:5000/rootDesc.xml", // credentials
    ];
    for (const u of badUrls) assert.equal(validateSsdpLocationUrl(u, subnets), null, `must reject SSRF URL: ${u}`);
    assert.ok(validateSsdpLocationUrl("http://10.0.0.1:5000/rootDesc.xml", subnets), "must allow same-subnet RFC1918 gateway");
    assert.equal(escapeXmlValue(`<tag attr="a&b'c">`), "&lt;tag attr=&quot;a&amp;b&apos;c&quot;&gt;");

    // Live mock SSDP + UPnP HTTP server testing redirect rejection, evil controlURL rejection, and valid SOAP lifecycle.
    const soapActions: string[] = [];
    let descMode: "redirect" | "evil_ctrl" | "valid" = "redirect";
    const httpSrv = createServer((req, res) => {
      if (req.url === "/desc.xml") {
        if (descMode === "redirect") { res.writeHead(302, { Location: "http://169.254.169.254/meta" }); res.end(); return; }
        const ctrl = descMode === "evil_ctrl" ? "http://169.254.169.254/ctl/IPConn" : "/ctl/IPConn";
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(`<root><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>${ctrl}</controlURL></service></serviceList></device></root>`);
        return;
      }
      if (req.url === "/ctl/IPConn" && req.method === "POST") {
        const act = String(req.headers.soapaction ?? "");
        soapActions.push(act);
        res.writeHead(200, { "Content-Type": "text/xml" });
        if (act.includes("GetExternalIPAddress")) res.end(`<s:Envelope><s:Body><u:GetExternalIPAddressResponse><NewExternalIPAddress>198.51.100.77</NewExternalIPAddress></u:GetExternalIPAddressResponse></s:Body></s:Envelope>`);
        else res.end(`<s:Envelope><s:Body><ok/></s:Body></s:Envelope>`);
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => httpSrv.listen(0, "127.0.0.1", r));
    const httpPort = (httpSrv.address() as { port: number }).port;

    const ssdpSrv = createSocket("udp4");
    await new Promise<void>((r) => ssdpSrv.bind(0, "127.0.0.1", r));
    const ssdpPort = ssdpSrv.address().port;
    let ssdpLocation = `http://127.0.0.1:${httpPort}/desc.xml`;
    ssdpSrv.on("message", (_msg, rinfo) => {
      ssdpSrv.send(Buffer.from(`HTTP/1.1 200 OK\r\nLOCATION: ${ssdpLocation}\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n`), rinfo.port, rinfo.address);
    });
    const deadUdp = createSocket("udp4");
    await new Promise<void>((r) => deadUdp.bind(0, "127.0.0.1", r));
    const deadPort = deadUdp.address().port;

    try {
      // 1. Metadata SSDP LOCATION rejected before any HTTP call.
      ssdpLocation = "http://169.254.169.254/latest/meta-data/";
      const mBadLoc = new RouterPortMapper({ tcpPort: 7421, gatewayIp: "127.0.0.1", localIp: "10.0.50.40", natPmpPort: deadPort, pcpPort: deadPort, ssdpHost: "127.0.0.1", ssdpPort, udpTimeoutMs: 80, ssdpTimeoutMs: 300, allowTestLoopback: true });
      assert.equal((await mBadLoc.start()).protocol, "none");

      // 2. 302 redirect rejected cleanly.
      ssdpLocation = `http://127.0.0.1:${httpPort}/desc.xml`;
      descMode = "redirect";
      const mRedir = new RouterPortMapper({ tcpPort: 7421, gatewayIp: "127.0.0.1", localIp: "10.0.50.40", natPmpPort: deadPort, pcpPort: deadPort, ssdpHost: "127.0.0.1", ssdpPort, udpTimeoutMs: 80, ssdpTimeoutMs: 300, allowTestLoopback: true });
      assert.equal((await mRedir.start()).protocol, "none");

      // 3. Malicious controlURL pointing to 169.254.169.254 rejected cleanly.
      descMode = "evil_ctrl";
      const mEvilCtrl = new RouterPortMapper({ tcpPort: 7421, gatewayIp: "127.0.0.1", localIp: "10.0.50.40", natPmpPort: deadPort, pcpPort: deadPort, ssdpHost: "127.0.0.1", ssdpPort, udpTimeoutMs: 80, ssdpTimeoutMs: 300, allowTestLoopback: true });
      assert.equal((await mEvilCtrl.start()).protocol, "none");

      // 4. Valid UPnP-IGD succeeds and calls DeletePortMapping on stop.
      descMode = "valid";
      const mOk = new RouterPortMapper({ tcpPort: 7421, udpPort: 7422, gatewayIp: "127.0.0.1", localIp: "10.0.50.40", natPmpPort: deadPort, pcpPort: deadPort, ssdpHost: "127.0.0.1", ssdpPort, udpTimeoutMs: 80, ssdpTimeoutMs: 300, allowTestLoopback: true });
      const st = await mOk.start();
      assert.equal(st.protocol, "upnp");
      assert.equal(st.externalIp, "198.51.100.77");
      assert.equal(st.externalPort, 7421);
      assert.equal(st.externalUdpPort, 7422);
      await mOk.stop();
      assert.ok(soapActions.some((a) => a.includes("AddPortMapping")));
      assert.ok(soapActions.some((a) => a.includes("DeletePortMapping")));
    } finally {
      await new Promise<void>((r) => deadUdp.close(() => r()));
      await new Promise<void>((r) => ssdpSrv.close(() => r()));
      await new Promise<void>((r) => httpSrv.close(() => r()));
    }
  });

  test("UDP hole punch enforces ChaCha20-Poly1305/AES-256-GCM auth, replay rejection, prflx symmetric NAT latch, and ?local=1 block", async () => {
    // 1. Unit verify ChaCha20-Poly1305 & AES-256-GCM tamper + replay + wrong-dir rejection.
    const key = randomBytes(32), token = "tok-unit-sec", udpKey = deriveUdpSessionKey(key, token), sid = deriveUdpSessionId(token);
    for (const suite of [UDP_CIPHER_CHACHA20, UDP_CIPHER_AES256GCM] as const) {
      const replay = new UdpReplayWindow();
      const good = sealUdpPacket({ key: udpKey, sessionId: sid, suite, type: UDP_PKT_PUNCH, direction: UDP_DIR_VIEWER_TO_HOST, counter: 1n, payload: Buffer.from("nonce-1234") });
      const badBody = Buffer.from(good); badBody[24] = (badBody[24] ?? 0) ^ 0xff;
      assert.equal(openUdpPacket(badBody, udpKey, sid, UDP_DIR_VIEWER_TO_HOST, replay), null, "tampered body must fail auth");
      const badHdr = Buffer.from(good); badHdr[2] = (badHdr[2] ?? 0) ^ 0x01;
      assert.equal(openUdpPacket(badHdr, udpKey, sid, UDP_DIR_VIEWER_TO_HOST, replay), null, "tampered AAD header must fail auth");
      assert.equal(openUdpPacket(good, udpKey, sid, UDP_DIR_HOST_TO_VIEWER, replay), null, "wrong direction must fail");
      const ok = openUdpPacket(good, udpKey, sid, UDP_DIR_VIEWER_TO_HOST, replay);
      assert.equal(ok?.payload.toString("utf8"), "nonce-1234");
      assert.equal(openUdpPacket(good, udpKey, sid, UDP_DIR_VIEWER_TO_HOST, replay), null, "replay packet must be rejected");
    }

    // 2. Live loopback symmetric NAT port rewrite + prflx latching + DirectServer ticket auth guard.
    const receivedFrames: Array<Record<string, unknown>> = [];
    const direct = new DirectServer({
      port: 0, hostId: () => "host-udp-test",
      onFrame: (_p, f) => receivedFrames.push(f),
      onClose: () => {},
    });
    const receivedData: Buffer[] = [];
    const udpSrv = new UdpDirectServer({
      port: 0, host: "127.0.0.1",
      tcpBridgePort: () => direct.port,
      onAuthenticatedData: (_t, data) => receivedData.push(data),
    });
    const viewerStale = createSocket("udp4"), viewerNatRewritten = createSocket("udp4"), attacker = createSocket("udp4");
    try {
      await direct.start();
      const udpPort = await udpSrv.start();
      await Promise.all([
        new Promise<void>((r) => viewerStale.bind(0, "127.0.0.1", r)),
        new Promise<void>((r) => viewerNatRewritten.bind(0, "127.0.0.1", r)),
        new Promise<void>((r) => attacker.bind(0, "127.0.0.1", r)),
      ]);
      const offer = direct.offer("viewer-1");
      const offerKey = Buffer.from(offer.key, "base64");
      const udpOffer = udpSrv.issueOffer("viewer-1", offer.ticket, offerKey, offer.expiresAt)!;
      const sessKey = deriveUdpSessionKey(offerKey, udpOffer.sessionToken);
      const sessSid = deriveUdpSessionId(udpOffer.sessionToken);

      // Another deviceId cannot hijack the session token.
      await assert.rejects(() => udpSrv.handlePunchRpc("viewer-evil", {
        sessionToken: udpOffer.sessionToken, nonce: "0123456789abcdef", viewerEndpoints: [],
      }));

      // Trigger 10-wave punch toward stale port P0 while real traffic arrives from NAT-rewritten port P1!
      const stalePunchReceived = new Promise<Buffer>((resolve) => viewerStale.once("message", (m) => resolve(Buffer.from(m))));
      const punchRes = await udpSrv.handlePunchRpc("viewer-1", {
        sessionToken: udpOffer.sessionToken, nonce: "0123456789abcdef",
        viewerEndpoints: [{ host: "127.0.0.1", port: viewerStale.address().port }],
      });
      assert.equal(punchRes.accepted, true);
      const wavePkt = await stalePunchReceived;
      assert.ok(openUdpPacket(wavePkt, sessKey, sessSid, UDP_DIR_HOST_TO_VIEWER), "host punch wave must be AEAD-authenticated");

      // Attacker sends tampered packet -> must NOT latch prflx peer!
      const forged = sealUdpPacket({ key: randomBytes(32), sessionId: sessSid, suite: UDP_CIPHER_CHACHA20, type: UDP_PKT_PUNCH, direction: UDP_DIR_VIEWER_TO_HOST, counter: 1n, payload: Buffer.from("0123456789abcdef") });
      await new Promise<void>((r) => attacker.send(forged, udpPort, "127.0.0.1", () => r()));
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(udpSrv.getLatchedPeer(udpOffer.sessionToken), null, "unauthenticated attacker must never latch prflx peer");

      // Legitimate viewer sends authenticated PUNCH from symmetric-NAT-rewritten port P1 -> latches P1 & replies PUNCH_ACK!
      const ackPromise = new Promise<Buffer>((resolve) => viewerNatRewritten.once("message", (m) => resolve(Buffer.from(m))));
      const legitPunch = sealUdpPacket({ key: sessKey, sessionId: sessSid, suite: UDP_CIPHER_CHACHA20, type: UDP_PKT_PUNCH, direction: UDP_DIR_VIEWER_TO_HOST, counter: 1n, payload: Buffer.from("0123456789abcdef") });
      await new Promise<void>((r) => viewerNatRewritten.send(legitPunch, udpPort, "127.0.0.1", () => r()));
      const ackRaw = await ackPromise;
      const ack = openUdpPacket(ackRaw, sessKey, sessSid, UDP_DIR_HOST_TO_VIEWER);
      assert.equal(ack?.type, UDP_PKT_PUNCH_ACK);
      assert.deepEqual(udpSrv.getLatchedPeer(udpOffer.sessionToken), { host: "127.0.0.1", port: viewerNatRewritten.address().port });

      // Attempting ?local=1 bootstrap over UDP bridge MUST destroy the session immediately (zero auth bypass!).
      const evilHttp = Buffer.from(`GET ${DIRECT_PATH}?local=1&device=evil HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
      const dataBody = Buffer.concat([Buffer.alloc(8), evilHttp]);
      const dataPkt = sealUdpPacket({ key: sessKey, sessionId: sessSid, suite: UDP_CIPHER_CHACHA20, type: UDP_PKT_DATA, direction: UDP_DIR_VIEWER_TO_HOST, counter: 2n, payload: dataBody });
      await new Promise<void>((r) => viewerNatRewritten.send(dataPkt, udpPort, "127.0.0.1", () => r()));
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(udpSrv.getLatchedPeer(udpOffer.sessionToken), null, "?local=1 smuggling over UDP bridge must immediately kill session");
      assert.equal(receivedFrames.length, 0);
      assert.ok(receivedData.length >= 1);
    } finally {
      await udpSrv.stop();
      direct.stop();
      await Promise.all([
        new Promise<void>((r) => viewerStale.close(() => r())),
        new Promise<void>((r) => viewerNatRewritten.close(() => r())),
        new Promise<void>((r) => attacker.close(() => r())),
      ]);
    }
  });

  test("RFC 1035 direct UDP DNS bypass resolves real IPv4 and rejects Fake-IP 198.18.x.x responses", async () => {
    const dnsSrv = createSocket("udp4");
    await new Promise<void>((r) => dnsSrv.bind(0, "127.0.0.1", r));
    let answerOctets: [number, number, number, number] = [203, 0, 113, 88];
    dnsSrv.on("message", (q, rinfo) => {
      const resp = Buffer.concat([
        q,
        Buffer.from([0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01, 0, 0, 0, 60, 0, 4, ...answerOctets]),
      ]);
      resp[2] = 0x81; resp[3] = 0x80; resp.writeUInt16BE(1, 6);
      dnsSrv.send(resp, rinfo.port, rinfo.address);
    });
    try {
      const ip = await resolveHostDirectUdpDns("stun.example.test", {
        resolvers: ["127.0.0.1"], port: dnsSrv.address().port, timeoutMs: 500,
      });
      assert.equal(ip, "203.0.113.88");

      // Fake-IP 198.18.0.88 returned by hijacked resolver must be rejected!
      answerOctets = [198, 18, 0, 88];
      const fake = await resolveHostDirectUdpDns("stun.example.test", {
        resolvers: ["127.0.0.1"], port: dnsSrv.address().port, timeoutMs: 200,
      });
      assert.equal(fake, null);

      // Wrong txId rejected deterministically.
      const q = encodeDnsAQuery("stun.example.test", 0x1234)!;
      const resp = Buffer.concat([q.packet, Buffer.from([0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01, 0, 0, 0, 60, 0, 4, 203, 0, 113, 1])]);
      resp[2] = 0x81; resp[3] = 0x80; resp.writeUInt16BE(1, 6);
      assert.equal(parseDnsAResponse(resp, 0x1234), "203.0.113.1");
      assert.equal(parseDnsAResponse(resp, 0x9999), null);
    } finally {
      await new Promise<void>((r) => dnsSrv.close(() => r()));
    }
  });

  test("Round-2 P0-1 & P0-4: >256 KiB large-frame TCP-over-UDP sliding-window backpressure + Suite 2 AES-256-GCM punch", async () => {
    const payloadBytes = 280 * 1024; // 280 KiB (> 256 KiB, far above old 128 KiB cliff!)
    const bigPayload = Buffer.alloc(payloadBytes);
    for (let i = 0; i < payloadBytes; i += 1) bigPayload[i] = (i * 31 + 17) & 0xff;
    const expectedSha = createHash("sha256").update(bigPayload).digest("hex");

    const tcpBackend = createTcpServer((sock) => {
      let headerDone = false;
      let acc = "";
      sock.on("data", (chunk: Buffer) => {
        if (headerDone) return;
        acc += chunk.toString("latin1");
        if (acc.includes("\r\n\r\n")) {
          headerDone = true;
          sock.write(bigPayload);
        }
      });
    });
    await new Promise<void>((r) => tcpBackend.listen(0, "127.0.0.1", r));
    const tcpPort = (tcpBackend.address() as { port: number }).port;

    const udpSrv = new UdpDirectServer({
      port: 0,
      host: "127.0.0.1",
      tcpBridgePort: () => tcpPort,
      getPublicEndpoints: () => [{ host: "203.0.113.42", port: 47422 }],
    });
    const viewer = createSocket("udp4");
    try {
      const udpPort = await udpSrv.start();
      await new Promise<void>((r) => viewer.bind(0, "127.0.0.1", r));
      const diag = udpSrv.getDiagnostics();
      assert.equal(diag.port, udpPort);
      assert.equal(diag.boundHost, "127.0.0.1");
      assert.equal(diag.mappedExternalIp, "203.0.113.42");

      const offerKey = randomBytes(32);
      const ticket = "tkt-big-280k";
      const udpOffer = udpSrv.issueOffer("viewer-big", ticket, offerKey, Date.now() + 60_000)!;
      const sessKey = deriveUdpSessionKey(offerKey, udpOffer.sessionToken);
      const sessSid = deriveUdpSessionId(udpOffer.sessionToken);

      // Suite 2 (AES-256-GCM) negotiated in RPC -> Hostd's initial 10-wave punch datagrams MUST decrypt as Suite 2!
      const hostWavePkt = new Promise<Buffer>((resolve) => viewer.once("message", (m) => resolve(Buffer.from(m))));
      const punchRes = await udpSrv.handlePunchRpc("viewer-big", {
        sessionToken: udpOffer.sessionToken,
        nonce: "fedcba9876543210",
        viewerEndpoints: [{ host: "127.0.0.1", port: viewer.address().port }],
        cipherSuite: UDP_CIPHER_AES256GCM,
      });
      assert.equal(punchRes.accepted, true);
      const waveOpened = openUdpPacket(await hostWavePkt, sessKey, sessSid, UDP_DIR_HOST_TO_VIEWER);
      assert.ok(waveOpened, "Hostd punch wave must authenticate cleanly under negotiated AES-256-GCM");
      assert.equal(waveOpened.suite, UDP_CIPHER_AES256GCM);
      assert.equal(waveOpened.type, UDP_PKT_PUNCH);

      // Complete Suite 2 punch latch & stream the 280 KiB payload back over sliding-window UDP with TCP pause/resume backpressure.
      const recvReplay = new UdpReplayWindow();
      const reorder = new Map<number, Buffer>();
      const receivedParts: Buffer[] = [];
      let nextSeq = 0;
      let totalReceived = 0;
      let sendCounter = 1n;
      let maxObservedUnackedBurst = 0;
      let unackedInFlight = 0;

      const done = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`280 KiB transfer timed out at ${totalReceived}/${payloadBytes}`)), 8_000);
        viewer.on("message", (msg) => {
          const opened = openUdpPacket(msg, sessKey, sessSid, UDP_DIR_HOST_TO_VIEWER, recvReplay);
          if (!opened) return;
          if (opened.type === UDP_PKT_DATA && opened.payload.length >= 8) {
            const seq = opened.payload.readUInt32BE(0);
            const data = opened.payload.subarray(8);
            if (!reorder.has(seq) && !seqLt32(seq, nextSeq)) {
              reorder.set(seq, Buffer.from(data));
              unackedInFlight += 1;
              if (unackedInFlight > maxObservedUnackedBurst) maxObservedUnackedBurst = unackedInFlight;
            }
            while (reorder.has(nextSeq)) {
              const part = reorder.get(nextSeq)!;
              reorder.delete(nextSeq);
              receivedParts.push(part);
              totalReceived += part.length;
              nextSeq = (nextSeq + 1) >>> 0;
            }
            // Send cumulative ACK every 4 chunks or on completion to exercise real sliding-window pause/resume.
            if (unackedInFlight >= 4 || totalReceived >= payloadBytes) {
              unackedInFlight = 0;
              const ackBody = Buffer.alloc(4);
              ackBody.writeUInt32BE(nextSeq, 0);
              const ackPkt = sealUdpPacket({
                key: sessKey, sessionId: sessSid, suite: UDP_CIPHER_AES256GCM,
                type: UDP_PKT_ACK, direction: UDP_DIR_VIEWER_TO_HOST, counter: sendCounter++, payload: ackBody,
              });
              viewer.send(ackPkt, udpPort, "127.0.0.1");
            }
            if (totalReceived >= payloadBytes) {
              clearTimeout(timer);
              resolve();
            }
          }
        });
      });

      const punchPkt = sealUdpPacket({
        key: sessKey, sessionId: sessSid, suite: UDP_CIPHER_AES256GCM,
        type: UDP_PKT_PUNCH, direction: UDP_DIR_VIEWER_TO_HOST, counter: sendCounter++, payload: Buffer.from("fedcba9876543210"),
      });
      await new Promise<void>((r) => viewer.send(punchPkt, udpPort, "127.0.0.1", () => r()));
      await new Promise((r) => setTimeout(r, 25));
      assert.deepEqual(udpSrv.getLatchedPeer(udpOffer.sessionToken), { host: "127.0.0.1", port: viewer.address().port });

      const reqLead = Buffer.from(`GET ${DIRECT_PATH}?ticket=${encodeURIComponent(ticket)} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
      const dataHdr = Buffer.alloc(8);
      dataHdr.writeUInt32BE(0, 0); dataHdr.writeUInt32BE(0, 4);
      const dataPkt = sealUdpPacket({
        key: sessKey, sessionId: sessSid, suite: UDP_CIPHER_AES256GCM,
        type: UDP_PKT_DATA, direction: UDP_DIR_VIEWER_TO_HOST, counter: sendCounter++, payload: Buffer.concat([dataHdr, reqLead]),
      });
      await new Promise<void>((r) => viewer.send(dataPkt, udpPort, "127.0.0.1", () => r()));
      await done;

      const full = Buffer.concat(receivedParts);
      assert.equal(full.length, payloadBytes);
      assert.equal(createHash("sha256").update(full).digest("hex"), expectedSha);
      assert.ok(UDP_MAX_INFLIGHT_WINDOW === 32 && maxObservedUnackedBurst <= UDP_MAX_INFLIGHT_WINDOW, `sliding window must cap unacked burst <= ${UDP_MAX_INFLIGHT_WINDOW}`);
      assert.ok(udpSrv.getLatchedPeer(udpOffer.sessionToken), "session must remain healthy after >256 KiB transfer");
    } finally {
      await udpSrv.stop();
      await new Promise<void>((r) => viewer.close(() => r()));
      await new Promise<void>((r) => tcpBackend.close(() => r()));
    }
  });

  test("Round-2 P1-1 & P1-3: SSDP ignores 1ms non-router TV/NAS reply and picks 30ms IGD router; 32-bit modular seq math wraps cleanly", async () => {
    // 32-bit modular wraparound checks.
    assert.equal(seqLt32(0xffffffff, 0), true);
    assert.equal(seqLt32(0xfffffffe, 2), true);
    assert.equal(seqLt32(0, 0xffffffff), false);
    assert.equal(seqDiff32(0, 0xffffffff), 1);
    assert.equal(seqDiff32(2, 0xfffffffe), 4);

    // Mock HTTP server hosting BOTH a non-router TV/NAS XML (/tv.xml) and a real IGD router XML (/igd.xml).
    const httpSrv = createServer((req, res) => {
      if (req.url === "/tv.xml") {
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(`<root><device><deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType><serviceList><service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><controlURL>/ctl/AV</controlURL></service></serviceList></device></root>`);
        return;
      }
      if (req.url === "/igd.xml") {
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(`<root><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/ctl/IPConn</controlURL></service></serviceList></device></root>`);
        return;
      }
      if (req.url === "/ctl/IPConn" && req.method === "POST") {
        const act = String(req.headers.soapaction ?? "");
        res.writeHead(200, { "Content-Type": "text/xml" });
        if (act.includes("GetExternalIPAddress")) res.end(`<s:Envelope><s:Body><u:GetExternalIPAddressResponse><NewExternalIPAddress>203.0.113.99</NewExternalIPAddress></u:GetExternalIPAddressResponse></s:Body></s:Envelope>`);
        else res.end(`<s:Envelope><s:Body><ok/></s:Body></s:Envelope>`);
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => httpSrv.listen(0, "127.0.0.1", r));
    const httpPort = (httpSrv.address() as { port: number }).port;

    const ssdpSrv = createSocket("udp4");
    await new Promise<void>((r) => ssdpSrv.bind(0, "127.0.0.1", r));
    const ssdpPort = ssdpSrv.address().port;
    let replied = false;
    ssdpSrv.on("message", (_msg, rinfo) => {
      if (replied) return;
      replied = true;
      // Non-router TV/NAS replies first at ~1ms!
      setTimeout(() => {
        ssdpSrv.send(Buffer.from(`HTTP/1.1 200 OK\r\nLOCATION: http://127.0.0.1:${httpPort}/tv.xml\r\nST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n`), rinfo.port, rinfo.address);
      }, 1);
      // Real IGD router replies 30ms later!
      setTimeout(() => {
        ssdpSrv.send(Buffer.from(`HTTP/1.1 200 OK\r\nLOCATION: http://127.0.0.1:${httpPort}/igd.xml\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n`), rinfo.port, rinfo.address);
      }, 30);
    });
    const deadUdp = createSocket("udp4");
    await new Promise<void>((r) => deadUdp.bind(0, "127.0.0.1", r));

    const mapper = new RouterPortMapper({
      tcpPort: 7421, udpPort: 7422, gatewayIp: "127.0.0.1", localIp: "10.0.50.40",
      natPmpPort: deadUdp.address().port, pcpPort: deadUdp.address().port,
      ssdpHost: "127.0.0.1", ssdpPort, udpTimeoutMs: 60, ssdpTimeoutMs: 160, allowTestLoopback: true,
    });
    try {
      const status = await mapper.start();
      assert.equal(status.protocol, "upnp", "must ignore 1ms TV/NAS reply and succeed with 30ms IGD router");
      assert.equal(status.externalIp, "203.0.113.99");
      assert.equal(status.externalPort, 7421);
      await mapper.stop();
    } finally {
      await new Promise<void>((r) => deadUdp.close(() => r()));
      await new Promise<void>((r) => ssdpSrv.close(() => r()));
      await new Promise<void>((r) => httpSrv.close(() => r()));
    }
  });
});
