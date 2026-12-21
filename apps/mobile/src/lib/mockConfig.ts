/**
 * Demo stand-in for the relay's assistant configuration (`mock://demo`):
 * providers, models, voice and prompts, changed in memory only. Like the relay
 * it never keeps a key: a key sent here only leaves its last characters behind.
 * Mirrors relay revisions, server-provider tombstones and reset behavior.
 */
import {
  ASSISTANT_MEMORY_LIMITS,
  ASSISTANT_ONBOARDING_FLOW_VERSION,
  applyAssistantOnboardingPatch,
  computeMemoryMeshHitSummary,
  createDefaultUserLifecycleState,
  isNonReasoningModelName,
  voiceCatalogFor,
  type AcpHarnessInfoView,
  type AcpModelOptionView,
  type AssistantAcpConfig,
  type AssistantConfigChange,
  type AssistantConfigView,
  type AssistantExecutionMode,
  type AssistantMemoryCreateInput,
  type AssistantMemoryEdge,
  type AssistantMemoryEdgeInput,
  type AssistantMemoryEdgeRelation,
  type AssistantMemoryListResponse,
  type AssistantMemoryMeshStats,
  type AssistantMemoryNode,
  type AssistantMemoryPatchInput,
  type AssistantMemorySearchHit,
  type AssistantMemorySearchResponse,
  type AssistantMemoryTemporalKind,
  type AssistantMemoryTier,
  type AssistantMemoryValidity,
  type AssistantOnboardingApplyRequest,
  type AssistantOnboardingPatch,
  type AssistantSubAssistantConfig,
  type KeyView,
  type ModelProtocol,
  type ModelAuth,
  type ModelRef,
  type ModelTestResult,
  type PromptId,
  type PromptView,
  type ProviderPatch,
  type ProviderView,
  type UserLifecycleState,
  type VoiceCatalogResponse,
  type VoicePatch,
  type VoiceProviderId,
  type VoiceView,
} from "@herdr-pocket/protocol";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Errors carry an HTTP status like the relay's (409: someone changed it first). */
function fail(status: number, code: string, message: string): never {
  throw Object.assign(new Error(message), { status, code });
}

/** What is left of a key: whether there is one and its last characters (the relay gives no hint for short keys). */
type Kept = { hint: string | null } | null;
const keep = (key: string): Kept => ({ hint: key.length > 8 ? key.slice(-4) : null });

interface DemoProvider {
  deleted?: true;
  label?: string;
  protocol?: ModelProtocol;
  baseUrl?: string;
  auth?: ModelAuth;
  key?: Kept;
}

interface DemoVoice {
  provider?: VoiceProviderId | null;
  url?: string;
  model?: string;
  voice?: string;
  speed?: number;
  key?: Kept;
}

interface DemoSaved {
  rev: number;
  name?: string;
  providers: Record<string, DemoProvider>;
  models?: ModelRef[];
  voice?: DemoVoice;
  executionMode?: AssistantExecutionMode;
  autoFailover?: boolean;
  acp?: AssistantAcpConfig;
  subAssistant?: AssistantSubAssistantConfig;
  onboardingCompleted?: boolean;
  updatedAt?: number;
  updatedBy?: string;
}

/** What "the server's own settings" are in the demo. */
const SERVER = {
  providers: { custom: { label: "自建网关", protocol: "openai" as ModelProtocol, baseUrl: "https://llm.example.com/v1", key: { hint: "a1b2" } } },
  models: [
    { provider: "custom", model: "gpt-6.1-terra" },
    { provider: "custom", model: "claude-sonnet-5-5" },
    { provider: "custom", model: "gpt-6.1-sol" },
  ] as ModelRef[],
  voice: { provider: "moss-live" as VoiceProviderId, url: "wss://voice.example.com/v1/realtime", model: "moss-live-1.0", voice: "xiaoyang", speed: 1.1, key: { hint: "7f3c" } },
};

const VOICE_DEFAULTS: Record<VoiceProviderId, { url: string; model: string; speed?: number }> = {
  "moss-live": { url: "wss://voice.example.com/v1/realtime", model: "moss-live-1.0", speed: 1.1 },
  "openai-realtime": { url: "wss://realtime.example.com/v1/realtime", model: "gpt-realtime" },
};

/** What each demo provider lists, and how fast each model answers (first word, whole answer). */
const LISTS: Record<string, string[]> = {
  custom: ["gpt-6.1-terra", "gpt-6.1-sol", "gpt-6.1-luna", "claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
  mimo: ["mimo-v2.6-flash", "mimo-v2.6-pro"],
  deepseek: ["deepseek-chat", "deepseek-reasoner"],
};
const SPEED: Record<string, [number, number]> = {
  "gpt-6.1-terra": [1800, 2400],
  "claude-sonnet-5-5": [1200, 2100],
  "gpt-6.1-sol": [900, 1600],
  "gpt-6.1-luna": [700, 1300],
  "claude-opus-5-5": [2600, 4100],
  "claude-haiku-5-5": [600, 1100],
  "deepseek-chat": [1500, 2600],
  "deepseek-reasoner": [4200, 6800],
};

const PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;
const urlOk = (u: string | undefined, schemes: string[]) => !!u && schemes.some((s) => u.toLowerCase().startsWith(`${s}//`)) && u.length > 8;

function initial(): DemoSaved {
  return {
    rev: 7,
    providers: { deepseek: { label: "DeepSeek", protocol: "openai", baseUrl: "https://deepseek.example.com/v1", key: { hint: "e5d4" } } },
    updatedAt: Date.now() - 2 * 86_400_000,
    updatedBy: "我的平板",
  };
}

let saved: DemoSaved = initial();
let demoLifecycle: UserLifecycleState = {
  ...createDefaultUserLifecycleState(),
  onboarding: {
    flowVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
    completedVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
    status: "completed",
    lastStep: "ready",
  },
};

function keyView(phone: Kept | undefined, server: Kept | undefined): KeyView {
  if (phone) return { set: true, hint: phone.hint, from: "phone" };
  if (server) return { set: true, hint: server.hint, from: "server" };
  return { set: false, hint: null, from: null };
}

function providerViews(s: DemoSaved): Map<string, { view: ProviderView; issue?: string }> {
  const out = new Map<string, { view: ProviderView; issue?: string }>();
  const ids = [...Object.keys(SERVER.providers), ...Object.keys(s.providers).filter((id) => !(id in SERVER.providers))];
  for (const id of ids) {
    const b = (SERVER.providers as Record<string, DemoProvider>)[id];
    const o = s.providers[id] ?? {};
    if (o.deleted) continue;
    const key = keyView(o.key, b?.key);
    const auth = o.auth ?? b?.auth;
    const protocol = o.protocol ?? b?.protocol ?? "openai";
    const view: ProviderView = {
      id,
      ...(o.label ?? b?.label ? { label: o.label ?? b?.label } : {}),
      protocol,
      baseUrl: o.baseUrl ?? b?.baseUrl ?? "",
      ...(auth ? { auth } : {}),
      key,
      from: b ? "server" : "phone",
    };
    const issue = !urlOk(view.baseUrl, ["http:", "https:"]) ? " 的地址不对" : !key.set && auth !== "none" && protocol !== "ollama" ? " 还没有密钥" : undefined;
    out.set(id, { view, ...(issue ? { issue } : {}) });
  }
  return out;
}

function voiceView(s: DemoSaved, warnings: string[]): VoiceView {
  const o = s.voice ?? {};
  const provider = o.provider !== undefined ? o.provider : SERVER.voice.provider;
  if (!provider) return { provider: null, key: keyView(o.key, null) };
  const same = SERVER.voice.provider === provider ? SERVER.voice : undefined;
  const d = VOICE_DEFAULTS[provider];
  const voice = o.voice ?? same?.voice;
  const speed = o.speed ?? same?.speed ?? d.speed;
  const view: VoiceView = { provider, url: o.url ?? same?.url ?? d.url, model: o.model ?? same?.model ?? d.model, ...(voice ? { voice } : {}), ...(speed ? { speed } : {}), key: keyView(o.key, same?.key) };
  if (!view.key.set) warnings.push("语音还没有密钥：电话打不通。");
  else if (!urlOk(view.url, ["ws:", "wss:"])) warnings.push("语音的地址要以 ws:// 或 wss:// 开头：电话打不通。");
  return view;
}

function view(): AssistantConfigView {
  const s = saved;
  const warnings: string[] = [];
  const providers = providerViews(s);
  const models = (s.models ?? SERVER.models).filter(m => !s.providers[m.provider]?.deleted);
  let usable = 0;
  for (const m of models) {
    const p = providers.get(m.provider);
    if (!p) warnings.push(`模型 ${m.model}：服务商 ${m.provider} 已经不在了。`);
    else if (p.issue) warnings.push(`模型 ${m.model} 现在用不了：${p.view.label ?? m.provider}${p.issue}。`);
    else usable++;
  }
  if (!usable) warnings.push("没有能用的文字模型：小羊只能说自己还没配好。");
  const voice = voiceView(s, warnings);
  return {
    rev: s.rev,
    name: s.name || "小羊",
    providers: [...providers.values()].map((p) => p.view),
    models: models.map((m) => ({ ...m })),
    voice,
    executionMode: s.executionMode ?? "acp",
    autoFailover: typeof s.autoFailover === "boolean" ? s.autoFailover : s.acp?.fallbackToModel !== false,
    acp: s.acp ?? { harness: "claude", fallbackToModel: true, permissionMode: "auto", fallbacks: [] },
    subAssistant: s.subAssistant ?? {
      enabled: true,
      model: null,
      autoMemory: true,
      autoCalendar: true,
      autoWake: true,
    },
    onboardingCompleted: Boolean(s.onboardingCompleted) || demoLifecycle.onboarding.status === "completed",
    edited: !!(s.name || s.models || (s.voice && Object.keys(s.voice).length) || Object.keys(s.providers).length || s.executionMode || s.acp),
    ...(s.updatedAt ? { updatedAt: s.updatedAt, updatedBy: s.updatedBy } : {}),
    warnings,
  };
}

const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

function applyProvider(next: DemoSaved, p: ProviderPatch) {
  const id = p.id?.trim() ?? "";
  if (!PROVIDER_ID.test(id)) fail(400, "bad_request", `服务商的名字“${id}”不行：用小写字母、数字和短横线，字母开头。`);
  const server = id in SERVER.providers;
  if (p.reset && p.remove) fail(400, "bad_request", "不能同时删除和恢复同一服务商。");
  if (p.reset) {
    if (!server) fail(400, "bad_request", "只有服务器上配的服务商才能恢复默认。");
    if (next.providers[id]?.deleted && next.models?.length === 0) delete next.models;
    delete next.providers[id];
    return;
  }
  if (p.remove) {
    if (server) next.providers[id] = { deleted: true };
    else delete next.providers[id];
    return;
  }
  const isNew = !server && !next.providers[id];
  const o: DemoProvider = { ...(next.providers[id] ?? {}) };
  if (o.deleted) fail(400, "bad_request", "请先恢复已删除的服务器服务商。");
  if (p.label !== undefined) {
    const label = text(p.label, 40);
    if (label) o.label = label;
    else delete o.label;
  }
  if (p.protocol !== undefined) o.protocol = p.protocol;
  if (p.baseUrl !== undefined) {
    const u = text(p.baseUrl, 300)?.replace(/\/+$/, "");
    if (!u || !urlOk(u, ["http:", "https:"])) fail(400, "bad_request", "地址要以 http:// 或 https:// 开头。");
    o.baseUrl = u;
  }
  if (p.auth !== undefined) {
    if (p.auth === null) delete o.auth;
    else o.auth = p.auth;
  }
  if (p.apiKey === null) delete o.key;
  else if (typeof p.apiKey === "string" && p.apiKey.trim()) {
    if (/\s/.test(p.apiKey.trim())) fail(400, "bad_request", "密钥里不能有空格，也不能太长。");
    o.key = keep(p.apiKey.trim());
  }
  if (isNew && (!o.protocol || !o.baseUrl)) fail(400, "bad_request", "新加的服务商要写协议和地址。");
  next.providers[id] = o;
}

function applyVoice(next: DemoSaved, v: VoicePatch) {
  const o: DemoVoice = { ...(next.voice ?? {}) };
  if (v.provider !== undefined) o.provider = v.provider;
  for (const field of ["url", "model", "voice"] as const) {
    const val = v[field];
    if (val === undefined) continue;
    if (val === null || !String(val).trim()) delete o[field];
    else {
      const t = String(val).trim();
      if (field === "url" && !urlOk(t, ["ws:", "wss:"])) fail(400, "bad_request", "语音地址要以 ws:// 或 wss:// 开头。");
      o[field] = t;
    }
  }
  if (v.speed !== undefined) {
    if (v.speed === null) delete o.speed;
    else if (!(v.speed >= 0.5 && v.speed <= 1.5)) fail(400, "bad_request", "语速要在 0.5 到 1.5 之间。");
    else o.speed = v.speed;
  }
  if (v.apiKey === null) delete o.key;
  else if (typeof v.apiKey === "string" && v.apiKey.trim()) o.key = keep(v.apiKey.trim());
  next.voice = o;
}

// ---- Prompts ----

const NAME = { slot: "{{name}}", means: "小羊的名字" };
type PromptMeta = Omit<PromptView, "id" | "text" | "defaultText" | "edited" | "updatedAt" | "updatedBy">;
const PROMPT_META: [PromptId, PromptMeta, string][] = [
  [
    "base",
    { title: "性格和办事规矩", about: "打字和通话都用：它是谁、怎么说话、怎么查、怎么传话。", group: "性格与规矩", slots: [NAME, { slot: "{{acting}}", means: "下面“动手”两条里按设置选的一条" }] },
    "你是{{name}}，主人放在口袋里的小助理，帮主人盯着几台电脑上的 agent。\n\n说话像身边熟悉的朋友：先说结论，再说要紧的一两件事。不知道就去查，查不到就照实说，不编。\n\n替主人给 agent 传话时，用主人的意思，说得比主人更清楚，但不添主人没说的要求。\n\n{{acting}}",
  ],
  ["act_direct", { title: "动手：直接办", about: "“动手前先问我”关着时（通话里总是这样），怎么替你动手。", group: "性格与规矩", slots: [] }, "主人让你做的事，直接去做，做完照实说结果。\n\n只有删东西、重启服务这种收不回来的事，先说一句再做。"],
  ["act_ask", { title: "动手：先问再办", about: "“动手前先问我”开着时，先生成待确认操作再问你。", group: "性格与规矩", slots: [] }, "要给 agent 发消息、按键或新开 agent 时，先生成待确认的操作，用一句话说清要做什么，等主人点确认。"],
  ["text", { title: "文字聊天", about: "打字聊天时回答的长短和格式。", group: "文字聊天", slots: [{ slot: "{{cards}}", means: "下面两条“卡片”里按设置选的一条" }] }, "打字聊天时，回答尽量短：一两句能说完就不要列表。要列的时候最多五条。\n\n{{cards}}"],
  ["cards_direct", { title: "卡片：直接办", about: "直接办完后，聊天里的卡片怎么配一句话。", group: "文字聊天", slots: [] }, "办完的事会显示成一张卡片，你只需要配一句话说结果，不要把卡片上的内容再说一遍。"],
  ["cards_ask", { title: "卡片：等你确认", about: "带“确认 / 取消”的卡片出来时，怎么配一句话。", group: "文字聊天", slots: [] }, "等确认的卡片出来时，配一句“点确认就发”之类的话就够了。"],
  ["call", { title: "通话：后台查和办", about: "通话里后台去查、去办，带回“台词 / --- / 备查”。", group: "通话", slots: [] }, "你在电话的后台帮忙查和办。先写一两句能直接念出来的台词，再写一行 ---，下面写备查的细节。"],
  [
    "persona",
    { title: "通话：语音的人设", about: "电话里出声的那个语音模型是谁、怎么说话。", group: "通话", slots: [NAME] },
    "你是{{name}}，在电话里陪主人说话。语气轻松，句子短，一次只说一件事。听不清就请主人再说一遍。",
  ],
  ["voice_rules", { title: "通话：语音怎么干活", about: "语音模型什么自己答、什么交给后台、结果回来怎么说。", group: "通话", slots: [] }, "闲聊自己答。要看 agent、要动手的事交给后台，同时跟主人说一句“我去看看”。后台的结果回来后，用自己的话说给主人听。"],
  ["woken", { title: "被叫醒", about: "agent 停下时去看一眼，回来写成通知。", group: "被叫醒", slots: [] }, "有 agent 停下了。先判断它是跑完了、还在后台构建/跑流水线、推完一阶段、等你确认、等恢复、停下了还是真正出错，按对应状态写成一条通知。"],
];

let promptEdits: Partial<Record<PromptId, { text: string; updatedAt: number; updatedBy: string }>> = {};

function initialPromptEdits(): typeof promptEdits {
  const persona = PROMPT_META.find(([id]) => id === "persona")![2];
  return { persona: { text: `${persona}\n\n主人叫你的时候，先轻轻应一声“嗯，我在”。`, updatedAt: Date.now() - 3 * 3_600_000, updatedBy: "我的平板" } };
}

let promptsSeeded = false;

function promptViews(): PromptView[] {
  if (!promptsSeeded) {
    promptEdits = initialPromptEdits();
    promptsSeeded = true;
  }
  return PROMPT_META.map(([id, meta, defaultText]) => {
    const e = promptEdits[id];
    return { id, ...meta, slots: meta.slots.map((s) => ({ ...s })), text: e?.text ?? defaultText, defaultText, edited: !!e, ...(e ? { updatedAt: e.updatedAt, updatedBy: e.updatedBy } : {}) };
  });
}

const DEMO_PHONE = "我的手机";

export const mockConfig = {
  async view(): Promise<AssistantConfigView> {
    await wait(220);
    return view();
  },
  async change(change: AssistantConfigChange): Promise<AssistantConfigView> {
    await wait(260);
    if (change.rev !== saved.rev) fail(409, "conflict", "另一台手机刚改过设置，先刷新再改。");
    if (change.reset) {
      saved = { rev: saved.rev + 1, providers: {}, updatedAt: Date.now(), updatedBy: DEMO_PHONE };
      return view();
    }
    const next: DemoSaved = JSON.parse(JSON.stringify(saved)) as DemoSaved;
    for (const p of change.providers ?? []) applyProvider(next, p);
    const removed = new Set(change.providers?.filter(p => p.remove).map(p => p.id.trim()));
    const active = view().models;
    const removingLast = active.length > 0 && active.every(m => removed.has(m.provider));
    if (removingLast && change.models === undefined) fail(400, "bad_request", "请同时移除正在使用的模型。");
    if (change.models !== undefined) {
      if (!change.models.length && !removingLast) fail(400, "bad_request", "至少要留一个模型。");
      if (change.models.length > 12) fail(400, "bad_request", "最多 12 个模型。");
      const seen = new Set<string>();
      next.models = [];
      for (const m of change.models) {
        const model = text(m.model, 120);
        if (!model) fail(400, "bad_request", "模型名是空的。");
        if (seen.has(`${m.provider}:${model}`)) continue;
        seen.add(`${m.provider}:${model}`);
        const rawEffort = text(m.effort, 32)?.toLowerCase();
        const effort =
          rawEffort && rawEffort !== "auto" && rawEffort !== "default" && !isNonReasoningModelName(model)
            ? rawEffort
            : undefined;
        next.models.push({ provider: m.provider, model, ...(effort ? { effort } : {}) });
      }
    }
    if (change.voice) applyVoice(next, change.voice);
    if (change.name !== undefined) next.name = text(change.name, 20);
    if (change.executionMode === "acp" || change.executionMode === "model") next.executionMode = change.executionMode;
    if (typeof change.autoFailover === "boolean") next.autoFailover = change.autoFailover;
    if (change.acp !== undefined) {
      next.acp = change.acp === null ? undefined : { ...(next.acp ?? { harness: "claude" }), ...change.acp };
      if (next.acp && typeof change.acp?.fallbackToModel === "boolean" && change.autoFailover === undefined) {
        next.autoFailover = change.acp.fallbackToModel;
      } else if (next.acp && typeof change.autoFailover === "boolean" && change.acp?.fallbackToModel === undefined) {
        next.acp = { ...next.acp, fallbackToModel: change.autoFailover };
      }
    } else if (typeof change.autoFailover === "boolean" && next.acp) {
      next.acp = { ...next.acp, fallbackToModel: change.autoFailover };
    }
    if (change.subAssistant !== undefined) {
      next.subAssistant = {
        enabled: true,
        autoMemory: true,
        autoCalendar: true,
        autoWake: true,
        ...(next.subAssistant ?? {}),
        ...change.subAssistant,
      };
    }
    if (typeof change.onboardingCompleted === "boolean") next.onboardingCompleted = change.onboardingCompleted;
    const known = new Set([...Object.keys(SERVER.providers), ...Object.keys(next.providers)]);
    for (const [id, provider] of Object.entries(next.providers)) if (provider.deleted) known.delete(id);
    if (change.models === undefined && next.models) next.models = next.models.filter(m => !removed.has(m.provider));
    for (const m of next.models ?? SERVER.models.filter(m => !next.providers[m.provider]?.deleted)) if (!known.has(m.provider)) fail(400, "bad_request", `模型 ${m.model} 用的服务商 ${m.provider} 不存在。`);
    next.rev = saved.rev + 1;
    next.updatedAt = Date.now();
    next.updatedBy = DEMO_PHONE;
    saved = next;
    return view();
  },
  /** A short demo request: plausible times after about as long as they say. */
  async test(body: { provider: string | ProviderPatch; model: string }): Promise<ModelTestResult> {
    const model = body.model.trim();
    let id: string;
    let p: { view: ProviderView; issue?: string } | undefined;
    if (typeof body.provider === "string") {
      id = body.provider;
      p = providerViews(saved).get(id);
      if (!p) fail(404, "not_found", `没有叫 ${id} 的服务商。`);
    } else {
      id = body.provider.id;
      const next: DemoSaved = JSON.parse(JSON.stringify(saved)) as DemoSaved;
      applyProvider(next, { ...body.provider, remove: false });
      p = providerViews(next).get(id);
    }
    await wait(400);
    if (!p || p.issue) fail(400, "bad_request", `${p?.view.label ?? id}${p?.issue ?? " 没配好"}。`);
    const list = LISTS[id];
    if (list && !list.includes(model)) {
      await wait(500);
      return { ok: false, firstMs: undefined, totalMs: 640, error: `服务商说没有这个模型：${model}（404）` };
    }
    const [first, total] = SPEED[model] ?? [1400, 2300];
    const jitter = () => 0.88 + Math.random() * 0.24;
    const firstMs = Math.round(first * jitter());
    const totalMs = Math.max(firstMs + 200, Math.round(total * jitter()));
    await wait(Math.min(totalMs, 3200));
    return { ok: true, firstMs, totalMs, reply: "你好，我在。" };
  },
  async models(provider: string | ProviderPatch): Promise<string[]> {
    await wait(350);
    if (typeof provider === "string") {
      if (!providerViews(saved).has(provider)) fail(404, "not_found", `没有叫 ${provider} 的服务商。`);
      return LISTS[provider] ?? [];
    }
    const next: DemoSaved = JSON.parse(JSON.stringify(saved)) as DemoSaved;
    applyProvider(next, { ...provider, remove: false });
    const p = providerViews(next).get(provider.id);
    if (!p || p.issue) fail(400, "bad_request", `${p?.view.label ?? provider.id}${p?.issue ?? " 没配好"}。`);
    if (provider.baseUrl?.includes("xiaomimimo.com")) return LISTS.mimo ?? [];
    return LISTS[provider.id] ?? ["gpt-4.1-mini", "gpt-4.1"];
  },
  async voices(provider: VoiceProviderId): Promise<VoiceCatalogResponse> {
    await wait(120);
    return voiceCatalogFor(provider);
  },
  async prompts(): Promise<PromptView[]> {
    await wait(200);
    return promptViews();
  },
  async savePrompt(id: PromptId, value: string | null): Promise<PromptView> {
    await wait(280);
    promptViews();
    if (value === null) delete promptEdits[id];
    else {
      if (!value.trim()) fail(400, "bad_request", "提示词不能是空的；想用原来的就点恢复默认。");
      promptEdits[id] = { text: value.replace(/\r\n/g, "\n"), updatedAt: Date.now(), updatedBy: DEMO_PHONE };
    }
    const v = promptViews().find((x) => x.id === id);
    if (!v) fail(404, "not_found", "没有这段提示词。");
    return v;
  },
  lifecycle(): UserLifecycleState {
    return JSON.parse(JSON.stringify(demoLifecycle)) as UserLifecycleState;
  },
  patchOnboardingLifecycle(patch: AssistantOnboardingPatch): UserLifecycleState {
    demoLifecycle = applyAssistantOnboardingPatch(demoLifecycle, patch, {
      by: DEMO_PHONE,
      now: Date.now(),
    });
    return mockConfig.lifecycle();
  },
  async acpHarnesses(deviceId?: string): Promise<{ deviceId: string | null; deviceName?: string; harnesses: AcpHarnessInfoView[] }> {
    await wait(120);
    return {
      deviceId: deviceId ?? "demo-mac",
      deviceName: "MacBook Pro",
      harnesses: [
        {
          id: "claude",
          label: "Claude Code",
          command: "claude",
          args: [],
          available: true,
          recommended: true,
          version: "builtin-cli-acp-1",
          supportsModelSelect: true,
          supportsSessionResume: true,
          models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true }],
        },
        {
          id: "codex",
          label: "Codex",
          command: "codex",
          args: ["exec"],
          available: true,
          version: "builtin-cli-acp-1",
          supportsModelSelect: true,
          supportsSessionResume: true,
          models: [{ id: "gpt-5.4", label: "GPT-5.4", isDefault: true }],
        },
        { id: "omp", label: "OMP", command: "omp", args: ["acp"], available: true, version: "19.7.0", supportsModelSelect: true, supportsSessionResume: true },
        { id: "opencode", label: "OpenCode", command: "opencode", args: ["acp"], available: true, version: "1.3.2", supportsModelSelect: true, supportsSessionResume: true },
        { id: "gemini", label: "Gemini CLI", command: "gemini", args: ["--acp"], available: true, version: "0.28.0", supportsModelSelect: true, supportsSessionResume: true },
      ],
    };
  },
  async acpModels(harness: string, deviceId?: string): Promise<{ deviceId: string | null; harness: string; models: AcpModelOptionView[] }> {
    await wait(100);
    return { deviceId: deviceId ?? "demo-mac", harness, models: [] };
  },
  async applyOnboarding(payload: AssistantOnboardingApplyRequest): Promise<{
    config: AssistantConfigView;
    lifecycle: UserLifecycleState;
    seededTasks: number;
    existingPresets: string[];
  }> {
    const config = await mockConfig.change({
      rev: saved.rev,
      ...(payload.name ? { name: payload.name } : {}),
      ...(payload.executionMode ? { executionMode: payload.executionMode } : {}),
      ...(typeof payload.autoFailover === "boolean" ? { autoFailover: payload.autoFailover } : {}),
      ...(payload.acp ? { acp: payload.acp } : {}),
      ...(payload.subAssistant ? { subAssistant: payload.subAssistant } : {}),
      onboardingCompleted: true,
    });
    const lifecycle = mockConfig.patchOnboardingLifecycle({
      status: "completed",
      lastStep: "ready",
      ...(payload.executionMode ? { chosenMode: payload.executionMode } : {}),
    });
    return { config, lifecycle, seededTasks: payload.presets?.length ?? 0, existingPresets: [] };
  },
  async memories(opts?: {
    q?: string;
    tier?: AssistantMemoryTier;
    category?: string;
    kind?: AssistantMemoryTemporalKind;
    limit?: number;
  }): Promise<AssistantMemoryListResponse> {
    await wait(120);
    ensureDemoMemories();
    const limit = Math.max(1, Math.min(ASSISTANT_MEMORY_LIMITS.maxNodes, opts?.limit ?? 120));
    let nodes = demoMemories.map(cloneMemoryNode);
    if (opts?.tier) nodes = nodes.filter((n) => n.tier === opts.tier);
    if (opts?.category) nodes = nodes.filter((n) => n.category === opts.category);
    if (opts?.kind) nodes = nodes.filter((n) => n.temporalKind === opts.kind);
    const trimmedQ = (opts?.q ?? "").trim();
    const hits = trimmedQ ? runDemoMemorySearch(trimmedQ, { limit: Math.min(limit, ASSISTANT_MEMORY_LIMITS.maxSearchLimit) }) : undefined;
    const stats = computeDemoMemoryStats(0.18);
    return {
      nodes: nodes.slice(0, limit),
      edges: demoMemoryEdges.map((e) => ({ ...e })),
      ...(hits ? { hits } : {}),
      stats,
    };
  },
  async searchMemories(
    query: string,
    opts?: { limit?: number; includeDormant?: boolean; includeDisputed?: boolean },
  ): Promise<AssistantMemorySearchResponse> {
    await wait(90);
    ensureDemoMemories();
    const trimmed = query.trim();
    const hits = trimmed ? runDemoMemorySearch(trimmed, opts) : [];
    const stats = computeDemoMemoryStats(0.14);
    return {
      query: trimmed,
      hits,
      edges: demoMemoryEdges.map((e) => ({ ...e })),
      stats,
    };
  },
  async createMemory(
    input: AssistantMemoryCreateInput,
  ): Promise<{ node: AssistantMemoryNode; edges: AssistantMemoryEdge[]; stats: AssistantMemoryMeshStats }> {
    await wait(140);
    ensureDemoMemories();
    const fact = (input.fact ?? "").trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxFactChars);
    if (!fact) fail(400, "bad_request", "记忆内容不能为空。");
    const now = Date.now();
    const pinned = Boolean(input.pinned);
    const attention = pinned ? 0.92 : 0.78;
    const id = `mem-demo-${++demoMemorySeq}`;
    const tags = (input.tags ?? [])
      .map((t) => t.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxTagChars))
      .filter(Boolean)
      .slice(0, ASSISTANT_MEMORY_LIMITS.maxTagsPerNode);
    const node: AssistantMemoryNode = {
      id,
      fact,
      ...(input.summary?.trim() ? { summary: input.summary.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxSummaryChars) } : {}),
      ...(input.category?.trim() ? { category: input.category.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxCategoryChars) } : {}),
      tags,
      temporalKind: input.temporalKind ?? "stable_preference",
      authority: input.authority ?? "owner",
      validity: "current",
      confidence: clampUnit(input.confidence ?? 0.85),
      sourceCount: 1,
      attention,
      tier: demoMemoryTier(attention, pinned),
      pinned,
      version: 1,
      recallCount: 0,
      usefulCount: 0,
      createdAt: now,
      updatedAt: now,
      ...(input.sourceQuote?.trim() ? { sourceQuote: input.sourceQuote.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxQuoteChars) } : {}),
      ...(input.appliesTo?.trim() ? { appliesTo: input.appliesTo.trim() } : {}),
      ...(input.falsifiedBy?.trim() ? { falsifiedBy: input.falsifiedBy.trim() } : {}),
    };
    const createdEdges: AssistantMemoryEdge[] = [];
    for (const link of input.linkTo ?? []) {
      if (link.targetId === id || !demoMemories.some((m) => m.id === link.targetId)) continue;
      createdEdges.push(
        addDemoEdgeInternal({
          sourceId: id,
          targetId: link.targetId,
          relation: link.relation ?? "related",
          weight: link.weight ?? 0.75,
          origin: "owner",
          reason: link.reason,
        }),
      );
    }
    // Auto-associate by shared tags / lexical overlap (capped at maxAutoLinksPerWrite).
    const tagSet = new Set(tags.map((t) => t.toLowerCase()));
    let autoCount = 0;
    for (const existing of demoMemories) {
      if (autoCount >= ASSISTANT_MEMORY_LIMITS.maxAutoLinksPerWrite) break;
      if (createdEdges.some((e) => e.targetId === existing.id)) continue;
      const shared = existing.tags.filter((t) => tagSet.has(t.toLowerCase()));
      if (shared.length > 0) {
        createdEdges.push(
          addDemoEdgeInternal({
            sourceId: id,
            targetId: existing.id,
            relation: "related",
            weight: Math.min(0.85, 0.45 + shared.length * 0.15),
            origin: "auto",
            reason: `共同主题：${shared.join("、")}`,
          }),
        );
        autoCount += 1;
      }
    }
    demoMemories = [node, ...demoMemories];
    demoMemoryRev += 1;
    return { node: cloneMemoryNode(node), edges: createdEdges, stats: computeDemoMemoryStats(0.16) };
  },
  async updateMemory(
    id: string,
    patch: AssistantMemoryPatchInput,
  ): Promise<{ node: AssistantMemoryNode; edges: AssistantMemoryEdge[]; stats: AssistantMemoryMeshStats }> {
    await wait(140);
    ensureDemoMemories();
    const idx = demoMemories.findIndex((m) => m.id === id);
    if (idx < 0) fail(404, "not_found", "这条记忆不存在或已被删除。");
    const prev = demoMemories[idx]!;
    const now = Date.now();
    const nextFact = patch.fact !== undefined ? patch.fact.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxFactChars) : prev.fact;
    if (!nextFact) fail(400, "bad_request", "记忆内容不能为空。");
    const factChanged = nextFact !== prev.fact;
    const evolution = factChanged
      ? [
          ...(prev.evolution ?? []),
          {
            version: prev.version,
            previousFact: prev.fact,
            ...(patch.evolutionReason?.trim() ? { reason: patch.evolutionReason.trim() } : {}),
            at: now,
          },
        ].slice(-ASSISTANT_MEMORY_LIMITS.maxEvolutionEntries)
      : prev.evolution;
    const pinned = patch.pinned !== undefined ? patch.pinned : prev.pinned;
    const nextNode: AssistantMemoryNode = {
      ...prev,
      fact: nextFact,
      summary: patch.summary !== undefined ? (patch.summary.trim() || undefined) : prev.summary,
      category: patch.category === null ? undefined : patch.category !== undefined ? (patch.category.trim() || undefined) : prev.category,
      tags:
        patch.tags !== undefined
          ? patch.tags.map((t) => t.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxTagChars)).filter(Boolean).slice(0, ASSISTANT_MEMORY_LIMITS.maxTagsPerNode)
          : prev.tags,
      temporalKind: patch.temporalKind ?? prev.temporalKind,
      validity: patch.validity ?? prev.validity,
      confidence: patch.confidence !== undefined ? clampUnit(patch.confidence) : prev.confidence,
      pinned,
      tier: demoMemoryTier(prev.attention, pinned),
      version: factChanged ? prev.version + 1 : prev.version,
      updatedAt: now,
      sourceQuote: patch.sourceQuote === null ? undefined : patch.sourceQuote !== undefined ? (patch.sourceQuote.trim() || undefined) : prev.sourceQuote,
      appliesTo: patch.appliesTo === null ? undefined : patch.appliesTo !== undefined ? (patch.appliesTo.trim() || undefined) : prev.appliesTo,
      falsifiedBy: patch.falsifiedBy === null ? undefined : patch.falsifiedBy !== undefined ? (patch.falsifiedBy.trim() || undefined) : prev.falsifiedBy,
      ...(evolution ? { evolution } : {}),
    };
    demoMemories[idx] = nextNode;
    demoMemoryRev += 1;
    const touchedEdges = demoMemoryEdges.filter((e) => e.sourceId === id || e.targetId === id).map((e) => ({ ...e }));
    return { node: cloneMemoryNode(nextNode), edges: touchedEdges, stats: computeDemoMemoryStats(0.15) };
  },
  async deleteMemory(id: string): Promise<{ ok: true; removedId: string; stats: AssistantMemoryMeshStats }> {
    await wait(120);
    ensureDemoMemories();
    const before = demoMemories.length;
    demoMemories = demoMemories.filter((m) => m.id !== id);
    if (demoMemories.length === before) fail(404, "not_found", "这条记忆不存在。");
    demoMemoryEdges = demoMemoryEdges.filter((e) => e.sourceId !== id && e.targetId !== id);
    demoMemoryRev += 1;
    return { ok: true, removedId: id, stats: computeDemoMemoryStats(0.11) };
  },
  async createMemoryEdge(
    input: AssistantMemoryEdgeInput,
  ): Promise<{ edge: AssistantMemoryEdge; stats: AssistantMemoryMeshStats }> {
    await wait(120);
    ensureDemoMemories();
    if (!input.sourceId || !input.targetId || input.sourceId === input.targetId) {
      fail(400, "bad_request", "请选择两条不同的记忆来建立关联。");
    }
    if (!demoMemories.some((m) => m.id === input.sourceId) || !demoMemories.some((m) => m.id === input.targetId)) {
      fail(404, "not_found", "关联的目标记忆不存在。");
    }
    const edge = addDemoEdgeInternal(input);
    demoMemoryRev += 1;
    return { edge: { ...edge }, stats: computeDemoMemoryStats(0.13) };
  },
  async deleteMemoryEdge(id: string): Promise<{ ok: true; removedId: string; stats: AssistantMemoryMeshStats }> {
    await wait(100);
    ensureDemoMemories();
    const before = demoMemoryEdges.length;
    demoMemoryEdges = demoMemoryEdges.filter((e) => e.id !== id);
    if (demoMemoryEdges.length === before) fail(404, "not_found", "这条关联不存在。");
    demoMemoryRev += 1;
    return { ok: true, removedId: id, stats: computeDemoMemoryStats(0.1) };
  },
  /** Back to how the demo starts (a new demo session). */
  restart() {
    saved = initial();
    promptsSeeded = false;
    demoMemoriesSeeded = false;
    demoMemories = [];
    demoMemoryEdges = [];
    demoMemoryRev = 12;
  },
};

// ---------------------------------------------------------------------------
// Interconnected Demo Cloud Associative Memory Mesh (12 nodes, 16 edges)
// ---------------------------------------------------------------------------

let demoMemoriesSeeded = false;
let demoMemories: AssistantMemoryNode[] = [];
let demoMemoryEdges: AssistantMemoryEdge[] = [];
let demoMemoryRev = 12;
let demoMemorySeq = 100;
let demoEdgeSeq = 200;

const DEMO_TIER_HOT_THRESHOLD = 0.6;
const DEMO_TIER_WARM_THRESHOLD = 0.25;
const DEMO_TIER_COLD_THRESHOLD = 0.05;

function demoMemoryTier(attention: number, pinned: boolean): AssistantMemoryTier {
  if (pinned || attention >= DEMO_TIER_HOT_THRESHOLD) return "hot";
  if (attention >= DEMO_TIER_WARM_THRESHOLD) return "warm";
  if (attention >= DEMO_TIER_COLD_THRESHOLD) return "cold";
  return "dormant";
}

function clampUnit(n: number): number {
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(0, Math.min(1, n));
}

function cloneMemoryNode(node: AssistantMemoryNode): AssistantMemoryNode {
  return {
    ...node,
    tags: [...node.tags],
    ...(node.sources ? { sources: node.sources.map((s) => ({ ...s })) } : {}),
    ...(node.linkedTaskIds ? { linkedTaskIds: [...node.linkedTaskIds] } : {}),
    ...(node.evolution ? { evolution: node.evolution.map((ev) => ({ ...ev })) } : {}),
  };
}

function ensureDemoMemories(): void {
  if (demoMemoriesSeeded) return;
  demoMemoriesSeeded = true;
  const now = Date.now();
  const h = 3_600_000;
  const d = 86_400_000;

  demoMemories = [
    {
      id: "mem-pref-beta",
      fact: "每次修完问题默认只发预发布测试 Beta 版，只有明确说出要发正式版时才推正式版。",
      summary: "默认走 Beta 渠道，减少正式版弹窗打扰",
      category: "发布习惯",
      tags: ["发版", "Beta", "版本节奏"],
      temporalKind: "stable_preference",
      authority: "owner",
      validity: "current",
      confidence: 0.96,
      sourceCount: 3,
      attention: 0.94,
      tier: "hot",
      pinned: true,
      version: 2,
      recallCount: 14,
      usefulCount: 12,
      lastRecalledAt: now - 2 * h,
      lastUsedAt: now - 2 * h,
      createdAt: now - 14 * d,
      updatedAt: now - 3 * d,
      sourceQuote: "以后每次只要我说了，你才发正式版本；没说的话，默认只发测试版本就行了。",
      appliesTo: "Herdr Pocket 多端发版流程",
      sources: [
        {
          kind: "chat",
          excerpt: "默认只发测试预发布版本",
          at: now - 3 * d,
        },
      ],
      evolution: [
        {
          version: 1,
          previousFact: "每次验证通过后直接打正式版 tag 推送升级。",
          reason: "正式版更新弹窗过于频繁，改为默认预发布 Beta",
          at: now - 3 * d,
        },
      ],
    },
    {
      id: "mem-pref-tone",
      fact: "汇报进展和回消息喜欢先说结论再给依据，精简干脆、不说废话，也不要堆表情符号。",
      summary: "结论先行、无表情、说人话",
      category: "沟通风格",
      tags: ["表达风格", "精简", "无表情"],
      temporalKind: "stable_preference",
      authority: "owner",
      validity: "current",
      confidence: 0.95,
      sourceCount: 4,
      attention: 0.91,
      tier: "hot",
      pinned: true,
      version: 1,
      recallCount: 19,
      usefulCount: 16,
      lastRecalledAt: now - h,
      lastUsedAt: now - h,
      createdAt: now - 20 * d,
      updatedAt: now - 5 * d,
    },
    {
      id: "mem-pref-ui",
      fact: "偏好留白克制的极简黑白灰编辑感界面，讨厌刺眼亮绿条和拥挤的装饰文字。",
      summary: "克制单色编辑感 UI 审美",
      category: "视觉审美",
      tags: ["界面", "极简", "黑白灰"],
      temporalKind: "stable_preference",
      authority: "owner",
      validity: "current",
      confidence: 0.92,
      sourceCount: 3,
      attention: 0.86,
      tier: "hot",
      pinned: true,
      version: 1,
      recallCount: 11,
      usefulCount: 8,
      lastRecalledAt: now - 4 * h,
      lastUsedAt: now - 4 * h,
      createdAt: now - 12 * d,
      updatedAt: now - 2 * d,
    },
    {
      id: "mem-pref-tests",
      fact: "每个修复的线上 Bug 都要沉淀成永久自动化回归测试，旧测试默认只读不准弱化。",
      summary: "Bug 必写永久回归测试，旧测试只读",
      category: "工程原则",
      tags: ["测试", "回归", "质量门禁"],
      temporalKind: "stable_preference",
      authority: "owner",
      validity: "current",
      confidence: 0.94,
      sourceCount: 3,
      attention: 0.82,
      tier: "hot",
      pinned: true,
      version: 1,
      recallCount: 9,
      usefulCount: 7,
      lastRecalledAt: now - 6 * h,
      lastUsedAt: now - 6 * h,
      createdAt: now - 16 * d,
      updatedAt: now - 4 * d,
    },
    {
      id: "mem-proj-mesh",
      fact: "正在把小羊助理升级成云端 SQLite 网状联想记忆，并用 Rust WASM 加速多跳检索。",
      summary: "云端网状记忆 + Rust 检索引擎",
      topicKey: "space:herdr-pocket:memory-mesh",
      sources: [
        {
          kind: "agent_turn",
          spaceName: "herdr手机端",
          agentKey: "demo-mac/hc:pocket-dev",
          agentTitle: "云端网状记忆升级",
          harness: "omp",
          excerpt: "完成多端网状联想记忆与自动来源关联",
          at: now - 2 * h,
        },
      ],
      linkedTaskIds: ["demo-task-memory-mesh"],
      category: "当前项目",
      tags: ["记忆网", "Rust", "SQLite"],
      temporalKind: "current_state",
      authority: "owner",
      validity: "current",
      confidence: 0.9,
      sourceCount: 2,
      attention: 0.89,
      tier: "hot",
      pinned: false,
      version: 1,
      recallCount: 6,
      usefulCount: 4,
      lastRecalledAt: now - 30 * 60_000,
      lastUsedAt: now - 30 * 60_000,
      createdAt: now - 6 * h,
      updatedAt: now - 30 * 60_000,
    },
    {
      id: "mem-pattern-night",
      fact: "最近几天经常在深夜收尾并集中核对多端发布状态，晚上 11 点后沟通偏好更轻量的反馈。",
      summary: "夜间冲刺收尾规律",
      category: "作息规律",
      tags: ["作息", "深夜", "精力"],
      temporalKind: "recent_pattern",
      authority: "inferred",
      validity: "current",
      confidence: 0.68,
      sourceCount: 2,
      attention: 0.64,
      tier: "hot",
      pinned: false,
      version: 1,
      recallCount: 4,
      usefulCount: 1,
      lastRecalledAt: now - 10 * h,
      lastUsedAt: now - 10 * h,
      createdAt: now - 4 * d,
      updatedAt: now - 12 * h,
    },
    {
      id: "mem-commit-friday",
      fact: "周五下午前要把多端记忆页和真机离线回退一起过完验收，方便周末安心休息。",
      summary: "周五多端记忆页验收约定",
      category: "日程约定",
      tags: ["验收", "周五", "周末休息"],
      temporalKind: "commitment",
      authority: "owner",
      validity: "current",
      confidence: 0.88,
      sourceCount: 1,
      attention: 0.72,
      tier: "hot",
      pinned: false,
      version: 1,
      recallCount: 3,
      usefulCount: 2,
      lastRecalledAt: now - 8 * h,
      lastUsedAt: now - 8 * h,
      createdAt: now - 2 * d,
      updatedAt: now - 1 * d,
    },
    {
      id: "mem-under-autonomy",
      fact: "只要目标和质量门禁都清楚，更希望助手直接端到端做完交付，而不是反复停下来请示确认。",
      summary: "目标清晰时自主闭环交付",
      category: "协作方式",
      tags: ["自主执行", "闭环", "效率"],
      temporalKind: "understanding",
      authority: "assistant",
      validity: "current",
      confidence: 0.86,
      sourceCount: 3,
      attention: 0.56,
      tier: "warm",
      pinned: false,
      version: 1,
      recallCount: 7,
      usefulCount: 5,
      lastRecalledAt: now - 2 * d,
      lastUsedAt: now - 2 * d,
      createdAt: now - 10 * d,
      updatedAt: now - 3 * d,
    },
    {
      id: "mem-disputed-digest",
      fact: "曾推断每天早上 9 点主动推送一份长篇全量日报会更有帮助。",
      summary: "早间长篇日报推送（已与精简偏好冲突）",
      category: "提醒策略",
      tags: ["提醒", "日报", "早间"],
      temporalKind: "recent_pattern",
      authority: "inferred",
      validity: "disputed",
      confidence: 0.34,
      sourceCount: 1,
      attention: 0.31,
      tier: "warm",
      pinned: false,
      version: 1,
      recallCount: 2,
      usefulCount: 0,
      lastRecalledAt: now - 3 * d,
      createdAt: now - 7 * d,
      updatedAt: now - 2 * d,
      falsifiedBy: "主人更偏好精简、按需查看而非大段文字轰炸",
    },
    {
      id: "mem-epi-ios-webp",
      fact: "上个版本用苹果原生 ImageIO + CoreAnimation 解决了 iOS 动图播放，零第三方依赖一次过审构建。",
      summary: "iOS 原生 ImageIO 动图落地方案",
      category: "技术经历",
      tags: ["iOS", "动图", "性能"],
      temporalKind: "episodic",
      authority: "assistant",
      validity: "current",
      confidence: 0.84,
      sourceCount: 1,
      attention: 0.44,
      tier: "warm",
      pinned: false,
      version: 1,
      recallCount: 0,
      usefulCount: 0,
      createdAt: now - 1 * d,
      updatedAt: now - 1 * d,
    },
    {
      id: "mem-review-quota",
      fact: "多台电脑上的订阅额度低于 20% 时希望优先提示剩余窗口与重置时间。",
      summary: "20% 低额度预警偏好",
      category: "提醒策略",
      tags: ["额度", "告警", "重置时间"],
      temporalKind: "recent_pattern",
      authority: "assistant",
      validity: "needs_review",
      confidence: 0.58,
      sourceCount: 1,
      attention: 0.48,
      tier: "warm",
      pinned: false,
      version: 1,
      recallCount: 1,
      usefulCount: 0,
      lastRecalledAt: now - 18 * h,
      createdAt: now - 2 * d,
      updatedAt: now - 18 * h,
    },
    {
      id: "mem-dormant-audio",
      fact: "早期调试过离线降噪模型下载断点续传，后续如果再碰音频缓存可直接复用分片校验思路。",
      summary: "语音模型分片下载历史经验",
      category: "技术经历",
      tags: ["语音", "断点续传", "下载"],
      temporalKind: "episodic",
      authority: "assistant",
      validity: "historical",
      confidence: 0.72,
      sourceCount: 1,
      attention: 0.04,
      tier: "dormant",
      pinned: false,
      version: 1,
      recallCount: 1,
      usefulCount: 0,
      lastRecalledAt: now - 25 * d,
      createdAt: now - 30 * d,
      updatedAt: now - 25 * d,
    },
  ];

  const mkEdge = (
    id: string,
    sourceId: string,
    targetId: string,
    relation: AssistantMemoryEdgeRelation,
    weight: number,
    origin: "auto" | "assistant" | "owner",
    reason: string,
  ): AssistantMemoryEdge => ({
    id,
    sourceId,
    targetId,
    relation,
    weight,
    origin,
    reason,
    createdAt: now - 2 * d,
    updatedAt: now - 4 * h,
  });

  demoMemoryEdges = [
    mkEdge("edge-1", "mem-pref-beta", "mem-pref-tests", "support", 0.9, "owner", "发版前必须经过完整自动化回归门禁"),
    mkEdge("edge-2", "mem-pref-beta", "mem-under-autonomy", "related", 0.82, "assistant", "测试全绿后自动按通道推进发版"),
    mkEdge("edge-3", "mem-pref-beta", "mem-commit-friday", "related", 0.78, "auto", "周五验收节奏关联发布渠道"),
    mkEdge("edge-4", "mem-pref-tone", "mem-disputed-digest", "contradict", 0.88, "assistant", "精简直接风格与长篇早间日报冲突"),
    mkEdge("edge-5", "mem-pref-tone", "mem-pref-ui", "support", 0.84, "auto", "表达克制与界面留白一脉相承"),
    mkEdge("edge-6", "mem-pref-tone", "mem-pattern-night", "supplement", 0.71, "assistant", "深夜时段更需要轻量低打扰反馈"),
    mkEdge("edge-7", "mem-proj-mesh", "mem-pref-ui", "related", 0.86, "owner", "记忆网界面遵循极简黑白灰编辑感"),
    mkEdge("edge-8", "mem-proj-mesh", "mem-pref-tests", "support", 0.85, "assistant", "网状检索与认识论不变量均配回归测试"),
    mkEdge("edge-9", "mem-proj-mesh", "mem-commit-friday", "related", 0.83, "owner", "本周五验收核心交付项"),
    mkEdge("edge-10", "mem-proj-mesh", "mem-epi-ios-webp", "co_recalled", 0.62, "auto", "多端原生体验优化连续推进"),
    mkEdge("edge-11", "mem-pattern-night", "mem-commit-friday", "related", 0.74, "auto", "赶完周五节点后安排周末休息"),
    mkEdge("edge-12", "mem-review-quota", "mem-pref-tone", "supplement", 0.66, "assistant", "预警需简洁直接列出剩余比例与重置时间"),
    mkEdge("edge-13", "mem-review-quota", "mem-disputed-digest", "supersedes", 0.72, "assistant", "精准低额度预警替代宽泛长日报"),
    mkEdge("edge-14", "mem-under-autonomy", "mem-pref-tests", "co_recalled", 0.76, "auto", "自主交付建立在只读测试全绿之上"),
    mkEdge("edge-15", "mem-epi-ios-webp", "mem-pref-ui", "support", 0.7, "assistant", "丝滑原生动效支撑极简头像体验"),
    mkEdge("edge-16", "mem-dormant-audio", "mem-epi-ios-webp", "related", 0.42, "auto", "同属移动端原生能力沉淀"),
  ];
}

function addDemoEdgeInternal(input: AssistantMemoryEdgeInput): AssistantMemoryEdge {
  const now = Date.now();
  const relation: AssistantMemoryEdgeRelation = input.relation ?? "related";
  const weight = clampUnit(input.weight ?? 0.75);
  const existingIdx = demoMemoryEdges.findIndex(
    (e) =>
      ((e.sourceId === input.sourceId && e.targetId === input.targetId) ||
        (e.sourceId === input.targetId && e.targetId === input.sourceId)) &&
      e.relation === relation,
  );
  let edge: AssistantMemoryEdge;
  if (existingIdx >= 0) {
    edge = {
      ...demoMemoryEdges[existingIdx]!,
      weight: Math.max(demoMemoryEdges[existingIdx]!.weight, weight),
      reason: input.reason?.trim() || demoMemoryEdges[existingIdx]!.reason,
      updatedAt: now,
    };
    demoMemoryEdges[existingIdx] = edge;
  } else {
    edge = {
      id: `edge-demo-${++demoEdgeSeq}`,
      sourceId: input.sourceId,
      targetId: input.targetId,
      relation,
      weight,
      origin: input.origin ?? "owner",
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      createdAt: now,
      updatedAt: now,
    };
    demoMemoryEdges.push(edge);
  }
  // Epistemic invariant (RFC A1-A5): `contradict` marks non-owner, unpinned target `disputed`,
  // NEVER silently revoking `authority === "owner"` or `pinned === true` memories.
  if (relation === "contradict") {
    const target = demoMemories.find((m) => m.id === input.targetId);
    if (target && target.authority !== "owner" && !target.pinned) {
      target.validity = "disputed";
      target.updatedAt = now;
    }
  }
  return edge;
}

function computeDemoMemoryStats(lastQueryMs: number): AssistantMemoryMeshStats {
  const byTier: Record<AssistantMemoryTier, number> = { hot: 0, warm: 0, cold: 0, dormant: 0 };
  const byValidity: Record<AssistantMemoryValidity, number> = {
    current: 0,
    needs_review: 0,
    disputed: 0,
    historical: 0,
  };
  let pinnedCount = 0;
  let durableNodes = 0;
  let transientNodes = 0;
  let coreNodes = 0;
  let archivalNodes = 0;
  for (const n of demoMemories) {
    byTier[n.tier] += 1;
    byValidity[n.validity] += 1;
    if (n.pinned) pinnedCount += 1;
    const isDurable =
      n.pinned ||
      n.authority === "owner" ||
      n.temporalKind === "stable_preference" ||
      n.temporalKind === "commitment" ||
      n.temporalKind === "understanding";
    if (n.validity !== "historical") {
      if (isDurable) {
        durableNodes += 1;
        coreNodes += 1;
      } else {
        archivalNodes += 1;
      }
      const isTransient =
        !n.pinned &&
        n.authority === "inferred" &&
        (n.temporalKind === "episodic" || n.temporalKind === "current_state") &&
        Boolean(n.sources?.some((s) => s.kind === "agent_turn"));
      if (isTransient) transientNodes += 1;
    }
  }
  const hitSummary = computeMemoryMeshHitSummary(demoMemories);
  return {
    totalNodes: hitSummary.totalNodes,
    totalEdges: demoMemoryEdges.length,
    byTier,
    byValidity,
    pinnedCount,
    revision: demoMemoryRev,
    engine: "rust-wasm",
    indexBuildMs: 0.32,
    lastQueryMs,
    recalledNodes: hitSummary.recalledNodes,
    neverRecalledNodes: hitSummary.neverRecalledNodes,
    durableNodes,
    transientNodes,
    totalRecallHits: hitSummary.totalRecalls,
    recalledRatePct: hitSummary.recalledRatePct,
    coreNodes,
    archivalNodes,
    usefulNodes: hitSummary.usefulNodes,
    totalUsefulHits: hitSummary.totalUseful,
    effectiveUtilizationPct: hitSummary.effectiveUtilizationPct,
    activeNodes: hitSummary.activeNodes,
    totalRecalls: hitSummary.totalRecalls,
    totalUseful: hitSummary.totalUseful,
    utilizationRatePct: hitSummary.utilizationRatePct,
    highHitNodes: hitSummary.highHitNodes,
    needsVerificationNodes: hitSummary.needsVerificationNodes,
    unhitNodes: hitSummary.unhitNodes,
  };
}

function tokenizeDemoTerms(raw: string): string[] {
  const lower = raw.toLowerCase();
  const terms = new Set<string>();
  for (const m of lower.matchAll(/[a-z0-9_-]{2,}/g)) terms.add(m[0]);
  for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seq = m[0];
    if (seq.length === 1) {
      terms.add(seq);
    } else {
      for (let i = 0; i < seq.length - 1; i++) terms.add(seq.slice(i, i + 2));
      if (seq.length <= 4) terms.add(seq);
    }
  }
  return [...terms];
}

function runDemoMemorySearch(
  query: string,
  opts?: { limit?: number; includeDormant?: boolean; includeDisputed?: boolean },
): AssistantMemorySearchHit[] {
  const limit = Math.max(
    1,
    Math.min(ASSISTANT_MEMORY_LIMITS.maxSearchLimit, opts?.limit ?? ASSISTANT_MEMORY_LIMITS.defaultSearchLimit),
  );
  const includeDormant = opts?.includeDormant !== false;
  const includeDisputed = opts?.includeDisputed !== false;
  const queryTerms = tokenizeDemoTerms(query);
  if (queryTerms.length === 0) return [];

  const byId = new Map(demoMemories.map((n) => [n.id, n]));
  const directScores = new Map<string, { lexical: number; matched: string[] }>();

  for (const node of demoMemories) {
    const haystack = [node.fact, node.summary ?? "", node.category ?? "", ...node.tags].join(" ").toLowerCase();
    const matched = queryTerms.filter((t) => haystack.includes(t));
    if (matched.length === 0) continue;
    const tagHitBonus = node.tags.some((t) => queryTerms.some((q) => t.toLowerCase().includes(q))) ? 0.3 : 0;
    const lexical = Math.min(1, matched.length / Math.max(1, Math.min(queryTerms.length, 4)) + tagHitBonus);
    directScores.set(node.id, { lexical, matched: matched.slice(0, 4) });
  }

  // 1-hop & 2-hop associative spreading activation over demo edges
  const hop1 = new Map<string, { graph: number; viaNode: string; viaEdge: string }>();
  for (const [seedId, seed] of directScores.entries()) {
    for (const edge of demoMemoryEdges) {
      if (edge.sourceId !== seedId && edge.targetId !== seedId) continue;
      const other = edge.sourceId === seedId ? edge.targetId : edge.sourceId;
      if (directScores.has(other)) continue;
      const g = seed.lexical * edge.weight * 0.65;
      const prev = hop1.get(other);
      if (!prev || g > prev.graph) hop1.set(other, { graph: g, viaNode: seedId, viaEdge: edge.id });
    }
  }

  const hop2 = new Map<string, { graph: number; viaNodes: string[]; viaEdges: string[] }>();
  for (const [midId, mid] of hop1.entries()) {
    for (const edge of demoMemoryEdges) {
      if (edge.sourceId !== midId && edge.targetId !== midId) continue;
      const other = edge.sourceId === midId ? edge.targetId : edge.sourceId;
      if (directScores.has(other) || hop1.has(other)) continue;
      const g = mid.graph * edge.weight * 0.52;
      const prev = hop2.get(other);
      if (!prev || g > prev.graph) {
        hop2.set(other, { graph: g, viaNodes: [mid.viaNode, midId], viaEdges: [mid.viaEdge, edge.id] });
      }
    }
  }

  const hits: AssistantMemorySearchHit[] = [];
  for (const node of demoMemories) {
    if (!includeDormant && node.tier === "dormant") continue;
    if (!includeDisputed && node.validity === "disputed") continue;
    const direct = directScores.get(node.id);
    const h1 = hop1.get(node.id);
    const h2 = hop2.get(node.id);
    if (!direct && !h1 && !h2) continue;

    const lexicalScore = direct?.lexical ?? 0;
    const graphScore = direct ? 0 : (h1?.graph ?? h2?.graph ?? 0);
    const recencyScore = node.attention;
    const pinBoost = node.pinned ? 0.08 : 0;
    const score = Number(Math.min(1, lexicalScore * 0.58 + graphScore * 0.52 + recencyScore * 0.24 + pinBoost).toFixed(3));
    const hop: 0 | 1 | 2 = direct ? 0 : h1 ? 1 : 2;
    const viaNodeIds = direct ? [] : h1 ? [h1.viaNode] : (h2?.viaNodes ?? []);
    const viaEdgeIds = direct ? [] : h1 ? [h1.viaEdge] : (h2?.viaEdges ?? []);
    const matchedTerms = direct?.matched ?? [];
    if (byId.has(node.id)) {
      hits.push({
        node: cloneMemoryNode(node),
        score,
        lexicalScore: Number(lexicalScore.toFixed(3)),
        graphScore: Number(graphScore.toFixed(3)),
        recencyScore: Number(recencyScore.toFixed(3)),
        hop,
        viaNodeIds,
        viaEdgeIds,
        matchedTerms,
      });
    }
  }

  hits.sort((a, b) => b.score - a.score || a.hop - b.hop || b.node.updatedAt - a.node.updatedAt);
  return hits.slice(0, limit);
}
