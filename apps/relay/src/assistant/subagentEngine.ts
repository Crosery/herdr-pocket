/**
 * Layer 2 — Main Assistant Non-Blocking Parallel Sub-Agent Engine.
 *
 * Supports `subagent_spawn`, `subagent_status`, `subagent_cancel`, and `subagent_collect`:
 * - `spawn()` validates channel upfront, enforces bounded concurrency (`MAX_CONCURRENT_SUBAGENTS = 6`)
 *   and bounded queue capacity (`MAX_QUEUED_SUBAGENTS = 32`), and returns immediately.
 * - Independent `AbortController`, timeout guard, and strict error isolation per sub-agent.
 * - Idempotent internal system wake delivery into `TurnMailbox` (`internalSystemWake: true`,
 *   never forged as a human `role: "user"` chat bubble).
 */
import { randomUUID } from "node:crypto";
import {
  ASSISTANT_FIVE_LAYER_LIMITS,
  MAX_CONCURRENT_SUBAGENTS,
  MAX_QUEUED_SUBAGENTS,
  MAX_SUBAGENT_HISTORY,
  type AssistantSubagentJob,
  type AssistantSubagentStatus,
  type SubagentSpawnParams,
} from "@herdr-pocket/protocol";
import { normalizeMailboxChannel, type TurnMailbox } from "./turnMailbox.ts";

export { MAX_CONCURRENT_SUBAGENTS, MAX_QUEUED_SUBAGENTS, MAX_SUBAGENT_HISTORY };

const MIN_SUBAGENT_TIMEOUT_MS = 100;
const MAX_TITLE_CHARS = 80;
const MAX_KIND_CHARS = 48;
const MAX_PHASE_CHARS = 64;
export const MAX_SUBAGENT_TASK_CHARS = 8_000;
const MAX_SUMMARY_CHARS = 2_000;
const MAX_OUTPUT_CHARS = 16_000;
const MAX_ERROR_CHARS = 600;
const JOB_ID_HEX_CHARS = 12;
const PROGRESS_MIN_PCT = 0;
const PROGRESS_MAX_PCT = 100;
const WAIT_IDLE_DEFAULT_MS = 10_000;
const WAIT_IDLE_POLL_MS = 10;
const DEFAULT_SUBAGENT_KIND = "general";

export interface SubagentRunOutput {
  status?: "completed" | "blocked";
  summary: string;
  output?: string;
  blockerReason?: string;
}

export type SubagentRunnerFn = (
  job: Readonly<AssistantSubagentJob>,
  signal: AbortSignal,
  reportProgress: (phase: string, progressPct?: number) => void,
) => Promise<SubagentRunOutput>;

export interface SubagentMailboxDelivery {
  job: AssistantSubagentJob;
  summaryText: string;
  mailboxEntryId?: string;
  deduplicated: boolean;
}

export interface SubagentEngineOptions {
  runner?: SubagentRunnerFn;
  mailbox?: TurnMailbox;
  onDeliver?: (delivery: SubagentMailboxDelivery) => void;
  maxConcurrent?: number;
  maxQueued?: number;
  maxHistory?: number;
  defaultTimeoutMs?: number;
  now?: () => number;
}

export interface SubagentStatusOverview {
  running: number;
  queued: number;
  maxConcurrent: number;
  maxQueued: number;
  total: number;
  jobs: AssistantSubagentJob[];
}

export interface SubagentCollectResult {
  completed: number;
  blocked: number;
  failed: number;
  cancelled: number;
  active: number;
  jobs: AssistantSubagentJob[];
  digest: string;
}

function isTerminalStatus(status: AssistantSubagentStatus): boolean {
  return status === "completed" || status === "blocked" || status === "failed" || status === "cancelled";
}

function clipText(raw: string, maxChars: number): string {
  const clean = raw.trim();
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1)}…`;
}

function defaultTitleFromTask(task: string): string {
  const firstLine = task.replace(/\r?\n/g, " ").trim();
  return clipText(firstLine || "后台子任务", MAX_TITLE_CHARS);
}

function formatMailboxSummary(job: AssistantSubagentJob): string {
  const label =
    job.status === "completed"
      ? "子任务已完成"
      : job.status === "blocked"
        ? "子任务遇阻待处理"
        : "子任务执行失败";
  const detail =
    job.status === "blocked"
      ? job.blockerReason || job.summary || "需要主人进一步指示"
      : job.status === "failed"
        ? job.error || job.summary || "执行过程中发生异常"
        : job.summary || job.output || "已完成";
  return `[${label}] ${job.title}（${job.jobId}）：${clipText(detail, MAX_SUMMARY_CHARS)}`;
}

/** Fail-closed default runner when no LLM/executor is wired (never fabricates fake completion text). */
const UNCONFIGURED_RUNNER: SubagentRunnerFn = async (_job, signal) => {
  if (signal.aborted) throw new Error("cancelled");
  return {
    status: "blocked",
    summary: "尚未配置子任务执行模型，已暂停等待模型接入。",
    blockerReason: "未配置可用模型（subagentRunner 未绑定 LLM）",
  };
};

interface ActiveExecution {
  controller: AbortController;
  timer: NodeJS.Timeout;
  timedOut: boolean;
}

export class AssistantSubagentEngine {
  private readonly runner: SubagentRunnerFn;
  private readonly mailbox?: TurnMailbox;
  private readonly onDeliver?: (delivery: SubagentMailboxDelivery) => void;
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;
  private readonly maxHistory: number;
  private readonly defaultTimeoutMs: number;
  private readonly now: () => number;

  private readonly jobs = new Map<string, AssistantSubagentJob>();
  private readonly pendingQueue: string[] = [];
  private readonly active = new Map<string, ActiveExecution>();
  private readonly deliveredJobIds = new Set<string>();
  private closed = false;

  constructor(opts: SubagentEngineOptions = {}) {
    this.runner = opts.runner ?? UNCONFIGURED_RUNNER;
    this.mailbox = opts.mailbox;
    this.onDeliver = opts.onDeliver;
    this.maxConcurrent = Math.max(1, Math.floor(opts.maxConcurrent ?? MAX_CONCURRENT_SUBAGENTS));
    this.maxQueued = Math.max(0, Math.floor(opts.maxQueued ?? MAX_QUEUED_SUBAGENTS));
    this.maxHistory = Math.max(1, Math.floor(opts.maxHistory ?? MAX_SUBAGENT_HISTORY));
    this.defaultTimeoutMs = Math.min(
      ASSISTANT_FIVE_LAYER_LIMITS.maxSubagentTimeoutMs,
      Math.max(MIN_SUBAGENT_TIMEOUT_MS, Math.floor(opts.defaultTimeoutMs ?? ASSISTANT_FIVE_LAYER_LIMITS.defaultSubagentTimeoutMs)),
    );
    this.now = opts.now ?? (() => Date.now());
  }

  /** Spawns a non-blocking isolated sub-agent job; validates channel & queue cap upfront. */
  spawn(params: SubagentSpawnParams): AssistantSubagentJob {
    if (this.closed) throw new Error("子任务引擎已关闭");
    const task = typeof params?.task === "string" ? params.task.trim() : "";
    if (!task) throw new Error("子任务内容不能为空");
    const channel = normalizeMailboxChannel(params.channel);

    const canStartNow = this.active.size < this.maxConcurrent;
    if (!canStartNow && this.pendingQueue.length >= this.maxQueued) {
      throw new Error(`并行子任务排队数已达上限（最多排队 ${this.maxQueued} 个），请等待部分任务完成或取消后再派发`);
    }

    const clampedTask = task.slice(0, MAX_SUBAGENT_TASK_CHARS);
    const title =
      typeof params.title === "string" && params.title.trim()
        ? clipText(params.title, MAX_TITLE_CHARS)
        : defaultTitleFromTask(clampedTask);
    const kind =
      typeof params.kind === "string" && params.kind.trim()
        ? params.kind.trim().slice(0, MAX_KIND_CHARS)
        : DEFAULT_SUBAGENT_KIND;
    const rawTimeout = typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) ? params.timeoutMs : this.defaultTimeoutMs;
    const timeoutMs = Math.min(ASSISTANT_FIVE_LAYER_LIMITS.maxSubagentTimeoutMs, Math.max(MIN_SUBAGENT_TIMEOUT_MS, Math.floor(rawTimeout)));

    const jobId = `sub_${randomUUID().replace(/-/g, "").slice(0, JOB_ID_HEX_CHARS)}`;
    const now = this.now();
    const job: AssistantSubagentJob = {
      jobId, title, task: clampedTask, kind,
      status: canStartNow ? "running" : "queued",
      phase: canStartNow ? "starting" : "queued",
      progressPct: PROGRESS_MIN_PCT,
      createdAt: now,
      ...(canStartNow ? { startedAt: now } : {}),
      timeoutMs,
      mailboxDelivered: false,
      channel,
      ...(params.meta && typeof params.meta === "object" && !Array.isArray(params.meta) ? { meta: { ...params.meta } } : {}),
    };
    this.jobs.set(jobId, job);

    if (canStartNow) this.launchJob(jobId);
    else this.pendingQueue.push(jobId);
    return { ...job };
  }

  private launchJob(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job || this.closed || isTerminalStatus(job.status)) return;
    const now = this.now();
    job.status = "running";
    job.phase = "running";
    job.startedAt = job.startedAt ?? now;

    const controller = new AbortController();
    const exec: ActiveExecution = {
      controller,
      timedOut: false,
      timer: setTimeout(() => {
        exec.timedOut = true;
        controller.abort(new Error(`子任务超时（${job.timeoutMs}ms）`));
      }, job.timeoutMs),
    };
    exec.timer.unref?.();
    this.active.set(jobId, exec);

    const reportProgress = (phase: string, progressPct?: number): void => {
      if (isTerminalStatus(job.status) || controller.signal.aborted) return;
      if (typeof phase === "string" && phase.trim()) job.phase = phase.trim().slice(0, MAX_PHASE_CHARS);
      if (typeof progressPct === "number" && Number.isFinite(progressPct)) {
        job.progressPct = Math.max(PROGRESS_MIN_PCT, Math.min(PROGRESS_MAX_PCT, Math.round(progressPct)));
      }
    };

    queueMicrotask(() => {
      if (this.closed || controller.signal.aborted || isTerminalStatus(job.status)) return;
      Promise.resolve()
        .then(() => this.runner({ ...job }, controller.signal, reportProgress))
        .then(
          (res) => this.settleJob(jobId, exec, { ok: true, res }),
          (err) => this.settleJob(jobId, exec, { ok: false, err }),
        );
    });
  }

  private settleJob(
    jobId: string,
    exec: ActiveExecution,
    outcome: { ok: true; res: SubagentRunOutput } | { ok: false; err: unknown },
  ): void {
    clearTimeout(exec.timer);
    if (this.active.get(jobId) === exec) this.active.delete(jobId);
    const job = this.jobs.get(jobId);
    if (!job) { this.drainQueue(); return; }
    if (job.status === "cancelled") { this.pruneHistory(); this.drainQueue(); return; }

    job.finishedAt = this.now();
    if (exec.timedOut) {
      job.status = "failed";
      job.phase = "timeout";
      job.error = `子任务执行超时（超过 ${job.timeoutMs}ms）`;
    } else if (exec.controller.signal.aborted) {
      job.status = "cancelled";
      job.phase = "cancelled";
    } else if (outcome.ok) {
      const resultStatus = outcome.res?.status === "blocked" ? "blocked" : "completed";
      job.status = resultStatus;
      job.phase = resultStatus;
      job.progressPct = resultStatus === "completed" ? PROGRESS_MAX_PCT : job.progressPct;
      if (typeof outcome.res?.summary === "string") job.summary = clipText(outcome.res.summary, MAX_SUMMARY_CHARS);
      if (typeof outcome.res?.output === "string") job.output = clipText(outcome.res.output, MAX_OUTPUT_CHARS);
      if (typeof outcome.res?.blockerReason === "string") job.blockerReason = clipText(outcome.res.blockerReason, MAX_SUMMARY_CHARS);
    } else {
      job.status = "failed";
      job.phase = "failed";
      const rawErr = outcome.err instanceof Error ? outcome.err.message : String(outcome.err ?? "未知错误");
      job.error = clipText(rawErr, MAX_ERROR_CHARS);
    }

    if (job.status === "completed" || job.status === "blocked" || job.status === "failed") {
      this.deliverToMailboxIdempotent(job);
    }
    this.pruneHistory();
    this.drainQueue();
  }

  private deliverToMailboxIdempotent(job: AssistantSubagentJob): void {
    if (this.deliveredJobIds.has(job.jobId)) return;
    this.deliveredJobIds.add(job.jobId);
    const summaryText = formatMailboxSummary(job);
    let mailboxEntryId: string | undefined;
    let deduplicated = false;
    if (this.mailbox) {
      try {
        const res = this.mailbox.enqueue({
          channel: job.channel || "main",
          text: summaryText,
          saveHash: `subagent:${job.jobId}`,
          meta: {
            kind: "subagent_result",
            internalSystemWake: true,
            jobId: job.jobId,
            status: job.status,
            title: job.title,
          },
        });
        mailboxEntryId = res.entry.id;
        deduplicated = res.deduplicated;
        job.mailboxDelivered = true;
      } catch { /* delivery errors remain isolated */ }
    } else {
      job.mailboxDelivered = true;
    }
    try { this.onDeliver?.({ job: { ...job }, summaryText, mailboxEntryId, deduplicated }); } catch { /* isolated */ }
  }

  private drainQueue(): void {
    if (this.closed) return;
    while (this.active.size < this.maxConcurrent && this.pendingQueue.length > 0) {
      const nextId = this.pendingQueue.shift()!;
      const job = this.jobs.get(nextId);
      if (!job || isTerminalStatus(job.status)) continue;
      this.launchJob(nextId);
    }
  }

  private pruneHistory(): void {
    const terminal: AssistantSubagentJob[] = [];
    for (const j of this.jobs.values()) if (isTerminalStatus(j.status)) terminal.push(j);
    if (terminal.length <= this.maxHistory) return;
    terminal.sort((a, b) => (a.finishedAt ?? a.createdAt) - (b.finishedAt ?? b.createdAt));
    const excess = terminal.length - this.maxHistory;
    for (let i = 0; i < excess; i += 1) {
      const victim = terminal[i]!;
      this.jobs.delete(victim.jobId);
      this.deliveredJobIds.delete(victim.jobId);
    }
  }

  status(jobId: string): AssistantSubagentJob | null;
  status(): SubagentStatusOverview;
  status(jobId?: string): AssistantSubagentJob | null | SubagentStatusOverview {
    if (typeof jobId === "string" && jobId.trim()) {
      const found = this.jobs.get(jobId.trim());
      return found ? { ...found } : null;
    }
    const list = [...this.jobs.values()].map((j) => ({ ...j })).sort((a, b) => b.createdAt - a.createdAt);
    return {
      running: this.active.size, queued: this.pendingQueue.length,
      maxConcurrent: this.maxConcurrent, maxQueued: this.maxQueued,
      total: list.length, jobs: list,
    };
  }

  cancel(jobId: string): AssistantSubagentJob | null {
    const id = typeof jobId === "string" ? jobId.trim() : "";
    const job = this.jobs.get(id);
    if (!job) return null;
    if (isTerminalStatus(job.status)) return { ...job };

    const qIdx = this.pendingQueue.indexOf(id);
    if (qIdx >= 0) this.pendingQueue.splice(qIdx, 1);

    job.status = "cancelled";
    job.phase = "cancelled";
    job.finishedAt = this.now();

    const exec = this.active.get(id);
    if (exec) {
      clearTimeout(exec.timer);
      this.active.delete(id);
      exec.controller.abort(new Error("cancelled"));
    }
    this.pruneHistory();
    this.drainQueue();
    return { ...job };
  }

  collect(opts: { jobIds?: readonly string[]; includeActive?: boolean } = {}): SubagentCollectResult {
    const filterIds = opts.jobIds?.length ? new Set(opts.jobIds.map((s) => s.trim()).filter(Boolean)) : null;
    const jobs: AssistantSubagentJob[] = [];
    let completed = 0, blocked = 0, failed = 0, cancelled = 0, active = 0;

    for (const j of this.jobs.values()) {
      if (filterIds && !filterIds.has(j.jobId)) continue;
      if (!opts.includeActive && !isTerminalStatus(j.status)) { active += 1; continue; }
      jobs.push({ ...j });
      if (j.status === "completed") completed += 1;
      else if (j.status === "blocked") blocked += 1;
      else if (j.status === "failed") failed += 1;
      else if (j.status === "cancelled") cancelled += 1;
      else active += 1;
    }

    jobs.sort((a, b) => a.createdAt - b.createdAt);
    const lines = jobs.map((j) => `- [${j.status}] ${j.title}（${j.jobId}）：${j.summary || j.blockerReason || j.error || j.phase}`);
    const digest = lines.length > 0
      ? `汇总 ${jobs.length} 个子任务（完成 ${completed}、阻断 ${blocked}、失败 ${failed}、取消 ${cancelled}${active ? `、进行中 ${active}` : ""}）：\n${lines.join("\n")}`
      : "暂无可汇总的子任务结果。";
    return { completed, blocked, failed, cancelled, active, jobs, digest };
  }

  async waitForIdle(timeoutMs = WAIT_IDLE_DEFAULT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.active.size > 0 || this.pendingQueue.length > 0) {
      if (Date.now() > deadline) throw new Error("waitForIdle timed out");
      await new Promise((r) => setTimeout(r, WAIT_IDLE_POLL_MS));
    }
  }

  close(): void {
    this.closed = true;
    this.pendingQueue.length = 0;
    for (const [id, exec] of this.active.entries()) {
      clearTimeout(exec.timer);
      exec.controller.abort(new Error("engine_closed"));
      const job = this.jobs.get(id);
      if (job && !isTerminalStatus(job.status)) {
        job.status = "cancelled";
        job.phase = "cancelled";
        job.finishedAt = this.now();
      }
    }
    this.active.clear();
  }
}
