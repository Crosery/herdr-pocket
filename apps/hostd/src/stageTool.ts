// Guarded fleet installs must not run `hc update` or `uniflo update`: both can restart
// the user's daemon. Stage a verified binary on the destination volume for its next start.
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  existsSync,
  linkSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { compareVersions, isReleaseEligibleForChannel, type ToolUpdateItemResult } from "@herdr-pocket/protocol";
import { extractTarGz, isValidReleaseVersion, sourcesFor, sumFor } from "@herdr-pocket/update";
import type { StageId, ToolUpdateDeps } from "./toolUpdateContract.ts";
export type { StageId } from "./toolUpdateContract.ts";
import { releasesUrl, UNIFLO_CHECK_MS, UPSTREAM_REQUEST_MS } from "./upstream.ts";

const VERSION_TIMEOUT_MS = 6_000;
const INSTALL_TIMEOUT_MS = 60_000;
const DIAGNOSTIC_SNIPPET_MAX_CHARS = 160;
const UNIFLO_RELEASES = "https://github.com/Crosery/uniflo/releases";
const BUNDLE_EXECUTABLE = "Contents/MacOS/herdr-core";
const HERDR_BUNDLE = "Herdr Core.app";
type Run = NonNullable<ToolUpdateDeps["runCmd"]>;
interface Options {
  deps: ToolUpdateDeps;
  id: StageId;
  bin: string;
  run: Run;
  fetchText: NonNullable<ToolUpdateDeps["fetchText"]>;
  canCommit: () => boolean;
}
export function secureUrl(url: string): string {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.username || u.password) throw new Error("只支持 HTTPS 更新源");
  return u.href;
}
export function hcReleaseBaseUrls(env: NodeJS.ProcessEnv = process.env): string[] {
  const rawList = [
    releasesUrl(env),
    ...(env.HERDR_RELEASES_FALLBACK_URLS ?? "")
      .split(/[\s,]+/)
      .map((s) => s.trim().replace(/\/+$/, ""))
      .filter(Boolean),
  ];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawList) {
    const validated = secureUrl(raw).replace(/\/+$/, "");
    if (!seen.has(validated)) {
      seen.add(validated);
      out.push(validated);
    }
  }
  return out;
}
export function sanitizeInstallerDiagnostics(stderr?: string, stdout?: string, home?: string): string {
  const raw = (stderr && stderr.trim() ? stderr : stdout) ?? "";
  if (!raw.trim()) return "";
  let cleaned = raw
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ");
  if (home && home.length >= 3) {
    cleaned = cleaned.split(home).join("~");
  }
  cleaned = cleaned
    .replace(/\/(?:Users|home)\/[^/\s:"']+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s:"']+/g, "~")
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1***@")
    .replace(/\b(Bearer\s+)\S+/gi, "$1***")
    .replace(/\b((?:token|secret|password|apikey|api_key|authorization)\s*[:=]\s*)\S+/gi, "$1***");
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  const errorLine = [...lines]
    .reverse()
    .find((line) => /error|fail|denied|unset|codesign|ditto|lock|permission|not found|invalid|corrupt|quarantine|cannot|unable/i.test(line));
  const picked = errorLine ?? lines[lines.length - 1]!;
  return picked.length > DIAGNOSTIC_SNIPPET_MAX_CHARS
    ? `${picked.slice(0, DIAGNOSTIC_SNIPPET_MAX_CHARS - 1)}…`
    : picked;
}
export async function downloadVerified(
  deps: ToolUpdateDeps,
  urlOrMirrors: string | readonly string[],
  file: string,
  digest: string,
) {
  if (!/^[a-f0-9]{64}$/i.test(digest)) throw new Error("更新包缺少 SHA-256 校验");
  const download = deps.download ?? (await import("./computerUseRuntime.ts")).downloadWithResilience;
  const inputUrls = typeof urlOrMirrors === "string" ? [urlOrMirrors] : [...urlOrMirrors];
  const mirrors: string[] = [];
  const seen = new Set<string>();
  for (const candidate of inputUrls) {
    for (const expanded of sourcesFor(secureUrl(candidate))) {
      if (expanded.startsWith("https://") && !seen.has(expanded)) {
        seen.add(expanded);
        mirrors.push(expanded);
      }
    }
  }
  await download({
    mirrors,
    destPath: file,
    expectedSha256: digest,
    requireChecksum: true,
  });
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  if (hash.digest("hex") !== digest.toLowerCase()) throw new Error("更新包 SHA-256 校验不匹配");
}
function identity(path: string): string {
  const stat = statSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error("非常规安装或多重硬链接，请手动更新");
  return [realpathSync(path), stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join("|");
}
function installedVersion(raw: string | undefined): string {
  return (
    raw
      ?.trim()
      .replace(/^(hc|herdr-core|uniflo)\s+/i, "")
      .replace(/^v/, "")
      .split(/\s+/)[0] ?? ""
  );
}
export async function binaryVersion(run: Run, bin: string, id: StageId): Promise<string> {
  const r = await run(bin, ["--version"], VERSION_TIMEOUT_MS);
  const raw = r.stdout.trim() || r.stderr.trim();
  const version = installedVersion(raw);
  const prefix = id === "hc" ? /^(?:hc|herdr-core)\s+/i : /^uniflo\s+/i;
  if (r.code !== 0 || !prefix.test(raw) || !isValidReleaseVersion(version))
    throw new Error(`${id} 无法确认磁盘版本`);
  return version;
}
export async function verifySignature(run: Run, current: string, candidate: string, core = true) {
  // Match the current signed application's requirement without embedding signing IDs.
  const read = await run("/usr/bin/codesign", ["-d", "-r-", current], VERSION_TIMEOUT_MS);
  const requirement = /^designated => (.+)$/m.exec(`${read.stderr}\n${read.stdout}`)?.[1];
  if (
    read.code !== 0 ||
    !requirement?.includes(core ? 'identifier "dev.herdr.core"' : 'identifier "') ||
    !requirement.includes("anchor apple")
  )
    throw new Error("无法确认原程序签名");
  const valid = await run(
    "/usr/bin/codesign",
    ["--verify", "--strict", "-R", `=${requirement}`, candidate],
    VERSION_TIMEOUT_MS,
  );
  if (valid.code !== 0) throw new Error("候选程序签名不匹配");
}
function unifloRecord(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform) {
  const base = env.UNIFLO_HOME || home;
  const dir =
    platform === "darwin"
      ? join(base, "Library/Application Support")
      : platform === "win32"
      ? env.APPDATA || join(base, "AppData/Roaming")
      : env.XDG_CONFIG_HOME || join(base, ".config");
  return join(env.UNIFLO_CONFIG_DIR || join(dir, "uniflo"), "install.json");
}

export type UnifloInstallCheck =
  | { ok: true; file: string; source: string; target: string; metadata: Record<string, unknown> }
  | { ok: false; reason: "unsupported" | "missing_record" | "mismatch"; message: string };

/** Single-source-of-truth standalone binary install check matching `stageTool` invariants. */
export function checkUnifloStandaloneInstall(opts: {
  bin: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  arch?: string;
}): UnifloInstallCheck {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : undefined;
  if (!cpu || !["linux", "darwin", "win32"].includes(platform)) {
    return { ok: false, reason: "unsupported", message: `该 ${platform}-${arch} 安装不支持安全暂存 uniflo，请在电脑上手动更新` };
  }
  const target =
    cpu +
    (platform === "darwin" ? "-apple-darwin" : platform === "linux" ? "-unknown-linux-musl" : "-pc-windows-msvc");
  const file = unifloRecord(env, home, platform);
  if (!existsSync(file) || !lstatSync(file).isFile()) {
    return { ok: false, reason: "missing_record", message: "uniflo 未登记独立安装包，请使用原包管理器更新" };
  }
  if (!isAbsolute(opts.bin) || !existsSync(opts.bin)) {
    return { ok: false, reason: "mismatch", message: "未确认 uniflo 安装位置" };
  }
  let source = "";
  let metadata: Record<string, unknown> | null = null;
  try {
    source = readFileSync(file, "utf8");
    metadata = JSON.parse(source) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "mismatch", message: "uniflo 安装记录无法解析，请使用原包管理器更新" };
  }
  let dest: string;
  try {
    dest = realpathSync(opts.bin);
  } catch {
    return { ok: false, reason: "mismatch", message: "未确认 uniflo 安装位置" };
  }
  if (
    metadata?.method !== "binary" ||
    (metadata.target && metadata.target !== target) ||
    typeof metadata.path !== "string" ||
    !isAbsolute(metadata.path) ||
    !existsSync(metadata.path) ||
    realpathSync(metadata.path) !== dest ||
    basename(dest) !== (platform === "win32" ? "uniflo.exe" : "uniflo")
  ) {
    return { ok: false, reason: "mismatch", message: "uniflo 安装记录不匹配，请使用原包管理器更新" };
  }
  return { ok: true, file, source, target, metadata };
}
export function shouldSkipUnifloAutoUpdate(opts: {
  bin: string;
  deps: Pick<ToolUpdateDeps, "env" | "home" | "platform" | "arch" | "getTools" | "log">;
  noted: Set<string>;
  includeMismatch: boolean;
}): ToolUpdateItemResult | null {
  const check = checkUnifloStandaloneInstall({
    bin: opts.bin,
    env: opts.deps.env,
    home: opts.deps.home,
    platform: opts.deps.platform,
    arch: opts.deps.arch,
  });
  if (check.ok) return null;
  if (check.reason !== "missing_record" && !(opts.includeMismatch && check.reason === "mismatch")) return null;
  const curVer = opts.deps.getTools().uniflo;
  const message = `uniflo 由外部包管理器管理（${check.message}），已跳过自动更新`;
  if (!opts.noted.has(opts.bin)) {
    opts.noted.add(opts.bin);
    opts.deps.log?.(`tool update uniflo: skipped automatic update (${check.message})`);
  }
  return { id: "uniflo", ok: true, status: "up_to_date", fromVersion: curVer, toVersion: curVer, message };
}

const EXTERNAL_PKG_MGR_RULES: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: "Homebrew", re: /(?:^|\/)(?:opt\/homebrew|usr\/local\/(?:Cellar|Homebrew)|home\/linuxbrew\/\.linuxbrew|\.linuxbrew\/Cellar|Cellar\/[^/]+\/)/i },
  { label: "Nix", re: /^\/nix\/store\// },
  { label: "Snap/Flatpak", re: /^\/(?:snap|var\/lib\/flatpak)\// },
  { label: "系统包管理器", re: /^\/usr\/s?bin\// },
  { label: "Cargo", re: /(?:^|\/)\.cargo\/bin\//i },
  { label: "npm/pnpm", re: /(?:^|\/)node_modules\//i },
  { label: "Scoop", re: /(?:^|\/)scoop\/(?:apps|shims)\//i },
  { label: "Chocolatey", re: /(?:^|\/)ProgramData\/chocolatey\//i },
];

const EXTERNAL_PKG_MGR_OUTPUT_RE = /homebrew|brew\s+upgrade|externally\s+managed|managed\s+by\s+(?:homebrew|brew|nix|apt|pacman|dnf|yum|cargo|npm|scoop|choco|winget|a\s+package\s+manager)|package\s+manager|包管理器/i;

/** Detects whether a CLI binary path (or its symlink target) belongs to an external package manager. */
export function detectExternalPackageManagerForBinary(bin: string): string | null {
  const candidates: string[] = [];
  if (bin) candidates.push(bin);
  if (isAbsolute(bin) && existsSync(bin)) {
    try {
      const real = realpathSync(bin);
      if (real && real !== bin) candidates.push(real);
    } catch {
      // Ignore realpath failure and evaluate raw path only.
    }
  }
  for (const raw of candidates) {
    const normalized = raw.replace(/\\/g, "/");
    for (const rule of EXTERNAL_PKG_MGR_RULES) {
      if (rule.re.test(normalized)) return rule.label;
    }
  }
  return null;
}

/** Skips automatic `herdr update` when `herdr` is installed via Homebrew or another external package manager. */
export function shouldSkipHerdrAutoUpdate(opts: {
  bin: string;
  deps: Pick<ToolUpdateDeps, "getTools" | "log">;
  noted: Set<string>;
  outputHint?: string;
}): ToolUpdateItemResult | null {
  const mgr = detectExternalPackageManagerForBinary(opts.bin) ??
    (opts.outputHint && EXTERNAL_PKG_MGR_OUTPUT_RE.test(opts.outputHint) ? "外部包管理器" : null) ??
    (opts.noted.has(opts.bin) ? "外部包管理器" : null);
  if (!mgr) return null;
  const curVer = opts.deps.getTools().herdr;
  const reason = `herdr 由 ${mgr} 管理，请使用对应包管理器更新`;
  const message = `Herdr 终端由外部包管理器管理（${reason}），已跳过自动更新`;
  if (!opts.noted.has(opts.bin)) {
    opts.noted.add(opts.bin);
    opts.deps.log?.(`tool update herdr: skipped automatic update (${reason})`);
  }
  return { id: "herdr", ok: true, status: "up_to_date", fromVersion: curVer, toVersion: curVer, message };
}

function updateRecord(file: string, source: string, version: string, target: string) {
  const temp = `${file}.${randomUUID()}`;
  try {
    if (readFileSync(file, "utf8") !== source) throw new Error("uniflo 安装记录已变化");
    writeFileSync(temp, JSON.stringify({ ...JSON.parse(source), version, target }, null, 2) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export async function stageTool({ deps, id, bin, run, fetchText, canCommit }: Options): Promise<ToolUpdateItemResult> {
  const env = deps.env ?? process.env,
    home = deps.home ?? homedir();
  const platform = deps.platform ?? process.platform,
    arch = deps.arch ?? process.arch;
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : undefined;
  if (
    !cpu ||
    !["linux", "darwin", "win32"].includes(platform) ||
    (platform === "win32" && (arch !== "x64" || id === "hc"))
  ) {
    throw new Error(`该 ${platform}-${arch} 安装不支持安全暂存 ${id}，请在电脑上手动更新`);
  }
  if (!isAbsolute(bin) || !existsSync(bin)) throw new Error(`未确认 ${id} 安装位置`);
  const dest = realpathSync(bin),
    proof = identity(bin);
  const installed = await binaryVersion(run, bin, id);
  let fromVersion = installed;
  let version: string, digest: string, member: string;
  let downloadUrls: string[] = [];
  let record: { file: string; source: string; target: string } | undefined;
  let bundle: { current: string; entry: string } | undefined;
  if (id === "hc") {
    const dir = env.HC_INSTALL_DIR || join(home, ".local/bin");
    const entry = join(dir, "herdr-core");
    if (realpathSync(entry) !== dest) throw new Error("hc 由其他安装器管理，请手动更新");
    const app = join(home, ".local/share/herdr-core/current");
    if (
      platform === "darwin" &&
      existsSync(join(app, BUNDLE_EXECUTABLE)) &&
      realpathSync(join(app, BUNDLE_EXECUTABLE)) === dest
    ) {
      bundle = { current: app, entry };
    } else if (join(realpathSync(dir), "herdr-core") !== dest || platform === "darwin") {
      throw new Error("无法验证 hc 安装布局，已保持原状");
    }
    const hello = await deps.hc?.hello();
    fromVersion = installedVersion(hello?.version);
    if (!Number.isSafeInteger(hello?.generation) || !isValidReleaseVersion(fromVersion))
      throw new Error("无法确认 hc 运行版本和协议代次");
    const releaseBases = hcReleaseBaseUrls(env);
    let manifest: { generation?: unknown; version?: unknown; targets?: Record<string, { url?: string; sha256?: string; mirrors?: unknown }> } | undefined;
    let selectedBase = releaseBases[0]!;
    let lastManifestErr: unknown;
    for (const base of releaseBases) {
      try {
        manifest = JSON.parse(await fetchText(secureUrl(`${base}/core/latest.json`), UPSTREAM_REQUEST_MS));
        selectedBase = base;
        break;
      } catch (err) {
        lastManifestErr = err;
        deps.log?.(`tool update hc: manifest source failed (${base}), trying fallback`);
      }
    }
    if (!manifest) throw lastManifestErr ?? new Error("无法读取 hc 更新清单");
    if (manifest?.generation !== hello!.generation) throw new Error("hc 协议代次不匹配");
    version = typeof manifest?.version === "string" ? manifest.version : "";
    const item = manifest?.targets?.[`${platform === "darwin" ? "macos" : platform}-${cpu}`];
    if (!item?.url) throw new Error("hc 缺少对应平台的更新包");
    digest = item.sha256 ?? "";
    const primaryUrl = secureUrl(item.url);
    const extraMirrors: string[] = [];
    if (Array.isArray(item.mirrors)) {
      for (const m of item.mirrors) {
        if (typeof m === "string" && m.trim()) {
          try {
            extraMirrors.push(secureUrl(m.trim()));
          } catch {
            // Ignore a malformed or non-HTTPS secondary mirror instead of aborting primary download.
          }
        }
      }
    }
    for (const altBase of releaseBases) {
      if (altBase !== selectedBase && primaryUrl.startsWith(`${selectedBase}/`)) {
        try {
          extraMirrors.push(secureUrl(`${altBase}${primaryUrl.slice(selectedBase.length)}`));
        } catch {
          // Ignore malformed derived mirror.
        }
      }
    }
    downloadUrls = [primaryUrl, ...extraMirrors];
    member = bundle ? join(HERDR_BUNDLE, BUNDLE_EXECUTABLE) : "herdr-core";
  } else {
    const check = checkUnifloStandaloneInstall({ bin, env, home, platform, arch });
    if (!check.ok) throw new Error(check.message);
    const { file, source, target, metadata } = check;
    const live = installedVersion(deps.getTools().uniflo);
    if (isValidReleaseVersion(live)) fromVersion = live;
    const advertised = deps.getTools().latest?.uniflo;
    if (advertised === installed && compareVersions(installed, fromVersion) > 0 && metadata.version === installed) {
      return {
        id,
        ok: true,
        status: "staged",
        fromVersion,
        toVersion: installed,
        message: `${id} ${installed} 已暂存，下次启动生效`,
      };
    }
    const r = await run(bin, ["update", "--check", "--json"], UNIFLO_CHECK_MS);
    const report = JSON.parse(r.stdout);
    if ((r.code !== 0 && r.code !== 10) || report?.error || report?.current !== installed || report.method !== "binary")
      throw new Error("uniflo 无法确认更新目标");
    version = report.latest;
    if (!isValidReleaseVersion(version)) throw new Error("uniflo 版本无效");
    const prefix = `uniflo-${version}-${target}`;
    const archive = prefix + (platform === "win32" ? ".zip" : ".tar.gz");
    const base = `${(env.UNIFLO_RELEASE_BASE_URL || UNIFLO_RELEASES).replace(/\/+$/, "")}/download/v${version}`;
    digest = sumFor(await fetchText(secureUrl(`${base}/SHA256SUMS`), UPSTREAM_REQUEST_MS), archive) ?? "";
    downloadUrls = [secureUrl(`${base}/${archive}`)];
    member = `${prefix}/${basename(dest)}`;
    record = { file, source, target };
  }
  if (!isValidReleaseVersion(version) || !isReleaseEligibleForChannel(version, deps.channel?.() ?? "stable"))
    throw new Error(`${id} 更新版本不符合当前通道`);
  if (!/^[a-f0-9]{64}$/i.test(digest)) throw new Error("更新包缺少 SHA-256 校验");
  if (compareVersions(installed, version) >= 0 || compareVersions(fromVersion, version) >= 0) {
    const staged = compareVersions(installed, fromVersion) > 0;
    return {
      id,
      ok: true,
      status: staged ? "staged" : "up_to_date",
      fromVersion,
      toVersion: installed,
      message: staged ? `${id} ${installed} 已暂存，下次启动生效` : `${id} 已是最新 ${fromVersion}`,
    };
  }
  const workspace = bundle
    ? await mkdtemp(join(dirname(dirname(bundle.current)), ".pocket-hc-stage-")).catch(() =>
        mkdtemp(join(tmpdir(), "pocket-hc-stage-")),
      )
    : await mkdtemp(join(dirname(dest), ".pocket-stage-"));
  try {
    const file = join(workspace, platform === "win32" ? "tool.zip" : "tool.tar.gz");
    await downloadVerified(deps, downloadUrls, file, digest);
    const destDir = join(workspace, "out");
    if (platform === "win32") {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(destDir);
      const tar = join(env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
      const unpack = await run(tar, ["-xf", file, "-C", destDir, member], INSTALL_TIMEOUT_MS);
      if (unpack.code !== 0) throw new Error("解压更新包失败");
    } else extractTarGz(file, destDir);
    const staged = join(destDir, member);
    if (!lstatSync(staged).isFile() || realpathSync(staged) !== join(realpathSync(destDir), member))
      throw new Error("安装包不包含预期的可执行文件");
    if (bundle) await verifySignature(run, bundle.current, join(destDir, HERDR_BUNDLE));
    else if (platform !== "win32") await chmod(staged, 0o755);
    if ((await binaryVersion(run, staged, id)) !== version) throw new Error("候选程序版本与清单不符");
    if (!canCommit() || identity(bin) !== proof) throw new Error("更新策略或安装文件已变化，取消替换");
    if (bundle) {
      const active = join(bundle.current, BUNDLE_EXECUTABLE);
      // A pinned caller path alone cannot detect another installer moving either entry point.
      if (identity(bundle.entry) !== proof || identity(active) !== proof)
        throw new Error("hc 安装入口已变化，取消替换");
      let result = await run(staged, ["--hc-install-bundle", staged, bundle.entry], INSTALL_TIMEOUT_MS);
      if (result.code !== 0) {
        // Best-effort clear macOS quarantine xattr on the staged bundle and retry once if state is untouched.
        await run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", join(destDir, HERDR_BUNDLE)], VERSION_TIMEOUT_MS).catch(
          () => undefined,
        );
        if (canCommit() && identity(bundle.entry) === proof && identity(active) === proof) {
          result = await run(staged, ["--hc-install-bundle", staged, bundle.entry], INSTALL_TIMEOUT_MS);
        }
      }
      if (result.code !== 0) {
        const detail = sanitizeInstallerDiagnostics(result.stderr, result.stdout, home);
        deps.log?.(`tool update hc: bundle install failed (code=${result.code ?? "unknown"}${detail ? `, detail=${detail}` : ""})`);
        throw new Error(`hc 整包安装失败（退出码 ${result.code ?? "未知"}${detail ? `：${detail}` : ""}）`);
      }
      // The installer switches current. The caller may hold an absolute path into the old release.
      const installedPath = realpathSync(bundle.entry);
      const receipt = identity(installedPath);
      if (realpathSync(active) !== installedPath || (await binaryVersion(run, installedPath, id)) !== version ||
          receipt !== identity(bundle.entry) || receipt !== identity(active)) {
        throw new Error("hc 整包安装未通过版本回读");
      }
    } else {
      // A hard link keeps the previous inode for rollback and any children still executing it.
      const backup = join(workspace, "original");
      const original = statSync(dest, { bigint: true });
      linkSync(dest, backup);
      const saved = statSync(backup, { bigint: true });
      const fresh = statSync(bin, { bigint: true });
      if (
        !canCommit() ||
        original.ino !== saved.ino ||
        original.dev !== saved.dev ||
        fresh.ino !== saved.ino ||
        fresh.dev !== saved.dev ||
        realpathSync(bin) !== dest
      )
        throw new Error("程序已被其他安装器替换");
      const replacement = statSync(staged, { bigint: true });
      renameSync(staged, dest);
      try {
        if ((await binaryVersion(run, bin, id)) !== version) throw new Error("安装后版本回读失败");
        const current = statSync(bin, { bigint: true });
        if (
          !canCommit() ||
          current.ino !== replacement.ino ||
          current.dev !== replacement.dev ||
          realpathSync(bin) !== dest
        )
          throw new Error("回读期间安装或更新策略已变化");
        if (record) updateRecord(record.file, record.source, version, record.target);
      } catch (error) {
        const live = statSync(dest, { bigint: true });
        if (live.ino === replacement.ino && live.dev === replacement.dev) renameSync(backup, dest);
        throw error;
      }
    }
    return {
      id,
      ok: true,
      status: "staged",
      fromVersion,
      toVersion: version,
      message: `${id} ${version} 已暂存，下次启动生效`,
    };
  } finally {
    await rm(workspace, { force: true, recursive: true });
  }
}
