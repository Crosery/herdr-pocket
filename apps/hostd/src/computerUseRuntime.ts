/**
 * Cross-platform OpenCU (`Daily-AC/opencu`, v0.9.2, MIT) runtime discovery,
 * resilient multi-threaded on-demand installer, ADB device probing, and diagnostics.
 *
 * Herdr Pocket integration wrapper (AGPL-3.0-only); OpenCU itself is downloaded
 * on demand as an independent MIT-licensed external runtime with its verbatim
 * `LICENSE` preserved in the install directory.
 */

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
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
import { dirname, join, resolve } from "node:path";
import type {
  ComputerUseDeviceSummary,
  ComputerUsePlatform,
  ComputerUseUpstreamInfo,
  RpcResult,
} from "@herdr-pocket/protocol";
import { detectPortalSession, type OsCaptureDeps } from "./portal/osCapture.ts";

export const OPENCU_VERSION = "0.9.2";
export const OPENCU_NPM_PACKAGE = "@z10/opencu";

export const OPENCU_UPSTREAM: ComputerUseUpstreamInfo = {
  name: "Daily-AC/opencu",
  author: "OpenCU contributors (Daily-AC)",
  repoUrl: "https://github.com/Daily-AC/opencu",
  license: "MIT",
  version: OPENCU_VERSION,
};

export interface OpenCuInstallation {
  installed: boolean;
  desktopReady: boolean;
  androidReady: boolean;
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
}

export interface ResilientDownloadOptions {
  mirrors: readonly string[];
  destPath: string;
  expectedSha256?: string;
  expectedSha512?: string;
  expectedSha1?: string;
  concurrency?: number;
  initialChunkBytes?: number;
  minChunkBytes?: number;
  stallTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxRetriesPerChunk?: number;
  baseBackoffMs?: number;
  maxRedirects?: number;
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
 * Optional pinned SHA-256 overrides for known OpenCU release archives.
 * When empty for an archive, the installer verifies against the upstream
 * registry integrity (`sha512`/`sha1`) or release checksum file (`.sha256` / `SHA256SUMS` / `opencu-android.json`).
 */
export const OPENCU_PINNED_SHA256: Readonly<Record<string, Readonly<Partial<Record<string, string>>>>> = {
  "0.9.2": {},
};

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
): Promise<RuntimeExecResult> {
  return new Promise((resolvePromise) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024, env },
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
  if (env.HERDR_POCKET_CU_DIR?.trim()) return resolve(env.HERDR_POCKET_CU_DIR.trim());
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

function inspectOpenCuRoot(
  rootDir: string,
  source: "managed" | "system",
  platform: NodeJS.Platform,
  manifestOverride?: { version?: string; mcp?: { command?: string; args?: string[] } },
): OpenCuInstallation | null {
  if (!rootDir || !existsSync(rootDir)) return null;
  const pkg = readJsonFileSafe<{ version?: string; name?: string }>(join(rootDir, "package.json"));
  const versionMarker = (() => {
    try {
      const p = join(rootDir, ".engine-version");
      return existsSync(p) ? readFileSync(p, "utf8").trim() : undefined;
    } catch {
      return undefined;
    }
  })();

  const serverScript = join(rootDir, "src", "server.mjs");
  const hasServer = existsSync(serverScript);
  const enginePath = join(rootDir, engineBinaryRelativePath(platform));
  const hasEngine = existsSync(enginePath);

  const bundledRel = bundledNodeRelativePath(platform);
  const bundledNode = bundledRel ? join(rootDir, bundledRel) : null;
  const nodeExecutable = bundledNode && existsSync(bundledNode) ? bundledNode : process.execPath;

  const androidLauncher = join(rootDir, "native-android", "launcher.mjs");
  const androidJar = join(rootDir, ".build", "android", "opencu-android.jar");
  const androidReady = existsSync(androidLauncher) && existsSync(androidJar);

  const licensePath = join(rootDir, "LICENSE");
  const hasLicense = existsSync(licensePath);

  let mcpCommand: string | undefined;
  let mcpArgs: string[] | undefined;
  if (manifestOverride?.mcp?.command) {
    const cmdRaw = manifestOverride.mcp.command;
    mcpCommand = existsSync(cmdRaw) ? cmdRaw : join(rootDir, cmdRaw);
    mcpArgs = (manifestOverride.mcp.args ?? []).map((a) => (existsSync(a) ? a : join(rootDir, a)));
  } else if (hasServer && hasEngine) {
    mcpCommand = nodeExecutable;
    mcpArgs = [serverScript];
  }

  const desktopReady = Boolean(mcpCommand && hasServer && hasEngine);
  if (!desktopReady && !androidReady) return null;

  const version = manifestOverride?.version || versionMarker || pkg?.version || OPENCU_VERSION;
  return {
    installed: true,
    desktopReady,
    androidReady,
    source,
    installPath: rootDir,
    version,
    ...(hasServer ? { serverScript } : {}),
    ...(nodeExecutable ? { nodeExecutable } : {}),
    ...(hasEngine ? { enginePath } : {}),
    ...(androidReady ? { androidLauncher, androidJar } : {}),
    ...(hasLicense ? { licensePath } : {}),
    ...(mcpCommand ? { mcpCommand, mcpArgs } : {}),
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

function discoverSystemOpenCu(opts: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir: string;
}): OpenCuInstallation | null {
  const { platform, env, homeDir } = opts;

  // 2a. Explicit OpenCU local manifest (`%LOCALAPPDATA%\OpenCU\opencu.json` or `~/.local/share/opencu/opencu.json`)
  const manifestCandidates =
    platform === "win32"
      ? [join(env.LOCALAPPDATA?.trim() || join(homeDir, "AppData", "Local"), "OpenCU", "opencu.json")]
      : [join(homeDir, ".local", "share", "opencu", "opencu.json")];

  for (const manifestPath of manifestCandidates) {
    const manifest = readJsonFileSafe<{
      version?: string;
      root?: string;
      installDir?: string;
      mcp?: { command?: string; args?: string[] };
    }>(manifestPath);
    if (!manifest) continue;
    const rootDir = manifest.root || manifest.installDir || dirname(manifestPath);
    const found = inspectOpenCuRoot(rootDir, "system", platform, manifest);
    if (found) return found;
  }

  // 2b. `which opencu` / PATH binary -> resolve symlink to package root
  const binPath = findExecutableInPath("opencu", env, platform);
  if (binPath) {
    try {
      const resolved = realpathSync(binPath);
      // `<root>/bin/opencu` -> `<root>`
      const rootDir = resolve(dirname(resolved), "..");
      const found = inspectOpenCuRoot(rootDir, "system", platform);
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
    const found = inspectOpenCuRoot(dir, "system", platform);
    if (found) return found;
  }

  return null;
}

/**
 * Discovers the OpenCU runtime with priority:
 * 1. Herdr Pocket managed install (`~/.local/share/herdr-pocket/plugins/computer-use/opencu`)
 * 2. Existing local OpenCU (`%LOCALAPPDATA%\OpenCU\opencu.json`, `~/.local/share/opencu/opencu.json`, global `@z10/opencu` / `which opencu`)
 */
export function discoverOpenCuRuntime(deps?: ComputerUseRuntimeDeps): OpenCuInstallation {
  const platform = deps?.platform ?? process.platform;
  const env = deps?.env ?? process.env;
  const homeDir = deps?.homeDir ?? env.HOME ?? env.USERPROFILE ?? homedir();

  const managedDir = resolveManagedOpenCuDir({
    platform,
    env,
    homeDir,
    installDir: deps?.installDir,
  });
  const managed = inspectOpenCuRoot(managedDir, "managed", platform);
  if (managed) return managed;

  const system = discoverSystemOpenCu({ platform, env, homeDir });
  if (system) return system;

  return {
    installed: false,
    desktopReady: false,
    androidReady: false,
    source: "none",
  };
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
  },
): Promise<HttpRawResponse> {
  return new Promise((resolvePromise, reject) => {
    const redirectsLeft = opts.maxRedirects ?? 5;
    const run = (currentUrl: string, remaining: number) => {
      let parsed: URL;
      try {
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
            "User-Agent": `herdr-pocket-hostd/opencu-installer (${OPENCU_VERSION})`,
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
              run(nextUrl, remaining - 1);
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
    run(urlStr, redirectsLeft);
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
  const fetchJson = deps?.fetchJsonFn ?? fetchJsonWithTimeout;
  const encoded = encodeURIComponent(OPENCU_NPM_PACKAGE);
  const tarballUrls: string[] = [];
  let integrity: string | undefined;
  let shasum: string | undefined;
  const errors: string[] = [];

  for (const base of mirrors) {
    const metaUrl = `${base.replace(/\/+$/, "")}/${encoded}/${encodeURIComponent(version)}`;
    try {
      const meta = (await fetchJson(metaUrl, 15_000)) as {
        version?: string;
        dist?: { tarball?: string; integrity?: string; shasum?: string };
      };
      if (meta?.dist?.tarball) {
        tarballUrls.push(meta.dist.tarball);
        if (!integrity && typeof meta.dist.integrity === "string") integrity = meta.dist.integrity;
        if (!shasum && typeof meta.dist.shasum === "string") shasum = meta.dist.shasum;
      }
    } catch (err) {
      errors.push(`${base}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (tarballUrls.length === 0) {
    throw new Error(`无法从 npm 镜像获取 ${OPENCU_NPM_PACKAGE}@${version} 元数据：${errors.join("; ")}`);
  }

  return { tarballUrls, integrity, shasum, version };
}

async function extractTarGz(archivePath: string, destDir: string, execBin: RuntimeExecFn, stripComponents = 0): Promise<void> {
  mkdirSync(destDir, { recursive: true });
  const args = ["-xzf", archivePath, "-C", destDir, ...(stripComponents > 0 ? [`--strip-components=${stripComponents}`] : [])];
  const r = await execBin("tar", args, 120_000);
  if (r.code !== 0) {
    throw new Error(`解压 tar.gz 失败 (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
  }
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

/**
 * Installs or upgrades the pinned `Daily-AC/opencu` runtime on demand into the
 * managed Herdr Pocket directory with multi-threaded chunked Keep-Alive downloads,
 * mirror failover, SHA-256/integrity verification, verbatim LICENSE preservation,
 * macOS codesign verification (no quarantine xattr), cross-OS Android jar extraction,
 * and atomic stage-and-swap.
 */
export async function installOpenCuRuntime(
  opts?: {
    version?: string;
    force?: boolean;
    includeAndroid?: boolean;
  },
  deps?: ComputerUseRuntimeDeps,
): Promise<RpcResult<"cu.install">> {
  const version = (opts?.version?.trim() || OPENCU_VERSION).replace(/^v/i, "");
  const platform = deps?.platform ?? process.platform;
  const arch = deps?.arch ?? process.arch;
  const env = deps?.env ?? process.env;
  const homeDir = deps?.homeDir ?? env.HOME ?? env.USERPROFILE ?? homedir();
  const execBin = deps?.execBin ?? defaultRuntimeExec;
  const downloadFn = deps?.downloadFn ?? downloadWithResilience;
  const fetchText = deps?.fetchTextFn ?? fetchTextSafe;
  const includeAndroid = opts?.includeAndroid !== false;

  const targetDir = resolveManagedOpenCuDir({ platform, env, homeDir, installDir: deps?.installDir });
  mkdirSync(dirname(targetDir), { recursive: true });

  const existing = inspectOpenCuRoot(targetDir, "managed", platform);
  if (!opts?.force && existing?.installed && existing.version === version && (!includeAndroid || existing.androidReady)) {
    const receipt = readJsonFileSafe<{ sha256?: string; mirror?: string }>(join(targetDir, ".install-receipt.json"));
    return {
      ok: true,
      version,
      installPath: targetDir,
      source: "managed",
      ...(receipt?.sha256 ? { sha256: receipt.sha256 } : {}),
      ...(receipt?.mirror ? { mirror: receipt.mirror } : {}),
      androidReady: existing.androidReady,
      upstream: { ...OPENCU_UPSTREAM, version },
      note: `OpenCU v${version} 已就绪（已跳过重复下载）`,
    };
  }

  const workRoot = join(dirname(targetDir), `.opencu-stage-${process.pid}-${randomBytes(4).toString("hex")}`);
  const stageDir = join(workRoot, "root");
  const dlDir = join(workRoot, "dl");
  mkdirSync(stageDir, { recursive: true });
  mkdirSync(dlDir, { recursive: true });

  const notes: string[] = [];
  let primarySha256: string | undefined;
  let primaryMirror: string | undefined;

  try {
    const pinnedForVer = OPENCU_PINNED_SHA256[version] ?? {};
    const ghMirrors = deps?.githubMirrors ?? DEFAULT_GITHUB_RELEASE_MIRRORS;

    if (platform === "darwin" && arch === "arm64") {
      // macOS arm64: download `@z10/opencu@<version>` via npmmirror / registry.npmjs.org
      // (contains bin/opencu, src/, signed .build/OpenCU.app, AND .build/android/opencu-android.jar + launcher.mjs)
      const dist = await resolveNpmPackageDist(version, deps);
      const tgzPath = join(dlDir, `opencu-${version}.tgz`);
      const dl = await downloadFn({
        mirrors: dist.tarballUrls,
        destPath: tgzPath,
        expectedSha256: pinnedForVer["darwin-arm64"],
        expectedSha512: dist.integrity,
        expectedSha1: dist.shasum,
      });
      primarySha256 = dl.sha256;
      primaryMirror = dl.mirror;
      await extractTarGz(tgzPath, stageDir, execBin, 1);
      flattenSingleRootDirIfNeeded(stageDir);

      ensureExecutableBit(join(stageDir, "bin", "opencu"), platform);
      ensureExecutableBit(join(stageDir, ".build", "OpenCU.app", "Contents", "MacOS", "opencu-engine"), platform);

      // Verify macOS codesign if OpenCU.app is present (download was programmatic -> zero com.apple.quarantine xattr)
      const appPath = join(stageDir, ".build", "OpenCU.app");
      if (existsSync(appPath) && !deps?.skipCodesignVerify) {
        const cs = await execBin("codesign", ["--verify", "--deep", "--strict", appPath], 30_000);
        if (cs.code !== 0) {
          throw new Error(`OpenCU.app codesign 校验失败：${cs.stderr.trim() || cs.stdout.trim()}`);
        }
        notes.push("macOS OpenCU.app codesign --verify --deep --strict 通过（无 quarantine 标记）");
      }
    } else if (platform === "win32" && arch === "x64") {
      const assetName = "opencu-win-x64.zip";
      const urls = ghMirrors.map((b) => `${b.replace(/\/+$/, "")}/v${version}/${assetName}`);
      let expectedSha256 = pinnedForVer["win32-x64"];
      if (!expectedSha256) {
        for (const base of ghMirrors) {
          const sumTxt =
            (await fetchText(`${base.replace(/\/+$/, "")}/v${version}/${assetName}.sha256`)) ??
            (await fetchText(`${base.replace(/\/+$/, "")}/v${version}/SHA256SUMS`));
          if (sumTxt) {
            expectedSha256 = parseSha256FromChecksumText(sumTxt, assetName);
            if (expectedSha256) break;
          }
        }
      }
      const zipPath = join(dlDir, assetName);
      const dl = await downloadFn({
        mirrors: urls,
        destPath: zipPath,
        expectedSha256,
      });
      primarySha256 = dl.sha256;
      primaryMirror = dl.mirror;
      await extractZip(zipPath, stageDir, platform, execBin);
      flattenSingleRootDirIfNeeded(stageDir);
    } else if (platform === "linux" && arch === "x64") {
      const assetName = "opencu-linux-x64.tar.gz";
      const urls = ghMirrors.map((b) => `${b.replace(/\/+$/, "")}/v${version}/${assetName}`);
      let expectedSha256 = pinnedForVer["linux-x64"];
      if (!expectedSha256) {
        for (const base of ghMirrors) {
          const sumTxt =
            (await fetchText(`${base.replace(/\/+$/, "")}/v${version}/${assetName}.sha256`)) ??
            (await fetchText(`${base.replace(/\/+$/, "")}/v${version}/SHA256SUMS`));
          if (sumTxt) {
            expectedSha256 = parseSha256FromChecksumText(sumTxt, assetName);
            if (expectedSha256) break;
          }
        }
      }
      const tarPath = join(dlDir, assetName);
      const dl = await downloadFn({
        mirrors: urls,
        destPath: tarPath,
        expectedSha256,
      });
      primarySha256 = dl.sha256;
      primaryMirror = dl.mirror;
      await extractTarGz(tarPath, stageDir, execBin, 0);
      flattenSingleRootDirIfNeeded(stageDir);
      ensureExecutableBit(join(stageDir, "bin", "opencu"), platform);
      ensureExecutableBit(join(stageDir, ".build", "linux", "opencu-engine"), platform);
      ensureExecutableBit(join(stageDir, ".dependencies", "node", "bin", "node"), platform);
    } else {
      // Unsupported desktop arch (e.g. macOS x64 Intel): install Android-only bundle cleanly!
      if (!includeAndroid) {
        throw new Error(`当前平台 ${platform}/${arch} 不支持 OpenCU 桌面引擎；如需 Android ADB 模式请启用 includeAndroid。`);
      }
      notes.push(`当前平台 ${platform}/${arch} 仅安装 Android ADB 引擎组件`);
    }

    // Cross-OS Android support: ensure `.build/android/opencu-android.jar` + `native-android/launcher.mjs`
    // exist on macOS (arm64 & x64), Windows, and Linux hosts.
    const stageAndroidJar = join(stageDir, ".build", "android", "opencu-android.jar");
    const stageAndroidLauncher = join(stageDir, "native-android", "launcher.mjs");
    if (includeAndroid && (!existsSync(stageAndroidJar) || !existsSync(stageAndroidLauncher))) {
      const dist = await resolveNpmPackageDist(version, deps);
      const tgzPath = join(dlDir, `opencu-android-src-${version}.tgz`);
      const dl = await downloadFn({
        mirrors: dist.tarballUrls,
        destPath: tgzPath,
        expectedSha512: dist.integrity,
        expectedSha1: dist.shasum,
      });
      if (!primarySha256) primarySha256 = dl.sha256;
      if (!primaryMirror) primaryMirror = dl.mirror;
      const androidExtractDir = join(workRoot, "npm-android");
      await extractTarGz(tgzPath, androidExtractDir, execBin, 1);
      flattenSingleRootDirIfNeeded(androidExtractDir);

      const extractedJar = join(androidExtractDir, ".build", "android", "opencu-android.jar");
      const extractedLauncher = join(androidExtractDir, "native-android", "launcher.mjs");
      if (existsSync(extractedJar)) {
        mkdirSync(dirname(stageAndroidJar), { recursive: true });
        copyFileSync(extractedJar, stageAndroidJar);
      }
      if (existsSync(extractedLauncher)) {
        mkdirSync(dirname(stageAndroidLauncher), { recursive: true });
        copyFileSync(extractedLauncher, stageAndroidLauncher);
      }
      const extractedCompanion = join(androidExtractDir, ".build", "android", "opencu-companion.apk");
      if (existsSync(extractedCompanion)) {
        copyFileSync(extractedCompanion, join(stageDir, ".build", "android", "opencu-companion.apk"));
      }
      if (!existsSync(join(stageDir, "LICENSE")) && existsSync(join(androidExtractDir, "LICENSE"))) {
        copyFileSync(join(androidExtractDir, "LICENSE"), join(stageDir, "LICENSE"));
      }
      if (!existsSync(join(stageDir, "package.json")) && existsSync(join(androidExtractDir, "package.json"))) {
        copyFileSync(join(androidExtractDir, "package.json"), join(stageDir, "package.json"));
      }
    }

    // Mandatory MIT compliance check: verbatim LICENSE must be preserved in install directory.
    if (!existsSync(join(stageDir, "LICENSE"))) {
      throw new Error("安装包缺少上游 Daily-AC/opencu 的 LICENSE 文件，已中止安装以遵守 MIT 许可要求。");
    }

    const androidReady = existsSync(stageAndroidJar) && existsSync(stageAndroidLauncher);
    writeFileSync(join(stageDir, ".engine-version"), `${version}\n`, "utf8");
    writeFileSync(
      join(stageDir, ".install-receipt.json"),
      JSON.stringify(
        {
          version,
          sha256: primarySha256,
          mirror: primaryMirror,
          androidReady,
          installedAt: Date.now(),
          upstream: { ...OPENCU_UPSTREAM, version },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    // Atomic stage-and-swap with rollback
    const backupDir = `${targetDir}.bak-${process.pid}-${Date.now()}`;
    const hadOld = existsSync(targetDir);
    if (hadOld) {
      renameSync(targetDir, backupDir);
    }
    try {
      renameSync(stageDir, targetDir);
      if (hadOld) {
        rmSync(backupDir, { recursive: true, force: true });
      }
    } catch (swapErr) {
      if (hadOld && existsSync(backupDir) && !existsSync(targetDir)) {
        try {
          renameSync(backupDir, targetDir);
        } catch {
          // rollback best effort
        }
      }
      throw swapErr;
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
    const sess = detectPortalSession(deps?.captureDeps ?? { platform, env: deps?.env });
    if (sess.sessionType.startsWith("wayland")) {
      hostSupported = false;
      hostNote = `检测到 Linux ${sess.desktopEnv || "Wayland"} 会话；OpenCU 仅支持原生 X11（拒绝 Wayland/XWayland）。`;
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
  const install = discoverOpenCuRuntime(deps);
  const target = opts?.target?.trim() || "host";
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
    const sess = detectPortalSession(deps?.captureDeps ?? { platform, env });
    if (arch !== "x64") {
      checks.push({
        id: "os_arch",
        label: "系统与架构",
        status: target.startsWith("android:") ? "ok" : "error",
        detail: `Linux ${arch} 暂不支持 OpenCU 桌面引擎（仅 x64 X11）`,
      });
    } else if (sess.sessionType.startsWith("wayland")) {
      checks.push({
        id: "linux_display",
        label: "Linux 显示会话",
        status: target.startsWith("android:") ? "warn" : "error",
        detail: `检测到 Wayland / XWayland (${sess.desktopEnv || "Wayland"})；OpenCU 拒绝 Wayland/XWayland，仅支持原生 X11`,
        fix: "请切换至 X11 会话或使用独立 Xvnc DISPLAY（例如 DISPLAY=:99）",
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
      const hasAtSpi = Boolean(env.AT_SPI_BUS || env.DBUS_SESSION_BUS_ADDRESS || env.GNOME_ACCESSIBILITY === "1");
      checks.push({
        id: "linux_atspi",
        label: "AT-SPI2 无障碍总线",
        status: hasAtSpi ? "ok" : "warn",
        detail: hasAtSpi
          ? "已检测到 D-Bus / AT-SPI2 会话环境"
          : "未检测到 GNOME_ACCESSIBILITY=1 或会话 D-Bus，部分桌面控件可能不可见",
        ...(hasAtSpi ? {} : { fix: "启动应用前导出 GNOME_ACCESSIBILITY=1 并确保 at-spi2-core 已安装" }),
      });
    }
  }

  // 3. Installation & MIT LICENSE check
  if (install.installed) {
    const modeParts = [
      install.desktopReady ? "桌面引擎就绪" : "桌面引擎未就绪",
      install.androidReady ? "Android ADB 引擎就绪" : "Android JAR 未安装",
    ].join(" · ");
    checks.push({
      id: "runtime_installed",
      label: "OpenCU 运行时",
      status: install.desktopReady || (target.startsWith("android:") && install.androidReady) ? "ok" : "warn",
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
      const outText = `${doc.stdout}\n${doc.stderr}`.trim();
      const permDenied = /denied|not granted|missing|accessibility.*false|screen.*false/i.test(outText);
      checks.push({
        id: "macos_permissions",
        label: "macOS 辅助功能与录屏权限",
        status: doc.code === 0 && !permDenied ? "ok" : "warn",
        detail:
          doc.code === 0 && !permDenied
            ? "OpenCU 引擎自检通过（辅助功能与录屏权限已就绪）"
            : outText.slice(0, 220) || "需要在「系统设置 › 隐私与安全性」中为 OpenCU.app 授予辅助功能与录屏权限",
        ...(doc.code === 0 && !permDenied ? {} : { fix: `运行 ${join(install.installPath, "bin", "opencu")} setup 完成授权` }),
      });
    }
  } else if (platform === "win32" && install.desktopReady && install.installPath) {
    const setupScript = join(install.installPath, "scripts", "agent-desktop", "setup.ps1");
    const hostExe = join(install.installPath, ".build", "win", "OpenCU.AgentDesktop.exe");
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
        : { fix: `以管理员身份运行 "${join(install.installPath, "bin", "opencu.cmd")}" setup agent-desktop` }),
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

  // 6. Explicit upstream attribution check
  checks.push({
    id: "upstream_attribution",
    label: "上游开源项目声明",
    status: "ok",
    detail: `Powered by ${OPENCU_UPSTREAM.name} (v${OPENCU_UPSTREAM.version}, ${OPENCU_UPSTREAM.license}) · ${OPENCU_UPSTREAM.repoUrl}`,
  });

  const hasError = checks.some((c) => c.status === "error");
  return {
    ok: !hasError,
    enabled,
    installed: install.installed,
    platform: target.startsWith("android:") ? "android" : hostCaps.platform,
    arch,
    upstream: { ...OPENCU_UPSTREAM, version: install.version || OPENCU_VERSION },
    checks,
  };
}
