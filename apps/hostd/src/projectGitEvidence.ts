/** A bounded read of exactly one verified worktree. Unlike the interactive explorer it
 * never chooses an ancestor or a child repo, returns file names or runs a configured diff. */
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ProjectGitEvidence } from "@herdr-pocket/protocol";
import type { importPathAccess } from "./workspaceImportPaths.ts";

type Paths = Awaited<ReturnType<typeof importPathAccess>>;
const execute = promisify(execFile);
// Read the status once; a large checkout must not delay a chat beyond the usual read budget.
const STATUS_OUTPUT_BYTES = 2 * 1024 * 1024;
const GIT_POINTER_BYTES = 4096; // A single local path, not arbitrary file contents.
const NO_GIT = { state: "unavailable" } as const;
// Git (including Git for Windows) recognises /dev/null for disabled config and hooks.
// Node's OS device namespace is not a portable Git configuration path.
const GIT_NULL_PATH = "/dev/null";
const HEAD_KEY = "# branch.oid ";

async function pointer(path: string) {
  const expected = await lstat(path);
  if (!expected.isFile() || expected.nlink !== 1) return;
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (info.dev !== expected.dev || info.ino !== expected.ino || !info.isFile() ||
        info.nlink !== 1 || info.size < 1 || info.size > GIT_POINTER_BYTES) return;
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== info.size) return;
    const line = bytes.toString("utf8").replace(/\r?\n$/, "");
    return line && !/[\r\n\0]/.test(line) ? line : undefined;
  } finally { await file.close(); }
}

async function configStamp(dir: string) {
  const common = basename(dir) === ".git" ? dir : dirname(dirname(dir));
  const info = await lstat(join(common, "config"), { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.size > STATUS_OUTPUT_BYTES) return;
  // A primary checkout must not send the read to an unverified common repository.
  const redirected = await lstat(join(common, "commondir")).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (redirected) return;
  return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(":");
}

/** Only a reciprocal git-worktree pointer. Submodule pointers and symlinks do not grant new scope. */
async function gitDirectory(root: string, paths: Paths) {
  const marker = join(root, ".git");
  const info = await lstat(marker).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (!info) return null;
  if (info.isDirectory()) return marker;
  if (!info.isFile()) return;
  const link = await pointer(marker);
  if (!link?.startsWith("gitdir: ")) return;
  const metadata = resolve(root, link.slice("gitdir: ".length));
  const common = dirname(dirname(metadata));
  if (basename(dirname(metadata)) !== "worktrees" || basename(common) !== ".git") return;
  const parent = await paths.folder(dirname(common));
  if (!parent.identity || join(parent.folder, ".git") !== common || await realpath(metadata) !== metadata) return;
  const back = await pointer(join(metadata, "gitdir"));
  const shared = await pointer(join(metadata, "commondir"));
  if (back && shared && resolve(metadata, back) === marker && resolve(metadata, shared) === common) return metadata;
}

function decodeStatus(text: string): ProjectGitEvidence {
  let staged = 0, unstaged = 0, conflicts = 0;
  let head: string | undefined;
  let seenHead = false;
  for (const record of text.split("\0")) {
    if (!record || record.startsWith("# ")) {
      if (record.startsWith(HEAD_KEY)) {
        const oid = record.slice(HEAD_KEY.length);
        if (oid !== "(initial)" && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) return NO_GIT;
        if (oid !== "(initial)") head = oid;
        seenHead = true;
      }
      continue;
    }
    if (record.startsWith("u ")) conflicts++;
    else if (record.startsWith("? ")) unstaged++;
    else if (record.startsWith("1 ") && record.length > 4) {
      if (record[2] !== ".") staged++;
      if (record[3] !== ".") unstaged++;
    } else return NO_GIT;
  }
  if (!seenHead) return NO_GIT;
  return { state: "checked", ...(head ? { head } : {}), staged, unstaged, conflicts };
}

export async function projectGitEvidence(root: string, paths: Paths, signal: AbortSignal): Promise<ProjectGitEvidence> {
  try {
    const dir = await gitDirectory(root, paths);
    if (dir === null) return { state: "not_repository" };
    if (!dir) return NO_GIT;
    const config = await configStamp(dir);
    if (!config) return NO_GIT;
    // No inherited GIT_DIR/worktree/config/askpass, hooks, fsmonitor, textconv or lazy fetch.
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: GIT_NULL_PATH, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1",
    };
    const run = async (...args: string[]) => (await execute("git", [
      "--no-optional-locks", "--git-dir", dir, "--work-tree", root,
      "-c", "protocol.allow=never", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + GIT_NULL_PATH, ...args,
    ], { cwd: root, env, signal, encoding: "utf8", maxBuffer: STATUS_OUTPUT_BYTES, windowsHide: true })).stdout;
    // A status walk can invoke local clean filters. Never opt in on a background read.
    const keys = await run("config", "--local", "--no-includes", "--list", "--name-only", "-z");
    if (keys.split("\0").some(key => /^(?:filter\.|include(?:if)?\.|extensions\.worktreeconfig$|core\.worktree$)/i.test(key))) return NO_GIT;
    if (await configStamp(dir) !== config) return NO_GIT;
    const raw = await run("status", "--porcelain=v2", "-z", "--branch", "--no-renames", "--untracked-files=all", "--ignore-submodules=all");
    if (await gitDirectory(root, paths) !== dir || await configStamp(dir) !== config) return NO_GIT;
    return decodeStatus(raw);
  } catch {
    // Do not echo command lines, repository paths or stderr to a room.
    return NO_GIT;
  }
}
