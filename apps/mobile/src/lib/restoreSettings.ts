import type { RpcMethod, RpcParams, RpcResult } from "@herdr-pocket/protocol";

// No UI or platform imports. Both clients must edit the same per-computer policy.
type RestoreMode = "working_first" | "working_only";
type Policy = { autoResume: boolean; autoResumeMode: RestoreMode; autoContinueOnRestart: boolean };
type Settings = Policy & { autoResumeLocked?: boolean; autoResumeModeLocked?: boolean; autoContinueLocked?: boolean };
type Snapshot = { settings: Settings | null; busy: boolean; legacy: boolean; error: string };
type Method = "restore.settings.get" | "restore.settings.set" | "restore.list";
type Request = (host: string, method: Method, params: Partial<Policy> | { includeUnifloRecent: false }) => Promise<unknown>;

// Keep the two newer method names local until all protocol builds include them.
export function restoreRequest(send: <M extends RpcMethod>(host: string, method: M, params: RpcParams<M>) => Promise<RpcResult<M>>): Request {
  return (host, method, params) => send(host, method as RpcMethod, params as RpcParams<RpcMethod>);
}

export const restoreCopy = {
  resume: "重启后自动恢复运行中会话",
  continue: "恢复后自动继续中断的任务",
  about: "电脑或后台服务重启后，自动找回重启前正在运行的会话。",
  continueAbout: "恢复后请助理继续未完成的工作。关闭后只恢复会话，等你发消息再继续。",
  offline: "电脑上线后即可查看和修改该电脑的恢复设置。",
  legacy: "这台电脑的版本较旧，只能查看自动恢复状态。请升级电脑端后再修改。",
  locked: "此项由电脑端管理。",
  modes: [
    { value: "working_first", label: "优先恢复运行中会话", about: "先恢复进行中的任务，再恢复空闲会话。" },
    { value: "working_only", label: "仅恢复运行中会话", about: "空闲会话保留在历史记录里，需要时手动恢复。" },
  ] as const,
};

function mode(value: unknown): value is RestoreMode {
  return value === "working_first" || value === "working_only";
}

const locks = {
  autoResume: "autoResumeLocked",
  autoResumeMode: "autoResumeModeLocked",
  autoContinueOnRestart: "autoContinueLocked",
} as const;

function parseSettings(raw: unknown, legacy: boolean): Settings {
  const state = raw as Partial<Settings> | null;
  if (typeof state?.autoResume !== "boolean" || (!legacy && (!mode(state.autoResumeMode) ||
    typeof state.autoContinueOnRestart !== "boolean" || Object.values(locks).some((key) =>
      state[key] !== undefined && typeof state[key] !== "boolean")))) {
    throw new Error("Invalid recovery policy");
  }
  return legacy ? { autoResume: state.autoResume, autoResumeMode: "working_first", autoContinueOnRestart: true } : state as Settings;
}

/** A new instance for each pairing and computer isolates late replies without a global cache. */
export function createRestoreSettings(host: string, request: Request) {
  let current: Snapshot = { settings: null, busy: false, error: "", legacy: false };
  const listeners = new Set<() => void>();
  const update = (patch: Partial<Snapshot>) => {
    current = { ...current, ...patch };
    for (const notify of listeners) notify();
  };
  function disabled(field: keyof Policy) {
    const s = current.settings;
    return current.busy || current.legacy || !s || !!s[locks[field]] || (field !== "autoResume" && !s.autoResume);
  }
  async function load() {
    if (!host || current.busy) return;
    update({ busy: true, error: "" });
    try {
      let raw: unknown;
      let legacy = false;
      try {
        raw = await request(host, "restore.settings.get", {});
      } catch (err) {
        const failure = err as { code?: string; message?: string } | null;
        if (failure?.code !== "unsupported" && !/^unknown method\b/i.test(failure?.message ?? "")) throw err;
        legacy = true;
        raw = await request(host, "restore.list", { includeUnifloRecent: false });
      }
      update({ settings: parseSettings(raw, legacy), legacy, busy: false });
    } catch {
      update({ settings: null, busy: false, legacy: false, error: "读取失败，请检查电脑连接后重试。" });
    }
  }
  async function save(patch: Partial<Policy>) {
    const fields = Object.keys(patch) as (keyof Policy)[];
    if (fields.length !== 1) return;
    const field = fields[0]!;
    if (!Object.hasOwn(locks, field) || disabled(field) || current.settings?.[field] === patch[field]) return;
    if (field === "autoResumeMode" ? !mode(patch[field]) : typeof patch[field] !== "boolean") return;
    update({ busy: true, error: "" });
    try {
      const settings = parseSettings(await request(host, "restore.settings.set", patch), false);
      update({ settings, busy: false, error: settings[field] === patch[field] ? "" : "电脑未应用此更改，请重新读取设置。" });
    } catch {
      update({ busy: false, error: "未能确认保存结果，重新读取后可查看电脑上的实际设置。" });
    }
  }
  return {
    snapshot: () => current,
    subscribe(notify: () => void) { listeners.add(notify); return () => { listeners.delete(notify); }; },
    disabled, load, save,
    selectMode(value: string) { if (mode(value)) return save({ autoResumeMode: value }); },
  };
}

export function createDemoRestoreSettings() {
  const byHost = new Map<string, Policy>();
  return (host: string, method: string, params?: unknown): Policy => {
    const state = byHost.get(host) ?? { autoResume: true, autoResumeMode: "working_first", autoContinueOnRestart: true };
    if (method === "restore.settings.set") {
      const patch = params as Partial<Policy>;
      if (typeof patch?.autoResume === "boolean") state.autoResume = patch.autoResume;
      if (mode(patch?.autoResumeMode)) state.autoResumeMode = patch.autoResumeMode;
      if (typeof patch?.autoContinueOnRestart === "boolean") state.autoContinueOnRestart = patch.autoContinueOnRestart;
      byHost.set(host, state);
    }
    return { ...state };
  };
}
