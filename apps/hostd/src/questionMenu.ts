import { AUTH_MODAL_RE, PERMISSION_MENU_PROMPT_BASE_RE, matchesStrictInteractivePromptLine } from "./screenApprovalGuard.ts";

const MENU_CHROME_LINE_RE =
  /^(?:[─━═┄┈\-_=│┃┌┐└┘├┤┬┴┼╭╮╰╯\s]+|question\s+\d+\s*(?:of|\/)\s*\d+)$/i;
const MENU_HINT_LINE_RE =
  /\b(?:enter\s+to\s+(?:select|confirm|submit)|esc\s+to\s+(?:cancel|dismiss|reject|back)|use\s+arrow|space\s+to\s+toggle|tab\s+to\s+|shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts)\b|↑\/↓|←\/→/i;

export function clipInteractionPrompt(raw: string, max = 160): string | undefined {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  const chars = [...clean];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : clean;
}

export function extractMenuPrompt(lines: readonly string[], firstChoiceIdx: number): string | undefined {
  let questionFallback: string | undefined;
  let plainFallback: string | undefined;
  let commandFallback: string | undefined;
  const start = Math.max(0, firstChoiceIdx - 14);
  for (let i = firstChoiceIdx - 1; i >= start; i -= 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    if (/^[┌╭]/.test(line)) break;
    if (MENU_CHROME_LINE_RE.test(line) || MENU_HINT_LINE_RE.test(line)) continue;
    if (/^[?？]\s+\S/.test(line)) {
      return clipInteractionPrompt(line.replace(/^[?？]\s+/, ""));
    }
    const cleaned = line.replace(/^[☐◆●•▸▶]\s+/, "").trim();
    if (!cleaned) continue;
    if (
      !questionFallback &&
      (matchesStrictInteractivePromptLine(cleaned, PERMISSION_MENU_PROMPT_BASE_RE) || AUTH_MODAL_RE.test(cleaned) || /[?？]\s*$/.test(cleaned))
    ) {
      questionFallback = cleaned;
    } else if (/^\$\s+\S/.test(cleaned)) {
      if (!commandFallback) commandFallback = cleaned;
    } else if (!plainFallback) {
      plainFallback = cleaned;
    }
  }
  const chosen = questionFallback ?? plainFallback ?? commandFallback;
  return chosen ? clipInteractionPrompt(chosen) : undefined;
}
