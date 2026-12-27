import { homedir } from "node:os";
import { sep } from "node:path";
import {
  agentKey, isSubagentLikeAgent, parseAgentKey, PROJECT_BOT_LIMITS, PROJECT_STATUS_GIT_MS,
  type Agent, type HerdrDoc, type ProjectStatusResult, type ProjectStatusTarget,
} from "@herdr-pocket/protocol";
import { collectTerminalIdsFromRoot } from "./closeTargets.ts";
import { HcAdapter, type HcTerminal } from "./hc.ts";
import { projectGitEvidence } from "./projectGitEvidence.ts";
import { RpcFailure } from "./sessionRpc.ts";
import { importPathAccess, type ImportPathPolicy } from "./workspaceImportPaths.ts";

export interface ProjectSource extends ImportPathPolicy {
  deviceId: string;
  core?: Pick<HcAdapter, "docGet" | "listAll">;
  agents: () => readonly Agent[];
}

const binding = { state: "unavailable", reason: "binding" } as const;
const changed = { state: "unavailable", reason: "changed" } as const;
const inaccessible = { state: "unavailable", reason: "inaccessible" } as const;
const valid = (v: unknown): v is string => typeof v === "string" && !!v.trim() && v === v.trim()
  && v.length <= PROJECT_BOT_LIMITS.maxFieldChars && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(v);

// The picker may abbreviate the local home. Do not normalize away '..' or a link.
const expand = (p: string) => p.startsWith("~" + sep) || p.startsWith("~/") ? homedir() + p.slice(1) : p;
type Paths = Awaited<ReturnType<typeof importPathAccess>>;

export async function readProjectSnapshot(source: ProjectSource, target: ProjectStatusTarget, paths: Paths) {
  const { core, deviceId } = source;
  if (!core) return;
  const requested = paths.localKey(expand(target.repoPath));
  if (!requested) return;
  const [terminals, doc] = await Promise.all([
    core.listAll(true), target.spaceId ? core.docGet("herdr-app") : undefined,
  ]);
  const current = new Map(source.agents().map(a => [a.key, a]));
  let folder: string | undefined;
  let members: Set<string> | undefined;
  const excluded = new Set(terminals.flatMap(t => t.parent && t.state !== "finished" ? [t.parent] : []));
  const eligible = new Map<string, HcTerminal>();
  if (target.spaceId) {
    const spaces = (doc?.value as HerdrDoc | undefined)?.spaces;
    if (!Array.isArray(spaces) || !Number.isSafeInteger(doc?.version)) return;
    const matches = spaces.filter(s => s.id === target.spaceId);
    const sp = matches[0];
    if (matches.length !== 1 || !sp || sp.machine || !valid(sp.folder) || !Array.isArray(sp.tabs)) return;
    // When a new association was requested by name, even a legitimate id from a
    // stale device picker must still describe exactly one live space of that name.
    if (target.spaceName && (sp.name !== target.spaceName || spaces.filter(s => s.name === target.spaceName).length !== 1)) return;
    folder = expand(sp.folder);
    if (paths.localKey(folder) !== requested) return;
    members = new Set(sp.tabs.flatMap(tab => collectTerminalIdsFromRoot(tab.root)));
    // A copied tab can refer to two spaces. It may be counted, but it cannot prove
    // exclusive membership of the selected project for a write.
    for (const other of spaces) {
      if (other === sp || !Array.isArray(other.tabs)) continue;
      for (const tab of other.tabs) for (const id of collectTerminalIdsFromRoot(tab.root)) excluded.add(id);
    }
  }

  const sessions = { working: 0, blocked: 0, idle: 0, done: 0, unknown: 0 };
  const owners = new Map<string, string>();
  for (const t of terminals) {
    if (t.state !== "live" || !valid(t.address)) continue;
    const key = agentKey(deviceId, "hc", t.address);
    if (members ? !members.has(t.address) : key !== target.agent) continue;
    const a = HcAdapter.toAgent(t, deviceId);
    const active = current.get(key);
    if (a.isShell || a.exitedToShell || active?.dormant || active?.exitedToShell || active?.isShell ||
        t.parent || isSubagentLikeAgent(a) || isSubagentLikeAgent(active)) continue;
    if (!a.cwd || paths.localKey(expand(a.cwd)) !== requested) continue;
    if (active?.cwd && paths.localKey(expand(active.cwd)) !== requested) continue;
    if (active?.programPid && active.programPid !== a.programPid) continue;
    if (owners.has(key)) return;
    folder ??= expand(a.cwd);
    owners.set(key, JSON.stringify([key, t.created_ms, t.pid, a.programPid, active?.sessionKey, active?.sessionClearedAt]));
    const status = t.status ? a.status : "unknown";
    sessions[status]++;
    if (!excluded.has(t.address) && active?.cwd && t.foreground?.cwd &&
        (status === "idle" || status === "done") && !a.errored && !a.statusKind &&
        (!target.agent || key === target.agent)) eligible.set(key, structuredClone(t));
  }
  // Explicit targets are constraints, never a hint to switch to a nearby terminal.
  if (!folder || (target.agent && !owners.has(target.agent))) return;
  const evidence = await paths.folder(folder);
  if (!evidence.identity) return;
  const generation = JSON.stringify([doc?.version, evidence.identity, evidence.folder, [...owners.values()].sort()]);
  return { root: evidence.folder, generation, sessions, eligible };
}

export function isProjectTarget(target: ProjectStatusTarget, deviceId: string): boolean {
  if (!target || !valid(target.repoPath) || (!target.spaceId && !target.agent) ||
      (target.spaceId !== undefined && !valid(target.spaceId)) ||
      (target.spaceName !== undefined && (!target.spaceId || !valid(target.spaceName))) ||
      Object.keys(target).some(k => !["repoPath", "agent", "spaceId", "spaceName"].includes(k))) return false;
  if (target.agent !== undefined) {
    if (!valid(target.agent)) return false;
    const parsed = parseAgentKey(target.agent);
    if (!parsed || parsed.deviceId !== deviceId || parsed.source !== "hc" || !parsed.localId) return false;
  }
  return true;
}

/** Only live host state is authoritative. No name, stale layout file, global repo scan or shell fallback. */
export async function readBoundProject(source: ProjectSource, target: ProjectStatusTarget, from: string): Promise<ProjectStatusResult> {
  if (from !== "relay") throw new RpcFailure("forbidden", "只接受中继的项目查询");
  if (!source.core) return inaccessible;
  if (!isProjectTarget(target, source.deviceId)) return binding;
  try {
    const paths = await importPathAccess(source);
    const before = await readProjectSnapshot(source, target, paths);
    if (!before) return binding;
    const git = await projectGitEvidence(before.root, paths, AbortSignal.timeout(PROJECT_STATUS_GIT_MS));
    const after = await readProjectSnapshot(source, target, paths);
    if (!after || after.generation !== before.generation) return changed;
    return { state: "checked", observedAt: Date.now(), sessions: after.sessions, git };
  } catch { return inaccessible; }
}
