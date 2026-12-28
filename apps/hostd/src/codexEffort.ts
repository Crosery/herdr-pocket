import { parseModelSwitchTerminalVerdict, parseTerminalModelAndThinking, sameModelId, type Agent } from "@herdr-pocket/protocol";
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
const activeInterruptRe = /\besc\s+(?:to\s+)?(?:interrupt|cancel)\b/i;

function isCodexFooterLine(line: string): boolean {
  if (!line) return false;
  if (/^(?:←\s+for agents\s+·\s+)?\?\s+for shortcuts(?:\s|$)/i.test(line)) return true;
  if (/^←\s+for agents(?:\s|$)/i.test(line)) return true;
  if (/^\d+%\s+context\s+left\b/i.test(line)) return true;
  if (/^(?:tab|enter|esc)\s+to\s+(?:queue|send|submit|cancel|interrupt|edit|dismiss)(?:\s+message)?$/i.test(line)) return true;
  if (/·\s*esc\s+(?:to\s+)?(?:interrupt|cancel)\b/i.test(line)) return true;
  return Boolean(parseTerminalModelAndThinking("codex", line).currentModel);
}

/**
 * Parses actual ANSI SGR state along a single terminal row so extended color sequences
 * (`38;2;r;g;b`, `48;2;r;g;b`, `38;5;2`, `48;5;2`) or cancelled dim (`2;22`) can never
 * be misclassified as a real SGR dim (`2`) placeholder hint.
 */
function hasRealSgrDimPlaceholder(ansiLine: string): boolean {
  let dim = false;
  let plain = "";
  let i = 0;
  while (i < ansiLine.length) {
    if (ansiLine[i] === "\x1b" && ansiLine[i + 1] === "[") {
      const end = ansiLine.indexOf("m", i + 2);
      if (end > i) {
        const body = ansiLine.slice(i + 2, end);
        if (/^[0-9;:]*$/.test(body)) {
          // Colon-form extended colors are a single SGR operand; their channels
          // cannot enable dim. Only semicolon form consumes following operands.
          const codes = body === "" ? [0] : body.split(";").map(part => part.includes(":") ? NaN : Number(part));
          for (let k = 0; k < codes.length; k++) {
            const c = codes[k]!;
            if (c === 0 || c === 22) {
              dim = false;
            } else if (c === 2) {
              dim = true;
            } else if (c === 38 || c === 48 || c === 58) {
              const mode = codes[k + 1];
              if (mode === 2) k += 4; // 24-bit RGB: 38;2;r;g;b
              else if (mode === 5) k += 2; // 256-color: 38;5;n
            }
          }
          i = end + 1;
          continue;
        }
      }
    }
    const ch = ansiLine[i]!;
    plain += ch;
    const trimmed = plain.trimStart();
    if (/^[›»❯]\s+(?:Ask Codex|Ask a follow-up)$/.test(trimmed)) {
      return dim;
    }
    i++;
  }
  return false;
}

function hasActiveInterruptHint(screen: string, row: number): boolean {
  const lines = screen.split(/\r?\n/);
  const tail = lines.slice(Math.max(0, row - 4)).join("\n");
  return activeInterruptRe.test(tail);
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

  // Anchor footer strictly to the contiguous non-empty footer block at the bottom of the screen.
  // Never cross a blank padding row into the composer area so multiline drafts cannot be swallowed.
  let endIdx = lines.length;
  while (endIdx > 0 && !lines[endIdx - 1]) endIdx--;
  let footerStart = endIdx;
  while (footerStart > 0 && lines[footerStart - 1] && isCodexFooterLine(lines[footerStart - 1]!)) {
    footerStart--;
  }
  let contentEnd = footerStart;
  while (contentEnd > 0 && !lines[contentEnd - 1]) contentEnd--;

  const promptIdx = lines.slice(0, contentEnd).findLastIndex((line) => promptLineRe.test(line));
  if (promptIdx < 0) {
    return {
      empty: false,
      prompt: "",
      row: -1,
      footer: parseTerminalModelAndThinking("codex", lines.slice(footerStart, endIdx).join("\n")),
      last: "",
      count: 0,
    };
  }
  const promptSlice = lines.slice(promptIdx, contentEnd);
  const prompt = promptSlice.join("\n");
  const empty = promptSlice.length === 1 && emptyPlaceholderRe.test(prompt);
  const footer = parseTerminalModelAndThinking("codex", lines.slice(footerStart, endIdx).join("\n"));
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

/** Derive the input column from the visible prompt, not a fixed cursor
 * coordinate. Empty rows may have lost the trailing prompt separator. */
export function assertCodexComposer(snapshot: ScreenSnapshot | null, expected = "") {
  const screen = snapshot?.text ?? "";
  const input = composer(screen);
  const line = screen.split(/\r?\n/)[input.row] ?? "";
  const prefix = /^ *[›»❯] */u.exec(line)?.[0];
  const column = prefix?.endsWith(" ") ? prefix.length : (prefix?.length ?? 0) + 1;
  const cursor = snapshot?.cursor;
  const hint = snapshot?.ansi.split("\n")[input.row] ?? "";
  const valid = expected
    ? !input.prompt.includes("\n") && input.prompt.replace(/^[›»❯] +/u, "") === expected
    : input.empty && (input.prompt.length === 1 || hasRealSgrDimPlaceholder(hint));
  if (!prefix || !cursor?.visible || cursor.y !== input.row || cursor.x !== column + expected.length ||
      !valid || endsInPanel(screen) || hasActiveInterruptHint(screen, input.row)) {
    throw new Error(expected ? "终端输入已变化，未按回车" : "请先处理终端草稿或等待空闲，再重试");
  }
  return input;
}

/** Rollback is not permission to submit. A warning can own the visual
 * cursor while the whole line still belongs to our failed command. */
export function ownsCodexModelLine(snapshot: ScreenSnapshot, command: string): boolean {
  const input = composer(snapshot.text);
  const { cursor } = snapshot;
  const lines = snapshot.text.split(/\r?\n/);
  const raw = lines[input.row] ?? "";
  if (!command.startsWith("/") || input.prompt.includes("\n") ||
      raw.replace(/^ *[›»❯] /u, "") !== command ||
      endsInPanel(snapshot.text) || hasActiveInterruptHint(snapshot.text, input.row)) return false;
  if (cursor?.y === input.row) return cursor.x === raw.length;
  return Boolean(cursor && cursor.y > input.row && /(?:⚠\s*\d+\s+warnings?\b|f2 to view\b)/i.test(lines[cursor.y] ?? ""));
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
  const before = assertCodexComposer(snapshot);
  const displayed = before.footer.currentModel;
  if (displayed && !sameModelId(displayed, agent.model) && !agent.model.endsWith(`/${displayed}`)) {
    throw new Error("当前模型已更换，请刷新");
  }
  io.checkTarget();
  const command = `/model --reasoning=${effort}`;
  await io.send(command, async () => {
    const current = assertCodexComposer(await io.snapshot(), command);
    if (current.prompt[0] !== before.prompt[0]) throw new Error("终端输入已变化，未按回车");
    io.checkTarget();
  });
  const until = performance.now() + CONFIRM_DEADLINE_MS;
  do {
    io.checkTarget();
    const afterText = await io.read();
    const outcome = parseModelSwitchTerminalVerdict(screen, afterText, agent.model, effort, agent.harness);
    if (outcome.status === "rejected") throw new Error("当前 Codex 模型不可用或不支持此档位");
    if (outcome.status === "fallback") throw new Error(outcome.reason);
    const after = composer(afterText);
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
