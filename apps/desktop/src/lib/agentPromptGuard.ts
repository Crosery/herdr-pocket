import {
  isQuestionCountPrompt, isQuestionToolName, parseTerminalChoices,
  type Agent, type ConvEvent, type TerminalChoiceOption,
} from "@herdr-pocket/protocol";
import { hasPromptEvidence, promptIdentity } from "./agentPromptEvidence";
import {
  buildAskQuestionDeck, extractTerminalChoicePrompt, findOpenQuestionToolCallWithId,
  type AskQuestionDeckState,
} from "./askQuestion";

type OpenCall = ReturnType<typeof findOpenQuestionToolCallWithId>;
export type LivePrompt = {
  identity: string;
  call: OpenCall;
  interaction: Agent["interaction"];
};

/** Input comes from the event owner, never an adjacent pane or a child stream. */
export function inspectAgentPrompt(agent: Agent, events: ConvEvent[], sessionKey?: string | null) {
  const none = { prompt: null, answered: false };
  if (agent.errored || agent.isShell || agent.exitedToShell || agent.dormant || agent.subscreen ||
      (agent.status !== "working" && agent.status !== "blocked") ||
      (sessionKey && agent.sessionKey && sessionKey !== agent.sessionKey)) return none;
  const ownEvents = sessionKey && agent.sessionKey === sessionKey ? events : [];
  const interaction = hasPromptEvidence(agent) ? agent.interaction : undefined;
  const terminalGate = interaction?.kind === "auth" || interaction?.kind === "permission";
  // A structured answer must never be applied to a new permission dialog.
  const call = terminalGate ? null : findOpenQuestionToolCallWithId(ownEvents);
  let settledQuestion = false;
  let newerTurn = false;
  for (let i = ownEvents.length - 1; i >= 0; i--) {
    const ev = ownEvents[i]!;
    if (ev.kind === "tool_call" && isQuestionToolName(ev.name)) {
      settledQuestion = !call;
      break;
    }
    if ((ev.kind === "user_message" && !ev.synthetic) || ev.kind === "turn_start") {
      if (agent.status === "blocked" && agent.statusSince && ev.ts > agent.statusSince) newerTurn = true;
    }
  }
  const toolBacked = interaction?.source === "structured_tool" || isQuestionCountPrompt(interaction?.prompt);
  if (interaction && !call && (newerTurn || (toolBacked && settledQuestion))) {
    return { prompt: null, answered: true };
  }
  if (!interaction && !call) return none;
  if (agent.interaction && !interaction) return none;
  const identity = JSON.stringify([promptIdentity(agent), call?.callId, call?.questions]);
  return { prompt: { identity, interaction, call }, answered: false };
}

const clean = (s?: string) => (s ?? "").trim().replace(/\s+/g, " ").replace(/^[?？]\s*/, "");
function sameOptions(a: readonly TerminalChoiceOption[], b: readonly TerminalChoiceOption[]) {
  return a.length > 0 && a.length === b.length &&
    a.every((c, i) => c.key === b[i]?.key && clean(c.label) === clean(b[i]?.label) && c.checked === b[i]?.checked);
}

/** A menu is actionable only when its prompt and choices agree with the active
 * request. Never use scrollback to invent an approval or to rename an option. */
export function currentPromptDeck(
  prompt: LivePrompt, events: ConvEvent[], lines: string[], status: Agent["status"],
): AskQuestionDeckState | null {
  const { interaction, call } = prompt;
  if (call?.isAsync && !interaction?.choices?.length) {
    return buildAskQuestionDeck({ events, choices: [], choiceLines: [], agentStatus: status });
  }
  if (!lines.length) return null;
  const choices = parseTerminalChoices(lines);
  const question = clean(extractTerminalChoicePrompt(lines));
  if (!choices.length || !question) return null;
  if (interaction?.source === "terminal") {
    if (interaction.choices?.length && !sameOptions(choices, interaction.choices)) return null;
    if (interaction.prompt && clean(interaction.prompt) !== question) return null;
    if (!interaction.prompt && !interaction.choices?.length) return null;
  } else {
    const matching = call?.questions.find(q => clean(q.question) === question);
    if (!matching || matching.options.length !== choices.length ||
        !matching.options.every((opt, i) => [opt.rawLabel, opt.title].some(s => clean(s) === clean(choices[i]?.label)))) return null;
  }
  const gate = interaction?.kind === "permission" || interaction?.kind === "auth";
  const deck = buildAskQuestionDeck({
    events: gate ? [] : events, choices, choiceLines: lines, interaction, agentStatus: status,
  });
  if (!deck?.terminalMenuSynced) return null;
  // The live labels, not a possibly unrelated tool's index, determine what is authorized.
  const active = call?.questions[deck.currentQuestionIndex];
  if (active && !deck.isSubmitStep && (clean(deck.question) !== question ||
      active.options.length !== choices.length ||
      !active.options.every((opt, i) => [opt.rawLabel, opt.title].some(s => clean(s) === clean(choices[i]?.label))))) {
    return buildAskQuestionDeck({ events: [], choices, choiceLines: lines, interaction, agentStatus: status });
  }
  return deck;
}

export interface PromptTransport {
  current: () => boolean;
  read: () => Promise<string[]>;
  key: (key: string) => Promise<unknown>;
  input: (text: string) => Promise<unknown>;
  wait: (ms: number) => Promise<void>;
}

export const CHOICE_SCREEN_LINES = 50;
const CURSOR_PAINT_MS = 55; // Preserve the existing terminal repaint intervals between steps.
const WRITE_IN_OPEN_MS = 120;
const WRITE_IN_PAINT_MS = 70;

function matchingScreen(before: string[], after: string[], deck: AskQuestionDeckState, cursor: number) {
  const question = clean(extractTerminalChoicePrompt(before));
  const choices = parseTerminalChoices(after);
  return question && clean(extractTerminalChoicePrompt(after)) === question &&
    sameOptions(deck.entries, choices) && choices.findIndex(c => c.selected) === cursor;
}

/** No fallthrough write after a lost acknowledgement. An arrow may move the
 * cursor but must never give Enter permission to accept the next screen. */
export async function sendVerifiedMenuAction(
  io: PromptTransport, deck: AskQuestionDeckState, lines: string[], keys: string[], writeIn?: string,
): Promise<boolean> {
  if (!io.current() || !keys.length || !deck.terminalMenuSynced || deck.asyncMessageReply) return false;
  let cursor = deck.entries.findIndex(c => c.selected);
  if (cursor < 0 || !matchingScreen(lines, lines, deck, cursor)) return false;
  if (writeIn !== undefined && (!writeIn.trim() || /[\x00-\x1f\x7f]/.test(writeIn))) return false;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (!["up", "down", "left", "right", "space", "esc", "enter"].includes(key)) return false;
    if (i) await io.wait(CURSOR_PAINT_MS);
    if (!io.current()) return false;
    const screen = await io.read();
    if (!io.current() || !matchingScreen(lines, screen, deck, cursor)) return false;
    if (key === "up") cursor--;
    if (key === "down") cursor++;
    if (cursor < 0 || cursor >= deck.entries.length) return false;
    if (writeIn !== undefined && key === "enter" && !deck.entries[cursor]?.isWriteIn) return false;
    await io.key(key);
  }
  if (writeIn !== undefined) {
    const prompt = clean(extractTerminalChoicePrompt(lines));
    const ownsField = (screen: string[]) =>
      Boolean(prompt) && screen.some(line => clean(line) === prompt) && !parseTerminalChoices(screen).length;
    await io.wait(WRITE_IN_OPEN_MS);
    if (!io.current()) return false;
    const field = await io.read();
    if (!io.current() || !ownsField(field) || !field.some(line => /(?:请输入|输入回答|type your answer|write.in)/i.test(line))) return false;
    await io.input(writeIn);
    await io.wait(WRITE_IN_PAINT_MS);
    if (!io.current()) return false;
    const echo = await io.read();
    if (!io.current() || !ownsField(echo) || !echo.some(line => line.trimEnd().endsWith(writeIn))) return false;
    await io.key("enter");
  }
  return true;
}
