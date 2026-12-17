import type { AssistantAcpConfig, Device, RpcParams, RpcResult } from "@herdr-pocket/protocol";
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
 *   {"tool_calls":[{"name":"browser_act","input":{"device":"家里的 Mac","op":"open","url":"https://x.com"}}]}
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
    "中枢执行完工具后会把真实结果（含远端设备返回的数据）发给你，你再继续下一步或用自然中文回复主人。普通闲聊或无需上述跨设备中枢工具时，直接正常用中文回答即可。",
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
): string {
  if (messages.length === 0) return "";
  const latest = messages[messages.length - 1]!;
  const latestText = renderMessageContentText(latest.content);

  if (round === 0) {
    if (messages.length <= 1) return latestText;
    const recentPrior = messages.slice(Math.max(0, messages.length - 7), messages.length - 1);
    const historyLines: string[] = [];
    for (const m of recentPrior) {
      const rendered = clip(oneLine(renderMessageContentText(m.content)), 360);
      if (!rendered) continue;
      historyLines.push(`${m.role === "user" ? "用户" : "小羊"}: ${rendered}`);
    }
    if (!historyLines.length) return latestText;
    return `[近期对话上下文]\n${historyLines.join("\n")}\n\n[当前用户消息]\n${latestText}`;
  }

  const suffix =
    toolChoice === "none"
      ? "\n\n请基于以上工具执行结果直接用自然中文给出最终回复，不要再输出 tool_calls JSON。"
      : "\n\n如需继续调用中枢工具，请继续只输出 {\"tool_calls\":[...]} JSON；若已完成核查或操作，请直接用自然中文回复用户。";
  return `${latestText}${suffix}`;
}

export interface AcpBackedLlmDeps {
  sessionKey: string;
  timeoutMs: number;
  getAcpConfig: () => AssistantAcpConfig | undefined;
  resolveHostDevice: () => Device | undefined;
  callAcpPrompt: (deviceId: string, params: RpcParams<"acp.prompt">, rpcTimeoutMs: number) => Promise<RpcResult<"acp.prompt">>;
  fallbackLlm?: Llm;
  onBusy?: (label: string) => void;
  onAcpSteps?: (steps: string[]) => void;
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
      throw new Error("未选择可用的本地助手（ACP）且未设置备用模型");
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
      throw new Error("当前没有在线的电脑可运行本地助手");
    }

    const currentRound = roundCounter++;
    const label = `${cfg.harness}${cfg.model ? `/${cfg.model}` : ""}`;
    deps.onBusy?.(`ACP · ${label}`);

    const systemWithTools = buildAcpSystemWithRelayToolProtocol(req.system, req.tools);
    const prompt = formatAcpRoundPrompt(req.messages, currentRound, req.toolChoice);
    const allowedNames = new Set(req.tools.map((t) => t.name));

    try {
      const res = await deps.callAcpPrompt(
        hostDev.id,
        {
          sessionKey: deps.sessionKey,
          prompt,
          system: systemWithTools,
          harness: cfg.harness,
          ...(cfg.model ? { model: cfg.model } : {}),
          ...(cfg.effort ? { effort: cfg.effort } : {}),
          ...(cfg.fallbacks?.length ? { fallbacks: cfg.fallbacks } : {}),
          permissionMode: cfg.permissionMode ?? "auto",
          timeoutMs: deps.timeoutMs,
        },
        deps.timeoutMs + 5_000,
      );

      if (res.ok && res.text.trim()) {
        const acpSteps = Array.isArray(res.steps) ? [...res.steps] : [];
        if (res.fellBack && res.usedHarness) {
          acpSteps.unshift(`自动切换至 ${res.usedHarness}${res.usedModel ? `/${res.usedModel}` : ""}`);
        }
        const usedModelLabel = `acp:${res.usedHarness ?? cfg.harness}/${res.usedModel ?? cfg.model ?? "default"}`;
        deps.onEvent?.(
          "info",
          `acp.prompt ok on ${hostDev.name} via ${res.usedHarness ?? cfg.harness}/${res.usedModel ?? cfg.model ?? "default"}${res.fellBack ? ` (fallback: ${res.fallbackReason ?? "yes"})` : ""}`,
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
            content,
          };
        }

        req.onText?.(res.text);
        return {
          model: usedModelLabel,
          stopReason: "end_turn",
          content: [{ type: "text", text: res.text }],
        };
      }

      if ((res.fallbackToModelMode || !res.ok) && cfg.fallbackToModel !== false && deps.fallbackLlm) {
        deps.onEvent?.(
          "warn",
          `ACP returned fallbackToModelMode (${res.error ?? "unavailable"}); falling back to relay model mode`,
        );
        fellBackToHttpLlm = true;
        return deps.fallbackLlm(req);
      }

      throw new Error(res.error || "本地助手执行未返回内容");
    } catch (err) {
      if (cfg.fallbackToModel !== false && deps.fallbackLlm) {
        deps.onEvent?.(
          "warn",
          `ACP prompt failed (${clip((err as Error).message, 160)}); falling back to relay model mode`,
        );
        fellBackToHttpLlm = true;
        return deps.fallbackLlm(req);
      }
      throw err;
    }
  };
}
