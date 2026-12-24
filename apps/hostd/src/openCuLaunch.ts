/**
 * Pure-Swift / manifest launch resolution, strict stable semver utilities,
 * upstream host pinning, symlink rejection, `.verification.json` parsing,
 * and staged `--doctor` smoke checks for `Daily-AC/opencu` (MIT).
 */

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ComputerUseRuntimeMode } from "@herdr-pocket/protocol";

/** First upstream Daily-AC/opencu release supporting native pure-Swift `opencu-engine mcp` on macOS arm64. */
export const OPENCU_PURE_SWIFT_MIN_VERSION = "0.9.3";
/** Timeout for staged `opencu-engine --doctor` smoke verification prior to atomic swap (10 seconds). */
export const OPENCU_STAGED_SMOKE_TIMEOUT_MS = 10_000;
/** Maximum accepted numeric semver component to guard against malformed tags. */
const OPENCU_MAX_SEMVER_PART = 999_999;
/** Required hex length for SHA-256 digests. */
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
/** Strict stable X.Y.Z semver matcher (optional leading v; rejects prerelease/build suffixes). */
const STRICT_STABLE_SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export const OPENCU_ALLOWED_METADATA_HOSTS: ReadonlySet<string> = new Set([
  "api.github.com",
  "github.com",
  "registry.npmjs.org",
  "registry.npmmirror.com",
]);

export const OPENCU_ALLOWED_RELEASE_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "ghfast.top",
  "gh-proxy.com",
  "registry.npmjs.org",
  "registry.npmmirror.com",
  "cdn.npmmirror.com",
]);

export function parseStrictStableSemver(raw: string): readonly [number, number, number] | null {
  const m = STRICT_STABLE_SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3])] as const;
  if (parts.some((n) => !Number.isSafeInteger(n) || n > OPENCU_MAX_SEMVER_PART)) return null;
  return parts;
}

export function normalizeStrictStableSemver(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const parsed = parseStrictStableSemver(raw);
  return parsed ? `${parsed[0]}.${parsed[1]}.${parsed[2]}` : null;
}

export function compareOpenCuVersions(a: string, b: string): number {
  const pa = parseStrictStableSemver(a);
  const pb = parseStrictStableSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i]! !== pb[i]!) return pa[i]! > pb[i]! ? 1 : -1;
  }
  return 0;
}

export function isLoopbackOriginUrl(urlStr: string): boolean {
  try {
    const h = new URL(urlStr).hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  } catch {
    return false;
  }
}

export function assertAllowedUpstreamUrl(
  urlStr: string,
  opts?: { allowLoopback?: boolean; allowedHosts?: ReadonlySet<string> },
): URL {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error(`UNTRUSTED_UPSTREAM_URL: invalid URL "${urlStr}"`);
  }
  const host = parsed.hostname.toLowerCase();
  if (opts?.allowLoopback && (parsed.protocol === "http:" || parsed.protocol === "https:") && isLoopbackOriginUrl(urlStr)) {
    return parsed;
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`UNTRUSTED_UPSTREAM_URL: non-HTTPS upstream URL rejected (${parsed.protocol}//${host})`);
  }
  const allow = opts?.allowedHosts ?? OPENCU_ALLOWED_METADATA_HOSTS;
  if (!allow.has(host)) {
    throw new Error(`UNTRUSTED_UPSTREAM_URL: host "${host}" is not in official OpenCU allowlist`);
  }
  return parsed;
}

export function assertNoSymlinkPath(pathToCheck: string): void {
  if (!existsSync(pathToCheck)) return;
  if (lstatSync(pathToCheck).isSymbolicLink()) {
    throw new Error(`SYMLINK_REJECTED: refusing to operate on symbolic link path (${pathToCheck})`);
  }
}

export interface OpenCuVerificationDigest {
  archiveSha256?: string;
  engineSha256?: string;
}

export function parseVerificationJson(text: string): OpenCuVerificationDigest | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rawArchive = typeof parsed.archive_sha256 === "string" ? parsed.archive_sha256.trim().toLowerCase() : undefined;
    const rawEngine = typeof parsed.engine_sha256 === "string" ? parsed.engine_sha256.trim().toLowerCase() : undefined;
    const archiveSha256 = rawArchive && SHA256_HEX_RE.test(rawArchive) ? rawArchive : undefined;
    const engineSha256 = rawEngine && SHA256_HEX_RE.test(rawEngine) ? rawEngine : undefined;
    if (!archiveSha256 && !engineSha256) return null;
    return { ...(archiveSha256 ? { archiveSha256 } : {}), ...(engineSha256 ? { engineSha256 } : {}) };
  } catch {
    return null;
  }
}

export interface OpenCuRootManifestMetadata {
  version?: string;
  runtime?: string;
  entrypoint?: string;
  engineExecutableRel?: string;
  engineSha256?: string;
}

function readJsonRecordSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function readOpenCuManifestMetadata(rootDir: string): OpenCuRootManifestMetadata {
  const manifest = readJsonRecordSafe(join(rootDir, "manifest.json"));
  const engineManifest = readJsonRecordSafe(join(rootDir, ".build", "engine-manifest.json"));
  const engineObj =
    manifest?.engine && typeof manifest.engine === "object" && !Array.isArray(manifest.engine)
      ? (manifest.engine as Record<string, unknown>)
      : null;

  const version =
    (typeof manifest?.version === "string" && manifest.version.trim()) ||
    (typeof engineManifest?.version === "string" && engineManifest.version.trim()) ||
    undefined;
  const runtime = typeof manifest?.runtime === "string" ? manifest.runtime.trim().toLowerCase() : undefined;
  const entrypoint = typeof manifest?.entrypoint === "string" ? manifest.entrypoint.trim() : undefined;
  const engineExecutableRel =
    (typeof engineObj?.executable === "string" && engineObj.executable.trim()) ||
    (typeof engineManifest?.executable === "string" && engineManifest.executable.trim()) ||
    undefined;
  const rawEngineSha =
    typeof engineManifest?.executable_sha256 === "string" ? engineManifest.executable_sha256.trim().toLowerCase() : undefined;
  const engineSha256 = rawEngineSha && SHA256_HEX_RE.test(rawEngineSha) ? rawEngineSha : undefined;

  return {
    ...(version ? { version } : {}),
    ...(runtime ? { runtime } : {}),
    ...(entrypoint ? { entrypoint } : {}),
    ...(engineExecutableRel ? { engineExecutableRel } : {}),
    ...(engineSha256 ? { engineSha256 } : {}),
  };
}

export function resolveContainedRootPath(rootDir: string, relPath: string): string | null {
  const trimmed = relPath.trim();
  if (!trimmed || isAbsolute(trimmed)) return null;
  const rootAbs = resolve(rootDir);
  const candidate = resolve(rootAbs, trimmed);
  const rel = relative(rootAbs, candidate);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return candidate;
}

export interface OpenCuLaunchResolutionInput {
  rootDir: string;
  platform: NodeJS.Platform;
  arch?: string;
  version: string;
  env?: NodeJS.ProcessEnv;
  launchEnv?: NodeJS.ProcessEnv;
  checkExec: boolean;
  pkgName?: string;
  hasServer: boolean;
  serverScript: string;
  nodeExecutable: string;
  defaultEnginePath: string;
  manifestMeta: OpenCuRootManifestMetadata;
  manifestOverride?: { version?: string; mcp?: { command?: string; args?: string[] } };
  isRuntimeFile: (path: string, executable?: boolean) => boolean;
  resolveManifestArg: (rootDir: string, arg: string) => string;
  findExecutableInPath: (name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  depsReadyForNode: boolean;
}

export interface OpenCuLaunchResolutionResult {
  desktopReady: boolean;
  hasEngine: boolean;
  enginePath: string;
  mcpCommand?: string;
  mcpArgs?: string[];
  runtimeMode?: ComputerUseRuntimeMode;
}

export function resolveOpenCuLaunchStrategy(input: OpenCuLaunchResolutionInput): OpenCuLaunchResolutionResult {
  const manifestEnginePath = input.manifestMeta.engineExecutableRel
    ? resolveContainedRootPath(input.rootDir, input.manifestMeta.engineExecutableRel)
    : null;
  const enginePath =
    manifestEnginePath && input.isRuntimeFile(manifestEnginePath, input.checkExec)
      ? manifestEnginePath
      : input.defaultEnginePath;
  const hasEngine = input.isRuntimeFile(enginePath, input.checkExec);

  const effectiveEnv = input.launchEnv ?? input.env;
  const forceNode = effectiveEnv?.OPENCU_USE_NODE === "1";
  const isMacArm64Capable = input.platform === "darwin" && (input.arch === undefined || input.arch === "arm64");
  const isPureSwiftDeclared = input.manifestMeta.runtime === "pure-swift";
  const versionSupportsPureSwift = compareOpenCuVersions(input.version, OPENCU_PURE_SWIFT_MIN_VERSION) >= 0;

  let mcpCommand: string | undefined;
  let mcpArgs: string[] | undefined;
  let hasManifestMcp = false;
  let runtimeMode: ComputerUseRuntimeMode | undefined;

  if (input.manifestOverride?.mcp?.command?.trim()) {
    const cmdRaw = input.manifestOverride.mcp.command.trim();
    if (isAbsolute(cmdRaw)) {
      if (existsSync(cmdRaw)) {
        mcpCommand = cmdRaw;
        hasManifestMcp = true;
      }
    } else if (/[\\/]/.test(cmdRaw)) {
      const resolvedCmd = resolve(input.rootDir, cmdRaw);
      if (existsSync(resolvedCmd)) {
        mcpCommand = resolvedCmd;
        hasManifestMcp = true;
      }
    } else {
      const localCmd = join(input.rootDir, cmdRaw);
      mcpCommand = existsSync(localCmd) ? localCmd : cmdRaw;
      hasManifestMcp = true;
    }
    if (hasManifestMcp) {
      mcpArgs = Array.isArray(input.manifestOverride.mcp.args)
        ? input.manifestOverride.mcp.args.map((a) => input.resolveManifestArg(input.rootDir, String(a)))
        : [];
      const usesNode =
        /(?:^|[\\/])node(?:\.exe)?$/i.test(mcpCommand!) || mcpArgs.some((a) => /(?:^|[\\/])server\.mjs$/i.test(a));
      runtimeMode = usesNode ? "node" : "native";
    }
  } else if (isMacArm64Capable && hasEngine && !forceNode && (isPureSwiftDeclared || versionSupportsPureSwift)) {
    mcpCommand = enginePath;
    mcpArgs = ["mcp"];
    runtimeMode = "pure-swift";
  } else if (input.hasServer && hasEngine) {
    mcpCommand = input.nodeExecutable;
    mcpArgs = [input.serverScript];
    runtimeMode = "node";
  }

  const isPureSwiftLaunch = runtimeMode === "pure-swift";
  const depsReady = isPureSwiftLaunch ? true : input.hasServer ? input.depsReadyForNode : hasManifestMcp;
  const externalProvider =
    hasManifestMcp &&
    !input.hasServer &&
    input.pkgName !== "@z10/opencu" &&
    ![mcpCommand, ...(mcpArgs ?? [])].some((arg) => arg && /(?:^|[\\/])server\.mjs$/i.test(arg));

  const commandPath =
    mcpCommand && input.launchEnv && !isAbsolute(mcpCommand)
      ? input.findExecutableInPath(mcpCommand, input.launchEnv, input.platform)
      : mcpCommand;
  const commandRunnable = Boolean(commandPath && (!input.launchEnv || input.isRuntimeFile(commandPath, input.checkExec)));
  const desktopReady = Boolean(
    commandRunnable && depsReady && (isPureSwiftLaunch || externalProvider || (input.hasServer && hasEngine)),
  );

  return {
    desktopReady,
    hasEngine,
    enginePath,
    ...(desktopReady && mcpCommand ? { mcpCommand, mcpArgs } : {}),
    ...(desktopReady && runtimeMode ? { runtimeMode } : {}),
  };
}

export interface StagedSmokeExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export async function runStagedOpenCuSmokeCheck(opts: {
  enginePath: string;
  execBin: (
    cmd: string,
    args: string[],
    timeoutMs?: number,
    env?: NodeJS.ProcessEnv,
    cwd?: string,
  ) => Promise<StagedSmokeExecResult>;
  env: NodeJS.ProcessEnv;
  parseDoctorJson: (stdout: string) => Record<string, unknown> | null;
}): Promise<{ ok: true; reportedVersion?: string }> {
  const res = await opts.execBin(opts.enginePath, ["--doctor"], OPENCU_STAGED_SMOKE_TIMEOUT_MS, opts.env);
  if (res.code !== 0) {
    throw new Error(
      `STAGED_SMOKE_CHECK_FAILED: opencu-engine --doctor exited with ${res.code}: ${(res.stderr || res.stdout).trim().slice(0, 240)}`,
    );
  }
  const parsed = opts.parseDoctorJson(res.stdout);
  if (!parsed) {
    throw new Error("STAGED_SMOKE_CHECK_FAILED: opencu-engine --doctor returned non-JSON output");
  }
  if (typeof parsed.error === "string" && parsed.error.trim()) {
    throw new Error(`STAGED_SMOKE_CHECK_FAILED: ${parsed.error.trim()}`);
  }
  if (typeof parsed.engine === "string" && parsed.engine.trim() && parsed.engine.trim().toLowerCase() !== "opencu") {
    throw new Error(`STAGED_SMOKE_CHECK_FAILED: unexpected engine identifier "${parsed.engine}"`);
  }
  const reportedVersion =
    typeof parsed.version === "string" ? normalizeStrictStableSemver(parsed.version) ?? undefined : undefined;
  return { ok: true, ...(reportedVersion ? { reportedVersion } : {}) };
}
