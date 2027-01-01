import { useEffect, useState, type ComponentType } from "react";
import {
  AppWindow,
  Bell,
  Blocks,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Compass,
  Cpu,
  FlaskConical,
  Gauge,
  Info,
  Link2,
  Mic,
  RefreshCw,
  ScrollText,
  Settings2,
} from "lucide-react";
import { XiaoyangOrb } from "../components/MascotAndVendor";
import { PocketBadge } from "../components/PocketUI";
import { SetupChecklistRestoreButton } from "../components/SetupChecklistPill";
import { serverLabel } from "../components/Sidebar";
import { VoiceInputSetup } from "../components/VoiceInput";
import { isH5Web, isTauri } from "../lib/bridge";
import { replayGuidedTour } from "../lib/guidedTour";
import { setPageContext } from "../lib/pageTelemetry";
import { liveStore, settingsStore } from "../lib/store";
import { isDesktopUpdateBadgeVisible, updateStore } from "../lib/updates";
import { AboutPane, BrowserPane, ConnectionPane, GeneralPane, NotificationsPane, PerformancePane, UpdatesPane, linkLabel } from "./settings/Panes";
import { PluginsPane } from "./settings/PluginsPane";
import { LogsPane } from "./settings/LogsPane";
import { QuotasPane } from "./settings/QuotasPane";
import { ExperimentalPane } from "./settings/ExperimentalPane";
import { PaneTitle } from "./settings/rows";
import {
  partitionSettingsViewSections,
  SETTINGS_ADVANCED_SECTION_IDS,
  SETTINGS_BASIC_LABELS,
} from "./settings/settingsGroups";
import "../styles/onboarding-unified.css";

export type SettingsSection =
  | "general"
  | "connection"
  | "quotas"
  | "voice"
  | "notifications"
  | "plugins"
  | "browser"
  | "updates"
  | "performance"
  | "logs"
  | "experimental"
  | "about";

const SECTIONS: Array<{ id: SettingsSection; title: string; icon: ComponentType<{ size?: number }> }> = [
  { id: "general", title: SETTINGS_BASIC_LABELS.general, icon: Settings2 },
  { id: "connection", title: SETTINGS_BASIC_LABELS.connection, icon: Link2 },
  { id: "quotas", title: SETTINGS_BASIC_LABELS.quotas, icon: Gauge },
  { id: "voice", title: "语音唤醒与声纹", icon: Mic },
  { id: "notifications", title: SETTINGS_BASIC_LABELS.notifications, icon: Bell },
  { id: "plugins", title: "插件中心", icon: Blocks },
  { id: "browser", title: "浏览器与文件", icon: AppWindow },
  { id: "updates", title: SETTINGS_BASIC_LABELS.updates, icon: RefreshCw },
  { id: "performance", title: "性能与资源", icon: Cpu },
  { id: "logs", title: "日志与诊断", icon: ScrollText },
  { id: "experimental", title: "实验性功能", icon: FlaskConical },
  { id: "about", title: "关于", icon: Info },
];

const DESKTOP_ONLY_SECTIONS: ReadonlySet<SettingsSection> = new Set(["voice", "browser", "performance"]);

/**
 * Settings with progressive disclosure: 5 clean Basic groups by default
 * (`通用与外观`, `连接与设备`, `订阅与额度`, `通知`, `更新与关于`) plus a
 * 1-click reversible `高级设置` drawer for power sections.
 */
export function SettingsView({
  section,
  onSection,
  mobileLayout,
  onPairPhone,
  onConnectRelay,
  onReopenGuide,
}: {
  section: SettingsSection;
  onSection: (s: SettingsSection) => void;
  mobileLayout: boolean;
  onPairPhone: () => void;
  onConnectRelay: () => void;
  onReopenGuide: () => void;
}) {
  const [mobilePane, setMobilePane] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(() => SETTINGS_ADVANCED_SECTION_IDS.has(section));
  const updateReady = updateStore.use((s) => !isH5Web() && isDesktopUpdateBadgeVisible(s));
  const server = settingsStore.use((s) => s.server);
  const deviceName = settingsStore.use((s) => s.deviceName);
  const link = liveStore.use((s) => s.link);
  const { tone: linkTone, text: linkText } = linkLabel(link);

  const visibleSections = isTauri() ? SECTIONS : SECTIONS.filter((s) => !DESKTOP_ONLY_SECTIONS.has(s.id));
  const activeSection: SettingsSection = visibleSections.some((s) => s.id === section) ? section : "general";
  const { basic: basicSections, advanced: advancedSections } = partitionSettingsViewSections(visibleSections);

  useEffect(() => {
    if (SETTINGS_ADVANCED_SECTION_IDS.has(activeSection)) {
      setAdvancedOpen(true);
    }
  }, [activeSection]);

  useEffect(() => {
    const l2 = mobileLayout && !mobilePane ? "settings:list" : `settings:${activeSection}`;
    setPageContext({
      l1: "settings",
      l2,
      meta: { section: activeSection, mobileLayout },
    });
  }, [activeSection, mobileLayout, mobilePane]);

  const pane = (() => {
    switch (activeSection) {
      case "general":
        return <GeneralPane onReopenGuide={onReopenGuide} />;
      case "connection":
        return <ConnectionPane onConnectRelay={onConnectRelay} onPairPhone={onPairPhone} />;
      case "quotas":
        return <QuotasPane onOpenMachines={() => onSection("connection")} />;
      case "voice":
        return (
          <div className="pane">
            <PaneTitle title="语音唤醒与声纹" about="全局快捷键一键发起或挂断小羊实时语音通话，并设置本地降噪与声纹识别" />
            <VoiceInputSetup />
          </div>
        );
      case "notifications":
        return <NotificationsPane onOpenQuotas={() => onSection("quotas")} />;
      case "plugins":
        return <PluginsPane />;
      case "browser":
        return <BrowserPane />;
      case "updates":
        return (
          <>
            <UpdatesPane />
            <AboutPane onReopenGuide={onReopenGuide} />
          </>
        );
      case "performance":
        return <PerformancePane />;
      case "logs":
        return <LogsPane />;
      case "experimental":
        return <ExperimentalPane />;
      case "about":
        return <AboutPane onReopenGuide={onReopenGuide} />;
    }
  })();

  const renderNavItem = (s: { id: SettingsSection; title: string; icon: ComponentType<{ size?: number }> }) => {
    const Icon = s.icon;
    const on = s.id === activeSection;
    return (
      <button
        key={s.id}
        type="button"
        data-testid={`settings-nav-item-${s.id}`}
        className={`settings-nav-item${on && !mobileLayout ? " active" : ""}`}
        aria-current={on ? "page" : undefined}
        onClick={() => {
          onSection(s.id);
          setMobilePane(true);
        }}
      >
        <Icon size={16} />
        <span className="grow truncate">{s.title}</span>
        {s.id === "updates" && updateReady ? <span className="update-dot" aria-label="有新版本" /> : null}
        {mobileLayout ? <ChevronRight size={16} /> : null}
      </button>
    );
  };

  const nav = (
    <nav className="settings-nav" aria-label="设置分类" data-testid="settings-nav">
      <div className="settings-nav-title cute-font">设置</div>
      <div data-testid="settings-basic-group">{basicSections.map(renderNavItem)}</div>

      {advancedSections.length > 0 ? (
        <>
          <button
            type="button"
            className="settings-adv-toggle"
            aria-expanded={advancedOpen}
            aria-controls="settings-advanced-drawer"
            data-testid="settings-advanced-toggle"
            onClick={() => setAdvancedOpen((v) => !v)}
          >
            <span>高级设置</span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <span className="mono">{advancedSections.length}</span>
              {advancedOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </span>
          </button>
          {advancedOpen ? (
            <div
              id="settings-advanced-drawer"
              className="settings-adv-drawer"
              data-testid="settings-advanced-drawer"
            >
              {advancedSections.map(renderNavItem)}
            </div>
          ) : null}
        </>
      ) : null}

      <div style={{ marginTop: "auto", paddingTop: 12, display: "flex", flexDirection: "column", gap: 6 }}>
        <button
          type="button"
          className="settings-nav-item"
          data-testid="settings-replay-guide-btn"
          onClick={() => void replayGuidedTour("workbench")}
        >
          <Compass size={15} />
          <span className="grow truncate">重新看引导</span>
        </button>
        <div style={{ paddingInline: 4 }}>
          <SetupChecklistRestoreButton />
        </div>
      </div>
    </nav>
  );

  if (mobileLayout) {
    return (
      <div className="mobile-scroll settings-mobile">
        {mobilePane ? (
          <>
            <button type="button" className="back-link" onClick={() => setMobilePane(false)}>
              <ChevronLeft size={16} />
              <span>设置</span>
            </button>
            {pane}
          </>
        ) : (
          <>
            <div className="settings-mobile-hero">
              <XiaoyangOrb mood={link === "online" ? "yay" : "hello"} size={44} />
              <div className="settings-mobile-hero-meta">
                <div className="settings-mobile-hero-name truncate">{deviceName || "Atmamis"}</div>
                <div className="faint truncate">{server ? serverLabel(server) : "未连接服务器"}</div>
              </div>
              <PocketBadge tone={linkTone} pulse={link === "connecting"}>
                {linkText}
              </PocketBadge>
            </div>
            {nav}
          </>
        )}
      </div>
    );
  }

  return (
    <div className="settings-shell">
      {nav}
      <div className="settings-pane-scroll">{pane}</div>
    </div>
  );
}
