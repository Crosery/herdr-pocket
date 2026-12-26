import { normalizeSwitchHarness, parseTerminalModelAndThinking } from "@herdr-pocket/protocol";
import { endsInPanel } from "./hc.ts";

const PROMPT = /^(?:[›»❯>❱➜]|[╰└]─*\s*[›»❯>])(?:\s|$)/u;
const DIVIDER = /^[─━]{4,}$/u;

function linesOf(screen: string) {
  return screen.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split(/\r?\n/).map(l => l.replace(/^[│┃║]\s*|\s*[│┃║]$/gu, "").trim());
}

/** Reject drafts and unknown surfaces. A status line is not a prompt. */
export function checkModelComposer(screen: string, harness: string, expected = "") {
  const lines = linesOf(screen);
  // Command-only prompt prefixes can include a mode indicator before the glyph.
  if (["amp", "antigravity", "gemini"].includes(normalizeSwitchHarness(harness)) && lines.length === 1) {
    lines[0] = lines[0]!.replace(/^[^›»❯>]+\s+>\s*/u, "> ");
  }
  const row = lines.findLastIndex(l => PROMPT.test(l));
  const prompt = lines[row]?.replace(PROMPT, "").trim();
  const stop = lines.findIndex((l, i) => i > row && DIVIDER.test(l));
  const tail = lines.slice(row + 1, stop < 0 ? undefined : stop);
  const start = lines.findLastIndex((line, i) => i < row && (!line || DIVIDER.test(line)));
  const earlierDraft = lines.slice(start + 1, row).some(line => PROMPT.test(line));
  const hasOtherInput = earlierDraft || tail.some(l => l && !parseTerminalModelAndThinking(harness, l).currentModel &&
    !/^(?:\? for shortcuts|\d+% context left|tab to queue|shift\+tab to cycle)/i.test(l));
  if (endsInPanel(screen) || row < 0 || prompt !== expected || hasOtherInput || /esc to interrupt/i.test(lines.slice(row).join("\n"))) {
    throw new Error("请先处理终端草稿或等待空闲，再切换模型");
  }
}
