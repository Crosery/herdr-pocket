import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Activity, ArrowUpCircle, Check, ChevronDown, ChevronUp, Cloud, Copy, Cpu, Laptop, Monitor, Plus, QrCode, Radio, RefreshCw, Server, Smartphone, Trash2, Upload, Wifi, X, Zap } from "lucide-react";
import { configKeySpec, type Device } from "@herdr-pocket/protocol";
import { createRestoreSettings, restoreCopy, restoreRequest } from "@herdr-pocket/protocol";
import { VendorIcon } from "../../components/MascotAndVendor";
import { HostMetricsDetailPanel, HostMetricsSummaryStrip, useHostMetricsPoller, type HostMetricsEntry } from "../../components/HostMetricsPanel";
import { PortalViewerModal } from "../../components/PortalViewerModal";
import { PocketBadge, PocketButton, PocketInput, PocketSelect, PocketSwitch, useToast } from "../../components/PocketUI";
import { OfficialServerLoginCard } from "../../components/OfficialServerLoginCard";
import { LocalHostDeps } from "../../components/LocalHostDeps";
import { HrpCliSection } from "../../components/HrpCliSection";
import { ActiveAgentIconThemeRow, ActiveFileIconThemeRow, ActiveThemeRow } from "../../components/ThemeStorePanel";
import { StatusIndicatorGlyph, StatusIndicatorSkinPicker } from "../../components/StatusIndicator";
import { CompactTraceStyleControl } from "../../components/CompactTraceViewport";
import { COMPACT_TRACE_STYLE_OPTIONS, useCompactTraceStyle } from "../../lib/compactTraceMode";
import { PermissionCards, prettyHotkey } from "../../components/VoiceInput";
import { serverLabel } from "../../components/Sidebar";
import { appVersion, copyToClipboard, detectPlatform } from "../../lib/bridge";
import { partitionDevices, type ClassifiedDevice } from "../../lib/deviceRole";
import { buildDirectRemoteDesktopOpenParams } from "../../lib/hostMetricsFormat";
import { openPortalSurface } from "../../lib/portalClient";
import {
  buildTerminalFontFamily,
  buildUiFontFamily,
  detectInstalledUiFonts,
  ensureTerminalFontLoaded,
  ensureUiFontLoaded,
  useLocalHostDeviceId,
  useTerminalFontCatalog,
} from "../../lib/fonts";
import { native, type LogFolderInfo, type Permissions } from "../../lib/native";
import { setConfig, useClientConfig } from "../../lib/config";
import { isMockServer } from "../../lib/mock";
import { classifyLatency, describeHostTransport, isOlderVersion, summarizeDirectError } from "../../lib/networkMeta";
import {
  dismissHostUpgrade,
  hostUpgradeStore,
  isHostUpgradeActive,
  startHostdUpgrade,
  type HostUpgradeEntry,
} from "../../lib/hostUpgrade";
import { ensureDirectLinkNow, measureHostRtt, measureRelayRtt, pingRelay, refreshHostSpaces, rpcCall } from "../../lib/relay";
import {
  liveStore,
  relTime,
  settingsStore,
  updateSettings,
  type DirectHostMeta,
  type SidebarAgentGrouping,
  type SidebarStyleScheme,
} from "../../lib/store";
import { classifyServerMode, SidebarDeviceChip, SplitMatrixGlyph } from "../../shell/ShellSidebar";
import type { AgentTopologyPlacement } from "../../shell/sidebarTopology";
import { IS_MAC, SHORTCUTS, keyChips } from "../../shell/shortcuts";
import { openSettingsFrame } from "../../shell/shellStore";
import { RemoveDeviceDialog } from "../DevicesView";
import { ConfigSwitch, PaneTitle, SetHeading, SetRow } from "./rows";
import { H5IdentityLockSection, H5LayoutModeRow, SignOutBlock, StartupRows, ThemeRow, linkLabel, useHostdStatus } from "./Panes";
import { LookGraduatedControls } from "./LookGraduatedControls";
import { MachinesGraduatedSection } from "./MachinesGraduatedSection";

/** Key chips for one combo: ["⌘", "P"] or ["Ctrl", "P"]. */
function Keys({ keys }: { keys: string[] }) {
  return (
    <span className="sf-keys">
      {keyChips(keys).map((k, i) => (
        <kbd key={i} className="sf-kbd">
          {k}
        </kbd>
      ))}
    </span>
  );
}

/** − 110% + for general.textScale, in steps of 10 within the key's range (also used by the welcome). */
export function TextScaleStepper({ className = "sf-stepper" }: { className?: string }) {
  const toast = useToast();
  const value = useClientConfig().general.textScale;
  const spec = configKeySpec("general.textScale");
  const min = spec?.min ?? 80;
  const max = spec?.max ?? 160;
  const set = (v: number) => {
    const next = Math.min(max, Math.max(min, v));
    if (next !== value) void setConfig("general.textScale", next).catch((e: Error) => toast(e.message, true));
  };
  return (
    <div className={className} role="group" aria-label="文字大小">
      <button aria-label="缩小文字" disabled={value <= min} onClick={() => set(Math.ceil(value / 10) * 10 - 10)}>
        −
      </button>
      <output className="num" aria-live="polite">
        {value}%
      </output>
      <button aria-label="放大文字" disabled={value >= max} onClick={() => set(Math.floor(value / 10) * 10 + 10)}>
        +
      </button>
    </div>
  );
}

function TextScaleRow() {
  return (
    <SetRow title="文字大小" about="仅影响本机桌面端">
      <TextScaleStepper />
    </SetRow>
  );
}

const CHAT_DISPLAY_OPTIONS = [
  { value: "compact", label: "精简", note: "思考与工具折叠为单行" },
  { value: "standard", label: "标准", note: "思考独立显示，工具自动归组" },
  { value: "expanded", label: "全展示", note: "思考与工具默认展开" },
] as const;

export function ChatDisplayModeControl({ className = "segmented" }: { className?: string }) {
  const toast = useToast();
  const mode = useClientConfig().general.chatDisplayMode;
  return (
    <div className={className} role="radiogroup" aria-label="对话展示模式">
      {CHAT_DISPLAY_OPTIONS.map((o) => {
        const active = mode === o.value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            title={o.note}
            className={active ? (className === "wf-seg" ? "on" : "active") : ""}
            onClick={() => void setConfig("general.chatDisplayMode", o.value).catch((e: Error) => toast(e.message, true))}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function ChatDisplayModeRow() {
  const mode = useClientConfig().general.chatDisplayMode;
  const about = CHAT_DISPLAY_OPTIONS.find((o) => o.value === mode)?.note ?? "控制思考与工具展示密度";
  return (
    <SetRow title="对话展示模式" about={about}>
      <ChatDisplayModeControl />
    </SetRow>
  );
}

export function CompactTraceStyleRow() {
  const style = useCompactTraceStyle();
  const about = COMPACT_TRACE_STYLE_OPTIONS.find((o) => o.value === style)?.note ?? "切换执行流展示风格";
  return (
    <SetRow title="执行流样式" about={about}>
      <CompactTraceStyleControl />
    </SetRow>
  );
}

const PORTAL_DISPLAY_OPTIONS = [
  { value: "collapsed", label: "默认收起", note: "仅在右上角保留精简胶囊，不遮挡代码与对话文字" },
  { value: "fan", label: "叠牌露头", note: "像扑克牌一样 1、2、3、4 错位露出标题栏并可切换" },
  { value: "tile", label: "平铺展开", note: "多窗口在右上角两列平铺并排预览，互不遮挡" },
  { value: "cascade", label: "纵向叠列", note: "最多 3 个窗口纵向顺排实时预览" },
] as const;

export function PortalDisplayModeControl({ className = "segmented" }: { className?: string }) {
  const toast = useToast();
  const mode = useClientConfig().general.portalDisplayMode;
  return (
    <div className={className} role="radiogroup" aria-label="跨端小窗默认显示">
      {PORTAL_DISPLAY_OPTIONS.map((o) => {
        const active = mode === o.value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            title={o.note}
            className={active ? (className === "wf-seg" ? "on" : "active") : ""}
            onClick={() => void setConfig("general.portalDisplayMode", o.value).catch((e: Error) => toast(e.message, true))}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function PortalDisplayModeRow() {
  const mode = useClientConfig().general.portalDisplayMode;
  const about = PORTAL_DISPLAY_OPTIONS.find((o) => o.value === mode)?.note ?? "控制跨端小窗弹出时的默认展示形态";
  return (
    <SetRow title="跨端小窗默认显示" about={about}>
      <PortalDisplayModeControl />
    </SetRow>
  );
}

const CANDIDATE_MONO_FONTS = [
  "SF Mono", "Menlo", "Monaco", "JetBrains Mono", "JetBrainsMono Nerd Font",
  "Fira Code", "FiraCode Nerd Font", "Cascadia Mono", "Cascadia Code", "Maple Mono",
  "Maple Mono NF CN", "Sarasa Mono SC", "Source Code Pro", "IBM Plex Mono", "Iosevka",
  "MesloLGS NF", "Hack", "Consolas", "Ubuntu Mono",
];

let cachedInstalledFonts: string[] | null = null;

function detectInstalledMonoFonts(): string[] {
  if (cachedInstalledFonts) return cachedInstalledFonts;
  if (typeof document === "undefined") return [];
  try {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return [];
    const sample = "mmmmmmmmmmlli12345汉字测试";
    ctx.font = "48px monospace";
    const baseMono = ctx.measureText(sample).width;
    ctx.font = "48px sans-serif";
    const baseSans = ctx.measureText(sample).width;
    const found: string[] = [];
    for (const font of CANDIDATE_MONO_FONTS) {
      const q = JSON.stringify(font);
      ctx.font = `48px ${q}, monospace`;
      const wMono = ctx.measureText(sample).width;
      ctx.font = `48px ${q}, sans-serif`;
      const wSans = ctx.measureText(sample).width;
      if (wMono !== baseMono || wSans !== baseSans) found.push(font);
    }
    cachedInstalledFonts = found;
    return found;
  } catch {
    return [];
  }
}

function ConfigIntStepper({
  k,
  label,
  step,
  unit = "",
}: {
  k: string;
  label: string;
  step: number;
  unit?: string;
}) {
  const toast = useToast();
  const cfg = useClientConfig();
  const spec = configKeySpec(k);
  const min = spec?.min ?? 0;
  const max = spec?.max ?? 9999;
  const val = Number((cfg.terminal as Record<string, unknown>)[k.split(".")[1]!] ?? spec?.default ?? min);
  const apply = (next: number) => {
    const clamped = Math.min(max, Math.max(min, next));
    if (clamped !== val) void setConfig(k, clamped).catch((e: Error) => toast(e.message, true));
  };
  return (
    <div className="sf-stepper" role="group" aria-label={label}>
      <button aria-label={`减小${label}`} disabled={val <= min} onClick={() => apply(val - step)}>
        −
      </button>
      <output className="num" aria-live="polite">
        {val}
        {unit}
      </output>
      <button aria-label={`增大${label}`} disabled={val >= max} onClick={() => apply(val + step)}>
        +
      </button>
    </div>
  );
}

const CUSTOM_FONT_VALUE = "__custom__";

function FontFamilyPicker({
  title,
  about,
  ariaLabel,
  customAriaLabel,
  defaultLabel,
  value,
  installed,
  loadFont,
  onSave,
}: {
  title: string;
  about: string;
  ariaLabel: string;
  customAriaLabel: string;
  defaultLabel: string;
  value: string;
  installed: string[];
  loadFont: (family: string) => Promise<boolean>;
  onSave: (next: string) => void;
}) {
  const isUnlistedCustom = useMemo(
    () => Boolean(value) && !installed.some((f) => f.toLowerCase() === value.toLowerCase()),
    [installed, value],
  );
  const [customMode, setCustomMode] = useState(false);
  const [draft, setDraft] = useState(value);
  const [missing, setMissing] = useState(false);
  const customInputRef = useRef<HTMLInputElement | null>(null);
  const focusCustomOnCloseRef = useRef(false);
  const skipBlurCommitRef = useRef(false);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  useEffect(() => {
    if (!customMode) return;
    const t = window.setTimeout(() => customInputRef.current?.focus(), 20);
    return () => window.clearTimeout(t);
  }, [customMode]);

  useEffect(() => {
    let cancelled = false;
    void loadFont(value).then((loaded) => {
      if (cancelled) return;
      setMissing(Boolean(native.available() && value.trim() && !loaded));
    });
    return () => {
      cancelled = true;
    };
  }, [loadFont, value]);

  const commitFont = (nextRaw: string) => {
    const next = nextRaw.trim();
    const matchedInstalled = installed.some((f) => f.toLowerCase() === next.toLowerCase());
    if (!next || matchedInstalled) setCustomMode(false);
    if (next === value) return;
    void loadFont(next).then((loaded) => {
      setMissing(Boolean(native.available() && next && !loaded));
    });
    onSave(next);
  };

  const showCustomInput = customMode || isUnlistedCustom;
  const selectValue = showCustomInput ? CUSTOM_FONT_VALUE : value;

  const options = useMemo(
    () => [
      { value: "", label: defaultLabel },
      ...installed.map((f) => ({ value: f, label: f })),
      { value: CUSTOM_FONT_VALUE, label: "自定义字体…" },
    ],
    [defaultLabel, installed],
  );

  return (
    <SetRow title={title} about={missing ? `未找到“${value}”，已回退默认栈` : about}>
      <div className="sf-term-font-ctrl">
        <PocketSelect
          ariaLabel={ariaLabel}
          value={selectValue}
          options={options}
          onCloseAutoFocus={(e) => {
            if (!focusCustomOnCloseRef.current) return;
            focusCustomOnCloseRef.current = false;
            e.preventDefault();
            window.setTimeout(() => customInputRef.current?.focus(), 20);
          }}
          onValueChange={(v) => {
            if (v === CUSTOM_FONT_VALUE) {
              focusCustomOnCloseRef.current = true;
              setCustomMode(true);
              return;
            }
            focusCustomOnCloseRef.current = false;
            setCustomMode(false);
            setDraft(v);
            commitFont(v);
          }}
        />
        {showCustomInput ? (
          <input
            ref={customInputRef}
            className="pk-input"
            data-escape-local="true"
            value={draft}
            placeholder="输入字体名，回车生效"
            aria-label={customAriaLabel}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => {
              if (skipBlurCommitRef.current) {
                skipBlurCommitRef.current = false;
                return;
              }
              commitFont(draft);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitFont(draft);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                e.nativeEvent.stopImmediatePropagation?.();
                skipBlurCommitRef.current = true;
                setDraft(value);
                if (!isUnlistedCustom) setCustomMode(false);
                customInputRef.current?.blur();
              }
            }}
          />
        ) : null}
      </div>
    </SetRow>
  );
}

export function UiFontSettingsSection() {
  const toast = useToast();
  const fontFamily = useClientConfig().general.fontFamily;
  const catalog = useTerminalFontCatalog();
  // Only probe canvas metrics when the native catalog lacks this family list.
  const installed = useMemo(
    () => catalog?.uiFamilies?.length ? catalog.uiFamilies : detectInstalledUiFonts(),
    [catalog?.uiFamilies],
  );
  const [previewTick, setPreviewTick] = useState(0);
  const loadUiFont = useCallback(async (fam: string) => {
    const ok = await ensureUiFontLoaded(fam);
    if (ok) setPreviewTick((t) => t + 1);
    return ok;
  }, []);
  const previewFamily = useMemo(() => {
    void previewTick;
    return buildUiFontFamily(fontFamily);
  }, [fontFamily, previewTick]);

  return (
    <>
      <FontFamilyPicker
        title="界面字体"
        about="全局作用于侧栏、对话与面板"
        ariaLabel="界面字体"
        customAriaLabel="自定义界面字体"
        defaultLabel="默认（Nunito + 系统界面字体）"
        value={fontFamily}
        installed={installed}
        loadFont={loadUiFont}
        onSave={(next) => {
          void setConfig("general.fontFamily", next).catch((e: Error) => toast(e.message, true));
        }}
      />
      <div className="sf-ui-preview" style={{ fontFamily: previewFamily }}>
        Atmamis · 空间、对话与面板全局字体预览 0123 ABC
      </div>
    </>
  );
}

export function TerminalSettingsSection() {
  const toast = useToast();
  const term = useClientConfig().terminal;
  const catalog = useTerminalFontCatalog();
  const installed = useMemo(
    () => catalog?.families?.length ? catalog.families : detectInstalledMonoFonts(),
    [catalog?.families],
  );
  const [previewTick, setPreviewTick] = useState(0);
  const loadTermFont = useCallback(
    async (fam: string) => {
      const ok = await ensureTerminalFontLoaded(fam, term.fontWeight >= 600);
      if (ok) setPreviewTick((t) => t + 1);
      return ok;
    },
    [term.fontWeight],
  );

  const previewFamily = useMemo(() => {
    void previewTick;
    return buildTerminalFontFamily(term.fontFamily, catalog);
  }, [catalog, previewTick, term.fontFamily]);

  const fontAbout = catalog?.herdrFont
    ? `默认跟随 Herdr（${catalog.herdrFont}）`
    : "自动读取本机等宽与 Nerd Font";

  return (
    <>
      <SetHeading>终端</SetHeading>
      <FontFamilyPicker
        title="终端字体"
        about={fontAbout}
        ariaLabel="终端字体"
        customAriaLabel="自定义终端字体"
        defaultLabel={catalog?.herdrFont ? `默认（${catalog.herdrFont}）` : "默认等宽字体"}
        value={term.fontFamily}
        installed={installed}
        loadFont={loadTermFont}
        onSave={(next) => {
          void setConfig("terminal.fontFamily", next).catch((e: Error) => toast(e.message, true));
        }}
      />
      <div
        className="sf-term-preview"
        style={{
          fontFamily: previewFamily,
          fontSize: `${term.fontSize}px`,
          lineHeight: term.lineHeight / 100,
          fontWeight: term.fontWeight,
        }}
      >
        {catalog?.symbolsFont || /nf|nerd/i.test(term.fontFamily || catalog?.herdrFont || "")
          ? "~/work/app \ue0a0 main $ pnpm dev · 中文对齐 0123 [] () => {}"
          : "~/work/app $ pnpm dev · 中文对齐 0123 [] () => {}"}
      </div>
      <SetRow title="终端字号">
        <ConfigIntStepper k="terminal.fontSize" label="终端字号" step={1} unit="px" />
      </SetRow>
      <SetRow title="终端行高">
        <ConfigIntStepper k="terminal.lineHeight" label="终端行高" step={5} unit="%" />
      </SetRow>
      <SetRow title="终端字重">
        <ConfigIntStepper k="terminal.fontWeight" label="终端字重" step={100} />
      </SetRow>
      <ConfigSwitch k="terminal.cursorBlink" />
      <ConfigSwitch
        k="terminal.autoSwitchToChat"
        about="仅在前台普通终端新启动 Agent 且对话就绪后单次自动切入对话视图；不会覆盖手动切回终端，也不会跨设备广播（默认关闭）"
      />
    </>
  );
}

const SIDEBAR_GROUPING_OPTIONS: Array<{ value: SidebarAgentGrouping; label: string; note: string }> = [
  { value: "status", label: "按运行状态", note: "需要你 / 进行中 / 已完成" },
  { value: "space", label: "按所属空间", note: "按项目 Space 与同窗分屏聚合" },
  { value: "recent", label: "按最近活跃", note: "最近交互过的 Agent 排在前面" },
];

const SIDEBAR_SCHEME_OPTIONS: Array<{ value: SidebarStyleScheme; label: string; tag: string; note: string }> = [
  {
    value: "c",
    label: "方案 A（默认）",
    tag: "微缩分屏图",
    note: "左侧固定电脑小标，右侧用微缩窗口分屏小格直观标明所在格位",
  },
  {
    value: "b",
    label: "方案 B",
    tag: "按电脑分栏",
    note: "状态组内先按电脑划分小标题，整条副行全宽留给空间与页面位置",
  },
  {
    value: "a",
    label: "方案 C",
    tag: "同窗聚合卡",
    note: "同空间自动聚拢，同窗分屏收纳进柔和圆角卡，左侧固定电脑小标",
  },
];

const PREVIEW_PLACEMENTS: Record<string, AgentTopologyPlacement> = {
  split1: {
    agentKey: "p1",
    tabId: "t-split",
    paneId: "pane-1",
    spaceKey: "local\0前端工程",
    spaceName: "前端工程",
    spaceColor: "ansi4",
    pageNumber: 1,
    pageTotal: 4,
    paneIndex: 1,
    paneCount: 2,
    isSplit: true,
    isBackground: false,
    isActiveTab: true,
    isFocusedPane: true,
    siblingAgentKeys: ["p2"],
  },
  split2: {
    agentKey: "p2",
    tabId: "t-split",
    paneId: "pane-2",
    spaceKey: "local\0前端工程",
    spaceName: "前端工程",
    spaceColor: "ansi4",
    pageNumber: 1,
    pageTotal: 4,
    paneIndex: 2,
    paneCount: 2,
    isSplit: true,
    isBackground: false,
    isActiveTab: true,
    isFocusedPane: false,
    siblingAgentKeys: ["p1"],
  },
  singleLocal: {
    agentKey: "p3",
    tabId: "t-tan",
    paneId: "pane-tan",
    spaceKey: "local\0弹唱",
    spaceName: "弹唱",
    spaceColor: "ansi5",
    pageNumber: 3,
    pageTotal: 4,
    paneIndex: 1,
    paneCount: 1,
    isSplit: false,
    isBackground: false,
    isActiveTab: false,
    isFocusedPane: false,
    siblingAgentKeys: [],
  },
  singleRemote: {
    agentKey: "p4",
    tabId: "t-remote",
    paneId: "pane-remote",
    spaceKey: "remote\0测试",
    spaceName: "测试",
    spaceColor: "ansi6",
    pageNumber: 2,
    pageTotal: 3,
    paneIndex: 1,
    paneCount: 1,
    isSplit: false,
    isBackground: false,
    isActiveTab: false,
    isFocusedPane: false,
    siblingAgentKeys: [],
  },
};

function PreviewAgentLine({
  harness,
  title,
  age,
  selected,
  running,
  device,
  spaceName,
  spaceColor: _spaceColor,
  subOverride,
  placement,
  scheme,
}: {
  harness: string;
  title: string;
  age: string;
  selected?: boolean;
  running?: boolean;
  device?: { label: string; fullLabel: string; isLocal: boolean } | null;
  spaceName?: string;
  spaceColor?: string;
  subOverride?: string;
  placement: AgentTopologyPlacement;
  scheme: SidebarStyleScheme;
}) {
  const glyph = scheme === "c" ? <SplitMatrixGlyph placement={placement} /> : null;
  const badge =
    scheme !== "c" && !subOverride
      ? placement.isSplit
        ? `${placement.paneCount}分屏 ${placement.paneIndex}/${placement.paneCount}`
        : `第${placement.pageNumber ?? 1}页`
      : null;
  return (
    <div className={`v3-row v3-agent has-sub${selected ? " selected" : ""}`}>
      <VendorIcon harness={harness} isShell={false} size={15} />
      <div className="v3-agent-body">
        <div className="v3-agent-top">
          <span className="v3-agent-title v3-row-label truncate">{title}</span>
          <span className="v3-time">{age}</span>
          <StatusIndicatorGlyph kind={running ? "working" : "idle"} decorative />
        </div>
        <div className="v3-agent-sub">
          <span className="v3-agent-sub-main">
            {device ? <SidebarDeviceChip label={device.label} fullLabel={device.fullLabel} isLocal={device.isLocal} /> : null}
            {subOverride ? (
              <span className="truncate">{subOverride}</span>
            ) : spaceName ? (
              <>
                {device ? <span className="v3-agent-meta-sep" aria-hidden="true" /> : null}
                <span className="truncate">{spaceName}</span>
              </>
            ) : null}
          </span>
          {glyph}
          {badge ? (
            <span className={`v3-topo-badge ${placement.isSplit ? "is-split" : "is-page"}`}>
              <span>{badge}</span>
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function SidebarSchemePreview({ scheme }: { scheme: SidebarStyleScheme }) {
  const activeMeta = SIDEBAR_SCHEME_OPTIONS.find((o) => o.value === scheme) ?? SIDEBAR_SCHEME_OPTIONS[0]!;
  return (
    <div className="sf-sidebar-scheme-preview" role="region" aria-label={`侧边栏样式实时预览：${activeMeta.label}`}>
      <div className="sf-scheme-preview-head">
        <span>实时效果预览</span>
        <span className="sf-scheme-preview-tag">{activeMeta.label} · {activeMeta.tag}</span>
      </div>
      <div className="sf-scheme-preview-rail">
        <div className="v3-group-head" style={{ marginTop: 0, cursor: "default" }}>
          <span>运行中</span>
          <span className="v3-count">4</span>
        </div>

        {scheme === "b" ? (
          <>
            <div className="v3-dev-subhdr">
              <SidebarDeviceChip label="本机" fullLabel="本机 · MacBook" isLocal />
              <span className="v3-dev-subhdr-host truncate">MacBook</span>
              <span className="v3-dev-subhdr-line" />
              <span className="v3-count v3-dev-subhdr-count">3</span>
            </div>
            <div className="v3-split-cluster">
              <div className="v3-split-cluster-hd">
                <span className="truncate">前端工程</span>
                <span className="v3-split-cluster-badge">同窗 2分屏</span>
              </div>
              <PreviewAgentLine
                harness="gemini"
                title="Tsing 服务问题排查"
                age="刚刚"
                selected
                running
                subOverride="分屏格 1/2"
                placement={PREVIEW_PLACEMENTS.split1!}
                scheme={scheme}
              />
              <PreviewAgentLine
                harness="gemini"
                title="NewAPI 内测需求联调"
                age="5分"
                running
                subOverride="分屏格 2/2"
                placement={PREVIEW_PLACEMENTS.split2!}
                scheme={scheme}
              />
            </div>
            <PreviewAgentLine
              harness="claude-code"
              title="Linux Agent Handover"
              age="12分"
              running
              spaceName="弹唱"
              spaceColor="#e85d93"
              placement={PREVIEW_PLACEMENTS.singleLocal!}
              scheme={scheme}
            />
            <div className="v3-dev-subhdr">
              <SidebarDeviceChip label="家里的 Mac · 1" fullLabel="家里的 Mac" isLocal={false} />
              <span className="v3-dev-subhdr-line" />
            </div>
            <PreviewAgentLine
              harness="codex"
              title="Connecting Colab Container"
              age="1时"
              running
              spaceName="测试"
              spaceColor="#06b6d4"
              placement={PREVIEW_PLACEMENTS.singleRemote!}
              scheme={scheme}
            />
          </>
        ) : scheme === "c" ? (
          <>
            <PreviewAgentLine
              harness="gemini"
              title="Tsing 服务问题排查"
              age="刚刚"
              selected
              running
              device={{ label: "本机", fullLabel: "本机 · MacBook", isLocal: true }}
              spaceName="前端工程"
              spaceColor="#3b82f6"
              placement={PREVIEW_PLACEMENTS.split1!}
              scheme={scheme}
            />
            <PreviewAgentLine
              harness="gemini"
              title="NewAPI 内测需求联调"
              age="5分"
              running
              device={{ label: "本机", fullLabel: "本机 · MacBook", isLocal: true }}
              spaceName="前端工程"
              spaceColor="#3b82f6"
              placement={PREVIEW_PLACEMENTS.split2!}
              scheme={scheme}
            />
            <PreviewAgentLine
              harness="claude-code"
              title="Linux Agent Handover"
              age="12分"
              running
              device={{ label: "本机", fullLabel: "本机 · MacBook", isLocal: true }}
              spaceName="弹唱"
              spaceColor="#e85d93"
              placement={PREVIEW_PLACEMENTS.singleLocal!}
              scheme={scheme}
            />
            <PreviewAgentLine
              harness="codex"
              title="Connecting Colab Container"
              age="1时"
              running
              device={{ label: "家里的 Mac", fullLabel: "家里的 Mac", isLocal: false }}
              spaceName="测试"
              spaceColor="#06b6d4"
              placement={PREVIEW_PLACEMENTS.singleRemote!}
              scheme={scheme}
            />
          </>
        ) : (
          <>
            <div className="v3-split-cluster">
              <div className="v3-split-cluster-hd">
                <SidebarDeviceChip label="本机" fullLabel="本机 · MacBook" isLocal />
                <span className="v3-agent-meta-sep" aria-hidden="true" />
                <span className="truncate">前端工程</span>
                <span className="v3-split-cluster-badge">同窗 2分屏</span>
              </div>
              <PreviewAgentLine
                harness="gemini"
                title="Tsing 服务问题排查"
                age="刚刚"
                selected
                running
                subOverride="分屏格 1/2"
                placement={PREVIEW_PLACEMENTS.split1!}
                scheme={scheme}
              />
              <PreviewAgentLine
                harness="gemini"
                title="NewAPI 内测需求联调"
                age="5分"
                running
                subOverride="分屏格 2/2"
                placement={PREVIEW_PLACEMENTS.split2!}
                scheme={scheme}
              />
            </div>
            <PreviewAgentLine
              harness="claude-code"
              title="Linux Agent Handover"
              age="12分"
              running
              device={{ label: "本机", fullLabel: "本机 · MacBook", isLocal: true }}
              spaceName="弹唱"
              spaceColor="#e85d93"
              placement={PREVIEW_PLACEMENTS.singleLocal!}
              scheme={scheme}
            />
            <PreviewAgentLine
              harness="codex"
              title="Connecting Colab Container"
              age="1时"
              running
              device={{ label: "家里的 Mac", fullLabel: "家里的 Mac", isLocal: false }}
              spaceName="测试"
              spaceColor="#06b6d4"
              placement={PREVIEW_PLACEMENTS.singleRemote!}
              scheme={scheme}
            />
          </>
        )}
      </div>
    </div>
  );
}

export function SidebarWorkspaceUxRows() {
  const grouping = settingsStore.use((s) => s.sidebarAgentGrouping);
  const styleScheme = settingsStore.use((s) => s.sidebarStyleScheme);
  const showTopology = settingsStore.use((s) => s.showSidebarTopology);
  const groupingNote =
    SIDEBAR_GROUPING_OPTIONS.find((o) => o.value === grouping)?.note ?? "选择侧边栏 Agent 列表的分组方式";
  return (
    <>
      <SetRow title="侧边栏 Agent 分组" about={groupingNote}>
        <PocketSelect
          value={grouping}
          onValueChange={(v) => updateSettings({ sidebarAgentGrouping: v as SidebarAgentGrouping })}
          options={SIDEBAR_GROUPING_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        />
      </SetRow>
      <div className="sf-scheme-block">
        <div className="sf-scheme-block-head">
          <div className="set-label">侧边栏排布样式</div>
          <div className="set-about">默认按微缩分屏图（方案 A）展示；切换方案 B / C 可在下方面板与真实侧栏实时生效</div>
        </div>
        <div className="sf-scheme-cards" role="radiogroup" aria-label="侧边栏排布样式">
          {SIDEBAR_SCHEME_OPTIONS.map((opt) => {
            const active = styleScheme === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={active}
                className={`sf-scheme-card${active ? " active" : ""}`}
                onClick={() => updateSettings({ sidebarStyleScheme: opt.value })}
              >
                <div className="sf-scheme-card-top">
                  <span className="sf-scheme-card-title">{opt.label}</span>
                  <span className="sf-scheme-card-tag">{opt.tag}</span>
                </div>
                <div className="sf-scheme-card-note">{opt.note}</div>
              </button>
            );
          })}
        </div>
        <SidebarSchemePreview scheme={styleScheme} />
      </div>
      <SetRow
        title="显示空间分页与分屏关系"
        about="显示 Space 页数标记（点击展开第 1..N 页快捷跳转）、同窗分屏聚合卡与悬停联动"
      >
        <PocketSwitch
          checked={showTopology}
          onCheckedChange={(checked) => updateSettings({ showSidebarTopology: checked })}
        />
      </SetRow>
    </>
  );
}

export function LookPane() {
  return (
    <div className="pane">
      <SetHeading>主题</SetHeading>
      <ThemeRow />
      <ActiveThemeRow onOpenMarketplace={() => openSettingsFrame("plugins", "themes")} />
      <ActiveFileIconThemeRow onOpenMarketplace={() => openSettingsFrame("plugins", "icon-themes")} />
      <ActiveAgentIconThemeRow onOpenMarketplace={() => openSettingsFrame("plugins", "icon-themes")} />
      <StatusIndicatorSkinPicker />
      <H5LayoutModeRow />
      <SetHeading>大小与字体</SetHeading>
      <TextScaleRow />
      <UiFontSettingsSection />
      <SetHeading>对话与浮窗</SetHeading>
      <ChatDisplayModeRow />
      <CompactTraceStyleRow />
      <PortalDisplayModeRow />
      <TerminalSettingsSection />
      <SetHeading>侧边栏与空间拓扑</SetHeading>
      <SidebarWorkspaceUxRows />
      <LookGraduatedControls />
      <SetHeading>列表</SetHeading>
      <ConfigSwitch k="general.showShells" about="列出普通 Shell 终端" />
      <StartupRows />
    </div>
  );
}

/** Hold-one-key hotkeys (voiceInput.hotkey); macOS needs Input Monitoring for these. Mirrors VoiceInput's list. */
const HOLD_KEYS = new Set(["RightOption", "RightControl", "RightCommand", "RightShift", "Fn"]);

export function KeyboardPane() {
  const voice = useClientConfig().voiceInput;
  const showHoldHints = settingsStore.use((s) => s.showModifierHoldHints);
  const [perms, setPerms] = useState<Permissions | null>(null);
  const [checking, setChecking] = useState(false);
  const refresh = useCallback(async () => {
    setChecking(true);
    try {
      setPerms(await native.getPermissions());
    } finally {
      setChecking(false);
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <div className="pane">
      <PaneTitle title="键盘" />
      <SetHeading>按键提示与窗口快捷键</SetHeading>
      <SetRow
        title={`按住 ${IS_MAC ? "⌘" : "Ctrl"} 显示快捷键角标`}
        about="按住不动 0.3 秒在标签、分屏和侧栏上标出可用热键"
      >
        <PocketSwitch
          checked={showHoldHints}
          onCheckedChange={(v) => updateSettings({ showModifierHoldHints: v })}
          label={`按住 ${IS_MAC ? "⌘" : "Ctrl"} 显示快捷键角标`}
        />
      </SetRow>
      {SHORTCUTS.map((s) => (
        <SetRow key={s.id} title={s.label} about={s.when}>
          <span className="sf-combo">
            <Keys keys={s.keys} />
            {s.alt?.map((k, i) => (
              <span key={i} className="sf-combo">
                <span className="faint">或</span>
                <Keys keys={k} />
              </span>
            ))}
          </span>
        </SetRow>
      ))}
      <SetRow title="关闭弹窗">
        <span className="sf-keys">
          <kbd className="sf-kbd">Esc</kbd>
        </span>
      </SetRow>

      <SetHeading>语音唤醒与声纹</SetHeading>
      {detectPlatform() === "linux" ? <div className="faint sf-note">Linux 暂不支持全局语音快捷键</div> : (
      <SetRow title="唤醒快捷键" about={voice.enabled ? "全局按一下唤醒小羊实时通话，再按挂断" : "未开启"}>
        <span className="sf-combo">
          {voice.hotkey ? (
            <span className="sf-keys">
              <kbd className="sf-kbd">{prettyHotkey(voice.hotkey)}</kbd>
            </span>
          ) : (
            <span className="faint">未设置</span>
          )}
          <PocketButton size="sm" variant="ghost" onClick={() => openSettingsFrame("voice")}>
            更改
          </PocketButton>
        </span>
      </SetRow>
      )}
      {perms ? (
        <div className="sf-block">
          <div className="faint sf-block-lead">小羊语音唤醒与通话要用到这些系统权限：</div>
          <PermissionCards perms={perms} checking={checking} onChanged={() => void refresh()} singleKey={HOLD_KEYS.has(voice.hotkey ?? "")} />
        </div>
      ) : (
        <div className="faint sf-note">在桌面版里，这里会列出小羊语音唤醒与通话要用的系统权限，并带你去打开。</div>
      )}
    </div>
  );
}

function DeviceRow({
  item,
  agents,
  directAddr,
  directMeta,
  probeRttMs,
  relayRttMs,
  probing,
  upgradeEntry,
  metricsEntry,
  metricsExpanded,
  openingRemote,
  onToggleMetrics,
  onRefreshMetrics,
  onOpenRemoteDesktop,
  onProbe,
  onTryDirect,
  onUpgradeHostd,
  onDismissUpgrade,
  onRemove,
}: {
  item: ClassifiedDevice;
  agents?: number;
  directAddr?: string;
  directMeta?: DirectHostMeta;
  probeRttMs?: number;
  relayRttMs?: number | null;
  probing?: boolean;
  upgradeEntry?: HostUpgradeEntry;
  metricsEntry?: HostMetricsEntry;
  metricsExpanded?: boolean;
  openingRemote?: boolean;
  onToggleMetrics?: () => void;
  onRefreshMetrics?: () => void;
  onOpenRemoteDesktop?: () => void;
  onProbe?: () => void;
  onTryDirect?: () => void;
  onUpgradeHostd?: () => void;
  onDismissUpgrade?: () => void;
  onRemove?: () => void;
}) {
  const { device: d, isCurrentDevice, isLocalHost, isExecutionHost, roleLabel, mergedViewer } = item;
  const online = d.kind === "host" ? d.online : d.online || Boolean(mergedViewer?.online);
  const isHost = d.kind === "host";
  const transport = isHost ? describeHostTransport(directAddr, directMeta) : null;
  const shownRtt = isHost
    ? (directAddr ? (directMeta?.rttMs ?? probeRttMs ?? null) : (probeRttMs ?? relayRttMs ?? null))
    : null;
  const quality = classifyLatency(shownRtt);
  const directDiag = isHost && online && !directAddr ? summarizeDirectError(directMeta?.lastError) : null;
  const upgradeActive = isHostUpgradeActive(upgradeEntry);
  const upgradeElapsedSec = upgradeActive && upgradeEntry ? Math.max(0, Math.floor((Date.now() - upgradeEntry.startedAt) / 1000)) : 0;
  const outdatedHost = isHost && isOlderVersion(d.version, appVersion());

  const meta = [
    isHost ? `${agents ?? 0} 个 Agent` : null,
    d.platform,
    d.version ? `v${d.version}` : null,
    online ? "在线" : upgradeActive ? "重启中" : `上次 ${relTime(d.lastSeenAt)}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const roleTone = isLocalHost ? "mint" : isExecutionHost ? "lav" : "neutral";
  const showUpgradeBtn = Boolean(isHost && onUpgradeHostd && (upgradeActive || (online && outdatedHost)));
  const showActionBar = Boolean(
    (isHost && online && (onProbe || (!directAddr && onTryDirect) || onToggleMetrics || onOpenRemoteDesktop)) ||
      showUpgradeBtn ||
      (isHost && onRemove),
  );
  const upgradeBtnLabel = upgradeActive
    ? upgradeEntry?.phase === "restarting"
      ? "重启重连中…"
      : "升级中…"
    : upgradeEntry?.phase === "failed"
      ? "重试升级"
      : "升级 hostd";
  return (
    <div className="sf-net-card">
      <div className="sf-net-card-top">
        <div className="sf-net-card-main">
          <div className="sf-net-card-title">
            {isHost || isExecutionHost ? (
              <Laptop size={15} />
            ) : roleLabel.includes("控制端") && !roleLabel.includes("手机") && !roleLabel.includes("便携") ? (
              <Monitor size={15} />
            ) : (
              <Smartphone size={15} />
            )}
            <span className="truncate">{d.name}</span>
            {isCurrentDevice ? <PocketBadge tone="pink">当前设备 · 本机</PocketBadge> : null}
            <PocketBadge tone={roleTone}>{roleLabel}</PocketBadge>
            {upgradeActive ? (
              <PocketBadge tone="sky">升级中</PocketBadge>
            ) : outdatedHost ? (
              <PocketBadge tone="lav">可升级</PocketBadge>
            ) : null}
          </div>
          <div className="sf-net-card-meta">{meta}</div>
          {isHost && d.online ? <HostMetricsSummaryStrip entry={metricsEntry} /> : null}
          {directDiag ? <div className="sf-net-card-diag">{directDiag}</div> : null}
          {upgradeEntry ? (
            <div className={`sf-upgrade-status is-${upgradeEntry.phase}`} role="status" aria-live="polite">
              {upgradeActive ? (
                <RefreshCw size={12} className="pk-spin sf-upgrade-ic" aria-hidden />
              ) : upgradeEntry.phase === "done" ? (
                <Check size={12} className="sf-upgrade-ic" aria-hidden />
              ) : null}
              <span className="sf-upgrade-msg">
                {upgradeEntry.message}
                {upgradeActive && upgradeElapsedSec > 0 ? `（${upgradeElapsedSec}s）` : ""}
              </span>
              {!upgradeActive && onDismissUpgrade ? (
                <button
                  type="button"
                  className="sf-upgrade-close"
                  aria-label="关闭升级提示"
                  onClick={onDismissUpgrade}
                >
                  <X size={12} />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        <span className="sf-combo" style={{ flexWrap: "nowrap" }}>
          {isHost && online && transport ? (
            <span
              className={`sf-rtt-pill is-${quality.level}`}
              title={
                transport.addr
                  ? `${transport.label} (${transport.addr})${typeof shownRtt === "number" ? ` · ${shownRtt} ms` : ""}`
                  : `${transport.label}${typeof shownRtt === "number" ? ` · ${shownRtt} ms` : ""}`
              }
            >
              <span className="sf-rtt-dot" aria-hidden />
              <span>{transport.label}</span>
              <span className="mono">{typeof shownRtt === "number" ? `${shownRtt} ms` : "待测"}</span>
            </span>
          ) : (
            <span className={`sf-dot${online ? " on" : ""}`} aria-label={online ? "在线" : "离线"} />
          )}
          {!showActionBar && onRemove ? (
            <button className="sf-icon-btn" aria-label={`移除 ${d.name}`} title="移除授权" onClick={onRemove}>
              <Trash2 size={14} />
            </button>
          ) : null}
        </span>
      </div>
      {showActionBar ? (
        <div className="sf-net-card-actions">
          {isHost && d.online && onToggleMetrics ? (
            <PocketButton
              size="sm"
              variant={metricsExpanded ? "primary" : "ghost"}
              aria-expanded={metricsExpanded}
              onClick={onToggleMetrics}
            >
              <Cpu size={13} />
              <span>实时硬件状态</span>
              {metricsExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </PocketButton>
          ) : null}
          {isHost && d.online && onOpenRemoteDesktop ? (
            <PocketButton size="sm" variant="soft" disabled={openingRemote} onClick={onOpenRemoteDesktop}>
              <Monitor size={13} />
              <span>{openingRemote ? "连接中…" : "远程桌面"}</span>
            </PocketButton>
          ) : null}
          {isHost && online && onProbe ? (
            <PocketButton size="sm" variant="soft" disabled={probing || upgradeActive} onClick={onProbe}>
              <Activity size={13} className={probing ? "pk-spin" : undefined} />
              <span>{probing ? "测速中…" : "测速"}</span>
            </PocketButton>
          ) : null}
          {isHost && online && !directAddr && onTryDirect ? (
            <PocketButton size="sm" variant="ghost" disabled={upgradeActive} onClick={onTryDirect}>
              <Zap size={13} />
              <span>尝试直连</span>
            </PocketButton>
          ) : null}
          {showUpgradeBtn ? (
            <PocketButton size="sm" variant="primary" disabled={upgradeActive} onClick={onUpgradeHostd}>
              <ArrowUpCircle size={13} className={upgradeActive ? "pk-spin" : undefined} />
              <span>{upgradeBtnLabel}</span>
            </PocketButton>
          ) : null}
          {onRemove ? (
            <span className="sf-net-card-action-end">
              <button className="sf-icon-btn" aria-label={`移除 ${d.name}`} title="移除授权" onClick={onRemove}>
                <Trash2 size={14} />
              </button>
            </span>
          ) : null}
        </div>
      ) : null}
      {isHost && d.online && metricsExpanded && onRefreshMetrics ? (
        <HostMetricsDetailPanel entry={metricsEntry} onRefresh={onRefreshMetrics} />
      ) : null}
    </div>
  );
}

const RELAY_INSTALL_SCRIPT_URL =
  "https://raw.githubusercontent.com/Crosery/herdr-pocket/main/scripts/install-relay.sh";
const LAN_RELAY_CMD = `curl -fsSL ${RELAY_INSTALL_SCRIPT_URL} | sudo bash -s -- --port 7420`;
const CF_QUICK_TUNNEL_CMD = `curl -fsSL ${RELAY_INSTALL_SCRIPT_URL} | sudo bash -s -- --tunnel quick`;
const CF_FIXED_TUNNEL_CMD = `curl -fsSL ${RELAY_INSTALL_SCRIPT_URL} | sudo bash -s -- --tunnel <token> --domain pocket.example.com`;
const SELF_HOSTED_RELAY_CMD = `curl -fsSL ${RELAY_INSTALL_SCRIPT_URL} | sudo bash -s -- --domain pocket.example.com`;
const ACCESS_COPY_FEEDBACK_MS = 1_500;

function RestartSettings({ devices, localId, online }: {
  devices: Record<string, Device>; localId: string | null; online: boolean;
}) {
  const hosts = Object.values(devices).filter((device) => device.kind === "host");
  const first = hosts.find((host) => host.online && host.id === localId) ?? hosts.find((host) => host.online) ?? hosts[0];
  const [selected, setSelected] = useState(() => first?.id);
  const target = selected ? hosts.find((host) => host.id === selected) : first;
  const id = online && target?.online ? target.id : "";
  const client = useMemo(() => createRestoreSettings(id, restoreRequest(rpcCall)), [id]);
  const { settings, legacy, busy, error } = useSyncExternalStore(client.subscribe, client.snapshot, client.snapshot);
  useEffect(() => { void client.load(); }, [client]);
  const mode = restoreCopy.modes.find((entry) => entry.value === settings?.autoResumeMode);
  return (
    <>
      <SetHeading>重启与会话恢复</SetHeading>
      {hosts.length > 0 && (
        <SetRow title="应用到电脑" about="每台电脑独立保存，手机和桌面共用。">
          <PocketSelect ariaLabel="选择恢复设置的电脑" value={target?.id ?? ""} onValueChange={setSelected}
            disabled={hosts.length === 1 && !!target} placeholder="请选择电脑"
            options={hosts.map((host) => ({ value: host.id, label: `${host.name}${host.online ? "" : "（离线）"}` }))} />
        </SetRow>
      )}
      <SetRow title={restoreCopy.resume} about={!id ? restoreCopy.offline : legacy ? restoreCopy.legacy :
        restoreCopy.about + (settings?.autoResumeLocked ? restoreCopy.locked : "")}>
        {settings ? (
          <PocketSwitch label={restoreCopy.resume} checked={settings.autoResume} disabled={client.disabled("autoResume")}
            onCheckedChange={(autoResume) => void client.save({ autoResume })} />
        ) : id && !error ? <span className="faint">读取中…</span> : null}
      </SetRow>
      {settings && !legacy && (
        <>
          <SetRow title="恢复范围" about={`${mode?.about ?? ""}${settings.autoResumeModeLocked ? restoreCopy.locked : ""}`}>
            <PocketSelect ariaLabel="恢复范围" value={settings.autoResumeMode} disabled={client.disabled("autoResumeMode")}
              options={[...restoreCopy.modes]} onValueChange={(value) => void client.selectMode(value)} />
          </SetRow>
          <SetRow title={restoreCopy.continue} about={restoreCopy.continueAbout + (settings.autoContinueLocked ? restoreCopy.locked : "")}>
            <PocketSwitch label={restoreCopy.continue} checked={settings.autoContinueOnRestart}
              disabled={client.disabled("autoContinueOnRestart")}
              onCheckedChange={(autoContinueOnRestart) => void client.save({ autoContinueOnRestart })} />
          </SetRow>
        </>
      )}
      {error && (
        <SetRow title={<span role="alert">{error}</span>}>
          <PocketButton size="sm" variant="ghost" disabled={busy} onClick={() => void client.load()}>重新读取</PocketButton>
        </SetRow>
      )}
    </>
  );
}

export function MachinesPane({
  onConnectRelay,
  onPairPhone,
  onAddComputer,
}: {
  onConnectRelay: () => void;
  onPairPhone: () => void;
  onAddComputer: () => void;
}) {
  const toast = useToast();
  const server = settingsStore.use((s) => s.server);
  const deviceName = settingsStore.use((s) => s.deviceName);
  const myId = settingsStore.use((s) => s.deviceId);
  const localHostId = useLocalHostDeviceId();
  const link = liveStore.use((s) => s.link);
  const devices = liveStore.use((s) => s.devices);
  const agents = liveStore.use((s) => s.agents);
  const directMap = liveStore.use((s) => s.direct);
  const directMeta = liveStore.use((s) => s.directMeta);
  const hostProbeRttMs = liveStore.use((s) => s.hostProbeRttMs);
  const relayRttMs = liveStore.use((s) => s.rttMs);
  const relayConnectMs = liveStore.use((s) => s.relayConnectMs);
  const lastPongAt = liveStore.use((s) => s.lastPongAt);
  const { hostd, checking, recheck } = useHostdStatus();
  const [removing, setRemoving] = useState<Device | null>(null);
  const [syncingSpaces, setSyncingSpaces] = useState<"sync" | "migrate" | null>(null);
  const [probingAll, setProbingAll] = useState(false);
  const [probingHostId, setProbingHostId] = useState<string | null>(null);
  const [copiedAccessId, setCopiedAccessId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const hostUpgrades = hostUpgradeStore.use((s) => s.byHost);
  hostUpgradeStore.use((s) => s.tick);
  const status = linkLabel(link);
  const real = Boolean(server && !isMockServer(server));
  const serverModeInfo = useMemo(() => classifyServerMode(server), [server]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const copyAccessCommand = useCallback(
    async (id: string, command: string, okText: string) => {
      const ok = await copyToClipboard(command);
      if (ok) {
        setCopiedAccessId(id);
        toast(okText);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedAccessId((cur) => (cur === id ? null : cur));
        }, ACCESS_COPY_FEEDBACK_MS);
      } else {
        toast("复制失败，请手动复制", true);
      }
    },
    [toast],
  );
  const { desktop, mobile, desktopOnlineCount, mobileOnlineCount } = useMemo(
    () => partitionDevices(devices, { myId, localHostId }),
    [devices, myId, localHostId],
  );
  const onlineHosts = useMemo(
    () => Object.values(devices).filter((d) => d.kind === "host" && d.online),
    [devices],
  );
  const [expandedMetricsHostIds, setExpandedMetricsHostIds] = useState<Record<string, boolean>>({});
  const [launchingRemoteHostId, setLaunchingRemoteHostId] = useState<string | null>(null);
  const [remotePortal, setRemotePortal] = useState<{ hostId: string; portalId: string | null } | null>(null);
  const { byHost: metricsByHost, refreshHost: refreshHostMetrics } = useHostMetricsPoller(onlineHosts, {
    enabled: !remotePortal,
  });
  const toggleHostMetrics = useCallback(
    (hostId: string) => {
      setExpandedMetricsHostIds((prev) => {
        const nextOpen = !prev[hostId];
        if (nextOpen) refreshHostMetrics(hostId);
        return { ...prev, [hostId]: nextOpen };
      });
    },
    [refreshHostMetrics],
  );
  const openHostRemoteDesktop = useCallback(
    async (host: Device) => {
      if ((!host.online && !directMap[host.id]) || launchingRemoteHostId === host.id) return;
      setLaunchingRemoteHostId(host.id);
      try {
        const res = await openPortalSurface(host.id, buildDirectRemoteDesktopOpenParams(host));
        setRemotePortal({ hostId: host.id, portalId: res.item.id });
      } catch (e) {
        toast((e as Error)?.message || "打开远程桌面失败", true);
      } finally {
        setLaunchingRemoteHostId((cur) => (cur === host.id ? null : cur));
      }
    },
    [directMap, launchingRemoteHostId, toast],
  );
  const directHostCount = useMemo(
    () => onlineHosts.filter((h) => Boolean(directMap[h.id])).length,
    [onlineHosts, directMap],
  );
  const webrtcP2pCount = useMemo(
    () => onlineHosts.filter((h) => Boolean(directMap[h.id]) && directMeta[h.id]?.linkKind === "webrtc-p2p").length,
    [onlineHosts, directMap, directMeta],
  );
  const totalAgentsCount = useMemo(
    () =>
      Object.values(agents)
        .flat()
        .filter((a) => !a.isShell).length,
    [agents],
  );
  const syncTargetHost = useMemo(() => {
    if (localHostId && devices[localHostId]?.online) return devices[localHostId]!;
    return Object.values(devices).find((d) => d.kind === "host" && d.online) ?? null;
  }, [devices, localHostId]);

  const runProbeAll = useCallback(
    async (silent = false) => {
      if (link !== "online") {
        if (!silent) toast("尚未连上中转服务器", true);
        return;
      }
      setProbingAll(true);
      try {
        const hosts = Object.values(liveStore.get().devices).filter((d) => d.kind === "host" && d.online);
        const [relayMs] = await Promise.all([
          measureRelayRtt(4_000),
          ...hosts.map((h) => measureHostRtt(h.id, 4_000)),
        ]);
        if (!silent) {
          toast(typeof relayMs === "number" ? `测速完成 · 中继延迟 ${relayMs} ms` : "测速完成");
        }
      } finally {
        setProbingAll(false);
      }
    },
    [link, toast],
  );

  const runProbeSingleHost = useCallback(
    async (hostId: string, hostName: string) => {
      setProbingHostId(hostId);
      try {
        const res = await measureHostRtt(hostId, 4_000);
        if (typeof res.rttMs === "number") {
          toast(`${hostName} · ${res.via === "direct" ? "直连" : "中继"} ${res.rttMs} ms`);
        } else {
          toast(`${hostName} 测速超时`, true);
        }
      } finally {
        setProbingHostId((cur) => (cur === hostId ? null : cur));
      }
    },
    [toast],
  );

  const runUpgradeHostd = useCallback(
    async (hostId: string, hostName: string, fromVersion?: string) => {
      const dev = liveStore.get().devices[hostId];
      const latestHint = dev?.tools?.latest?.hostd;
      await startHostdUpgrade(hostId, hostName, {
        fromVersion: fromVersion || dev?.version,
        ...(latestHint ? { targetVersion: latestHint } : {}),
        force: true,
        tools: dev?.tools,
        onToast: toast,
      });
    },
    [toast],
  );

  // Auto-populate live relay & host latencies when opening this pane so metrics never stay blank.
  useEffect(() => {
    if (link !== "online") return;
    const staleRelay = typeof relayRttMs !== "number" || !lastPongAt || Date.now() - lastPongAt > 15_000;
    const missingHost = onlineHosts.some((h) => {
      const dm = directMeta[h.id];
      const hasDirectRtt = Boolean(directMap[h.id] && typeof dm?.rttMs === "number");
      return !hasDirectRtt && typeof hostProbeRttMs[h.id] !== "number";
    });
    if (staleRelay || missingHost) {
      void runProbeAll(true);
    }
    // Intentionally run once per online transition or mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link]);

  const runSpaceSync = async (mode: "sync" | "migrate") => {
    if (!syncTargetHost) return;
    setSyncingSpaces(mode);
    try {
      const res = await rpcCall(syncTargetHost.id, "spaces.sync", { mode, syncAgents: true }, 30_000);
      refreshHostSpaces(syncTargetHost.id);
      if (!res.herdrAvailable) {
        toast("未检测到正在运行的 herdr 终端（已保持 Herdr Core 空间完整）");
      } else {
        const syncedAgents = res.syncedAgentsToHerdr ?? 0;
        const parts = [
          `空间 Core +${res.syncedToCore} / Herdr +${res.syncedToHerdr}`,
          `Agent 镜像至 Herdr +${syncedAgents}`,
        ];
        if (res.migratedAgents > 0 || mode === "migrate") {
          parts.push(`续跑至 Core ${res.migratedAgents} 个`);
        }
        toast(`双向同步完成：${parts.join(" · ")}`);
      }
    } catch (e) {
      toast((e as Error).message || "双向同步失败", true);
    } finally {
      setSyncingSpaces(null);
    }
  };

  const relayQuality = classifyLatency(link === "online" ? relayRttMs : null);
  const localDirectRtt = localHostId
    ? (directMeta[localHostId]?.rttMs ?? hostProbeRttMs[localHostId] ?? null)
    : null;
  const localDirectActive = Boolean(localHostId && directMap[localHostId]);

  return (
    <div className="pane">
      <div className="sf-pane-head-row">
        <PaneTitle title="电脑与中继" />
        <span className="sf-net-overview-title">实时链路与延迟</span>
        <PocketButton
          size="sm"
          variant="soft"
          disabled={probingAll || link !== "online"}
          onClick={() => void runProbeAll(false)}
        >
          <Activity size={13} className={probingAll ? "pk-spin" : undefined} />
          <span>{probingAll ? "测速中…" : "一键测速"}</span>
        </PocketButton>
      </div>

      <div className="sf-net-grid">
        <div className="sf-net-stat">
          <span className="sf-net-stat-label">
            <Activity size={12} aria-hidden />
            <span>中继延迟</span>
          </span>
          <div className="sf-net-stat-val">
            {link !== "online" ? (
              <span className="mono">离线</span>
            ) : typeof relayRttMs === "number" ? (
              <span className="sf-net-stat-num">
                <span className="mono">{relayRttMs}</span>
                <span className="sf-net-stat-unit">ms</span>
              </span>
            ) : (
              <span className="mono">测速中</span>
            )}
            {link === "online" && typeof relayRttMs === "number" ? (
              <PocketBadge tone={relayQuality.tone}>{relayQuality.label}</PocketBadge>
            ) : null}
          </div>
          <span className="sf-net-stat-sub truncate">
            {link === "online"
              ? relayConnectMs
                ? `建连 ${relayConnectMs} ms${lastPongAt ? ` · 心跳 ${relTime(lastPongAt)}` : ""}`
                : serverLabel(server)
              : status.text}
          </span>
        </div>

        <div className="sf-net-stat">
          <span className="sf-net-stat-label">
            <Radio size={12} aria-hidden />
            <span>加密直连通道</span>
          </span>
          <div className="sf-net-stat-val">
            <span className="mono">
              {directHostCount}/{onlineHosts.length}
            </span>
            <PocketBadge tone={directHostCount > 0 ? "mint" : "neutral"}>
              {directHostCount > 0 ? "已启用直连" : "中继模式"}
            </PocketBadge>
          </div>
          <span className="sf-net-stat-sub truncate">
            {onlineHosts.length === 0
              ? "暂无在线主机"
              : (() => {
                  const relayCount = Math.max(0, onlineHosts.length - directHostCount);
                  const localOrLanCount = Math.max(0, directHostCount - webrtcP2pCount);
                  if (webrtcP2pCount > 0 && localOrLanCount > 0) {
                    return `${webrtcP2pCount} 台穿透直连 · ${localOrLanCount} 台局域网直连 · ${relayCount} 台经中继`;
                  }
                  if (webrtcP2pCount > 0) {
                    return `${directHostCount} 台加密直连 · ${relayCount} 台经中继`;
                  }
                  return `${directHostCount} 台直连 · ${relayCount} 台经中继`;
                })()}
          </span>
        </div>

        <div className="sf-net-stat">
          <span className="sf-net-stat-label">
            <Laptop size={12} aria-hidden />
            <span>设备与 Agent</span>
          </span>
          <div className="sf-net-stat-val">
            <span className="mono">{totalAgentsCount}</span>
            <span className="faint" style={{ fontSize: "calc(12px * var(--ts, 1))", fontWeight: 600 }}>个 Agent</span>
          </div>
          <span className="sf-net-stat-sub truncate">
            电脑 {desktopOnlineCount}/{desktop.length} · 移动 {mobileOnlineCount}/{mobile.length}
          </span>
        </div>
      </div>

      <RestartSettings key={JSON.stringify([server, myId])} devices={devices} online={link === "online"} localId={localHostId} />

      <SetHeading>本机服务</SetHeading>
      <div className="sf-net-card">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <Laptop size={15} />
              <span>
                {hostd === null
                  ? checking
                    ? "正在检查…"
                    : "未检测到 atma"
                  : hostd.configured
                    ? `已登录（${hostd.deviceName || "本机"}）`
                    : hostd.installed
                      ? "已安装，未登录"
                      : "本机未接入"}
              </span>
              {hostd?.configured ? (
                <PocketBadge tone={localDirectActive ? "mint" : "neutral"}>
                  {localDirectActive ? "本地直连中" : "已就绪"}
                </PocketBadge>
              ) : null}
            </div>
            <div className="sf-net-card-meta">
              {hostd === null
                ? "仅作为控制端连接远程设备"
                : hostd.configured
                  ? `本机优先直连（${serverLabel(hostd.server ?? null)}）`
                  : hostd.installed
                    ? "在终端运行 atma up（兼容 hrp up）"
                    : "安装并登录后可作为运行主机"}
            </div>
          </div>
          <span className="sf-combo">
            {localDirectActive ? (
              <span className={`sf-rtt-pill is-${classifyLatency(localDirectRtt).level}`}>
                <span className="sf-rtt-dot" aria-hidden />
                <span className="mono">{typeof localDirectRtt === "number" ? `${localDirectRtt} ms` : "127.0.0.1"}</span>
              </span>
            ) : (
              <span className={`sf-dot${hostd?.configured ? " on" : ""}`} aria-hidden />
            )}
            <button className="sf-icon-btn" aria-label="重新检查" title="重新检查" disabled={checking} onClick={recheck}>
              <RefreshCw size={14} className={checking ? "pk-spin" : undefined} />
            </button>
          </span>
        </div>
      </div>
      {hostd && !hostd.configured ? (
        <div className="sf-block">
          <LocalHostDeps status={hostd} server={real ? server! : undefined} checking={checking} onRecheck={recheck} />
        </div>
      ) : null}

      <SetHeading>命令行与索引 Skill（可选）</SetHeading>
      <HrpCliSection />
      <MachinesGraduatedSection />

      <SetHeading>服务接入模式</SetHeading>
      <div className="sf-access-modes" data-active-mode={serverModeInfo.mode}>
        <div
          className={`sf-access-card${serverModeInfo.mode === "lan" ? " is-active" : ""}`}
          data-access-mode="lan"
        >
          <div className="sf-access-card-head">
            <div className="sf-access-card-title">
              <span className="sf-access-icon is-lan" aria-hidden>
                <Wifi size={15} />
              </span>
              <span className="truncate">局域网当服务器</span>
            </div>
            {serverModeInfo.mode === "lan" ? <PocketBadge tone="mint">当前模式</PocketBadge> : null}
          </div>
          <p className="sf-access-desc">
            本机或局域网电脑直接运行中继，低延迟零公网依赖（默认端口 <span className="mono">7420</span>）。
          </p>
          <div className="sf-access-cmd-list">
            <div className="sf-access-cmd" title={LAN_RELAY_CMD}>
              <div className="sf-access-cmd-text">
                <span className="sf-access-cmd-label">纯 HTTP 局域网启动</span>
                <code className="mono">install-relay.sh --port 7420</code>
              </div>
              <button
                type="button"
                className={`sf-access-cmd-copy${copiedAccessId === "lan-cmd" ? " is-copied" : ""}`}
                aria-label="复制局域网中继启动命令"
                title="复制完整启动命令"
                onClick={() => void copyAccessCommand("lan-cmd", LAN_RELAY_CMD, "局域网中继启动命令已复制")}
              >
                {copiedAccessId === "lan-cmd" ? <Check size={12} /> : <Copy size={12} />}
              </button>
            </div>
          </div>
          <div className="sf-access-hint mono truncate" title="http://<本机局域网IP>:7420">
            地址格式：http://&lt;本机局域网IP&gt;:7420
          </div>
          <div className="sf-access-actions">
            <PocketButton
              size="sm"
              variant="soft"
              onClick={() => void copyAccessCommand("lan-btn", LAN_RELAY_CMD, "局域网中继启动命令已复制")}
            >
              {copiedAccessId === "lan-btn" ? <Check size={13} /> : <Copy size={13} />}
              <span>{copiedAccessId === "lan-btn" ? "已复制" : "复制启动命令"}</span>
            </PocketButton>
            <PocketButton size="sm" variant="ghost" onClick={onConnectRelay}>
              <span>切换局域网地址</span>
            </PocketButton>
          </div>
        </div>

        <div
          className={`sf-access-card${serverModeInfo.mode === "cloudflare" ? " is-active" : ""}`}
          data-access-mode="cloudflare"
        >
          <div className="sf-access-card-head">
            <div className="sf-access-card-title">
              <span className="sf-access-icon is-cloudflare" aria-hidden>
                <Cloud size={15} />
              </span>
              <span className="truncate">Cloudflare 快速公网</span>
            </div>
            {serverModeInfo.mode === "cloudflare" ? <PocketBadge tone="mint">当前模式</PocketBadge> : null}
          </div>
          <p className="sf-access-desc">
            无需公网 IP 与路由器端口映射，穿透外网随时连回电脑。
          </p>
          <div className="sf-access-cmd-list">
            <div className="sf-access-cmd" title={CF_QUICK_TUNNEL_CMD}>
              <div className="sf-access-cmd-text">
                <span className="sf-access-cmd-label">临时公网隧道</span>
                <code className="mono">--tunnel quick</code>
              </div>
              <button
                type="button"
                className={`sf-access-cmd-copy${copiedAccessId === "cf-quick" ? " is-copied" : ""}`}
                aria-label="复制 Cloudflare 临时公网隧道命令"
                title="复制临时公网隧道命令"
                onClick={() => void copyAccessCommand("cf-quick", CF_QUICK_TUNNEL_CMD, "临时公网隧道命令已复制")}
              >
                {copiedAccessId === "cf-quick" ? <Check size={12} /> : <Copy size={12} />}
              </button>
            </div>
            <div className="sf-access-cmd" title={CF_FIXED_TUNNEL_CMD}>
              <div className="sf-access-cmd-text">
                <span className="sf-access-cmd-label">固定域名隧道</span>
                <code className="mono">--tunnel &lt;token&gt; --domain pocket.example.com</code>
              </div>
              <button
                type="button"
                className={`sf-access-cmd-copy${copiedAccessId === "cf-fixed" ? " is-copied" : ""}`}
                aria-label="复制 Cloudflare 固定域名隧道命令"
                title="复制固定域名隧道命令"
                onClick={() => void copyAccessCommand("cf-fixed", CF_FIXED_TUNNEL_CMD, "固定域名隧道命令已复制")}
              >
                {copiedAccessId === "cf-fixed" ? <Check size={12} /> : <Copy size={12} />}
              </button>
            </div>
          </div>
          <div className="sf-access-actions">
            <PocketButton size="sm" variant="ghost" onClick={onConnectRelay}>
              <span>切换连接地址</span>
            </PocketButton>
          </div>
        </div>

        <div
          className={`sf-access-card${serverModeInfo.mode === "relay" ? " is-active" : ""}`}
          data-access-mode="relay"
        >
          <div className="sf-access-card-head">
            <div className="sf-access-card-title">
              <span className="sf-access-icon is-relay" aria-hidden>
                <Server size={15} />
              </span>
              <span className="truncate">自建云端中继</span>
            </div>
            {serverModeInfo.mode === "relay" ? <PocketBadge tone="mint">当前模式</PocketBadge> : null}
          </div>
          <p className="sf-access-desc">
            独立 VPS / Docker 稳定公网中继，支持多台电脑与手机 24/7 在线互联。
          </p>
          <div className="sf-access-cmd-list">
            <div className="sf-access-cmd" title={SELF_HOSTED_RELAY_CMD}>
              <div className="sf-access-cmd-text">
                <span className="sf-access-cmd-label">Docker + Caddy 自动 HTTPS</span>
                <code className="mono">--domain pocket.example.com</code>
              </div>
              <button
                type="button"
                className={`sf-access-cmd-copy${copiedAccessId === "relay-cmd" ? " is-copied" : ""}`}
                aria-label="复制自建云端中继部署命令"
                title="复制完整部署命令"
                onClick={() => void copyAccessCommand("relay-cmd", SELF_HOSTED_RELAY_CMD, "云端中继部署命令已复制")}
              >
                {copiedAccessId === "relay-cmd" ? <Check size={12} /> : <Copy size={12} />}
              </button>
            </div>
          </div>
          <div className="sf-access-actions">
            <PocketButton
              size="sm"
              variant="soft"
              onClick={() => void copyAccessCommand("relay-btn", SELF_HOSTED_RELAY_CMD, "云端中继部署命令已复制")}
            >
              {copiedAccessId === "relay-btn" ? <Check size={13} /> : <Copy size={13} />}
              <span>{copiedAccessId === "relay-btn" ? "已复制" : "复制部署命令"}</span>
            </PocketButton>
            <PocketButton size="sm" variant="ghost" onClick={onConnectRelay}>
              <span>切换中继地址</span>
            </PocketButton>
          </div>
        </div>
      </div>

      <SetHeading>中转服务器</SetHeading>
      <div className="sf-net-card">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              {serverModeInfo.mode === "lan" ? (
                <Wifi size={15} />
              ) : serverModeInfo.mode === "cloudflare" ? (
                <Cloud size={15} />
              ) : (
                <Server size={15} />
              )}
              <span className="mono truncate">{serverLabel(server)}</span>
              {real ? <PocketBadge tone="sky">{serverModeInfo.label}</PocketBadge> : null}
              <PocketBadge tone={link === "online" ? "mint" : link === "connecting" ? "lav" : "pink"}>
                {status.text}
              </PocketBadge>
            </div>
            <div className="sf-net-card-meta">
              这台设备在服务器上叫“{deviceName || "未命名"}”
              {link === "online" && relayConnectMs ? ` · 本次建连 ${relayConnectMs} ms` : ""}
            </div>
          </div>
          <span className="sf-combo">
            {link === "online" ? (
              <span className={`sf-rtt-pill is-${relayQuality.level}`}>
                <span className="sf-rtt-dot" aria-hidden />
                <span className="mono">{typeof relayRttMs === "number" ? `${relayRttMs} ms` : "待测"}</span>
                <span>{relayQuality.label}</span>
              </span>
            ) : (
              <span className={`sf-dot${link === "connecting" ? " busy" : " off"}`} aria-label={status.text} />
            )}
          </span>
        </div>
        <div className="sf-net-card-actions">
          <PocketButton
            size="sm"
            variant="soft"
            disabled={probingAll || link !== "online"}
            onClick={() => void runProbeAll(false)}
          >
            <Activity size={13} className={probingAll ? "pk-spin" : undefined} />
            <span>测速</span>
          </PocketButton>
          <PocketButton size="sm" variant="ghost" onClick={() => pingRelay()}>
            <RefreshCw size={13} />
            <span>立即重连</span>
          </PocketButton>
          <PocketButton size="sm" variant="ghost" onClick={onConnectRelay}>
            <Server size={13} />
            <span>换一个服务器</span>
          </PocketButton>
          {real ? (
            <PocketButton
              size="sm"
              variant="ghost"
              onClick={async () => {
                const ok = await copyToClipboard(server!);
                toast(ok ? "服务器地址已复制" : "复制失败", !ok);
              }}
            >
              <Copy size={13} />
              <span>复制地址</span>
            </PocketButton>
          ) : null}
        </div>
      </div>
      <OfficialServerLoginCard server={server} />
      <H5IdentityLockSection />
      {syncTargetHost ? (
        <>
          <SetHeading>Herdr ↔ Herdr Core 双向同步</SetHeading>
          <SetRow
            title={`空间与 Agent 双向同步（${syncTargetHost.name}）`}
            about="双向保持 herdr 终端与 Herdr Core 的工作空间及 Agent 实时互通，自动去重、不中断运行中实例"
          >
            <span className="sf-combo">
              <PocketButton
                size="sm"
                variant="soft"
                disabled={syncingSpaces !== null}
                onClick={() => void runSpaceSync("sync")}
              >
                <RefreshCw size={13} className={syncingSpaces === "sync" ? "pk-spin" : undefined} />
                <span>{syncingSpaces === "sync" ? "同步中…" : "双向同步空间与 Agent"}</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="ghost"
                disabled={syncingSpaces !== null}
                onClick={() => void runSpaceSync("migrate")}
              >
                <span>{syncingSpaces === "migrate" ? "迁移中…" : "迁移会话到 Core"}</span>
              </PocketButton>
            </span>
          </SetRow>
        </>
      ) : null}

      <SetHeading>桌面端</SetHeading>
      {desktop.length ? (
        <div className="sf-device-list">
          {desktop.map((item) => {
            const id = item.device.id;
            const isHost = item.device.kind === "host";
            return (
              <DeviceRow
                key={id}
                item={item}
                agents={isHost ? agents[id]?.filter((a) => !a.isShell).length ?? 0 : undefined}
                directAddr={isHost ? directMap[id] : undefined}
                directMeta={isHost ? directMeta[id] : undefined}
                probeRttMs={isHost ? hostProbeRttMs[id] : undefined}
                relayRttMs={relayRttMs}
                probing={probingHostId === id || probingAll}
                upgradeEntry={isHost ? hostUpgrades[id] : undefined}
                metricsEntry={isHost && item.device.online ? metricsByHost[id] : undefined}
                metricsExpanded={Boolean(isHost && item.device.online && expandedMetricsHostIds[id])}
                openingRemote={launchingRemoteHostId === id}
                onToggleMetrics={isHost && item.device.online ? () => toggleHostMetrics(id) : undefined}
                onRefreshMetrics={isHost && item.device.online ? () => refreshHostMetrics(id) : undefined}
                onOpenRemoteDesktop={isHost && (item.device.online || Boolean(directMap[id])) ? () => void openHostRemoteDesktop(item.device) : undefined}
                onProbe={isHost ? () => void runProbeSingleHost(id, item.device.name) : undefined}
                onTryDirect={
                  isHost
                    ? () => {
                        ensureDirectLinkNow(id, true);
                        toast(`正在尝试与 ${item.device.name} 建立直连…`);
                      }
                    : undefined
                }
                onUpgradeHostd={
                  isHost ? () => void runUpgradeHostd(id, item.device.name, item.device.version) : undefined
                }
                onDismissUpgrade={isHost ? () => dismissHostUpgrade(id) : undefined}
                onRemove={item.isCurrentDevice ? undefined : () => setRemoving(item.device)}
              />
            );
          })}
        </div>
      ) : (
        <div className="faint sf-note">暂无已接入的桌面端</div>
      )}
      <div className="sf-actions">
        <PocketButton size="sm" variant="ghost" data-tour="machines-add-computer" onClick={onAddComputer}>
          <Plus size={14} />
          <span>添加电脑</span>
        </PocketButton>
      </div>

      <SetHeading>移动端</SetHeading>
      {mobile.length ? (
        <div className="sf-device-list">
          {mobile.map((item) => (
            <DeviceRow
              key={item.device.id}
              item={item}
              onRemove={item.isCurrentDevice ? undefined : () => setRemoving(item.device)}
            />
          ))}
        </div>
      ) : (
        <div className="faint sf-note">暂无已配对的移动端</div>
      )}
      <div className="sf-actions">
        <PocketButton size="sm" variant="soft" data-tour="machines-pair-phone" onClick={onPairPhone}>
          <QrCode size={14} />
          <span>扫码连接手机</span>
        </PocketButton>
      </div>

      <SignOutBlock />
      <RemoveDeviceDialog device={removing} onClose={() => setRemoving(null)} />
      {remotePortal ? (
        <PortalViewerModal
          open
          onOpenChange={(next) => {
            if (!next) setRemotePortal(null);
          }}
          hostId={remotePortal.hostId}
          activePortalId={remotePortal.portalId}
          onSelectPortalId={(pid) => setRemotePortal((prev) => (prev ? { ...prev, portalId: pid } : null))}
        />
      ) : null}
    </div>
  );
}

export function PrivacyPane() {
  const toast = useToast();
  const server = settingsStore.use((s) => s.server);
  const upload = useClientConfig().logging.upload;
  const voice = useClientConfig().voiceInput;
  const [folder, setFolder] = useState<LogFolderInfo | null>(null);
  const [perms, setPerms] = useState<Permissions | null>(null);
  const [checkingPerms, setCheckingPerms] = useState(false);
  const refreshPerms = useCallback(async () => {
    setCheckingPerms(true);
    try {
      setPerms(await native.getPermissions());
    } finally {
      setCheckingPerms(false);
    }
  }, []);
  useEffect(() => {
    void native.logInfo().then(setFolder);
    void refreshPerms();
    return native.onPermissionsChanged((next) => setPerms(next));
  }, [refreshPerms]);
  // "到 pocket.example.com，" with a real relay; "到你连接的中转服务器，" otherwise.
  const relay = server && !isMockServer(server) ? ` ${serverLabel(server)}` : "中转服务器";

  return (
    <div className="pane">
      <PaneTitle title="隐私" />

      <SetHeading>系统权限</SetHeading>
      <div className="sf-block">
        <PermissionCards perms={perms} checking={checkingPerms} onChanged={() => void refreshPerms()} singleKey={HOLD_KEYS.has(voice.hotkey ?? "")} scope="all" />
      </div>

      <SetHeading>日志</SetHeading>
      <ConfigSwitch
        k="logging.upload"
        about={`每分钟脱敏上传至${relay}`}
      />
      {upload && folder?.queuedForRelay ? (
        <SetRow title={`待上传 ${folder.queuedForRelay} 行`}>
          <PocketButton
            size="sm"
            variant="ghost"
            onClick={async () => {
              const n = await native.uploadLogsNow();
              toast(n ? `已上传 ${n} 行` : "稍后自动重试");
              void native.logInfo().then(setFolder);
            }}
          >
            <Upload size={14} />
            <span>立即上传</span>
          </PocketButton>
        </SetRow>
      ) : null}
      <SetRow title="诊断包" about="仅导出到本地，不会自动上传" />

      <SetHeading>数据流向</SetHeading>
      <SetRow title="对话与终端" about={`仅经${relay}加密转发`} />
      <SetRow title="语音与小羊" about="转发至所配模型及语音服务商" />
      <SetRow title="本地与统计" about="Cookie 仅存本机，无第三方统计" />
    </div>
  );
}
