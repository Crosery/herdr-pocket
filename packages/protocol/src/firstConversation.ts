/**
 * One state machine for a first conversation, before or after pairing.
 * Local actions cannot run a tool. Only explicit submit with a bound send port
 * can reach a configured assistant. There are no "resume by replay" effects.
 */
import {
  FIRST_NOTE_FIELDS, FIRST_SECRET_HINT, INTRO_TEXT_LIMIT, firstNoteIsSensitive, firstNoteIssue,
  normalFirstText, parseFirstChecklist, parseFirstNote, readFirstProfile, splitFirstRequest,
  type FirstNote, type FirstNoteField, type FirstProfile,
} from "./firstMeetingNotes.ts";
export * from "./firstMeetingNotes.ts";
export * from "./firstConversationStorage.ts";

export const FIRST_CHECKLIST_EXAMPLE = "列清单：改好首页标题、试一下手机按钮、发出预览";
export type FirstTranscriptEntry =
  | { kind: "text"; id: number; from: "me" | "device"; body: string }
  | { kind: "list"; id: number; items: { text: string; done: boolean }[] }
  | { kind: "receipt"; id: number; revision: number; body: string };

type Panel =
  | { kind: "notes" | "proposal"; fields: FirstNote }
  | { kind: "route" }
  | { kind: "pair"; returnTo?: "route" };

export interface FirstScene {
  profile: FirstProfile;
  once: FirstNote;
  log: FirstTranscriptEntry[];
  input: string;
  panel?: Panel;
  hint?: string;
  busy?: "save" | "send";
  undo?: { before: FirstProfile; revision: number; once: FirstNote };
  delivered?: true;
  readOnly?: true;
  ready: boolean;
}

export type FirstAction =
  | { type: "type"; value: string }
  | { type: "sample" | "skip" | "notes" | "once" | "save" | "clear" | "back" | "pair" | "submit" }
  | { type: "edit"; field: FirstNoteField; value: string }
  | { type: "check"; id: number; row: number }
  | { type: "undo"; revision: number };

export type FirstWriteResult = "saved" | "conflict" | "unavailable";
export interface FirstConversationPorts {
  /** A synchronous identity fence, checked before and after each await. */
  current(): boolean;
  save(profile: FirstProfile, expected: number): Promise<FirstWriteResult>;
  /** Acknowledgement of an explicit request, not a fabricated answer. */
  send?(text: string): Promise<void>;
}

export function firstGreeting(scene: FirstScene): [string, string] {
  const { callMe, companion } = { ...scene.profile.facts, ...scene.once };
  if (scene.profile.intro === "skipped") return ["先做哪件事？", scene.ready ? "直接说就好。" : "可以先整理清单，也可以连上电脑继续。"];
  const hello = callMe ? callMe + "，你好。" : "你好呀。";
  if (companion) return [hello, "我是" + companion + "。想从哪件事开始？"];
  if (scene.profile.intro === "known") return [hello, "今天，先做哪件事？"];
  return [hello, "我还没有名字。我们可以边做事，边认识。"];
}

function localResponse(what: string, state: FirstScene) {
  const facts = { ...state.profile.facts, ...state.once };
  if (/^(?:你还记得)?我叫(?:什么|啥)(?:名字)?(?:吗)?[？?。]*$/u.test(what)) {
    return facts.callMe ? "你让我叫你" + facts.callMe + "。" : "还不知道呢。想让我怎么称呼你？";
  }
  if (/^(?:你叫什么(?:名字)?|怎么称呼你|你是谁)[？?。]*$/u.test(what)) {
    return facts.companion ? "你叫我" + facts.companion + "。" : "还没取名字呢。想到了再告诉我就好。";
  }
  if (/^(?:还记得|你还记得|你记得|你知道)?我(?:有什么习惯|喜欢什么|的习惯|的偏好)(?:吗)?[？?。]*$/u.test(what)) {
    return facts.preference ? "你告诉我：" + facts.preference + "。" : "你还没有告诉我。用着用着，想起来再说就好。";
  }
  if (!state.ready && /^(?:嗨|哈[啰喽]|你好呀?|在吗|hi|hello)[!！。？?～~]*$/iu.test(what)) {
    return state.profile.intro === "new" && !facts.callMe ? "很高兴见到你。怎么称呼你？" : "我在。手边有什么想整理的？";
  }
  if (!state.ready && /^(?:你能做什么|怎么用|可以做什么|帮我列(?:一张|个)?清单|列清单|清单)[?？。]*$/u.test(what)) {
    return "现在就能列清单。比如发来「清单：换标题、核对按钮」，我把它变成可以勾掉的待办。";
  }
}

const storageUnavailable = "本机笔记暂时不可写，之前的内容没有改动。";
const storageConflict = "笔记已在别处更新。重新打开后再修改吧。";
const sensitiveOrLong = (s: string) => s.length > INTRO_TEXT_LIMIT
  ? "这一句太长了，请拆开发。" : firstNoteIsSensitive(s) ? FIRST_SECRET_HINT : undefined;

export class FirstConversation {
  private value: FirstScene;
  private sequence = 0;
  private readonly ports: FirstConversationPorts;
  private readonly subscribers = new Set<() => void>();

  constructor(ports: FirstConversationPorts, raw: string | null) {
    this.ports = { ...ports };
    const profile = readFirstProfile(raw);
    this.value = {
      profile: profile ?? { version: 1, revision: 0, intro: "skipped", facts: {} },
      ...(profile ? {} : { readOnly: true as const, hint: storageUnavailable }),
      once: {}, log: [], input: "", ready: Boolean(ports.send),
    };
  }
  readonly snapshot = () => this.value;
  readonly subscribe = (listener: () => void) => {
    this.subscribers.add(listener);
    return () => { this.subscribers.delete(listener); };
  };

  /** Refresh within the same account only. Becoming ready is never permission to send. */
  updateSender(send: FirstConversationPorts["send"]) {
    if (!this.ports.current()) return;
    this.ports.send = send;
    if (this.value.ready === !!send) return;
    const panel = this.value.panel;
    const inline = panel?.kind === "pair" || panel?.kind === "route";
    this.set({ ready: !!send, ...(inline && send ? {
      panel: undefined, hint: "连上了。看一眼原文，再决定要不要发。"
    } : {}) });
  }

  private set(update: Partial<FirstScene>) {
    this.value = { ...this.value, ...update };
    for (const changed of this.subscribers) changed();
  }

  private text(body: string, from: "me" | "device" = "device"): FirstTranscriptEntry {
    return { id: ++this.sequence, kind: "text", from, body };
  }

  private async commit(facts: FirstNote, intro: FirstProfile["intro"], action: "save" | "clear" | "undo" | "skip") {
    const before = this.value.profile;
    if (this.value.readOnly || before.revision + 1 >= Number.MAX_SAFE_INTEGER) {
      this.set({ hint: storageUnavailable });
      return false;
    }
    const next: FirstProfile = { version: 1, revision: before.revision + 1, facts, intro };
    this.set({ busy: "save", hint: undefined });
    let result: FirstWriteResult;
    try { result = await this.ports.save(next, before.revision); } catch { result = "unavailable"; }
    if (!this.ports.current()) return false;
    if (result !== "saved") {
      this.set({ busy: undefined, hint: result === "conflict" ? storageConflict : storageUnavailable });
      return false;
    }
    const step: Partial<FirstScene> = { profile: next, busy: undefined, undo: undefined, panel: undefined };
    if (action === "save" || action === "clear") {
      const once = { ...this.value.once };
      if (action === "clear") step.once = {};
      else {
        for (const field of FIRST_NOTE_FIELDS) if (facts[field] !== before.facts[field]) delete once[field];
        step.once = once;
      }
      step.undo = { revision: next.revision, before, once: this.value.once };
      step.log = [...this.value.log, { kind: "receipt", id: ++this.sequence, revision: next.revision,
        body: action === "clear" ? "本机笔记已清空" : "已记在本机" }];
    } else if (action === "undo") {
      step.once = this.value.undo?.once ?? {};
      step.hint = "已恢复到改动之前。";
      step.log = this.value.log.filter(row => row.kind !== "receipt" || row.revision !== before.revision);
    }
    this.set(step);
    return true;
  }

  private async saveNote(kind: "once" | "save" | "clear") {
    const s = this.value;
    const panel = s.panel;
    if (!panel || (panel.kind !== "notes" && panel.kind !== "proposal")) return;
    if (kind === "clear" && panel.kind !== "notes" || kind === "once" && panel.kind !== "proposal") return;
    const facts: FirstNote = kind === "save" && panel.kind === "proposal" ? { ...s.profile.facts } : {};
    if (kind !== "clear") for (const key of FIRST_NOTE_FIELDS) {
      const text = normalFirstText(panel.fields[key] ?? "");
      const hint = firstNoteIssue(key, text);
      if (hint) return this.set({ hint });
      if (text) facts[key] = text;
    }
    if (kind === "once") {
      if (!Object.keys(facts).length) return this.set({ hint: "可以直接点返回，不用填。" });
      return this.set({ panel: undefined, once: { ...s.once, ...facts }, hint: undefined,
        log: [...s.log, this.text("好，只在这次聊天里用。")] });
    }
    if (FIRST_NOTE_FIELDS.every(k => facts[k] === s.profile.facts[k])) return this.set({ hint: "笔记没有变化。" });
    await this.commit(facts, s.profile.intro === "skipped" ? "skipped" : "known", kind);
  }

  private async submit() {
    const input = normalFirstText(this.value.input);
    if (!input) return;
    const hint = sensitiveOrLong(input);
    if (hint) return this.set({ hint });
    // Pairing or reconnect can complete during an awaited local write. That is
    // not consent to send words typed while the screen still said "本机模式".
    const sender = this.ports.send;
    const { request, skipped } = splitFirstRequest(input);
    if (skipped && this.value.profile.intro === "new") {
      await this.commit(this.value.profile.facts, "skipped", "skip");
      if (!this.ports.current()) return;
    }
    const s = this.value;
    const next = { input: "", hint: undefined, panel: undefined };
    const log = [...s.log, this.text(input, "me")];
    if (skipped && !request) return this.set({ ...next, log: [...log, this.text("好，先做事。")] });
    const items = parseFirstChecklist(request);
    if (items) {
      const card: FirstTranscriptEntry = { kind: "list", id: ++this.sequence, items: items.map(text => ({ text, done: false })) };
      return this.set({ ...next, log: [...log, card] });
    }
    if (/^(?:扫码|连接|连上|添加|配对)(?:我的)?(?:电脑|设备)[。！!]*$/u.test(request)) {
      return this.set({ ...next, log, panel: { kind: "pair" } });
    }
    const proposal = skipped ? undefined : parseFirstNote(request);
    if (proposal) {
      return this.set({ ...next, log, panel: { kind: "proposal", fields: proposal } });
    }
    const line = localResponse(request, s);
    if (line) return this.set({ ...next, log: [...log, this.text(line)] });
    if (!this.ports.send) return this.set({ ...next, input: request, panel: { kind: "route" } });
    if (this.ports.send !== sender) return this.set({ ...next, input: request, hint: "连接已变化。看一眼原文，再决定要不要发。" });
    // No transcript or implicit profile is forwarded. If delivery is uncertain we never replay.
    this.set({ ...next, input: request, busy: "send" });
    try {
      await sender(request);
      if (this.ports.current()) this.set({ ...next, busy: undefined, delivered: true });
    } catch {
      if (this.ports.current()) this.set({ busy: undefined, hint: "还没收到确认。原文在这里，请先查看对话再决定是否重发。" });
    }
  }

  readonly dispatch = async (a: FirstAction): Promise<void> => {
    const s = this.value;
    if (s.busy || s.delivered || !this.ports.current()) return;
    if (s.panel && s.panel.kind !== "route" &&
        (a.type === "type" || a.type === "submit" || a.type === "sample")) return;
    switch (a.type) {
      case "type":
        this.set({ input: a.value, hint: undefined, ...(s.panel?.kind === "route" ? { panel: undefined } : {}) });
        return;
      case "sample":
        if (s.input) return this.set({ hint: "草稿还在，先写完这一句吧。" });
        return this.set({ input: FIRST_CHECKLIST_EXAMPLE, panel: undefined, hint: undefined });
      case "pair": {
        const hint = sensitiveOrLong(s.input);
        if (hint) return this.set({ hint });
        return this.set({ panel: { kind: "pair", returnTo: s.panel?.kind === "route" ? "route" : undefined }, hint: undefined });
      }
      case "back":
        return this.set({ hint: undefined, panel: s.panel?.kind === "pair" && s.panel.returnTo ? { kind: "route" } : undefined });
      case "skip":
        if (s.profile.intro === "new") await this.commit(s.profile.facts, "skipped", "skip");
        if (this.ports.current()) this.set({ panel: undefined, hint: this.value.hint ?? "好，先做事。" });
        return;
      case "submit": return this.submit();
      case "notes": return this.set({ panel: { kind: "notes", fields: { ...s.profile.facts } }, hint: undefined });
      case "edit":
        if (s.panel?.kind !== "notes" && s.panel?.kind !== "proposal") return;
        return this.set({ hint: undefined, panel: { ...s.panel, fields: { ...s.panel.fields, [a.field]: a.value } } });
      case "once": case "clear": case "save": return this.saveNote(a.type);
      case "undo":
        if (s.undo?.revision === a.revision && a.revision === s.profile.revision) {
          await this.commit(s.undo.before.facts, s.undo.before.intro, "undo");
        }
        return;
      case "check": {
        const list = s.log.find(row => row.id === a.id);
        if (list?.kind !== "list" || !list.items[a.row]) return;
        const items = list.items.map((v, i) => i === a.row ? { ...v, done: !v.done } : v);
        return this.set({ log: s.log.map(row => row === list ? { ...list, items } : row) });
      }
    }
  };
}
