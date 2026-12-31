/**
 * Cross-platform OpenCU (`Daily-AC/opencu`, v0.9.5, MIT) runtime discovery,
 * resilient multi-threaded on-demand installer, ADB device probing, and diagnostics.
 *
 * Herdr Pocket integration wrapper (AGPL-3.0-only); OpenCU itself is downloaded
 * on demand as an independent MIT-licensed external runtime with its verbatim
 * `LICENSE` preserved in the install directory.
 */

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  closeSync,
  writeSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type {
  ComputerUseDeviceSummary,
  ComputerUsePlatform,
  ComputerUseRuntimeMode,
  ComputerUseUpstreamInfo,
  RpcResult,
} from "@herdr-pocket/protocol";
import {
  OPENCU_ALLOWED_METADATA_HOSTS, OPENCU_ALLOWED_RELEASE_DOWNLOAD_HOSTS, OPENCU_DEFAULT_INSTALL_VERSION,
  OPENCU_PURE_SWIFT_MIN_VERSION,
  OPENCU_SWAP_DEFERRED_ERROR_CODE,
  assertAllowedUpstreamUrl,
  assertNoSymlinkPath,
  compareOpenCuVersions,
  computeOpenCuUpdateStatusFields,
  isLoopbackOriginUrl,
  readOpenCuManifestMetadata,
  resolveOfficialGithubReleaseChecksums,
  resolveOpenCuLaunchStrategy,
  resolveTargetOpenCuInstallVersion,
  runStagedOpenCuSmokeCheck,
  verifyStagedOpenCuEngineIntegrity,
  withTargetDirInstallLock,
  type OpenCuVersionDiscoveryDeps,
} from "./openCuUpdater.ts";
import { detectActivePortalSession, type OsCaptureDeps } from "./portal/osCapture.ts";

/** Legacy Node launch and attribution contract; not the installation default. */
export const OPENCU_VERSION = "0.9.2";
export const OPENCU_NPM_PACKAGE = "@z10/opencu";

export const OPENCU_UPSTREAM: ComputerUseUpstreamInfo = {
  name: "Daily-AC/opencu",
  author: "OpenCU contributors (Daily-AC)",
  repoUrl: "https://github.com/Daily-AC/opencu",
  license: "MIT",
  version: OPENCU_VERSION,
};
export const OPENCU_CURRENT_UPSTREAM = { ...OPENCU_UPSTREAM, version: OPENCU_DEFAULT_INSTALL_VERSION };

export interface OpenCuInstallation {
  installed: boolean;
  desktopReady: boolean;
  androidReady: boolean;
  runtimeMode?: ComputerUseRuntimeMode;
  source: "managed" | "system" | "none";
  installPath?: string;
  version?: string;
  serverScript?: string;
  nodeExecutable?: string;
  enginePath?: string;
  androidLauncher?: string;
  androidJar?: string;
  licensePath?: string;
  mcpCommand?: string;
  mcpArgs?: string[];
  androidCommand?: string;
  androidArgs?: string[];
}

export interface RuntimeExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type RuntimeExecFn = (
  cmd: string,
  args: string[],
  timeoutMs?: number,
  env?: NodeJS.ProcessEnv,
  cwd?: string,
) => Promise<RuntimeExecResult>;

export interface ComputerUseRuntimeDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  installDir?: string;
  execBin?: RuntimeExecFn;
  captureDeps?: OsCaptureDeps;
  skipCodesignVerify?: boolean;
  npmMirrors?: readonly string[];
  githubMirrors?: readonly string[];
  downloadFn?: typeof downloadWithResilience;
  fetchJsonFn?: (url: string, timeoutMs?: number) => Promise<unknown>;
  fetchTextFn?: (url: string, timeoutMs?: number) => Promise<string | null>;
  /** Injectable production dependency installer for macOS `@z10/opencu` `.tgz` extraction. */
  installNpmDepsFn?: (opts: {
    stageDir: string;
    execBin: RuntimeExecFn;
    env: NodeJS.ProcessEnv;
    npmMirrors: readonly string[];
    platform: NodeJS.Platform;
  }) => Promise<void>;
  /** Force pinned SHA-256 check even when a test injects a custom loopback `fetchJsonFn`. */
  enforcePinnedSha256?: boolean;
  /** Force staged `--doctor` smoke check even when `skipCodesignVerify` is set in tests. */
  enforceSmokeCheck?: boolean;
  /** Injectable upstream version discovery options for `"latest"` installs. */
  discoveryDeps?: OpenCuVersionDiscoveryDeps;
}

export interface ResilientDownloadOptions {
  mirrors: readonly string[];
  destPath: string;
  expectedSha256?: string;
  expectedSha512?: string;
  expectedSha1?: string;
  /** When true, fail-closed if none of expectedSha256/expectedSha512/expectedSha1 are provided. */
  requireChecksum?: boolean;
  concurrency?: number;
  initialChunkBytes?: number;
  minChunkBytes?: number;
  stallTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxRetriesPerChunk?: number;
  baseBackoffMs?: number;
  maxRedirects?: number;
  allowedHosts?: ReadonlySet<string>;
  allowLoopback?: boolean;
}

export interface ResilientDownloadResult {
  path: string;
  size: number;
  sha256: string;
  mirror: string;
  chunks: number;
  chunkSizeBytes: number;
  usedRange: boolean;
}

/**
 * Verified official SHA-256 digests for pinned OpenCU release archives & assets.
 * For non-pinned future versions, the installer fetches checksums preferring official
 * GitHub/npm origins and fails closed if no expected digest can be verified.
 */
export const OPENCU_PINNED_SHA256: Readonly<Record<string, Readonly<Partial<Record<string, string>>>>> = {
  "0.9.2": {
    "darwin-arm64": "32b1409eaed6ae9db64a504fef2ea86f8bc5eb99310e7c6d524bfcce52acb001",
    "win32-x64": "ade59a41e317769432971d5ad36375a3accb172897dbf63221b38e6b780ab0f4",
    "linux-x64": "3e34d527a889418c96eb2abb7c1167934f115fb316703651b4e04e600519b74b",
    "android-jar": "0c41818d70b0157fe1c0cfd69f52fc13515234c377a818f47d679f82c766b272",
  },
  "0.9.5": {
    "darwin-arm64": "2ef0145729afa21c335f96e3513b99559dfff2160dad6da8df1073c3242496b0",
    "darwin-arm64-pure-swift": "b3a06749c090e102628ce198437e07e2f6432cc1aedf64f07f5b5ca5e1f93f10",
    "win32-x64": "ade59a41e317769432971d5ad36375a3accb172897dbf63221b38e6b780ab0f4",
    "linux-x64": "3e34d527a889418c96eb2abb7c1167934f115fb316703651b4e04e600519b74b",
    "android-jar": "aeb691f70f6c4e62bff18efbb5cc1d16142c6b7ac6e768d7e0b1841f6068d12f",
  },
} as const;

const DEFAULT_NPM_MIRRORS = [
  "https://registry.npmmirror.com",
  "https://registry.npmjs.org",
] as const;

const DEFAULT_GITHUB_RELEASE_MIRRORS = [
  "https://ghfast.top/https://github.com/Daily-AC/opencu/releases/download",
  "https://gh-proxy.com/https://github.com/Daily-AC/opencu/releases/download",
  "https://github.com/Daily-AC/opencu/releases/download",
] as const;

const SHARED_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4 });
const SHARED_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4 });

export function defaultRuntimeExec(
  cmd: string,
  args: string[],
  timeoutMs = 15_000,
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): Promise<RuntimeExecResult> {
  return new Promise((resolvePromise) => {
    const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
    const actualCmd = isWinBatch ? "cmd.exe" : cmd;
    const actualArgs = isWinBatch ? ["/d", "/c", cmd, ...args] : args;
    execFile(
      actualCmd,
      actualArgs,
      {
        timeout: timeoutMs,
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        env,
        ...(cwd ? { cwd } : {}),
      },
      (err, stdout, stderr) => {
        const out = typeof stdout === "string" ? stdout : String(stdout ?? "");
        const errText = typeof stderr === "string" ? stderr : String(stderr ?? "");
        if (!err) {
          resolvePromise({ code: 0, stdout: out, stderr: errText });
          return;
        }
        const e = err as { code?: unknown; killed?: boolean; signal?: unknown; message?: string };
        if (typeof e.code === "number") {
          resolvePromise({ code: e.code, stdout: out, stderr: errText || e.message || "" });
          return;
        }
        resolvePromise({
          code: -1,
          stdout: out,
          stderr: errText || e.message || (e.killed ? "process timed out" : "exec error"),
        });
      },
    );
  });
}

export function resolveHostPlatform(platform: NodeJS.Platform = process.platform): ComputerUsePlatform {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

export function getHostPlatformCapabilities(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): {
  platform: ComputerUsePlatform;
  arch: string;
  supported: boolean;
  backgroundControlSupported: boolean;
  agentDesktopSupported: boolean;
  note?: string;
} {
  const cuPlatform = resolveHostPlatform(platform);
  if (platform === "darwin") {
    if (arch === "arm64") {
      return {
        platform: cuPlatform,
        arch,
        supported: true,
        backgroundControlSupported: true,
        agentDesktopSupported: true,
      };
    }
    return {
      platform: cuPlatform,
      arch,
      supported: false,
      backgroundControlSupported: false,
      agentDesktopSupported: false,
      note: "OpenCU macOS 桌面控制仅支持 Apple Silicon (arm64, macOS 14+)；当前 Intel Mac 仍可通过 ADB 控制 Android 14+ 设备。",
    };
  }
  if (platform === "win32") {
    if (arch === "x64") {
      return {
        platform: cuPlatform,
        arch,
        supported: true,
        backgroundControlSupported: false,
        agentDesktopSupported: true,
      };
    }
    return {
      platform: cuPlatform,
      arch,
      supported: false,
      backgroundControlSupported: false,
      agentDesktopSupported: false,
      note: `OpenCU Windows 桌面引擎目前仅提供 x64 预编译包（当前架构 ${arch}）；仍可通过 ADB 控制 Android 14+ 设备。`,
    };
  }
  if (platform === "linux") {
    if (arch === "x64") {
      return {
        platform: cuPlatform,
        arch,
        supported: true,
        backgroundControlSupported: false,
        agentDesktopSupported: false,
      };
    }
    return {
      platform: cuPlatform,
      arch,
      supported: false,
      backgroundControlSupported: false,
      agentDesktopSupported: false,
      note: `OpenCU Linux 桌面引擎目前仅提供 x64 (X11) 预编译包（当前架构 ${arch}）；仍可通过 ADB 控制 Android 14+ 设备。`,
    };
  }
  return {
    platform: cuPlatform,
    arch,
    supported: false,
    backgroundControlSupported: false,
    agentDesktopSupported: false,
    note: `当前平台 ${platform}/${arch} 暂不支持本地桌面引擎。`,
  };
}

export function resolveManagedOpenCuDir(opts?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  installDir?: string;
}): string {
  if (opts?.installDir?.trim()) return resolve(opts.installDir.trim());
  const env = opts?.env ?? process.env;
  const cuDirEnv = env.ATMAMIS_CU_DIR?.trim() || env.HERDR_POCKET_CU_DIR?.trim(); if (cuDirEnv) return resolve(cuDirEnv);
  const platform = opts?.platform ?? process.platform;
  const home = opts?.homeDir ?? env.HOME ?? env.USERPROFILE ?? homedir();
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
    return join(localAppData, "herdr-pocket", "plugins", "computer-use", "opencu");
  }
  return join(home, ".local", "share", "herdr-pocket", "plugins", "computer-use", "opencu");
}

function readJsonFileSafe<T>(filePath: string): T | null {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function engineBinaryRelativePath(platform: NodeJS.Platform): string {
  if (platform === "win32") return join(".build", "win", "opencu-engine.exe");
  if (platform === "linux") return join(".build", "linux", "opencu-engine");
  return join(".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine");
}

function bundledNodeRelativePath(platform: NodeJS.Platform): string | null {
  if (platform === "win32") return join("node", "node.exe");
  if (platform === "linux") return join(".dependencies", "node", "bin", "node");
  return null;
}

const OPENCU_CORE_JS_DEPS = ["@modelcontextprotocol/sdk", "zod"] as const;

function resolveNodeModuleInDir(rootDir: string, pkgName: string, allowHoistedParent: boolean): boolean {
  const pkgParts = pkgName.split("/");
  if (existsSync(join(rootDir, "node_modules", ...pkgParts))) {
    return true;
  }
  if (!allowHoistedParent) return false;
  // Global npm installs (e.g. `/opt/homebrew/lib/node_modules/@z10/opencu`) may hoist
  // `@modelcontextprotocol/sdk` and `zod` into their enclosing `node_modules` directory.
  let cur = resolve(rootDir);
  for (let depth = 0; depth < 6; depth += 1) {
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    if (existsSync(join(parent, ...pkgParts)) && /[\\/]node_modules$/i.test(parent)) {
      return true;
    }
    if (existsSync(join(parent, "node_modules", ...pkgParts))) {
      return true;
    }
    cur = parent;
  }
  return false;
}

function collectRequiredOpenCuDeps(
  pkg: { name?: string; dependencies?: Record<string, string> } | null,
  serverScript: string,
  platform: NodeJS.Platform,
): string[] {
  const required = new Set<string>();
  if (pkg?.dependencies && typeof pkg.dependencies === "object") {
    for (const dep of Object.keys(pkg.dependencies)) {
      if (dep.trim()) required.add(dep.trim());
    }
  }
  if (platform === "darwin" && pkg?.name === OPENCU_NPM_PACKAGE) {
    for (const dep of OPENCU_CORE_JS_DEPS) required.add(dep);
  }
  if (existsSync(serverScript)) {
    try {
      const snippet = readFileSync(serverScript, "utf8").slice(0, 32 * 1024);
      if (/@modelcontextprotocol\/sdk\b/.test(snippet)) {
        required.add("@modelcontextprotocol/sdk");
      }
      if (/(?:from\s+["']zod(?:\/[^"']*)?["']|require\(["']zod(?:\/[^"']*)?["']\))/.test(snippet)) {
        required.add("zod");
      }
    } catch {
      // ignore unreadable serverScript
    }
  }
  return [...required];
}

function hasRequiredOpenCuNodeModules(
  rootDir: string,
  source: "managed" | "system",
  platform: NodeJS.Platform,
  pkg: { name?: string; dependencies?: Record<string, string> } | null,
  serverScript: string,
): boolean {
  const required = collectRequiredOpenCuDeps(pkg, serverScript, platform);
  if (required.length === 0) return true;
  const allowHoisted = source === "system";
  return required.every((dep) => resolveNodeModuleInDir(rootDir, dep, allowHoisted));
}

function resolveManifestArg(rootDir: string, arg: string): string {
  const trimmed = arg.trim();
  if (!trimmed || trimmed.startsWith("-") || isAbsolute(trimmed)) return arg;
  // Only resolve relative file-like args that actually exist under rootDir;
  // never prefix subcommands/flags (e.g. "mcp", "--stdio") with rootDir.
  if (/[\\/]/.test(trimmed) || /\.(?:mjs|cjs|js|ts|exe|cmd|bat|jar)$/i.test(trimmed)) {
    const candidate = resolve(rootDir, trimmed);
    if (existsSync(candidate)) return candidate;
  }
  return arg;
}

function isRuntimeFile(path: string, executable = false): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (executable) accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function inspectOpenCuRoot(
  rootDir: string,
  source: "managed" | "system",
  platform: NodeJS.Platform,
  manifestOverride?: { version?: string; mcp?: { command?: string; args?: string[] } },
  launchEnv?: NodeJS.ProcessEnv,
  arch?: string,
  env?: NodeJS.ProcessEnv,
): OpenCuInstallation | null {
  if (!rootDir || !existsSync(rootDir)) return null;
  const pkg = readJsonFileSafe<{ version?: string; name?: string; dependencies?: Record<string, string> }>(
    join(rootDir, "package.json"),
  );
  const manifestMeta = readOpenCuManifestMetadata(rootDir);
  const versionMarker = (() => {
    try {
      const p = join(rootDir, ".engine-version");
      return existsSync(p) ? readFileSync(p, "utf8").trim() : undefined;
    } catch {
      return undefined;
    }
  })();

  const serverScript = join(rootDir, "src", "server.mjs");
  const hasServer = isRuntimeFile(serverScript);
  const defaultEnginePath = join(rootDir, engineBinaryRelativePath(platform));
  const checkExec = launchEnv !== undefined && platform !== "win32";
  const bundledRel = bundledNodeRelativePath(platform);
  const bundledNode = bundledRel ? join(rootDir, bundledRel) : null;
  const nodeExecutable = bundledNode && isRuntimeFile(bundledNode, checkExec) ? bundledNode : process.execPath;

  const androidLauncher = join(rootDir, "native-android", "launcher.mjs");
  const androidJar = join(rootDir, ".build", "android", "opencu-android.jar");
  const androidReady = isRuntimeFile(androidLauncher) && isRuntimeFile(androidJar);
  const licensePath = join(rootDir, "LICENSE");
  const hasLicense = existsSync(licensePath);
  const version = manifestOverride?.version || versionMarker || manifestMeta.version || pkg?.version || OPENCU_VERSION;
  const launch = resolveOpenCuLaunchStrategy({
    rootDir, platform, arch, version, env, launchEnv, checkExec, pkgName: pkg?.name,
    hasServer, serverScript, nodeExecutable, defaultEnginePath, manifestMeta, manifestOverride,
    isRuntimeFile, resolveManifestArg, findExecutableInPath,
    depsReadyForNode: hasServer ? hasRequiredOpenCuNodeModules(rootDir, source, platform, pkg, serverScript) : false,
  });
  if (!launch.desktopReady && !androidReady) return null;

  return {
    installed: launch.desktopReady,
    desktopReady: launch.desktopReady,
    androidReady,
    ...(launch.runtimeMode ? { runtimeMode: launch.runtimeMode } : {}),
    source,
    installPath: rootDir,
    version,
    ...(hasServer ? { serverScript } : {}),
    ...(nodeExecutable ? { nodeExecutable } : {}),
    ...(launch.hasEngine ? { enginePath: launch.enginePath } : {}),
    ...(androidReady ? { androidLauncher, androidJar } : {}),
    ...(hasLicense ? { licensePath } : {}),
    ...(launch.desktopReady && launch.mcpCommand ? { mcpCommand: launch.mcpCommand, mcpArgs: launch.mcpArgs } : {}),
    ...(androidReady ? { androidCommand: nodeExecutable, androidArgs: [androidLauncher] } : {}),
  };
}

function findExecutableInPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const sep = platform === "win32" ? ";" : ":";
  const dirs = (env.PATH ?? "").split(sep).filter(Boolean);
  const exts = platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`);
      try {
        if (existsSync(candidate) && lstatSync(candidate).isFile() || (existsSync(candidate) && lstatSync(candidate).isSymbolicLink())) {
          return candidate;
        }
      } catch {
        // ignore unreadable entries
      }
    }
  }
  return null;
}

function withAndroidRuntime(desktop: OpenCuInstallation, fallback?: OpenCuInstallation | null): OpenCuInstallation {
  if (desktop.androidReady || !fallback?.androidReady) return desktop;
  return {
    ...desktop,
    androidReady: true,
    androidLauncher: fallback.androidLauncher,
    androidJar: fallback.androidJar,
    androidCommand: fallback.androidCommand,
    androidArgs: fallback.androidArgs,
  };
}

function discoverSystemOpenCu(opts: {
  platform: NodeJS.Platform;
  arch?: string;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  launchEnv?: NodeJS.ProcessEnv;
}): OpenCuInstallation | null {
  const { platform, arch, env, homeDir } = opts;
  let android: OpenCuInstallation | null = null;
  const inspect = (dir: string, manifest?: Parameters<typeof inspectOpenCuRoot>[3]) => {
    const found = inspectOpenCuRoot(dir, "system", platform, manifest, opts.launchEnv, arch, env);
    if (found?.desktopReady) return withAndroidRuntime(found, android);
    if (found?.androidReady) android ??= found;
    return null;
  };

  // 2a. Explicit OpenCU local manifest (`$OPENCU_HOME/opencu.json`, `$XDG_DATA_HOME/opencu/opencu.json`,
  //     `%LOCALAPPDATA%\OpenCU\opencu.json`, or `~/.local/share/opencu/opencu.json`)
  const opencuHome = env.OPENCU_HOME?.trim();
  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  const manifestCandidates =
    platform === "win32"
      ? [
          ...(opencuHome ? [join(opencuHome, "opencu.json")] : []),
          join(env.LOCALAPPDATA?.trim() || join(homeDir, "AppData", "Local"), "OpenCU", "opencu.json"),
        ]
      : [
          ...(opencuHome ? [join(opencuHome, "opencu.json")] : []),
          ...(xdgDataHome ? [join(xdgDataHome, "opencu", "opencu.json")] : []),
          join(homeDir, ".local", "share", "opencu", "opencu.json"),
        ];

  for (const manifestPath of manifestCandidates) {
    const manifest = readJsonFileSafe<{
      version?: string;
      root?: string;
      installDir?: string;
      mcp?: { command?: string; args?: string[] };
    }>(manifestPath);
    if (!manifest) continue;
    const rootDir = manifest.root || manifest.installDir || dirname(manifestPath);
    const found = inspect(rootDir, manifest);
    if (found) return found;
  }

  // 2a-bis. Direct `$OPENCU_HOME` / `$XDG_DATA_HOME/opencu` / `~/.local/share/opencu` roots (including pure-Swift `manifest.json`)
  const directRoots = [
    ...(opencuHome ? [opencuHome] : []),
    ...(platform !== "win32" && xdgDataHome ? [join(xdgDataHome, "opencu")] : []),
    ...(platform !== "win32" ? [join(homeDir, ".local", "share", "opencu")] : []),
  ];
  for (const dir of directRoots) {
    const found = inspect(dir);
    if (found) return found;
  }

  // 2b. `which opencu` / PATH binary -> resolve symlink to package root
  const binPath = findExecutableInPath("opencu", env, platform);
  if (binPath) {
    try {
      const resolved = realpathSync(binPath);
      // `<root>/bin/opencu` -> `<root>`
      const rootDir = resolve(dirname(resolved), "..");
      const found = inspect(rootDir);
      if (found) return found;
    } catch {
      // ignore dangling symlinks
    }
  }

  // 2c. Common global npm `@z10/opencu` locations
  const globalRoots = [
    ...(env.NPM_CONFIG_PREFIX ? [join(env.NPM_CONFIG_PREFIX, "lib", "node_modules", "@z10", "opencu")] : []),
    join(homeDir, ".npm-global", "lib", "node_modules", "@z10", "opencu"),
    "/opt/homebrew/lib/node_modules/@z10/opencu",
    "/usr/local/lib/node_modules/@z10/opencu",
  ];
  for (const dir of globalRoots) {
    const found = inspect(dir);
    if (found) return found;
  }

  return android;
}

/**
 * Discovers the OpenCU runtime with priority:
 * 1. Healthy Herdr Pocket managed install (`~/.local/share/herdr-pocket/plugins/computer-use/opencu`)
 * 2. Existing local OpenCU (`$OPENCU_HOME`, `$XDG_DATA_HOME/opencu`, `%LOCALAPPDATA%\OpenCU\opencu.json`,
 *    `~/.local/share/opencu/opencu.json`, global `@z10/opencu` / `which opencu`)
 * A broken managed install (`desktopReady: false`) never shadows a working system desktop install.
 */
export function discoverOpenCuRuntime(
  deps?: ComputerUseRuntimeDeps,
  mode: "inspect" | "launch" = "inspect",
): OpenCuInstallation {
  const platform = deps?.platform ?? process.platform;
  const arch = deps?.arch;
  const env = deps?.env ?? process.env;
  const homeDir = deps?.homeDir ?? env.HOME ?? env.USERPROFILE ?? homedir();
  const managedDir = resolveManagedOpenCuDir({ platform, env, homeDir, installDir: deps?.installDir });
  const launchEnv = mode === "launch" ? env : undefined;
  const managed = inspectOpenCuRoot(managedDir, "managed", platform, undefined, launchEnv, arch, env);
  if (managed?.desktopReady) return managed;

  const system = discoverSystemOpenCu({ platform, arch, env, homeDir, launchEnv });
  if (system?.desktopReady) return withAndroidRuntime(system, managed);
  if (managed) return managed;
  if (system) return system;
  return { installed: false, desktopReady: false, androidReady: false, source: "none" };
}

// ---------------------------------------------------------------------------
// Resilient Multi-Threaded Chunked HTTP/HTTPS Keep-Alive Downloader
// ---------------------------------------------------------------------------

interface HttpRawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  finalUrl: string;
}

function httpRequestOnce(
  urlStr: string,
  opts: {
    method: "GET" | "HEAD";
    headers?: Record<string, string>;
    timeoutMs: number;
    stallTimeoutMs: number;
    maxRedirects?: number;
    allowedHosts?: ReadonlySet<string>;
    allowLoopback?: boolean;
  },
): Promise<HttpRawResponse> {
  return new Promise((resolvePromise, reject) => {
    const redirectsLeft = opts.maxRedirects ?? 5;
    const initialIsLoopback = isLoopbackOriginUrl(urlStr);
    const validateTargetUrl = (target: string, isRedirect: boolean): void => {
      if (opts.allowedHosts) {
        const allowLb = Boolean(opts.allowLoopback) && (!isRedirect || initialIsLoopback);
        assertAllowedUpstreamUrl(target, { allowLoopback: allowLb, allowedHosts: opts.allowedHosts });
      } else if (isRedirect) {
        assertAllowedUpstreamUrl(target, { allowLoopback: initialIsLoopback, allowedHosts: OPENCU_ALLOWED_RELEASE_DOWNLOAD_HOSTS });
      }
    };
    const run = (currentUrl: string, remaining: number, isRedirect: boolean) => {
      let parsed: URL;
      try {
        validateTargetUrl(currentUrl, isRedirect);
        parsed = new URL(currentUrl);
      } catch (err) {
        reject(err);
        return;
      }
      const isHttps = parsed.protocol === "https:";
      const mod = isHttps ? https : http;
      const agent = isHttps ? SHARED_HTTPS_AGENT : SHARED_HTTP_AGENT;

      let settled = false;
      let totalTimer: NodeJS.Timeout | null = null;
      let stallTimer: NodeJS.Timeout | null = null;
      const cleanup = () => {
        if (totalTimer) clearTimeout(totalTimer);
        if (stallTimer) clearTimeout(stallTimer);
        totalTimer = null;
        stallTimer = null;
      };
      const done = (err: Error | null, res?: HttpRawResponse) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolvePromise(res!);
      };

      const req = mod.request(
        parsed,
        {
          method: opts.method,
          agent,
          headers: {
            "User-Agent": `herdr-pocket-hostd/opencu-installer (${OPENCU_DEFAULT_INSTALL_VERSION})`,
            Connection: "keep-alive",
            ...(opts.headers ?? {}),
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const loc = res.headers.location;
          if ([301, 302, 303, 307, 308].includes(status) && loc && remaining > 0) {
            res.resume();
            cleanup();
            try {
              const nextUrl = new URL(loc, currentUrl).toString();
              run(nextUrl, remaining - 1, true);
            } catch (e) {
              done(e instanceof Error ? e : new Error(String(e)));
            }
            return;
          }

          if (opts.method === "HEAD") {
            res.resume();
            done(null, { status, headers: res.headers, body: Buffer.alloc(0), finalUrl: currentUrl });
            return;
          }

          const chunks: Buffer[] = [];
          const resetStall = () => {
            if (stallTimer) clearTimeout(stallTimer);
            stallTimer = setTimeout(() => {
              req.destroy(new Error(`STALL_TIMEOUT: download stalled for ${opts.stallTimeoutMs}ms (${currentUrl})`));
            }, opts.stallTimeoutMs);
            stallTimer.unref?.();
          };
          resetStall();

          res.on("data", (chunk: Buffer) => {
            resetStall();
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on("end", () => {
            done(null, {
              status,
              headers: res.headers,
              body: Buffer.concat(chunks),
              finalUrl: currentUrl,
            });
          });
          res.on("error", (err) => done(err));
        },
      );

      totalTimer = setTimeout(() => {
        req.destroy(new Error(`REQUEST_TIMEOUT: exceeded ${opts.timeoutMs}ms (${currentUrl})`));
      }, opts.timeoutMs);
      totalTimer.unref?.();

      stallTimer = setTimeout(() => {
        req.destroy(new Error(`STALL_TIMEOUT: no response headers within ${opts.stallTimeoutMs}ms (${currentUrl})`));
      }, opts.stallTimeoutMs);
      stallTimer.unref?.();

      req.on("error", (err) => done(err));
      req.end();
    };
    run(urlStr, redirectsLeft, false);
  });
}

function parseTotalFromContentRange(header: string | undefined): number | null {
  if (!header) return null;
  const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(header);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

async function computeFileDigests(filePath: string): Promise<{ sha256: string; sha512: string; sha1: string; size: number }> {
  return new Promise((resolvePromise, reject) => {
    const h256 = createHash("sha256");
    const h512 = createHash("sha512");
    const h1 = createHash("sha1");
    let size = 0;
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: string | Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.byteLength;
      h256.update(buf);
      h512.update(buf);
      h1.update(buf);
    });
    stream.on("end", () => {
      resolvePromise({
        sha256: h256.digest("hex"),
        sha512: h512.digest("base64"),
        sha1: h1.digest("hex"),
        size,
      });
    });
    stream.on("error", reject);
  });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
}

function normalizeExpectedSha512Base64(integrity: string): string {
  const trimmed = integrity.trim();
  return trimmed.startsWith("sha512-") ? trimmed.slice(7) : trimmed;
}

/**
 * Multi-threaded chunked HTTP/HTTPS Keep-Alive downloader with:
 * - Mirror failover + unhealthy-mirror circuit breaker
 * - Automatic 403 range chunk-size downgrade (4 MiB -> 1 MiB -> minChunkBytes)
 * - Exponential backoff + jitter on 429 / 5xx / transient network errors
 * - Slow/blackhole stall timeout with immediate mirror switch
 * - Zero-hole range coverage accounting + final file-size check
 * - Fail-closed SHA-256 / SHA-512 / SHA-1 integrity verification + atomic commit
 */
export async function downloadWithResilience(opts: ResilientDownloadOptions): Promise<ResilientDownloadResult> {
  const mirrors = opts.mirrors.filter((m) => Boolean(m && m.trim()));
  if (mirrors.length === 0) {
    throw new Error("downloadWithResilience requires at least one mirror URL");
  }

  const concurrency = Math.max(1, Math.min(8, opts.concurrency ?? 4));
  const minChunkBytes = Math.max(16 * 1024, opts.minChunkBytes ?? 1024 * 1024);
  let chunkSizeBytes = Math.max(minChunkBytes, opts.initialChunkBytes ?? 4 * 1024 * 1024);
  const stallTimeoutMs = Math.max(200, opts.stallTimeoutMs ?? 12_000);
  const requestTimeoutMs = Math.max(stallTimeoutMs, opts.requestTimeoutMs ?? 60_000);
  const maxRetriesPerChunk = Math.max(2, opts.maxRetriesPerChunk ?? 4);
  const baseBackoffMs = Math.max(10, opts.baseBackoffMs ?? 200);

  mkdirSync(dirname(opts.destPath), { recursive: true });
  const tmpPath = `${opts.destPath}.part-${process.pid}-${randomBytes(4).toString("hex")}`;

  // Per-mirror circuit-breaker state
  const mirrorHealth = mirrors.map((url) => ({
    url,
    failures: 0,
    trippedUntil: 0,
  }));

  const pickHealthyMirror = (preferredIdx: number): { idx: number; url: string } => {
    const now = Date.now();
    for (let offset = 0; offset < mirrorHealth.length; offset += 1) {
      const idx = (preferredIdx + offset) % mirrorHealth.length;
      if (mirrorHealth[idx]!.trippedUntil <= now) {
        return { idx, url: mirrorHealth[idx]!.url };
      }
    }
    // All tripped: choose the one with fewest failures
    let bestIdx = 0;
    for (let i = 1; i < mirrorHealth.length; i += 1) {
      if (mirrorHealth[i]!.failures < mirrorHealth[bestIdx]!.failures) bestIdx = i;
    }
    return { idx: bestIdx, url: mirrorHealth[bestIdx]!.url };
  };

  const recordFailure = (idx: number, severe = false) => {
    const m = mirrorHealth[idx]!;
    m.failures += severe ? 2 : 1;
    if (m.failures >= 2) {
      m.trippedUntil = Date.now() + Math.min(30_000, baseBackoffMs * 4 * m.failures);
    }
  };

  const recordSuccess = (idx: number) => {
    const m = mirrorHealth[idx]!;
    m.failures = 0;
    m.trippedUntil = 0;
  };

  // Probe mirrors to determine Content-Length & Range support
  let totalSize: number | null = null;
  let supportsRange = false;
  let primaryMirrorIdx = 0;
  const probeErrors: string[] = [];

  for (let i = 0; i < mirrorHealth.length; i += 1) {
    const url = mirrorHealth[i]!.url;
    try {
      const head = await httpRequestOnce(url, {
        method: "HEAD",
        timeoutMs: Math.min(requestTimeoutMs, 15_000),
        stallTimeoutMs,
        maxRedirects: opts.maxRedirects,
        allowedHosts: opts.allowedHosts,
        allowLoopback: opts.allowLoopback,
      });
      if (head.status >= 200 && head.status < 300) {
        const len = Number(head.headers["content-length"]);
        const acceptRanges = String(head.headers["accept-ranges"] ?? "").toLowerCase();
        if (Number.isSafeInteger(len) && len > 0) {
          totalSize = len;
          supportsRange = acceptRanges.includes("bytes");
          primaryMirrorIdx = i;
          recordSuccess(i);
          break;
        }
      }
      // Some mirrors disallow HEAD (405/403) or omit Accept-Ranges; probe with a 1-byte ranged GET.
      const rangeProbe = await httpRequestOnce(url, {
        method: "GET",
        headers: { Range: "bytes=0-0" },
        timeoutMs: Math.min(requestTimeoutMs, 15_000),
        stallTimeoutMs,
        maxRedirects: opts.maxRedirects,
        allowedHosts: opts.allowedHosts,
        allowLoopback: opts.allowLoopback,
      });
      if (rangeProbe.status === 206) {
        const parsedTotal = parseTotalFromContentRange(String(rangeProbe.headers["content-range"] ?? ""));
        if (parsedTotal) {
          totalSize = parsedTotal;
          supportsRange = true;
          primaryMirrorIdx = i;
          recordSuccess(i);
          break;
        }
      } else if (rangeProbe.status === 200) {
        // Server ignored Range header; full body arrived in rangeProbe.body
        writeFileSync(tmpPath, rangeProbe.body);
        totalSize = rangeProbe.body.byteLength;
        supportsRange = false;
        primaryMirrorIdx = i;
        recordSuccess(i);
        // Verify and commit directly
        const digests = await computeFileDigests(tmpPath);
        verifyDigests(digests, opts, tmpPath);
        renameSync(tmpPath, opts.destPath);
        return {
          path: opts.destPath,
          size: digests.size,
          sha256: digests.sha256,
          mirror: url,
          chunks: 1,
          chunkSizeBytes: digests.size,
          usedRange: false,
        };
      } else {
        recordFailure(i, rangeProbe.status >= 500 || rangeProbe.status === 404);
        probeErrors.push(`${url} -> HTTP ${rangeProbe.status}`);
      }
    } catch (err) {
      recordFailure(i, true);
      probeErrors.push(`${url} -> ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let chosenMirrorUrl = mirrorHealth[primaryMirrorIdx]!.url;
  let completedChunks = 0;
  let usedRange = false;

  try {
    if (supportsRange && totalSize !== null && totalSize > 0) {
      usedRange = true;
      // Dynamic queue of byte ranges so 403 chunk-size downgrade can split oversized chunks on the fly!
      interface ByteChunk {
        start: number;
        end: number; // inclusive
        attempts: number;
      }
      const queue: ByteChunk[] = [];
      for (let off = 0; off < totalSize; off += chunkSizeBytes) {
        queue.push({ start: off, end: Math.min(totalSize - 1, off + chunkSizeBytes - 1), attempts: 0 });
      }

      const fd = openSync(tmpPath, "w+");
      const writtenRanges: Array<[number, number]> = [];
      let roundRobin = primaryMirrorIdx;
      let fatalErr: Error | null = null;

      try {
        const worker = async () => {
          while (!fatalErr) {
            const task = queue.shift();
            if (!task) return;

            const pick = pickHealthyMirror(roundRobin);
            roundRobin = (pick.idx + 1) % mirrorHealth.length;
            const expectedLen = task.end - task.start + 1;

            try {
              const resp = await httpRequestOnce(pick.url, {
                method: "GET",
                headers: { Range: `bytes=${task.start}-${task.end}` },
                timeoutMs: requestTimeoutMs,
                stallTimeoutMs,
                maxRedirects: opts.maxRedirects,
                allowedHosts: opts.allowedHosts,
                allowLoopback: opts.allowLoopback,
              });

              if (resp.status === 403 && expectedLen > minChunkBytes) {
                // Automatic 403 range chunk-size downgrade (e.g. 4MiB -> 1MiB)
                const downgraded = Math.max(minChunkBytes, Math.floor(expectedLen / 4));
                chunkSizeBytes = Math.min(chunkSizeBytes, downgraded);
                const split: ByteChunk[] = [];
                for (let off = task.start; off <= task.end; off += downgraded) {
                  split.push({ start: off, end: Math.min(task.end, off + downgraded - 1), attempts: task.attempts });
                }
                queue.unshift(...split);
                continue;
              }

              if (resp.status === 429 || resp.status >= 500 || resp.status === 403 || resp.status === 404) {
                recordFailure(pick.idx, resp.status >= 500 || resp.status === 404);
                task.attempts += 1;
                if (task.attempts > maxRetriesPerChunk * mirrorHealth.length) {
                  throw new Error(`Chunk ${task.start}-${task.end} failed after retries (HTTP ${resp.status})`);
                }
                const backoff = Math.min(8_000, baseBackoffMs * 2 ** Math.min(5, task.attempts - 1));
                const jitter = Math.round(backoff * (0.5 + Math.random() * 0.5));
                await sleepMs(jitter);
                queue.push(task);
                continue;
              }

              if (resp.status !== 206 && !(resp.status === 200 && task.start === 0 && resp.body.byteLength === totalSize)) {
                throw new Error(`Unexpected HTTP ${resp.status} for byte range ${task.start}-${task.end}`);
              }

              const slice =
                resp.status === 200 && resp.body.byteLength === totalSize
                  ? resp.body.subarray(task.start, task.end + 1)
                  : resp.body;

              if (slice.byteLength !== expectedLen) {
                recordFailure(pick.idx, false);
                task.attempts += 1;
                if (task.attempts > maxRetriesPerChunk * mirrorHealth.length) {
                  throw new Error(`Short chunk read ${task.start}-${task.end}: got ${slice.byteLength}, expected ${expectedLen}`);
                }
                queue.push(task);
                continue;
              }

              // Atomic pwrite at exact offset (safe across concurrent workers)
              let written = 0;
              while (written < slice.byteLength) {
                written += writeSync(fd, slice, written, slice.byteLength - written, task.start + written);
              }
              writtenRanges.push([task.start, task.end]);
              completedChunks += 1;
              chosenMirrorUrl = pick.url;
              recordSuccess(pick.idx);
            } catch (err) {
              recordFailure(pick.idx, true);
              task.attempts += 1;
              if (task.attempts > maxRetriesPerChunk * mirrorHealth.length) {
                fatalErr = err instanceof Error ? err : new Error(String(err));
                return;
              }
              const backoff = Math.min(5_000, baseBackoffMs * 2 ** Math.min(4, task.attempts - 1));
              await sleepMs(Math.round(backoff * (0.5 + Math.random() * 0.5)));
              queue.push(task);
            }
          }
        };

        const workerCount = Math.min(concurrency, Math.max(1, queue.length));
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
        if (fatalErr) throw fatalErr;
      } finally {
        closeSync(fd);
      }

      // Zero-hole coverage verification
      writtenRanges.sort((a, b) => a[0] - b[0]);
      let cursor = 0;
      for (const [s, e] of writtenRanges) {
        if (s > cursor) {
          throw new Error(`ZERO_HOLE_CHECK_FAILED: missing bytes ${cursor}..${s - 1}`);
        }
        if (e + 1 > cursor) cursor = e + 1;
      }
      if (cursor !== totalSize) {
        throw new Error(`ZERO_HOLE_CHECK_FAILED: covered ${cursor} bytes, expected ${totalSize}`);
      }
      const st = statSync(tmpPath);
      if (st.size !== totalSize) {
        throw new Error(`SIZE_MISMATCH: disk size ${st.size} !== expected ${totalSize}`);
      }
    } else {
      // Fallback: server does not advertise Range/Content-Length — download over Keep-Alive with mirror failover
      let downloaded = false;
      let lastErr: Error | null = null;
      for (let attempt = 0; attempt < Math.max(2, mirrorHealth.length * 2); attempt += 1) {
        const pick = pickHealthyMirror(attempt);
        try {
          const resp = await httpRequestOnce(pick.url, {
            method: "GET",
            timeoutMs: requestTimeoutMs,
            stallTimeoutMs,
            maxRedirects: opts.maxRedirects,
            allowedHosts: opts.allowedHosts,
            allowLoopback: opts.allowLoopback,
          });
          if (resp.status >= 200 && resp.status < 300) {
            writeFileSync(tmpPath, resp.body);
            chosenMirrorUrl = pick.url;
            completedChunks = 1;
            downloaded = true;
            recordSuccess(pick.idx);
            break;
          }
          recordFailure(pick.idx, resp.status >= 500 || resp.status === 404);
          lastErr = new Error(`HTTP ${resp.status} from ${pick.url}`);
        } catch (err) {
          recordFailure(pick.idx, true);
          lastErr = err instanceof Error ? err : new Error(String(err));
        }
        await sleepMs(Math.min(4_000, baseBackoffMs * 2 ** Math.min(4, attempt)));
      }
      if (!downloaded) {
        throw lastErr ?? new Error(`All download mirrors failed: ${probeErrors.join("; ")}`);
      }
    }

    const digests = await computeFileDigests(tmpPath);
    verifyDigests(digests, opts, tmpPath);
    renameSync(tmpPath, opts.destPath);
    return {
      path: opts.destPath,
      size: digests.size,
      sha256: digests.sha256,
      mirror: chosenMirrorUrl,
      chunks: Math.max(1, completedChunks),
      chunkSizeBytes,
      usedRange,
    };
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

function verifyDigests(
  actual: { sha256: string; sha512: string; sha1: string; size: number },
  opts: ResilientDownloadOptions,
  tmpPath: string,
): void {
  if (opts.requireChecksum && !opts.expectedSha256 && !opts.expectedSha512 && !opts.expectedSha1) {
    rmSync(tmpPath, { force: true });
    throw new Error("CHECKSUM_UNAVAILABLE: fail-closed integrity verification requires an expected SHA-256 or SHA-512 digest");
  }
  if (opts.expectedSha256) {
    const exp = opts.expectedSha256.trim().toLowerCase();
    if (actual.sha256.toLowerCase() !== exp) {
      rmSync(tmpPath, { force: true });
      throw new Error(`SHA256_MISMATCH: expected ${exp}, got ${actual.sha256}`);
    }
  }
  if (opts.expectedSha512) {
    const exp = normalizeExpectedSha512Base64(opts.expectedSha512);
    if (actual.sha512 !== exp) {
      rmSync(tmpPath, { force: true });
      throw new Error(`SHA512_MISMATCH: archive integrity verification failed`);
    }
  }
  if (opts.expectedSha1) {
    const exp = opts.expectedSha1.trim().toLowerCase();
    if (actual.sha1.toLowerCase() !== exp) {
      rmSync(tmpPath, { force: true });
      throw new Error(`SHA1_MISMATCH: expected ${exp}, got ${actual.sha1}`);
    }
  }
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 15_000): Promise<unknown> {
  const resp = await httpRequestOnce(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    timeoutMs,
    stallTimeoutMs: Math.min(timeoutMs, 10_000),
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }
  return JSON.parse(resp.body.toString("utf8"));
}

async function fetchTextSafe(url: string, timeoutMs = 10_000): Promise<string | null> {
  try {
    const resp = await httpRequestOnce(url, {
      method: "GET",
      timeoutMs,
      stallTimeoutMs: Math.min(timeoutMs, 8_000),
    });
    if (resp.status < 200 || resp.status >= 300) return null;
    return resp.body.toString("utf8");
  } catch {
    return null;
  }
}

function parseSha256FromChecksumText(text: string, fileName: string): string | undefined {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/.exec(line);
    if (!m) continue;
    const hash = m[1]!.toLowerCase();
    const target = m[2]?.trim();
    if (!target || target === fileName || target.endsWith(`/${fileName}`)) {
      return hash;
    }
  }
  return undefined;
}

function isOfficialNpmOrigin(url: string): boolean {
  try {
    return new URL(url).hostname === "registry.npmjs.org";
  } catch {
    return false;
  }
}

function isOfficialGithubOrigin(url: string): boolean {
  try {
    return new URL(url).hostname === "github.com";
  } catch {
    return false;
  }
}

function isLoopbackUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === "127.0.0.1" || h === "localhost" || h === "::1";
  } catch {
    return false;
  }
}

function sortOfficialFirst(urls: readonly string[], isOfficial: (u: string) => boolean): string[] {
  const official: string[] = [];
  const others: string[] = [];
  for (const u of urls) {
    if (isOfficial(u)) official.push(u);
    else others.push(u);
  }
  return [...official, ...others];
}

function shouldUsePinnedSha256(
  deps: ComputerUseRuntimeDeps | undefined,
  tarballUrls: readonly string[],
  hasAlternateIntegrity: boolean,
): boolean {
  if (deps?.enforcePinnedSha256) return true;
  // Preserve compatibility with hermetic unit tests that inject a custom `fetchJsonFn`
  // serving a dynamically built fixture archive from 127.0.0.1 with its own `dist.integrity`.
  if (
    deps?.fetchJsonFn &&
    hasAlternateIntegrity &&
    tarballUrls.length > 0 &&
    tarballUrls.every((u) => isLoopbackUrl(u))
  ) {
    return false;
  }
  return true;
}

interface NpmPackageDist {
  tarballUrls: string[];
  integrity?: string;
  shasum?: string;
  version: string;
}

async function resolveNpmPackageDist(
  version: string,
  deps?: ComputerUseRuntimeDeps,
): Promise<NpmPackageDist> {
  const mirrors = deps?.npmMirrors ?? DEFAULT_NPM_MIRRORS;
  const allowLoopback = Boolean(deps?.npmMirrors || deps?.fetchJsonFn);
  for (const m of mirrors) {
    assertAllowedUpstreamUrl(m, { allowLoopback, allowedHosts: OPENCU_ALLOWED_METADATA_HOSTS });
  }
  const fetchJson = deps?.fetchJsonFn ?? fetchJsonWithTimeout;
  const encoded = encodeURIComponent(OPENCU_NPM_PACKAGE);
  const tarballUrls: string[] = [];
  let officialIntegrity: string | undefined;
  let officialShasum: string | undefined;
  let mirrorIntegrity: string | undefined;
  let mirrorShasum: string | undefined;
  const errors: string[] = [];

  // Query official registry.npmjs.org first for trusted integrity metadata, while still
  // preserving fast mirror tarball URLs for payload download.
  const metaOrder = sortOfficialFirst(mirrors, isOfficialNpmOrigin);
  const byBase = new Map<string, string>();

  for (const base of metaOrder) {
    const metaUrl = `${base.replace(/\/+$/, "")}/${encoded}/${encodeURIComponent(version)}`;
    try {
      const meta = (await fetchJson(metaUrl, 15_000)) as {
        version?: string;
        dist?: { tarball?: string; integrity?: string; shasum?: string };
      };
      if (meta?.dist?.tarball) {
        byBase.set(base, meta.dist.tarball);
        if (isOfficialNpmOrigin(base)) {
          if (typeof meta.dist.integrity === "string") officialIntegrity = meta.dist.integrity;
          if (typeof meta.dist.shasum === "string") officialShasum = meta.dist.shasum;
        } else {
          if (!mirrorIntegrity && typeof meta.dist.integrity === "string") mirrorIntegrity = meta.dist.integrity;
          if (!mirrorShasum && typeof meta.dist.shasum === "string") mirrorShasum = meta.dist.shasum;
        }
      }
    } catch (err) {
      errors.push(`${base}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const base of mirrors) {
    const tb = byBase.get(base);
    if (tb && !tarballUrls.includes(tb)) tarballUrls.push(tb);
  }

  if (tarballUrls.length === 0) {
    throw new Error(`无法从 npm 镜像获取 ${OPENCU_NPM_PACKAGE}@${version} 元数据：${errors.join("; ")}`);
  }

  return {
    tarballUrls,
    integrity: officialIntegrity ?? mirrorIntegrity,
    shasum: officialShasum ?? mirrorShasum,
    version,
  };
}

async function extractTarGz(archivePath: string, destDir: string, execBin: RuntimeExecFn, stripComponents = 0): Promise<void> {
  mkdirSync(destDir, { recursive: true });
  const args = ["-xzf", archivePath, "-C", destDir, ...(stripComponents > 0 ? [`--strip-components=${stripComponents}`] : [])];
  const r = await execBin("tar", args, 120_000);
  if (r.code !== 0) {
    throw new Error(`解压 tar.gz 失败 (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
  }
}

const ALLOWED_ANDROID_TGZ_PATHS = new Set([
  "native-android/launcher.mjs",
  ".build/android/opencu-android.jar",
  ".build/android/opencu-companion.apk",
  "LICENSE",
  "package.json",
]);

/**
 * Extracts ONLY allowlisted Android files from `@z10/opencu` `.tgz` archives,
 * explicitly skipping macOS `.build/OpenCU.app` symlinks (which can fail on Windows
 * hosts without Developer Mode).
 */
export async function extractTarGzAndroidMembers(
  archivePath: string,
  destDir: string,
  execBin: RuntimeExecFn,
): Promise<string[]> {
  mkdirSync(destDir, { recursive: true });
  const listRes = await execBin("tar", ["-tzf", archivePath], 60_000);
  if (listRes.code !== 0) {
    throw new Error(`读取 tar.gz 成员列表失败 (exit ${listRes.code}): ${listRes.stderr.trim() || listRes.stdout.trim()}`);
  }
  const allEntries = listRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const selected: string[] = [];
  let hasPackagePrefix = false;
  for (const rawEntry of allEntries) {
    const cleaned = rawEntry.replace(/^\.\//, "");
    if (cleaned.includes("..") || cleaned.startsWith("/") || cleaned.includes(".build/OpenCU.app")) {
      continue;
    }
    const stripped = cleaned.startsWith("package/") ? cleaned.slice("package/".length) : cleaned;
    if (ALLOWED_ANDROID_TGZ_PATHS.has(stripped)) {
      selected.push(rawEntry);
      if (cleaned.startsWith("package/")) hasPackagePrefix = true;
    }
  }

  if (selected.length === 0) {
    throw new Error("OpenCU npm 包中未找到所需的 Android 组件成员 (native-android/launcher.mjs, opencu-android.jar)");
  }

  const args = [
    "-xzf",
    archivePath,
    "-C",
    destDir,
    ...(hasPackagePrefix ? ["--strip-components=1"] : []),
    ...selected,
  ];
  const exRes = await execBin("tar", args, 120_000);
  if (exRes.code !== 0) {
    throw new Error(`选择性解压 Android 组件失败 (exit ${exRes.code}): ${exRes.stderr.trim() || exRes.stdout.trim()}`);
  }
  return selected;
}

async function defaultInstallNpmProductionDeps(opts: {
  stageDir: string;
  execBin: RuntimeExecFn;
  env: NodeJS.ProcessEnv;
  npmMirrors: readonly string[];
  platform: NodeJS.Platform;
}): Promise<void> {
  const npmCmd = opts.platform === "win32" ? "npm.cmd" : "npm";
  const registries = opts.npmMirrors.length > 0 ? opts.npmMirrors : DEFAULT_NPM_MIRRORS;
  const errors: string[] = [];
  for (const reg of registries) {
    const args = [
      "install",
      "--omit=dev",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      `--registry=${reg.replace(/\/+$/, "")}`,
    ];
    const r = await opts.execBin(npmCmd, args, 180_000, opts.env, opts.stageDir);
    if (r.code === 0) return;
    errors.push(`${reg}: exit ${r.code} ${r.stderr.trim() || r.stdout.trim()}`);
  }
  throw new Error(`安装 OpenCU 生产依赖失败（npm install --omit=dev --ignore-scripts）：${errors.join("; ")}`);
}

async function extractZip(archivePath: string, destDir: string, platform: NodeJS.Platform, execBin: RuntimeExecFn): Promise<void> {
  mkdirSync(destDir, { recursive: true });
  if (platform === "win32") {
    const r = await execBin(
      "powershell.exe",
      ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`],
      120_000,
    );
    if (r.code !== 0) {
      throw new Error(`解压 zip 失败 (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
    }
    return;
  }
  const r = await execBin("unzip", ["-oq", archivePath, "-d", destDir], 120_000);
  if (r.code !== 0) {
    const fallback = await execBin("tar", ["-xf", archivePath, "-C", destDir], 120_000);
    if (fallback.code !== 0) {
      throw new Error(`解压 zip 失败: ${r.stderr.trim() || fallback.stderr.trim()}`);
    }
  }
}

function flattenSingleRootDirIfNeeded(stageDir: string): void {
  if (existsSync(join(stageDir, "package.json")) || existsSync(join(stageDir, "LICENSE"))) return;
  const entries = readdirSync(stageDir).filter((n) => !n.startsWith("."));
  if (entries.length !== 1) return;
  const inner = join(stageDir, entries[0]!);
  try {
    if (!statSync(inner).isDirectory()) return;
  } catch {
    return;
  }
  for (const child of readdirSync(inner)) {
    renameSync(join(inner, child), join(stageDir, child));
  }
  rmSync(inner, { recursive: true, force: true });
}

function ensureExecutableBit(filePath: string, platform: NodeJS.Platform): void {
  if (platform === "win32" || !existsSync(filePath)) return;
  try {
    chmodSync(filePath, 0o755);
  } catch {
    // ignore
  }
}

export async function installOpenCuRuntime(
  opts?: { version?: string; force?: boolean; includeAndroid?: boolean; canCommitSwap?: () => boolean },
  deps?: ComputerUseRuntimeDeps,
): Promise<RpcResult<"cu.install">> {
  const platform = deps?.platform ?? process.platform;
  const arch = deps?.arch ?? process.arch;
  const env = deps?.env ?? process.env;
  const homeDir = deps?.homeDir ?? env.HOME ?? env.USERPROFILE ?? homedir();
  const targetDir = resolveManagedOpenCuDir({ platform, env, homeDir, installDir: deps?.installDir });
  return withTargetDirInstallLock(targetDir, () =>
    installOpenCuRuntimeLocked(targetDir, platform, arch, env, homeDir, opts, deps),
  );
}

async function installOpenCuRuntimeLocked(
  targetDir: string, platform: NodeJS.Platform, arch: string, env: NodeJS.ProcessEnv, _homeDir: string,
  opts?: { version?: string; force?: boolean; includeAndroid?: boolean; canCommitSwap?: () => boolean },
  deps?: ComputerUseRuntimeDeps,
): Promise<RpcResult<"cu.install">> {
  const discoveryDeps = opts?.force ? { ...deps?.discoveryDeps, bypassCache: true } : deps?.discoveryDeps;
  const resolvedTarget = await resolveTargetOpenCuInstallVersion(opts?.version, discoveryDeps);
  const version = resolvedTarget.version;
  const execBin = deps?.execBin ?? defaultRuntimeExec;
  const downloadFn = deps?.downloadFn ?? downloadWithResilience;
  const fetchText = deps?.fetchTextFn ?? fetchTextSafe;
  const includeAndroid = opts?.includeAndroid !== false;
  const allowLoopback = Boolean(deps?.npmMirrors || deps?.githubMirrors || deps?.fetchJsonFn);

  assertNoSymlinkPath(dirname(targetDir));
  assertNoSymlinkPath(targetDir);
  mkdirSync(dirname(targetDir), { recursive: true });

  const desktopSupported = getHostPlatformCapabilities(platform, arch).supported;
  const existing = inspectOpenCuRoot(targetDir, "managed", platform, undefined, env, arch, env);
  if (resolvedTarget.resolvedFromLatest && existing?.version && compareOpenCuVersions(existing.version, version) > 0
      && (desktopSupported ? existing.desktopReady : includeAndroid && existing.androidReady)) {
    const receipt = readJsonFileSafe<{ sha256?: string; mirror?: string }>(join(targetDir, ".install-receipt.json"));
    return {
      ok: true, version: existing.version, installPath: targetDir, source: "managed",
      ...(receipt?.sha256 ? { sha256: receipt.sha256 } : {}), ...(receipt?.mirror ? { mirror: receipt.mirror } : {}),
      androidReady: existing.androidReady, upstream: { ...OPENCU_UPSTREAM, version: existing.version },
      note: `当前已安装更高版本 OpenCU v${existing.version}（不低于目标 v${version}），已跳过降级覆盖`,
    };
  }
  if (!opts?.force && existing && (desktopSupported ? existing.desktopReady : includeAndroid && existing.androidReady)
      && existing.version === version && (!includeAndroid || existing.androidReady)) {
    const receipt = readJsonFileSafe<{ sha256?: string; mirror?: string }>(join(targetDir, ".install-receipt.json"));
    return {
      ok: true, version, installPath: targetDir, source: "managed",
      ...(receipt?.sha256 ? { sha256: receipt.sha256 } : {}), ...(receipt?.mirror ? { mirror: receipt.mirror } : {}),
      androidReady: existing.androidReady, upstream: { ...OPENCU_UPSTREAM, version },
      note: `OpenCU v${version} 已就绪（已跳过重复下载）`,
    };
  }

  const workRoot = join(dirname(targetDir), `.opencu-stage-${process.pid}-${randomBytes(4).toString("hex")}`);
  const stageDir = join(workRoot, "root");
  const dlDir = join(workRoot, "dl");
  assertNoSymlinkPath(workRoot);
  mkdirSync(stageDir, { recursive: true });
  mkdirSync(dlDir, { recursive: true });
  assertNoSymlinkPath(stageDir);

  const notes: string[] = [];
  let primarySha256: string | undefined;
  let primaryMirror: string | undefined;
  let expectedEngineSha256: string | undefined;

  try {
    const pinnedForVer = OPENCU_PINNED_SHA256[version] ?? {};
    const ghMirrors = deps?.githubMirrors ?? DEFAULT_GITHUB_RELEASE_MIRRORS;
    const ghChecksumMirrors = sortOfficialFirst(ghMirrors, isOfficialGithubOrigin);
    const dlHostOpts = { allowedHosts: OPENCU_ALLOWED_RELEASE_DOWNLOAD_HOSTS, allowLoopback };
    const validateMirrors = (urls: readonly string[]) => { for (const u of urls) assertAllowedUpstreamUrl(u, dlHostOpts); };
    const engineRelPath = engineBinaryRelativePath(platform);

    if (platform === "darwin" && arch === "arm64") {
      let downloadedViaNpm = false;
      let npmErr: Error | null = null;
      try {
        const dist = await resolveNpmPackageDist(version, deps);
        validateMirrors(dist.tarballUrls);
        const usePinned = shouldUsePinnedSha256(deps, dist.tarballUrls, Boolean(dist.integrity));
        const expectedSha256 = usePinned ? pinnedForVer["darwin-arm64"] : undefined;
        if (!expectedSha256 && !dist.integrity) {
          throw new Error(`SHA256_UNAVAILABLE: 无法获取 ${OPENCU_NPM_PACKAGE}@${version} 的官方校验摘要（SHA-256 / SHA-512），已拒绝不安全安装。`);
        }
        const tgzPath = join(dlDir, `opencu-${version}.tgz`);
        const dl = await downloadFn({
          mirrors: dist.tarballUrls, destPath: tgzPath, expectedSha256,
          expectedSha512: dist.integrity, expectedSha1: dist.shasum, requireChecksum: true, ...dlHostOpts,
        });
        primarySha256 = dl.sha256;
        primaryMirror = dl.mirror;
        await extractTarGz(tgzPath, stageDir, execBin, 1);
        flattenSingleRootDirIfNeeded(stageDir);
        downloadedViaNpm = true;
      } catch (err) {
        npmErr = err instanceof Error ? err : new Error(String(err));
        const canTryPureSwiftRelease =
          compareOpenCuVersions(version, OPENCU_PURE_SWIFT_MIN_VERSION) >= 0 &&
          !npmErr.message.includes("MISMATCH") && !npmErr.message.includes("CHECKSUM_UNAVAILABLE") &&
          !npmErr.message.includes("SHA256_UNAVAILABLE") && !npmErr.message.includes("UNTRUSTED_UPSTREAM_URL") &&
          !npmErr.message.includes("SYMLINK_REJECTED");
        if (!canTryPureSwiftRelease) throw npmErr;
      }

      if (!downloadedViaNpm) {
        const assetName = "opencu-macos-arm64-pure-swift.tar.gz";
        const urls = ghMirrors.map((b) => `${b.replace(/\/+$/, "")}/v${version}/${assetName}`);
        validateMirrors(urls);
        const sums = await resolveOfficialGithubReleaseChecksums({
          assetName, version, pinnedSha256: pinnedForVer["darwin-arm64-pure-swift"], mirrors: ghChecksumMirrors, fetchText, allowLoopback,
        });
        if (!sums.expectedSha256) throw npmErr ?? new Error(`SHA256_UNAVAILABLE: 无法获取 ${assetName} 校验值`);
        expectedEngineSha256 = sums.expectedEngineSha256;
        const tarPath = join(dlDir, assetName);
        const dl = await downloadFn({ mirrors: urls, destPath: tarPath, expectedSha256: sums.expectedSha256, requireChecksum: true, ...dlHostOpts });
        primarySha256 = dl.sha256;
        primaryMirror = dl.mirror;
        await extractTarGz(tarPath, stageDir, execBin, 0);
        flattenSingleRootDirIfNeeded(stageDir);
      }

      const stagePkg = readJsonFileSafe<{ name?: string; dependencies?: Record<string, string> }>(join(stageDir, "package.json"));
      const verifiedEngine = await verifyStagedOpenCuEngineIntegrity({ stageDir, engineRelPath, expectedEngineSha256 });
      const stagedEngine = verifiedEngine ?? join(stageDir, engineRelPath);
      const needsNodeDeps =
        Boolean(stagePkg?.dependencies && Object.keys(stagePkg.dependencies).length > 0) &&
        (compareOpenCuVersions(version, OPENCU_PURE_SWIFT_MIN_VERSION) < 0 || env.OPENCU_USE_NODE === "1" || !isRuntimeFile(stagedEngine));
      if (needsNodeDeps) {
        const installDeps = deps?.installNpmDepsFn ?? defaultInstallNpmProductionDeps;
        await installDeps({ stageDir, execBin, env, npmMirrors: deps?.npmMirrors ?? DEFAULT_NPM_MIRRORS, platform });
        const stageServer = join(stageDir, "src", "server.mjs");
        if (!hasRequiredOpenCuNodeModules(stageDir, "managed", platform, stagePkg, stageServer)) {
          throw new Error("DEPENDENCY_INSTALL_FAILED: OpenCU 生产依赖 (@modelcontextprotocol/sdk / zod) 安装后仍缺失，已中止提交。");
        }
        notes.push("已安装 OpenCU 生产依赖 (node_modules/@modelcontextprotocol/sdk, zod)");
      }
      ensureExecutableBit(join(stageDir, "bin", "opencu"), platform);
      ensureExecutableBit(stagedEngine, platform);

      const appPath = join(stageDir, ".build", "OpenCU.app");
      if (existsSync(appPath) && !deps?.skipCodesignVerify) {
        const cs = await execBin("codesign", ["--verify", "--deep", "--strict", appPath], 30_000);
        if (cs.code !== 0) throw new Error(`OpenCU.app codesign 校验失败：${cs.stderr.trim() || cs.stdout.trim()}`);
        notes.push("macOS OpenCU.app codesign --verify --deep --strict 通过（无 quarantine 标记）");
      }
      if (verifiedEngine && isRuntimeFile(verifiedEngine) && (!deps?.skipCodesignVerify || deps?.enforceSmokeCheck)) {
        await runStagedOpenCuSmokeCheck({ enginePath: verifiedEngine, execBin, env, parseDoctorJson: parseOpenCuDoctorJson });
        notes.push("staged opencu-engine --doctor 冒烟校验通过");
      }
    } else if (platform === "win32" && arch === "x64") {
      const assetName = "opencu-win-x64.zip";
      const urls = ghMirrors.map((b) => `${b.replace(/\/+$/, "")}/v${version}/${assetName}`);
      validateMirrors(urls);
      const sums = await resolveOfficialGithubReleaseChecksums({
        assetName, version, pinnedSha256: pinnedForVer["win32-x64"], mirrors: ghChecksumMirrors, fetchText, allowLoopback,
      });
      if (!sums.expectedSha256) throw new Error(`SHA256_UNAVAILABLE: 无法获取 OpenCU v${version} (${assetName}) 的官方 SHA-256 校验值，已 fail-closed 拒绝安装。`);
      expectedEngineSha256 = sums.expectedEngineSha256;
      const dl = await downloadFn({ mirrors: urls, destPath: join(dlDir, assetName), expectedSha256: sums.expectedSha256, requireChecksum: true, ...dlHostOpts });
      primarySha256 = dl.sha256; primaryMirror = dl.mirror;
      await extractZip(dl.path, stageDir, platform, execBin);
      flattenSingleRootDirIfNeeded(stageDir);
      await verifyStagedOpenCuEngineIntegrity({ stageDir, engineRelPath, expectedEngineSha256 });
    } else if (platform === "linux" && arch === "x64") {
      const assetName = "opencu-linux-x64.tar.gz";
      const urls = ghMirrors.map((b) => `${b.replace(/\/+$/, "")}/v${version}/${assetName}`);
      validateMirrors(urls);
      const sums = await resolveOfficialGithubReleaseChecksums({
        assetName, version, pinnedSha256: pinnedForVer["linux-x64"], mirrors: ghChecksumMirrors, fetchText, allowLoopback,
      });
      if (!sums.expectedSha256) throw new Error(`SHA256_UNAVAILABLE: 无法获取 OpenCU v${version} (${assetName}) 的官方 SHA-256 校验值，已 fail-closed 拒绝安装。`);
      expectedEngineSha256 = sums.expectedEngineSha256;
      const dl = await downloadFn({ mirrors: urls, destPath: join(dlDir, assetName), expectedSha256: sums.expectedSha256, requireChecksum: true, ...dlHostOpts });
      primarySha256 = dl.sha256; primaryMirror = dl.mirror;
      await extractTarGz(dl.path, stageDir, execBin, 0);
      flattenSingleRootDirIfNeeded(stageDir);
      await verifyStagedOpenCuEngineIntegrity({ stageDir, engineRelPath, expectedEngineSha256 });
      ensureExecutableBit(join(stageDir, "bin", "opencu"), platform);
      ensureExecutableBit(join(stageDir, ".build", "linux", "opencu-engine"), platform);
      ensureExecutableBit(join(stageDir, ".dependencies", "node", "bin", "node"), platform);
    } else {
      if (!includeAndroid) throw new Error(`当前平台 ${platform}/${arch} 不支持 OpenCU 桌面引擎；如需 Android ADB 模式请启用 includeAndroid。`);
      notes.push(`当前平台 ${platform}/${arch} 仅安装 Android ADB 引擎组件`);
    }

    const stageAndroidJar = join(stageDir, ".build", "android", "opencu-android.jar");
    const stageAndroidLauncher = join(stageDir, "native-android", "launcher.mjs");
    if (includeAndroid && (!existsSync(stageAndroidJar) || !existsSync(stageAndroidLauncher))) {
      const dist = await resolveNpmPackageDist(version, deps);
      validateMirrors(dist.tarballUrls);
      const usePinned = shouldUsePinnedSha256(deps, dist.tarballUrls, Boolean(dist.integrity));
      const expectedTgzSha256 = usePinned ? pinnedForVer["darwin-arm64"] : undefined;
      if (!expectedTgzSha256 && !dist.integrity) {
        throw new Error(`SHA256_UNAVAILABLE: 无法获取 OpenCU Android 组件包 (${OPENCU_NPM_PACKAGE}@${version}) 的官方校验摘要，已 fail-closed 拒绝安装。`);
      }
      const tgzPath = join(dlDir, `opencu-android-src-${version}.tgz`);
      const dl = await downloadFn({
        mirrors: dist.tarballUrls, destPath: tgzPath, expectedSha256: expectedTgzSha256,
        expectedSha512: dist.integrity, expectedSha1: dist.shasum, requireChecksum: true, ...dlHostOpts,
      });
      if (!primarySha256) primarySha256 = dl.sha256;
      if (!primaryMirror) primaryMirror = dl.mirror;
      const androidExtractDir = join(workRoot, "npm-android");
      await extractTarGzAndroidMembers(tgzPath, androidExtractDir, execBin);
      flattenSingleRootDirIfNeeded(androidExtractDir);
      const extractedJar = join(androidExtractDir, ".build", "android", "opencu-android.jar");
      const extractedLauncher = join(androidExtractDir, "native-android", "launcher.mjs");
      if (existsSync(extractedJar)) {
        const expectedJarSha256 = usePinned ? pinnedForVer["android-jar"] : undefined;
        if (expectedJarSha256) {
          const jarDigests = await computeFileDigests(extractedJar);
          if (jarDigests.sha256.toLowerCase() !== expectedJarSha256.toLowerCase()) {
            throw new Error(`SHA256_MISMATCH: opencu-android.jar expected ${expectedJarSha256}, got ${jarDigests.sha256}`);
          }
        }
        mkdirSync(dirname(stageAndroidJar), { recursive: true });
        copyFileSync(extractedJar, stageAndroidJar);
      }
      if (existsSync(extractedLauncher)) {
        mkdirSync(dirname(stageAndroidLauncher), { recursive: true });
        copyFileSync(extractedLauncher, stageAndroidLauncher);
      }
      const extractedCompanion = join(androidExtractDir, ".build", "android", "opencu-companion.apk");
      if (existsSync(extractedCompanion)) {
        mkdirSync(dirname(stageAndroidJar), { recursive: true });
        copyFileSync(extractedCompanion, join(stageDir, ".build", "android", "opencu-companion.apk"));
      }
      if (!existsSync(join(stageDir, "LICENSE")) && existsSync(join(androidExtractDir, "LICENSE"))) {
        copyFileSync(join(androidExtractDir, "LICENSE"), join(stageDir, "LICENSE"));
      }
      if (!existsSync(join(stageDir, "package.json")) && existsSync(join(androidExtractDir, "package.json"))) {
        copyFileSync(join(androidExtractDir, "package.json"), join(stageDir, "package.json"));
      }
    }

    if (!existsSync(join(stageDir, "LICENSE"))) {
      throw new Error("安装包缺少上游 Daily-AC/opencu 的 LICENSE 文件，已中止安装以遵守 MIT 许可要求。");
    }

    writeFileSync(join(stageDir, ".engine-version"), `${version}\n`, "utf8");
    const stagedInspect = inspectOpenCuRoot(stageDir, "managed", platform, undefined, env, arch, env);
    const hasStagedDesktopFiles =
      Boolean(stagedInspect?.runtimeMode === "pure-swift" && stagedInspect.desktopReady) ||
      (isRuntimeFile(join(stageDir, "src", "server.mjs")) &&
        isRuntimeFile(join(stageDir, engineBinaryRelativePath(platform)), platform !== "win32"));
    if (desktopSupported && !hasStagedDesktopFiles) {
      throw new Error("NOT_INSTALLED: OpenCU 安装包缺少可执行的桌面引擎或启动脚本，已保留原安装。");
    }
    const androidReady = isRuntimeFile(stageAndroidJar) && isRuntimeFile(stageAndroidLauncher);
    writeFileSync(
      join(stageDir, ".install-receipt.json"),
      JSON.stringify(
        {
          version, sha256: primarySha256, mirror: primaryMirror, androidReady,
          ...(stagedInspect?.runtimeMode ? { runtimeMode: stagedInspect.runtimeMode } : {}),
          installedAt: Date.now(), upstream: { ...OPENCU_UPSTREAM, version },
        },
        null, 2,
      ) + "\n",
      "utf8",
    );

    if (opts?.canCommitSwap && !opts.canCommitSwap()) {
      throw new Error(OPENCU_SWAP_DEFERRED_ERROR_CODE);
    }
    assertNoSymlinkPath(dirname(targetDir));
    assertNoSymlinkPath(targetDir);
    const backupDir = `${targetDir}.bak-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
    const hadOld = existsSync(targetDir);
    if (hadOld) renameSync(targetDir, backupDir);
    try {
      renameSync(stageDir, targetDir);
      if (hadOld) rmSync(backupDir, { recursive: true, force: true });
    } catch (swapErr) {
      if (hadOld && existsSync(backupDir) && !existsSync(targetDir)) {
        try { renameSync(backupDir, targetDir); } catch { /* rollback best effort */ }
      }
      throw swapErr;
    }

    let postDoctor: RpcResult<"cu.doctor"> | undefined;
    let needsSetup: boolean | undefined;
    try {
      postDoctor = await runComputerUseDoctor({
        enabled: true,
        deps: { ...deps, installDir: targetDir },
      });
      needsSetup = computeOpenCuNeedsSetup(postDoctor);
    } catch {
      // Doctor failure must never invalidate a verified runtime installation.
    }

    return {
      ok: true,
      version,
      installPath: targetDir,
      source: "managed",
      ...(primarySha256 ? { sha256: primarySha256 } : {}),
      ...(primaryMirror ? { mirror: primaryMirror } : {}),
      androidReady,
      upstream: { ...OPENCU_UPSTREAM, version },
      ...(postDoctor ? { doctor: postDoctor } : {}),
      ...(needsSetup !== undefined ? { needsSetup } : {}),
      ...(notes.length > 0 ? { note: notes.join("；") } : {}),
    };
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Android ADB Discovery & Device Listing
// ---------------------------------------------------------------------------

export function discoverAdbBinary(deps?: ComputerUseRuntimeDeps): string | null {
  const platform = deps?.platform ?? process.platform;
  const env = deps?.env ?? process.env;
  const homeDir = deps?.homeDir ?? env.HOME ?? env.USERPROFILE ?? homedir();
  const exe = platform === "win32" ? "adb.exe" : "adb";

  if (env.ADB?.trim() && existsSync(env.ADB.trim())) {
    return env.ADB.trim();
  }
  const sdkRoots = [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    platform === "darwin" ? join(homeDir, "Library", "Android", "sdk") : null,
    platform === "linux" ? join(homeDir, "Android", "Sdk") : null,
    platform === "win32"
      ? join(env.LOCALAPPDATA?.trim() || join(homeDir, "AppData", "Local"), "Android", "Sdk")
      : null,
  ].filter((x): x is string => Boolean(x && x.trim()));

  for (const sdk of sdkRoots) {
    const candidate = join(sdk, "platform-tools", exe);
    if (existsSync(candidate)) return candidate;
  }

  return findExecutableInPath("adb", env, platform);
}

export interface ParsedAdbDevice {
  serial: string;
  state: string;
  model?: string;
  device?: string;
  product?: string;
}

export function parseAdbDevicesOutput(output: string): ParsedAdbDevice[] {
  const devices: ParsedAdbDevice[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0]!;
    const state = parts[1]!;
    const meta: Record<string, string> = {};
    for (const token of parts.slice(2)) {
      const idx = token.indexOf(":");
      if (idx > 0) meta[token.slice(0, idx)] = token.slice(idx + 1);
    }
    devices.push({
      serial,
      state,
      ...(meta.model ? { model: meta.model.replace(/_/g, " ") } : {}),
      ...(meta.device ? { device: meta.device } : {}),
      ...(meta.product ? { product: meta.product } : {}),
    });
  }
  return devices;
}

export async function listAndroidDevices(deps?: ComputerUseRuntimeDeps): Promise<{
  adbAvailable: boolean;
  adbPath: string | null;
  devices: ComputerUseDeviceSummary[];
}> {
  const adbPath = discoverAdbBinary(deps);
  if (!adbPath && !deps?.execBin) {
    return { adbAvailable: false, adbPath: null, devices: [] };
  }
  const execBin = deps?.execBin ?? defaultRuntimeExec;
  const cmd = adbPath ?? "adb";
  const r = await execBin(cmd, ["devices", "-l"], 5_000, deps?.env);
  if (r.code !== 0) {
    return { adbAvailable: Boolean(adbPath), adbPath, devices: [] };
  }

  const parsed = parseAdbDevicesOutput(r.stdout);
  const summaries: ComputerUseDeviceSummary[] = [];

  for (const d of parsed) {
    const online = d.state === "device";
    let apiLevel: number | undefined;
    let releaseStr: string | undefined;
    if (online) {
      const prop = await execBin(
        cmd,
        ["-s", d.serial, "shell", "-T", "getprop ro.build.version.sdk; getprop ro.build.version.release"],
        5_000,
        deps?.env,
      );
      if (prop.code === 0) {
        const lines = prop.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        if (lines[0] && /^\d+$/.test(lines[0])) apiLevel = Number(lines[0]);
        if (lines[1]) releaseStr = lines[1];
      }
    }
    const supported = online && typeof apiLevel === "number" && apiLevel >= 34;
    let note: string | undefined;
    if (!online) {
      note =
        d.state === "unauthorized"
          ? "请在手机端允许 USB 调试授权"
          : `ADB 设备状态：${d.state}`;
    } else if (typeof apiLevel === "number" && apiLevel < 34) {
      note = `Android ${releaseStr || "?"} (API ${apiLevel}) 低于最低要求 Android 14 (API 34)`;
    } else if (supported) {
      note = `Android ${releaseStr || "14+"} (API ${apiLevel}) · 支持虚拟屏隔离操控`;
    }

    summaries.push({
      id: `android:${d.serial}`,
      kind: "android",
      label: d.model ? `${d.model} (${d.serial})` : d.serial,
      platform: "android",
      serial: d.serial,
      ...(apiLevel !== undefined ? { apiLevel } : {}),
      online,
      supported,
      backgroundControl: false,
      agentDesktop: supported,
      ...(note ? { note } : {}),
    });
  }

  return { adbAvailable: true, adbPath: cmd, devices: summaries };
}

export async function listComputerUseDevices(deps?: ComputerUseRuntimeDeps): Promise<RpcResult<"cu.devices">> {
  const platform = deps?.platform ?? process.platform;
  const arch = deps?.arch ?? process.arch;
  const hostCaps = getHostPlatformCapabilities(platform, arch);
  let hostSupported = hostCaps.supported;
  let hostNote = hostCaps.note;

  if (platform === "linux" && hostSupported) {
    const sess = await detectActivePortalSession(deps?.captureDeps ?? { platform, env: deps?.env });
    if (sess.sessionType.startsWith("wayland") || sess.isWslg || sess.isXWayland) {
      hostSupported = false;
      hostNote = `检测到 Linux ${sess.desktopEnv || (sess.isWslg ? "WSLg" : "Wayland")} 会话；OpenCU 仅支持原生 X11（拒绝 Wayland/XWayland）。`;
    } else if (sess.sessionType === "headless") {
      hostSupported = false;
      hostNote = "未检测到 X11 DISPLAY 桌面会话。";
    }
  }

  const hostLabel =
    hostCaps.platform === "macos"
      ? `macOS (${arch})`
      : hostCaps.platform === "windows"
        ? `Windows (${arch})`
        : `Linux (${arch})`;

  const host: ComputerUseDeviceSummary = {
    id: "host",
    kind: "host",
    label: hostLabel,
    platform: hostCaps.platform,
    arch,
    online: true,
    supported: hostSupported,
    backgroundControl: hostCaps.backgroundControlSupported,
    agentDesktop: hostCaps.agentDesktopSupported,
    ...(hostNote ? { note: hostNote } : {}),
  };

  const adb = await listAndroidDevices(deps);
  return { host, android: adb.devices };
}

// ---------------------------------------------------------------------------
// Cross-Platform Diagnostics (`runComputerUseDoctor`)
// ---------------------------------------------------------------------------

export function parseOpenCuDoctorJson(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Try parsing the last JSON object line in case wrapper emitted logs before JSON
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("{") || !t.endsWith("}")) continue;
      try {
        const parsed = JSON.parse(t);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // continue
      }
    }
  }
  return null;
}

const OPENCU_PERMISSION_GUIDE = "请在「设置 › 插件中心 › OpenCU」点击「一键 Setup 并打开系统授权」，勾选缺少的权限后重新检查。";

export async function runComputerUseDoctor(opts?: {
  target?: string;
  enabled?: boolean;
  deps?: ComputerUseRuntimeDeps;
}): Promise<RpcResult<"cu.doctor">> {
  const deps = opts?.deps;
  const platform = deps?.platform ?? process.platform;
  const arch = deps?.arch ?? process.arch;
  const env = deps?.env ?? process.env;
  const execBin = deps?.execBin ?? defaultRuntimeExec;
  const enabled = Boolean(opts?.enabled);
  const hostCaps = getHostPlatformCapabilities(platform, arch);
  const install = discoverOpenCuRuntime(deps, deps?.execBin ? "inspect" : "launch");
  const target = opts?.target?.trim() || "host";
  const installed = target.startsWith("android:") ? install.androidReady : install.desktopReady;
  const checks: RpcResult<"cu.doctor">["checks"] = [];

  // 1. Plugin switch
  checks.push({
    id: "plugin_enabled",
    label: "插件开关 (plugins.computerUse)",
    status: enabled ? "ok" : "warn",
    detail: enabled
      ? "已启用 Computer Use 插件"
      : "插件默认关闭（零依赖模式）",
    ...(enabled ? {} : { fix: "hrp config set plugins.computerUse true" }),
  });

  // 2. OS & architecture compatibility
  let linuxPortalSess: Awaited<ReturnType<typeof detectActivePortalSession>> | null = null;
  if (platform === "darwin") {
    if (arch === "arm64") {
      checks.push({
        id: "os_arch",
        label: "系统与架构",
        status: "ok",
        detail: "macOS Apple Silicon (arm64)：支持后台不抢焦点控制与虚拟桌面",
      });
    } else {
      checks.push({
        id: "os_arch",
        label: "系统与架构",
        status: target.startsWith("android:") ? "ok" : "warn",
        detail: `macOS ${arch} (Intel) 不支持 OpenCU 本地桌面引擎；仍支持通过 ADB 操控 Android 14+ 设备`,
        fix: "如需控制本机桌面请使用 Apple Silicon Mac，或改用 --target android:<serial>",
      });
    }
  } else if (platform === "win32") {
    checks.push({
      id: "os_arch",
      label: "系统与架构",
      status: arch === "x64" ? "ok" : "error",
      detail:
        arch === "x64"
          ? "Windows x64：支持主桌面（10 秒空闲让权 + Esc 急停）与独立虚拟桌面 (Agent Desktop)"
          : `Windows ${arch} 暂不支持 OpenCU 预编译桌面引擎（仅 x64）`,
    });
  } else {
    const sess = await detectActivePortalSession(deps?.captureDeps ?? { platform, env });
    linuxPortalSess = sess;
    if (arch !== "x64") {
      checks.push({
        id: "os_arch",
        label: "系统与架构",
        status: target.startsWith("android:") ? "ok" : "error",
        detail: `Linux ${arch} 暂不支持 OpenCU 桌面引擎（仅 x64 X11）`,
      });
    } else if (sess.sessionType.startsWith("wayland") || sess.isWslg || sess.isXWayland) {
      checks.push({
        id: "linux_display",
        label: "Linux 显示会话",
        status: target.startsWith("android:") ? "warn" : "error",
        detail: `检测到 Wayland / XWayland (${sess.desktopEnv || (sess.isWslg ? "WSLg" : "Wayland")})；OpenCU 拒绝 Wayland/XWayland，仅支持原生 X11`,
        fix: "请切换至原生 X11 会话或使用独立 Xvnc DISPLAY（例如 DISPLAY=:99）",
      });
    } else if (sess.sessionType !== "x11") {
      checks.push({
        id: "linux_display",
        label: "Linux 显示会话",
        status: target.startsWith("android:") ? "warn" : "error",
        detail: "未检测到活跃 X11 DISPLAY，无法操控桌面应用",
        fix: "确保 X11 桌面已启动并设置 DISPLAY 环境变量",
      });
    } else {
      checks.push({
        id: "linux_display",
        label: "Linux X11 会话",
        status: "ok",
        detail: `检测到 X11 显示会话 (DISPLAY=${sess.env.DISPLAY || env.DISPLAY || ":0"})`,
      });
      const hasAtSpi = Boolean(
        env.AT_SPI_BUS_ADDRESS || sess.env.DBUS_SESSION_BUS_ADDRESS || env.GNOME_ACCESSIBILITY === "1",
      );
      checks.push({
        id: "linux_atspi",
        label: "AT-SPI2 无障碍总线",
        status: hasAtSpi ? "ok" : "warn",
        detail: hasAtSpi
          ? "已检测到 AT-SPI2 / D-Bus 会话环境"
          : "未检测到 AT_SPI_BUS_ADDRESS、DBUS_SESSION_BUS_ADDRESS 或 GNOME_ACCESSIBILITY=1，部分桌面控件可能不可见",
        ...(hasAtSpi ? {} : { fix: "启动应用前导出 GNOME_ACCESSIBILITY=1 并确保 at-spi2-core 与会话 D-Bus 已运行" }),
      });
    }
  }

  const updateFields = computeOpenCuUpdateStatusFields({
    enabled, installed, version: install.version, source: install.source, discoveryDeps: deps?.discoveryDeps,
  });
  if (installed) {
    const modeParts = [
      install.runtimeMode === "pure-swift" ? "原生 Swift 引擎" : install.desktopReady ? "桌面引擎就绪" : "桌面引擎未就绪",
      install.androidReady ? "Android ADB 引擎就绪" : "Android JAR 未安装",
      ...(updateFields.autoUpdateEnabled ? ["自动跟随上游最新"] : []),
      ...(updateFields.updateAvailable && updateFields.latestVersion ? [`可更新至 v${updateFields.latestVersion}`] : []),
    ].join(" · ");
    checks.push({
      id: "runtime_installed",
      label: "OpenCU 运行时",
      status: "ok",
      detail: `v${install.version || OPENCU_VERSION} (${install.source}) · ${modeParts} · ${install.installPath}`,
    });
    checks.push({
      id: "upstream_license",
      label: "上游许可文件 (MIT)",
      status: install.licensePath ? "ok" : "warn",
      detail: install.licensePath
        ? `已保留上游 Daily-AC/opencu MIT LICENSE (${install.licensePath})`
        : "安装目录缺少上游 LICENSE 文件，建议重新安装以保留 MIT 许可声明",
      ...(install.licensePath ? {} : { fix: "hrp cu install --force" }),
    });
  } else {
    checks.push({
      id: "runtime_installed",
      label: "OpenCU 运行时",
      status: "error",
      detail: `未检测到 OpenCU 运行时（期望目录：${resolveManagedOpenCuDir({ platform, env, homeDir: deps?.homeDir, installDir: deps?.installDir })}）`,
      fix: "在设置 › 插件中心点击「安装 OpenCU 运行时」，或运行 hrp cu install",
    });
  }

  // 4. Platform-specific runtime checks (macOS permissions/codesign, Windows Agent Desktop UAC)
  if (platform === "darwin" && install.desktopReady && install.installPath) {
    const appPath = join(install.installPath, ".build", "OpenCU.app");
    if (existsSync(appPath) && !deps?.skipCodesignVerify) {
      const cs = await execBin("codesign", ["--verify", "--deep", "--strict", appPath], 10_000, env);
      checks.push({
        id: "macos_codesign",
        label: "macOS OpenCU.app 签名校验",
        status: cs.code === 0 ? "ok" : "error",
        detail: cs.code === 0 ? "codesign --verify --deep --strict 通过" : `签名校验失败：${cs.stderr.trim() || "unknown"}`,
        ...(cs.code === 0 ? {} : { fix: "运行 hrp cu install --force 重新下载未隔离版本" }),
      });
    }
    if (install.enginePath && existsSync(install.enginePath)) {
      const doc = await execBin(install.enginePath, ["--doctor"], 8_000, env);
      const parsed = parseOpenCuDoctorJson(doc.stdout);
      const outText = `${doc.stdout}\n${doc.stderr}`.trim();
      if (parsed) {
        const axOk = parsed.accessibility === true;
        const srOk = parsed.screenRecording === true;
        const ownPermsOk = parsed.ownPermissions === undefined ? true : parsed.ownPermissions === true;
        const screenLocked = parsed.screenLocked === true;
        const topErr = typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : undefined;
        const permissionsOk = doc.code === 0 && axOk && srOk && ownPermsOk && !topErr;
        // A locked screen needs the person to unlock it, not another permission prompt.
        if (screenLocked) {
          checks.push({
            id: "macos_screen_lock",
            label: "屏幕锁定",
            status: "warn",
            detail: "电脑已锁屏，桌面操控暂时不可用。",
            fix: "请先在电脑上解锁，再重新检查。",
          });
        }
        const issues: string[] = [];
        if (topErr) issues.push(topErr);
        if (!axOk) issues.push("缺少辅助功能权限 (accessibility=false)");
        if (!srOk) issues.push("缺少屏幕录制权限 (screenRecording=false)");
        if (!ownPermsOk) issues.push("权限未直接授予 OpenCU.app (ownPermissions=false)");
        if (screenLocked) issues.push("当前屏幕已锁定 (screenLocked=true)");
        checks.push({
          id: "macos_permissions",
          label: "macOS 辅助功能与录屏权限",
          status: permissionsOk ? "ok" : "warn",
          detail: permissionsOk
            ? "辅助功能、屏幕录制与独立权限均已就绪。"
            : issues.join("。") || outText.slice(0, 220),
          ...(permissionsOk ? {} : { fix: OPENCU_PERMISSION_GUIDE }),
        });
      } else {
        const permDenied =
          /\b(?:denied|not granted|missing)\b/i.test(outText) ||
          /"accessibility"\s*:\s*false/i.test(outText) ||
          /"screenRecording"\s*:\s*false/i.test(outText);
        const confirmed = doc.code === 0 && !permDenied && Boolean(doc.stdout.trim());
        checks.push({
          id: "macos_permissions",
          label: "macOS 辅助功能与录屏权限",
          status: confirmed ? "ok" : "warn",
          detail: confirmed ? "辅助功能与录屏权限已就绪。" : outText.slice(0, 220) || "未能获取权限检查结果。",
          ...(confirmed ? {} : { fix: permDenied ? OPENCU_PERMISSION_GUIDE : "请在「设置 › 插件中心 › OpenCU」重新检查权限。" }),
        });
      }
    }
  } else if (platform === "win32" && install.desktopReady && install.installPath) {
    const setupScript = join(install.installPath, "scripts", "agent-desktop", "setup.ps1");
    const hostExe = join(install.installPath, ".build", "win", "agent-desktop", "OpenCU.AgentDesktop.exe");
    const opencuCmd = join(install.installPath, "bin", "opencu.cmd");
    const agentDesktopReady = existsSync(hostExe);
    checks.push({
      id: "windows_agent_desktop",
      label: "Windows Agent Desktop (UAC 隔离会话)",
      status: agentDesktopReady ? "ok" : "warn",
      detail: agentDesktopReady
        ? "检测到 OpenCU Agent Desktop 助手，支持独立虚拟桌面会话"
        : existsSync(setupScript)
          ? "尚未完成一次性 UAC 隔离桌面初始化（当前仍可使用主桌面模式）"
          : "当前安装包未检测到 Agent Desktop 配置脚本",
      ...(agentDesktopReady
        ? {}
        : {
            fix: `在普通（非管理员）PowerShell 中运行 & '${opencuCmd}' setup agent-desktop`,
          }),
    });

    const winDocBin = existsSync(opencuCmd)
      ? { cmd: opencuCmd, args: ["doctor"] }
      : install.enginePath && existsSync(install.enginePath)
        ? { cmd: install.enginePath, args: ["--doctor"] }
        : null;
    if (winDocBin) {
      const doc = await execBin(winDocBin.cmd, winDocBin.args, 8_000, env);
      const parsed = parseOpenCuDoctorJson(doc.stdout);
      const topErr =
        parsed && typeof parsed.error === "string" && parsed.error.trim()
          ? parsed.error.trim()
          : parsed && parsed.error && typeof parsed.error === "object"
            ? JSON.stringify(parsed.error)
            : undefined;
      const ok = doc.code === 0 && !topErr;
      checks.push({
        id: "windows_engine_doctor",
        label: "Windows OpenCU 引擎自检",
        status: ok ? "ok" : target.startsWith("android:") ? "warn" : "error",
        detail: ok
          ? "OpenCU Windows 引擎自检通过"
          : topErr || `${doc.stdout}\n${doc.stderr}`.trim().slice(0, 220) || `OpenCU Windows 引擎自检失败 (exit ${doc.code})`,
        ...(ok ? {} : { fix: `在普通 PowerShell 中运行 & '${opencuCmd}' doctor 查看详情` }),
      });
    }
  } else if (platform === "linux" && install.desktopReady && install.enginePath && existsSync(install.enginePath)) {
    const mergedLinuxEnv: NodeJS.ProcessEnv = {
      ...env,
      ...(linuxPortalSess?.env.DISPLAY && !env.DISPLAY ? { DISPLAY: linuxPortalSess.env.DISPLAY } : {}),
      ...(linuxPortalSess?.env.DBUS_SESSION_BUS_ADDRESS && !env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: linuxPortalSess.env.DBUS_SESSION_BUS_ADDRESS } : {}),
      ...(linuxPortalSess?.env.XAUTHORITY && !env.XAUTHORITY ? { XAUTHORITY: linuxPortalSess.env.XAUTHORITY } : {}),
    };
    const doc = await execBin(install.enginePath, ["--doctor"], 8_000, mergedLinuxEnv);
    const parsed = parseOpenCuDoctorJson(doc.stdout);
    // Note: Linux `opencu-engine --doctor` exits 0 even on errors; MUST inspect top-level `error` field!
    const topErr =
      parsed && typeof parsed.error === "string" && parsed.error.trim()
        ? parsed.error.trim()
        : parsed && parsed.error && typeof parsed.error === "object"
          ? JSON.stringify(parsed.error)
          : undefined;
    const ok = doc.code === 0 && !topErr;
    checks.push({
      id: "linux_engine_doctor",
      label: "Linux OpenCU 引擎自检",
      status: ok ? "ok" : target.startsWith("android:") ? "warn" : "error",
      detail: ok
        ? "OpenCU Linux 引擎自检通过（X11 / AT-SPI2 就绪）"
        : topErr || `${doc.stdout}\n${doc.stderr}`.trim().slice(0, 220) || `OpenCU Linux 引擎自检失败 (exit ${doc.code})`,
      ...(ok ? {} : { fix: "确保处于原生 X11 会话（非 Wayland/XWayland）且已安装 at-spi2-core" }),
    });
  }

  // 5. Android ADB check (supported across macOS arm64/x64, Windows, Linux)
  const adb = await listAndroidDevices(deps);
  if (adb.adbAvailable) {
    const readyCount = adb.devices.filter((d) => d.supported).length;
    const unsupportedCount = adb.devices.filter((d) => !d.supported).length;
    const targetSerial = target.startsWith("android:") ? target.slice(8) : undefined;
    const targetDevice = targetSerial ? adb.devices.find((d) => d.serial === targetSerial) : undefined;

    if (targetSerial && !targetDevice) {
      checks.push({
        id: "android_adb",
        label: "Android ADB 设备",
        status: "error",
        detail: `未找到指定设备 ${targetSerial}（已连接 ${adb.devices.length} 台）`,
        fix: "运行 adb devices 确认连接或无线调试端口",
      });
    } else if (targetDevice && !targetDevice.supported) {
      checks.push({
        id: "android_adb",
        label: `Android 设备 ${targetDevice.label}`,
        status: "error",
        detail: targetDevice.note || "该设备不满足 Android 14 (API 34+) 要求或未授权",
      });
    } else {
      checks.push({
        id: "android_adb",
        label: "Android ADB",
        status: readyCount > 0 ? "ok" : unsupportedCount > 0 ? "warn" : "ok",
        detail:
          adb.devices.length === 0
            ? `adb 可用 (${adb.adbPath})，当前未连接 Android 设备`
            : `adb 可用：${readyCount} 台 Android 14+ (API 34+) 就绪${unsupportedCount > 0 ? `，${unsupportedCount} 台不可用` : ""}`,
      });
    }
  } else {
    checks.push({
      id: "android_adb",
      label: "Android ADB",
      status: target.startsWith("android:") ? "error" : "warn",
      detail: "未检测到 adb（如需控制 Android 14+ 手机请安装 Android Platform-Tools）",
      ...(target.startsWith("android:") ? { fix: "安装 Android platform-tools 并确保 adb 在 PATH 或 ANDROID_HOME 中" } : {}),
    });
  }

  const effectiveVersion = install.version || OPENCU_VERSION;
  checks.push({
    id: "upstream_attribution",
    label: "上游开源项目声明",
    status: "ok",
    detail: `Powered by ${OPENCU_UPSTREAM.name} (v${effectiveVersion}, ${OPENCU_UPSTREAM.license}) · ${OPENCU_UPSTREAM.repoUrl}`,
  });

  const hasError = checks.some((c) => c.status === "error");
  return {
    ok: !hasError, enabled, installed,
    platform: target.startsWith("android:") ? "android" : hostCaps.platform,
    arch,
    ...(install.runtimeMode ? { runtimeMode: install.runtimeMode } : {}),
    ...updateFields,
    upstream: { ...OPENCU_UPSTREAM, version: effectiveVersion },
    checks,
  };
}

const OPENCU_SETUP_CHECK_IDS = new Set([
  "macos_permissions",
  "macos_codesign",
  "windows_agent_desktop",
  "windows_engine_doctor",
  "linux_engine_doctor",
]);

const MACOS_ACCESSIBILITY_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
const MACOS_SCREEN_CAPTURE_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
const OPENCU_SETUP_EXEC_TIMEOUT_MS = 15_000;

/** Returns true when `cu.doctor` reports missing runtime installation or pending OS permission/setup steps. */
export function computeOpenCuNeedsSetup(doctor: RpcResult<"cu.doctor">): boolean {
  if (!doctor.installed) return true;
  for (const chk of doctor.checks) {
    if (OPENCU_SETUP_CHECK_IDS.has(chk.id) && chk.status !== "ok") {
      return true;
    }
  }
  return false;
}

/**
 * Triggers OpenCU's native platform setup & permission authorization flow:
 * - macOS: launches upstream `OpenCU.app --setup` (`/usr/bin/open -n OpenCU.app --args --setup`)
 *   or opens exact macOS Privacy & Security panes (`Privacy_Accessibility` / `Privacy_ScreenCapture`)
 *   or reveals `OpenCU.app` in Finder, then re-runs `runComputerUseDoctor`.
 * - Windows: invokes `opencu.cmd setup agent-desktop` (or returns exact PowerShell guidance).
 * - Linux: verifies X11 / AT-SPI2 (no GUI setup required by upstream OpenCU).
 */
export async function runOpenCuSetup(opts?: {
  target?: string;
  action?: "all" | "accessibility" | "screen_recording" | "reveal_app" | "agent_desktop";
  openSettings?: boolean;
  enabled?: boolean;
  deps?: ComputerUseRuntimeDeps;
}): Promise<RpcResult<"cu.setup">> {
  const deps = opts?.deps;
  const platform = deps?.platform ?? process.platform;
  const arch = deps?.arch ?? process.arch;
  const env = deps?.env ?? process.env;
  const execBin = deps?.execBin ?? defaultRuntimeExec;
  const action = opts?.action ?? "all";
  const shouldOpen = opts?.openSettings !== false;
  const enabled = opts?.enabled ?? true;

  const install = discoverOpenCuRuntime(deps, deps?.execBin ? "inspect" : "launch");
  const hostCaps = getHostPlatformCapabilities(platform, arch);
  const initialDoctor = await runComputerUseDoctor({ target: opts?.target, enabled, deps });

  if (!initialDoctor.installed || !install.installPath) {
    return {
      ok: false,
      installed: false,
      needsSetup: true,
      platform: initialDoctor.platform,
      arch,
      openedSettings: [],
      doctor: initialDoctor,
      note: "尚未安装 OpenCU 运行时，请先点击「安装 OpenCU 运行时」或运行 hrp cu install。",
    };
  }

  const openedSettings: string[] = [];
  let appPath: string | undefined;
  let command: string | undefined;
  let stdout: string | undefined;
  let stderr: string | undefined;
  let note = "";

  if (platform === "darwin") {
    const candidateApp = join(install.installPath, ".build", "OpenCU.app");
    const candidateBin = join(install.installPath, "bin", "opencu");
    if (existsSync(candidateApp)) appPath = candidateApp;
    command = existsSync(candidateBin)
      ? `${candidateBin} setup`
      : appPath
        ? `/usr/bin/open -n "${appPath}" --args --setup`
        : undefined;

    const needsSetupNow = computeOpenCuNeedsSetup(initialDoctor);
    if (shouldOpen) {
      if (action === "reveal_app") {
        if (appPath) {
          const r = await execBin("/usr/bin/open", ["-R", appPath], OPENCU_SETUP_EXEC_TIMEOUT_MS, env);
          if (r.code === 0) openedSettings.push("reveal_app");
          if (r.stdout.trim()) stdout = r.stdout.trim();
          if (r.stderr.trim()) stderr = r.stderr.trim();
          note = r.code === 0 ? "已在 Finder 中定位 OpenCU.app。" : `定位 OpenCU.app 失败：${r.stderr.trim() || "unknown"}`;
        } else {
          note = "未找到 OpenCU.app，请先重新安装 OpenCU 运行时。";
        }
      } else if (action === "accessibility") {
        const r = await execBin("/usr/bin/open", [MACOS_ACCESSIBILITY_SETTINGS_URL], OPENCU_SETUP_EXEC_TIMEOUT_MS, env);
        if (r.code === 0) openedSettings.push("Privacy_Accessibility");
        note =
          r.code === 0
            ? "已打开「系统设置 › 隐私与安全性 › 辅助功能」，请勾选或拖入 OpenCU.app。"
            : `打开辅助功能设置失败：${r.stderr.trim() || "unknown"}`;
      } else if (action === "screen_recording") {
        const r = await execBin("/usr/bin/open", [MACOS_SCREEN_CAPTURE_SETTINGS_URL], OPENCU_SETUP_EXEC_TIMEOUT_MS, env);
        if (r.code === 0) openedSettings.push("Privacy_ScreenCapture");
        note =
          r.code === 0
            ? "已打开「系统设置 › 隐私与安全性 › 屏幕录制」，请勾选或拖入 OpenCU.app。"
            : `打开屏幕录制设置失败：${r.stderr.trim() || "unknown"}`;
      } else if (needsSetupNow || action === "all") {
        // Prefer upstream OpenCU native macOS setup wizard (`open -n OpenCU.app --args --setup`),
        // matching `bin/opencu setup`, and fall back to System Settings privacy panes if needed.
        let wizardOpened = false;
        if (appPath) {
          const r = await execBin("/usr/bin/open", ["-n", appPath, "--args", "--setup"], OPENCU_SETUP_EXEC_TIMEOUT_MS, env);
          if (r.stdout.trim()) stdout = r.stdout.trim();
          if (r.stderr.trim()) stderr = r.stderr.trim();
          if (r.code === 0) {
            wizardOpened = true;
            openedSettings.push("opencu_setup_wizard");
          }
        } else if (existsSync(candidateBin)) {
          const r = await execBin(candidateBin, ["setup"], OPENCU_SETUP_EXEC_TIMEOUT_MS, env);
          if (r.stdout.trim()) stdout = r.stdout.trim();
          if (r.stderr.trim()) stderr = r.stderr.trim();
          if (r.code === 0) {
            wizardOpened = true;
            openedSettings.push("opencu_setup_wizard");
          }
        }
        if (!wizardOpened) {
          const ax = await execBin("/usr/bin/open", [MACOS_ACCESSIBILITY_SETTINGS_URL], OPENCU_SETUP_EXEC_TIMEOUT_MS, env);
          if (ax.code === 0) openedSettings.push("Privacy_Accessibility");
          const sr = await execBin("/usr/bin/open", [MACOS_SCREEN_CAPTURE_SETTINGS_URL], OPENCU_SETUP_EXEC_TIMEOUT_MS, env);
          if (sr.code === 0) openedSettings.push("Privacy_ScreenCapture");
        }
        note = wizardOpened
          ? "已启动 OpenCU macOS 权限授权向导（OpenCU.app --setup），请在弹出的系统设置中为 OpenCU.app 授予「辅助功能」与「屏幕录制」权限；授权完成后状态将自动变绿。"
          : openedSettings.length > 0
            ? "已打开 macOS 隐私与安全性设置，请为 OpenCU.app 授予「辅助功能」与「屏幕录制」权限。"
            : "无法自动打开系统授权窗口，请手动在终端运行 opencu setup 或前往「系统设置 › 隐私与安全性」。";
      }
    } else {
      note = needsSetupNow
        ? `检测到 macOS 权限尚未就绪，请运行 ${command || "opencu setup"} 完成授权。`
        : "OpenCU macOS 权限均已就绪。";
    }
  } else if (platform === "win32") {
    const opencuCmd = join(install.installPath, "bin", "opencu.cmd");
    command = `& '${opencuCmd}' setup agent-desktop`;
    const needsSetupNow = computeOpenCuNeedsSetup(initialDoctor);
    if (shouldOpen && (action === "agent_desktop" || (action === "all" && needsSetupNow)) && existsSync(opencuCmd)) {
      const r = await execBin(
        "powershell",
        ["-NoProfile", "-Command", `Start-Process -FilePath '${opencuCmd.replace(/'/g, "''")}' -ArgumentList 'setup','agent-desktop'`],
        OPENCU_SETUP_EXEC_TIMEOUT_MS,
        env,
      );
      if (r.stdout.trim()) stdout = r.stdout.trim();
      if (r.stderr.trim()) stderr = r.stderr.trim();
      if (r.code === 0) openedSettings.push("windows_agent_desktop_setup");
      note =
        r.code === 0
          ? "已启动 Windows OpenCU Agent Desktop 一次性 UAC 隔离桌面初始化向导，请按系统提示完成授权。"
          : `启动 Windows Setup 失败，请在普通 PowerShell 中手动运行：${command}`;
    } else {
      note = needsSetupNow
        ? `Windows 独立虚拟桌面尚未初始化（主桌面模式可直接使用）；如需隔离桌面请运行：${command}`
        : "Windows OpenCU 运行时与 Agent Desktop 已就绪。";
    }
  } else {
    note =
      initialDoctor.ok
        ? "Linux OpenCU 无需额外图形授权步骤，X11 与 AT-SPI2 环境已就绪。"
        : "Linux OpenCU 无需独立 setup 向导，请按诊断提示确保处于原生 X11 会话并启用 GNOME_ACCESSIBILITY=1 / at-spi2-core。";
  }

  const freshDoctor = await runComputerUseDoctor({ target: opts?.target, enabled, deps });
  const needsSetup = computeOpenCuNeedsSetup(freshDoctor);
  return {
    ok: !needsSetup || openedSettings.length > 0,
    installed: true,
    needsSetup,
    platform: freshDoctor.platform || hostCaps.platform,
    arch,
    openedSettings,
    ...(appPath ? { appPath } : {}),
    ...(command ? { command } : {}),
    ...(stdout ? { stdout } : {}),
    ...(stderr ? { stderr } : {}),
    doctor: freshDoctor,
    note,
  };
}
