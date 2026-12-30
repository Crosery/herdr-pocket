/**
 * One-tap "Edit in chat" prefill prompt builder for H5 / HarmonyOS cards.
 * Mirrored verbatim from `apps/mobile/src/lib/quickEditPrompt.ts`.
 */

export const QUICK_EDIT_BUTTON_LABEL = "在对话里修改";
export const QUICK_EDIT_A11Y_HINT = "带入输入框并由助理直接调整";
export const QUICK_EDIT_MAX_TITLE_CHARS = 72;
export const QUICK_EDIT_MAX_CONTEXT_CHARS = 48;

export type QuickEditTarget =
  | {
      readonly kind: "reminder";
      readonly title: string;
      readonly dueText?: string | null;
      readonly agentName?: string | null;
    }
  | {
      readonly kind: "schedule";
      readonly title: string;
      readonly whenText?: string | null;
      readonly summary?: string | null;
    }
  | {
      readonly kind: "approval";
      readonly title: string;
      readonly summary?: string | null;
      readonly agentName?: string | null;
    };

function cleanFragment(raw: string | null | undefined, maxChars: number): string {
  if (typeof raw !== "string") return "";
  const compact = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!compact) return "";
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function buildQuickEditPrompt(target: QuickEditTarget): string {
  const title = cleanFragment(target.title, QUICK_EDIT_MAX_TITLE_CHARS);

  if (target.kind === "reminder") {
    const due = cleanFragment(target.dueText, QUICK_EDIT_MAX_CONTEXT_CHARS);
    const agent = cleanFragment(target.agentName, QUICK_EDIT_MAX_CONTEXT_CHARS);
    const meta = [due ? `原时间：${due}` : "", agent ? `关联会话：${agent}` : ""]
      .filter(Boolean)
      .join("，");
    const subject = title ? `「${title}」` : "这条提醒";
    return meta
      ? `请帮我修改提醒${subject}（${meta}），调整为：`
      : `请帮我修改提醒${subject}，调整为：`;
  }

  if (target.kind === "schedule") {
    const when = cleanFragment(target.whenText, QUICK_EDIT_MAX_CONTEXT_CHARS);
    const detail = !title ? cleanFragment(target.summary, QUICK_EDIT_MAX_TITLE_CHARS) : "";
    const subject = title ? `「${title}」` : detail ? `「${detail}」` : "这个定时任务";
    return when
      ? `请帮我修改定时任务${subject}（原安排：${when}），调整为：`
      : `请帮我修改定时任务${subject}，调整为：`;
  }

  const agent = cleanFragment(target.agentName, QUICK_EDIT_MAX_CONTEXT_CHARS);
  const fallbackSummary = !title ? cleanFragment(target.summary, QUICK_EDIT_MAX_TITLE_CHARS) : "";
  const subject = title ? `「${title}」` : fallbackSummary ? `「${fallbackSummary}」` : "这项待确认操作";
  return agent
    ? `关于发给「${agent}」的待确认操作${subject}，先不要直接执行，请改成：`
    : `关于待确认操作${subject}，先不要直接执行，请改成：`;
}

/** Prefills and focuses the active mobile web assistant `<textarea>` cleanly via React input event. */
export function prefillWebAssistantComposer(rootEl: ParentNode | null | undefined, prompt: string): boolean {
  if (!rootEl || typeof HTMLTextAreaElement === "undefined") return false;
  const textarea = rootEl.querySelector("textarea");
  if (!(textarea instanceof HTMLTextAreaElement)) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (setter) setter.call(textarea, prompt);
  else textarea.value = prompt;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.focus();
  return true;
}
