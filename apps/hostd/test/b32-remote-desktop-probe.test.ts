/**
 * Deterministic Host External Remote Desktop Probe Regression Suite (B32).
 *
 * Covers:
 * - Zero-intrusion detection of Sunshine / Apollo (47984/47989/47990), RustDesk (21118 +
 *   plaintext ID only, never secrets/enc_id), macOS Screen Sharing (VNC 5900), Windows RDP
 *   (3389), and Linux VNC/RDP with OS-appropriate install/enable commands.
 * - Network interface ranking: LAN preferred, NetBird (`wt*`/`netbird*`) explicitly tagged,
 *   virtual bridges (`bridge*`/`docker*`/`vmenet*`/`ap1`), loopback, link-local, and fake-IP dropped.
 * - Real loopback TCP probe against an ephemeral `127.0.0.1:0` server socket.
 */
import assert from "node:assert/strict";
import { createServer } from "node:net";
import test, { describe } from "node:test";
import {
  RDP_DEFAULT_PORT,
  RUSTDESK_DIRECT_PORT,
  SUNSHINE_HTTPS_PORT,
  SUNSHINE_HTTP_PAIR_PORT,
  SUNSHINE_WEBUI_PORT,
  VNC_DEFAULT_PORT,
} from "@herdr-pocket/protocol";
import {
  collectRemoteDesktopAddresses,
  parseRustDeskPlaintextPeerId,
  probeHostRemoteDesktop,
  probeLocalLoopbackPort,
} from "../src/portal/remoteDesktopProbe.ts";

function makeNetEntry(address: string, internal = false) {
  return {
    address,
    netmask: "255.255.255.0",
    family: "IPv4" as const,
    mac: "00:00:00:00:00:00",
    internal,
    cidr: `${address}/24`,
  };
}

describe("B32 Host External Remote Desktop Auto-Discovery Probe", () => {
  test("1. Ranks physical LAN first, tags NetBird/VPN explicitly, and strips virtual bridges, loopback, link-local & fake-IP", () => {
    const nets = {
      lo0: [makeNetEntry("127.0.0.1", true)],
      bridge100: [makeNetEntry("192.168.64.1")],
      docker0: [makeNetEntry("172.17.0.1")],
      vmenet0: [makeNetEntry("192.168.65.1")],
      ap1: [makeNetEntry("169.254.10.2")],
      utun9: [makeNetEntry("198.18.0.1")],
      wt0: [makeNetEntry("100.88.12.34")],
      en0: [makeNetEntry("192.168.1.42")],
      tailscale0: [makeNetEntry("100.64.55.9")],
    };

    const res = collectRemoteDesktopAddresses(nets);
    assert.equal(res.preferredAddress, "192.168.1.42");
    assert.equal(res.vpnAddress, "100.88.12.34");
    assert.deepEqual(
      res.addresses.map((a) => ({ address: a.address, kind: a.kind, iface: a.iface })),
      [
        { address: "192.168.1.42", kind: "lan", iface: "en0" },
        { address: "100.88.12.34", kind: "netbird", iface: "wt0" },
        { address: "100.64.55.9", kind: "vpn", iface: "tailscale0" },
      ],
    );
  });

  test("2. Parses RustDesk plaintext peer ID safely while ignoring enc_id and passwords", () => {
    assert.equal(
      parseRustDeskPlaintextPeerId(`
# comment
password = 'super-secret-never-return'
id = '123456789'
`),
      "123456789",
    );
    assert.equal(
      parseRustDeskPlaintextPeerId(`
enc_id = '00112233445566778899'
password = 'secret'
`),
      null,
    );
    assert.equal(parseRustDeskPlaintextPeerId(null), null);
  });

  test("3. macOS probe detects running Sunshine (47984/47989/47990), RustDesk plaintext ID, and native Screen Sharing (5900)", async () => {
    const existing = new Set<string>([
      "/Applications/Sunshine.app",
      "/Applications/RustDesk.app",
      "/home/demo/Library/Preferences/com.carriez.RustDesk/RustDesk.toml",
    ]);
    const openPorts = new Set<number>([
      SUNSHINE_HTTPS_PORT,
      SUNSHINE_HTTP_PAIR_PORT,
      SUNSHINE_WEBUI_PORT,
      VNC_DEFAULT_PORT,
    ]);

    const info = await probeHostRemoteDesktop({
      platform: "darwin",
      homeDir: "/home/demo",
      now: () => 1_700_000_000_000,
      networkInterfaces: () => ({
        en0: [makeNetEntry("10.0.0.15")],
        wt0: [makeNetEntry("100.90.1.5")],
      }),
      hasCmd: () => false,
      pathExists: (p) => existing.has(p),
      readFileText: (p) => (p.endsWith("RustDesk.toml") ? "id = '987654321'\n" : null),
      probePort: async (port) => openPorts.has(port),
    });

    assert.equal(info.platform, "darwin");
    assert.equal(info.preferredAddress, "10.0.0.15");
    assert.equal(info.vpnAddress, "100.90.1.5");
    assert.equal(info.probedAt, 1_700_000_000_000);

    const sunshine = info.services.find((s) => s.id === "sunshine")!;
    assert.equal(sunshine.name, "Sunshine");
    assert.equal(sunshine.license, "GPL-3.0");
    assert.equal(sunshine.installed, true);
    assert.equal(sunshine.running, true);
    assert.deepEqual(sunshine.activePorts, [47984, 47989, 47990]);
    assert.equal(sunshine.webUiPort, 47990);
    assert.match(sunshine.installCommand ?? "", /brew install/i);

    const rustdesk = info.services.find((s) => s.id === "rustdesk")!;
    assert.equal(rustdesk.license, "AGPL-3.0");
    assert.equal(rustdesk.installed, true);
    assert.equal(rustdesk.running, false);
    assert.equal(rustdesk.peerId, "987654321");
    assert.match(rustdesk.installCommand ?? "", /brew install --cask rustdesk/i);

    const vnc = info.services.find((s) => s.id === "vnc")!;
    assert.equal(vnc.name, "macOS 屏幕共享");
    assert.equal(vnc.installed, true);
    assert.equal(vnc.running, true);
    assert.equal(vnc.port, 5900);
    assert.match(vnc.enableCommand ?? "", /Sharing-Settings/i);
  });

  test("4. Windows probe distinguishes Apollo fork, detects RustDesk direct port 21118 and Windows RDP 3389", async () => {
    const info = await probeHostRemoteDesktop({
      platform: "win32",
      env: { ProgramFiles: "C:\\Program Files", APPDATA: "C:\\Users\\demo\\AppData\\Roaming", SystemRoot: "C:\\Windows" },
      homeDir: "C:\\Users\\demo",
      networkInterfaces: () => ({
        Ethernet: [makeNetEntry("192.168.50.8")],
      }),
      hasCmd: (cmd) => cmd === "apollo",
      pathExists: () => false,
      readFileText: () => null,
      probePort: async (port) => port === SUNSHINE_HTTPS_PORT || port === RUSTDESK_DIRECT_PORT || port === RDP_DEFAULT_PORT,
    });

    const apollo = info.services.find((s) => s.id === "sunshine")!;
    assert.equal(apollo.name, "Apollo");
    assert.equal(apollo.installed, true);
    assert.equal(apollo.running, true);
    assert.match(apollo.installCommand ?? "", /winget install/i);

    const rustdesk = info.services.find((s) => s.id === "rustdesk")!;
    assert.equal(rustdesk.installed, true);
    assert.equal(rustdesk.running, true);
    assert.deepEqual(rustdesk.activePorts, [21118]);
    assert.match(rustdesk.installCommand ?? "", /winget install/i);

    const rdp = info.services.find((s) => s.id === "rdp")!;
    assert.equal(rdp.name, "Windows 远程桌面");
    assert.equal(rdp.running, true);
    assert.equal(rdp.port, 3389);
    assert.match(rdp.enableCommand ?? "", /fDenyTSConnections/);
  });

  test("5. Linux probe surfaces flatpak/apt install commands when Sunshine/RustDesk/VNC are not installed", async () => {
    const info = await probeHostRemoteDesktop({
      platform: "linux",
      homeDir: "/home/demo",
      networkInterfaces: () => ({
        netbird0: [makeNetEntry("100.77.2.9")],
      }),
      hasCmd: () => false,
      pathExists: () => false,
      readFileText: () => null,
      probePort: async () => false,
    });

    assert.equal(info.preferredAddress, "100.77.2.9");
    assert.equal(info.vpnAddress, "100.77.2.9");
    const sunshine = info.services.find((s) => s.id === "sunshine")!;
    assert.equal(sunshine.installed, false);
    assert.equal(sunshine.running, false);
    assert.match(sunshine.installCommand ?? "", /flatpak install/i);
    const vnc = info.services.find((s) => s.id === "vnc")!;
    assert.equal(vnc.installed, false);
    assert.match(vnc.installCommand ?? "", /tigervnc-scraping-server/i);
  });

  test("6. probeLocalLoopbackPort accurately detects an ephemeral listening socket vs closed port", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const openPort = addr.port;
    try {
      assert.equal(await probeLocalLoopbackPort(openPort, 400), true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    assert.equal(await probeLocalLoopbackPort(openPort, 200), false);
  });
});
