/** Shared execution path for queued tasks, collaboration rooms and team dispatch. */
import type { Llm } from "./llmTypes.ts";
import type { RuntimeVaultInjector } from "./safetyBoundary.ts";
import type { SubagentRunnerFn } from "./subagentEngine.ts";
import { directProgress, projectReadTools, resolveProjectRead } from "./projectProgress.ts";
import { directSystem, linkedSpacesSystemNote, subagentMessages } from "./roomContext.ts";
import { markRoomProjectRead, roomTextStream } from "./botRoomLive.ts";

const SUBAGENT_LLM_MAX_TOKENS = 1_200;
const SUBAGENT_PROGRESS_STARTED_PCT = 25;
const SUBAGENT_PROGRESS_DONE_PCT = 100;

/** Real LLM-backed sub-agent runner (respects `AbortSignal`, scrubs vault secrets, never fabricates fake output). */
export function createLlmSubagentRunner(
  getLlm: () => Llm | undefined,
  vault: RuntimeVaultInjector,
): SubagentRunnerFn {
  return async (job, signal, reportProgress) => {
    if (signal.aborted) throw new Error("cancelled");
    const progress = directProgress(job);
    if (progress) {
      markRoomProjectRead(job);
      reportProgress("reading_project");
      const answer = await progress;
      return { status: "completed", summary: answer, output: answer };
    }
    const llm = getLlm();
    if (!llm) {
      return {
        status: "blocked",
        summary: "当前未配置可用模型，无法执行后台子任务。",
        blockerReason: "no_model_configured",
      };
    }
    reportProgress("thinking", SUBAGENT_PROGRESS_STARTED_PCT);
    const direct = directSystem(job);
    const spaceNote = direct ? undefined : linkedSpacesSystemNote(job);
    const tools = direct ? projectReadTools(job) : [];
    const preview = roomTextStream(job, vault);
    const baseSubagentSystem =
      "你是 Atmamis 主助理派发的独立后台子任务执行器。仅针对给定任务输出简明、严谨、可直接交给主助理汇总的结论；严禁编造事实或执行未授权外部写操作。";
    const res = await llm({
      ...(preview ? { onText: preview.onText, onAttemptStart: preview.reset, requireFinalEvent: true } : {}),
      system: direct ?? (spaceNote ? `${baseSubagentSystem}\n\n${spaceNote}` : baseSubagentSystem),
      messages: subagentMessages(job),
      tools,
      toolChoice: tools.length ? "auto" : "none",
      maxTokens: SUBAGENT_LLM_MAX_TOKENS,
      signal,
    });
    if (signal.aborted) throw new Error("cancelled");
    if (tools.length) {
      const receipt = await resolveProjectRead(job, res);
      if (receipt) return receipt;
    }
    if ((direct || preview) && (res.stopReason !== "end_turn" && res.stopReason !== "stop" && res.stopReason !== "stop_sequence"
      || res.content.some(block => block.type === "tool_use" || block.type === "tool_result"))) {
      return { status: "blocked", summary: "这次未收到完整的文字答复，请重新发送。", blockerReason: "incomplete_direct_answer" };
    }
    const rawText = res.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();
    const cleanText = preview ? preview.final(rawText) : vault.redactString(rawText);
    if (!cleanText) {
      return {
        status: "blocked",
        summary: "子任务模型返回空内容，请检查模型状态。",
        blockerReason: "empty_model_output",
      };
    }
    reportProgress("completed", SUBAGENT_PROGRESS_DONE_PCT);
    return { status: "completed", summary: cleanText, output: cleanText };
  };
}
