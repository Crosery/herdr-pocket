// Safe user-level service supervision self-heal for managed hostd installs.
// Only repairs LaunchAgent / user systemd definitions belonging to a verified user-writable
// managed release root inside the user's home directory; never touches `.git` source checkouts
// or system-wide directories.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { APP_ROOT, SERVICES, linkTarget } from "@herdr-pocket/update";

const execFileAsync = promisify(execFile);
const SERVICE_CMD_TIMEOUT_MS = 4_000;

export const HOST_LAUNCHD_LABELS = [...new Set([SERVICES.hostLaunchd, SERVICES.legacyHostLaunchd])] as const;
export const HOST_SYSTEMD_UNITS = [...new Set([SERVICES.hostSystemd, SERVICES.legacyHostSystemd])] as const;

export interface HostdServiceHealDeps {
  platform?: NodeJS.Platform;
  home?: string;
  appRoot?: string;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  run?: (cmd: string, args: string[], opts: { timeout: number; maxBuffer: number; windowsHide: boolean }) => Promise<{ stdout: string; stderr: string }>;
}

export interface HostdServiceHealResult {
  repaired: boolean;
  reason: string;
  serviceId?: string;
  serviceFile?: string;
}

function xmlEscape(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function isPathInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function hasGitDirectoryUpTo(startDir: string, stopDir: string): boolean {
  let cur = resolve(startDir);
  const stop = resolve(stopDir);
  for (;;) {
    if (existsSync(join(cur, ".git"))) return true;
    if (cur === stop) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function nearestExistingDir(targetPath: string): string | null {
  let cur = resolve(targetPath);
  for (;;) {
    if (existsSync(cur)) return cur;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function isDirWritable(targetDir: string): boolean {
  const existing = nearestExistingDir(targetDir);
  if (!existing) return false;
  try {
    accessSync(existing, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Verifies that `root` is a real, user-owned, writable managed release installation
 * inside `home` with no `.git` working tree.
 */
export function isSafeManagedUserInstallRoot(
  root: string,
  opts: { home: string; appRoot: string },
): { ok: true; resolvedRoot: string; resolvedHome: string } | { ok: false; reason: string } {
  if (!root || !isAbsolute(root) || !existsSync(root)) {
    return { ok: false, reason: "install root missing" };
  }
  if (!opts.home || !isAbsolute(opts.home) || !existsSync(opts.home)) {
    return { ok: false, reason: "home dir missing" };
  }
  let resolvedRoot: string;
  let resolvedHome: string;
  let resolvedAppRoot: string;
  let resolvedCurrent: string;
  try {
    resolvedRoot = realpathSync(root);
    resolvedHome = realpathSync(opts.home);
    resolvedAppRoot = realpathSync(opts.appRoot);
  } catch {
    return { ok: false, reason: "cannot resolve install paths" };
  }
  if (!isPathInside(resolvedRoot, resolvedHome) || resolvedRoot === resolvedHome) {
    return { ok: false, reason: "install root outside user home" };
  }
  if (existsSync(join(resolvedRoot, ".git")) || hasGitDirectoryUpTo(resolvedAppRoot, resolvedHome)) {
    return { ok: false, reason: "git checkout is not a managed install" };
  }
  const currentLink = linkTarget(root, "current");
  const currentDir = join(root, "current");
  if (!currentLink || !existsSync(currentDir)) {
    return { ok: false, reason: "managed current symlink missing" };
  }
  try {
    resolvedCurrent = realpathSync(currentDir);
  } catch {
    return { ok: false, reason: "cannot resolve current symlink" };
  }
  if (resolvedCurrent !== resolvedAppRoot) {
    return { ok: false, reason: "running release does not match current symlink" };
  }
  if (!existsSync(join(currentDir, "apps", "hostd", "src", "cli.ts"))) {
    return { ok: false, reason: "current hostd entrypoint missing" };
  }
  if (!isDirWritable(resolvedRoot)) {
    return { ok: false, reason: "install root is not user-writable" };
  }
  return { ok: true, resolvedRoot, resolvedHome };
}

function buildServicePathEnv(execPath: string, home: string, existingPath?: string): string {
  const entries: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    const trimmed = p.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      entries.push(trimmed);
    }
  };
  add(dirname(execPath));
  if (existingPath) {
    for (const part of existingPath.split(":")) add(part);
  }
  add(join(home, ".local", "bin"));
  add("/opt/homebrew/bin");
  add("/usr/local/bin");
  add("/usr/bin");
  add("/bin");
  add("/usr/sbin");
  add("/sbin");
  return entries.join(":");
}

function fileBelongsToInstallRootOrBrand(text: string, root: string, resolvedRoot: string): boolean {
  if (text.includes(root) || text.includes(resolvedRoot)) return true;
  return /(?:herdr-pocket|atmamis)\/(?:current|releases\/[^/\s<"']+)\/apps\/hostd\/(?:src\/cli\.ts|bin\/(?:herdr-pocket|hrp|atma|atmamis))/.test(text);
}

export function renderLaunchdPlist(opts: {
  label: string;
  nodePath: string;
  cliPath: string;
  home: string;
  pathEnv: string;
  logFile: string;
}): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    "<!-- Managed by Herdr Pocket hostd supervision self-heal. -->",
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key><string>${xmlEscape(opts.label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${xmlEscape(opts.nodePath)}</string>`,
    "    <string>--no-warnings</string>",
    `    <string>${xmlEscape(opts.cliPath)}</string>`,
    "    <string>run</string>",
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    `    <key>HOME</key><string>${xmlEscape(opts.home)}</string>`,
    `    <key>PATH</key><string>${xmlEscape(opts.pathEnv)}</string>`,
    "  </dict>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><true/>",
    "  <key>ThrottleInterval</key><integer>10</integer>",
    `  <key>StandardOutPath</key><string>${xmlEscape(opts.logFile)}</string>`,
    `  <key>StandardErrorPath</key><string>${xmlEscape(opts.logFile)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function escapeSystemdArg(raw: string): string {
  return /[\s"'\\]/.test(raw) ? `"${raw.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : raw;
}

export function renderSystemdUnit(opts: {
  nodePath: string;
  cliPath: string;
  home: string;
  pathEnv: string;
}): string {
  const execStart = `${escapeSystemdArg(opts.nodePath)} --no-warnings ${escapeSystemdArg(opts.cliPath)} run`;
  return [
    "# Managed by Herdr Pocket hostd supervision self-heal.",
    "[Unit]",
    "Description=Herdr Pocket host",
    "After=network-online.target",
    "",
    "[Service]",
    `ExecStart=${execStart}`,
    `Environment="HOME=${opts.home.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
    `Environment="PATH=${opts.pathEnv.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
    "Restart=always",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function writeFileAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${randomUUID()}`;
  try {
    writeFileSync(tmp, content, { mode: 0o644, flag: "wx" });
    renameSync(tmp, filePath);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function plistHasCurrentEntryAndKeepAlive(text: string, cliPath: string, resolvedRoot: string): boolean {
  const hasKeepAlive = /<key>\s*KeepAlive\s*<\/key>\s*<true\s*\/>/i.test(text);
  const hasHome = /<key>\s*HOME\s*<\/key>\s*<string>[^<]+<\/string>/i.test(text);
  if (!hasKeepAlive || !hasHome) return false;
  const currentCliVariants = [
    cliPath,
    join(resolvedRoot, "current", "apps", "hostd", "src", "cli.ts"),
    join(dirname(dirname(cliPath)), "bin", "herdr-pocket"),
    join(dirname(dirname(cliPath)), "bin", "hrp"),
    join(dirname(dirname(cliPath)), "bin", "atma"),
    join(dirname(dirname(cliPath)), "bin", "atmamis"),
  ];
  return currentCliVariants.some((entry) => text.includes(`<string>${xmlEscape(entry)}</string>`));
}

function systemdUnitHasCurrentEntry(text: string, cliPath: string, resolvedRoot: string): boolean {
  const hasRestart = /^\s*Restart=always\s*$/m.test(text);
  const hasHome = /^\s*Environment=.*\bHOME=/m.test(text);
  if (!hasRestart || !hasHome) return false;
  const variants = [
    cliPath,
    join(resolvedRoot, "current", "apps", "hostd", "src", "cli.ts"),
    join(dirname(dirname(cliPath)), "bin", "herdr-pocket"),
    join(dirname(dirname(cliPath)), "bin", "hrp"),
    join(dirname(dirname(cliPath)), "bin", "atma"),
    join(dirname(dirname(cliPath)), "bin", "atmamis"),
  ];
  return variants.some((entry) => text.includes(entry)) && /^\s*ExecStart=.*\brun(?:\s|$)/m.test(text);
}

/**
 * Safely repairs a missing, stale, or pinned-release user service definition (`LaunchAgent` on
 * macOS or `systemd --user` on Linux) for a verified managed install root without killing the
 * active daemon process mid-preflight.
 */
export async function trySelfHealHostdService(
  root: string,
  pid: number,
  deps: HostdServiceHealDeps = {},
): Promise<HostdServiceHealResult> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") {
    return { repaired: false, reason: "platform not applicable" };
  }
  const home = deps.home ?? homedir();
  const appRoot = deps.appRoot ?? APP_ROOT;
  const safety = isSafeManagedUserInstallRoot(root, { home, appRoot });
  if (!safety.ok) {
    return { repaired: false, reason: safety.reason };
  }
  const execPath = deps.execPath ?? process.execPath;
  const env = deps.env ?? process.env;
  const run =
    deps.run ??
    (async (cmd, args, opts) => {
      const { stdout, stderr } = await execFileAsync(cmd, args, opts);
      return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
    });
  const cmdOpts = { timeout: SERVICE_CMD_TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: true };
  const cliPath = join(root, "current", "apps", "hostd", "src", "cli.ts");
  const pathEnv = buildServicePathEnv(execPath, home, env.PATH);

  if (platform === "darwin") {
    const agentsDir = join(home, "Library", "LaunchAgents");
    if (!isDirWritable(agentsDir)) {
      return { repaired: false, reason: "LaunchAgents directory not writable" };
    }
    const uid = deps.uid ?? process.getuid?.();
    let targetLabel: string = SERVICES.hostLaunchd;
    let launchdOwnsPid = false;
    if (uid !== undefined) {
      for (const candidate of HOST_LAUNCHD_LABELS) {
        try {
          const { stdout } = await run("launchctl", ["print", `gui/${uid}/${candidate}`], cmdOpts);
          if (stdout.includes(`pid = ${pid}`) && stdout.includes("state = running")) {
            targetLabel = candidate;
            launchdOwnsPid = true;
            break;
          }
        } catch {
          // Label not currently loaded in launchd; check next candidate.
        }
      }
    }
    if (!launchdOwnsPid && !existsSync(join(agentsDir, `${targetLabel}.plist`))) {
      const existingLabel = HOST_LAUNCHD_LABELS.find((candidate) => existsSync(join(agentsDir, `${candidate}.plist`)));
      if (existingLabel) targetLabel = existingLabel;
    }
    const plistPath = join(agentsDir, `${targetLabel}.plist`);
    if (existsSync(plistPath)) {
      const existing = readFileSync(plistPath, "utf8");
      if (plistHasCurrentEntryAndKeepAlive(existing, cliPath, safety.resolvedRoot)) {
        return { repaired: false, reason: "plist already healthy", serviceId: targetLabel, serviceFile: plistPath };
      }
      if (!launchdOwnsPid && !fileBelongsToInstallRootOrBrand(existing, root, safety.resolvedRoot)) {
        return {
          repaired: false,
          reason: "existing plist points outside managed install root",
          serviceId: targetLabel,
          serviceFile: plistPath,
        };
      }
    }
    const logDir = join(home, "Library", "Logs", "herdr-pocket");
    mkdirSync(logDir, { recursive: true });
    const plistContent = renderLaunchdPlist({
      label: targetLabel,
      nodePath: execPath,
      cliPath,
      home,
      pathEnv,
      logFile: join(logDir, "hostd.log"),
    });
    writeFileAtomic(plistPath, plistContent);
    return {
      repaired: true,
      reason: launchdOwnsPid ? "repaired active LaunchAgent plist" : "repaired LaunchAgent plist on disk",
      serviceId: targetLabel,
      serviceFile: plistPath,
    };
  }

  // Linux user-level systemd unit self-heal.
  const unitDir = join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user");
  if (!isDirWritable(unitDir)) {
    return { repaired: false, reason: "systemd user unit directory not writable" };
  }
  let targetUnit: string = SERVICES.hostSystemd;
  let systemdOwnsPid = false;
  for (const candidate of HOST_SYSTEMD_UNITS) {
    try {
      const { stdout } = await run(
        "systemctl",
        ["--user", "show", candidate, "--property=MainPID,ActiveState"],
        cmdOpts,
      );
      if (stdout.includes(`MainPID=${pid}`) && stdout.includes("ActiveState=active")) {
        targetUnit = candidate;
        systemdOwnsPid = true;
        break;
      }
    } catch {
      // Unit not active; inspect next candidate.
    }
  }
  if (!systemdOwnsPid && !existsSync(join(unitDir, targetUnit))) {
    const existingUnit = HOST_SYSTEMD_UNITS.find((candidate) => existsSync(join(unitDir, candidate)));
    if (existingUnit) targetUnit = existingUnit;
  }
  const unitPath = join(unitDir, targetUnit);
  if (existsSync(unitPath)) {
    const existing = readFileSync(unitPath, "utf8");
    if (systemdUnitHasCurrentEntry(existing, cliPath, safety.resolvedRoot)) {
      return { repaired: false, reason: "systemd unit already healthy", serviceId: targetUnit, serviceFile: unitPath };
    }
    if (!systemdOwnsPid && !fileBelongsToInstallRootOrBrand(existing, root, safety.resolvedRoot)) {
      return {
        repaired: false,
        reason: "existing systemd unit points outside managed install root",
        serviceId: targetUnit,
        serviceFile: unitPath,
      };
    }
  }
  const unitContent = renderSystemdUnit({ nodePath: execPath, cliPath, home, pathEnv });
  writeFileAtomic(unitPath, unitContent);
  try {
    await run("systemctl", ["--user", "daemon-reload"], cmdOpts);
  } catch {
    // Non-fatal: unit file is repaired on disk even if user dbus is unavailable.
  }
  return {
    repaired: true,
    reason: systemdOwnsPid ? "repaired active systemd user unit" : "repaired systemd user unit on disk",
    serviceId: targetUnit,
    serviceFile: unitPath,
  };
}

/** Ensures a normalized POSIX-style path prefix check works cleanly when testing symlink aliases. */
export function normalizePathSep(p: string): string {
  return sep === "/" ? p : p.replaceAll("\\", "/");
}
