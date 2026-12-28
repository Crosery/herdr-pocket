/**
 * Shared first-conversation vocabulary. Neither raw conversation nor a model's
 * guesses belong in this document. A suggestion is not a write permission.
 */
import { isSecretLikeAccountString } from "./accountRegistry.ts";
import { containsPairingMaterial } from "./pairingMaterial.ts";
import { redactSecretPatterns } from "./connectorSetup.ts";

export const MAX_SYNCED_ASSISTANT_CUSTOM_NAME_LEN = 20;
/** Both assistant clients currently transmit at most 4000 UTF-16 code units. Never slice a draft to fit. */
export const INTRO_TEXT_LIMIT = 4000;
export const FIRST_NOTE_FIELDS = ["callMe", "companion", "preference"] as const;
export type FirstNoteField = (typeof FIRST_NOTE_FIELDS)[number];
export type FirstNote = Partial<Record<FirstNoteField, string>>;
export const FIRST_NOTE_LABELS: Record<FirstNoteField, string> = {
  callMe: "怎么称呼我", companion: "助理名字", preference: "我的习惯",
};
export interface FirstProfile {
  version: 1;
  revision: number;
  intro: "new" | "skipped" | "known";
  facts: FirstNote;
}

export type FirstRunContext = { explicitlyEnabled: boolean } & (
  | { paired: false; previous: boolean }
  | { paired: true; loaded: boolean; eligible?: boolean; hasHistory: boolean; ready: boolean }
);

/** Absence of a name, default artwork and an empty chat are never proof of a new account. */
export function firstRunPath(ctx: FirstRunContext) {
  if (!ctx.explicitlyEnabled) return "original";
  if (!ctx.paired) return ctx.previous ? "original" : "local";
  if (!ctx.loaded) return "waiting";
  if (ctx.hasHistory || ctx.eligible === false) return "existing";
  if (ctx.eligible !== true) return "original";
  return ctx.ready ? "ready" : "connect";
}

/** This namespace deliberately does not cross the guest/pair boundary, even on the same device. */
export function firstRunStorageKey(server: string | null, deviceId: string | null): string | null {
  const prefix = "pocket.first-conversation.v1:";
  if (!server) return deviceId ? null : prefix + "guest";
  if (!deviceId?.trim() || containsPairingMaterial(server) || /[?#@\s\\]/u.test(server) || !/^https?:\/\/[^/]/iu.test(server)) return null;
  return prefix + JSON.stringify([server.replace(/\/+$/, ""), deviceId]);
}

export function firstNoteIsSensitive(value: string): boolean {
  const plain = value.normalize("NFKC").replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "");
  // Reuse both transport guards. Do not store fragments of pairing links either.
  return containsPairingMaterial(plain) || isSecretLikeAccountString(plain) || redactSecretPatterns(plain) !== plain ||
    /(?:密[钥碼码]|口令|口令码|令牌|验[证證]码|配对码|私钥|助记词|凭据|密码|授权码|访问密钥|bearer\s|pass(?:word|phrase)|api[\s_-]*key|secret|private[\s_-]*key|(?:access|refresh|id)[\s_-]*token|[?&](?:pair|approve|token)=|:\/\/[^\s/]+:[^\s/]+@)/iu.test(plain);
}

export const FIRST_SECRET_HINT = "别把密钥或配对码写在对话里。可以先删掉它，再继续。";
export const normalFirstText = (v: string) => v.normalize("NFC").trim();

export function firstNoteIssue(field: FirstNoteField, value: string): string | undefined {
  if (firstNoteIsSensitive(value)) return FIRST_SECRET_HINT;
  if (field !== "preference" && value.length > MAX_SYNCED_ASSISTANT_CUSTOM_NAME_LEN) {
    return "称呼最多 " + MAX_SYNCED_ASSISTANT_CUSTOM_NAME_LEN + " 个字。";
  }
  if (value.length > INTRO_TEXT_LIMIT) return "这条习惯太长了，挑最重要的说吧。";
  if (/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u.test(value)) return "请写成一行，不要带隐藏字符。";
  return undefined;
}

/** null input = no saved record; null result = unreadable or a future version. Never overwrite the latter. */
export function readFirstProfile(raw: string | null): FirstProfile | null {
  if (raw === null) return { version: 1, revision: 0, intro: "new", facts: {} };
  try {
    const data = JSON.parse(raw);
    if (data?.version !== 1 || !Number.isSafeInteger(data.revision) || data.revision < 0 ||
        data.revision >= Number.MAX_SAFE_INTEGER || !["new", "skipped", "known"].includes(data.intro) ||
        !data.facts || typeof data.facts !== "object" || Array.isArray(data.facts)) return null;
    if (Object.keys(data.facts).some(k => !(FIRST_NOTE_FIELDS as readonly string[]).includes(k))) return null;
    const facts: FirstNote = {};
    for (const field of FIRST_NOTE_FIELDS) {
      const text = data.facts[field];
      if (text === undefined) continue;
      if (typeof text !== "string" || !text.trim() || firstNoteIssue(field, text)) return null;
      facts[field] = normalFirstText(text);
    }
    return { version: 1, revision: data.revision, intro: data.intro, facts };
  } catch { return null; }
}

const skip = /^(?:请|咱们|我们|还是|好了|那)?(?:先)?(?:别(?:聊|问|介绍)了?|不(?:用|想)(?:聊|问|介绍)了?|不聊了?|不(?:起|取)名(?:字)?了?|跳过(?:介绍)?|直接(?:开始|干活|做事|工作)|稍后再说|以后再聊|先做事)[\s，。！!,.：:、]*/u;
export function splitFirstRequest(input: string) {
  let request = input;
  while (skip.test(request)) request = request.replace(skip, "");
  return { skipped: request !== input, request };
}

/** Only whole, positive, first-person statements. Don't mine a task, quote or question for facts. */
export function parseFirstNote(input: string): FirstNote | undefined {
  if (input.length > INTRO_TEXT_LIMIT || firstNoteIsSensitive(input) ||
    /[?？“”"'「」『』]|不要|不用|别|不想|不必|忘了|删除|如果|他说|她说|翻译|复述|例如|建议|改写|不要记|不记|别记/u.test(input)) return;
  const facts: FirstNote = {};
  for (const raw of input.split(/[\n。！!，,；;]/u)) {
    const part = normalFirstText(raw).replace(/[.。]+$/u, "");
    if (!part) continue;
    const you = part.match(/^(?:我?叫你|你(?:以后)?就叫|你叫|以后叫你|给你取名|就叫你)\s*([\p{L}\p{N}·_-]+?)(?:吧|好了)?$/u);
    const me = part.match(/^(?:我叫|(?:以后)?叫我|称呼我|我的名字是)\s*([\p{L}\p{N}·_-]+?)(?:吧|就好)?$/u);
    const pref = part.match(/^(?:请?记住[：: ]*|我希望你|我喜欢|我的习惯是|以后(?:请)?)(.+)$/u);
    const field = you ? "companion" : me ? "callMe" : pref ? "preference" : undefined;
    const value = normalFirstText((you ?? me ?? pref)?.[1] ?? "");
    if (!field || !value || facts[field] || firstNoteIssue(field, value)) return;
    if (field !== "preference" && /^(?:什么|怎么|谁|啥|帮我|打开|连接|检查|执行|运行|去|写|发给)|(?:什么名字|吗|么|呢)$/u.test(value)) return;
    facts[field] = value;
  }
  return Object.keys(facts).length ? facts : undefined;
}

export function parseFirstChecklist(input: string): string[] | undefined {
  const directive = input.match(/^(?:帮我|请)?(?:列|整理|做|生成|做成|列个)?(?:一张|一份|个|成)?(?:待办(?:清单)?|清单|todo)[\s:：]+(.+)$/isu)
    ?? input.match(/^(?:帮我|请)?把(.+?)(?:整理|列|做)成(?:一张|一份)?(?:待办|清单)[。.!！]*$/su);
  if (!directive?.[1]) return;
  const content = directive[1].trim();
  const rows = content.split(/\r?\n/);
  const parts = rows.length > 1 ? rows : content.split(/[、;；，]/u);
  const result = parts.map(t => normalFirstText(t).replace(/^(?:[-*]\s+|\d+[.、]\s*)/u, "")).filter(Boolean);
  return result.length ? result : undefined;
}
