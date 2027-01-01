/**
 * Modular per-harness capability, special-mode, and subagent presentation types.
 * Each harness (Antigravity, DeepSeek Harness / dsh-tui, Claude Code, Codex, OMP/Pi, etc.)
 * owns its own isolated adapter module under `packages/protocol/src/harnesses/`.
 */

import type { Agent } from "../agentIdentity.ts";
import type { SubSession, SubSessionKind } from "../sessionContracts.ts";

/** Visual paradigm for a harness's nested worker / child sessions. */
export type HarnessSubagentParadigm = "hive" | "team" | "subagent";

export type HarnessAccentTone = "hive" | "sky" | "lav" | "mint" | "pink" | "warn";

export interface HarnessModeBadge {
  id: string;
  label: string;
  title: string;
  tone: HarnessAccentTone;
}

export interface SwarmHiveWorkerSummary {
  key: string;
  rosterName: string;
  roleLabel: string;
  roleTone: "lav" | "sky" | "mint" | "pink" | "warn";
  status: SubSession["status"];
  /** Classification distinguishing genuine `/swarm` board workers from regular `invoke_subagent` subagents. */
  kind?: SubSessionKind;
  model?: string;
  steps?: number;
  costUsd?: number;
  headline: string;
}

export interface SwarmHiveOverview {
  paradigm: HarnessSubagentParadigm;
  /** True when the session exhibits native Antigravity `/swarm` hive topology. */
  isSwarmHive: boolean;
  /** Concise title for the popover header (e.g. `"Antigravity 工蜂群"`, `"DeepSeek 编队"`, `"子 Agent"`). */
  panelTitle: string;
  /** Short badge prefix for the compact header trigger pill (e.g. `"蜂群"`, `"编队"`, `""`). */
  triggerPrefix: string;
  /** Label for the coordinator / parent node (e.g. `"蜂王 · Coordinator"`, `"主控"`). */
  coordinatorLabel: string;
  /** Active work verb (e.g. `"作业中"` for Hive, `"运行中"` for others). */
  activeLabel: string;
  totalCount: number;
  workingCount: number;
  idleCount: number;
  doneCount: number;
  workers: SwarmHiveWorkerSummary[];
  /** Number of genuine `/swarm` workers (subset of `totalCount`) when known. */
  swarmWorkerCount?: number;
  /** Number of actively working genuine `/swarm` workers. */
  swarmWorkingCount?: number;
  /** Number of regular `invoke_subagent` / standard subagent children. */
  subagentCount?: number;
  /** Number of actively working regular subagent children. */
  subagentWorkingCount?: number;
  /** True when a session contains both genuine `/swarm` workers and regular subagents simultaneously. */
  hasMixedSubagents?: boolean;
}

export interface DshTuiTelemetrySnapshot {
  isDshTui: boolean;
  profile?: "dsh-tui" | "web" | "headless" | "default";
  model?: string;
  thinkingLevel?: string;
  contextPct?: number;
  tps?: number;
  cacheHitPct?: number;
  teamActive?: boolean;
}

export interface HarnessModuleAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly subagentParadigm: HarnessSubagentParadigm;
  readonly subagentUnitLabel: string;
  readonly subagentTriggerPrefix: string;
  readonly subagentPanelTitle: string;
  readonly coordinatorLabel: string;
  readonly activeStatusLabel: string;
  /** Whether this harness has its own internal subagent/swarm mechanism (while HRP handles cross-session). */
  readonly hasNativeSubagents: boolean;
  detectSpecialModes(
    agent: Pick<
      Agent,
      "harness" | "model" | "thinkingLevel" | "title" | "status" | "subagents" | "swarmWorkers" | "swarmWorkersWorking"
    >,
    subs?: readonly SubSession[],
  ): HarnessModeBadge[];
  classifyWorkerRole?(
    sub: Pick<SubSession, "key" | "title" | "role" | "preview" | "kind" | "swarmRosterName">,
  ): { roleLabel: string; roleTone: "lav" | "sky" | "mint" | "pink" | "warn" } | null;
}
