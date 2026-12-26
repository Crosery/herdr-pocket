/**
 * Dual-Layer Decision Architecture:
 *   Layer 1 (Upper Tier — Short-Horizon Tactical Goal Planner):
 *     Observes real screen/browser JPEG frame + structured state excerpt and emits a
 *     semantic short-horizon tactical goal along with multi-candidate declarative actions.
 *     Supports both:
 *       - Deterministic offline Strategy Planner (zero API key required for CI)
 *       - Live OpenAI-compatible Multimodal LLM Planner via env or explicit endpoint
 *         with balanced-brace JSON parsing, strict anti-wash validation, and proxy support.
 *
 *   Layer 2 (Lower Tier — Multi-Step Action Chain Executor):
 *     Compiles the short-horizon tactical goal into validated `ActionChainRunParams`
 *     and executes it through `runActionChain()` on the real `BrowserActionDriver` or
 *     `OpenCuActionDriver`, honoring real configured `DecisionBackend` and `safetyPolicy`.
 */
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { performance } from "node:perf_hooks";
import {
  ACTION_CHAIN_DEFAULT_MAX_WALL_MS,
  type ActionChainActionDef,
  type ActionChainRunParams,
  type ActionChainRunResult,
  type ActionChainSafetyPolicy,
  type ActionChainTargetConfig,
  type DecisionBackendConfig,
} from "@herdr-pocket/protocol";
import {
  resolveProxyUrlForTarget,
  type DecisionBackend,
  type DecisionRequest,
  type DecisionResponse,
  type MockDecisionPolicyFn,
} from "./decisionBackend.ts";
import type { ActionChainTargetDriver } from "./desktopDriver.ts";
import { runActionChain, type ActionChainExecutorDeps } from "./executor.ts";

export const DUAL_LAYER_LLM_DEFAULT_TIMEOUT_MS = 12_000;
export const DUAL_LAYER_LLM_MAX_RESPONSE_BYTES = 1_048_576;
const DUAL_LAYER_KEEPALIVE_MAX_SOCKETS = 4;
const DUAL_LAYER_KEEPALIVE_MSECS = 30_000;

export type TacticalPlannerSource = "strategy" | "llm" | "strategy_fallback";

export interface ShortHorizonTacticalGoal {
  /** Short tactical goal identifier for logging and metrics. */
  id: string;
  /** Human-readable short-horizon objective passed into `ActionChainRunParams.goal`. */
  objective: string;
  /** Tactical rationale explaining why this short-horizon plan was selected. */
  rationale: string;
  /** Compiled declarative actions for the lower-tier Action Chain Executor. */
  actions: ActionChainActionDef[];
  /** Primary action ID to execute for this tactical cycle. */
  chosenActionId: string;
  /** Optional target candidate matcher (matches DOM/AX candidate `rawId` or `label`). */
  targetMatch?: {
    rawId?: string;
    labelIncludes?: string;
  };
  /** Optional done check after executing one tactical step/batch (defaults to single-cycle handback). */
  completeAfterAction?: boolean;
  /** Planner origin (`strategy` offline adapter vs `llm` live endpoint vs `strategy_fallback`). */
  plannerSource: TacticalPlannerSource;
  /** Populated honestly whenever `plannerSource === "strategy_fallback"` due to LLM error or invalid output. */
  llmFallbackReason?: string;
  /** Upper-tier planning latency in milliseconds. */
  plannerMs: number;
}

export interface TacticalPlanInput<TState> {
  state: TState;
  frameJpegBase64?: string;
  history: readonly string[];
  signal?: AbortSignal;
}

export interface ShortHorizonPlanner<TState> {
  readonly name: string;
  plan(input: TacticalPlanInput<TState>): Promise<ShortHorizonTacticalGoal>;
  close?(): void;
}

export interface LiveLlmPlannerConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  bypassProxy?: boolean;
  /** When true (default), gracefully falls back to the offline strategy planner if the LLM errors or returns invalid output. */
  fallbackOnError?: boolean;
}

/**
 * Reads optional live LLM tactical planner configuration strictly from environment variables
 * (never hardcodes secrets; returns `null` when unconfigured so CI runs deterministically offline).
 */
export function resolveLiveLlmPlannerConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): LiveLlmPlannerConfig | null {
  const scoped = Boolean(env.ACTION_CHAIN_LLM_BASE_URL || env.ACTION_CHAIN_LLM_API_KEY);
  const baseUrl = (scoped ? env.ACTION_CHAIN_LLM_BASE_URL : env.OPENAI_BASE_URL)?.trim();
  const apiKey = (scoped ? env.ACTION_CHAIN_LLM_API_KEY : env.OPENAI_API_KEY)?.trim();
  const model = (env.ACTION_CHAIN_LLM_MODEL || env.OPENAI_MODEL || "gpt-4o-mini").trim();
  if (!baseUrl || !apiKey) return null;
  const rawTimeout = Number(env.ACTION_CHAIN_LLM_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout >= 500
      ? Math.round(rawTimeout)
      : DUAL_LAYER_LLM_DEFAULT_TIMEOUT_MS;
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiKey,
    model,
    timeoutMs,
    ...(env.ACTION_CHAIN_LLM_BYPASS_PROXY === "1" ? { bypassProxy: true } : {}),
    fallbackOnError: env.ACTION_CHAIN_LLM_STRICT !== "1",
  };
}

function normalizeChatCompletionsUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(clean)) return clean;
  if (/\/v1$/i.test(clean)) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

/**
 * Extracts the first valid JSON plain object from text using balanced-brace depth scanning
 * with full JSON string literal & backslash-escape awareness (handles braces inside strings,
 * escaped quotes, markdown fences, and trailing braces/commentary cleanly).
 */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const candidatesToScan: string[] = [];
  const fenceMatches = trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi);
  for (const m of fenceMatches) {
    if (m[1]?.trim()) candidatesToScan.push(m[1].trim());
  }
  candidatesToScan.push(trimmed);

  for (const source of candidatesToScan) {
    let i = 0;
    while (i < source.length) {
      const start = source.indexOf("{", i);
      if (start < 0) break;

      let depth = 0;
      let inString = false;
      let escaped = false;
      let matchedEnd = -1;

      for (let j = start; j < source.length; j += 1) {
        const ch = source[j]!;
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === "{") {
          depth += 1;
        } else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            matchedEnd = j;
            break;
          }
        }
      }

      if (matchedEnd > start) {
        const slice = source.slice(start, matchedEnd + 1);
        try {
          const parsed = JSON.parse(slice) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          // Continue scanning for a later balanced JSON object
        }
        i = start + 1;
      } else {
        i = start + 1;
      }
    }
  }
  return null;
}

/**
 * Live Multimodal LLM Tactical Planner over persistent Keep-Alive HTTP/HTTPS (with full proxy support).
 *
 * Strict Anti-Wash Contract:
 * If the LLM returns empty content, malformed JSON, missing `chosenActionId`, or an out-of-bounds
 * action ID not present in `allowedIds`, this planner NEVER silently substitutes the baseline action
 * while labeling `plannerSource: "llm"`. Instead, it throws (when `fallbackOnError === false`) or
 * honestly labels `plannerSource: "strategy_fallback"` with a concrete `llmFallbackReason`.
 */
export class LiveLlmTacticalPlanner<TState> implements ShortHorizonPlanner<TState> {
  readonly name: string;
  readonly viaProxy: boolean;
  private readonly endpointUrl: string;
  private readonly config: LiveLlmPlannerConfig;
  private readonly fallback: ShortHorizonPlanner<TState>;
  private readonly stateSummarizer: (state: TState) => string;
  private readonly proxyUrl: URL | null;
  private readonly httpAgent: http.Agent;
  private readonly httpsAgent: https.Agent;

  constructor(opts: {
    config: LiveLlmPlannerConfig;
    fallback: ShortHorizonPlanner<TState>;
    stateSummarizer: (state: TState) => string;
    env?: NodeJS.ProcessEnv;
  }) {
    this.config = opts.config;
    this.endpointUrl = normalizeChatCompletionsUrl(opts.config.baseUrl);
    this.proxyUrl = resolveProxyUrlForTarget(
      new URL(this.endpointUrl),
      { provider: "openai_json", bypassProxy: opts.config.bypassProxy },
      opts.env ?? process.env,
    );
    this.viaProxy = this.proxyUrl !== null;
    this.fallback = opts.fallback;
    this.stateSummarizer = opts.stateSummarizer;
    this.name = `live-llm:${opts.config.model}`;
    this.httpAgent = new http.Agent({
      keepAlive: true,
      keepAliveMsecs: DUAL_LAYER_KEEPALIVE_MSECS,
      maxSockets: DUAL_LAYER_KEEPALIVE_MAX_SOCKETS,
    });
    this.httpsAgent = new https.Agent({
      keepAlive: true,
      keepAliveMsecs: DUAL_LAYER_KEEPALIVE_MSECS,
      maxSockets: DUAL_LAYER_KEEPALIVE_MAX_SOCKETS,
    });
  }

  close(): void {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
    this.fallback.close?.();
  }

  async plan(input: TacticalPlanInput<TState>): Promise<ShortHorizonTacticalGoal> {
    const startedAt = performance.now();
    // Ask deterministic tactical proposer for legal multi-candidate action vocabulary + baseline fallback.
    const proposal = await this.fallback.plan(input);
    const allowedIds = proposal.actions.map((a) => a.id);

    const promptText = [
      "You are the Upper-Tier Short-Horizon Tactical Planner for a real-time Action Chain Executor.",
      "Inspect the current state and screenshot, then return STRICT JSON ONLY:",
      '{"chosenActionId":"<one of allowed action ids>","objective":"<short tactical goal>","rationale":"<why>"}',
      `Allowed action IDs: ${JSON.stringify(allowedIds)}`,
      `Action details: ${JSON.stringify(proposal.actions.map((a) => ({ id: a.id, kind: a.kind, label: a.label, description: a.description })))}`,
      `Current state summary:\n${this.stateSummarizer(input.state)}`,
      `Recent tactical history: ${input.history.slice(-6).join(" -> ") || "none"}`,
    ].join("\n");

    const userContent: Array<Record<string, unknown>> = [{ type: "text", text: promptText }];
    if (input.frameJpegBase64) {
      userContent.push({
        type: "image_url",
        image_url: {
          url: `data:image/jpeg;base64,${input.frameJpegBase64}`,
          detail: "low",
        },
      });
    }

    const body = JSON.stringify({
      model: this.config.model,
      temperature: 0,
      max_tokens: 240,
      messages: [
        {
          role: "system",
          content: "Output strictly valid JSON selecting a legal short-horizon action from the allowed list.",
        },
        {
          role: "user",
          content: userContent,
        },
      ],
    });

    const handleFailure = (reason: string): ShortHorizonTacticalGoal => {
      if (this.config.fallbackOnError === false) {
        throw new Error(`LiveLlmTacticalPlanner failed (${reason})`);
      }
      return {
        ...proposal,
        plannerSource: "strategy_fallback",
        llmFallbackReason: reason,
        plannerMs: Number((performance.now() - startedAt).toFixed(2)),
      };
    };

    try {
      const { status, text } = await this.postJson(
        body,
        this.config.timeoutMs ?? DUAL_LAYER_LLM_DEFAULT_TIMEOUT_MS,
        input.signal,
      );
      if (status < 200 || status >= 300) {
        return handleFailure(`http_${status}`);
      }
      let parsed: { choices?: Array<{ message?: { content?: string } }> };
      try {
        parsed = JSON.parse(text) as { choices?: Array<{ message?: { content?: string } }> };
      } catch {
        return handleFailure("invalid_http_json_body");
      }
      const content = typeof parsed.choices?.[0]?.message?.content === "string"
        ? parsed.choices[0].message.content.trim()
        : "";
      if (!content) {
        return handleFailure("empty_llm_response");
      }
      const obj = extractJsonObject(content);
      if (!obj) {
        return handleFailure("invalid_json_response");
      }
      const rawChosen = typeof obj.chosenActionId === "string" ? obj.chosenActionId.trim() : "";
      if (!rawChosen) {
        return handleFailure("missing_chosen_action_id");
      }
      if (!allowedIds.includes(rawChosen)) {
        return handleFailure(`out_of_bounds_action_id:${rawChosen.slice(0, 64)}`);
      }

      const llmObjective =
        typeof obj.objective === "string" && obj.objective.trim()
          ? obj.objective.trim().slice(0, 240)
          : proposal.objective;
      const llmRationale =
        typeof obj.rationale === "string" && obj.rationale.trim()
          ? obj.rationale.trim().slice(0, 240)
          : proposal.rationale;

      return {
        ...proposal,
        objective: llmObjective,
        rationale: llmRationale,
        chosenActionId: rawChosen,
        plannerSource: "llm",
        plannerMs: Number((performance.now() - startedAt).toFixed(2)),
      };
    } catch (err) {
      if (this.config.fallbackOnError === false) {
        throw err;
      }
      const reason = err instanceof Error ? err.message : String(err);
      return {
        ...proposal,
        plannerSource: "strategy_fallback",
        llmFallbackReason: reason,
        plannerMs: Number((performance.now() - startedAt).toFixed(2)),
      };
    }
  }

  private postJson(
    body: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ status: number; text: string }> {
    const parsedUrl = new URL(this.endpointUrl);
    const isHttps = parsedUrl.protocol === "https:";
    const targetPort = parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80;
    const proxyUrl = this.proxyUrl;
    const contentLength = String(Buffer.byteLength(body));
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${this.config.apiKey}`,
      "Content-Length": contentLength,
    };

    return new Promise((resolve, reject) => {
      let finished = false;
      let activeReq: http.ClientRequest | null = null;
      let activeConnectReq: http.ClientRequest | null = null;
      let activeSocket: { destroy(): void } | null = null;

      const destroyActive = () => {
        try {
          activeReq?.destroy();
        } catch {
          // ignore
        }
        try {
          activeConnectReq?.destroy();
        } catch {
          // ignore
        }
        try {
          activeSocket?.destroy();
        } catch {
          // ignore
        }
      };

      const done = (err: Error | null, res?: { status: number; text: string }) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(res!);
      };

      const attachResponse = (req: http.ClientRequest, res: http.IncomingMessage) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > DUAL_LAYER_LLM_MAX_RESPONSE_BYTES) {
            req.destroy();
            done(new Error("LLM planner response exceeded size limit"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          done(null, { status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", (err) => done(err));
      };

      const timer = setTimeout(() => {
        destroyActive();
        done(new Error(`LLM planner timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        destroyActive();
        done(new Error("aborted"));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const proxyAuthHeader =
        proxyUrl && (proxyUrl.username || proxyUrl.password)
          ? `Basic ${Buffer.from(
              `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
            ).toString("base64")}`
          : undefined;

      if (proxyUrl && isHttps) {
        const proxyIsHttps = proxyUrl.protocol === "https:";
        const proxyMod = proxyIsHttps ? https : http;
        const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyIsHttps ? 443 : 80;
        const authority = `${parsedUrl.hostname}:${targetPort}`;
        const connectReq = proxyMod.request({
          hostname: proxyUrl.hostname,
          port: proxyPort,
          method: "CONNECT",
          path: authority,
          headers: {
            Host: authority,
            ...(proxyAuthHeader ? { "Proxy-Authorization": proxyAuthHeader } : {}),
          },
        });
        activeConnectReq = connectReq;
        connectReq.on("error", (err) => done(err));
        connectReq.on("connect", (proxyRes, socket) => {
          activeSocket = socket;
          if (finished) {
            socket.destroy();
            return;
          }
          if ((proxyRes.statusCode ?? 0) !== 200) {
            socket.destroy();
            done(new Error(`HTTP proxy CONNECT ${authority} failed (${proxyRes.statusCode ?? 0})`));
            return;
          }
          const tlsSocket = tls.connect({ socket, servername: parsedUrl.hostname });
          activeSocket = tlsSocket;
          tlsSocket.on("error", (err) => done(err));
          const req = https.request(
            {
              protocol: "https:",
              hostname: parsedUrl.hostname,
              port: targetPort,
              path: `${parsedUrl.pathname}${parsedUrl.search}`,
              method: "POST",
              agent: false,
              createConnection: () => tlsSocket,
              headers: { ...headers, Connection: "close" },
            },
            (res) => attachResponse(req, res),
          );
          activeReq = req;
          req.on("error", (err) => done(err));
          req.write(body);
          req.end();
        });
        connectReq.end();
        return;
      }

      if (proxyUrl && !isHttps) {
        const proxyIsHttps = proxyUrl.protocol === "https:";
        const proxyMod = proxyIsHttps ? https : http;
        const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyIsHttps ? 443 : 80;
        const req = proxyMod.request(
          {
            hostname: proxyUrl.hostname,
            port: proxyPort,
            path: parsedUrl.toString(),
            method: "POST",
            agent: false,
            headers: {
              ...headers,
              Host: parsedUrl.host,
              ...(proxyAuthHeader ? { "Proxy-Authorization": proxyAuthHeader } : {}),
            },
          },
          (res) => attachResponse(req, res),
        );
        activeReq = req;
        req.on("error", (err) => done(err));
        req.write(body);
        req.end();
        return;
      }

      const mod = isHttps ? https : http;
      const agent = isHttps ? this.httpsAgent : this.httpAgent;
      const req = mod.request(
        {
          protocol: parsedUrl.protocol,
          hostname: parsedUrl.hostname,
          port: targetPort,
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          method: "POST",
          agent,
          headers,
        },
        (res) => attachResponse(req, res),
      );
      activeReq = req;
      req.on("error", (err) => done(err));
      req.write(body);
      req.end();
    });
  }
}

/**
 * Compiles an Upper-Tier `ShortHorizonTacticalGoal` into a Lower-Tier `ActionChainRunParams`
 * and executes it end-to-end through `runActionChain()` on the real target driver.
 *
 * Honors real configured `DecisionBackend` (`backend` / `backendInstance` + `apiKey`) and
 * preserves full default `safetyPolicy` (focus match, Mouse Wins, destructive/payment/auth gates)
 * unless caller explicitly supplies overrides.
 */
export async function executeTacticalGoalWithActionChain(opts: {
  goal: ShortHorizonTacticalGoal;
  driver: ActionChainTargetDriver;
  target: ActionChainTargetConfig;
  backend?: DecisionBackendConfig;
  backendInstance?: DecisionBackend;
  apiKey?: string;
  safetyPolicy?: ActionChainSafetyPolicy;
  textSlots?: Record<string, string>;
  tier2Grounder?: ActionChainExecutorDeps["tier2Grounder"];
  takeoverGuard?: ActionChainExecutorDeps["takeoverGuard"];
  abortRegistry?: ActionChainExecutorDeps["abortRegistry"];
  signal?: AbortSignal;
  maxSteps?: number;
  maxWallMs?: number;
  settleOptions?: ActionChainExecutorDeps["settleOptions"];
}): Promise<ActionChainRunResult> {
  const { goal, driver, target } = opts;
  const maxSteps = opts.maxSteps ?? (goal.completeAfterAction === false ? 6 : 2);
  const useRealBackend =
    Boolean(opts.backendInstance) ||
    Boolean(opts.backend && opts.backend.provider !== "mock");

  let executedOnce = false;

  const compiledDecisionPolicy: MockDecisionPolicyFn = (req: DecisionRequest): DecisionResponse => {
    if (executedOnce && goal.completeAfterAction !== false) {
      return {
        doneNoul: 0.98,
        doneConfidence: 0.96,
        riskGate: 0.01,
        action: {
          choice: goal.chosenActionId,
          top1Prob: 0.96,
          top2Prob: 0.02,
          margin: 0.94,
          confidence: 0.96,
          noneProbability: 0.01,
          probabilities: { [goal.chosenActionId]: 0.96 },
        },
        target: {
          choice: "none",
          top1Prob: 0.95,
          top2Prob: 0.02,
          margin: 0.93,
          confidence: 0.95,
          noneProbability: 0.02,
          probabilities: { none: 0.95 },
        },
        apiMs: 0.1,
        model: `dual-layer:${goal.plannerSource}`,
      };
    }

    executedOnce = true;
    const chosenAction =
      req.actions.find((a) => a.id === goal.chosenActionId) ?? req.actions[0]!;
    let targetRef = "none";
    if (chosenAction.targetMode !== "none" && req.candidates.length > 0) {
      const matched =
        (goal.targetMatch?.rawId
          ? req.candidates.find((c) => c.rawId === goal.targetMatch!.rawId)
          : undefined) ??
        (goal.targetMatch?.labelIncludes
          ? req.candidates.find((c) =>
              c.label.toLowerCase().includes(goal.targetMatch!.labelIncludes!.toLowerCase()),
            )
          : undefined) ??
        req.candidates[0];
      if (matched) targetRef = matched.ref;
    }

    return {
      doneNoul: 0.04,
      doneConfidence: 0.92,
      riskGate: chosenAction.risky ? 0.95 : 0.01,
      action: {
        choice: chosenAction.id,
        top1Prob: 0.96,
        top2Prob: 0.02,
        margin: 0.94,
        confidence: 0.96,
        noneProbability: 0.01,
        probabilities: { [chosenAction.id]: 0.96, _other: 0.02 },
      },
      target: {
        choice: targetRef,
        top1Prob: 0.95,
        top2Prob: 0.02,
        margin: 0.93,
        confidence: 0.95,
        noneProbability: 0.01,
        probabilities: { [targetRef]: 0.95, _other: 0.02, none: 0.01 },
      },
      apiMs: 0.1,
      model: `dual-layer:${goal.plannerSource}`,
    };
  };

  const effectiveBackend: DecisionBackendConfig = opts.backend ?? { provider: "mock" };
  const runParams: ActionChainRunParams = {
    goal: {
      objective: goal.objective,
      doneCriteria: `Tactical short-horizon goal "${goal.id}" executed cleanly.`,
      antiCriteria: "Tactical short-horizon goal has not executed yet.",
      ...(opts.textSlots ? { textSlots: opts.textSlots } : {}),
      ...(opts.safetyPolicy ? { safetyPolicy: opts.safetyPolicy } : {}),
    },
    actions: goal.actions,
    target,
    backend: effectiveBackend,
    budgets: {
      maxSteps,
      maxWallMs: opts.maxWallMs ?? ACTION_CHAIN_DEFAULT_MAX_WALL_MS,
    },
  };

  return await runActionChain(runParams, {
    driver,
    ...(opts.backendInstance ? { backend: opts.backendInstance } : {}),
    ...(!useRealBackend ? { mockPolicy: compiledDecisionPolicy } : {}),
    ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
    ...(opts.tier2Grounder ? { tier2Grounder: opts.tier2Grounder } : {}),
    ...(opts.takeoverGuard ? { takeoverGuard: opts.takeoverGuard } : {}),
    ...(opts.abortRegistry ? { abortRegistry: opts.abortRegistry } : {}),
    signal: opts.signal,
    settleOptions: opts.settleOptions,
  });
}
