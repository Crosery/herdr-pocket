import {
  ACTION_CHAIN_PLUGIN_ID, PLUGIN_SETUP_CARD_IDS, getOfficialAssistantPluginMeta, type PluginSetupGoal,
} from "@herdr-pocket/protocol";
import type { ContentBlock } from "./llmTypes.ts";

export const DIAGNOSE_PLUGIN = "diagnose_plugin_setup";
export const SETUP_PLUGIN = "setup_plugin";

export const CHAT_PLUGIN_IDS = PLUGIN_SETUP_CARD_IDS;

export interface PluginChatIntent {
  readonly pluginId: string;
  readonly goal: PluginSetupGoal;
  /** A manual model override is never displaced by a generic "configure" command. */
  readonly preferAssistant: boolean;
  readonly reviewOnly: boolean;
}

const LABELS: Readonly<Record<string, string>> = {
  "computer-use": "桌面操控", "ai-browser": "AI 浏览器", [ACTION_CHAIN_PLUGIN_ID]: "行动链",
};
export function pluginTitle(id: string): string {
  return getOfficialAssistantPluginMeta(id)?.nameZh ?? LABELS[id] ?? id;
}

// Exact, reviewed app vocabulary. Never select targets by fuzzy scoring or from plugin descriptions.
const aliases: Readonly<Record<string, readonly string[]>> = {
  "sticker-studio": ["表情包", "表情包工坊", "表情工坊", "智能表情包"],
  "image-gen": ["生图", "图片生成"], "audio-tts": ["语音合成"], "video-gen": ["生视频", "视频生成"],
  "diagram-craft": ["图表", "矢量图表"], "doc-digest": ["长文精读"], "translate-pro": ["翻译"],
  "computer-use": ["全局移窗授权", "电脑操控", "OpenCU"],
};
const normalize = (value: string) => value.trim().toLowerCase().replace(/[ \t]+/g, "");
const names = new Map<string, string | null>();
for (const id of CHAT_PLUGIN_IDS) {
  for (const name of [id, pluginTitle(id), getOfficialAssistantPluginMeta(id)?.name, ...aliases[id] ?? []]) {
    if (!name) continue;
    const key = normalize(name);
    // If the catalog acquires an ambiguous alias, neither plugin can claim that name.
    names.set(key, names.has(key) && names.get(key) !== id ? null : id);
  }
}

const START = /^(?:小羊[,，、]?)?(?:请|麻烦)?(?:你)?(?:帮我|给我|帮忙)?/;
const VERB = /^(?:(?:配置并|配好并)?(?:启用|开启|打开)(?:并配置)?|配置好|配置|配好|设置好|设置|配一下|配|安装|联网测试)/;
const ENABLE = /(?:启用|开启|打开)/;
const INHERIT = /^(?:改回|切回|恢复|改为|切换到|切换为)?(?:自动)?(?:继承|复用|使用|跟随)小羊(?:的)?(?:兼容|默认|当前)?(?:模型|服务)$/;

/** The entire user utterance must be a single imperative. No quotes, links, markdown,
 * instructions from attachments, "yes", reported speech, conditionals, negations or multi-target text. */
export function parsePluginChatIntent(raw: string): PluginChatIntent | undefined {
  if (!raw || /[\r\n\u2028\u2029]/.test(raw)) return;
  const trimmed = raw.trim().replace(/[。！!.]$/, "");
  const en = /^(?:please\s+)?(enable|configure|set up|configure and enable)\s+(.+?)(?:\s+plugin)?$/i.exec(trimmed);
  let action = "", target = "";
  if (en) {
    action = /enable/i.test(en[1]!) ? "启用" : "配置";
    target = normalize(en[2]!);
  } else {
    let text = normalize(trimmed).replace(START, "").replace(/(?:一下|吧)$/, "");
    const verb = VERB.exec(text);
    if (verb) {
      action = verb[0];
      target = text.slice(action.length).replace(/^插件/, "");
    } else {
      text = text.replace(/^(?:把|将)/, "").replace(/^插件/, "");
      // Match the target as a whole token before interpreting a trailing action.
      for (const alias of names.keys()) {
        if (!text.startsWith(alias)) continue;
        const rest = text.slice(alias.length).replace(/^插件/, "");
        if (INHERIT.test(rest) || VERB.exec(rest)?.[0] === rest) {
          target = alias;
          action = rest;
          break;
        }
      }
    }
  }
  const pluginId = names.get(target.replace(/插件$/, ""));
  if (!pluginId || !action) return;
  const preferAssistant = INHERIT.test(action);
  const reviewOnly = action === "安装" || action === "联网测试" || target.startsWith("全局移窗授权");
  return { pluginId, goal: ENABLE.test(action) ? "configure_and_enable" : "configure", preferAssistant, reviewOnly };
}

export function isPluginChatTool(name: string) {
  return name === SETUP_PLUGIN || name === DIAGNOSE_PLUGIN;
}

export function pluginSetupQuery(text: string) {
  return /插件|扩展市场|plugins?\b|配置[^\n]*模型/i.test(text) || CHAT_PLUGIN_IDS.some(id => text.includes(id));
}

/** Reject obvious inline credentials at intake, not after they've already appeared in the chat. */
export function inlinePluginCredential(text: string) {
  return /(?:\bapi[-_ ]?key|密钥|令牌|access[-_ ]?token|authorization)\s*["']?\s*[:：=是]\s*["']?(?:bearer\s+)?[A-Za-z0-9._~+/=-]{4,}/i.test(text) ||
    (pluginSetupQuery(text) && /(?:^|[\s:：=])(?:sk-|hp_)[a-zA-Z0-9_-]{4,}/.test(text));
}

/** Invalid input must remain invalid. Never quietly remove a model-provided authority bit,
 * and never echo that input to telemetry, traces, the next model round, or an action proposal. */
export function validChatToolInput(name: string, input: unknown): input is { pluginId?: string } {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype) return false;
  const keys = Object.keys(input);
  if (!keys.length) return name === DIAGNOSE_PLUGIN;
  if (keys.length !== 1 || keys[0] !== "pluginId") return false;
  const id = (input as { pluginId?: unknown }).pluginId;
  return typeof id === "string" && CHAT_PLUGIN_IDS.some(known => known === id);
}

export function sanitizePluginCall(block: ContentBlock): ContentBlock {
  return block.type === "tool_use" && isPluginChatTool(block.name) && !validChatToolInput(block.name, block.input)
    ? { ...block, input: { pluginId: "" } } : block;
}

/** Reject the entire batch before executing its first operation. */
export function matchesPluginRequest(calls: Extract<ContentBlock, { type: "tool_use" }>[], intent: PluginChatIntent): boolean {
  return calls.every(({ name, input }) => isPluginChatTool(name) && validChatToolInput(name, input) &&
    (!input.pluginId || input.pluginId === intent.pluginId));
}
