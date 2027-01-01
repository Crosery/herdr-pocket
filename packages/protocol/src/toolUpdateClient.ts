/** Shared viewer-side update transaction. Only reads are retried. */
import type {
  GuardedUpdateMode,
  HostdUpdateReceipt,
  HostToolId,
  HostTools,
  ToolUpdateItemResult,
  ToolUpdateJobSnapshot,
} from "./deviceContracts.ts";
import type { ToolUpdateMethods } from "./toolUpdateContracts.ts";

// Keep the existing desktop restart budget and the existing mobile/desktop progress cadence.
export const TOOL_UPDATE_TIMEOUT_MS = 180_000;
const POLL_MS = 1_200;
const READ_TIMEOUT_MS = 8_000;
const SEND_TIMEOUT_MS = 20_000;
const MANUAL_WAIT_MS = 3_000;

type UpdateMethod = keyof ToolUpdateMethods;
export type ToolUpdateRpc = <M extends UpdateMethod>(
  hostId: string,
  method: M,
  params: ToolUpdateMethods[M]["params"],
  timeoutMs: number,
) => Promise<ToolUpdateMethods[M]["result"]>;

export interface ToolUpdateOutcome {
  status: "completed" | "deferred" | "failed" | "unsupported";
  message: string;
  snapshot?: ToolUpdateJobSnapshot;
  receipt?: HostdUpdateReceipt;
}

export interface ToolUpdateClientOptions {
  hostId: string;
  targets: readonly HostToolId[];
  mode?: GuardedUpdateMode;
  /** Explicit user-initiated manual force-update skips host busy deferral (ignored in fleet/automatic modes). */
  force?: boolean;
  /** Required for guarded updates. Automatic callers supply the just-read host.info, not a saved version. */
  tools?: HostTools;
  fromVersion?: string;
  targetVersion?: string;
  rpc: ToolUpdateRpc;
  /** Attach to a manual request that already returned a job. Never submit it again. */
  initial?: ToolUpdateJobSnapshot;
  onProgress?: (snapshot: ToolUpdateJobSnapshot, restarting: boolean) => void;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export function supportsGuardedUpdates(tools?: HostTools | null): boolean {
  return typeof tools?.guard?.autoInstall === "boolean";
}

const CONTROL_RPC_LABELS: Record<string, string> = {
  "browser.act": "浏览器自动化操作中",
  "browser.run": "浏览器脚本执行中",
  "cu.act": "桌面操控执行中",
  "cu.install": "桌面操控组件安装中",
  "cu.setup": "桌面操控初始化中",
  "actionChain.run": "行动链执行中",
  "acp.prompt": "本地智能体对话中",
  "portal.input": "远程界面交互中",
};

/**
 * Translates internal machine busy-reason codes (e.g. `agent:working(1)`, `control_rpc:browser.act`)
 * into concise plain-Chinese labels for user-facing banners, tooltips, and deferral messages.
 */
export function formatHostBusyReason(code: string): string {
  const clean = code.trim();
  if (!clean) return "";
  const agentMatch = /^agent:working\((\d+)\)$/.exec(clean);
  if (agentMatch) return `${agentMatch[1]} 个智能体正在运行`;
  if (clean === "agent:working") return "智能体正在运行";
  if (clean.startsWith("control_rpc:")) {
    const method = clean.slice("control_rpc:".length);
    return CONTROL_RPC_LABELS[method] ?? "远程操控执行中";
  }
  if (clean === "upload:active") return "文件上传中";
  if (clean.startsWith("pty:creating")) return "终端启动中";
  if (clean.startsWith("terminal:sending")) return "终端指令发送中";
  if (clean.startsWith("session:waking")) return "会话唤醒中";
  if (clean === "tool_update:component") return "组件升级中";
  return "正在处理活跃任务";
}

export function formatHostBusyReasons(reasons: readonly string[] | undefined | null): string {
  if (!Array.isArray(reasons) || reasons.length === 0) return "";
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const raw of reasons) {
    if (typeof raw !== "string") continue;
    const label = formatHostBusyReason(raw);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
  }
  return labels.join("、");
}

function version(value: string | undefined): string {
  return value?.trim().replace(/^v/i, "") ?? "";
}

function timerDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function validItem(item: ToolUpdateItemResult): boolean {
  switch (item.status) {
    case "failed":
    case "deferred":
      return true;
    case "updated":
    case "up_to_date":
      return item.ok === true;
    case "restarting":
      return item.id === "hostd" && item.ok === true;
    case "staged":
      return (item.id === "hc" || item.id === "uniflo") && item.ok === true && !!item.toVersion?.trim();
    default:
      return false;
  }
}

function resultMessage(items: ToolUpdateItemResult[]): string {
  return items.map((item) => item.message || `${item.id}：${item.status}`).join("；");
}

/** If the last status reply was lost to a restart, prove every other target from its live or staged version. */
function recoveredItem(
  id: Exclude<HostToolId, "hostd">,
  previous: HostTools | undefined,
  live: HostTools,
): ToolUpdateItemResult | undefined {
  const expected = version(previous?.latest?.[id]);
  if (!expected) return;
  if (version(live[id]?.match(/\d+(?:\.\d+)+(?:-[\w.-]+)?/)?.[0]) === expected) {
    return { id, status: "updated", ok: true, toVersion: expected, message: `${id} 已更新至 v${expected}` };
  }
  if ((id === "hc" || id === "uniflo") && version(live.guard?.staged?.[id]) === expected) {
    return { id, status: "staged", ok: true, toVersion: expected, message: `${id} v${expected} 已暂存，下次启动生效` };
  }
}

export async function runToolUpdate(options: ToolUpdateClientOptions): Promise<ToolUpdateOutcome> {
  const { hostId, mode, signal } = options;
  const targets = [...new Set(options.targets)].sort((a, b) => Number(a === "hostd") - Number(b === "hostd"));
  const now = options.now ?? (() => performance.now());
  const deadline = now() + TOOL_UPDATE_TIMEOUT_MS;
  const check = () => {
    if (signal?.aborted) throw new Error("已停止跟踪更新");
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error("等待更新确认超时，请重新检查该电脑的组件状态");
    return remaining;
  };
  const wait = async () => {
    const ms = Math.min(POLL_MS, check());
    await (options.sleep ? options.sleep(ms) : timerDelay(ms, signal));
    check();
  };
  async function call<M extends UpdateMethod>(method: M, params: ToolUpdateMethods[M]["params"]): Promise<ToolUpdateMethods[M]["result"]> {
    const ms = Math.min(check(), method === "tools.update" ? SEND_TIMEOUT_MS : READ_TIMEOUT_MS);
    // Release the viewer immediately on link change or unmount, even with a stuck native transport.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: () => void;
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => reject(new Error("已停止跟踪更新"));
      signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => reject(new Error("组件更新请求超时")), ms);
    });
    try {
      const value = await Promise.race([options.rpc(hostId, method, params, ms), interrupted]);
      check();
      return value;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort!);
    }
  }

  let snapshot: ToolUpdateJobSnapshot | undefined;
  let receipt: HostdUpdateReceipt | undefined;
  const result = (status: ToolUpdateOutcome["status"], message: string): ToolUpdateOutcome => ({
    status,
    message,
    ...(snapshot ? { snapshot } : {}),
    ...(receipt ? { receipt } : {}),
  });
  const failed = (message: string) => result("failed", message);
  const unsupported = () => result("unsupported", "该电脑未启用安全更新能力，请在本机更新后台服务");
  try {
    if (!hostId || !targets.length) return failed("没有可更新的组件");
    if (mode && !supportsGuardedUpdates(options.tools)) return unsupported();
    if (mode === "automatic" && options.tools?.guard?.autoInstall !== true) return unsupported();
    let from = version(options.fromVersion);
    let to = version(options.targetVersion);
    let inventory = options.tools;
    if (mode === "fleet") {
      // A host can have changed since the settings list was rendered, or while waiting for its batch.
      const info = await call("host.info", {});
      if (!supportsGuardedUpdates(info?.tools)) return unsupported();
      if (info.tools?.guard?.hostd?.rollbackPending) return failed("该电脑正在等待回滚");
      if (info.tools?.guard?.hostd?.status === "armed")
        return result("deferred", "该电脑正在核验上一次重启，请稍后重试");
      if (from && version(info.version) !== from) return failed("后台版本已变化，请刷新后重试");
      from = version(info.version);
      inventory = info.tools;
    }
    // Reserve the job and handoff id before hostd can leave. The initial write is deliberately outside the poll loop.
    snapshot =
      options.initial ??
      (await call("tools.update", {
        targets,
        waitMs: mode ? 0 : MANUAL_WAIT_MS,
        ...(mode ? { mode } : {}),
        ...(options.force && !mode ? { force: true } : {}),
      }));
    if (!snapshot?.jobId?.trim()) return failed("主机未返回更新任务编号");
    const jobId: string = snapshot.jobId;
    const includesHost = targets.includes("hostd");
    let ticket = snapshot.handoffId;
    let watchReceipt = false;
    from ||= version(snapshot.hostVersion);
    for (;;) {
      check();
      if (
        !snapshot ||
        snapshot.jobId !== jobId ||
        targets.some((id) => !snapshot!.targets.includes(id)) ||
        (includesHost && from && version(snapshot.hostVersion) !== from)
      )
        return failed("主机更新任务已变化");
      const host = includesHost ? snapshot.completed.find((item) => item.id === "hostd") : undefined;
      ticket ??= snapshot.handoffId ?? host?.handoffId;
      if ((snapshot.handoffId && snapshot.handoffId !== ticket) || (host?.handoffId && host.handoffId !== ticket)) {
        return failed("重启回执编号与任务不符");
      }
      const items = snapshot.completed.filter((item) => targets.includes(item.id));
      if (typeof snapshot.running !== "boolean" || items.some((item) => !validItem(item)))
        return failed("无法核验组件更新结果");
      if (!snapshot.running) {
        if (targets.some((id) => items.filter((item) => item.id === id).length !== 1))
          return failed("主机返回的组件结果不完整");
        const errors = items.filter((item) => item.status === "failed" || (!item.ok && item.status !== "deferred"));
        if (errors.length) return failed(resultMessage(errors));
        if (items.some((item) => item.status === "deferred")) return result("deferred", resultMessage(items));
        if (
          host?.status === "up_to_date" &&
          ((to && version(snapshot.hostVersion) !== to) ||
            (host.toVersion && version(host.toVersion) !== version(snapshot.hostVersion)))
        ) {
          return failed("后台报告的版本与预期不符");
        }
        if (!host || host.status === "up_to_date") return result("completed", resultMessage(items));
        if (host.status !== "restarting" && host.status !== "updated") return failed("主机未确认后台更新状态");
        if (!ticket && !mode) return result("deferred", "已发送重启请求，旧版后台不支持回执，请重连后检查版本");
        if (
          !ticket ||
          (host.fromVersion && version(host.fromVersion) !== from) ||
          (to && host.toVersion && version(host.toVersion) !== to)
        ) {
          return failed("后台更新版本或回执与任务不符");
        }
        to ||= version(host.toVersion);
        watchReceipt = true;
      }
      options.onProgress?.(snapshot, watchReceipt);
      if (!watchReceipt) {
        await wait();
        try {
          const next: ToolUpdateJobSnapshot | null = await call("tools.updateStatus", { jobId });
          if (next) {
            snapshot = next;
            continue;
          }
          if (!includesHost || !ticket) return failed("主机已找不到原更新任务，请重新检查");
          watchReceipt = true;
        } catch {
          check();
          if (!includesHost || !ticket) continue;
          // Switch to receipt observation once status polling fails during a host restart
          // so subsequent ticks avoid firing two timed-out RPCs per poll cycle.
          watchReceipt = true;
        }
      }
      // A running job can disappear with the old process. A relay device version never proves a clean restart.
      const info = await call("host.info", {}).catch(() => undefined);
      check();
      const proof = info?.tools?.guard?.hostd;
      if (!proof || proof.id !== ticket) {
        // An unconfirmed watchdog can withdraw its ticket and restore the previous one.
        // Only the original release can still answer for this running job. Return to its
        // single-flight status poll, never to the write or to an unscoped current job.
        if (snapshot.running && from && version(info?.version) === from) {
          receipt = undefined;
          watchReceipt = false;
        }
        if (watchReceipt) await wait();
        continue;
      }
      receipt = proof;
      if (!from || version(proof.fromVersion) !== from || !proof.toVersion || (to && version(proof.toVersion) !== to)) {
        return failed("后台重启回执的版本不匹配");
      }
      to ||= version(proof.toVersion);
      if (proof.rollbackPending) return failed("后台健康检查未通过，正在等待空闲后回滚");
      if (proof.status === "armed") {
        watchReceipt = true;
        await wait();
        continue;
      }
      if (proof.status === "deferred") return result("deferred", "后台繁忙，重启已推迟");
      if (proof.status === "rolled_back") return failed(`后台升级未生效，已回滚至 v${from}`);
      if (proof.status !== "healthy") return failed("后台重启失败或更新任务已被替换");
      if (version(info?.version) !== to) return failed("后台运行版本与重启回执不符");
      const confirmed: ToolUpdateItemResult[] = [];
      for (const id of targets) {
        if (id === "hostd") continue;
        const item = items.find((i) => i.id === id) ?? recoveredItem(id, inventory, info!.tools!);
        if (!item?.ok || !validItem(item) || item.status === "failed" || item.status === "deferred")
          return failed(`未能核验 ${id} 的更新结果`);
        confirmed.push(item);
      }
      const message = `后台已升级至 v${to} 并通过健康检查`;
      confirmed.push({
        id: "hostd",
        ok: true,
        status: "updated",
        message,
        fromVersion: from,
        toVersion: to,
        handoffId: ticket,
      });
      snapshot = {
        ...snapshot,
        running: false,
        current: undefined,
        currentMessage: undefined,
        completed: confirmed,
        tools: info!.tools!,
        hostVersion: to,
      };
      return result("completed", resultMessage(confirmed));
    }
  } catch (err) {
    return failed((err as Error)?.message || "无法确认组件更新结果");
  }
}
