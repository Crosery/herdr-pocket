import { randomUUID } from "node:crypto";
import {
  ACP_CANCEL_RPC_TIMEOUT_MS,
  ACP_MAX_IMAGE_BASE64_CHARS,
  ACP_MAX_PROMPT_IMAGES,
  formatUserModelDisplayName,
  type AcpPromptImageBlock,
  type AcpPromptStreamEvent,
  type AssistantAcpConfig,
  type AssistantTraceStep,
  type Device,
  type RpcParams,
  type RpcResult,
} from "@herdr-pocket/protocol";
import type { ContentBlock, Llm, LlmRequest, LlmResult, Msg, ToolDef } from "./llm.ts";
import { clip, oneLine } from "./speech.ts";

export interface ParsedAcpToolCalls {
  calls: Array<Extract<ContentBlock, { type: "tool_use" }>>;
  cleanText: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function tryExtractToolCallsFromJsonCandidate(
  candidate: string,
  allowedToolNames: ReadonlySet<string>,
  seqPrefix: string,
): Array<Extract<ContentBlock, { type: "tool_use" }>> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.tool_calls) || parsed.tool_calls.length === 0) {
    return null;
  }
  const calls: Array<Extract<ContentBlock, { type: "tool_use" }>> = [];
  for (let i = 0; i < parsed.tool_calls.length; i++) {
    const raw = parsed.tool_calls[i];
    if (!isPlainObject(raw) || typeof raw.name !== "string") continue;
    const name = raw.name.trim();
    if (!name || !allowedToolNames.has(name)) continue;
    const rawInput = raw.input ?? raw.arguments ?? raw.args ?? {};
    const input = isPlainObject(rawInput) ? rawInput : {};
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `${seqPrefix}_${i + 1}`;
    calls.push({ type: "tool_use", id, name, input });
  }
  return calls.length > 0 ? calls : null;
}

/**
 * Parses structured Relay tool-call envelopes emitted by local ACP coding agent harnesses:
 *   {"tool_calls":[{"name":"browser_act","input":{"device":"家里的 Mac","op":"open","url":"..."}}]}
 * Supports raw JSON, fenced ```json blocks, and brief natural prose preceding a JSON envelope.
 */
export function parseAcpStructuredToolCalls(
  rawText: string,
  allowedToolNames: ReadonlySet<string>,
  seqPrefix = "acp_call",
): ParsedAcpToolCalls {
  const trimmed = rawText.trim();
  if (!trimmed || !trimmed.includes("tool_calls") || allowedToolNames.size === 0) {
    return { calls: [], cleanText: rawText };
  }

  // 1. Direct JSON body
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const direct = tryExtractToolCallsFromJsonCandidate(trimmed, allowedToolNames, seqPrefix);
    if (direct) {
      return { calls: direct, cleanText: "" };
    }
  }

  // 2. Fenced ```json ... ``` or ``` ... ``` block
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(rawText)) !== null) {
    const inner = (match[1] ?? "").trim();
    if (!inner.includes("tool_calls")) continue;
    const fencedCalls = tryExtractToolCallsFromJsonCandidate(inner, allowedToolNames, seqPrefix);
    if (fencedCalls) {
      const stripped = `${rawText.slice(0, match.index)}${rawText.slice(match.index + match[0].length)}`.trim();
      return { calls: fencedCalls, cleanText: stripped };
    }
  }

  // 3. Trailing balanced JSON object containing "tool_calls"
  const markerIdx = rawText.indexOf('"tool_calls"');
  if (markerIdx >= 0) {
    const braceStart = rawText.lastIndexOf("{", markerIdx);
    const braceEnd = rawText.lastIndexOf("}");
    if (braceStart >= 0 && braceEnd > markerIdx) {
      const slice = rawText.slice(braceStart, braceEnd + 1).trim();
      const sliceCalls = tryExtractToolCallsFromJsonCandidate(slice, allowedToolNames, seqPrefix);
      if (sliceCalls) {
        const stripped = `${rawText.slice(0, braceStart)}${rawText.slice(braceEnd + 1)}`.trim();
        return { calls: sliceCalls, cleanText: stripped };
      }
    }
  }

  return { calls: [], cleanText: rawText };
}

/**
 * Computes the prefix of `rawStreamed` that is guaranteed NOT to be part of a Relay
 * `{"tool_calls":[...]}` JSON envelope (or fenced ```json tool_calls block), holding back
 * ambiguous trailing `{` / ```` prefixes until subsequent chunks disambiguate them.
 */
export function computeSafeStreamedTextPrefix(rawStreamed: string): string {
  if (!rawStreamed) return "";
  const leadingTrimmed = rawStreamed.trimStart();
  const compactLeading = leadingTrimmed.replace(/\s+/g, "");
  if ("{\"tool_calls\":".startsWith(compactLeading) || compactLeading.startsWith("{\"tool_calls\"")) {
    return "";
  }
  if ("```json{\"tool_calls\"".startsWith(compactLeading) || /^```(?:json)?\{\"tool_calls\"/i.test(compactLeading)) {
    return "";
  }

  // Cut at any already-confirmed mid-message tool_calls JSON or fenced block
  let cutAt = rawStreamed.length;
  const markerIdx = rawStreamed.indexOf('"tool_calls"');
  if (markerIdx >= 0) {
    const braceIdx = rawStreamed.lastIndexOf("{", markerIdx);
    const fenceIdx = rawStreamed.lastIndexOf("```", braceIdx >= 0 ? braceIdx : markerIdx);
    if (fenceIdx >= 0 && rawStreamed.slice(fenceIdx, markerIdx).trim().length <= 16) {
      cutAt = Math.min(cutAt, fenceIdx);
    } else if (braceIdx >= 0) {
      cutAt = Math.min(cutAt, braceIdx);
    } else {
      cutAt = Math.min(cutAt, markerIdx);
    }
  }

  const candidate = rawStreamed.slice(0, cutAt);
  // Hold back ambiguous trailing partial prefix of ````json{"tool_calls"` or `{"tool_calls"`
  const tailWindow = candidate.slice(Math.max(0, candidate.length - 36));
  const fenceStart = tailWindow.indexOf("`");
  if (fenceStart >= 0) {
    const afterTick = tailWindow.slice(fenceStart).replace(/\s+/g, "").toLowerCase();
    if ('```json{"tool_calls":'.startsWith(afterTick) || '```{"tool_calls":'.startsWith(afterTick)) {
      return candidate.slice(0, candidate.length - (tailWindow.length - fenceStart)).trimEnd();
    }
  }
  const braceTail = tailWindow.lastIndexOf("{");
  if (braceTail >= 0) {
    const afterBrace = tailWindow.slice(braceTail).replace(/\s+/g, "");
    if ('{"tool_calls":'.startsWith(afterBrace)) {
      const beforeBrace = candidate.slice(0, candidate.length - (tailWindow.length - braceTail));
      return beforeBrace.replace(/```(?:json)?\s*$/i, "").trimEnd();
    }
  }
  return candidate;
}

function summarizeToolSchema(tool: ToolDef): string {
  const schema = isPlainObject(tool.input_schema) ? tool.input_schema : {};
  const props = isPlainObject(schema.properties) ? Object.keys(schema.properties) : [];
  const reqSet = new Set(Array.isArray(schema.required) ? schema.required.filter((x): x is string => typeof x === "string") : []);
  const propSummary = props
    .slice(0, 14)
    .map((k) => (reqSet.has(k) ? `${k}*` : k))
    .join(", ");
  const desc = clip(oneLine(tool.description || ""), 110);
  return `- ${tool.name}(${propSummary}): ${desc}`;
}

export function buildAcpSystemWithRelayToolProtocol(baseSystem: string, tools: readonly ToolDef[]): string {
  if (!tools.length) return baseSystem;
  const toolLines = tools.map(summarizeToolSchema).join("\n");
  return [
    baseSystem,
    "",
    "## 跨设备中枢工具调用协议（Relay Tool Bridge）",
    "当你需要查看或操控配对电脑（如远端 Mac 浏览器、桌面窗口、其他 Agent 会话、日历排期、长期记忆或联网检索）时，请不要只用口头猜测或只在本机终端摸索；请直接输出如下纯 JSON（不要夹杂多余解释）：",
    '{"tool_calls":[{"name":"工具名","input":{"参数名":"参数值"}}]}',
    "中枢执行完工具后会把真实结果（含远端设备返回的数据）发给你，你再继续下一步或用自然中文回复用户。普通闲聊或无需上述跨设备中枢工具时，直接正常用中文回答即可，不要暴露工具协议名或 JSON。",
    "可用中枢工具（带 * 为必填参数）：",
    toolLines,
  ].join("\n");
}

function renderMessageContentText(content: Msg["content"]): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text") {
      if (block.text.trim()) parts.push(block.text.trim());
    } else if (block.type === "tool_result") {
      const status = block.is_error ? "ERROR" : "OK";
      parts.push(`[工具返回 ${block.tool_use_id} (${status})]\n${block.content}`);
    } else if (block.type === "tool_use") {
      parts.push(`[已请求工具 ${block.name}] ${JSON.stringify(block.input ?? {})}`);
    } else if (block.type === "image") {
      parts.push(`[附带截图 ${block.mimeType}]`);
    }
  }
  return parts.join("\n\n");
}

export function formatAcpRoundPrompt(
  messages: readonly Msg[],
  round: number,
  toolChoice?: "auto" | "none",
  opts?: { statefulSession?: boolean; senderDeviceContext?: string },
): string {
  if (messages.length === 0) return "";
  const latest = messages[messages.length - 1]!;
  const latestText = renderMessageContentText(latest.content);

  if (round === 0) {
    const senderPrefix = opts?.senderDeviceContext?.trim() ? `${opts.senderDeviceContext.trim()}\n\n` : "";
    if (messages.length <= 1 || opts?.statefulSession) return `${senderPrefix}${latestText}`;
    const recentPrior = messages.slice(Math.max(0, messages.length - 7), messages.length - 1);
    const historyLines: string[] = [];
    for (const m of recentPrior) {
      const rendered = clip(renderMessageContentText(m.content).trim(), 1200);
      if (!rendered) continue;
      historyLines.push(`${m.role === "user" ? "用户" : "小羊"}:\n${rendered}`);
    }
    if (!historyLines.length) return `${senderPrefix}${latestText}`;
    return `[近期对话上下文]\n${historyLines.join("\n\n")}\n\n[当前用户消息]\n${senderPrefix}${latestText}`;
  }

  const suffix =
    toolChoice === "none"
      ? "\n\n请基于以上工具执行结果直接用自然中文给出最终回复，不要再输出 tool_calls JSON。"
      : "\n\n如需继续调用中枢工具，请继续只输出 {\"tool_calls\":[...]} JSON；若已完成核查或操作，请直接用自然中文回复用户。";
  return `${latestText}${suffix}`;
}

function normalizeAcpToolStatus(raw?: string): AssistantTraceStep["status"] {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "completed" || s === "done" || s === "ok" || s === "succeeded" || s === "success") {
    return "done";
  }
  if (s === "failed" || s === "error" || s === "cancelled" || s === "canceled") {
    return "error";
  }
  return "running";
}

function humanizeAcpToolTitle(title?: string, toolKind?: string): string {
  const clean = (title ?? "").trim();
  if (clean) return clip(oneLine(clean), 72);
  const k = (toolKind ?? "").trim().toLowerCase();
  if (k === "read") return "读取上下文";
  if (k === "search") return "检索信息";
  if (k === "think") return "梳理思路";
  if (k === "edit" || k === "write") return "整理内容";
  if (k === "execute" || k === "bash" || k === "terminal") return "运行检查命令";
  return "执行操作步骤";
}

function selectAcpRoundMessages(
  messages: readonly Msg[],
  round: number,
  opts?: { statefulSession?: boolean },
): readonly Msg[] {
  if (messages.length === 0) return [];
  const latest = messages[messages.length - 1]!;
  if (round === 0 && messages.length > 1 && !opts?.statefulSession) {
    return messages.slice(Math.max(0, messages.length - 7));
  }
  return [latest];
}

/**
 * Extracts validated base64 image blocks from the current ACP round so multimodal harnesses
 * receive real visual attachments instead of text-only stubs.
 */
export function extractAcpPromptImages(
  messages: readonly Msg[],
  round: number,
  opts?: { statefulSession?: boolean },
): AcpPromptImageBlock[] {
  const selected = selectAcpRoundMessages(messages, round, opts);
  const out: AcpPromptImageBlock[] = [];
  for (const msg of selected) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (out.length >= ACP_MAX_PROMPT_IMAGES) return out;
      if (block.type !== "image") continue;
      const mimeType = (block.mimeType ?? "").trim().toLowerCase();
      const data = (block.data ?? "").trim();
      if (!/^image\/[a-z0-9.+-]+$/.test(mimeType) || !data || data.length > ACP_MAX_IMAGE_BASE64_CHARS) {
        continue;
      }
      out.push({ mimeType, data });
    }
  }
  return out;
}

function formatAcpFailureMessage(res: RpcResult<"acp.prompt">, harness: string): string {
  const reason = res.reason ?? res.error;
  if (reason === "permission_required") {
    const toolLabel = res.permission?.title?.trim() || res.permission?.kind?.trim() || "敏感操作";
    return `本地智能体 ${harness} 需要确认权限（${toolLabel}），已暂停本轮执行（permission_required）`;
  }
  if (reason === "auth_required") {
    return `本地智能体 ${harness} 尚未登录，请先在终端完成登录后重试（auth_required）`;
  }
  if (reason === "harness_unavailable") {
    return `当前电脑未检测到可用的 ${harness} 程序（harness_unavailable）`;
  }
  if (reason === "cancelled") {
    return "cancelled";
  }
  return res.error || "本地智能体执行未返回内容";
}

export interface AcpBackedLlmDeps {
  sessionKey: string;
  timeoutMs: number;
  getAcpConfig: () => AssistantAcpConfig | undefined;
  resolveHostDevice: () => Device | undefined;
  callAcpPrompt: (deviceId: string, params: RpcParams<"acp.prompt">, rpcTimeoutMs: number) => Promise<RpcResult<"acp.prompt">>;
  callAcpCancel?: (deviceId: string, params: RpcParams<"acp.cancel">, rpcTimeoutMs?: number) => Promise<unknown>;
  registerStream?: (streamId: string, deviceId: string, onEvent: (event: AcpPromptStreamEvent) => void) => () => void;
  hasStatefulSession?: (deviceId: string, sessionKey: string, harness: string) => boolean;
  markStatefulSession?: (deviceId: string, sessionKey: string, harness: string) => void;
  /** Verified sender-device context injected on round 0 so stateful ACP sessions always know the exact sender device. */
  senderDeviceContext?: string;
  fallbackLlm?: Llm;
  onBusy?: (label: string) => void;
  onAcpSteps?: (steps: string[]) => void;
  onAcpToolStep?: (step: AssistantTraceStep) => void;
  onEvent?: (level: "info" | "warn", msg: string) => void;
}

export function createAcpBackedLlm(deps: AcpBackedLlmDeps): Llm {
  let roundCounter = 0;
  let fellBackToHttpLlm = false;

  return async (req: LlmRequest): Promise<LlmResult> => {
    if (fellBackToHttpLlm && deps.fallbackLlm) {
      return deps.fallbackLlm(req);
    }
    if (req.signal?.aborted) {
      throw new Error("cancelled");
    }

    const cfg = deps.getAcpConfig();
    if (!cfg?.harness) {
      if (deps.fallbackLlm) {
        fellBackToHttpLlm = true;
        return deps.fallbackLlm(req);
      }
      throw new Error("未选择可用的电脑智能体且未设置备用模型");
    }

    const hostDev = deps.resolveHostDevice();
    if (!hostDev) {
      deps.onEvent?.(
        "warn",
        `ACP host unavailable; ${cfg.fallbackToModel !== false && deps.fallbackLlm ? "falling back to model mode" : "failing"}`,
      );
      if (cfg.fallbackToModel !== false && deps.fallbackLlm) {
        fellBackToHttpLlm = true;
        return deps.fallbackLlm(req);
      }
      throw new Error("当前没有在线的电脑可运行本地智能体");
    }

    const currentRound = roundCounter++;
    deps.onBusy?.(currentRound > 0 ? "正在汇总结果…" : "正在思考…");

    const systemWithTools = buildAcpSystemWithRelayToolProtocol(req.system, req.tools);
    const statefulSession =
      currentRound === 0 && Boolean(deps.hasStatefulSession?.(hostDev.id, deps.sessionKey, cfg.harness));
    const prompt = formatAcpRoundPrompt(req.messages, currentRound, req.toolChoice, {
      statefulSession,
      senderDeviceContext: deps.senderDeviceContext,
    });
    const promptImages = extractAcpPromptImages(req.messages, currentRound, { statefulSession });
    const allowedNames = new Set(req.tools.map((t) => t.name));

    const streamId = `acps_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    let rawStreamedText = "";
    let emittedSafeLen = 0;
    let streamedReasoning = "";

    const unregister = deps.registerStream?.(streamId, hostDev.id, (ev) => {
      if (ev.kind === "reasoning") {
        if (!ev.delta) return;
        streamedReasoning += ev.delta;
        req.onReasoning?.(ev.delta);
        return;
      }
      if (ev.kind === "tool") {
        const status = normalizeAcpToolStatus(ev.status);
        const title = humanizeAcpToolTitle(ev.title, ev.toolKind);
        const stepId = ev.toolCallId?.trim() || `acp_step_${currentRound}_${title}`;
        deps.onAcpToolStep?.({
          id: stepId,
          title,
          ...(ev.toolKind ? { kind: ev.toolKind } : {}),
          status,
        });
        if (status === "running") {
          deps.onBusy?.(`正在${title}…`);
        } else if (status === "done") {
          deps.onBusy?.("正在整理结果…");
        }
        return;
      }
      if (ev.kind === "delta") {
        if (!ev.delta) return;
        rawStreamedText += ev.delta;
        const safePrefix = computeSafeStreamedTextPrefix(rawStreamedText);
        if (safePrefix.length > emittedSafeLen) {
          const nextSlice = safePrefix.slice(emittedSafeLen);
          emittedSafeLen = safePrefix.length;
          req.onText?.(nextSlice);
        }
      }
    });

    let cancelSent = false;
    let onAbort: (() => void) | undefined;
    let res: RpcResult<"acp.prompt">;
    try {
      const promptPromise = deps.callAcpPrompt(
        hostDev.id,
        {
          sessionKey: deps.sessionKey,
          streamId,
          prompt,
          ...(promptImages.length > 0 ? { images: promptImages } : {}),
          system: systemWithTools,
          harness: cfg.harness,
          ...(cfg.model ? { model: cfg.model } : {}),
          ...(cfg.effort ? { effort: cfg.effort } : {}),
          ...(cfg.fallbacks?.length ? { fallbacks: cfg.fallbacks } : {}),
          fallbackToRelayModel: cfg.fallbackToModel !== false,
          permissionMode: cfg.permissionMode ?? "auto",
          timeoutMs: deps.timeoutMs,
        },
        deps.timeoutMs + 5_000,
      );
      res = await (req.signal
        ? new Promise<RpcResult<"acp.prompt">>((resolve, reject) => {
            onAbort = () => {
              if (!cancelSent) {
                cancelSent = true;
                void Promise.resolve(
                  deps.callAcpCancel?.(hostDev.id, { sessionKey: deps.sessionKey }, ACP_CANCEL_RPC_TIMEOUT_MS),
                ).catch(() => {});
              }
              reject(new Error("cancelled"));
            };
            if (req.signal!.aborted) {
              onAbort();
              return;
            }
            req.signal!.addEventListener("abort", onAbort, { once: true });
            promptPromise.then(resolve, reject);
          })
        : promptPromise);
    } catch (rpcErr) {
      if (req.signal?.aborted) {
        throw rpcErr instanceof Error ? rpcErr : new Error("cancelled");
      }
      if (
        cfg.fallbackToModel !== false &&
        deps.fallbackLlm &&
        !(rpcErr instanceof Error && /permission_required|auth_required|cancelled/.test(rpcErr.message))
      ) {
        deps.onEvent?.(
          "warn",
          `ACP prompt failed (${clip((rpcErr as Error).message, 160)}); falling back to relay model mode`,
        );
        fellBackToHttpLlm = true;
        return deps.fallbackLlm(req);
      }
      throw rpcErr;
    } finally {
      if (onAbort && req.signal) {
        req.signal.removeEventListener("abort", onAbort);
      }
      unregister?.();
    }

    if (res.ok && res.text.trim()) {
      const effectiveHarness = res.usedHarness ?? cfg.harness;
      deps.markStatefulSession?.(hostDev.id, deps.sessionKey, effectiveHarness);

      const acpSteps = Array.isArray(res.steps) ? [...res.steps] : [];
      if (res.fellBack && res.usedHarness) {
        const friendlyFallback = formatUserModelDisplayName(res.usedModel, {
          harnessId: res.usedHarness,
          fallback: res.usedHarness,
        });
        acpSteps.unshift(`自动切换至 ${friendlyFallback}`);
      }
      const usedModelLabel = `acp:${effectiveHarness}/${res.usedModel ?? cfg.model ?? "default"}`;
      deps.onEvent?.(
        "info",
        `acp.prompt ok on ${hostDev.name} via ${effectiveHarness}/${res.usedModel ?? cfg.model ?? "default"}${res.fellBack ? ` (fallback: ${res.fallbackReason ?? "yes"})` : ""}`,
      );
      if (acpSteps.length > 0) {
        deps.onAcpSteps?.(acpSteps);
      }

      const parsed =
        req.toolChoice === "none"
          ? { calls: [], cleanText: res.text }
          : parseAcpStructuredToolCalls(res.text, allowedNames, `acp_r${currentRound}`);

      if (parsed.calls.length > 0) {
        const content: ContentBlock[] = [];
        if (parsed.cleanText.trim()) {
          content.push({ type: "text", text: parsed.cleanText.trim() });
        }
        content.push(...parsed.calls);
        return {
          model: usedModelLabel,
          stopReason: "tool_use",
          ...(streamedReasoning ? { reasoning: streamedReasoning } : {}),
          content,
        };
      }

      if (emittedSafeLen === 0) {
        req.onText?.(res.text);
      } else if (res.text.startsWith(rawStreamedText.slice(0, emittedSafeLen)) && res.text.length > emittedSafeLen) {
        req.onText?.(res.text.slice(emittedSafeLen));
      }
      return {
        model: usedModelLabel,
        stopReason: "end_turn",
        ...(streamedReasoning ? { reasoning: streamedReasoning } : {}),
        content: [{ type: "text", text: res.text }],
      };
    }

    if (res.fallbackToModelMode === true && cfg.fallbackToModel !== false && deps.fallbackLlm) {
      deps.onEvent?.(
        "warn",
        `ACP returned fallbackToModelMode (${res.error ?? "unavailable"}); falling back to relay model mode`,
      );
      fellBackToHttpLlm = true;
      return deps.fallbackLlm(req);
    }

    // Thrown outside the RPC transport try/catch so explicit non-retryable responses
    // (fallbackToModelMode !== true) never fall back silently to the Relay model.
    throw new Error(formatAcpFailureMessage(res, cfg.harness));
  };
}
