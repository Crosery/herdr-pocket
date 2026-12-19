/**
 * Pluggable Keep-Alive DecisionBackend supporting:
 * - `systemone`: POST /v1/systemone (`{ state, questions, none_check, return_details }`)
 * - `openai_json`: POST /v1/chat/completions wrapping `{ state, questions }` in JSON message
 * - `gemini_decisions`: POST /v1beta/decisions (`resolution="low"` 260-token image sweet spot)
 * - `mock`: deterministic in-process backend for offline CI and reproducible benchmarks
 *
 * Uses persistent HTTP/HTTPS Keep-Alive agents (bypassing local HTTP_PROXY when `bypassProxy` is set)
 * with a hard per-step circuit-breaker timeout (`ACTION_CHAIN_API_TIMEOUT_MS = 2500`).
 */
import http from "node:http";
import https from "node:https";
import { performance } from "node:perf_hooks";
import {
  ACTION_CHAIN_API_TIMEOUT_MS,
  ACTION_CHAIN_DEFAULT_AUTOTHINK_GATE,
  ACTION_CHAIN_MAX_CANDIDATES,
  type ActionChainActionDef,
  type ActionChainGroundingMode,
  type DecisionBackendConfig,
  type DecisionThinkMode,
} from "@herdr-pocket/protocol";
import type { RankedUiCandidate } from "./candidateRanker.ts";

const DEFAULT_GEMINI_DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
const DEFAULT_GEMINI_DECISIONS_MODEL = "gemini-decision-2";
const MAX_HTTP_ERROR_BODY_CHARS = 320;
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const KEEPALIVE_MAX_SOCKETS = 8;
const KEEPALIVE_MSECS = 30_000;

export interface DecisionQuestionChoice {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}

export interface DecisionQuestionNoul {
  type: "noul";
  instructions: string;
  criteria: { true: string; false: string };
}

export type DecisionQuestionSpec = DecisionQuestionChoice | DecisionQuestionNoul;

export interface DecisionRequest {
  objective: string;
  doneCriteria: string;
  antiCriteria: string;
  groundingMode: ActionChainGroundingMode;
  appName?: string;
  windowTitle?: string;
  url?: string;
  visibleTextExcerpt?: string;
  recentHistory: readonly string[];
  actions: readonly ActionChainActionDef[];
  candidates: readonly RankedUiCandidate[];
  textSlots: Record<string, string>;
  maskedActionIds?: ReadonlySet<string>;
  maskedPairs?: ReadonlySet<string>;
  /** Optional JPEG visual frame (512-640px, q=65) attached on-demand or in Auto-SoM / visual modes. */
  visualFrame?: { base64: string; mime: "image/jpeg" | "image/png" };
  thinkModeOverride?: DecisionThinkMode;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ChoiceAnswerSummary {
  choice: string;
  top1Prob: number;
  top2Prob: number;
  margin: number;
  confidence: number;
  noneProbability: number;
  probabilities: Record<string, number>;
}

export interface DecisionResponse {
  doneNoul: number;
  doneConfidence: number;
  riskGate: number;
  action: ChoiceAnswerSummary;
  target: ChoiceAnswerSummary;
  slotKey?: ChoiceAnswerSummary;
  apiMs: number;
  serverWallMs?: number;
  inputTokens?: number;
  model?: string;
}

export interface DecisionBackend {
  readonly provider: DecisionBackendConfig["provider"];
  decide(req: DecisionRequest): Promise<DecisionResponse>;
  close?(): void;
}

export class DecisionBackendTimeoutError extends Error {
  readonly code = "timeout" as const;
  readonly apiMs: number;
  constructor(timeoutMs: number, apiMs: number) {
    super(`Decision backend timed out after ${timeoutMs}ms (circuit-breaker tripped)`);
    this.name = "DecisionBackendTimeoutError";
    this.apiMs = apiMs;
  }
}

export class DecisionBackendHttpError extends Error {
  readonly status: number;
  constructor(status: number, detail: string) {
    super(`Decision backend HTTP ${status}: ${detail.slice(0, MAX_HTTP_ERROR_BODY_CHARS)}`);
    this.name = "DecisionBackendHttpError";
    this.status = status;
  }
}

interface RawDecisionAnswer {
  choice?: string;
  confidence?: number;
  noul?: number;
  none_probability?: number;
  probabilities?: Record<string, number>;
  legend?: Record<string, string>;
}

interface RawDecisionPayload {
  answers?: Record<string, RawDecisionAnswer>;
  usage?: { input_tokens?: number; output_tokens?: number };
  timing_ms?: { wall?: number };
  model?: string;
}

/**
 * Parses a choice answer into calibrated `{ choice, top1Prob, top2Prob, margin, noneProbability }`.
 */
export function parseChoiceAnswer(raw: RawDecisionAnswer | undefined, fallbackChoice: string): ChoiceAnswerSummary {
  const probabilities: Record<string, number> = {};
  if (raw?.probabilities && typeof raw.probabilities === "object") {
    for (const [k, v] of Object.entries(raw.probabilities)) {
      if (typeof v !== "number" || !Number.isFinite(v)) continue;
      const mapped = raw.legend?.[k] ?? k;
      probabilities[mapped] = Math.max(0, Math.min(1, v));
    }
  }

  const sorted = Object.entries(probabilities).sort((a, b) => b[1] - a[1]);
  const choice = typeof raw?.choice === "string" && raw.choice.trim() ? raw.choice.trim() : (sorted[0]?.[0] ?? fallbackChoice);
  const top1FromProbs = sorted[0]?.[1];
  const top2FromProbs = sorted[1]?.[1] ?? 0;

  const rawConf = typeof raw?.confidence === "number" && Number.isFinite(raw.confidence) ? raw.confidence : undefined;
  const top1Prob = top1FromProbs !== undefined ? top1FromProbs : (rawConf ?? 0);
  const top2Prob = sorted.length >= 2 ? top2FromProbs : Math.max(0, Math.min(1 - top1Prob, 1 - (rawConf ?? top1Prob)));
  const confidence = rawConf ?? top1Prob;
  const margin = Math.max(0, top1Prob - top2Prob);

  let noneProbability = 0;
  if (typeof raw?.none_probability === "number" && Number.isFinite(raw.none_probability)) {
    noneProbability = Math.max(0, Math.min(1, raw.none_probability));
  } else if (probabilities.none !== undefined) {
    noneProbability = probabilities.none;
  }

  return {
    choice,
    top1Prob,
    top2Prob,
    margin,
    confidence,
    noneProbability,
    probabilities,
  };
}

/**
 * Builds the compact single-pass parallel 4-question (+ optional `slot_key`) request payload
 * while guaranteeing `target_ref` stays strictly <= 24 keys (`<= 23` ranked refs + `none`).
 */
export function buildParallelDecisionPrompt(req: DecisionRequest): {
  stateText: string;
  questions: Record<string, DecisionQuestionSpec>;
} {
  const allowedActions = req.actions.filter((a) => !req.maskedActionIds?.has(a.id));
  const actionList = allowedActions.length > 0 ? allowedActions : req.actions;

  const actionCriteria: Record<string, string> = {};
  for (const act of actionList) {
    const desc = [
      act.label,
      act.description ? `(${act.description})` : "",
      act.slotKey ? `[slot=${act.slotKey}]` : "",
      act.microBatch ? `[atomic ${act.microBatch.length}-step microBatch]` : "",
      act.risky ? "[RISKY: requires human handoff]" : "",
    ]
      .filter(Boolean)
      .join(" ");
    actionCriteria[act.id] = desc;
  }

  // Strictly enforce <= 23 candidates + `none` = 24 total choices to avoid knockout cliff!
  const cappedCandidates = req.candidates.slice(0, ACTION_CHAIN_MAX_CANDIDATES);
  const targetCriteria: Record<string, string> = {};
  for (const cand of cappedCandidates) {
    const tags: string[] = [];
    if (cand.inActiveModal) tags.push("MODAL");
    if (cand.focused) tags.push("FOCUSED");
    if (cand.isSensitive) tags.push("SENSITIVE");
    if (cand.isDestructive) tags.push("DESTRUCTIVE");
    const tagStr = tags.length ? ` [${tags.join(",")}]` : "";
    const valStr = cand.value ? ` val="${cand.value}"` : "";
    targetCriteria[cand.ref] = `[${cand.role}] "${cand.label}"${valStr}${tagStr}`;
  }
  targetCriteria.none = "No target element needed (hotkey/scroll/wait) OR desired target is missing/not listed.";

  const candidateSummary = cappedCandidates
    .map((c) => `${c.ref}: [${c.role}] "${c.label}"${c.inActiveModal ? " (MODAL)" : ""}${c.focused ? " (FOCUSED)" : ""}`)
    .join("\n");

  const slotEntries = Object.entries(req.textSlots);
  const slotSummary = slotEntries.length
    ? slotEntries.map(([k, v]) => `${k}="${v.slice(0, 64)}"`).join(", ")
    : "NONE";

  const maskedSummary =
    req.maskedPairs && req.maskedPairs.size > 0
      ? `Avoid already-failed pairs: ${[...req.maskedPairs].slice(0, 8).join(", ")}`
      : "";

  const stateParts = [
    `Desktop Action-Chain Objective: ${req.objective}`,
    `Grounding Mode: ${req.groundingMode}`,
    req.appName || req.windowTitle
      ? `Frontmost Surface: app="${req.appName ?? ""}" title="${req.windowTitle ?? ""}"${req.url ? ` url="${req.url}"` : ""}`
      : req.url
        ? `Current URL: ${req.url}`
        : "",
    `Text Slots: ${slotSummary}`,
    `Recent Steps: ${req.recentHistory.length > 0 ? req.recentHistory.slice(-6).join(" -> ") : "NONE"}`,
    maskedSummary,
    req.visibleTextExcerpt ? `Visible Text Excerpt:\n${req.visibleTextExcerpt.slice(0, 480)}` : "",
    `Ranked Interactive Candidates (${cappedCandidates.length}/${ACTION_CHAIN_MAX_CANDIDATES}):\n${candidateSummary || "(none)"}`,
  ].filter(Boolean);

  const questions: Record<string, DecisionQuestionSpec> = {
    done: {
      type: "noul",
      instructions: `Has the objective been fully achieved right now? Objective: ${req.objective}`,
      criteria: {
        true: req.doneCriteria,
        false: req.antiCriteria,
      },
    },
    action_id: {
      type: "choice",
      instructions: "Pick the single best next action ID from the caller's action vocabulary.",
      criteria: actionCriteria,
    },
    target_ref: {
      type: "choice",
      instructions:
        "Pick the exact element ref (@dN/@vN/@gN/@eN) for the next action, or 'none' if the action needs no target or the target is missing.",
      criteria: targetCriteria,
    },
    risk_gate: {
      type: "noul",
      instructions:
        "Would executing the next action trigger a destructive, irreversible, payment/transfer, password/auth, or external-send risk?",
      criteria: {
        true: "Yes: destructive deletion, trash empty, payment/transfer, password/2FA/captcha, or irreversible external send.",
        false: "No: safe routine UI navigation, inspection, form entry, or reversible local action.",
      },
    },
  };

  if (slotEntries.length >= 2) {
    const slotCriteria: Record<string, string> = {};
    for (const [k, v] of slotEntries.slice(0, ACTION_CHAIN_MAX_CANDIDATES)) {
      slotCriteria[k] = `Insert text slot "${k}" (${v.slice(0, 48)})`;
    }
    questions.slot_key = {
      type: "choice",
      instructions: "If typing/filling text on this step, pick which text slot key should be inserted.",
      criteria: slotCriteria,
    };
  }

  return { stateText: stateParts.join("\n"), questions };
}

function resolveEndpointUrl(config: DecisionBackendConfig): string {
  if (config.provider === "gemini_decisions") {
    const raw = config.baseUrl?.trim();
    if (!raw) return DEFAULT_GEMINI_DECISIONS_URL;
    return /\/decisions$/i.test(raw) ? raw : `${raw.replace(/\/+$/, "")}/v1beta/decisions`;
  }
  const raw = config.baseUrl?.trim();
  if (!raw) {
    throw new Error(`Decision backend "${config.provider}" requires baseUrl`);
  }
  const clean = raw.replace(/\/+$/, "");
  if (config.provider === "openai_json") {
    if (/\/chat\/completions$/i.test(clean)) return clean;
    if (/\/v1$/i.test(clean)) return `${clean}/chat/completions`;
    return `${clean}/v1/chat/completions`;
  }
  // systemone
  if (/\/(?:systemone|decisions)$/i.test(clean)) return clean;
  if (/\/v1$/i.test(clean)) return `${clean}/systemone`;
  return `${clean}/v1/systemone`;
}

/**
 * Keep-Alive HTTP/HTTPS JSON POST helper.
 * Uses Node's native `http`/`https` modules directly with persistent `Agent({ keepAlive: true })`,
 * which naturally bypasses `HTTP_PROXY`/`HTTPS_PROXY` when `bypassProxy !== false` and enforces
 * a strict hard circuit-breaker timeout via `AbortSignal`.
 */
export class KeepAliveHttpDecisionBackend implements DecisionBackend {
  readonly provider: DecisionBackendConfig["provider"];
  private readonly config: DecisionBackendConfig;
  private readonly apiKey: string;
  private readonly httpAgent: http.Agent;
  private readonly httpsAgent: https.Agent;
  private readonly endpointUrl: string;

  constructor(config: DecisionBackendConfig, opts?: { apiKey?: string }) {
    this.config = config;
    this.provider = config.provider;
    this.endpointUrl = resolveEndpointUrl(config);
    this.apiKey =
      opts?.apiKey ??
      (config.apiKeyEnv ? (process.env[config.apiKeyEnv]?.trim() ?? "") : "");
    this.httpAgent = new http.Agent({
      keepAlive: true,
      keepAliveMsecs: KEEPALIVE_MSECS,
      maxSockets: KEEPALIVE_MAX_SOCKETS,
    });
    this.httpsAgent = new https.Agent({
      keepAlive: true,
      keepAliveMsecs: KEEPALIVE_MSECS,
      maxSockets: KEEPALIVE_MAX_SOCKETS,
    });
  }

  close(): void {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }

  async decide(req: DecisionRequest): Promise<DecisionResponse> {
    const started = performance.now();
    const timeoutMs = req.timeoutMs ?? this.config.apiTimeoutMs ?? ACTION_CHAIN_API_TIMEOUT_MS;
    const { stateText, questions } = buildParallelDecisionPrompt(req);
    const thinkMode = req.thinkModeOverride ?? this.config.thinkMode;
    const gate = this.config.gate ?? ACTION_CHAIN_DEFAULT_AUTOTHINK_GATE;

    let bodyObj: Record<string, unknown>;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };

    if (this.config.provider === "gemini_decisions") {
      if (this.apiKey) headers["x-goog-api-key"] = this.apiKey;
      const inputs: Array<Record<string, unknown>> = [{ type: "text", text: stateText }];
      if (req.visualFrame && this.config.supportsImages !== false) {
        inputs.push({
          type: "image",
          data: req.visualFrame.base64,
          mime_type: req.visualFrame.mime,
          resolution: "low",
        });
      }
      bodyObj = {
        model: this.config.model || DEFAULT_GEMINI_DECISIONS_MODEL,
        input: inputs,
        questions,
      };
    } else {
      const statePayload: unknown =
        req.visualFrame && this.config.supportsImages === true
          ? { text: stateText, images: [`data:${req.visualFrame.mime};base64,${req.visualFrame.base64}`] }
          : stateText;

      const decisionPayload: Record<string, unknown> = {
        state: statePayload,
        questions,
        none_check: true,
        allow_none: false,
        return_details: true,
        ...(thinkMode ? { think_mode: thinkMode } : {}),
        ...(thinkMode === "auto" ? { gate } : {}),
      };

      if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
      if (this.config.provider === "openai_json") {
        bodyObj = {
          model: this.config.model || "decision-model",
          messages: [{ role: "user", content: JSON.stringify(decisionPayload) }],
        };
      } else {
        bodyObj = {
          ...(this.config.model ? { model: this.config.model } : {}),
          ...decisionPayload,
        };
      }
    }

    const rawBody = JSON.stringify(bodyObj);
    const { status, text } = await this.postJson(this.endpointUrl, headers, rawBody, timeoutMs, req.signal);
    const apiMs = performance.now() - started;

    if (status < 200 || status >= 300) {
      throw new DecisionBackendHttpError(status, text);
    }

    let parsed = JSON.parse(text) as RawDecisionPayload & {
      choices?: Array<{ message?: { content?: string } }>;
    };

    if (this.config.provider === "openai_json" && !parsed.answers) {
      const content = parsed.choices?.[0]?.message?.content;
      if (typeof content !== "string" || !content.trim()) {
        throw new DecisionBackendHttpError(status, "empty choices[0].message.content in openai_json response");
      }
      parsed = JSON.parse(content) as RawDecisionPayload;
    }

    const answers = parsed.answers ?? {};
    const doneRaw = answers.done;
    const doneNoul =
      typeof doneRaw?.noul === "number" && Number.isFinite(doneRaw.noul)
        ? Math.max(0, Math.min(1, doneRaw.noul))
        : 0;
    const doneConfidence =
      typeof doneRaw?.confidence === "number" && Number.isFinite(doneRaw.confidence)
        ? Math.max(0, Math.min(1, doneRaw.confidence))
        : Math.abs(2 * doneNoul - 1);

    const riskRaw = answers.risk_gate;
    const riskGate =
      typeof riskRaw?.noul === "number" && Number.isFinite(riskRaw.noul)
        ? Math.max(0, Math.min(1, riskRaw.noul))
        : 0;

    const fallbackActionId = req.actions[0]?.id ?? "desktop_wait_stable";
    const action = parseChoiceAnswer(answers.action_id, fallbackActionId);
    const target = parseChoiceAnswer(answers.target_ref, "none");
    const slotKey = answers.slot_key ? parseChoiceAnswer(answers.slot_key, Object.keys(req.textSlots)[0] ?? "") : undefined;

    return {
      doneNoul,
      doneConfidence,
      riskGate,
      action,
      target,
      ...(slotKey ? { slotKey } : {}),
      apiMs,
      ...(typeof parsed.timing_ms?.wall === "number" ? { serverWallMs: parsed.timing_ms.wall } : {}),
      ...(typeof parsed.usage?.input_tokens === "number" ? { inputTokens: parsed.usage.input_tokens } : {}),
      ...(typeof parsed.model === "string" ? { model: parsed.model } : {}),
    };
  }

  private postJson(
    urlStr: string,
    headers: Record<string, string>,
    body: string,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<{ status: number; text: string }> {
    const parsedUrl = new URL(urlStr);
    const isHttps = parsedUrl.protocol === "https:";
    const mod = isHttps ? https : http;
    const agent = isHttps ? this.httpsAgent : this.httpAgent;
    const started = performance.now();

    return new Promise((resolve, reject) => {
      let finished = false;
      const done = (err: Error | null, value?: { status: number; text: string }) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        externalSignal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(value!);
      };

      const req = mod.request(
        {
          protocol: parsedUrl.protocol,
          hostname: parsedUrl.hostname,
          port: parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80,
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          method: "POST",
          agent,
          headers: {
            ...headers,
            "Content-Length": String(Buffer.byteLength(body)),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on("data", (c: Buffer) => {
            totalBytes += c.length;
            if (totalBytes > MAX_HTTP_RESPONSE_BYTES) {
              req.destroy();
              done(
                new DecisionBackendHttpError(
                  413,
                  `decision backend response exceeded ${MAX_HTTP_RESPONSE_BYTES} bytes`,
                ),
              );
              return;
            }
            chunks.push(c);
          });
          res.on("end", () => {
            done(null, {
              status: res.statusCode ?? 0,
              text: Buffer.concat(chunks).toString("utf8"),
            });
          });
          res.on("error", (err) => done(err));
        },
      );

      req.on("error", (err) => done(err));

      const timer = setTimeout(() => {
        req.destroy();
        done(new DecisionBackendTimeoutError(timeoutMs, performance.now() - started));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        req.destroy();
        done(new Error("aborted"));
      };
      if (externalSignal) {
        if (externalSignal.aborted) {
          onAbort();
          return;
        }
        externalSignal.addEventListener("abort", onAbort, { once: true });
      }

      req.write(body);
      req.end();
    });
  }
}

/**
 * Deterministic in-process mock decision backend for hermetic CI, unit tests, and offline benchmarks.
 */
export type MockDecisionPolicyFn = (req: DecisionRequest, callIndex: number) => DecisionResponse | Promise<DecisionResponse>;

export class MockDecisionBackend implements DecisionBackend {
  readonly provider = "mock" as const;
  private callIndex = 0;
  private readonly policy: MockDecisionPolicyFn;

  constructor(policy?: MockDecisionPolicyFn) {
    this.policy = policy ?? defaultHeuristicMockPolicy;
  }

  async decide(req: DecisionRequest): Promise<DecisionResponse> {
    const started = performance.now();
    const res = await this.policy(req, this.callIndex++);
    return {
      ...res,
      apiMs: res.apiMs > 0 ? res.apiMs : Math.max(0.05, performance.now() - started),
    };
  }
}

function defaultHeuristicMockPolicy(req: DecisionRequest): DecisionResponse {
  const firstAction = req.actions.find((a) => !req.maskedActionIds?.has(a.id)) ?? req.actions[0];
  const firstCand = req.candidates[0];
  const actionId = firstAction?.id ?? "desktop_wait_stable";
  const targetRef = firstCand?.ref ?? "none";
  return {
    doneNoul: 0.05,
    doneConfidence: 0.90,
    riskGate: firstAction?.risky ? 0.95 : 0.02,
    action: {
      choice: actionId,
      top1Prob: 0.92,
      top2Prob: 0.05,
      margin: 0.87,
      confidence: 0.92,
      noneProbability: 0.01,
      probabilities: { [actionId]: 0.92 },
    },
    target: {
      choice: targetRef,
      top1Prob: firstCand ? 0.91 : 0.85,
      top2Prob: 0.04,
      margin: 0.87,
      confidence: firstCand ? 0.91 : 0.85,
      noneProbability: firstCand ? 0.01 : 0.90,
      probabilities: { [targetRef]: firstCand ? 0.91 : 0.85 },
    },
    apiMs: 0.2,
    model: "mock-decision",
  };
}

export function createDecisionBackend(
  config: DecisionBackendConfig,
  opts?: { apiKey?: string; mockPolicy?: MockDecisionPolicyFn },
): DecisionBackend {
  if (config.provider === "mock") {
    return new MockDecisionBackend(opts?.mockPolicy);
  }
  return new KeepAliveHttpDecisionBackend(config, { apiKey: opts?.apiKey });
}
