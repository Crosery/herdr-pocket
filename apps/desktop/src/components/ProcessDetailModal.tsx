import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ChevronRight,
  Clock,
  Copy,
  Cpu,
  FolderOpen,
  HardDrive,
  Radio,
  RefreshCw,
  Terminal,
  X,
} from "lucide-react";
import type { Agent, AgentProcessDetail, AgentProcessInfo, ConvEvent } from "@herdr-pocket/protocol";
import { copyToClipboard } from "../lib/bridge";
import { rpcCall } from "../lib/relay";
import { formatProcessCpu, formatProcessElapsed, formatProcessRss } from "./ChatRuntimePinBar";
import { useToast } from "./PocketUI";
import "../styles/runtime-dock.css";

export const OPEN_PROCESS_DETAIL_EVENT = "pocket:open-process-detail";
export const PROCESS_DETAIL_RPC_TIMEOUT_MS = 6_000;
const RECENT_EVENTS_CACHE_MAX_AGENTS = 32;
const RECENT_EVENTS_MAX_PER_AGENT = 120;
const CLIENT_OUTPUT_MAX_CHARS = 12_000;

const COMMAND_TOOLS = new Set([
  "run_command",
  "runcommand",
  "bash",
  "exec",
  "shell",
  "command",
  "execute_command",
  "run_shell_command",
  "terminal",
]);

// The mounted chat owns the array. A second strong tail outlived history
// eviction and kept tool results and inline media alive for closed tabs.
const recentEventsByAgent = new Map<string, {
  sessionKey: string | null | undefined;
  events: WeakRef<readonly ConvEvent[]>;
}>();

/** Borrow the original array. Only allocate a short tail when a process is opened. */
export function publishAgentRecentEventsForProcessDetail(
  agentKey: string | null | undefined,
  events: readonly ConvEvent[],
  sessionKey?: string | null,
): void {
  const key = agentKey?.trim();
  if (!key) return;
  recentEventsByAgent.delete(key);
  if (!events?.length || typeof WeakRef === "undefined") return;
  recentEventsByAgent.set(key, { sessionKey, events: new WeakRef(events) });
  if (recentEventsByAgent.size > RECENT_EVENTS_CACHE_MAX_AGENTS) {
    const oldest = recentEventsByAgent.keys().next().value;
    if (oldest !== undefined) recentEventsByAgent.delete(oldest);
  }
}

export function recentProcessEvents(agentKey: string, sessionKey?: string | null): readonly ConvEvent[] {
  const entry = recentEventsByAgent.get(agentKey);
  if (!entry || entry.sessionKey !== sessionKey) return [];
  const events = entry.events.deref();
  return events?.slice(-RECENT_EVENTS_MAX_PER_AGENT) ?? [];
}

/** Dispatches a targeted request to open the pane-centered Process Detail Modal for one instance. */
export function requestOpenProcessDetail(agentKey: string, proc: AgentProcessInfo): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<{ agentKey: string; process: AgentProcessInfo }>(OPEN_PROCESS_DETAIL_EVENT, {
      detail: { agentKey, process: proc },
    }),
  );
}

/** Translates POSIX/Windows process state code into a clear Chinese label. */
export function formatProcessStateLabel(state?: string, alive = true): string {
  if (!alive) return "已结束";
  const code = (state ?? "").trim().toUpperCase()[0];
  switch (code) {
    case "R":
      return "运行中";
    case "S":
    case "I":
      return "运行待命";
    case "D":
    case "U":
      return "I/O 等待";
    case "T":
      return "已暂停";
    case "Z":
      return "僵尸态";
    default:
      return state ? `状态 ${state}` : "运行中";
  }
}

function extractToolCommand(input: unknown): string {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("{")) {
      try {
        return extractToolCommand(JSON.parse(trimmed));
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    const raw =
      rec.CommandLine ??
      rec.command ??
      rec.cmd ??
      rec.script ??
      rec.input ??
      (Array.isArray(rec.argv) ? rec.argv.join(" ") : undefined);
    if (typeof raw === "string") return raw.trim();
  }
  return "";
}

function tokenizeProcessQuery(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s/\\:=,"'`()[\]{};|&]+/)
    .filter(
      (tok) =>
        tok.length >= 3 &&
        !["node", "bash", "zsh", "sh", "env", "usr", "bin", "opt", "local", "lib", "var", "tmp", "users", "home"].includes(tok),
    );
}

/**
 * Matches a clicked runtime process against recent ChatUI shell tool calls/results
 * so older hosts or PTY-bound processes still surface rich command execution output.
 */
export function correlateClientCommandOutput(
  proc: Pick<AgentProcessInfo, "pid" | "name" | "command">,
  events: readonly ConvEvent[],
): { output: string; outputSource: string; outputTruncated: boolean } | null {
  if (!events || events.length === 0) return null;
  const results = new Map<string, string>();
  for (const ev of events) {
    if (ev.kind === "tool_result" && ev.call_id && typeof ev.output === "string") {
      results.set(ev.call_id, ev.output);
    }
  }
  const tokens = new Set<string>([
    ...tokenizeProcessQuery(proc.name),
    ...tokenizeProcessQuery(proc.command),
  ]);
  if (tokens.size === 0 && proc.name) tokens.add(proc.name.toLowerCase());

  let best: { score: number; idx: number; toolName: string; cmd: string; output: string } | null = null;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    if (ev.kind !== "tool_call") continue;
    const norm = (ev.name ?? "").trim().split(/[:.]|__/).pop()?.toLowerCase() ?? "";
    if (!COMMAND_TOOLS.has(norm)) continue;
    const cmd = extractToolCommand(ev.input);
    if (!cmd) continue;
    const cmdLower = cmd.toLowerCase();
    let score = 0;
    if (proc.pid > 0 && cmdLower.includes(String(proc.pid))) score += 8;
    for (const tok of tokens) {
      if (cmdLower.includes(tok)) score += tok.length >= 6 ? 3 : 2;
    }
    if (score === 0) continue;
    const out = ev.call_id ? (results.get(ev.call_id) ?? "") : "";
    if (out.trim()) score += 2;
    if (!best || score > best.score || (score === best.score && i > best.idx)) {
      best = { score, idx: i, toolName: ev.name || norm, cmd, output: out };
    }
  }
  if (!best) return null;
  const truncated = best.output.length > CLIENT_OUTPUT_MAX_CHARS;
  const sliced = truncated ? best.output.slice(-CLIENT_OUTPUT_MAX_CHARS) : best.output;
  const body = sliced.trim() ? sliced : "（命令正在执行中，暂未收到终端输出）";
  return {
    output: `$ ${best.cmd}\n\n${body}`,
    outputSource: `对话命令记录 · ${best.toolName}`,
    outputTruncated: truncated,
  };
}

export interface ProcessDetailModalCardProps {
  baseProcess: AgentProcessInfo;
  detail: AgentProcessDetail | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onClose: () => void;
  onSelectChild?: (child: AgentProcessInfo) => void;
  onCopyText: (label: string, text: string) => void;
}

/**
 * Pure inner modal card displaying live telemetry, full command line, child processes,
 * and execution output for one runtime process. Exported separately for SSR & unit tests.
 */
export function ProcessDetailModalCard({
  baseProcess,
  detail,
  loading,
  error,
  onRefresh,
  onClose,
  onSelectChild,
  onCopyText,
}: ProcessDetailModalCardProps) {
  const pid = detail?.pid ?? baseProcess.pid;
  const ppid = detail?.ppid ?? baseProcess.ppid;
  const name = detail?.name || baseProcess.name;
  const command = detail?.command || baseProcess.command || name;
  const alive = detail ? detail.alive : true;
  const stateLabel = formatProcessStateLabel(detail?.state ?? baseProcess.state, alive);
  const elapsed = formatProcessElapsed(detail?.elapsedSec ?? baseProcess.elapsedSec);
  const cpu = formatProcessCpu(detail?.cpuPct ?? baseProcess.cpuPct);
  const rss = formatProcessRss(detail?.rssKb ?? baseProcess.rssKb);
  const ports = detail?.ports?.length ? detail.ports : (baseProcess.ports ?? []);
  const children = detail?.children ?? [];
  const stdioTargets = detail?.stdioTargets ?? [];
  const output = detail?.output;
  const outputSource = detail?.outputSource;

  return (
    <div
      className="proc-modal-card"
      role="dialog"
      aria-modal="false"
      aria-label={`进程 ${name}（PID ${pid}）执行详情`}
      data-testid="process-detail-modal"
      onClick={(e) => e.stopPropagation()}
    >
      <header className="proc-modal-head">
        <div className="proc-modal-title-wrap">
          <span className={`proc-modal-ic${alive ? "" : " is-exited"}`} aria-hidden>
            <Activity size={14} />
          </span>
          <div className="proc-modal-title-copy">
            <div className="proc-modal-title-row">
              <span className="proc-modal-name truncate" title={name}>
                {name}
              </span>
              <span className="proc-modal-pid mono num">PID {pid}</span>
              <span className={`proc-modal-state${alive ? " is-alive" : " is-exited"}`}>{stateLabel}</span>
            </div>
            {detail?.startedAt ? (
              <span className="proc-modal-sub mono truncate">启动于 {detail.startedAt}</span>
            ) : null}
          </div>
        </div>
        <div className="proc-modal-head-acts">
          <button
            type="button"
            className="proc-modal-icon-btn"
            title="刷新进程状态与输出"
            aria-label="刷新进程状态与输出"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw size={13} className={loading ? "spin" : undefined} />
          </button>
          <button
            type="button"
            className="proc-modal-icon-btn is-close"
            title="关闭弹窗 (Esc)"
            aria-label="关闭进程详情弹窗"
            data-testid="process-detail-close-btn"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </header>

      <div className="proc-modal-body">
        <div className="proc-modal-metrics">
          <span className="proc-modal-chip mono num">PPID {ppid}</span>
          {elapsed ? (
            <span className="proc-modal-chip mono num">
              <Clock size={11} aria-hidden />
              <span>{elapsed}</span>
            </span>
          ) : null}
          {cpu ? (
            <span className="proc-modal-chip mono num">
              <Cpu size={11} aria-hidden />
              <span>CPU {cpu}</span>
            </span>
          ) : null}
          {rss ? (
            <span className="proc-modal-chip mono num">
              <HardDrive size={11} aria-hidden />
              <span>{rss}</span>
            </span>
          ) : null}
          {ports.map((port) => (
            <span key={port} className="proc-modal-chip is-port mono num">
              <Radio size={11} aria-hidden />
              <span>:{port}</span>
            </span>
          ))}
        </div>

        {detail?.cwd ? (
          <div className="proc-modal-cwd">
            <FolderOpen size={12} aria-hidden />
            <span className="mono truncate" title={detail.cwd}>
              {detail.cwd}
            </span>
          </div>
        ) : null}

        <section className="proc-modal-sec">
          <div className="proc-modal-sec-head">
            <span className="proc-modal-sec-title">
              <Terminal size={12} aria-hidden />
              <span>完整命令</span>
            </span>
            <button
              type="button"
              className="proc-modal-copy-btn"
              onClick={() => onCopyText("命令", command)}
            >
              <Copy size={11} aria-hidden />
              <span>复制</span>
            </button>
          </div>
          <pre className="proc-modal-cmd mono">{command}</pre>
        </section>

        <section className="proc-modal-sec is-output">
          <div className="proc-modal-sec-head">
            <span className="proc-modal-sec-title">
              <span>进程执行结果</span>
              {outputSource ? <span className="proc-modal-source-pill mono">{outputSource}</span> : null}
              {detail?.outputTruncated ? <span className="proc-modal-trunc-tag">仅展示末尾片段</span> : null}
            </span>
            {output ? (
              <button
                type="button"
                className="proc-modal-copy-btn"
                onClick={() => onCopyText("输出", output)}
              >
                <Copy size={11} aria-hidden />
                <span>复制输出</span>
              </button>
            ) : null}
          </div>

          {loading && !output ? (
            <div className="proc-modal-empty">
              <RefreshCw size={12} className="spin" aria-hidden />
              <span>正在读取进程执行详情与输出…</span>
            </div>
          ) : output ? (
            <pre className="proc-modal-output mono" data-testid="process-detail-output">
              {output}
            </pre>
          ) : (
            <div className="proc-modal-empty">
              <span>
                {error
                  ? error
                  : "当前进程直接输出到交互终端或管道，暂无独立的落盘日志输出；可切换到终端视图实时查看。"}
              </span>
              {stdioTargets.length > 0 ? (
                <div className="proc-modal-stdio">
                  {stdioTargets.map((st, idx) => (
                    <span key={`${st.fd}-${idx}`} className="proc-modal-stdio-chip mono truncate" title={st.target}>
                      {st.fd} → {st.target}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          )}
        </section>

        {children.length > 0 ? (
          <section className="proc-modal-sec">
            <div className="proc-modal-sec-head">
              <span className="proc-modal-sec-title">子进程（{children.length}）</span>
            </div>
            <div className="proc-modal-children">
              {children.map((child) => (
                <button
                  key={child.pid}
                  type="button"
                  className="proc-modal-child-btn"
                  onClick={() => onSelectChild?.(child)}
                >
                  <span className="proc-modal-child-name truncate">{child.name}</span>
                  <span className="proc-modal-pid mono num">PID {child.pid}</span>
                  <ChevronRight size={12} aria-hidden />
                </button>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Mounted inside each instance `.v3-pane` (or mobile agent detail container) so clicking any
 * process row centers the execution detail modal relative to THAT exact instance window.
 */
export function ProcessDetailModalHost({ agent }: { agent: Agent }) {
  const toast = useToast();
  const [selectedProc, setSelectedProc] = useState<AgentProcessInfo | null>(null);
  const [detail, setDetail] = useState<AgentProcessDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqIdRef = useRef(0);

  const fetchDetail = useCallback(
    async (proc: AgentProcessInfo) => {
      const reqId = ++reqIdRef.current;
      setLoading(true);
      setError(null);

      // Immediate client-side command correlation so something useful renders with 0ms flash
      const clientMatch = correlateClientCommandOutput(proc, recentProcessEvents(agent.key, agent.sessionKey));
      if (clientMatch) {
        setDetail((prev) =>
          prev && prev.pid === proc.pid && prev.output
            ? prev
            : {
                pid: proc.pid,
                ppid: proc.ppid,
                name: proc.name,
                command: proc.command,
                state: proc.state,
                elapsedSec: proc.elapsedSec,
                cpuPct: proc.cpuPct,
                rssKb: proc.rssKb,
                ports: proc.ports,
                alive: true,
                output: clientMatch.output,
                outputSource: clientMatch.outputSource,
                outputTruncated: clientMatch.outputTruncated,
                capturedAt: Date.now(),
              },
        );
      }

      try {
        const res = await rpcCall(
          agent.deviceId,
          "agent.process.detail",
          { agent: agent.key, pid: proc.pid },
          PROCESS_DETAIL_RPC_TIMEOUT_MS,
        );
        if (reqIdRef.current !== reqId) return;
        const merged: AgentProcessDetail =
          res.output || !clientMatch
            ? res
            : {
                ...res,
                output: clientMatch.output,
                outputSource: clientMatch.outputSource,
                outputTruncated: clientMatch.outputTruncated,
              };
        setDetail(merged);
      } catch (e) {
        if (reqIdRef.current !== reqId) return;
        const msg = (e as Error)?.message || "读取进程详情失败";
        if (!clientMatch) {
          setError(/unknown|unsupported|not found/i.test(msg) ? "当前宿主机 hostd 暂未支持进程实时详情（升级 hostd 后可查看完整日志）" : msg);
        }
      } finally {
        if (reqIdRef.current === reqId) setLoading(false);
      }
    },
    [agent.deviceId, agent.key, agent.sessionKey],
  );

  useEffect(() => {
    setSelectedProc(null);
    setDetail(null);
    setError(null);
    setLoading(false);
  }, [agent.key]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOpen = (ev: Event) => {
      const payload = (ev as CustomEvent<{ agentKey?: string; process?: AgentProcessInfo }>).detail;
      if (!payload || payload.agentKey !== agent.key || !payload.process) return;
      setSelectedProc(payload.process);
      setDetail(null);
      void fetchDetail(payload.process);
    };
    window.addEventListener(OPEN_PROCESS_DETAIL_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_PROCESS_DETAIL_EVENT, onOpen);
  }, [agent.key, fetchDetail]);

  useEffect(() => {
    if (!selectedProc || typeof window === "undefined") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setSelectedProc(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [selectedProc]);

  const handleCopy = useCallback(
    (label: string, text: string) => {
      void copyToClipboard(text).then((ok) => toast(ok ? `已复制${label}` : `复制${label}失败`, !ok));
    },
    [toast],
  );

  const selected = useMemo(() => selectedProc, [selectedProc]);
  if (!selected) return null;

  return (
    <div
      className="proc-modal-overlay"
      data-testid="process-detail-overlay"
      onClick={() => setSelectedProc(null)}
    >
      <ProcessDetailModalCard
        baseProcess={selected}
        detail={detail}
        loading={loading}
        error={error}
        onRefresh={() => void fetchDetail(selected)}
        onClose={() => setSelectedProc(null)}
        onSelectChild={(child) => {
          setSelectedProc(child);
          setDetail(null);
          void fetchDetail(child);
        }}
        onCopyText={handleCopy}
      />
    </div>
  );
}
