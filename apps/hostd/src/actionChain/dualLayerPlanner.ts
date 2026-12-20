/**
 * Dual-Layer Decision Architecture:
 *   Layer 1 (Upper Tier — Short-Horizon Tactical Goal Planner):
 *     Observes real screen/browser JPEG frame + structured state excerpt and emits a
 *     semantic short-horizon tactical goal (e.g. "D+Space 组合长按越过前方深坑并吃高台金币"
 *     or "保留两面搭子、打出孤张字牌 1z 做平和听牌") along with compiled candidate actions.
 *     Supports both:
 *       - Deterministic offline Strategy Planner (zero API key required for CI)
 *       - Live OpenAI-compatible Multimodal LLM Planner via env or explicit endpoint
 *         (`ACTION_CHAIN_LLM_BASE_URL`, `ACTION_CHAIN_LLM_API_KEY`, `ACTION_CHAIN_LLM_MODEL`)
 *
 *   Layer 2 (Lower Tier — Multi-Step Action Chain Executor):
 *     Compiles the short-horizon tactical goal into validated `ActionChainRunParams`
 *     (`ActionChainActionDef[]` including `microBatch` key-hold chords / DOM clicks)
 *     and executes it through `runActionChain()` on the real `BrowserActionDriver` or
 *     `OpenCuActionDriver`.
 */
import http from "node:http";
import https from "node:https";
import { performance } from "node:perf_hooks";
import {
  ACTION_CHAIN_DEFAULT_MAX_WALL_MS,
  type ActionChainActionDef,
  type ActionChainRunParams,
  type ActionChainRunResult,
  type ActionChainTargetConfig,
} from "@herdr-pocket/protocol";
import type { DecisionRequest, DecisionResponse, MockDecisionPolicyFn } from "./decisionBackend.ts";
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
  /** Planner origin (`strategy` offline adapter vs `llm` live endpoint). */
  plannerSource: TacticalPlannerSource;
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
  /** When true (default), gracefully falls back to the offline strategy planner if the LLM errors/times out. */
  fallbackOnError?: boolean;
}

/**
 * Reads optional live LLM tactical planner configuration strictly from environment variables
 * (never hardcodes secrets; returns `null` when unconfigured so CI runs deterministically offline).
 */
export function resolveLiveLlmPlannerConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): LiveLlmPlannerConfig | null {
  const baseUrl = (env.ACTION_CHAIN_LLM_BASE_URL || env.OPENAI_BASE_URL || "").trim();
  const apiKey = (env.ACTION_CHAIN_LLM_API_KEY || env.OPENAI_API_KEY || "").trim();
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
    fallbackOnError: env.ACTION_CHAIN_LLM_STRICT !== "1",
  };
}

function normalizeChatCompletionsUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(clean)) return clean;
  if (/\/v1$/i.test(clean)) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const raw = fenced?.[1]?.trim() || trimmed;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Live Multimodal LLM Tactical Planner over persistent Keep-Alive HTTP/HTTPS.
 * Sends the real browser/desktop JPEG screenshot + structured state summary +
 * strategy-proposed candidate tactical goals and lets the LLM pick & refine the
 * short-horizon tactical goal (with deterministic fallback when `fallbackOnError` is enabled).
 */
export class LiveLlmTacticalPlanner<TState> implements ShortHorizonPlanner<TState> {
  readonly name: string;
  private readonly endpointUrl: string;
  private readonly config: LiveLlmPlannerConfig;
  private readonly fallback: ShortHorizonPlanner<TState>;
  private readonly stateSummarizer: (state: TState) => string;
  private readonly httpAgent: http.Agent;
  private readonly httpsAgent: https.Agent;

  constructor(opts: {
    config: LiveLlmPlannerConfig;
    fallback: ShortHorizonPlanner<TState>;
    stateSummarizer: (state: TState) => string;
  }) {
    this.config = opts.config;
    this.endpointUrl = normalizeChatCompletionsUrl(opts.config.baseUrl);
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
    // Ask deterministic tactical proposer for legal action vocabulary + baseline proposal.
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

    try {
      const { status, text } = await this.postJson(
        body,
        this.config.timeoutMs ?? DUAL_LAYER_LLM_DEFAULT_TIMEOUT_MS,
        input.signal,
      );
      if (status < 200 || status >= 300) {
        throw new Error(`LLM planner HTTP ${status}: ${text.slice(0, 200)}`);
      }
      const parsed = JSON.parse(text) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = parsed.choices?.[0]?.message?.content ?? "";
      const obj = extractJsonObject(content);
      const llmChosenId =
        typeof obj?.chosenActionId === "string" && allowedIds.includes(obj.chosenActionId.trim())
          ? obj.chosenActionId.trim()
          : proposal.chosenActionId;
      const llmObjective =
        typeof obj?.objective === "string" && obj.objective.trim()
          ? obj.objective.trim().slice(0, 240)
          : proposal.objective;
      const llmRationale =
        typeof obj?.rationale === "string" && obj.rationale.trim()
          ? obj.rationale.trim().slice(0, 240)
          : proposal.rationale;

      return {
        ...proposal,
        objective: llmObjective,
        rationale: llmRationale,
        chosenActionId: llmChosenId,
        plannerSource: "llm",
        plannerMs: Number((performance.now() - startedAt).toFixed(2)),
      };
    } catch (err) {
      if (this.config.fallbackOnError === false) {
        throw err;
      }
      return {
        ...proposal,
        plannerSource: "strategy_fallback",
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
    const mod = isHttps ? https : http;
    const agent = isHttps ? this.httpsAgent : this.httpAgent;
    const port = parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80;

    return new Promise((resolve, reject) => {
      let finished = false;
      const done = (err: Error | null, res?: { status: number; text: string }) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(res!);
      };

      const req = mod.request(
        {
          protocol: parsedUrl.protocol,
          hostname: parsedUrl.hostname,
          port,
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          method: "POST",
          agent,
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${this.config.apiKey}`,
            "Content-Length": String(Buffer.byteLength(body)),
          },
        },
        (res) => {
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
        },
      );

      const timer = setTimeout(() => {
        req.destroy();
        done(new Error(`LLM planner timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        req.destroy();
        done(new Error("aborted"));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      req.on("error", (err) => done(err));
      req.write(body);
      req.end();
    });
  }
}

/**
 * Compiles an Upper-Tier `ShortHorizonTacticalGoal` into a Lower-Tier `ActionChainRunParams`
 * and executes it end-to-end through `runActionChain()` on the real target driver.
 */
export async function executeTacticalGoalWithActionChain(opts: {
  goal: ShortHorizonTacticalGoal;
  driver: ActionChainTargetDriver;
  target: ActionChainTargetConfig;
  signal?: AbortSignal;
  maxSteps?: number;
  maxWallMs?: number;
  settleOptions?: ActionChainExecutorDeps["settleOptions"];
}): Promise<ActionChainRunResult> {
  const { goal, driver, target } = opts;
  const maxSteps = opts.maxSteps ?? (goal.completeAfterAction === false ? 6 : 2);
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

  const runParams: ActionChainRunParams = {
    goal: {
      objective: goal.objective,
      doneCriteria: `Tactical short-horizon goal "${goal.id}" executed cleanly.`,
      antiCriteria: "Tactical short-horizon goal has not executed yet.",
      safetyPolicy: {
        requireWindowFocusMatch: false,
        mouseWinsAbort: false,
      },
    },
    actions: goal.actions,
    target,
    backend: { provider: "mock" },
    budgets: {
      maxSteps,
      maxWallMs: opts.maxWallMs ?? ACTION_CHAIN_DEFAULT_MAX_WALL_MS,
    },
  };

  return await runActionChain(runParams, {
    driver,
    mockPolicy: compiledDecisionPolicy,
    signal: opts.signal,
    settleOptions: opts.settleOptions,
  });
}
