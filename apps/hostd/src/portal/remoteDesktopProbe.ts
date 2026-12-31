/**
 * Zero-intrusion Host External Remote Desktop Auto-Discovery Probe.
 *
 * Automatically detects installed/running open-source and OS-native remote desktop hosts
 * without spawning heavy services or touching credentials:
 * - Sunshine / Apollo (GPL-3.0, TCP 47984 / 47989 / 47990) -> Moonlight mobile client
 * - RustDesk (AGPL-3.0, TCP 21118 direct IP + optional plaintext peer ID from RustDesk.toml)
 * - Native Screen Sharing / VNC (TCP 5900 on macOS/Linux) & Windows RDP (TCP 3389)
 *
 * Ranks host LAN and NetBird/mesh VPN IPv4 addresses while filtering virtual bridges, loopback,
 * link-local, and fake-IP TUN addresses. All I/O is dependency-injectable for hermetic tests.
 */
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { join, posix, win32 } from "node:path";

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? win32.join(...parts) : posix.join(...parts);
}
import {
  RDP_DEFAULT_PORT,
  RUSTDESK_DIRECT_PORT,
  SUNSHINE_DISCOVERY_PORTS,
  SUNSHINE_HTTPS_PORT,
  SUNSHINE_WEBUI_PORT,
  VNC_DEFAULT_PORT,
  classifyHostAddressKind,
  isUsableRemoteHostAddress,
  rankHostPreferredAddresses,
  type HostPreferredAddress,
  type HostRemoteDesktopInfo,
  type HostRemoteDesktopService,
} from "@herdr-pocket/protocol";
import { isNonRoutableDirectAddress, isVirtualBridgeInterface, rankDirectInterfacePriority } from "../direct.ts";

/** Bounded local loopback TCP dial timeout (ms) so probing 6 ports in parallel finishes quickly. */
export const REMOTE_DESKTOP_PORT_PROBE_TIMEOUT_MS = 180;

export interface RemoteDesktopProbeDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  now?: () => number;
  networkInterfaces?: typeof networkInterfaces;
  hasCmd?: (cmd: string) => boolean;
  pathExists?: (path: string) => boolean;
  readFileText?: (path: string) => string | null;
  probePort?: (port: number) => Promise<boolean>;
}

function defaultHasCommand(cmd: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, pathExists: (p: string) => boolean): boolean {
  if (cmd.includes("/") || cmd.includes("\\")) return pathExists(cmd);
  const sep = platform === "win32" ? ";" : ":";
  const dirs = (env.PATH ?? "").split(sep).filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      if (pathExists(join(dir, `${cmd}${ext}`))) return true;
    }
  }
  return false;
}

function defaultReadText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Non-blocking loopback TCP port probe (127.0.0.1) with bounded timeout; never throws. */
export function probeLocalLoopbackPort(
  port: number,
  timeoutMs = REMOTE_DESKTOP_PORT_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {
        // ignore close errors
      }
      resolve(open);
    };
    const sock = createConnection({ host: "127.0.0.1", port });
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

/**
 * Extracts a plaintext RustDesk peer ID (`id = '123456789'`) from `RustDesk.toml` content.
 * Strictly ignores encrypted `enc_id` fields and NEVER reads password/key fields.
 */
export function parseRustDeskPlaintextPeerId(tomlText: string | null | undefined): string | null {
  if (typeof tomlText !== "string" || !tomlText) return null;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^id\s*=\s*['"]([A-Za-z0-9_-]{4,64})['"]/.exec(line);
    if (m?.[1]) return m[1];
  }
  return null;
}

/**
 * Collects and ranks reachable host IPv4 addresses for external remote desktop clients:
 * physical LAN first, NetBird (`wt*`/`netbird*`) and other mesh VPNs explicitly tagged,
 * virtual bridges (`bridge*`/`docker*`/`vmenet*`/`ap1`), loopback, link-local, and fake-IP dropped.
 */
export function collectRemoteDesktopAddresses(
  nets: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): {
  addresses: HostPreferredAddress[];
  preferredAddress: string | null;
  vpnAddress: string | null;
} {
  const raw: Array<HostPreferredAddress & { rank: number }> = [];
  for (const [iface, entries] of Object.entries(nets)) {
    if (!entries || isVirtualBridgeInterface(iface)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      if (!(entry.family === "IPv4" || (entry.family as unknown) === 4)) continue;
      if (isNonRoutableDirectAddress(entry.address) || !isUsableRemoteHostAddress(entry.address)) continue;
      const kind = classifyHostAddressKind(entry.address, iface);
      raw.push({
        address: entry.address,
        kind,
        iface,
        rank: rankDirectInterfacePriority(iface, entry.address),
      });
    }
  }
  raw.sort((a, b) => a.rank - b.rank || (a.iface ?? "").localeCompare(b.iface ?? "", undefined, { numeric: true }) || a.address.localeCompare(b.address));
  const addresses = rankHostPreferredAddresses(
    raw.map(({ address, kind, iface }) => ({ address, kind, iface })),
    "lan_first",
  );
  const preferredAddress = addresses[0]?.address ?? null;
  const vpnRanked = rankHostPreferredAddresses(
    addresses.filter((a) => a.kind === "netbird" || a.kind === "vpn"),
    "vpn_first",
  );
  const vpnAddress = vpnRanked[0]?.address ?? null;
  return { addresses, preferredAddress, vpnAddress };
}

function sunshineInstallAndEnableCommands(platform: NodeJS.Platform): {
  installCommand: string;
  enableCommand: string;
} {
  if (platform === "darwin") {
    return {
      installCommand: "brew install LizardByte/homebrew/sunshine",
      enableCommand: "brew services start sunshine",
    };
  }
  if (platform === "win32") {
    return {
      installCommand: "winget install --id LizardByte.Sunshine -e",
      enableCommand: "Start-Service SunshineService",
    };
  }
  return {
    installCommand: "flatpak install -y flathub dev.lizardbyte.app.Sunshine",
    enableCommand: "systemctl --user enable --now sunshine",
  };
}

function rustdeskInstallAndEnableCommands(platform: NodeJS.Platform): {
  installCommand: string;
  enableCommand: string;
} {
  if (platform === "darwin") {
    return {
      installCommand: "brew install --cask rustdesk",
      enableCommand: "open -a RustDesk",
    };
  }
  if (platform === "win32") {
    return {
      installCommand: "winget install --id RustDesk.RustDesk -e",
      enableCommand: "Start-Process rustdesk",
    };
  }
  return {
    installCommand: "flatpak install -y flathub com.rustdesk.RustDesk",
    enableCommand: "systemctl enable --now rustdesk",
  };
}

function rustdeskConfigCandidatePaths(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string[] {
  if (platform === "darwin") {
    return [
      joinForPlatform(platform, home, "Library/Preferences/com.carriez.RustDesk/RustDesk.toml"),
      "/Library/Preferences/com.carriez.RustDesk/RustDesk.toml",
    ];
  }
  if (platform === "win32") {
    const appData = env.APPDATA || joinForPlatform(platform, home, "AppData", "Roaming");
    const sysRoot = env.SystemRoot || "C:\\Windows";
    return [
      joinForPlatform(platform, appData, "RustDesk", "config", "RustDesk.toml"),
      joinForPlatform(platform, sysRoot, "ServiceProfiles", "LocalService", "AppData", "Roaming", "RustDesk", "config", "RustDesk.toml"),
    ];
  }
  return [
    joinForPlatform(platform, home, ".config/rustdesk/RustDesk.toml"),
    "/root/.config/rustdesk/RustDesk.toml",
  ];
}

function detectSunshineOrApollo(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  hasCmd: (cmd: string) => boolean,
  pathExists: (p: string) => boolean,
): { installed: boolean; variant: "Apollo" | "Sunshine" } {
  const apolloPaths =
    platform === "win32"
      ? [
          joinForPlatform(platform, env.ProgramFiles || "C:\\Program Files", "Apollo", "apollo.exe"),
          joinForPlatform(platform, env.ProgramFiles || "C:\\Program Files", "Apollo", "sunshine.exe"),
        ]
      : platform === "darwin"
        ? ["/Applications/Apollo.app", "/opt/homebrew/bin/apollo"]
        : ["/usr/bin/apollo", "/usr/local/bin/apollo"];
  if (hasCmd("apollo") || apolloPaths.some((p) => pathExists(p))) {
    return { installed: true, variant: "Apollo" };
  }
  const sunshinePaths =
    platform === "win32"
      ? [
          joinForPlatform(platform, env.ProgramFiles || "C:\\Program Files", "Sunshine", "sunshine.exe"),
          joinForPlatform(platform, env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Sunshine", "sunshine.exe"),
        ]
      : platform === "darwin"
        ? ["/Applications/Sunshine.app", "/opt/homebrew/bin/sunshine", "/usr/local/bin/sunshine"]
        : ["/usr/bin/sunshine", "/usr/local/bin/sunshine", "/var/lib/flatpak/app/dev.lizardbyte.app.Sunshine"];
  if (hasCmd("sunshine") || sunshinePaths.some((p) => pathExists(p))) {
    return { installed: true, variant: "Sunshine" };
  }
  return { installed: false, variant: "Sunshine" };
}

function detectRustDeskInstalled(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  hasCmd: (cmd: string) => boolean,
  pathExists: (p: string) => boolean,
): boolean {
  if (hasCmd("rustdesk")) return true;
  const paths =
    platform === "win32"
      ? [
          joinForPlatform(platform, env.ProgramFiles || "C:\\Program Files", "RustDesk", "rustdesk.exe"),
          joinForPlatform(platform, env.LOCALAPPDATA || "", "Programs", "RustDesk", "rustdesk.exe"),
        ].filter(Boolean)
      : platform === "darwin"
        ? ["/Applications/RustDesk.app", "/opt/homebrew/bin/rustdesk", "/usr/local/bin/rustdesk"]
        : ["/usr/bin/rustdesk", "/usr/local/bin/rustdesk", "/var/lib/flatpak/app/com.rustdesk.RustDesk"];
  return paths.some((p) => pathExists(p));
}

/**
 * Probes host external remote desktop tools & preferred direct-connect addresses.
 * Runs all local loopback port checks concurrently with a strict 180ms timeout.
 */
export async function probeHostRemoteDesktop(deps: RemoteDesktopProbeDeps = {}): Promise<HostRemoteDesktopInfo> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const home = deps.homeDir ?? homedir();
  const now = deps.now ?? (() => Date.now());
  const pathExists = deps.pathExists ?? existsSync;
  const hasCmd = deps.hasCmd ?? ((cmd: string) => defaultHasCommand(cmd, platform, env, pathExists));
  const readFileText = deps.readFileText ?? defaultReadText;
  const probePort = deps.probePort ?? ((port: number) => probeLocalLoopbackPort(port));
  const getNets = deps.networkInterfaces ?? networkInterfaces;

  const netInfo = collectRemoteDesktopAddresses(getNets());

  // Probe Sunshine/Apollo (47984/47989/47990), RustDesk (21118), VNC (5900), RDP (3389) in parallel.
  const portsToCheck = [
    ...SUNSHINE_DISCOVERY_PORTS,
    RUSTDESK_DIRECT_PORT,
    VNC_DEFAULT_PORT,
    RDP_DEFAULT_PORT,
  ] as const;
  const portResults = await Promise.all(
    portsToCheck.map(async (port) => ({ port, open: await probePort(port).catch(() => false) })),
  );
  const openPorts = new Set<number>(portResults.filter((r) => r.open).map((r) => r.port));

  // 1. Sunshine / Apollo
  const sunshineDetect = detectSunshineOrApollo(platform, env, hasCmd, pathExists);
  const sunshineActivePorts = SUNSHINE_DISCOVERY_PORTS.filter((p) => openPorts.has(p));
  const sunshineRunning = sunshineActivePorts.length > 0;
  const sunshineCmds = sunshineInstallAndEnableCommands(platform);
  const sunshineSvc: HostRemoteDesktopService = {
    id: "sunshine",
    name: sunshineDetect.variant,
    license: "GPL-3.0",
    installed: sunshineDetect.installed || sunshineRunning,
    running: sunshineRunning,
    port: sunshineActivePorts[0] ?? SUNSHINE_HTTPS_PORT,
    ...(sunshineActivePorts.length > 0 ? { activePorts: [...sunshineActivePorts] } : {}),
    webUiPort: SUNSHINE_WEBUI_PORT,
    installCommand: sunshineCmds.installCommand,
    enableCommand: sunshineCmds.enableCommand,
  };

  // 2. RustDesk
  const rustdeskPortOpen = openPorts.has(RUSTDESK_DIRECT_PORT);
  const rustdeskInstalled = detectRustDeskInstalled(platform, env, hasCmd, pathExists) || rustdeskPortOpen;
  let rustdeskPeerId: string | null = null;
  for (const cfgPath of rustdeskConfigCandidatePaths(platform, env, home)) {
    if (!pathExists(cfgPath)) continue;
    const id = parseRustDeskPlaintextPeerId(readFileText(cfgPath));
    if (id) {
      rustdeskPeerId = id;
      break;
    }
  }
  const rustdeskCmds = rustdeskInstallAndEnableCommands(platform);
  const rustdeskSvc: HostRemoteDesktopService = {
    id: "rustdesk",
    name: "RustDesk",
    license: "AGPL-3.0",
    installed: rustdeskInstalled,
    running: rustdeskPortOpen,
    port: RUSTDESK_DIRECT_PORT,
    ...(rustdeskPortOpen ? { activePorts: [RUSTDESK_DIRECT_PORT] } : {}),
    ...(rustdeskPeerId ? { peerId: rustdeskPeerId } : {}),
    installCommand: rustdeskCmds.installCommand,
    enableCommand: rustdeskCmds.enableCommand,
  };

  const services: HostRemoteDesktopService[] = [sunshineSvc, rustdeskSvc];

  // 3. Native OS Screen Sharing (macOS VNC / Windows RDP / Linux VNC+RDP)
  const vncOpen = openPorts.has(VNC_DEFAULT_PORT);
  const rdpOpen = openPorts.has(RDP_DEFAULT_PORT);
  if (platform === "darwin") {
    services.push({
      id: "vnc",
      name: "macOS 屏幕共享",
      license: "系统原生",
      installed: true,
      running: vncOpen,
      port: VNC_DEFAULT_PORT,
      ...(vncOpen ? { activePorts: [VNC_DEFAULT_PORT] } : {}),
      enableCommand: 'open "x-apple.systempreferences:com.apple.Sharing-Settings.extension"',
    });
  } else if (platform === "win32") {
    services.push({
      id: "rdp",
      name: "Windows 远程桌面",
      license: "系统原生",
      installed: true,
      running: rdpOpen,
      port: RDP_DEFAULT_PORT,
      ...(rdpOpen ? { activePorts: [RDP_DEFAULT_PORT] } : {}),
      enableCommand:
        "Set-ItemProperty -Path 'HKLM:\\System\\CurrentControlSet\\Control\\Terminal Server' -Name 'fDenyTSConnections' -Value 0; Enable-NetFirewallRule -DisplayGroup 'Remote Desktop'",
    });
  } else {
    const linuxVncInstalled =
      vncOpen || hasCmd("x11vnc") || hasCmd("x0vncserver") || hasCmd("wayvnc") || hasCmd("vncserver");
    services.push({
      id: "vnc",
      name: "Linux VNC 共享",
      license: "开源协议",
      installed: linuxVncInstalled,
      running: vncOpen,
      port: VNC_DEFAULT_PORT,
      ...(vncOpen ? { activePorts: [VNC_DEFAULT_PORT] } : {}),
      installCommand: "sudo apt install -y tigervnc-scraping-server",
      enableCommand: "x0vncserver -display :0 -rfbport 5900",
    });
    if (rdpOpen || hasCmd("grdctl") || hasCmd("xrdp")) {
      services.push({
        id: "rdp",
        name: "Linux RDP 共享",
        license: "开源协议",
        installed: true,
        running: rdpOpen,
        port: RDP_DEFAULT_PORT,
        ...(rdpOpen ? { activePorts: [RDP_DEFAULT_PORT] } : {}),
        installCommand: "sudo apt install -y xrdp",
        enableCommand: "sudo systemctl enable --now xrdp",
      });
    }
  }

  return {
    platform,
    addresses: netInfo.addresses,
    preferredAddress: netInfo.preferredAddress,
    vpnAddress: netInfo.vpnAddress,
    services,
    probedAt: now(),
  };
}
