import type { PromptView } from "../assistantConfiguration.ts";

/** All three fields travel in the existing base prompt, used by both chat and calls.
 * We own exactly one delimited, human-readable paragraph. Old text, placeholders,
 * other prompts and additions made after the paragraph are never reconstructed. */
const FIELD_LABEL = { style: "定位与说话风格", address: "请称呼我为", habits: "我的工作习惯" };
export type Preference = keyof typeof FIELD_LABEL;
export type ProfileField = Preference | "name" | "avatar";
export type ProfilePatch = Partial<Record<ProfileField, string>>;
export type PromptChange = { text: string } | { reset: true };
const fields = Object.keys(FIELD_LABEL) as Preference[];
const marker = "<!-- pocket:preferences:";
const end = "<!-- /pocket:preferences -->";
const malformed = "偏好段已在原文中改动，请先检查高级提示词原文";
export const PROFILE_SECTIONS = {
  identity: "身份与性格", memory: "对我的记忆与偏好", model: "模型与能力",
} as const;
export type ProfileSection = keyof typeof PROFILE_SECTIONS;
// Relay ConfigStore limits. A quick edit must not silently truncate a long original.
export const PROFILE_NAME_LIMIT = 20;
export const PROFILE_PROMPT_LIMIT = 20_000;
// Same typing pause as the companion name editor; blur and dismissal bypass it.
export const PROFILE_INPUT_PAUSE_MS = 250;

function parse(text: string) {
  const values = { style: "", address: "", habits: "" };
  const start = text.indexOf(marker);
  const finish = text.indexOf(end);
  if (start < 0 && finish < 0) return { values, before: text, after: "", origin: null };
  const lines = text.slice(start, finish).split("\n");
  const origin = lines.shift();
  if (start < 2 || finish < start || text.slice(start - 2, start) !== "\n\n" ||
      start !== text.lastIndexOf(marker) || finish !== text.lastIndexOf(end) ||
      (origin !== marker + "default -->" && origin !== marker + "custom -->") || lines.pop() !== "") {
    throw new Error(malformed);
  }
  for (const line of lines) {
    const key = fields.find(k => line.startsWith(FIELD_LABEL[k] + "："));
    if (!key || values[key]) throw new Error(malformed);
    const value = line.slice(FIELD_LABEL[key].length + 1);
    if (!value.trim()) throw new Error(malformed);
    values[key] = value;
  }
  return { values, before: text.slice(0, start - 2), after: text.slice(finish + end.length), origin };
}

export function readPreferences(text: string) {
  try {
    return { ...parse(text).values, error: "" };
  } catch {
    return { style: "", address: "", habits: "", error: malformed };
  }
}

export function mergePreferences(
  prompt: Pick<PromptView, "id" | "text" | "edited" | "defaultText">,
  patch: Partial<Record<Preference, string>>,
): PromptChange | null {
  if (prompt.id !== "base") throw new Error("没有读到助理的基础设置");
  const { values, before, after, origin } = parse(prompt.text);
  for (const key of fields) {
    if (patch[key] === undefined) continue;
    const value = patch[key].trim();
    if (/[\r\n]/.test(value) || value.includes(marker) || value.includes(end)) {
      throw new Error("请填写一句话，不要包含换行或偏好标记");
    }
    values[key] = value;
  }
  const body = fields.filter(k => values[k]).map(k => FIELD_LABEL[k] + "：" + values[k]);
  const header = origin ?? marker + (prompt.edited ? "custom -->" : "default -->");
  const text = before + (body.length ? ["", "", header, ...body, end].join("\n") : "") + after;
  if (text === prompt.text) return null;
  if (text.length > PROFILE_PROMPT_LIMIT) throw new Error("基础提示词已满，请缩短偏好或整理原文");
  if (!body.length && header === marker + "default -->" && text === prompt.defaultText) return { reset: true };
  if (!text.trim()) throw new Error(malformed);
  return { text };
}

export interface ProfileIO {
  /** A server or device change invalidates even a queued blur from the previous pairing. */
  current: () => boolean;
  rename: (name: string) => Promise<void>;
  choose: (id: string) => Promise<void>;
  latestBase: () => Promise<PromptView | undefined>;
  writeBase: (patch: PromptChange) => Promise<void>;
  saved?: () => void;
}

type DraftState = {
  draft: ProfilePatch;
  phase: "idle" | "pending" | "saving" | "saved" | "error";
  error?: string;
};

/** Shared by the hero and settings, scoped to one pairing. Coalesce typing, not
 * operations: each endpoint acknowledges only the fields it actually accepted.
 * Failed drafts survive closing the card and can be retried or discarded. */
export function createProfileDraft(io: ProfileIO) {
  let state: DraftState = { draft: {}, phase: "idle" };
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let closed = false;
  function publish(next: DraftState) {
    state = next;
    for (const notify of listeners) notify();
  }
  function current() {
    return !closed && io.current();
  }
  function acknowledge(sent: ProfilePatch) {
    if (!current()) return;
    const draft = { ...state.draft };
    for (const key of Object.keys(sent) as ProfileField[]) {
      if (draft[key] === sent[key]) delete draft[key];
    }
    publish({ draft, phase: "saving" });
  }
  async function drain() {
    while (current() && Object.keys(state.draft).length) {
      const { avatar, name, ...prefs } = state.draft;
      publish({ draft: state.draft, phase: "saving" });
      if (avatar !== undefined) {
        await io.choose(avatar);
        acknowledge({ avatar });
      }
      if (name !== undefined && current()) {
        const normalized = name.trim().replace(/\s+/g, " ");
        if (!normalized || normalized.length > PROFILE_NAME_LIMIT) throw new Error("请填写 1 至 20 个字的名字");
        await io.rename(normalized);
        acknowledge({ name });
      }
      if (Object.keys(prefs).length && current()) {
        // The prompt endpoint is last-write-wins, not config.rev. Re-read before
        // merging so edits to unrelated lines made on another client are kept.
        const base = await io.latestBase();
        if (!current()) return;
        if (!base) throw new Error("没有读到助理的基础设置，请刷新后重试");
        const change = mergePreferences(base, prefs);
        if (change) await io.writeBase(change);
        acknowledge(prefs);
      }
    }
    if (current()) {
      publish({ draft: {}, phase: "saved" });
      io.saved?.();
    }
  }
  function flush(): Promise<void> {
    clearTimeout(timer);
    if (running) return running;
    if (!current() || !Object.keys(state.draft).length) return Promise.resolve();
    running = Promise.resolve().then(drain).catch((e: unknown) => {
      if (current()) publish({ draft: state.draft, phase: "error", error: e instanceof Error ? e.message : "保存失败，请重试" });
    }).finally(() => { running = undefined; });
    return running;
  }
  return {
    getSnapshot: () => state,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    edit(key: ProfileField, value: string) {
      if (!current()) return;
      clearTimeout(timer);
      publish({ phase: "pending", draft: { ...state.draft, [key]: value } });
      if (key === "avatar") void flush();
      else timer = setTimeout(() => void flush(), PROFILE_INPUT_PAUSE_MS);
    },
    flush,
    dismiss() {
      if (state.phase === "pending") void flush();
    },
    discard() {
      if (state.phase !== "error") return;
      clearTimeout(timer);
      publish({ phase: "idle", draft: {} });
    },
    invalidate() {
      closed = true;
      clearTimeout(timer);
      publish({ phase: "idle", draft: {} });
      listeners.clear();
    },
  };
}

export type ProfileDraft = ReturnType<typeof createProfileDraft>;
export function profileSaveLabel(phase: DraftState["phase"]) {
  if (phase === "error") return "未保存";
  if (phase === "saved") return "已保存";
  if (phase === "idle") return "修改后自动保存";
  return "保存中…";
}
