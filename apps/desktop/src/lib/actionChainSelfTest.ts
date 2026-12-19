/**
 * Non-intrusive live self-test runner for the Action-Chain fast decision plugin.
 *
 * Never injects mouse/keyboard events or changes window focus. Checks:
 *   1. Relay & Hostd RPC readiness (`host.info` read-only liveness probe when online)
 *   2. Decision backend draft schema validation & optional HTTP reachability probe
 *   3. Built-in two-argument contract & safety hard-gate self-check
 */
import {
  runActionChainBuiltInSelfCheck,
  validateActionChainBackendDraft,
  type ActionChainBackendDraft,
  type DecisionBackendConfig,
} from "@herdr-pocket/protocol";
import { isMockServer } from "./mock";
import { rpcCall } from "./relay";
import { liveStore, settingsStore } from "./store";

/** Bounded timeout for read-only `host.info` RPC liveness probe during self-test. */
export const ACTION_CHAIN_SELFTEST_RPC_TIMEOUT_MS = 5_000;

/** Bounded timeout for read-only decision endpoint HEAD reachability probe. */
export const ACTION_CHAIN_SELFTEST_PROBE_TIMEOUT_MS = 4_000;

export type ActionChainSelfTestTone = "pass" | "warn" | "fail";

export interface ActionChainSelfTestItem {
  id: string;
  label: string;
  tone: ActionChainSelfTestTone;
  detail: string;
}

export interface ActionChainSelfTestReport {
  ranAt: number;
  elapsedMs: number;
  items: ActionChainSelfTestItem[];
}

export interface ActionChainSelfTestDeps {
  server?: string;
  link?: string;
  host?: { id: string; name: string; online: boolean } | null;
  probeHostInfo?: (hostId: string, timeoutMs: number) => Promise<{ name: string; platform: string; version: string }>;
  probeEndpoint?: (url: string, timeoutMs: number) => Promise<{ reachable: boolean; status?: number; note: string }>;
}

async function defaultProbeEndpoint(
  url: string,
  timeoutMs: number,
): Promise<{ reachable: boolean; status?: number; note: string }> {
  if (typeof fetch !== "function") {
    return { reachable: false, note: "当前环境暂不支持网络探测，地址格式有效" };
  }
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      method: "HEAD",
      credentials: "omit",
      cache: "no-store",
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    const ms = Math.max(1, Math.round(performance.now() - t0));
    return { reachable: true, status: res.status, note: `服务地址可达（HTTP ${res.status}，${ms}ms）` };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "AbortError") {
      return { reachable: false, note: `探测超时（>${timeoutMs}ms），请检查决策服务是否运行或本机网络` };
    }
    return {
      reachable: false,
      note: "浏览器暂无法直连（执行时由电脑发起），地址格式有效",
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runActionChainLiveSelfTest(
  draft: ActionChainBackendDraft,
  savedBackend: DecisionBackendConfig | null | undefined,
  deps: ActionChainSelfTestDeps = {},
): Promise<ActionChainSelfTestReport> {
  const started = performance.now();
  const items: ActionChainSelfTestItem[] = [];

  // 1. Relay & Hostd RPC readiness
  const server = deps.server !== undefined ? deps.server : settingsStore.get().server;
  const link = deps.link !== undefined ? deps.link : liveStore.get().link;
  const host =
    deps.host !== undefined
      ? deps.host
      : (() => {
          const all = Object.values(liveStore.get().devices).filter((d) => d.kind === "host");
          const online = all.find((d) => d.online);
          return online ?? all[0] ?? null;
        })();

  if (!server) {
    items.push({
      id: "relay-hostd-rpc",
      label: "电脑连接状态",
      tone: "warn",
      detail: "尚未连接中继服务器，连接后即可执行桌面操作",
    });
  } else if (isMockServer(server)) {
    items.push({
      id: "relay-hostd-rpc",
      label: "电脑连接状态",
      tone: "warn",
      detail: "当前为演示模式，连接真实中继与在线电脑后可用",
    });
  } else if (link !== "online") {
    items.push({
      id: "relay-hostd-rpc",
      label: "电脑连接状态",
      tone: "warn",
      detail: `中继当前未在线（状态：${link}），待重连后自动恢复`,
    });
  } else if (!host || !host.online) {
    items.push({
      id: "relay-hostd-rpc",
      label: "电脑连接状态",
      tone: "warn",
      detail: host ? `电脑「${host.name || host.id}」当前离线` : "暂无在线电脑",
    });
  } else {
    const t0 = performance.now();
    try {
      const probe = deps.probeHostInfo ?? ((id, ms) => rpcCall(id, "host.info", {}, ms));
      const info = await probe(host.id, ACTION_CHAIN_SELFTEST_RPC_TIMEOUT_MS);
      const ms = Math.max(1, Math.round(performance.now() - t0));
      items.push({
        id: "relay-hostd-rpc",
        label: "电脑连接状态",
        tone: "pass",
        detail: `电脑「${info.name || host.name || host.id}」（${info.platform} · v${info.version}）电脑连接正常（${ms}ms）`,
      });
    } catch (err) {
      items.push({
        id: "relay-hostd-rpc",
        label: "电脑连接状态",
        tone: "warn",
        detail: `电脑「${host.name || host.id}」连接探测未完成：${(err as Error).message || "超时"}`,
      });
    }
  }

  // 2. Decision backend schema & reachability
  const draftCheck = validateActionChainBackendDraft(draft, savedBackend);
  if (!draftCheck.ok) {
    items.push({
      id: "backend-schema",
      label: "决策模型与协议校验",
      tone: "fail",
      detail: draftCheck.message,
    });
  } else {
    const b = draftCheck.backend;
    const summaryParts = [
      `协议 ${b.provider}`,
      b.model ? `模型 ${b.model}` : "默认模型",
      b.apiKeyEnv ? `凭据变量 ${b.apiKeyEnv}` : "未指定凭据变量",
    ];
    items.push({
      id: "backend-schema",
      label: "决策模型与协议校验",
      tone: "pass",
      detail: `参数格式有效（${summaryParts.join(" · ")}）`,
    });

    if (b.baseUrl) {
      const probe = deps.probeEndpoint ?? defaultProbeEndpoint;
      const reach = await probe(b.baseUrl, ACTION_CHAIN_SELFTEST_PROBE_TIMEOUT_MS);
      items.push({
        id: "backend-reachability",
        label: "决策服务地址连通性",
        tone: reach.reachable ? "pass" : "warn",
        detail: reach.note,
      });
    } else {
      items.push({
        id: "backend-reachability",
        label: "决策服务地址连通性",
        tone: "warn",
        detail: "未填写自定义决策服务地址，运行时将使用宿主机默认设置",
      });
    }
  }

  // 3. Built-in safety-gate & contract self-check
  const builtIn = runActionChainBuiltInSelfCheck();
  const passedCount = builtIn.filter((c) => c.ok).length;
  items.push({
    id: "builtin-safety-schema",
    label: "安全拦截与参数自检",
    tone: passedCount === builtIn.length ? "pass" : "fail",
    detail:
      passedCount === builtIn.length
        ? `${passedCount}/${builtIn.length} 项通过：默认拦截删除/支付/密码/外发、移动鼠标即刻让权、拒绝凭据泄漏`
        : `${passedCount}/${builtIn.length} 项通过：${builtIn
            .filter((c) => !c.ok)
            .map((c) => c.label)
            .join("、")} 异常`,
  });

  return {
    ranAt: Date.now(),
    elapsedMs: Math.max(1, Math.round(performance.now() - started)),
    items,
  };
}
