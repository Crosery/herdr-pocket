/** The two demo viewers share one in-memory model of the host's update RPCs. */
import type { HostTools, HostToolId, ToolUpdateItemResult, ToolUpdateJobSnapshot } from "./deviceContracts.ts";
import type { ToolUpdateMethods } from "./toolUpdateContracts.ts";

const components: HostToolId[] = ["hc", "herdr", "app", "uniflo", "hostd"];

function copyInventory(source: HostTools) {
  const { guard } = source;
  return {
    ...source,
    latest: { ...source.latest },
    guard: {
      autoInstall: false,
      staged: { ...guard?.staged },
      deferred: [...(guard?.deferred ?? [])],
      ...(guard?.hostd ? { hostd: { ...guard.hostd } } : {}),
    },
  };
}

export function createDemoToolUpdates(initial: Record<string, HostTools>) {
  const hosts = new Map(Object.entries(initial));
  const jobs = new Map<string, ToolUpdateJobSnapshot>();
  let serial = 0;

  function inventory(id: string) {
    const tools = hosts.get(id) ?? {
      hc: "0.7.0",
      uniflo: "1.3.0",
      latest: { hc: "0.7.0", uniflo: "1.3.0", hostd: "0.2.25", checkedAt: Date.now() },
    };
    hosts.set(id, tools);
    return copyInventory(tools);
  }

  function check(id: string, hostVersion: string) {
    const tools = inventory(id);
    tools.latest.checkedAt = Date.now();
    hosts.set(id, tools);
    return { hostVersion, tools: inventory(id) };
  }

  function status(id: string, { jobId }: ToolUpdateMethods["tools.updateStatus"]["params"] = {}): ToolUpdateJobSnapshot | null {
    const job = jobs.get(id);
    if (!job || (jobId && job.jobId !== jobId)) return null;
    return {
      ...job,
      targets: [...job.targets],
      completed: job.completed.map((item) => ({ ...item })),
      tools: inventory(id),
    };
  }

  function update(hostId: string, hostVersion: string, { targets: requested, mode }: ToolUpdateMethods["tools.update"]["params"] = {}) {
    if (mode === "automatic") throw new Error("这台电脑未开启自动安装");
    if (mode !== undefined && mode !== "fleet") throw new Error("未知的更新模式");
    const tools = inventory(hostId);
    const { guard } = tools;
    const targets = [
      ...new Set(
        Array.isArray(requested) && requested.length
          ? requested.filter((id) => components.includes(id))
          : components.filter((id) => id !== "hostd" && tools[id]),
      ),
    ];
    targets.sort((a, b) => Number(a === "hostd") - Number(b === "hostd"));
    const startedAt = Date.now();
    const jobId = `tu-demo-${++serial}`;
    const handoffId = `${jobId}-restart`;
    let version = hostVersion;
    const completed = targets.map((id): ToolUpdateItemResult => {
      const fromVersion = id === "hostd" ? hostVersion : tools[id];
      const toVersion = tools.latest[id] ?? fromVersion;
      const item = { id, fromVersion, toVersion };
      guard.deferred = guard.deferred.filter((target) => target !== id);
      if (!fromVersion || !toVersion) return { ...item, ok: false, status: "failed", message: `未安装 ${id}` };
      if (fromVersion === toVersion) return { ...item, ok: true, status: "up_to_date", message: `${id} 已是最新版本` };
      // The desktop demo is in use. Keep hostd behind it just like the host's idle queue.
      if (mode && (id === "app" || (id === "hostd" && guard.deferred.length))) {
        guard.deferred.push(id);
        return { ...item, ok: false, status: "deferred", message: `${id} 等待空闲后更新` };
      }
      if (id === "hostd") {
        version = toVersion;
        guard.hostd = { id: handoffId, fromVersion, toVersion, status: "healthy" };
        return { ...item, ok: true, status: "restarting", handoffId, message: "正在重启后台服务" };
      }
      if (id === "hc" || id === "uniflo") {
        if (mode) {
          guard.staged[id] = toVersion;
          return { ...item, ok: true, status: "staged", message: `${id} v${toVersion} 已暂存，下次启动生效` };
        }
        delete guard.staged[id];
      }
      tools[id] = toVersion;
      return { ...item, ok: true, status: "updated", message: `${id} 已更新到 ${toVersion}` };
    });
    hosts.set(hostId, tools);
    jobs.set(hostId, {
      jobId,
      ...(targets.includes("hostd") ? { handoffId } : {}),
      running: false,
      targets,
      completed,
      tools,
      hostVersion,
      startedAt,
      finishedAt: Date.now(),
    });
    return { snapshot: status(hostId, { jobId })!, version };
  }
  return { inventory, check, update, status };
}
