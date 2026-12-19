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
    return { reachable: false, note: "当前运行环境不支持网络探测，已通过 URL 契约校验" };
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
      note: "浏览器端直连受 CORS 限制或服务暂未监听（实际执行由宿主机发起）；URL 契约有效",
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
      label: "中继与主机 RPC 就绪度",
      tone: "warn",
      detail: "尚未连接中继服务器，连接后即可下发桌面行动链指令",
    });
  } else if (isMockServer(server)) {
    items.push({
      id: "relay-hostd-rpc",
      label: "中继与主机 RPC 就绪度",
      tone: "warn",
      detail: "当前处于本地演示模式（Mock），切换到真实中继与在线电脑后可执行桌面操控",
    });
  } else if (link !== "online") {
    items.push({
      id: "relay-hostd-rpc",
      label: "中继与主机 RPC 就绪度",
      tone: "warn",
      detail: `中继当前未在线（状态：${link}），待重连后自动恢复`,
    });
  } else if (!host || !host.online) {
    items.push({
      id: "relay-hostd-rpc",
      label: "中继与主机 RPC 就绪度",
      tone: "warn",
      detail: host ? `主机「${host.name || host.id}」当前离线` : "尚未检测到在线电脑主机（hostd）",
    });
  } else {
    const t0 = performance.now();
    try {
      const probe = deps.probeHostInfo ?? ((id, ms) => rpcCall(id, "host.info", {}, ms));
      const info = await probe(host.id, ACTION_CHAIN_SELFTEST_RPC_TIMEOUT_MS);
      const ms = Math.max(1, Math.round(performance.now() - t0));
      items.push({
        id: "relay-hostd-rpc",
        label: "中继与主机 RPC 就绪度",
        tone: "pass",
        detail: `主机「${info.name || host.name || host.id}」（${info.platform} · v${info.version}）RPC 响应正常（${ms}ms）`,
      });
    } catch (err) {
      items.push({
        id: "relay-hostd-rpc",
        label: "中继与主机 RPC 就绪度",
        tone: "warn",
        detail: `主机「${host.name || host.id}」RPC 探测未完成：${(err as Error).message || "超时"}`,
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
      detail: `参数契约有效（${summaryParts.join(" · ")}）`,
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
    label: "安全硬闸门与两参数契约自检",
    tone: passedCount === builtIn.length ? "pass" : "fail",
    detail:
      passedCount === builtIn.length
        ? `${passedCount}/${builtIn.length} 项通过：默认拦截删除/支付/密码/外发、人工动鼠即刻让权、拒绝凭据泄漏`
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
