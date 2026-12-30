import {
  isAsyncQuestionAcceptedOutput, isAsyncQuestionToolName, isQuestionCountPrompt, isQuestionToolName,
  parseConvPos, summarizeAskQuestionInput, type Agent, type AgentInteraction, type ConvEvent,
} from "@herdr-pocket/protocol";

// Existing synchronous fallback covers a short screen scan lag. Asynchronous calls are allowed
// to keep doing other work indefinitely, so for them only actual lifecycle events count.
const SYNC_SCREEN_GRACE_MS = 15_000;
const QUESTION_PREVIEW_CHARS = 96; // Existing host roster preview budget.

interface LiveQuestion {
  callId: string;
  sessionKey: string;
  programPid?: number;
  clearedAt?: number;
  detectedAt: number;
  prompt: string;
  async: boolean;
  position: number | null;
  ts: number;
}

export function isFoldedQuestion(interaction?: AgentInteraction | null): boolean {
  return interaction?.kind === "question" && !interaction.choices?.length && isQuestionCountPrompt(interaction.prompt);
}

function sameInstance(agent: Agent, live: LiveQuestion): boolean {
  return agent.sessionKey === live.sessionKey && agent.sessionClearedAt === live.clearedAt &&
    (live.programPid === undefined || live.programPid === agent.programPid);
}

function older(event: ConvEvent, live: LiveQuestion): boolean {
  const pos = parseConvPos(event.pos);
  return pos !== null && live.position !== null ? pos < live.position : event.ts < live.ts;
}

/** One current question per agent. In particular, another tool's completion cannot answer it. */
export class LiveQuestions extends Map<string, LiveQuestion> {
  // The terminal may repaint the exact same folded banner after the real answer.
  // Release this fence on a new call, a different terminal state or a screen without the banner.
  private readonly answered = new Map<string, { sessionKey: string; rawSig: string }>();

  prune(liveKeys: Set<string>): void {
    for (const key of this.keys()) if (!liveKeys.has(key)) this.delete(key);
    for (const key of this.answered.keys()) if (!liveKeys.has(key)) this.answered.delete(key);
  }

  screen(agent: Agent, rawSig: string, interaction: AgentInteraction | null): AgentInteraction | null {
    const last = this.answered.get(agent.key);
    if (last && last.sessionKey === agent.sessionKey && last.rawSig === rawSig && isFoldedQuestion(interaction)) return null;
    if (last) this.answered.delete(agent.key);
    return interaction;
  }

  observe(agent: Agent, sessionKey: string, event: ConvEvent, rawSig?: string): boolean {
    if (event.kind !== "tool_call" && event.kind !== "tool_result" && event.kind !== "user_message" && event.kind !== "turn_end") return false;
    if (agent.sessionKey !== sessionKey) return false;
    const live = this.get(agent.key);
    if (live && sameInstance(agent, live) && older(event, live)) return false;
    if (event.kind === "tool_call" && isQuestionToolName(event.name)) {
      this.answered.delete(agent.key);
      this.set(agent.key, {
        callId: event.call_id || event.id, sessionKey, programPid: agent.programPid, clearedAt: agent.sessionClearedAt,
        detectedAt: Date.now(), prompt: summarizeAskQuestionInput(event.input, QUESTION_PREVIEW_CHARS),
        async: isAsyncQuestionToolName(event.name), position: parseConvPos(event.pos), ts: event.ts,
      });
      return true;
    }
    if (!live) return false;
    if (!sameInstance(agent, live)) return this.delete(agent.key);
    const settle = () => {
      if (live.async && rawSig) this.answered.set(agent.key, { sessionKey, rawSig });
      return this.delete(agent.key);
    };
    if (event.kind === "user_message" && !event.synthetic) return settle();
    if (event.kind === "turn_end" && !live.async) return this.delete(agent.key);
    if (event.kind !== "tool_result" || event.partial) return false;
    // Some old synchronous adapters omit IDs. For async, require an exact call or a named receipt.
    if (event.call_id ? event.call_id !== live.callId :
        live.async ? !isAsyncQuestionToolName(event.name) : !!event.name && !isQuestionToolName(event.name)) return false;
    if (live.async && !event.is_error && isAsyncQuestionAcceptedOutput(event.output)) return false;
    return settle();
  }

  /** Real keyboard choices come exclusively from a verified terminal menu. Structured questions
   * use the original tool_call for labels, not synthetic cursor coordinates in a collapsed composer. */
  project(agent: Agent, now: number, screen?: AgentInteraction): Agent | undefined {
    let live = this.get(agent.key);
    if (live && (!sameInstance(agent, live) || agent.isShell || agent.exitedToShell || agent.dormant || agent.errored ||
        (!live.async && now - live.detectedAt > SYNC_SCREEN_GRACE_MS) ||
        (agent.status !== "working" && agent.status !== "blocked" && !(live.async && screen?.kind === "question")))) {
      this.delete(agent.key);
      live = undefined;
    }
    const folded = isFoldedQuestion(screen);
    const protectedKind = agent.statusKind === "auth" || (agent.statusKind === "permission" &&
      !(folded && (!agent.statusNote || isQuestionCountPrompt(agent.statusNote))));
    if (screen && (!folded || !live?.async || protectedKind)) {
      const kind = protectedKind ? agent.statusKind! : screen.kind;
      const replaceNote = Boolean(
        screen.prompt && (!agent.statusNote || (!protectedKind && agent.statusKind && screen.kind !== agent.statusKind)),
      );
      return {
        ...agent, status: "blocked", statusKind: kind,
        ...(replaceNote ? { statusNote: screen.prompt } : {}),
        interaction: kind === screen.kind ? screen : { ...screen, kind },
      };
    }
    if (!live || protectedKind || agent.interaction) return;
    return {
      ...agent, status: "blocked", statusKind: "question",
      statusNote: !agent.statusNote || isQuestionCountPrompt(agent.statusNote) ? live.prompt : agent.statusNote,
      interaction: { kind: "question", prompt: live.prompt, source: "structured_tool" },
    };
  }
}
