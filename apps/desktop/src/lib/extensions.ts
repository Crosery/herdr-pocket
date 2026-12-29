/**
 * Downloadable Plugin Packs client for the unified Herdr Pocket Extensions Marketplace
 * (https://github.com/Crosery/herdr-pocket-extensions).
 *
 * Reuses the shared extension sources, mirror racing, and SHA-256 verification from `themes.ts`.
 * Optional plugins install on demand with zero permanent dependency overhead.
 */
import { useSyncExternalStore } from "react";
import {
  ACTION_CHAIN_PLUGIN_ID,
  ACTION_CHAIN_PLUGIN_PACK,
  resolveActionChainPluginState,
  isNewerSemver,
  validatePluginPack,
  type PluginPackV1,
  type PluginRegistryEntryV1,
  type PluginSlashCommand,
  type PluginWebhookPreset,
} from "@herdr-pocket/protocol";

export type ExtensionUpstreamAttribution = NonNullable<PluginPackV1["upstream"]>;
import {
  fetchTextWithMirrors,
  pluginFileUrl,
  storePluginEntries,
  themeStore,
  type FetchTextOptions,
} from "./themes";

export interface InstalledPlugin {
  pack: PluginPackV1;
  source: "store" | "local";
  sourceId?: string;
  sha256?: string;
  enabled: boolean;
  installedAt: number;
}

export interface PluginStoreState {
  installed: InstalledPlugin[];
}

const INSTALLED_PLUGINS_KEY = "herdr-pocket-plugins-installed-v1";

function storage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function loadInstalledPlugins(): InstalledPlugin[] {
  try {
    const raw = storage()?.getItem(INSTALLED_PLUGINS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: InstalledPlugin[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (obj.source !== "store" && obj.source !== "local") continue;
      const v = validatePluginPack(obj.pack);
      if (!v.ok) continue;
      out.push({
        pack: v.value,
        source: obj.source,
        ...(typeof obj.sourceId === "string" ? { sourceId: obj.sourceId } : {}),
        ...(typeof obj.sha256 === "string" ? { sha256: obj.sha256 } : {}),
        enabled: obj.enabled !== false,
        installedAt: typeof obj.installedAt === "number" ? obj.installedAt : 0,
      });
    }
    return out;
  } catch {
    return [];
  }
}

function saveInstalledPlugins(list: InstalledPlugin[]): void {
  try {
    storage()?.setItem(INSTALLED_PLUGINS_KEY, JSON.stringify(list));
  } catch {
    // storage unavailable
  }
}

let state: PluginStoreState = { installed: loadInstalledPlugins() };
const listeners = new Set<() => void>();

function setState(next: PluginStoreState): void {
  state = next;
  for (const l of listeners) l();
}

export const pluginStore = {
  get: (): PluginStoreState => state,
  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  use<U>(selector: (s: PluginStoreState) => U): U {
    return useSyncExternalStore(pluginStore.subscribe, () => selector(state), () => selector(state));
  },
  reloadFromStorage(): void {
    setState({ installed: loadInstalledPlugins() });
  },
};

function upsertInstalledPlugin(entry: InstalledPlugin): void {
  const next = [...state.installed.filter((p) => p.pack.id !== entry.pack.id), entry];
  saveInstalledPlugins(next);
  setState({ installed: next });
}

export async function installPluginFromStore(
  sourceId: string,
  entry: PluginRegistryEntryV1,
  opts: FetchTextOptions = {},
): Promise<PluginPackV1> {
  const src = themeStore.get().sources.find((s) => s.id === sourceId);
  if (!src) throw new Error("扩展源不存在");
  const { text } = await fetchTextWithMirrors(pluginFileUrl(src, entry), { ...opts, expectedSha256: entry.sha256 });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("plugin.json 不是有效的 JSON");
  }
  const r = validatePluginPack(raw);
  if (!r.ok) throw new Error(`插件校验失败：${r.errors.slice(0, 3).join("；")}`);
  if (r.value.id !== entry.id) throw new Error("插件文件 id 与商店条目不一致");
  upsertInstalledPlugin({
    pack: r.value,
    source: "store",
    sourceId,
    sha256: entry.sha256,
    enabled: true,
    installedAt: Date.now(),
  });
  return r.value;
}

export function importPluginJson(text: string): { ok: true; pack: PluginPackV1; replaced: boolean } | { ok: false; errors: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["文件内容不是有效的 JSON"] };
  }
  const r = validatePluginPack(raw);
  if (!r.ok) return r;
  const replaced = state.installed.some((p) => p.pack.id === r.value.id);
  upsertInstalledPlugin({
    pack: r.value,
    source: "local",
    enabled: true,
    installedAt: Date.now(),
  });
  return { ok: true, pack: r.value, replaced };
}

export function setInstalledPluginEnabled(id: string, enabled: boolean): void {
  const next = state.installed.map((p) => (p.pack.id === id ? { ...p, enabled } : p));
  saveInstalledPlugins(next);
  setState({ installed: next });
}

export function uninstallPlugin(id: string): void {
  const next = state.installed.filter((p) => p.pack.id !== id);
  saveInstalledPlugins(next);
  setState({ installed: next });
}

/**
 * Installs a first-party pack that ships inside the app (no network fetch), validated with the
 * same `validatePluginPack` contract as downloaded packs.
 */
export function installBuiltInPluginPack(pack: PluginPackV1, enabled = true): PluginPackV1 {
  const r = validatePluginPack(pack);
  if (!r.ok) throw new Error(`插件校验失败：${r.errors.slice(0, 3).join("；")}`);
  upsertInstalledPlugin({
    pack: r.value,
    source: "store",
    enabled,
    installedAt: Date.now(),
  });
  return r.value;
}

/** The 5 built-in Xiaoyang assistant capability manifests (already managed under 基础插件). */
export const BUILT_IN_XIAOYANG_IDS: ReadonlySet<string> = new Set([
  "xiaoyang-herdr",
  "xiaoyang-uniflo",
  "xiaoyang-workspace",
  "xiaoyang-webfetch",
  "xiaoyang-webhooks",
]);

export const COMPUTER_USE_PLUGIN_ID = "computer-use";

/** Mandatory explicit upstream attribution for the optional Computer Use runtime (Daily-AC/opencu, MIT). */
export const OPENCU_UPSTREAM: Readonly<ExtensionUpstreamAttribution> = {
  name: "Daily-AC/opencu",
  repoUrl: "https://github.com/Daily-AC/opencu",
  license: "MIT",
  copyright: "Copyright (c) 2026 OpenCU contributors",
  version: "0.9.2",
};

export interface ComputerUseCliSnippet {
  id: string;
  label: string;
  command: string;
  note: string;
}

export const COMPUTER_USE_CLI_SNIPPETS: readonly ComputerUseCliSnippet[] = [
  {
    id: "cu-overview",
    label: "查看 Computer Use 插件命令总览",
    command: "atma plugin computer-use",
    note: "列出跨端桌面操控（OpenCU）子命令与常用工作流（别名：atma cu / hrp cu）",
  },
  {
    id: "cu-install",
    label: "按需安装 OpenCU 外部运行时",
    command: "atma cu install",
    note: "由用户手动触发下载固定版本 Daily-AC/opencu（MIT）运行时，不会自动安装",
  },
  {
    id: "cu-doctor",
    label: "运行权限与环境诊断",
    command: "atma cu doctor",
    note: "检查 macOS 辅助功能 / 录屏权限、后台控制、虚拟桌面与 Android ADB 设备状态",
  },
  {
    id: "cu-status",
    label: "查看运行时与会话状态",
    command: "atma cu status",
    note: "查看已安装 OpenCU 版本、可操控目标设备及当前活跃桌面操控会话",
  },
];

export interface PluginMarketplaceItem {
  id: string;
  name: string;
  nameZh: string;
  version: string;
  category: PluginPackV1["category"];
  icon: PluginPackV1["icon"];
  descriptionZh: string;
  tags: string[];
  platforms: PluginPackV1["platforms"];
  optional?: boolean;
  requiresRelay?: boolean;
  upstream?: ExtensionUpstreamAttribution;
  capability?: PluginPackV1["capability"];
  webhookPreset?: PluginWebhookPreset;
  commands?: PluginSlashCommand[];
  commandCount?: number;
  installed: boolean;
  enabled: boolean;
  source: "store" | "local";
  store?: { sourceId: string; version: string; entry: PluginRegistryEntryV1 };
  updateAvailable?: { sourceId: string; version: string; entry: PluginRegistryEntryV1 };
}

export function isAiBrowserPlugin(item: Pick<PluginMarketplaceItem, "id" | "capability">): boolean {
  return item.id === "ai-browser" || item.capability?.pocketPluginId === "ai-browser";
}

export function isComputerUsePlugin(item: Pick<PluginMarketplaceItem, "id" | "capability">): boolean {
  return item.id === COMPUTER_USE_PLUGIN_ID || item.capability?.pocketPluginId === "computer-use";
}

/** Action-Chain fast decision plugin (installed from 扩展市场, synced with relay `actionChainEnabled`). */
export function isActionChainPlugin(item: Pick<PluginMarketplaceItem, "id">): boolean {
  return item.id === ACTION_CHAIN_PLUGIN_ID;
}

/** Official full-color Xiaoyang avatars on pure `#FFFFFF` white backgrounds for the 3 capability plugins. */
export const CAPABILITY_PLUGIN_AVATAR_ASSETS = {
  "ai-browser": "plugins/ai-browser.webp",
  "computer-use": "plugins/opencu.webp",
  "action-chain": "plugins/action-chain.webp",
} as const;

/** Resolves the official full-color Xiaoyang avatar path (under `public/assets/`) for capability plugins, or `null` for generic plugins. */
export function resolveCapabilityPluginAvatarAsset(
  item: Pick<PluginMarketplaceItem, "id" | "capability">,
): string | null {
  if (isAiBrowserPlugin(item)) return CAPABILITY_PLUGIN_AVATAR_ASSETS["ai-browser"];
  if (isComputerUsePlugin(item)) return CAPABILITY_PLUGIN_AVATAR_ASSETS["computer-use"];
  if (isActionChainPlugin(item)) return CAPABILITY_PLUGIN_AVATAR_ASSETS["action-chain"];
  return null;
}

/** Marketplace card for Action-Chain, listed even when no extension source is reachable. */
export function buildActionChainMarketplaceItem(state: { installed: boolean; enabled: boolean }): PluginMarketplaceItem {
  const pack = ACTION_CHAIN_PLUGIN_PACK;
  return {
    id: pack.id,
    name: pack.name,
    nameZh: pack.nameZh,
    version: pack.version,
    category: pack.category,
    icon: pack.icon,
    descriptionZh: pack.descriptionZh,
    tags: [...pack.tags],
    platforms: [...pack.platforms],
    optional: true,
    requiresRelay: true,
    installed: state.installed,
    enabled: state.installed && state.enabled,
    source: "store",
  };
}

export function resolvePluginUpstream(
  item: Pick<PluginMarketplaceItem, "id" | "capability" | "upstream">,
): ExtensionUpstreamAttribution | undefined {
  if (item.upstream) return item.upstream;
  if (isComputerUsePlugin(item)) return { ...OPENCU_UPSTREAM };
  return undefined;
}

export interface PluginCardStatusBadge {
  tone: "mint" | "sky" | "warn" | "neutral";
  label: string;
}

export interface PluginCardRuntimeSummary {
  cefStatus?: {
    installed: boolean;
    running: boolean;
    needsUpdate?: boolean;
  } | null;
  cuStatus?: {
    supported: boolean;
    installed: boolean;
    version?: string | null;
  } | null;
}

/**
 * Resolves the single consolidated status badge shown beside the category badge on a plugin card.
 * Always returns at most one compact pill so every card stays within the 2-badge single-line budget.
 */
export function resolvePluginCardStatusBadge(
  item: Pick<PluginMarketplaceItem, "id" | "capability" | "installed" | "source"> & { enabled?: boolean },
  runtime: PluginCardRuntimeSummary = {},
): PluginCardStatusBadge | null {
  if (isActionChainPlugin(item)) {
    const st = resolveActionChainPluginState({
      localInstalled: item.installed,
      enabled: item.installed && item.enabled === true,
      backend: null,
    });
    return { tone: st.status === "enabled" ? "mint" : "neutral", label: st.label };
  }
  if (isAiBrowserPlugin(item)) {
    const cef = runtime.cefStatus;
    if (cef?.needsUpdate) return { tone: "warn", label: "内核需更新" };
    if (cef?.running) return { tone: "mint", label: "CEF 运行中" };
    if (cef?.installed) return { tone: "sky", label: "CEF 就绪" };
    if (item.installed) {
      return { tone: "mint", label: item.source === "local" ? "本地" : "已安装" };
    }
    return null;
  }
  if (isComputerUsePlugin(item)) {
    const cu = runtime.cuStatus;
    if (cu && !cu.supported) return { tone: "warn", label: "平台不支持" };
    if (cu?.installed) {
      const ver = typeof cu.version === "string" ? cu.version.trim().replace(/^v+/i, "") : "";
      return { tone: "mint", label: ver ? `v${ver} 就绪` : "运行时就绪" };
    }
    if (cu && !cu.installed && item.installed) {
      return { tone: "neutral", label: "待装运行时" };
    }
    if (item.installed) {
      return { tone: "mint", label: item.source === "local" ? "本地" : "已安装" };
    }
    return null;
  }
  if (item.installed) {
    return { tone: "mint", label: item.source === "local" ? "本地" : "已安装" };
  }
  return null;
}

export function buildAiBrowserFallbackItem(enabled: boolean): PluginMarketplaceItem {
  return {
    id: "ai-browser",
    name: "AI Browser",
    nameZh: "AI 浏览器",
    version: "1.0.0",
    category: "capability",
    icon: "globe",
    descriptionZh: "内置浏览器、操作流与抓包",
    tags: ["browser", "cdp"],
    platforms: ["desktop", "h5", "mobile"],
    capability: { pocketPluginId: "ai-browser", assistantPluginId: "browser", cli: "atma plugin browser" },
    installed: enabled,
    enabled,
    source: "store",
  };
}

/** Old clients only saved a boolean. Turning a switch off must not uninstall the
 * capability. Never persist an unverified remote manifest from a gallery card. */
export function preserveLegacyCapability(id: string): void {
  const item = id === COMPUTER_USE_PLUGIN_ID ? buildComputerUseFallbackItem(false)
    : id === "ai-browser" ? buildAiBrowserFallbackItem(false) : undefined;
  if (!item) return;
  const { installed, enabled, source, store, updateAvailable, commandCount, ...metadata } = item;
  installBuiltInPluginPack({
    ...metadata, schemaVersion: 1, kind: "plugin", description: item.descriptionZh,
    author: ACTION_CHAIN_PLUGIN_PACK.author, license: ACTION_CHAIN_PLUGIN_PACK.license,
  }, false);
}

/** Offline built-in fallback descriptor for Computer Use (`Daily-AC/opencu`, MIT). */
export function buildComputerUseFallbackItem(enabled: boolean): PluginMarketplaceItem {
  return {
    id: COMPUTER_USE_PLUGIN_ID,
    name: "Computer Use (OpenCU)",
    nameZh: "跨端桌面操控 (OpenCU)",
    version: "1.0.0",
    category: "workflow",
    icon: "monitor",
    descriptionZh: "桌面与 Android 自动化操控",
    tags: ["computer-use", "opencu", "desktop", "android", "automation"],
    platforms: ["desktop", "h5", "mobile"],
    optional: true,
    upstream: { ...OPENCU_UPSTREAM },
    capability: {
      pocketPluginId: "computer-use",
      cli: "atma plugin computer-use / atma cu",
    },
    installed: enabled,
    enabled,
    source: "store",
  };
}

function normalizeMarketplaceItem(item: PluginMarketplaceItem): PluginMarketplaceItem {
  if (!isComputerUsePlugin(item)) return item;
  return {
    ...item,
    // Always render Monitor icon + Daily-AC/opencu MIT attribution even if a legacy v0.2.98 catalog entry uses icon: "terminal".
    icon: "monitor",
    upstream: item.upstream ?? { ...OPENCU_UPSTREAM },
    capability: {
      ...item.capability,
      pocketPluginId: "computer-use",
      cli: item.capability?.cli || "atma plugin computer-use / atma cu",
    },
  };
}

/** Builds merged marketplace items for downloadable plugins (with strict semver update detection). */
export function buildPluginMarketplace(
  query: string,
  ps: PluginStoreState = state,
  ts = themeStore.get(),
): PluginMarketplaceItem[] {
  const remote = storePluginEntries(ts);
  const remoteById = new Map(remote.map((r) => [r.entry.id, r]));
  const items: PluginMarketplaceItem[] = [];
  const seen = new Set<string>();

  for (const inst of ps.installed) {
    seen.add(inst.pack.id);
    const r = remoteById.get(inst.pack.id);
    const updateAvailable =
      r && inst.source !== "local" && isNewerSemver(r.entry.version, inst.pack.version)
        ? { sourceId: r.sourceId, version: r.entry.version, entry: r.entry }
        : undefined;
    items.push(
      normalizeMarketplaceItem({
        id: inst.pack.id,
        name: inst.pack.name,
        nameZh: inst.pack.nameZh,
        version: inst.pack.version,
        category: inst.pack.category,
        icon: inst.pack.icon,
        descriptionZh: inst.pack.descriptionZh,
        tags: inst.pack.tags,
        platforms: inst.pack.platforms,
        optional: inst.pack.optional,
        requiresRelay: inst.pack.requiresRelay,
        upstream: inst.pack.upstream ?? r?.entry.upstream,
        capability: inst.pack.capability,
        webhookPreset: inst.pack.webhookPreset,
        commands: inst.pack.commands,
        commandCount: inst.pack.commands?.length,
        installed: true,
        enabled: inst.enabled,
        source: inst.source,
        ...(r ? { store: { sourceId: r.sourceId, version: r.entry.version, entry: r.entry } } : {}),
        ...(updateAvailable ? { updateAvailable } : {}),
      }),
    );
  }

  for (const r of remote) {
    if (seen.has(r.entry.id)) continue;
    const e = r.entry;
    items.push(
      normalizeMarketplaceItem({
        id: e.id,
        name: e.name,
        nameZh: e.nameZh,
        version: e.version,
        category: e.category,
        icon: e.icon,
        descriptionZh: e.descriptionZh,
        tags: e.tags,
        platforms: e.platforms,
        optional: e.optional,
        requiresRelay: e.requiresRelay,
        upstream: e.upstream,
        capability: e.capability,
        webhookPreset: e.webhookPreset,
        commandCount: e.commandCount,
        installed: false,
        enabled: false,
        source: "store",
        store: { sourceId: r.sourceId, version: e.version, entry: e },
      }),
    );
  }

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return items;
  return items.filter((item) => {
    const hay = `${item.id} ${item.name} ${item.nameZh} ${item.category} ${item.tags.join(" ")} ${item.descriptionZh} ${item.capability?.cli ?? ""} ${item.upstream?.name ?? ""} ${item.upstream?.license ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** Active slash commands provided by installed & enabled `commands` plugin packs. */
export function getInstalledPluginCommands(ps: PluginStoreState = state): Array<PluginSlashCommand & { pluginId: string; pluginNameZh: string }> {
  const out: Array<PluginSlashCommand & { pluginId: string; pluginNameZh: string }> = [];
  const seen = new Set<string>();
  for (const inst of ps.installed) {
    if (!inst.enabled || !inst.pack.commands?.length) continue;
    for (const cmd of inst.pack.commands) {
      const k = cmd.name.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ ...cmd, pluginId: inst.pack.id, pluginNameZh: inst.pack.nameZh });
    }
  }
  return out;
}

/** Active Webhook presets provided by installed & enabled `webhook` plugin packs. */
export function getInstalledWebhookPresets(ps: PluginStoreState = state): Array<PluginWebhookPreset & { pluginId: string; pluginNameZh: string }> {
  const out: Array<PluginWebhookPreset & { pluginId: string; pluginNameZh: string }> = [];
  for (const inst of ps.installed) {
    if (!inst.enabled || !inst.pack.webhookPreset) continue;
    out.push({ ...inst.pack.webhookPreset, pluginId: inst.pack.id, pluginNameZh: inst.pack.nameZh });
  }
  return out;
}
