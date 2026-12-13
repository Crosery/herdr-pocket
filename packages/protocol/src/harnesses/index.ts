/**
 * Unified modular Harness adapter registry (`antigravity`, `dsh`, `claude`, `codex`, `omp`, fallback).
 * Keeps special-mode detection, Swarm Hive topology, and `dsh-tui` telemetry isolated per harness.
 */

import { canonicalUnifloHarnessId } from "../harnessRegistry.ts";
import type { Agent, SubSession } from "../index.ts";
import { antigravityHarnessAdapter, isSwarmWorkerSub } from "./antigravity.ts";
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
  antigravityHarnessAdapter,
  claudeHarnessAdapter,
  codexHarnessAdapter,
  dshHarnessAdapter,
  isSwarmWorkerSub,
  ompHarnessAdapter,
  parseDshTuiStatusLine,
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
  agent: Pick<Agent, "harness" | "model" | "thinkingLevel" | "title" | "status" | "subagentCount">,
  subs?: readonly SubSession[],
): HarnessModeBadge[] {
  return getHarnessModuleAdapter(agent.harness).detectSpecialModes(agent, subs);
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
): SwarmHiveOverview {
  const adapter = getHarnessModuleAdapter(harness);
  const totalCount = Math.max(knownCount, subs.length);
  let workingCount = 0;
  let idleCount = 0;
  let doneCount = 0;

  const workers: SwarmHiveWorkerSummary[] = subs.map((s) => {
    if (s.status === "working") workingCount += 1;
    else if (s.status === "done") doneCount += 1;
    else idleCount += 1;

    const classified = adapter.classifyWorkerRole?.(s) ?? null;
    const rawTitle = (s.title ?? "").trim();
    const rawRole = (s.role ?? "").trim();
    const rosterName = rawRole || rawTitle || s.key.split(":").at(-1) || s.key;
    const preview = (s.preview ?? "").replace(/\r\n?/g, "\n").split("\n").find((l) => l.trim()) ?? "";
    const headline = trimWorkerHeadline(rawTitle && rawTitle !== rosterName ? rawTitle : preview || rosterName);

    return {
      key: s.key,
      rosterName,
      roleLabel: classified?.roleLabel ?? adapter.subagentUnitLabel,
      roleTone: classified?.roleTone ?? "mint",
      status: s.status,
      ...(s.model ? { model: s.model } : {}),
      ...(s.steps !== undefined ? { steps: s.steps } : {}),
      ...(s.costUsd !== undefined ? { costUsd: s.costUsd } : {}),
      headline,
    };
  });

  return {
    paradigm: adapter.subagentParadigm,
    isSwarmHive: adapter.subagentParadigm === "hive",
    panelTitle: adapter.subagentPanelTitle,
    triggerPrefix: adapter.subagentTriggerPrefix,
    coordinatorLabel: adapter.coordinatorLabel,
    activeLabel: adapter.activeStatusLabel,
    totalCount,
    workingCount,
    idleCount,
    doneCount,
    workers,
  };
}
