/**
 * Unified modular Harness adapter registry (`antigravity`, `dsh`, `claude`, `codex`, `omp`, fallback).
 * Keeps special-mode detection, Swarm Hive topology, and `dsh-tui` telemetry isolated per harness.
 */

import { canonicalUnifloHarnessId } from "../harnessRegistry.ts";
import type { Agent } from "../agentIdentity.ts";
import type { SubSession } from "../sessionContracts.ts";
import {
  ANTIGRAVITY_BUILTIN_SUBAGENT_SLUGS,
  SWARM_ROSTER_NAME_RE,
  antigravityHarnessAdapter,
  classifySubSessionKind,
  classifySubagentRoleLabel,
  extractSwarmWorkerName,
  isAntigravityRegularSubagent,
  isSwarmWorkerSub,
  resolveAntigravitySwarmRosterName,
  sanitizeSwarmRosterName,
} from "./antigravity.ts";
import { claudeHarnessAdapter } from "./claude.ts";
import { codexHarnessAdapter } from "./codex.ts";
import { dshHarnessAdapter, parseDshTuiStatusLine } from "./dsh.ts";
import { ompHarnessAdapter } from "./omp.ts";
import type {
  DshTuiTelemetrySnapshot,
  HarnessAccentTone,
  HarnessModeBadge,
  HarnessModuleAdapter,
  HarnessSubagentParadigm,
  SwarmHiveOverview,
  SwarmHiveWorkerSummary,
} from "./types.ts";

export type {
  DshTuiTelemetrySnapshot,
  HarnessAccentTone,
  HarnessModeBadge,
  HarnessModuleAdapter,
  HarnessSubagentParadigm,
  SwarmHiveOverview,
  SwarmHiveWorkerSummary,
};
export {
  ANTIGRAVITY_BUILTIN_SUBAGENT_SLUGS,
  SWARM_ROSTER_NAME_RE,
  antigravityHarnessAdapter,
  claudeHarnessAdapter,
  classifySubSessionKind,
  classifySubagentRoleLabel,
  codexHarnessAdapter,
  dshHarnessAdapter,
  extractSwarmWorkerName,
  isAntigravityRegularSubagent,
  isSwarmWorkerSub,
  ompHarnessAdapter,
  parseDshTuiStatusLine,
  resolveAntigravitySwarmRosterName,
  sanitizeSwarmRosterName,
};

const DEFAULT_HARNESS_ADAPTER: HarnessModuleAdapter = {
  id: "generic",
  displayName: "Agent",
  subagentParadigm: "subagent",
  subagentUnitLabel: "子 Agent",
  subagentTriggerPrefix: "",
  subagentPanelTitle: "子 Agent",
  coordinatorLabel: "主会话",
  activeStatusLabel: "运行中",
  hasNativeSubagents: false,
  detectSpecialModes: () => [],
};

export const HARNESS_MODULE_ADAPTERS: Readonly<Record<string, HarnessModuleAdapter>> = Object.freeze({
  antigravity: antigravityHarnessAdapter,
  dsh: dshHarnessAdapter,
  claude: claudeHarnessAdapter,
  codex: codexHarnessAdapter,
  omp: ompHarnessAdapter,
  pi: ompHarnessAdapter,
});

export function getHarnessModuleAdapter(harness?: string | null): HarnessModuleAdapter {
  const raw = typeof harness === "string" ? harness.trim() : "";
  if (!raw) return DEFAULT_HARNESS_ADAPTER;
  const canonical = canonicalUnifloHarnessId(raw) ?? raw.toLowerCase();
  if (Object.hasOwn(HARNESS_MODULE_ADAPTERS, canonical)) {
    return HARNESS_MODULE_ADAPTERS[canonical]!;
  }
  return DEFAULT_HARNESS_ADAPTER;
}

export function detectAgentSpecialModes(
  agent: Pick<
    Agent,
    "harness" | "model" | "thinkingLevel" | "title" | "status" | "subagents" | "swarmWorkers" | "swarmWorkersWorking"
  >,
  subs?: readonly SubSession[],
): HarnessModeBadge[] {
  return getHarnessModuleAdapter(agent.harness).detectSpecialModes(agent, subs);
}

/**
 * Splits a session's child list into genuine `/swarm` workers vs regular `invoke_subagent` subagents.
 * For non-Antigravity harnesses, all children are returned as `subagents`.
 */
export function partitionSwarmAndSubagents<T extends SubSession>(
  harness: string | undefined,
  subs: readonly T[],
): { swarmWorkers: T[]; subagents: T[] } {
  const adapter = getHarnessModuleAdapter(harness);
  if (adapter.subagentParadigm !== "hive") {
    return { swarmWorkers: [], subagents: [...subs] };
  }
  const swarmWorkers: T[] = [];
  const subagents: T[] = [];
  for (const s of subs) {
    if (isAntigravityRegularSubagent(s)) subagents.push(s);
    else swarmWorkers.push(s);
  }
  return { swarmWorkers, subagents };
}

const MAX_WORKER_HEADLINE_CHARS = 52;

function trimWorkerHeadline(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > MAX_WORKER_HEADLINE_CHARS
    ? `${clean.slice(0, MAX_WORKER_HEADLINE_CHARS - 1)}…`
    : clean;
}

export function buildSwarmHiveOverview(
  harness: string | undefined,
  subs: readonly SubSession[],
  knownCount = 0,
  opts?: { swarmWorkerCount?: number },
): SwarmHiveOverview {
  const adapter = getHarnessModuleAdapter(harness);
  const isHiveAdapter = adapter.subagentParadigm === "hive";
  const totalCount = Math.max(knownCount, subs.length);
  let workingCount = 0;
  let idleCount = 0;
  let doneCount = 0;
  let swarmWorkerCount = 0;
  let swarmWorkingCount = 0;
  let subagentCount = 0;
  let subagentWorkingCount = 0;

  const workers: SwarmHiveWorkerSummary[] = subs.map((s) => {
    if (s.status === "working") workingCount += 1;
    else if (s.status === "done") doneCount += 1;
    else idleCount += 1;

    const regularSub = !isHiveAdapter || isAntigravityRegularSubagent(s);
    const kind = regularSub ? ("subagent" as const) : ("swarm_worker" as const);
    if (kind === "swarm_worker") {
      swarmWorkerCount += 1;
      if (s.status === "working") swarmWorkingCount += 1;
    } else {
      subagentCount += 1;
      if (s.status === "working") subagentWorkingCount += 1;
    }

    const subRole = regularSub ? classifySubagentRoleLabel(s) : null;
    const classified = regularSub ? null : (adapter.classifyWorkerRole?.(s) ?? null);
    const rawTitle = (s.title ?? "").trim();
    const rawRole = (s.role ?? "").trim();
    const explicitRoster = !regularSub ? (s.swarmRosterName?.trim() || extractSwarmWorkerName(rawRole) || "") : "";
    const rosterName = explicitRoster || rawRole || rawTitle || s.key.split(":").at(-1) || s.key;
    const preview = (s.preview ?? "").replace(/\r\n?/g, "\n").split("\n").find((l) => l.trim()) ?? "";
    const headline = trimWorkerHeadline(rawTitle && rawTitle !== rosterName ? rawTitle : preview || rosterName);

    return {
      key: s.key,
      rosterName,
      kind,
      roleLabel: regularSub
        ? (isHiveAdapter ? (subRole?.roleLabel ?? "子 Agent") : (adapter.classifyWorkerRole?.(s)?.roleLabel ?? adapter.subagentUnitLabel))
        : (classified?.roleLabel ?? adapter.subagentUnitLabel),
      roleTone: regularSub
        ? (isHiveAdapter ? (subRole?.roleTone ?? "sky") : (adapter.classifyWorkerRole?.(s)?.roleTone ?? "mint"))
        : (classified?.roleTone ?? "mint"),
      status: s.status,
      ...(s.model ? { model: s.model } : {}),
      ...(s.steps !== undefined ? { steps: s.steps } : {}),
      ...(s.costUsd !== undefined ? { costUsd: s.costUsd } : {}),
      headline,
    };
  });

  const isSwarmHive = isHiveAdapter
    ? subs.length > 0
      ? swarmWorkerCount > 0
      : typeof opts?.swarmWorkerCount === "number"
        ? opts.swarmWorkerCount > 0
        : true
    : false;
  const effectiveSwarmCount =
    subs.length > 0 ? swarmWorkerCount : typeof opts?.swarmWorkerCount === "number" ? Math.max(0, opts.swarmWorkerCount) : undefined;
  const hasMixedSubagents = isSwarmHive && swarmWorkerCount > 0 && subagentCount > 0;
  const demotedToSubagent = isHiveAdapter && !isSwarmHive;

  return {
    paradigm: demotedToSubagent ? "subagent" : adapter.subagentParadigm,
    isSwarmHive,
    panelTitle: demotedToSubagent ? "子 Agent" : hasMixedSubagents ? "工蜂群与子 Agent" : adapter.subagentPanelTitle,
    triggerPrefix: demotedToSubagent ? "" : adapter.subagentTriggerPrefix,
    coordinatorLabel: demotedToSubagent ? "主会话" : adapter.coordinatorLabel,
    activeLabel: demotedToSubagent ? "运行中" : adapter.activeStatusLabel,
    totalCount,
    workingCount,
    idleCount,
    doneCount,
    workers,
    ...(effectiveSwarmCount !== undefined ? { swarmWorkerCount: effectiveSwarmCount } : {}),
    ...(subs.length > 0 ? { swarmWorkingCount, subagentCount, subagentWorkingCount } : {}),
    ...(hasMixedSubagents ? { hasMixedSubagents: true } : {}),
  };
}
