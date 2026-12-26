import { openCuRecoveryHint, type RpcParams, type RpcResult } from "@herdr-pocket/protocol";
import { raceWithAbortSignal } from "./raceWithAbortSignal.ts";

export const ASSISTANT_CU_AGENT_KEY = "__assistant__";
const OPENCU_STOP_HINT = "你已急停桌面操控，原会话不能恢复。请先关闭已停止的窗口，等你明确授权后才能开启新会话。禁止自动重试。";
const OPENCU_INSTALL_HINT = "桌面引擎未就绪，请先在「设置 › 插件中心 › OpenCU」安装。";

// Share one resident bridge status deadline with the legacy cu.devices fallback.
export const CU_DEVICE_DEADLINE_MS = 6_000;
type DeviceRead = <M extends "cu.status" | "cu.devices">(
  id: string, method: M, params: RpcParams<M>, timeoutMs: number,
) => Promise<RpcResult<M>>;

export async function describeOpenCuHost(id: string, name: string, read: DeviceRead, signal?: AbortSignal): Promise<string> {
  const deadline = new AbortController();
  const cancel = signal ? AbortSignal.any([deadline.signal, signal]) : deadline.signal;
  const end = performance.now() + CU_DEVICE_DEADLINE_MS;
  const remaining = () => Math.max(1, Math.floor(end - performance.now()));
  const timer = setTimeout(() => deadline.abort(), CU_DEVICE_DEADLINE_MS);
  const title = `电脑：${name} | device=${id}`;
  try {
    if (cancel.aborted) throw new Error("cancelled");
    let status = await raceWithAbortSignal(read(id, "cu.status", { includeDevices: true }, CU_DEVICE_DEADLINE_MS), cancel);
    const refreshing = status.refreshing === true;
    if (refreshing && (!status.devices?.length ||
        (status.platform === "macos" && status.windowMoveConsentAlways === undefined)) && !cancel.aborted) {
      try {
        // Join the host's cold SWR probe once. The first answer is already
        // authoritative about desktop readiness, even if ADB times out.
        const detail = await raceWithAbortSignal(read(id, "cu.status", { includeDevices: true, forceRefresh: true }, remaining()), cancel);
        status = { ...status, ...detail, devices: detail.devices ?? status.devices };
      } catch {
        if (signal?.aborted) throw new Error("cancelled");
      }
    }
    let host = status.devices?.find(d => d.kind === "host");
    let android = status.devices?.filter(d => d.kind === "android");
    if (status.enabled && !refreshing && !host && !cancel.aborted) {
      try {
        ({ host, android } = await raceWithAbortSignal(read(id, "cu.devices", {}, remaining()), cancel));
      } catch {
        if (signal?.aborted) throw new Error("cancelled");
        // A legacy device-list failure must not erase the available status.
      }
    }
    const ready = status.desktopReady ?? status.installed;
    const own = (target: string) => status.sessions?.find(s => s.target === target && s.agentKey === ASSISTANT_CU_AGENT_KEY);
    const available = (target: string) => !own(target) || own(target)?.ownership === "agentWorking";
    const stopped = own("host")?.ownership === "stoppedByPerson";
    const lines = [
      `${title} | platform=${status.platform} | enabled=${status.enabled ? "yes" : "no"} | desktopReady=${ready ? "yes" : "no"} | installed=${status.installed ? "yes" : "no"} | version=${status.version ?? "未知"}`,
    ];
    if (!status.enabled) lines.push("OpenCU 桌面操控插件尚未开启，请在「设置 › 插件中心」开启 OpenCU。");
    else if (stopped) lines.push(OPENCU_STOP_HINT);
    else if (!available("host")) lines.push("桌面操控已暂停，等待人工交还。");
    else if (!ready) lines.push(OPENCU_INSTALL_HINT);
    if (host) {
      lines.push(`桌面目标：${host.id} (${host.label}, online=${ready && host.online ? "yes" : "no"}, supported=${host.supported ? "yes" : "no"})`);
    }
    if (status.enabled && ready && available("host") && status.supported !== false && (!host || (host.online && host.supported))) {
      lines.push(`桌面已就绪，可直接使用 device=${id}，target=host`);
    }
    if (status.windowMoveConsentAlways !== undefined) lines.push(`窗口移入持久授权：${status.windowMoveConsentAlways ? "已开启" : "未开启"}`);
    if (!android?.length) lines.push(android ? "Android 设备：无" : "Android 设备：未获取");
    for (const d of android ?? []) {
      const usable = status.enabled && status.androidReady !== false && d.online && d.supported && available(d.id);
      lines.push(`Android 设备：${d.id} (${d.label}, online=${d.online ? "yes" : "no"}, supported=${d.supported ? "yes" : "no"})` +
        (usable ? `，可直接使用 device=${id}，target=${d.id}` : ""));
    }
    return lines.join("\n");
  } catch {
    if (signal?.aborted) throw new Error("cancelled");
    return `${title} | OpenCU 状态查询${deadline.signal.aborted ? "超时" : "失败"}`;
  } finally {
    clearTimeout(timer);
  }
}

export function computerUseRecovery(r: RpcResult<"cu.act">, requestedTool?: string): { out: string; step: string } | undefined {
  if (r.ownership === "stoppedByPerson" || r.errorCode === "STOPPED_BY_PERSON" || r.errorCode === "USER_STOPPED") {
    return { out: OPENCU_STOP_HINT, step: "桌面操控已急停" };
  }
  if (r.errorCode === "SCREEN_LOCKED") {
    return { out: "屏幕已锁定，请在电脑上解锁后再继续。", step: "等待解锁" };
  }
  if (r.ownership === "agentHandoff" || r.errorCode === "USER_TAKEN_OVER" || (r.ownership === "user" && !r.ok)) {
    return {
      out: "桌面操控已暂停。请你在电脑上处理后点「交还 AI」，再用 get_app_state 重新查看界面。",
      step: "等待人工交还桌面",
    };
  }
  if (r.ok && !r.isError) return;
  if (r.platform === "android") return;
  const hint = openCuRecoveryHint(r.errorCode, r.tool ?? requestedTool);
  if (hint) return { out: hint, step: "桌面操控已暂停" };
  if (r.errorCode === "NOT_INSTALLED") return { out: OPENCU_INSTALL_HINT, step: "需要安装桌面引擎" };
  const reason = `${r.errorCode ?? ""} ${r.errorMessage ?? ""}`;
  if (/unknown[ _]tool|tool\b.*\bnot found|工具不存在/i.test(reason)) {
    return { out: "当前引擎不支持这个工具。用 list_apps 查应用，或用 get_app_state 传入 app 查看窗口。", step: "工具不可用" };
  }
  if (/permission_denied|accessibility|ax_permission|screen.?record|辅助功能|屏幕录制/i.test(reason)) {
    return {
      out: "桌面操控缺少权限。请你在「设置 › 插件中心 › OpenCU」点击「一键 Setup 并打开系统授权」，按提示授权后重新检查。",
      step: "等待你授权桌面操控",
    };
  }
}
