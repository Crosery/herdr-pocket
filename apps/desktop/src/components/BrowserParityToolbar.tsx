import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Clock,
  Code2,
  Columns2,
  Copy,
  Crosshair,
  ExternalLink,
  FileText,
  Globe,
  LayoutGrid,
  MessageSquarePlus,
  Minus,
  Monitor,
  Moon,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCw,
  Search,
  Smartphone,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import {
  VIEWPORT_PRESETS,
  formatViewportSizeBadge,
  formatZoomBadge,
  isImeComposingEvent,
  type OmniboxSuggestion,
  type SiteColorScheme,
  type ViewportPreset,
} from "../lib/browserUx";
import { CookieImportButton, type CookieCdpTarget } from "./CookieImport";
import { PocketIconButton, PocketInput, fs } from "./PocketUI";
import "../styles/ai-browser.css";

export interface BrowserParityToolbarProps {
  address: string;
  zoom?: number;
  viewportPreset?: ViewportPreset | null;
  annotationCount?: number;
  engineLabel?: string;
  engineTitle?: string;
  engineTone?: "native" | "cef" | "ai" | "remote";
  grabActive?: boolean;
  annotateActive?: boolean;
  markupActive?: boolean;
  findOpen?: boolean;
  historyOpen?: boolean;
  moreOpen?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  navDisabled?: boolean;
  toolsDisabled?: boolean;
  loading?: boolean;
  currentHost?: string;
  cookieCdpTarget?: CookieCdpTarget;
  showCookieImport?: boolean;
  collapsedStages?: ReadonlySet<string>;
  addressPlaceholder?: string;
  addressAriaLabel?: string;
  addressClassName?: string;
  omniboxSuggestions?: readonly OmniboxSuggestion[];
  urlSuggestionsOpen?: boolean;
  omniboxActiveIdx?: number;
  onAddressFocus?: () => void;
  onAddressBlur?: () => void;
  onAddressChange: (value: string) => void;
  onSubmitAddress: (value: string) => void;
  onOmniboxActiveIdxChange?: (idx: number) => void;
  onSelectSuggestion?: (suggestion: OmniboxSuggestion) => void;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onStop?: () => void;
  onOpenHub?: () => void;
  onToggleGrab: () => void;
  onToggleAnnotate: () => void;
  onToggleMarkup: () => void;
  onToggleHistory: () => void;
  onToggleFind: () => void;
  onOpenDevTools: () => void;
  onResetZoom?: () => void;
  onResetViewport?: () => void;
  onSplitBeside?: () => void;
  onToggleMore: () => void;
  barRef?: RefObject<HTMLDivElement | null>;
  urlFormRef?: RefObject<HTMLFormElement | null>;
  historyBtnRef?: RefObject<HTMLButtonElement | null>;
  moreBtnRef?: RefObject<HTMLButtonElement | null>;
  leadingUrlSlot?: ReactNode;
  extraTrailSlot?: ReactNode;
  leadingActions?: ReactNode;
  extraActions?: ReactNode;
  className?: string;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

export function BrowserParityToolbar({
  address,
  zoom = 1,
  viewportPreset = null,
  annotationCount = 0,
  engineLabel,
  engineTitle,
  engineTone = "native",
  grabActive = false,
  annotateActive = false,
  markupActive = false,
  findOpen = false,
  historyOpen = false,
  moreOpen = false,
  canGoBack = true,
  canGoForward = true,
  navDisabled = false,
  toolsDisabled = false,
  loading = false,
  currentHost,
  cookieCdpTarget,
  showCookieImport = true,
  collapsedStages = EMPTY_SET,
  addressPlaceholder = "输入网址、本机文件路径，或搜索",
  addressAriaLabel = "浏览器地址栏",
  addressClassName,
  omniboxSuggestions = [],
  urlSuggestionsOpen = false,
  omniboxActiveIdx = 0,
  onAddressFocus,
  onAddressBlur,
  onAddressChange,
  onSubmitAddress,
  onOmniboxActiveIdxChange,
  onSelectSuggestion,
  onBack,
  onForward,
  onReload,
  onStop,
  onOpenHub,
  onToggleGrab,
  onToggleAnnotate,
  onToggleMarkup,
  onToggleHistory,
  onToggleFind,
  onOpenDevTools,
  onResetZoom,
  onResetViewport,
  onSplitBeside,
  onToggleMore,
  barRef,
  urlFormRef,
  historyBtnRef,
  moreBtnRef,
  leadingUrlSlot,
  extraTrailSlot,
  leadingActions,
  extraActions,
  className,
}: BrowserParityToolbarProps) {
  const showZoomBadge = Number.isFinite(zoom) && Math.abs(zoom - 1) > 0.005;
  const hasTrailingPills = Boolean(viewportPreset || showZoomBadge || engineLabel || extraTrailSlot);
  const engineClass =
    engineTone === "cef"
      ? "aib-engine-pill is-cef mono"
      : engineTone === "ai"
        ? "aib-engine-pill is-ai"
        : engineTone === "remote"
          ? "aib-engine-pill is-remote mono"
          : "bp-engine-pill";

  return (
    <div ref={barRef} className={className ? `bp-toolbar ${className}` : "bp-toolbar"}>
      <div className="bp-nav-group">
        {onOpenHub ? (
          <PocketIconButton
            size="sm"
            className="bp-icon-btn"
            tooltip="浏览器空间总览"
            aria-label="全局浏览器空间总览"
            onClick={onOpenHub}
          >
            <LayoutGrid size={14} />
          </PocketIconButton>
        ) : null}
        <PocketIconButton
          size="sm"
          className="bp-icon-btn"
          tooltip="后退"
          aria-label="后退"
          disabled={navDisabled || !canGoBack}
          onClick={onBack}
        >
          <ArrowLeft size={14} />
        </PocketIconButton>
        <PocketIconButton
          size="sm"
          className="bp-icon-btn"
          tooltip="前进"
          aria-label="前进"
          disabled={navDisabled || !canGoForward}
          onClick={onForward}
        >
          <ArrowRight size={14} />
        </PocketIconButton>
        <PocketIconButton
          size="sm"
          className="bp-icon-btn"
          tooltip={loading && onStop ? "停止加载" : "刷新页面"}
          aria-label={loading && onStop ? "停止" : "刷新"}
          disabled={navDisabled}
          onClick={() => {
            if (loading && onStop) onStop();
            else onReload();
          }}
        >
          {loading && onStop ? (
            <X size={14} />
          ) : (
            <RotateCw size={13.5} className={loading ? "pk-spin" : undefined} />
          )}
        </PocketIconButton>
      </div>

      <form
        ref={urlFormRef}
        className="bp-url-form"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmitAddress(address);
        }}
      >
        {leadingUrlSlot}
        <PocketInput
          mono
          className={`bp-url-input${hasTrailingPills ? " has-trail" : ""}${leadingUrlSlot ? " has-lead" : ""}${addressClassName ? ` ${addressClassName}` : ""}`}
          value={address}
          placeholder={addressPlaceholder}
          aria-label={addressAriaLabel}
          spellCheck={false}
          onFocus={onAddressFocus}
          onBlur={onAddressBlur}
          onChange={(e) => onAddressChange(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposingEvent(e)) return;
            if (!urlSuggestionsOpen || omniboxSuggestions.length === 0) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              onOmniboxActiveIdxChange?.((omniboxActiveIdx + 1) % omniboxSuggestions.length);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              onOmniboxActiveIdxChange?.(
                (omniboxActiveIdx - 1 + omniboxSuggestions.length) % omniboxSuggestions.length,
              );
            } else if (e.key === "Escape") {
              e.preventDefault();
              onAddressBlur?.();
            } else if (e.key === "Enter" && omniboxActiveIdx > 0) {
              const picked = omniboxSuggestions[omniboxActiveIdx];
              if (picked) {
                e.preventDefault();
                if (onSelectSuggestion) onSelectSuggestion(picked);
                else onSubmitAddress(picked.url);
              }
            }
          }}
        />
        {hasTrailingPills ? (
          <div className="bp-url-trail">
            {viewportPreset ? (
              <button
                type="button"
                className="bp-meta-pill mono"
                title="点击恢复默认自适应视口"
                onClick={onResetViewport}
              >
                {formatViewportSizeBadge(viewportPreset)}
              </button>
            ) : null}
            {showZoomBadge ? (
              <button
                type="button"
                className="bp-meta-pill mono"
                title="点击重置缩放至 100%"
                onClick={onResetZoom}
              >
                {formatZoomBadge(zoom)}
              </button>
            ) : null}
            {extraTrailSlot}
            {engineLabel ? (
              <span
                className={engineClass}
                title={engineTitle ?? "本机原生 WKWebView 渲染（原生高刷零回传 · 保留已登录态）"}
              >
                {engineLabel}
              </span>
            ) : null}
          </div>
        ) : null}

        {urlSuggestionsOpen && omniboxSuggestions.length > 0 ? (
          <div
            role="listbox"
            aria-label="地址栏建议"
            data-testid="browser-omnibox-suggestions"
            className="bp-omnibox-list"
          >
            {omniboxSuggestions.map((item, idx) => (
              <button
                key={`${item.kind}:${item.url}:${item.tabId ?? ""}`}
                type="button"
                role="option"
                aria-selected={idx === omniboxActiveIdx}
                className={`aib-menu-item${idx === omniboxActiveIdx ? " is-active" : ""}`}
                style={{
                  background: idx === omniboxActiveIdx ? "var(--accent-soft)" : undefined,
                }}
                onMouseDown={(e) => {
                  e.preventDefault();
                  if (onSelectSuggestion) onSelectSuggestion(item);
                  else onSubmitAddress(item.url);
                }}
              >
                <span className="aib-menu-icon is-page">
                  {item.kind === "search" ? (
                    <Search size={12} />
                  ) : item.kind === "history" ? (
                    <Clock size={12} />
                  ) : (
                    <Globe size={12} />
                  )}
                </span>
                <span className="aib-menu-label truncate">{item.title || item.url}</span>
                <span className="aib-menu-meta mono">
                  {item.kind === "open-tab"
                    ? "已打开"
                    : item.kind === "history"
                      ? "历史"
                      : item.kind === "search"
                        ? "搜索"
                        : "访问"}
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </form>

      <div className="bp-end-group">
        {leadingActions}

        <PocketIconButton
          size="sm"
          className="bp-icon-btn"
          active={findOpen}
          disabled={toolsDisabled}
          tooltip="页面内查找"
          aria-label="页面内查找"
          onClick={onToggleFind}
        >
          <Search size={14} />
        </PocketIconButton>

        {!collapsedStages.has("grab") ? (
          <PocketIconButton
            size="sm"
            className="bp-icon-btn"
            active={grabActive}
            disabled={toolsDisabled}
            tooltip="抓取页面元素上下文"
            aria-label="抓取页面元素上下文"
            onClick={onToggleGrab}
          >
            <Crosshair size={14} />
          </PocketIconButton>
        ) : null}

        {!collapsedStages.has("annotate") ? (
          <PocketIconButton
            size="sm"
            className="bp-icon-btn bp-annotate-btn"
            active={annotateActive}
            disabled={toolsDisabled}
            tooltip={
              annotationCount > 0 ? `页面批注（已有 ${annotationCount} 条）` : "添加设计批注"
            }
            aria-label="添加设计批注"
            onClick={onToggleAnnotate}
          >
            {annotationCount > 0 ? (
              <span className="bp-count-badge mono" data-testid="browser-annotate-count">
                {annotationCount}
              </span>
            ) : null}
            <MessageSquarePlus size={14} />
          </PocketIconButton>
        ) : null}

        {!collapsedStages.has("draw") ? (
          <PocketIconButton
            size="sm"
            className="bp-icon-btn"
            active={markupActive}
            disabled={!markupActive && toolsDisabled}
            tooltip={markupActive ? "退出截图涂鸦标注" : "截图涂鸦标注"}
            aria-label="截图涂鸦标注"
            onClick={onToggleMarkup}
          >
            <Pencil size={13.5} />
          </PocketIconButton>
        ) : null}

        <PocketIconButton
          ref={historyBtnRef}
          size="sm"
          className="bp-icon-btn"
          active={historyOpen}
          aria-label="浏览历史"
          aria-expanded={historyOpen}
          tooltip={historyOpen ? "关闭浏览历史" : "浏览历史"}
          onClick={onToggleHistory}
        >
          <Clock size={14} />
        </PocketIconButton>

        {!collapsedStages.has("devtools") ? (
          <PocketIconButton
            size="sm"
            className="bp-icon-btn"
            disabled={toolsDisabled}
            tooltip="开发者工具"
            aria-label="开发者工具"
            onClick={onOpenDevTools}
          >
            <Code2 size={14} />
          </PocketIconButton>
        ) : null}

        {extraActions}

        {showCookieImport && !collapsedStages.has("import") ? (
          <CookieImportButton compact currentHost={currentHost} cdpTarget={cookieCdpTarget} />
        ) : null}

        {onSplitBeside ? (
          <PocketIconButton
            size="sm"
            className="bp-icon-btn"
            tooltip="与 Agent 左右分屏对照"
            aria-label="与 Agent 左右分屏对照"
            onClick={onSplitBeside}
          >
            <Columns2 size={14} />
          </PocketIconButton>
        ) : null}

        <PocketIconButton
          ref={moreBtnRef}
          size="sm"
          className="bp-icon-btn"
          active={moreOpen}
          aria-label="更多浏览器操作"
          aria-haspopup="menu"
          aria-expanded={moreOpen}
          tooltip={moreOpen ? "关闭更多操作" : "更多操作"}
          onClick={onToggleMore}
        >
          <MoreHorizontal size={15} />
        </PocketIconButton>
      </div>
    </div>
  );
}

export interface BrowserParityMoreMenuProps {
  open: boolean;
  pos: { left: number; top: number } | null;
  menuRef: RefObject<HTMLDivElement | null>;
  disabled?: boolean;
  canCopyOrOpenUrl?: boolean;
  annotationCount: number;
  markupActive: boolean;
  zoom: number;
  viewportPresetId: string;
  activeViewportPreset: ViewportPreset | null;
  currentOrigin: string;
  activeSiteColorScheme: SiteColorScheme;
  externalLabel?: string;
  onClose: () => void;
  onAddSubTab?: () => void;
  onCopyUrl: () => void;
  onOpenFind: () => void;
  onOpenHistory: () => void;
  onToggleGrab: () => void;
  onToggleAnnotate: () => void;
  onToggleMarkup: () => void;
  onZoomChange: (dir: "in" | "out" | "reset") => void;
  onViewportPresetChange: (presetId: string) => void;
  onSiteColorSchemeChange: (scheme: SiteColorScheme) => void;
  onOpenDevTools: () => void;
  onCopyReproReport?: () => void;
  onSplitBeside?: () => void;
  onOpenExternal: () => void;
  onRequestDeleteSpace?: () => void;
  extraMenuItems?: ReactNode;
}

export function BrowserParityMoreMenu({
  open,
  pos,
  menuRef,
  disabled = false,
  canCopyOrOpenUrl = true,
  annotationCount,
  markupActive,
  zoom,
  viewportPresetId,
  activeViewportPreset,
  currentOrigin,
  activeSiteColorScheme,
  externalLabel = "在系统浏览器打开",
  onClose,
  onAddSubTab,
  onCopyUrl,
  onOpenFind,
  onOpenHistory,
  onToggleGrab,
  onToggleAnnotate,
  onToggleMarkup,
  onZoomChange,
  onViewportPresetChange,
  onSiteColorSchemeChange,
  onOpenDevTools,
  onCopyReproReport,
  onSplitBeside,
  onOpenExternal,
  onRequestDeleteSpace,
  extraMenuItems,
}: BrowserParityMoreMenuProps) {
  if (!open || !pos || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={menuRef}
      className="aib-more-menu"
      role="menu"
      aria-label="更多浏览器操作"
      data-testid="browser-parity-more-menu"
      style={{
        left: pos.left,
        top: pos.top,
        width: 248,
        maxHeight: "calc(100vh - 24px)",
        overflowY: "auto",
      }}
    >
      <div className="aib-menu-group-label">页面</div>
      {onAddSubTab ? (
        <button
          type="button"
          role="menuitem"
          className="aib-menu-item"
          onClick={() => {
            onClose();
            onAddSubTab();
          }}
        >
          <span className="aib-menu-icon is-page">
            <Plus size={13} />
          </span>
          <span className="aib-menu-label">新建子标签页</span>
        </button>
      ) : null}
      <button
        type="button"
        role="menuitem"
        className="aib-menu-item"
        disabled={!canCopyOrOpenUrl}
        onClick={() => {
          onClose();
          onCopyUrl();
        }}
      >
        <span className="aib-menu-icon is-page">
          <Copy size={13} />
        </span>
        <span className="aib-menu-label">复制当前网址</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="aib-menu-item"
        disabled={disabled}
        onClick={() => {
          onClose();
          onOpenFind();
        }}
      >
        <span className="aib-menu-icon is-page">
          <Search size={13} />
        </span>
        <span className="aib-menu-label">页面内查找</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="aib-menu-item"
        onClick={() => {
          onClose();
          onOpenHistory();
        }}
      >
        <span className="aib-menu-icon is-page">
          <Clock size={13} />
        </span>
        <span className="aib-menu-label">浏览历史</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="aib-menu-item"
        disabled={disabled}
        onClick={() => {
          onClose();
          onToggleGrab();
        }}
      >
        <span className="aib-menu-icon is-page">
          <Crosshair size={13} />
        </span>
        <span className="aib-menu-label">抓取页面元素</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="aib-menu-item"
        disabled={disabled}
        onClick={() => {
          onClose();
          onToggleAnnotate();
        }}
      >
        <span className="aib-menu-icon is-page">
          <MessageSquarePlus size={13} />
        </span>
        <span className="aib-menu-label">添加设计批注</span>
        {annotationCount > 0 ? <span className="aib-menu-meta mono">{annotationCount}</span> : null}
      </button>
      <button
        type="button"
        role="menuitem"
        className={`aib-menu-item${markupActive ? " is-active" : ""}`}
        disabled={!markupActive && disabled}
        onClick={() => {
          onClose();
          onToggleMarkup();
        }}
      >
        <span className="aib-menu-icon is-page">
          <Pencil size={13} />
        </span>
        <span className="aib-menu-label">截图涂鸦标注</span>
        {markupActive ? <Check size={13} className="aib-menu-check" /> : null}
      </button>

      <div className="aib-menu-sep" />
      <div className="aib-menu-group-label">视图与缩放</div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          padding: "4px 8px",
        }}
      >
        <span style={{ fontSize: fs(11.5), color: "var(--muted)" }}>缩放</span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <PocketIconButton size="sm" aria-label="缩小" disabled={disabled} onClick={() => onZoomChange("out")}>
            <Minus size={12} />
          </PocketIconButton>
          <button
            type="button"
            className="aib-menu-meta mono"
            style={{ cursor: "pointer", border: 0 }}
            title="重置缩放至 100%"
            disabled={disabled}
            onClick={() => onZoomChange("reset")}
          >
            {formatZoomBadge(zoom)}
          </button>
          <PocketIconButton size="sm" aria-label="放大" disabled={disabled} onClick={() => onZoomChange("in")}>
            <Plus size={12} />
          </PocketIconButton>
        </div>
      </div>

      <div style={{ padding: "4px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            fontSize: fs(11),
            color: "var(--muted)",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            {activeViewportPreset?.mobile ? <Smartphone size={11} /> : <Monitor size={11} />}
            <span>视口尺寸</span>
          </span>
          <span className="mono" style={{ fontSize: fs(10.5) }}>
            {activeViewportPreset ? formatViewportSizeBadge(activeViewportPreset) : "自适应"}
          </span>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
          <button
            type="button"
            className={`pk-btn ${viewportPresetId === "default" ? "primary" : "ghost"} sm`}
            style={{ height: 22, padding: "0 7px", fontSize: fs(10.5) }}
            onClick={() => onViewportPresetChange("default")}
          >
            自适应
          </button>
          {VIEWPORT_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              className={`pk-btn ${viewportPresetId === p.id ? "primary" : "ghost"} sm mono`}
              style={{ height: 22, padding: "0 6px", fontSize: fs(10) }}
              title={`${p.id} (${formatViewportSizeBadge(p)})`}
              onClick={() => onViewportPresetChange(p.id)}
            >
              {p.width}
            </button>
          ))}
        </div>
      </div>

      {currentOrigin ? (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
            padding: "4px 8px",
          }}
        >
          <span style={{ fontSize: fs(11.5), color: "var(--muted)" }}>站点外观</span>
          <div className="segmented" role="tablist" aria-label="站点配色模式">
            {(
              [
                { id: "match", label: "自动", icon: Monitor },
                { id: "light", label: "浅", icon: Sun },
                { id: "dark", label: "深", icon: Moon },
              ] as const
            ).map((opt) => {
              const Icon = opt.icon;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={activeSiteColorScheme === opt.id}
                  className={activeSiteColorScheme === opt.id ? "active" : undefined}
                  onClick={() => onSiteColorSchemeChange(opt.id)}
                >
                  <Icon size={11} />
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      <div className="aib-menu-sep" />
      <div className="aib-menu-group-label">窗口与调试</div>
      <button
        type="button"
        role="menuitem"
        className="aib-menu-item"
        disabled={disabled}
        onClick={() => {
          onClose();
          onOpenDevTools();
        }}
      >
        <span className="aib-menu-icon is-debug">
          <Code2 size={13} />
        </span>
        <span className="aib-menu-label">开发者工具</span>
      </button>
      {onCopyReproReport ? (
        <button
          type="button"
          role="menuitem"
          className="aib-menu-item"
          onClick={() => {
            onClose();
            onCopyReproReport();
          }}
        >
          <span className="aib-menu-icon is-debug">
            <FileText size={13} />
          </span>
          <span className="aib-menu-label">复制场景复现报告</span>
        </button>
      ) : null}
      {onSplitBeside ? (
        <button
          type="button"
          role="menuitem"
          className="aib-menu-item"
          onClick={() => {
            onClose();
            onSplitBeside();
          }}
        >
          <span className="aib-menu-icon is-window">
            <Columns2 size={13} />
          </span>
          <span className="aib-menu-label">与 Agent 分屏对照</span>
        </button>
      ) : null}
      <button
        type="button"
        role="menuitem"
        className="aib-menu-item"
        disabled={!canCopyOrOpenUrl}
        onClick={() => {
          onClose();
          onOpenExternal();
        }}
      >
        <span className="aib-menu-icon is-window">
          <ExternalLink size={13} />
        </span>
        <span className="aib-menu-label">{externalLabel}</span>
      </button>

      {extraMenuItems}

      {onRequestDeleteSpace ? (
        <>
          <div className="aib-menu-sep" />
          <button
            type="button"
            role="menuitem"
            className="aib-menu-item is-danger"
            onClick={() => {
              onClose();
              onRequestDeleteSpace();
            }}
          >
            <span className="aib-menu-icon is-danger">
              <Trash2 size={13} />
            </span>
            <span className="aib-menu-label">删除此浏览器空间</span>
          </button>
        </>
      ) : null}
    </div>,
    document.body,
  );
}
