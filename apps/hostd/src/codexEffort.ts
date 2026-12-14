import { parseTerminalModelAndThinking, sameModelId, type Agent } from "@herdr-pocket/protocol";
import { setTimeout as wait } from "node:timers/promises";
import { switchLoadedCodexEffort } from "./codexThread.ts";
import type { ScreenSnapshot } from "./hcscreen.ts";
import { endsInPanel } from "./hc.ts";

// Bound sampling of a CLI repaint, never infer acceptance from elapsed time.
const REPAINT_MS = 40;
const CONFIRM_DEADLINE_MS = 2800;
const effortWord = /^(?:none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/;
const rule = /^[─━]{4,}$/;
const promptLineRe = /^[›»❯](?:\s|$)/;
const emptyPlaceholderRe = /^[›»❯](?:\s+(?:Ask Codex to do anything|Ask a follow-up question))?$/;
const dimPlaceholderAnsiRe = /\x1b\[(?:\d+;)*2(?:;\d+)*m(?:Ask Codex|Ask a follow-up)/;

function isCodexFooterLine(line: string): boolean {
  if (!line) return false;
  if (/\?\s+for shortcuts\b/i.test(line)) return true;
  if (/←\s+for agents\b/i.test(line)) return true;
  if (/\b\d+%\s+context\s+left\b/i.test(line)) return true;
  if (/\bfor\s+(?:shortcuts|commands)\b/i.test(line)) return true;
  if (/^(?:tab|enter|esc)\s+to\s+(?:queue|send|submit|cancel|interrupt|edit|dismiss)\b/i.test(line)) return true;
  if (/·\s*esc\s+(?:to\s+)?(?:interrupt|cancel)\b/i.test(line)) return true;
  return Boolean(parseTerminalModelAndThinking("codex", line).currentModel);
}

function composer(screen: string) {
  const lines = screen
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => line.trim());
  const end = lines.findLastIndex((line) => rule.test(line));
  const start = lines.findLastIndex((line, i) => i < end && rule.test(line));
  // Modern codex-cli (e.g. 0.177+) renders a shaded unbordered composer without `─━` dividers.
  // Only treat `─━` rules as composer borders when no live prompt line appears below them
  // (preventing Markdown table borders in chat output from hijacking composer detection).
  const hasPromptAfterEnd = end >= 0 && lines.slice(end + 1).some((line) => promptLineRe.test(line));
  if (start >= 0 && end > start && !hasPromptAfterEnd) {
    const prompt = lines.slice(start + 1, end).join("\n");
    const empty = end === start + 2 && emptyPlaceholderRe.test(prompt);
    const footer = parseTerminalModelAndThinking("codex", lines.slice(end + 1).join("\n"));
    const messages = lines.slice(0, start).filter(Boolean);
    // A long model id can cause the confirmation to wrap onto the next line.
    const marker = messages.findLastIndex((line) => /^[•■]\s+/.test(line));
    const last = marker < 0 ? "" : messages.slice(marker).join(" ");
    return {
      empty,
      prompt,
      row: start + 1,
      footer,
      last,
      count: messages.filter((line) => /^• Model changed to /.test(line)).length,
    };
  }

  let footerStart = lines.length;
  while (footerStart > 0 && (!lines[footerStart - 1] || isCodexFooterLine(lines[footerStart - 1]!))) {
    footerStart--;
  }
  const promptIdx = lines.slice(0, footerStart).findLastIndex((line) => promptLineRe.test(line));
  if (promptIdx < 0) {
    return {
      empty: false,
      prompt: "",
      row: -1,
      footer: parseTerminalModelAndThinking("codex", lines.slice(footerStart).join("\n")),
      last: "",
      count: 0,
    };
  }
  const promptSlice = lines.slice(promptIdx, footerStart);
  while (promptSlice.length > 1 && !promptSlice[promptSlice.length - 1]) {
    promptSlice.pop();
  }
  const prompt = promptSlice.join("\n");
  const empty = promptSlice.length === 1 && emptyPlaceholderRe.test(prompt);
  const footer = parseTerminalModelAndThinking("codex", lines.slice(footerStart).join("\n"));
  const messages = lines.slice(0, promptIdx).filter(Boolean);
  const marker = messages.findLastIndex((line) => /^[•■]\s+/.test(line));
  const last = marker < 0 ? "" : messages.slice(marker).join(" ");
  return {
    empty,
    prompt,
    row: promptIdx,
    footer,
    last,
    count: messages.filter((line) => /^• Model changed to /.test(line)).length,
  };
}

export async function switchCodexEffort(
  agent: Agent,
  effort: string,
  io: {
    checkTarget: () => void;
    standalone: boolean;
    read: () => Promise<string>;
    snapshot: () => Promise<ScreenSnapshot | null>;
    send: (text: string, beforeEnter: () => Promise<void>) => Promise<void>;
  },
) {
  if (
    typeof effort !== "string" ||
    !effortWord.test(effort) ||
    (effort === "persistent" && !/(?:^|\/)gpt-/i.test(agent.model ?? ""))
  ) {
    throw new Error("当前模型不支持此思考等级");
  }
  if (!agent.model) throw new Error("无法核实当前模型，请刷新");
  if (!io.standalone) {
    const observed = await switchLoadedCodexEffort(agent, effort, io.checkTarget);
    if (observed) return observed;
  }
  // Standalone TUI: Codex validates its own live catalog. Omitting the model keeps the exact
  // current selection even when multiple providers have the same display name.
  const snapshot = await io.snapshot();
  const screen = snapshot?.text ?? "";
  const before = composer(screen);
  // A draft can be byte-identical to the placeholder. Only the terminal paints a dim hint.
  const hint = snapshot?.ansi.split("\n")[before.row] ?? "";
  const cursor = snapshot?.cursor;
  const activeRegion = screen.split(/\r?\n/).slice(Math.max(0, before.row - 4)).join("\n");
  if (
    !cursor?.visible ||
    before.row < 0 ||
    cursor.y !== before.row ||
    cursor.x !== 2 ||
    !before.empty ||
    (before.prompt.length > 1 && !dimPlaceholderAnsiRe.test(hint)) ||
    endsInPanel(screen) ||
    /(?:esc to (?:interrupt|cancel)|·\s*esc cancel\b)/i.test(activeRegion)
  ) {
    throw new Error("请先处理终端草稿或等待空闲，再重试");
  }
  const displayed = before.footer.currentModel;
  if (displayed && !sameModelId(displayed, agent.model) && !agent.model.endsWith(`/${displayed}`)) {
    throw new Error("当前模型已更换，请刷新");
  }
  io.checkTarget();
  const command = `/model --reasoning=${effort}`;
  await io.send(command, async () => {
    const current = await io.snapshot();
    const input = composer(current?.text ?? "");
    if (
      !current?.cursor?.visible ||
      current.cursor.y !== input.row ||
      current.cursor.x !== command.length + 2 ||
      input.prompt !== `${before.prompt[0]} ${command}` ||
      endsInPanel(current.text)
    ) {
      throw new Error("终端输入已变化，未按回车");
    }
  });
  const until = performance.now() + CONFIRM_DEADLINE_MS;
  do {
    io.checkTarget();
    const after = composer(await io.read());
    if (after.last !== before.last || after.count !== before.count) {
      if (/^■ /.test(after.last)) throw new Error("当前 Codex 模型不可用或不支持此档位");
      const ack = /^• Model changed to (\S+) (\S+) for this session only$/.exec(after.last);
      if (ack && sameModelId(ack[1], agent.model) && ack[2] === effort) {
        return { currentModel: agent.model, currentThinking: effort };
      }
    }
    if (
      after.empty &&
      sameModelId(after.footer.currentModel, agent.model) &&
      after.footer.currentThinking === effort &&
      before.footer.currentThinking !== effort
    )
      return after.footer;
    await wait(REPAINT_MS);
  } while (performance.now() < until);
  return undefined;
}
