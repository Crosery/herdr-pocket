import { createHash } from "node:crypto";
import {
  ACTION_CHAIN_API_TIMEOUT_MS, ACTION_CHAIN_PROBE_BUDGET_MS, ACTION_CHAIN_PROBE_TRANSIT_MS,
  ACTION_CHAIN_QUICK_TIMEOUT_HINT, actionChainProbeTimeoutMs,
  type ActionChainProbeParams, type ActionChainProbeResult,
} from "@herdr-pocket/protocol";
import { redactPluginSecrets, redactPluginSecretsDeep } from "./pluginRuntime.ts";

type Probe = (params: ActionChainProbeParams, rpcDeadlineMs: number) => Promise<ActionChainProbeResult>;

/** Per assistant, never process-global. Only the last *authenticated success* can be
 * replayed, for one decision cycle. Host-local auth changes are opaque to the relay. */
export class ActionChainProbeCoordinator {
  private readonly flights = new Map<string, Promise<ActionChainProbeResult>>();
  private last?: { key: string; expires: number; result: ActionChainProbeResult };

  async run(
    host: { id: string; name: string }, params: ActionChainProbeParams,
    probe: Probe, now: () => number = Date.now, opts?: { allowCachedSuccess?: boolean },
  ): Promise<ActionChainProbeResult> {
    const allowCachedSuccess = opts?.allowCachedSuccess !== false;
    const timeoutMs = actionChainProbeTimeoutMs(params.timeoutMs);
    const key = createHash("sha256")
      .update(JSON.stringify([host.id, params.backend, params.apiKey, timeoutMs])).digest("hex");
    if (allowCachedSuccess && this.last?.key === key && this.last.expires > now()) return { ...this.last.result };
    const pending = this.flights.get(key);
    if (pending) return { ...await pending };
    const secrets = params.apiKey ? [params.apiKey] : [];
    const flight = Promise.resolve().then(async () => {
      try {
        const raw = await probe({ ...params, timeoutMs }, timeoutMs + ACTION_CHAIN_PROBE_TRANSIT_MS);
        const result = redactPluginSecretsDeep(raw, secrets);
        if (result.ok && params.apiKey && allowCachedSuccess) {
          this.last = { key, expires: now() + ACTION_CHAIN_API_TIMEOUT_MS, result };
        }
        return result;
      } catch (err) {
        if ((err as { code?: string })?.code === "timeout" && timeoutMs <= ACTION_CHAIN_PROBE_BUDGET_MS) {
          return { ok: false, quickTimeout: true as const, latencyMs: timeoutMs + ACTION_CHAIN_PROBE_TRANSIT_MS,
            provider: params.backend.provider, model: params.backend.model, error: ACTION_CHAIN_QUICK_TIMEOUT_HINT };
        }
        const message = (err as Error).message || "宿主机连通测试失败";
        const friendly = /unknown method|unsupported/i.test(message)
          ? `电脑「${host.name}」的 hostd 版本较旧，升级至最新版后即可在线测试连通`
          : message;
        return {
          ok: false, latencyMs: 0, provider: params.backend.provider, model: params.backend.model,
          error: redactPluginSecrets(friendly, secrets),
        };
      } finally {
        this.flights.delete(key);
      }
    });
    this.flights.set(key, flight);
    return { ...await flight };
  }
}
