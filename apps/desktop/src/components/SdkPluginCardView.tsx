import {
  BadgeCheck,
  Blocks,
  BookOpen,
  CalendarClock,
  ChevronRight,
  Database,
  FileText,
  Film,
  FolderSearch,
  GitFork,
  Globe,
  Image as ImageIcon,
  Languages,
  Layers,
  Rss,
  Smile,
  Sparkles,
  Terminal,
  Volume2,
  Webhook,
  Zap,
} from "lucide-react";
import {
  getOfficialAssistantPluginMeta, builtinCapabilityLabel,
  resolveAssistantPluginReadiness,
  type AssistantPluginId,
  type OfficialAssistantPluginCatalogEntry,
} from "@herdr-pocket/protocol";
import type { DesktopAssistantPluginMap } from "../lib/assistant";
import {
  resolvePluginAutoReuseState,
  type AssistantModelContextLike,
  type AssistantPluginConfigWithReuse,
} from "../lib/pluginZeroBurdenHelper";
import { PocketSwitch } from "./PocketUI";
import { PluginCoverArt } from "./PluginCoverArt";

export const SDK_ICON_MAP: Record<string, typeof Blocks> = {
  image: ImageIcon,
  film: Film,
  smile: Smile,
  "volume-2": Volume2,
  "git-fork": GitFork,
  "file-text": FileText,
  languages: Languages,
  rss: Rss,
  "calendar-clock": CalendarClock,
  terminal: Terminal,
  database: Database,
  globe: Globe,
  "folder-search": FolderSearch,
  "book-open": BookOpen,
  webhook: Webhook,
  blocks: Blocks,
};

export function galleryCategoryChipFor(entry: OfficialAssistantPluginCatalogEntry): {
  label: string;
  Icon: typeof Blocks;
} {
  if (entry.audience === "shared") return { label: "通用能力", Icon: Layers };
  switch (entry.group) {
    case "creative-media":
      return { label: "创意媒体", Icon: Sparkles };
    case "productivity-research":
      return { label: "效率工具", Icon: BookOpen };
    case "automation":
      return { label: "自动化", Icon: Zap };
    default:
      return { label: "小羊能力", Icon: Blocks };
  }
}

export function galleryActionLabelFor(enabled: boolean, readinessState: string): string {
  if (!enabled) return "查看与启用";
  if (readinessState === "needs_config") return "参数设置";
  return "管理";
}

export function readinessToneClass(tone: string): string {
  if (tone === "mint") return "is-mint";
  if (tone === "sky") return "is-sky";
  if (tone === "warn") return "is-warn";
  if (tone === "blush") return "is-blush";
  return "is-neutral";
}

export interface SdkPluginGalleryCardProps {
  entry: OfficialAssistantPluginCatalogEntry;
  plugins: DesktopAssistantPluginMap;
  savedCfg?: AssistantPluginConfigWithReuse;
  assistantContext?: AssistantModelContextLike | null;
  dirtySinceVerification?: boolean;
  showCategoryChip: boolean;
  onSelect: (entry: OfficialAssistantPluginCatalogEntry) => void;
  rowRef?: (node: HTMLElement | null) => void;
}

export function SdkPluginGalleryCard({
  entry,
  plugins,
  savedCfg,
  assistantContext,
  dirtySinceVerification = false,
  showCategoryChip,
  onSelect,
  rowRef,
}: SdkPluginGalleryCardProps) {
  const enabled = plugins[entry.id] === true;
  const readiness = resolveAssistantPluginReadiness(entry, enabled, savedCfg, plugins);
  const autoReuse = resolvePluginAutoReuseState({ ...(savedCfg ?? {}), assistantContext, dirtySinceVerification }, entry.configFields);
  const showCardReuse = (autoReuse.autoReusing || autoReuse.readinessState === "inheritable") && savedCfg?.health?.state !== "error";
  const statusLine = builtinCapabilityLabel(entry, readiness) || (showCardReuse ? autoReuse.badgeLabel : autoReuse.readinessLabel);
  const { label: catLabel, Icon: CatIcon } = galleryCategoryChipFor(entry);
  const actionLabel = galleryActionLabelFor(enabled, readiness.state);
  const coverBadge = enabled ? (readiness.state === "needs_config" ? "待设置" : "已启用") : null;
  const coverBadgeTone = readiness.state === "needs_config" ? "warn" : "active";
  const depLabels = (entry.requires ?? []).map(
    (depId) => `联动 ${getOfficialAssistantPluginMeta(depId)?.nameZh ?? depId}`,
  );
  const metaLine = depLabels.length > 0 ? `官方 · ${depLabels.join(" · ")}` : "官方";

  return (
    <article
      ref={rowRef}
      role="listitem"
      className={`mkt-card${enabled ? " is-installed" : ""}`}
      data-testid={`sdk-plugin-card-${entry.id}`}
      data-audience={entry.audience}
      data-plugin-id={entry.id}
    >
      <PluginCoverArt
        pluginId={entry.id}
        category={entry.category}
        badgeLabel={coverBadge}
        badgeTone={coverBadgeTone}
      />
      <div className="mkt-card-body">
        <div className="mkt-card-title-row">
          <h4 className="mkt-card-title">
            <button
              type="button"
              className="mkt-card-open-hit"
              data-card-trigger={`sdk:${entry.id}`}
              onClick={() => onSelect(entry)}
            >
              {entry.nameZh}
            </button>
          </h4>
          <BadgeCheck size={13.5} className="mkt-card-verified" aria-hidden="true" />
        </div>
        <div className="mkt-card-meta">{metaLine}</div>
        {statusLine ? (
          <div className="mkt-capability-status" data-testid={showCardReuse ? `sdk-plugin-auto-reuse-badge-${entry.id}` : undefined}>
            {statusLine}
          </div>
        ) : null}
        <p className="mkt-card-desc" title={entry.summaryZh}>
          {entry.summaryZh}
        </p>
        <div className="mkt-card-foot">
          {showCategoryChip ? (
            <span className="mkt-cat-chip">
              <CatIcon size={11} aria-hidden="true" />
              <span className="truncate">{catLabel}</span>
            </span>
          ) : null}
          <div className="mkt-card-actions">
            <button
              type="button"
              className="mkt-card-btn"
              data-testid={`sdk-plugin-params-btn-${entry.id}`}
              onClick={() => onSelect(entry)}
            >
              {actionLabel}
            </button>
          </div>
        </div>
      </div>
    </article>
  );
}

export interface SdkPluginMasterDetailRowProps {
  entry: OfficialAssistantPluginCatalogEntry;
  plugins: DesktopAssistantPluginMap;
  savedCfg?: AssistantPluginConfigWithReuse;
  assistantContext?: AssistantModelContextLike | null;
  dirtySinceVerification?: boolean;
  isActive: boolean;
  onSelect: (entry: OfficialAssistantPluginCatalogEntry) => void;
  rowRef?: (node: HTMLElement | null) => void;
}

export function SdkPluginMasterDetailRow({
  entry,
  plugins,
  savedCfg,
  assistantContext,
  dirtySinceVerification = false,
  isActive,
  onSelect,
  rowRef,
}: SdkPluginMasterDetailRowProps) {
  const Icon = SDK_ICON_MAP[entry.icon] ?? Blocks;
  const enabled = plugins[entry.id] === true;
  const readiness = resolveAssistantPluginReadiness(entry, enabled, savedCfg, plugins);
  const autoReuse = resolvePluginAutoReuseState({ ...(savedCfg ?? {}), assistantContext, dirtySinceVerification }, entry.configFields);
  const showRowReuse = (autoReuse.autoReusing || autoReuse.readinessState === "inheritable") && savedCfg?.health?.state !== "error";
  const depText = (entry.requires ?? [])
    .map((depId) => `联动 ${getOfficialAssistantPluginMeta(depId)?.nameZh ?? depId}`)
    .filter((depLabel) => !entry.summaryZh.includes(depLabel))
    .join(" · ");

  return (
    <div
      ref={rowRef}
      role="option"
      aria-selected={isActive}
      className={`sdk-md-row${isActive ? " is-selected" : ""}`}
      data-testid={`sdk-plugin-card-${entry.id}`}
      data-audience={entry.audience}
    >
      <button
        type="button"
        className="sdk-md-row-trigger"
        data-testid={`sdk-plugin-params-btn-${entry.id}`}
        onClick={() => onSelect(entry)}
      >
        <span
          className={`sdk-plugin-icon-box is-sm${entry.audience === "shared" ? " is-shared" : " is-assistant"}`}
          aria-hidden="true"
        >
          <Icon size={15} />
        </span>
        <span className="sdk-md-row-body">
          <span className="sdk-md-row-line1">
            <span className="sdk-md-row-name">{entry.nameZh}</span>
            <span className={`sdk-status-word ${readinessToneClass(readiness.tone)}`}>{readiness.label}</span>
          </span>
          <span className="sdk-md-row-sub">
            {showRowReuse ? `${autoReuse.badgeLabel} · ` : ""}
            {depText ? `${depText} · ${entry.summaryZh}` : entry.summaryZh}
          </span>
        </span>
        <ChevronRight size={14} className="sdk-row-chevron" aria-hidden="true" />
      </button>
    </div>
  );
}

export interface SdkPluginCatalogRowProps {
  entry: OfficialAssistantPluginCatalogEntry;
  plugins: DesktopAssistantPluginMap;
  savedCfg?: AssistantPluginConfigWithReuse;
  assistantContext?: AssistantModelContextLike | null;
  dirtySinceVerification?: boolean;
  isSelected: boolean;
  serverConnected: boolean;
  savingKey: string | null;
  onSelect: (entry: OfficialAssistantPluginCatalogEntry) => void;
  onTogglePlugin: (id: AssistantPluginId, next: boolean) => Promise<void> | void;
  rowRef?: (node: HTMLElement | null) => void;
}

export function SdkPluginCatalogRow({
  entry,
  plugins,
  savedCfg,
  assistantContext,
  dirtySinceVerification = false,
  isSelected,
  serverConnected,
  savingKey,
  onSelect,
  onTogglePlugin,
  rowRef,
}: SdkPluginCatalogRowProps) {
  const Icon = SDK_ICON_MAP[entry.icon] ?? Blocks;
  const enabled = plugins[entry.id] === true;
  const readiness = resolveAssistantPluginReadiness(entry, enabled, savedCfg, plugins);
  const autoReuse = resolvePluginAutoReuseState({ ...(savedCfg ?? {}), assistantContext, dirtySinceVerification }, entry.configFields);
  const showCatalogReuse = (autoReuse.autoReusing || autoReuse.readinessState === "inheritable") && savedCfg?.health?.state !== "error";
  const depNames = (entry.requires ?? [])
    .map((depId) => `联动 ${getOfficialAssistantPluginMeta(depId)?.nameZh ?? depId}`)
    .filter((depLabel) => !entry.summaryZh.includes(depLabel));

  return (
    <article
      ref={rowRef}
      className={`sdk-catalog-row${enabled ? " is-enabled" : ""}${isSelected ? " is-selected" : ""}`}
      data-testid={`sdk-plugin-card-${entry.id}`}
      data-audience={entry.audience}
    >
      <button
        type="button"
        className="sdk-catalog-row-main"
        data-testid={`sdk-plugin-params-btn-${entry.id}`}
        onClick={() => onSelect(entry)}
      >
        <span
          className={`sdk-plugin-icon-box${entry.audience === "shared" ? " is-shared" : " is-assistant"}`}
          aria-hidden="true"
        >
          <Icon size={16} />
        </span>
        <span className="sdk-catalog-row-copy">
          <span className="sdk-catalog-row-line1">
            <span className="sdk-plugin-name">{entry.nameZh}</span>
            <span className={`sdk-status-word ${readinessToneClass(readiness.tone)}`}>{readiness.label}</span>
            {showCatalogReuse ? (
              <span className="sdk-status-word is-ready" data-testid={`sdk-plugin-auto-reuse-badge-${entry.id}`}>
                · {autoReuse.badgeLabel}
              </span>
            ) : null}
            {depNames.length > 0 ? <span className="sdk-dep-inline">· {depNames.join(" · ")}</span> : null}
          </span>
          <span className="sdk-catalog-row-sub">{entry.summaryZh}</span>
        </span>
      </button>

      <div className="sdk-catalog-row-trail">
        <PocketSwitch
          checked={enabled}
          disabled={!serverConnected || savingKey === entry.id}
          label={entry.nameZh}
          data-testid={`sdk-plugin-switch-${entry.id}`}
          onCheckedChange={(v) => void onTogglePlugin(entry.id, v)}
        />
        <button
          type="button"
          className="sdk-row-open-btn"
          aria-label={`打开 ${entry.nameZh} 详情与参数设置`}
          onClick={() => onSelect(entry)}
        >
          <ChevronRight size={15} aria-hidden="true" />
        </button>
      </div>
    </article>
  );
}
