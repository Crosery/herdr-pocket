import { useEffect, useMemo, useRef, useState } from "react";
import { BadgeCheck, Blocks, Check, Copy, Download, FileJson, Globe, Palette, Plus, RefreshCw, Search, Store, Trash2, Upload } from "lucide-react";
import { DEFAULT_AGENT_ICON_PREVIEW_HARNESSES, isNewerSemver, type AgentIconRenderMode } from "@herdr-pocket/protocol";
import { PocketButton, PocketIconButton, PocketInput, PocketSelect, PocketSwitch, useToast } from "./PocketUI";
import { copyToClipboard } from "../lib/bridge";
import { isMockServer } from "../lib/mock";
import { settingsStore } from "../lib/store";
import { importPluginJson } from "../lib/extensions";
import { VendorIcon } from "./MascotAndVendor";
import { IconThemeCoverArt, ThemeCoverArt } from "./PluginCoverArt";
import {
  DEFAULT_AGENT_ICON_THEME_ID,
  agentIconThemeStore,
  availableAgentIconThemes,
  buildAgentIconThemeGallery,
  buildInstalledAgentIconThemeOptions,
  exportAgentIconThemeTemplate,
  importAgentIconThemeJson,
  setActiveAgentIconTheme,
  uninstallAgentIconTheme,
} from "../lib/agentIconThemes";
import {
  DEFAULT_FILE_ICON_THEME_ID,
  availableFileIconThemes,
  buildFileIconThemeGallery,
  buildInstalledFileIconThemeOptions,
  exportFileIconThemeTemplate,
  fileIconThemeStore,
  importFileIconThemeJson,
  installFileIconThemeFromStore,
  setActiveFileIconTheme,
  uninstallFileIconTheme,
  type FileIconThemeGalleryCard,
} from "../lib/fileIconThemes";
import {
  DEFAULT_THEME_ID,
  OFFICIAL_SOURCE_ID,
  THEME_REPO_URL,
  addThemeSource,
  availableThemes,
  buildInstalledThemeOptions,
  exportThemeTemplate,
  importThemeJson,
  installThemeFromStore,
  refreshAllThemeSources,
  refreshThemeSource,
  removeThemeSource,
  resolveThemeMode,
  setActiveTheme,
  storeEntries,
  themeStore,
  toggleThemeSource,
  uninstallTheme,
  type ThemeMode,
  type ThemePreviewSwatches,
  type ThemeSourceKind,
} from "../lib/themes";
import "../styles/theme-store.css";

export { buildInstalledThemeOptions, buildInstalledFileIconThemeOptions, buildInstalledAgentIconThemeOptions };

export type ThemeFilter = "all" | "installed" | "store";

/** One row of the gallery: a local pack (built-in / installed) or a store entry not installed yet. */
export interface ThemeGalleryCard {
  id: string;
  name: string;
  nameZh: string;
  version: string;
  modes: ThemeMode[];
  defaultMode: ThemeMode;
  preview: Partial<Record<ThemeMode, ThemePreviewSwatches>>;
  descriptionZh: string;
  tags: string[];
  source: ThemeSourceKind;
  /** Store entry to install from (store-only cards, or an update for an installed one). */
  store?: { sourceId: string; version: string };
}

/** Merges local packs and store catalogs into gallery cards, filtered and searched. */
export function buildThemeGallery(filter: ThemeFilter, query: string, s = themeStore.get()): ThemeGalleryCard[] {
  const local = availableThemes(s);
  const localIds = new Set(local.map((t) => t.pack.id));
  const remote = storeEntries(s);
  const remoteById = new Map(remote.map((r) => [r.entry.id, r]));
  const cards: ThemeGalleryCard[] = [];
  if (filter !== "store") {
    for (const t of local) {
      const r = remoteById.get(t.pack.id);
      cards.push({
        id: t.pack.id,
        name: t.pack.name,
        nameZh: t.pack.nameZh,
        version: t.pack.version,
        modes: t.pack.modes,
        defaultMode: t.pack.defaultMode,
        preview: t.pack.preview,
        descriptionZh: t.pack.descriptionZh,
        tags: t.pack.tags,
        source: t.source,
        ...(r && t.source !== "local" && t.pack.id !== DEFAULT_THEME_ID && isNewerSemver(r.entry.version, t.pack.version)
          ? { store: { sourceId: r.sourceId, version: r.entry.version } }
          : {}),
      });
    }
  }
  if (filter !== "installed") {
    for (const r of remote) {
      if (localIds.has(r.entry.id)) continue;
      const e = r.entry;
      cards.push({
        id: e.id,
        name: e.name,
        nameZh: e.nameZh,
        version: e.version,
        modes: e.modes,
        defaultMode: e.defaultMode,
        preview: e.preview,
        descriptionZh: e.descriptionZh,
        tags: e.tags,
        source: "store",
        store: { sourceId: r.sourceId, version: e.version },
      });
    }
  }
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return cards;
  return cards.filter((c) => {
    const hay = `${c.id} ${c.name} ${c.nameZh} ${c.tags.join(" ")} ${c.descriptionZh} ${c.modes.map((m) => (m === "light" ? "浅色" : "深色")).join(" ")}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** Source badge: 内置 / 已安装 (from the store) / 本地导入 / 商店 (not installed yet). */
export function themeSourceBadge(source: ThemeSourceKind, installed: boolean): { label: string; tone: "lav" | "mint" | "sky" | "neutral" } {
  if (source === "builtin") return { label: "内置", tone: "neutral" };
  if (source === "local") return { label: "本地导入", tone: "sky" };
  return installed ? { label: "已安装", tone: "mint" } : { label: "商店", tone: "lav" };
}

function renderGallerySkeletonCards(prefix: string) {
  return [0, 1, 2, 3].map((idx) => (
    <div key={`${prefix}-sk-${idx}`} className="mkt-card-skeleton" aria-hidden="true">
      <div className="mkt-skel-cover" />
      <div className="mkt-skel-body">
        <div className="mkt-skel-line is-title" />
        <div className="mkt-skel-line is-meta" />
        <div className="mkt-skel-line is-desc" />
        <div className="mkt-skel-foot" />
      </div>
    </div>
  ));
}

function downloadText(name: string, text: string): boolean {
  try {
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2_000);
    return true;
  } catch {
    return false;
  }
}

function readSystemDarkMode(): boolean {
  try {
    return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
  } catch {
    return false;
  }
}

function useEffectiveAppMode(): ThemeMode {
  const appTheme = settingsStore.use((s) => s.theme);
  const ts = themeStore.use((s) => s);
  const [systemDark, setSystemDark] = useState<boolean>(readSystemDarkMode);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setSystemDark(Boolean(mq.matches));
    onChange();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    if (typeof mq.addListener === "function") {
      mq.addListener(onChange);
      return () => mq.removeListener(onChange);
    }
    return undefined;
  }, []);
  const requested: ThemeMode = appTheme === "dark" ? "dark" : appTheme === "light" ? "light" : systemDark ? "dark" : "light";
  return resolveThemeMode(requested, ts);
}

/** Compact top switcher row for 设置 › 外观 and H5 外观与显示. */
export function ActiveThemeRow({
  onOpenMarketplace,
  compact = false,
}: {
  onOpenMarketplace?: () => void;
  compact?: boolean;
}) {
  const toast = useToast();
  const st = themeStore.use((s) => s);
  const appMode = useEffectiveAppMode();
  const localThemes = useMemo(() => availableThemes(st), [st]);
  const installedOptions = useMemo(() => buildInstalledThemeOptions(st, appMode), [st, appMode]);

  return (
    <div className={`ts-active-row${compact ? " is-compact" : ""}`}>
      <div className="ts-active-text">
        <div className="ts-active-title">配色主题</div>
        <div className="ts-active-about">已安装 {localThemes.length} 套</div>
      </div>
      <div className="ts-active-control">
        <PocketSelect
          ariaLabel="选择当前配色主题"
          className="ts-active-select"
          value={st.activeId}
          options={installedOptions}
          onValueChange={(id) => {
            if (!id || id === st.activeId) return;
            setActiveTheme(id);
            const hit = localThemes.find((t) => t.pack.id === id);
            if (hit) toast(`已切换为「${hit.pack.nameZh}」`);
          }}
        />
        {onOpenMarketplace ? (
          <PocketButton size="sm" variant="soft" className="ts-active-more-btn" onClick={onOpenMarketplace}>
            <Store size={13} />
            更多主题
          </PocketButton>
        ) : null}
      </div>
    </div>
  );
}

const ICON_STYLE_LABELS: Record<FileIconThemeGalleryCard["style"], string> = {
  filled: "材质",
  duotone: "双色",
  outlined: "线框",
  minimal: "单色",
};

/** Compact file icon theme switcher row for 设置 › 外观. */
export function ActiveFileIconThemeRow({
  onOpenMarketplace,
  compact = false,
}: {
  onOpenMarketplace?: () => void;
  compact?: boolean;
}) {
  const toast = useToast();
  const iconState = fileIconThemeStore.use((s) => s);
  const localThemes = useMemo(() => availableFileIconThemes(iconState), [iconState]);
  const installedOptions = useMemo(() => buildInstalledFileIconThemeOptions(iconState), [iconState]);

  return (
    <div className={`ts-active-row${compact ? " is-compact" : ""}`}>
      <div className="ts-active-text">
        <div className="ts-active-title">文件图标主题</div>
        <div className="ts-active-about">已安装 {localThemes.length} 套</div>
      </div>
      <div className="ts-active-control">
        <PocketSelect
          ariaLabel="选择当前文件图标主题"
          className="ts-active-select"
          value={iconState.activeId}
          options={installedOptions}
          onValueChange={(id) => {
            if (!id || id === iconState.activeId) return;
            setActiveFileIconTheme(id);
            const hit = localThemes.find((t) => t.pack.id === id);
            if (hit) toast(`已切换文件图标主题为「${hit.pack.nameZh}」`);
          }}
        />
        {onOpenMarketplace ? (
          <PocketButton size="sm" variant="soft" className="ts-active-more-btn" onClick={onOpenMarketplace}>
            <Store size={13} />
            更多图标
          </PocketButton>
        ) : null}
      </div>
    </div>
  );
}

const AGENT_ICON_MODE_LABELS: Record<AgentIconRenderMode, string> = {
  "official-color": "官方矢量",
  monochrome: "极简单色",
  sticker: "萌趣贴纸",
  "tinted-badge": "柔和色卡",
  monogram: "极客字符",
};

/** Compact agent icon theme switcher row for 设置 › 外观, paired with a live 6-icon preview strip. */
export function ActiveAgentIconThemeRow({
  onOpenMarketplace,
  compact = false,
}: {
  onOpenMarketplace?: () => void;
  compact?: boolean;
}) {
  const toast = useToast();
  const iconState = agentIconThemeStore.use((s) => s);
  const localThemes = useMemo(() => availableAgentIconThemes(iconState), [iconState]);
  const installedOptions = useMemo(() => buildInstalledAgentIconThemeOptions(iconState), [iconState]);
  const activePack = useMemo(
    () => localThemes.find((t) => t.pack.id === iconState.activeId)?.pack,
    [localThemes, iconState.activeId],
  );
  const previewIds = activePack?.previewHarnesses?.length
    ? activePack.previewHarnesses.slice(0, 6)
    : DEFAULT_AGENT_ICON_PREVIEW_HARNESSES;

  return (
    <div
      className={`ts-active-row ait-active-row${compact ? " is-compact" : ""}`}
      data-testid="active-agent-icon-theme-row"
    >
      <div className="ts-active-text">
        <div className="ts-active-title">智能体图标主题</div>
        <div className="ts-active-about">切换侧栏、标签页与助理选择器中各编程智能体的图标风格</div>
        <div
          className="ait-preview-strip"
          aria-label="当前智能体图标主题预览"
          data-testid="agent-icon-theme-preview-strip"
          data-active-theme={iconState.activeId}
        >
          {previewIds.map((h) => (
            <span key={h} className="ait-preview-slot">
              <VendorIcon harness={h} isShell={h === "shell"} size={16} themeId={iconState.activeId} />
            </span>
          ))}
        </div>
      </div>
      <div className="ts-active-control">
        <PocketSelect
          ariaLabel="选择当前智能体图标主题"
          className="ts-active-select"
          value={iconState.activeId}
          options={installedOptions}
          onValueChange={(id) => {
            if (!id || id === iconState.activeId) return;
            setActiveAgentIconTheme(id);
            const hit = localThemes.find((t) => t.pack.id === id);
            if (hit) toast(`已切换智能体图标主题为「${hit.pack.nameZh}」`);
          }}
        />
        {onOpenMarketplace ? (
          <PocketButton size="sm" variant="soft" className="ts-active-more-btn" onClick={onOpenMarketplace}>
            <Store size={13} />
            更多图标
          </PocketButton>
        ) : null}
      </div>
    </div>
  );
}

/** Curated & locally extensible Agent Icon Theme card gallery for 扩展市场 › 图标主题. */
export function AgentIconThemeStorePanel({
  externalQuery = "",
  maxItems,
}: {
  externalQuery?: string;
  maxItems?: number;
} = {}) {
  const toast = useToast();
  const iconState = agentIconThemeStore.use((s) => s);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const cards = useMemo(() => buildAgentIconThemeGallery(externalQuery, iconState), [externalQuery, iconState]);
  const visibleCards =
    typeof maxItems === "number" && !externalQuery.trim() ? cards.slice(0, maxItems) : cards;

  const handleImport = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 256 * 1024) {
      toast("主题包文件过大（上限 256 KB）", true);
      return;
    }
    try {
      const text = await file.text();
      const res = importAgentIconThemeJson(text);
      if (res.ok) {
        toast(`${res.replaced ? "已更新" : "已导入"}并启用智能体图标主题「${res.pack.nameZh}」`);
      } else {
        toast(`导入失败：${res.errors.slice(0, 3).join("；")}`, true);
      }
    } catch (e) {
      toast(`读取文件失败：${e instanceof Error ? e.message : "无法读取文件"}`, true);
    }
  };

  const handleExport = async () => {
    const id = agentIconThemeStore.get().activeId;
    const text = exportAgentIconThemeTemplate(id);
    if (downloadText(`${id}.agent-icon-theme.json`, text)) {
      toast(`已导出 ${id}.agent-icon-theme.json`);
    } else if (await copyToClipboard(text)) {
      toast("无法直接下载，已复制智能体图标主题模板到剪贴板");
    } else {
      toast("导出失败", true);
    }
  };

  return (
    <div className="ts-panel ait-store-panel" data-testid="agent-icon-theme-gallery">
      <div className="mkt-gallery-grid" role="list">
        {visibleCards.length === 0 ? (
          <div className="ts-empty faint">无匹配智能体图标主题</div>
        ) : null}
        {visibleCards.map((card) => {
          const active = iconState.activeId === card.id;
          const removable = card.source === "local" && card.id !== DEFAULT_AGENT_ICON_THEME_ID;
          const previewIds = card.previewHarnesses.length
            ? card.previewHarnesses.slice(0, 6)
            : DEFAULT_AGENT_ICON_PREVIEW_HARNESSES;
          const sourceLabel = card.source === "local" ? "本地导入" : card.id === DEFAULT_AGENT_ICON_THEME_ID ? "官方默认" : "官方内置";
          const activateTheme = () => {
            if (active) return;
            setActiveAgentIconTheme(card.id);
            toast(`已切换智能体图标主题为「${card.nameZh}」`);
          };
          return (
            <article
              key={card.id}
              role="listitem"
              data-testid={`agent-icon-theme-card-${card.id}`}
              className={`mkt-card${active ? " is-installed" : ""}`}
            >
              <IconThemeCoverArt
                kind="agent-icon"
                themeId={card.id}
                agentHarnesses={previewIds}
                badgeLabel={active ? "使用中" : null}
              />
              <div className="mkt-card-body">
                <div className="mkt-card-title-row">
                  <h4 className="mkt-card-title">
                    <button
                      type="button"
                      className="mkt-card-open-hit"
                      title={`启用智能体图标主题「${card.nameZh}」`}
                      onClick={activateTheme}
                    >
                      {card.nameZh}
                    </button>
                  </h4>
                  {card.source !== "local" ? (
                    <BadgeCheck size={13.5} className="mkt-card-verified" aria-hidden="true" />
                  ) : null}
                </div>
                <div className="mkt-card-meta">
                  {sourceLabel} · {AGENT_ICON_MODE_LABELS[card.renderMode]}
                </div>
                <p className="mkt-card-desc" title={card.descriptionZh}>
                  {card.descriptionZh}
                </p>
                <div className="mkt-card-foot">
                  <span className="mkt-cat-chip">
                    <Blocks size={11} aria-hidden="true" />
                    <span className="truncate">图标主题</span>
                  </span>
                  <div className="mkt-card-actions">
                    {active ? (
                      <span className="mkt-card-state-tag">
                        <Check size={12} aria-hidden="true" />
                        <span>使用中</span>
                      </span>
                    ) : (
                      <button type="button" className="mkt-card-btn" onClick={activateTheme}>
                        启用
                      </button>
                    )}
                    {removable ? (
                      <button
                        type="button"
                        className="mkt-card-icon-btn is-danger"
                        title={`卸载「${card.nameZh}」`}
                        aria-label={`卸载「${card.nameZh}」`}
                        onClick={() => {
                          uninstallAgentIconTheme(card.id);
                          toast(`已卸载「${card.nameZh}」`);
                        }}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            </article>
          );
        })}
      </div>
      <div className="ait-custom-bar">
        <span className="faint ait-custom-hint">支持导入自定义安全矢量 JSON 包，覆盖单个或多个智能体图标</span>
        <div className="ait-custom-actions">
          <PocketButton size="sm" variant="soft" onClick={() => void handleExport()}>
            <Download size={13} />
            导出模板
          </PocketButton>
          <PocketButton size="sm" variant="soft" onClick={() => fileRef.current?.click()}>
            <Upload size={13} />
            导入 JSON
          </PocketButton>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            style={{ display: "none" }}
            onChange={(e) => {
              void handleImport(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </div>
      </div>
    </div>
  );
}

/** Downloadable & locally importable File Icon Theme gallery panel. */
export function FileIconThemeStorePanel({
  hideActiveRow = false,
  hideToolbar = false,
  hideSources = false,
  externalQuery,
  externalFilter,
  maxItems,
}: {
  hideActiveRow?: boolean;
  hideToolbar?: boolean;
  hideSources?: boolean;
  externalQuery?: string;
  externalFilter?: ThemeFilter;
  maxItems?: number;
} = {}) {
  const toast = useToast();
  const ts = themeStore.use((s) => s);
  const iconState = fileIconThemeStore.use((s) => s);
  const [filter, setFilter] = useState<ThemeFilter>("all");
  const [query, setQuery] = useState("");
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const busyRef = useRef<Set<string>>(new Set());

  const setCardBusy = (id: string, on: boolean) => {
    if (on) busyRef.current.add(id);
    else busyRef.current.delete(id);
    setBusyIds(new Set(busyRef.current));
  };

  useEffect(() => {
    if (isMockServer(settingsStore.get().server)) return;
    const anyLoaded = Object.values(themeStore.get().catalogs).some((c) => c.status !== "idle");
    if (!anyLoaded) void refreshAllThemeSources();
  }, []);

  const effFilter = externalFilter ?? filter;
  const effQuery = externalQuery ?? query;
  const appMode = useEffectiveAppMode();
  const localThemes = useMemo(() => availableFileIconThemes(iconState), [iconState]);
  const cards = useMemo(() => buildFileIconThemeGallery(effFilter, effQuery, iconState, ts), [effFilter, effQuery, iconState, ts]);
  const localIds = useMemo(() => new Set(localThemes.map((t) => t.pack.id)), [localThemes]);
  const loading = ts.sources.some((s) => s.enabled && ts.catalogs[s.id]?.status === "loading");

  const install = async (card: FileIconThemeGalleryCard) => {
    if (!card.store || busyRef.current.has(card.id)) return;
    const wasLocal = localIds.has(card.id);
    const wasActive = fileIconThemeStore.get().activeId === card.id;
    setCardBusy(card.id, true);
    try {
      const pack = await installFileIconThemeFromStore(card.store.sourceId, card.store.entry, {
        activate: !wasLocal || wasActive,
      });
      const nowActive = fileIconThemeStore.get().activeId === pack.id;
      toast(
        wasLocal
          ? `已更新图标主题「${pack.nameZh}」`
          : nowActive
            ? `已安装并启用图标主题「${pack.nameZh}」`
            : `已安装图标主题「${pack.nameZh}」`,
      );
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setCardBusy(card.id, false);
    }
  };

  return (
    <div className="ts-panel">
      {hideActiveRow ? null : <ActiveFileIconThemeRow />}

      {hideToolbar ? null : (
        <div className="ts-toolbar">
          <div className="ts-search">
            <Search size={14} />
            <PocketInput value={query} placeholder="搜索图标主题（如 Material、Seti、Symbols）" onChange={(e) => setQuery(e.target.value)} spellCheck={false} />
          </div>
          <div className="segmented" role="radiogroup" aria-label="图标主题筛选">
            {(
              [
                ["all", "全部"],
                ["installed", "已安装"],
                ["store", "商店"],
              ] as const
            ).map(([v, label]) => (
              <button key={v} role="radio" aria-checked={filter === v} className={filter === v ? "active" : ""} onClick={() => setFilter(v)}>
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="mkt-gallery-grid" role="list">
        {cards.length === 0 ? (
          loading ? renderGallerySkeletonCards("file-icon") : <div className="ts-empty faint">无匹配文件图标主题</div>
        ) : null}
        {(typeof maxItems === "number" && !effQuery.trim() ? cards.slice(0, maxItems) : cards).map((card) => {
          const active = iconState.activeId === card.id;
          const local = localIds.has(card.id);
          const removable = local && card.source !== "builtin" && card.id !== DEFAULT_FILE_ICON_THEME_ID;
          const isBusy = busyIds.has(card.id);
          const badge = themeSourceBadge(card.source, local);
          const onPrimaryHit = () => {
            if (local) {
              if (!active) {
                setActiveFileIconTheme(card.id);
                toast(`已切换文件图标主题为「${card.nameZh}」`);
              }
            } else {
              void install(card);
            }
          };
          return (
            <article key={card.id} role="listitem" className={`mkt-card${active ? " is-installed" : ""}`} data-testid={`file-icon-theme-card-${card.id}`}>
              <IconThemeCoverArt
                kind="file-icon"
                filePreview={card.preview}
                appMode={appMode}
                badgeLabel={active ? "使用中" : null}
              />
              <div className="mkt-card-body">
                <div className="mkt-card-title-row">
                  <h4 className="mkt-card-title">
                    <button type="button" className="mkt-card-open-hit" disabled={isBusy} onClick={onPrimaryHit}>
                      {card.nameZh}
                    </button>
                  </h4>
                  {card.source !== "local" ? (
                    <BadgeCheck size={13.5} className="mkt-card-verified" aria-hidden="true" />
                  ) : null}
                </div>
                <div className="mkt-card-meta">
                  {badge.label} · {ICON_STYLE_LABELS[card.style]}
                </div>
                <p className="mkt-card-desc" title={card.descriptionZh}>
                  {card.descriptionZh}
                </p>
                <div className="mkt-card-foot">
                  <span className="mkt-cat-chip">
                    <Blocks size={11} aria-hidden="true" />
                    <span className="truncate">文件图标</span>
                  </span>
                  <div className="mkt-card-actions">
                    {local ? (
                      active ? (
                        <span className="mkt-card-state-tag">
                          <Check size={12} aria-hidden="true" />
                          <span>使用中</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="mkt-card-btn"
                          onClick={() => {
                            setActiveFileIconTheme(card.id);
                            toast(`已切换文件图标主题为「${card.nameZh}」`);
                          }}
                        >
                          启用
                        </button>
                      )
                    ) : (
                      <button type="button" className="mkt-card-btn" disabled={isBusy} onClick={() => void install(card)}>
                        {isBusy ? "安装中…" : "安装"}
                      </button>
                    )}
                    {local && card.store ? (
                      <button
                        type="button"
                        className="mkt-card-icon-btn"
                        title="更新图标主题"
                        aria-label={`更新「${card.nameZh}」`}
                        disabled={isBusy}
                        onClick={() => void install(card)}
                      >
                        <RefreshCw size={13} aria-hidden="true" />
                      </button>
                    ) : null}
                    {removable ? (
                      <button
                        type="button"
                        className="mkt-card-icon-btn is-danger"
                        title={`卸载「${card.nameZh}」`}
                        aria-label={`卸载「${card.nameZh}」`}
                        disabled={isBusy}
                        onClick={() => {
                          if (busyRef.current.has(card.id)) return;
                          uninstallFileIconTheme(card.id);
                          toast(`已卸载「${card.nameZh}」`);
                        }}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            </article>
          );
        })}
      </div>

      {hideSources ? null : <ExtensionSourcesSection />}
    </div>
  );
}

/** Unified Extensions Marketplace sources & local JSON import/export (supports both theme.json and plugin.json). */
export function ExtensionSourcesSection() {
  const toast = useToast();
  const st = themeStore.use((s) => s);
  const [newSource, setNewSource] = useState("");
  const fileRef = useRef<HTMLInputElement | null>(null);
  const loading = st.sources.some((s) => s.enabled && st.catalogs[s.id]?.status === "loading");

  const onImport = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 256 * 1024) {
      toast("扩展文件过大（上限 256 KB）", true);
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch (e) {
      toast(`读取文件失败：${e instanceof Error ? e.message : "无法读取本地文件"}`, true);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      toast("导入失败：文件内容不是有效的 JSON", true);
      return;
    }
    const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    const parsedKind = obj?.kind;
    if (parsedKind === "plugin") {
      const r = importPluginJson(text);
      if (r.ok) toast(`${r.replaced ? "已更新" : "已导入"}插件「${r.pack.nameZh}」`);
      else toast(`导入失败：${r.errors.slice(0, 3).join("；")}${r.errors.length > 3 ? ` 等 ${r.errors.length} 项` : ""}`, true);
      return;
    }
    if (parsedKind === "icon-theme") {
      const r = importFileIconThemeJson(text);
      if (r.ok) toast(`${r.replaced ? "已更新" : "已导入"}并启用图标主题「${r.pack.nameZh}」`);
      else toast(`导入失败：${r.errors.slice(0, 3).join("；")}${r.errors.length > 3 ? ` 等 ${r.errors.length} 项` : ""}`, true);
      return;
    }
    if (parsedKind === "agent-icon-theme") {
      const r = importAgentIconThemeJson(text);
      if (r.ok) toast(`${r.replaced ? "已更新" : "已导入"}并启用智能体图标主题「${r.pack.nameZh}」`);
      else toast(`导入失败：${r.errors.slice(0, 3).join("；")}${r.errors.length > 3 ? ` 等 ${r.errors.length} 项` : ""}`, true);
      return;
    }
    if (parsedKind !== undefined && parsedKind !== "theme") {
      toast(`导入失败：不支持的扩展类型「${String(parsedKind)}」`, true);
      return;
    }
    if (obj && "store" in obj && Array.isArray(obj.themes)) {
      toast("这是扩展源目录文件（extensions.json），请在上方「扩展源」添加其 HTTPS 地址", true);
      return;
    }
    const r = importThemeJson(text);
    if (r.ok) toast(`${r.replaced ? "已更新" : "已导入"}并启用主题「${r.pack.nameZh}」`);
    else toast(`导入失败：${r.errors.slice(0, 3).join("；")}${r.errors.length > 3 ? ` 等 ${r.errors.length} 项` : ""}`, true);
  };

  const exportActive = async () => {
    const text = exportThemeTemplate();
    const id = st.activeId;
    if (downloadText(`${id}.theme.json`, text)) toast(`已导出 ${id}.theme.json`);
    else if (await copyToClipboard(text)) toast("无法直接下载，已复制主题 JSON 到剪贴板");
    else toast("导出失败", true);
  };

  const exportActiveIconTheme = async () => {
    const id = fileIconThemeStore.get().activeId;
    const text = exportFileIconThemeTemplate(id);
    if (downloadText(`${id}.icon-theme.json`, text)) toast(`已导出 ${id}.icon-theme.json`);
    else if (await copyToClipboard(text)) toast("无法直接下载，已复制图标主题 JSON 到剪贴板");
    else toast("导出失败", true);
  };

  const exportActiveAgentIconTheme = async () => {
    const id = agentIconThemeStore.get().activeId;
    const text = exportAgentIconThemeTemplate(id);
    if (downloadText(`${id}.agent-icon-theme.json`, text)) toast(`已导出 ${id}.agent-icon-theme.json`);
    else if (await copyToClipboard(text)) toast("无法直接下载，已复制智能体图标主题 JSON 到剪贴板");
    else toast("导出失败", true);
  };

  return (
    <div className="ts-sources-stack">
      <div className="ts-section">
        <div className="ts-section-head">
          <Store size={14} />
          <span>扩展源</span>
          <span className="grow" />
          <PocketButton size="sm" variant="soft" disabled={loading} onClick={() => void refreshAllThemeSources()}>
            <RefreshCw size={13} />
            {loading ? "刷新中…" : "刷新"}
          </PocketButton>
        </div>
        {st.sources.map((src) => {
          const cat = st.catalogs[src.id];
          const themeCount = cat?.registry?.themes.length ?? 0;
          const iconCount = cat?.registry?.iconThemes?.length ?? 0;
          const pluginCount = cat?.registry?.plugins?.length ?? 0;
          const readyParts = [`${themeCount} 主题`];
          if (iconCount > 0) readyParts.push(`${iconCount} 图标`);
          if (pluginCount > 0) readyParts.push(`${pluginCount} 插件`);
          const status =
            cat?.status === "loading"
              ? "加载中"
              : cat?.status === "error"
                ? cat.error ?? "加载失败"
                : cat?.status === "ready"
                  ? readyParts.join(" · ")
                  : "未加载";
          return (
            <div key={src.id} className="ts-source">
              <Globe size={14} className="ts-source-ic" />
              <div className="ts-source-text">
                <div className="ts-source-name truncate">
                  {src.id === OFFICIAL_SOURCE_ID
                    ? "官方扩展源"
                    : cat?.registry?.store.nameZh || cat?.registry?.store.name || "自定义扩展源"}
                </div>
                <div className="ts-source-url mono faint truncate" title={src.url}>
                  {src.url}
                </div>
                <div className={`ts-source-status${cat?.status === "error" ? " is-error" : ""}`}>{status}</div>
              </div>
              <PocketIconButton size="sm" tooltip="刷新" disabled={!src.enabled || cat?.status === "loading"} onClick={() => void refreshThemeSource(src.id)}>
                <RefreshCw size={13} />
              </PocketIconButton>
              {src.official ? null : (
                <PocketIconButton size="sm" tooltip="删除" onClick={() => removeThemeSource(src.id)}>
                  <Trash2 size={13} />
                </PocketIconButton>
              )}
              <PocketSwitch
                checked={src.enabled}
                label={src.enabled ? "停用" : "启用"}
                onCheckedChange={(v) => {
                  toggleThemeSource(src.id, v);
                  if (v) void refreshThemeSource(src.id);
                }}
              />
            </div>
          );
        })}
        <form
          className="ts-add-source"
          onSubmit={(e) => {
            e.preventDefault();
            const r = addThemeSource(newSource);
            if (!r.ok) {
              toast(r.error, true);
              return;
            }
            setNewSource("");
            void refreshThemeSource(r.source.id);
          }}
        >
          <PocketInput mono value={newSource} placeholder="https://example.com/extensions.json" onChange={(e) => setNewSource(e.target.value)} spellCheck={false} />
          <PocketButton size="sm" variant="soft" type="submit" disabled={!newSource.trim()}>
            <Plus size={13} />
            添加
          </PocketButton>
        </form>
      </div>

      <div className="ts-section">
        <div className="ts-section-head">
          <FileJson size={14} />
          <span>本地导入</span>
        </div>
        <div className="ts-dev">
          <PocketButton size="sm" variant="soft" onClick={() => fileRef.current?.click()}>
            <Upload size={13} />
            导入 JSON
          </PocketButton>
          <PocketButton size="sm" variant="soft" onClick={() => void exportActive()}>
            <Download size={13} />
            导出当前主题
          </PocketButton>
          <PocketButton size="sm" variant="soft" onClick={() => void exportActiveIconTheme()}>
            <Download size={13} />
            导出当前图标主题
          </PocketButton>
          <PocketButton size="sm" variant="soft" onClick={() => void exportActiveAgentIconTheme()}>
            <Download size={13} />
            导出当前智能体图标主题
          </PocketButton>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            style={{ display: "none" }}
            onChange={(e) => {
              void onImport(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </div>
        <div className="ts-hint faint">
          <span className="mono truncate">{THEME_REPO_URL}</span>
          <PocketIconButton
            size="sm"
            tooltip="复制仓库地址"
            onClick={() => void copyToClipboard(THEME_REPO_URL).then((ok) => toast(ok ? "已复制" : "复制失败", !ok))}
          >
            <Copy size={13} />
          </PocketIconButton>
        </div>
      </div>
    </div>
  );
}

/** Theme gallery panel (used inside 扩展市场 and standalone theme views). */
export function ThemeStorePanel({
  hideActiveRow = false,
  hideToolbar = false,
  hideSources = false,
  externalQuery,
  externalFilter,
  maxItems,
}: {
  hideActiveRow?: boolean;
  hideToolbar?: boolean;
  hideSources?: boolean;
  externalQuery?: string;
  externalFilter?: ThemeFilter;
  maxItems?: number;
} = {}) {
  const toast = useToast();
  const st = themeStore.use((s) => s);
  const appTheme = settingsStore.use((s) => s.theme);
  const [filter, setFilter] = useState<ThemeFilter>("all");
  const [query, setQuery] = useState("");
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const busyRef = useRef<Set<string>>(new Set());

  const setCardBusy = (id: string, on: boolean) => {
    if (on) busyRef.current.add(id);
    else busyRef.current.delete(id);
    setBusyIds(new Set(busyRef.current));
  };

  useEffect(() => {
    if (isMockServer(settingsStore.get().server)) return;
    const anyLoaded = Object.values(themeStore.get().catalogs).some((c) => c.status !== "idle");
    if (!anyLoaded) void refreshAllThemeSources();
  }, []);

  const effFilter = externalFilter ?? filter;
  const effQuery = externalQuery ?? query;
  const localThemes = useMemo(() => availableThemes(st), [st]);
  const cards = useMemo(() => buildThemeGallery(effFilter, effQuery, st), [effFilter, effQuery, st]);
  const localIds = useMemo(() => new Set(localThemes.map((t) => t.pack.id)), [localThemes]);
  const loading = st.sources.some((s) => s.enabled && st.catalogs[s.id]?.status === "loading");

  const install = async (card: ThemeGalleryCard) => {
    if (!card.store || busyRef.current.has(card.id)) return;
    const src = themeStore.get().catalogs[card.store.sourceId]?.registry?.themes.find((t) => t.id === card.id);
    if (!src) return;
    const wasLocal = localIds.has(card.id);
    const wasActive = themeStore.get().activeId === card.id;
    setCardBusy(card.id, true);
    try {
      const pack = await installThemeFromStore(card.store.sourceId, src, {
        activate: !wasLocal || wasActive,
      });
      const nowActive = themeStore.get().activeId === pack.id;
      toast(
        wasLocal
          ? `已更新「${pack.nameZh}」`
          : nowActive
            ? `已安装并启用「${pack.nameZh}」`
            : `已安装「${pack.nameZh}」`,
      );
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setCardBusy(card.id, false);
    }
  };

  return (
    <div className="ts-panel" data-app-theme={appTheme}>
      {hideActiveRow ? null : <ActiveThemeRow />}

      {hideToolbar ? null : (
        <div className="ts-toolbar">
          <div className="ts-search">
            <Search size={14} />
            <PocketInput value={query} placeholder="搜索主题（如 Gruvbox、小猫、Tokyo）" onChange={(e) => setQuery(e.target.value)} spellCheck={false} />
          </div>
          <div className="segmented" role="radiogroup" aria-label="主题筛选">
            {(
              [
                ["all", "全部"],
                ["installed", "已安装"],
                ["store", "商店"],
              ] as const
            ).map(([v, label]) => (
              <button key={v} role="radio" aria-checked={filter === v} className={filter === v ? "active" : ""} onClick={() => setFilter(v)}>
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="mkt-gallery-grid" role="list">
        {cards.length === 0 ? (
          loading ? renderGallerySkeletonCards("theme") : <div className="ts-empty faint">无匹配主题</div>
        ) : null}
        {(typeof maxItems === "number" && !effQuery.trim() ? cards.slice(0, maxItems) : cards).map((card) => {
          const active = st.activeId === card.id;
          const local = localIds.has(card.id);
          const removable = local && card.source !== "builtin" && card.id !== DEFAULT_THEME_ID;
          const isBusy = busyIds.has(card.id);
          const badge = themeSourceBadge(card.source, local);
          const modeLabel = card.modes.length >= 2 ? "浅色 / 深色" : card.modes[0] === "light" ? "仅浅色" : "仅深色";
          const onPrimaryHit = () => {
            if (local) {
              if (!active) {
                setActiveTheme(card.id);
                toast(`已切换为「${card.nameZh}」`);
              }
            } else {
              void install(card);
            }
          };
          return (
            <article key={card.id} role="listitem" className={`mkt-card${active ? " is-installed" : ""}`} data-testid={`theme-card-${card.id}`}>
              <ThemeCoverArt
                preview={card.preview}
                modes={card.modes}
                defaultMode={card.defaultMode}
                badgeLabel={active ? "使用中" : null}
              />
              <div className="mkt-card-body">
                <div className="mkt-card-title-row">
                  <h4 className="mkt-card-title">
                    <button type="button" className="mkt-card-open-hit" disabled={isBusy} onClick={onPrimaryHit}>
                      {card.nameZh}
                    </button>
                  </h4>
                  {card.source !== "local" ? (
                    <BadgeCheck size={13.5} className="mkt-card-verified" aria-hidden="true" />
                  ) : null}
                </div>
                <div className="mkt-card-meta">
                  {badge.label} · {modeLabel}
                </div>
                <p className="mkt-card-desc" title={card.descriptionZh}>
                  {card.descriptionZh}
                </p>
                <div className="mkt-card-foot">
                  <span className="mkt-cat-chip">
                    <Palette size={11} aria-hidden="true" />
                    <span className="truncate">外观主题</span>
                  </span>
                  <div className="mkt-card-actions">
                    {local ? (
                      active ? (
                        <span className="mkt-card-state-tag">
                          <Check size={12} aria-hidden="true" />
                          <span>使用中</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="mkt-card-btn"
                          onClick={() => {
                            setActiveTheme(card.id);
                            toast(`已切换为「${card.nameZh}」`);
                          }}
                        >
                          启用
                        </button>
                      )
                    ) : (
                      <button type="button" className="mkt-card-btn" disabled={isBusy} onClick={() => void install(card)}>
                        {isBusy ? "安装中…" : "安装"}
                      </button>
                    )}
                    {local && card.store ? (
                      <button
                        type="button"
                        className="mkt-card-icon-btn"
                        title="更新主题"
                        aria-label={`更新「${card.nameZh}」`}
                        disabled={isBusy}
                        onClick={() => void install(card)}
                      >
                        <RefreshCw size={13} aria-hidden="true" />
                      </button>
                    ) : null}
                    {removable ? (
                      <button
                        type="button"
                        className="mkt-card-icon-btn is-danger"
                        title={`卸载「${card.nameZh}」`}
                        aria-label={`卸载「${card.nameZh}」`}
                        disabled={isBusy}
                        onClick={() => {
                          if (busyRef.current.has(card.id)) return;
                          uninstallTheme(card.id);
                          toast(`已卸载「${card.nameZh}」`);
                        }}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            </article>
          );
        })}
      </div>

      {hideSources ? null : <ExtensionSourcesSection />}
    </div>
  );
}
