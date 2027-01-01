// Idle-only desktop installation. Use a sibling workspace so installation and rollback
// remain on the target volume. A running application is never sent an update command.
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
} from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { compareVersions, isReleaseEligibleForChannel, type GuardedUpdateMode, type ToolUpdateItemResult } from "@herdr-pocket/protocol";
import { extractTarGz, isValidReleaseVersion } from "@herdr-pocket/update";
import type { AppLatestTarget, ToolUpdateDeps } from "./toolUpdateContract.ts";
import { downloadVerified, secureUrl, verifySignature } from "./stageTool.ts";

const UNPACK_TIMEOUT_MS = 60_000;
const INFO_PLIST = "Contents/Info.plist";

function proof(path: string): string {
  const s = lstatSync(path, { bigint: true });
  if (s.isSymbolicLink() || (!s.isDirectory() && (!s.isFile() || s.nlink !== 1n)))
    throw new Error("非常规桌面安装，请手动更新");
  return [realpathSync(path), s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join("|");
}

function candidate(root: string, platform: NodeJS.Platform): string {
  const bundle = platform === "darwin";
  const allowed = bundle ? ["Herdr.app"] : platform === "win32" ? ["herdr-app.exe"] : ["herdr-app", "Herdr"];
  const found: string[] = [];
  const inspect = (dir: string, top: boolean) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (allowed.includes(item.name) && (bundle ? item.isDirectory() : item.isFile())) found.push(path);
      else if (top && item.isDirectory() && !item.name.startsWith(".")) inspect(path, false);
    }
  };
  inspect(root, true);
  if (found.length !== 1) throw new Error("安装包内没有唯一匹配的 Herdr 程序");
  return found[0]!;
}

type VersionReader = NonNullable<ToolUpdateDeps["herdrAppVersion"]>;

/** Pin the set and identity of every existing bundle before any network wait. */
export async function inspectAppBundles(places: string[], readVer: VersionReader) {
  const seen = new Set<string>();
  const paths = places.flatMap((metadata) => {
    const dest = dirname(dirname(metadata));
    if (!existsSync(dest)) return [];
    if (basename(dest) !== "Herdr.app" || join(dest, INFO_PLIST) !== metadata || !lstatSync(dest).isDirectory())
      throw new Error("无法确认桌面版安装目录");
    const key = realpathSync(dest);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ dest, metadata, identity: proof(dest), info: proof(metadata) }];
  });
  return Promise.all(paths.map(async (path) => ({ ...path, version: await readVer([path.metadata]) })));
}

type Bundles = Awaited<ReturnType<typeof inspectAppBundles>>;

/** All copies pass preflight before the first rename. Keep backups on each volume through the last readback. */
export async function replaceAppBundles(opts: {
  bundles: Bundles; places: string[]; source: string; version: string; readVer: VersionReader;
  run: NonNullable<ToolUpdateDeps["runCmd"]>; permitted: () => boolean; busy?: ToolUpdateDeps["busy"];
  verify: boolean;
}): Promise<"updated" | "deferred"> {
  const { bundles, places, source, version, readVer, run, permitted } = opts;
  if (!bundles.length || !isValidReleaseVersion(version) || !lstatSync(source).isDirectory())
    throw new Error("无法确认桌面版安装包");
  const workspaces: string[] = [];
  const ready: Array<{ dest: string; backup: string; staged: string; proof: string; info: string; swapped: boolean;
    dev: bigint; ino: bigint }> = [];
  const sameTargets = () => places.every((p) => !existsSync(dirname(dirname(p))) ||
    bundles.some((b) => realpathSync(b.dest) === realpathSync(dirname(dirname(p)))));
  const intact = () => sameTargets() && bundles.every((b) => proof(b.dest) === b.identity && proof(b.metadata) === b.info);
  try {
    for (const b of bundles) {
      if (!isValidReleaseVersion(b.version) || compareVersions(b.version, version) > 0)
        throw new Error("桌面版存在更新的副本或无法确认当前版本");
      if (b.version === version) continue;
      const work = await mkdtemp(join(dirname(b.dest), ".pocket-desktop-"));
      workspaces.push(work);
      const staged = join(work, "Herdr.app");
      await cp(source, staged, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
      const metadata = join(staged, INFO_PLIST);
      const { dev, ino } = lstatSync(staged, { bigint: true });
      const item = { dest: b.dest, backup: `${b.dest}.previous-${randomUUID()}`, staged,
        proof: proof(staged), info: proof(metadata), swapped: false, dev, ino };
      if (opts.verify) await verifySignature(run, b.dest, staged, false);
      if (await readVer([metadata]) !== version) throw new Error("桌面版安装包版本与清单不一致");
      ready.push(item);
    }
    if (await opts.busy?.("app")) return "deferred";
    if (!permitted() || !intact() || ready.some((r) => proof(r.staged) !== r.proof || proof(join(r.staged, INFO_PLIST)) !== r.info))
      throw new Error("桌面版安装或更新策略已变化，保留原状");
    try {
      for (const r of ready) {
        renameSync(r.dest, r.backup);
        r.swapped = true;
        renameSync(r.staged, r.dest);
      }
      const checked = bundles.map((b) => [proof(b.dest), proof(b.metadata)]);
      const versions = await Promise.all(bundles.map((b) => readVer([b.metadata])));
      if (!permitted() || !sameTargets() || bundles.some((b, i) => versions[i] !== version || proof(b.dest) !== checked[i]![0] ||
          proof(b.metadata) !== checked[i]![1])) throw new Error("桌面版安装后未能确认全部副本版本");
    } catch (error) {
      let retained = false;
      for (const r of ready.reverse()) {
        if (!r.swapped) continue;
        try {
          if (existsSync(r.dest)) {
            const live = lstatSync(r.dest, { bigint: true });
            if (live.dev !== r.dev || live.ino !== r.ino) { retained = true; continue; }
            renameSync(r.dest, r.staged);
          }
          renameSync(r.backup, r.dest);
        } catch { retained = true; }
      }
      if (retained) throw new Error("桌面版安装目录已变化，原副本已保留在安装目录旁");
      throw error;
    }
    for (const r of ready) await rm(r.backup, { recursive: true, force: true });
    return "updated";
  } finally {
    await Promise.all(workspaces.map((w) => rm(w, { recursive: true, force: true })));
  }
}

export async function stageDesktop(opts: {
  deps: ToolUpdateDeps;
  mode: GuardedUpdateMode;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  places: string[];
  bundles?: Bundles;
  target: AppLatestTarget;
  fromVersion?: string;
  version: string;
  readVer: NonNullable<ToolUpdateDeps["herdrAppVersion"]>;
  run: NonNullable<ToolUpdateDeps["runCmd"]>;
}): Promise<ToolUpdateItemResult> {
  const { deps, mode, platform, places, target, fromVersion, version, readVer, run } = opts;
  const bundle = platform === "darwin";
  // An up-to-date, system-owned copy need not be writable to repair a stale user copy.
  const installed = bundle ? opts.bundles?.find((b) => b.version !== version)?.metadata : places.find((p) => existsSync(p));
  if (!installed || !fromVersion || !isValidReleaseVersion(version)) throw new Error("未能确认桌面版安装与版本");
  const dest = bundle ? dirname(dirname(installed)) : installed;
  if (bundle && basename(dest) !== "Herdr.app") throw new Error("无法确认桌面版安装目录");
  const original = proof(dest),
    metadata = proof(installed);
  if (!bundle && (await readVer([installed])) !== fromVersion) throw new Error("已安装桌面版与检测版本不一致，请重新检查");
  const src = secureUrl(target.url);
  const workspace = await mkdtemp(join(dirname(dest), ".pocket-desktop-"));
  const backup = `${dest}.previous-${randomUUID()}`;
  const permitted = () =>
    (mode !== "automatic" || deps.automaticEnabled?.("app") === true) &&
    isReleaseEligibleForChannel(version, deps.channel?.() ?? "stable");
  try {
    const zip = /\.zip$/i.test(new URL(src).pathname);
    const archive = join(workspace, zip ? "desktop.zip" : "desktop.tar.gz"),
      out = join(workspace, "out");
    await downloadVerified(deps, src, archive, target.sha256);
    if (zip) {
      mkdirSync(out);
      const tar =
        platform === "win32" ? join(opts.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "/usr/bin/tar";
      const result = await run(tar, ["-xf", archive, "-C", out], UNPACK_TIMEOUT_MS);
      if (result.code !== 0) throw new Error("桌面版解压失败");
    } else extractTarGz(archive, out);
    const staged = candidate(out, platform);
    if (bundle) {
      const status = await replaceAppBundles({ bundles: opts.bundles ?? [], places, source: staged, version, readVer,
        run, permitted, busy: deps.busy, verify: true });
      if (status === "deferred") return { id: "app", ok: false, status, message: "桌面版正在使用，空闲后自动重试" };
    } else {
      if (platform !== "win32") chmodSync(staged, 0o755);
      const ready = proof(staged);
      if ((await readVer([staged])) !== version) throw new Error("桌面版安装包版本与清单不一致");
      if (await deps.busy?.("app"))
        return { id: "app", ok: false, status: "deferred", message: "桌面版正在使用，空闲后自动重试" };
      if (!permitted() || original !== proof(dest) || metadata !== proof(installed) || ready !== proof(staged))
        throw new Error("桌面版安装或更新策略已变化，保留原状");
      const replacement = statSync(staged, { bigint: true });
      linkSync(dest, backup);
      try {
        renameSync(staged, dest);
        const result = await readVer([installed]);
        const live = lstatSync(dest, { bigint: true });
        if (result !== version || !permitted() || live.dev !== replacement.dev || live.ino !== replacement.ino)
          throw new Error("桌面版安装后未能确认版本或安装已变化");
      } catch (error) {
        const live = existsSync(dest) ? lstatSync(dest, { bigint: true }) : undefined;
        if (!live || (live.dev === replacement.dev && live.ino === replacement.ino)) {
          renameSync(backup, dest);
        } else await rm(backup, { recursive: true, force: true });
        throw error;
      }
      await rm(backup, { recursive: true, force: true });
    }
    deps.setToolVersion("app", version);
    deps.setLatestVersion("app", version);
    return {
      id: "app",
      ok: true,
      status: "updated",
      fromVersion,
      toVersion: version,
      message: `Herdr 桌面版已更新到 ${version}`,
    };
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}
