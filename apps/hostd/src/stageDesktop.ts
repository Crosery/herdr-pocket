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
import { mkdtemp, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isReleaseEligibleForChannel, type GuardedUpdateMode, type ToolUpdateItemResult } from "@herdr-pocket/protocol";
import { extractTarGz, isValidReleaseVersion } from "@herdr-pocket/update";
import type { AppLatestTarget, ToolUpdateDeps } from "./toolUpdate.ts";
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

export async function stageDesktop(opts: {
  deps: ToolUpdateDeps;
  mode: GuardedUpdateMode;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  places: string[];
  target: AppLatestTarget;
  fromVersion?: string;
  version: string;
  readVer: NonNullable<ToolUpdateDeps["herdrAppVersion"]>;
  run: NonNullable<ToolUpdateDeps["runCmd"]>;
}): Promise<ToolUpdateItemResult> {
  const { deps, mode, platform, places, target, fromVersion, version, readVer, run } = opts;
  const bundle = platform === "darwin",
    installed = places.find((p) => existsSync(p));
  if (!installed || !fromVersion || !isValidReleaseVersion(version)) throw new Error("未能确认桌面版安装与版本");
  const dest = bundle ? dirname(dirname(installed)) : installed;
  if (bundle && basename(dest) !== "Herdr.app") throw new Error("无法确认桌面版安装目录");
  const original = proof(dest),
    metadata = proof(installed);
  if ((await readVer([installed])) !== fromVersion) throw new Error("已安装桌面版与检测版本不一致，请重新检查");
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
    if (bundle) await verifySignature(run, dest, staged, false);
    else if (platform !== "win32") chmodSync(staged, 0o755);
    const check = bundle ? join(staged, INFO_PLIST) : staged;
    const ready = proof(staged);
    if ((await readVer([check])) !== version) throw new Error("桌面版安装包版本与清单不一致");
    if (await deps.busy?.("app"))
      return { id: "app", ok: false, status: "deferred", message: "桌面版正在使用，空闲后自动重试" };
    if (!permitted() || original !== proof(dest) || metadata !== proof(installed) || ready !== proof(staged))
      throw new Error("桌面版安装或更新策略已变化，保留原状");
    const replacement = statSync(staged, { bigint: true });
    // POSIX cannot rename over a nonempty bundle. Keep the backup outside the scratch
    // directory until the exact candidate is verified in place, including on failed rollback.
    if (bundle) renameSync(dest, backup);
    else linkSync(dest, backup);
    try {
      renameSync(staged, dest);
      const result = await readVer([installed]);
      const live = lstatSync(dest, { bigint: true });
      if (result !== version || !permitted() || live.dev !== replacement.dev || live.ino !== replacement.ino)
        throw new Error("桌面版安装后未能确认版本或安装已变化");
    } catch (error) {
      const live = existsSync(dest) ? lstatSync(dest, { bigint: true }) : undefined;
      if (!live || (live.dev === replacement.dev && live.ino === replacement.ino)) {
        if (bundle && live) renameSync(dest, staged);
        renameSync(backup, dest);
      } else await rm(backup, { recursive: true, force: true });
      throw error;
    }
    await rm(backup, { recursive: true, force: true });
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
