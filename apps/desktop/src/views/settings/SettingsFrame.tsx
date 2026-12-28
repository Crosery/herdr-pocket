import { lookSettings, nextSetting } from "../../lib/interactionScope";
import { Suspense, lazy, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentType, type KeyboardEvent } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  AppWindow,
  Bell,
  Blocks,
  ChevronLeft,
  Cpu,
  FileDown,
  FlaskConical,
  Gauge,
  GraduationCap,
  Info,
  Keyboard,
  Mic,
  Palette,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  Shield,
  Sparkles,
  X,
} from "lucide-react";
import {
  isModalSuspended,
  modalStackStore,
  overlayStore,
  registerOpenModal,
  unregisterOpenModal,
  useIsTopModal,
  useToast,
} from "../../components/PocketUI";
import { openInteractiveTutorialReplay } from "../../components/TutorialSandboxStage";
import { VoiceInputSetup } from "../../components/VoiceInput";
import { WorkspaceImportModal } from "../../components/WorkspaceImportModal";
import { appVersion, detectPlatform, isH5Web } from "../../lib/bridge";
import { native } from "../../lib/native";
import { isMockServer } from "../../lib/mock";
import { liveStore, settingsStore } from "../../lib/store";
import { PANE_FIND_EVENT, restoreSavedFocus, type PaneFindEventDetail } from "../../lib/paneFind";
import { isDesktopUpdateBadgeVisible, updateStore } from "../../lib/updates";
import { closeSettingsFrame, openSettingsFrame, shellStore, type FrameSection } from "../../shell/shellStore";
import { AboutPane, BrowserPane, NotificationsPane, PerformancePane, UpdatesPane } from "./Panes";
import { PluginsPane, prewarmPluginsPaneStatus, type MarketplaceTab } from "./PluginsPane";
import { KeyboardPane, LookPane, MachinesPane, PrivacyPane } from "./FramePanes";
import { LogsPane } from "./LogsPane";
import { QuotasPane } from "./QuotasPane";
import { ExperimentalPane } from "./ExperimentalPane";
import { PaneTitle } from "./rows";
import type { AssistantTab } from "./AssistantSettings";
import "../../styles/settings-frame.css";

// The model settings are the heaviest pane: loaded on first visit.
const AssistantSettings = lazy(() => import("./AssistantSettings").then((m) => ({ default: m.AssistantSettings })));

export interface SettingsFrameProps {
  onPairPhone: () => void;
  onConnectRelay: () => void;
  onAddComputer: () => void;
  onReopenGuide: () => void;
}

type Item = { id: FrameSection; title: string; subtitle: string; keys: string; icon: ComponentType<{ size?: number }> };

const NAV_GROUPS: Array<{ label: string; items: Item[] }> = [
  {
    label: "体验",
    items: [
      { id: "look", title: "外观", subtitle: "主题、图标、状态样式、字号与布局", keys: `主题 浅色 暗色 图标 文件图标 状态 样式 指示器 皮肤 字号 字体 终端 侧边栏 小窗 轮次刻度 空间组合 免确认 空闲关闭 theme icon status indicator skin font ${lookSettings(["macos", "windows", "linux"].includes(detectPlatform()))}`, icon: Palette },
      { id: "keyboard", title: "键盘", subtitle: "全局快捷键与操作热键", keys: "快捷键 热键 shortcut keybind", icon: Keyboard },
      { id: "alerts", title: "提醒", subtitle: "桌面通知与任务完成提示音", keys: "通知 提示音 静音 alert sound", icon: Bell },
    ],
  },
  {
    label: "设备与连接",
    items: [
      { id: "machines", title: "电脑与中继", subtitle: "本机服务、远程桌面、手机配对与空间同步", keys: "重启 自动恢复 自动继续 中断 运行中会话 恢复范围 主机 设备 扫码 空间同步 迁移 中转 服务器 relay host cli atma hrp skill 命令行 技能 工作区导入 蜂群 dsh", icon: Server },
      { id: "quotas", title: "订阅与额度", subtitle: "多设备 OAuth 订阅、实时额度、余额与低额度预警", keys: "订阅 额度 用量 余额 预警 配额 quota usage oauth claude codex copilot agy kimi minimax openrouter deepseek gemini", icon: Gauge },
      { id: "browser", title: "浏览器与文件", subtitle: "内置浏览器主页、Cookie 导入与文件树选项", keys: "主页 Cookie 隐藏文件 browser", icon: AppWindow },
      { id: "privacy", title: "隐私", subtitle: "系统权限与本地数据边界", keys: "权限 脱敏 隐私 privacy", icon: Shield },
    ],
  },
  {
    label: "助理与扩展",
    items: [
      { id: "assistant", title: "小羊助理", subtitle: "模型、服务商、提示词与记忆", keys: "文字模型 服务商 扫描 音色 提示词 记忆 记忆网 联想 assistant model provider memory mesh", icon: Sparkles },
      { id: "voice", title: "语音唤醒与声纹", subtitle: "本地降噪、人声增强、声纹过滤与实时试听", keys: "降噪 主动降噪 人声 响度 清晰度 声纹 耳返 试听 过滤 通话 voice", icon: Mic },
      { id: "plugins", title: "扩展市场", subtitle: "主题、图标与插件", keys: "插件中心 扩展 插件 主题 图标 文件图标 配色 商店 Herdr Uniflo 浏览器 Webhook 飞书 行动链 action-chain 快决策 决策模型 基准 Gruvbox Catppuccin Material Seti Symbols VSCode extension plugin theme icon", icon: Blocks },
    ],
  },
  {
    label: "维护",
    items: [
      { id: "performance", title: "性能与资源", subtitle: "内存占用、帧率与省电策略", keys: "省电 内存 CPU 缓存 perf", icon: Cpu },
      { id: "logs", title: "日志与诊断", subtitle: "客户端与中继运行日志排查", keys: "导出 服务器日志 诊断 log", icon: ScrollText },
      { id: "updates", title: "更新", subtitle: "桌面端与本机工具版本检查", keys: "版本 镜像 组件 升级 update", icon: RefreshCw },
      { id: "experimental", title: "实验性功能", subtitle: "动态形象工坊与伙伴", keys: "实验 atma hrp 协作 自动 skill 跨会话 蜂群 swarm dsh-tui space group 空间组合 动态形象 工坊 头像 伙伴 茶会 茶话会 teahouse 加密 群聊 experimental", icon: FlaskConical },
      { id: "about", title: "关于", subtitle: "版本信息、设置文件位置与新手引导", keys: "版本 设置文件 新手引导 about", icon: Info },
    ],
  },
];
export const SETTINGS_ITEMS: Item[] = NAV_GROUPS.flatMap((g) => g.items);

/**
 * Settings as a modal frame over the window, after Herdr's: a section list on the left, one
 * scrolling page on the right, changes applied at once. Esc, the backdrop and × close it.
 */
export function SettingsFrame({ onPairPhone, onConnectRelay, onAddComputer, onReopenGuide }: SettingsFrameProps) {
  const toast = useToast();
  const section = shellStore.use((s) => s.settings);
  const subTab = shellStore.use((s) => s.settingsSubTab);
  const updateReady = updateStore.use((s) => !isH5Web() && isDesktopUpdateBadgeVisible(s));
  const open = section !== null;
  const reactId = useId();
  const modalId = `settings-frame:${reactId}`;
  const isTopModal = useIsTopModal(modalId);
  const isInStack = modalStackStore.use((s) => s.stack.includes(modalId));
  const suspended = open && isInStack && !isTopModal;
  const bodyRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const focusResult = useRef(false);
  // Kept while the frame is closed, so 小羊助理 reopens on the same sub-tab.
  const [assistantTab, setAssistantTab] = useState<AssistantTab>("models");
  const [navQuery, setNavQuery] = useState("");
  const [narrowView, setNarrowView] = useState<"detail" | "nav">("detail");
  const [headerActionsEl, setHeaderActionsEl] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    if (section !== "assistant" || !subTab) return;
    if (subTab === "reply" || subTab === "models" || subTab === "voice" || subTab === "prompts" || subTab === "memories") {
      setAssistantTab(subTab);
    }
  }, [section, subTab]);

  const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;
  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    registerOpenModal(modalId);
    return () => {
      unregisterOpenModal(modalId);
    };
  }, [open, modalId]);

  // The built-in browser is a native view drawn above the page: it hides while this is open.
  // Quietly pre-warm extension marketplace status (CEF, OpenCU, catalog) on Settings open so
  // clicking `扩展市场` renders instantaneously with zero badge pop-in or layout flash.
  useEffect(() => {
    if (!open) { setNavQuery(""); setNarrowView("detail"); return; }
    void prewarmPluginsPaneStatus();
    overlayStore.set((p) => ({ open: p.open + 1 }));
    return () => overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
  }, [open]);

  // Listen to unified Cmd/Ctrl+F while SettingsFrame is open and focus + select the search input.
  useEffect(() => {
    if (!open) return;
    const onPaneFind = (ev: Event) => {
      const detail = (ev as CustomEvent<PaneFindEventDetail>).detail;
      if (!detail || detail.action !== "open") return;
      if (detail.seedQuery) {
        setNavQuery(detail.seedQuery);
      }
      if (typeof window !== "undefined" && window.innerWidth <= 680) {
        setNarrowView("nav");
      }
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    };
    window.addEventListener(PANE_FIND_EVENT, onPaneFind);
    return () => window.removeEventListener(PANE_FIND_EVENT, onPaneFind);
  }, [open]);

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
    if (section) setNarrowView("detail");
    // Opened elsewhere (palette, a link in a page): keep keyboard focus on the selected item.
    const nav = navRef.current;
    if (nav && nav.contains(document.activeElement)) nav.querySelector<HTMLButtonElement>(".sf-nav-item.active")?.focus();
  }, [section]);

  const revealSetting = (focus: boolean) => {
    const term = navQuery.trim().toLowerCase();
    const body = bodyRef.current;
    if (!body || !term) return;
    const match = Array.from(body.querySelectorAll<HTMLElement>(".set-title, .set-about"))
      .find(label => label.textContent?.toLowerCase().includes(term));
    const row = match?.closest(".set-row");
    row?.scrollIntoView({ block: "nearest" });
    if (focus) row?.querySelector<HTMLElement>(".set-control :is(button, input, [tabindex]):not(:disabled)")?.focus();
  };
  useEffect(() => {
    revealSetting(focusResult.current);
    focusResult.current = false;
  }, [navQuery, section]);

  const navigate = (id: FrameSection, focus: boolean) => {
    setNarrowView("detail");
    if (id === section) revealSetting(focus);
    else focusResult.current = focus;
    openSettingsFrame(id);
  };

  const exportDiagnostics = async () => {
    try {
      const server = settingsStore.get().server;
      const path = await native.exportDiagnostics({
        app: appVersion(),
        platform: detectPlatform(),
        link: liveStore.get().link,
        server: server && !isMockServer(server) ? server : null,
      });
      toast(`已导出：${path}`);
    } catch (e) {
      toast((e as Error).message, true);
    }
  };

  const onNavKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    const searching = e.target === searchInputRef.current;
    if (searching && (e.key === "Home" || e.key === "End")) return;
    if (!searching && e.key === "Enter") return;
    const next = nextSetting(results, searching ? -1 : results.findIndex(item => item.id === (e.target as HTMLElement).dataset.section), e.key);
    if (!next) return;
    e.preventDefault();
    navRef.current?.querySelector<HTMLButtonElement>(`[data-section="${next.id}"]`)?.focus();
    navigate(next.id, e.key === "Enter");
  };

  const navButton = (s: Item) => {
    const Icon = s.icon;
    const on = s.id === section;
    return (
      <button
        key={s.id}
        data-section={s.id}
        className={`sf-nav-item${on ? " active" : ""}`}
        aria-current={on ? "page" : undefined}
        tabIndex={tabStop === s.id ? 0 : -1}
        onClick={() => navigate(s.id, true)}
      >
        <Icon size={15} />
        <span className="grow truncate">{s.title}</span>
        {s.id === "updates" && updateReady ? <span className="sf-update-dot" aria-label="有新版本" /> : null}
      </button>
    );
  };

  const pane = (() => {
    switch (section) {
      case "look":
        return <LookPane />;
      case "keyboard":
        return <KeyboardPane />;
      case "machines":
        return <MachinesPane onConnectRelay={onConnectRelay} onPairPhone={onPairPhone} onAddComputer={onAddComputer} />;
      case "quotas":
        return <QuotasPane />;
      case "alerts":
        return <NotificationsPane onOpenQuotas={() => openSettingsFrame("quotas")} />;
      case "updates":
        return <UpdatesPane />;
      case "privacy":
        return <PrivacyPane />;
      case "voice":
        return (
          <div className="pane">
            <PaneTitle title="语音唤醒与声纹" />
            <VoiceInputSetup />
          </div>
        );
      case "assistant":
        return (
          // AssistantSettings says where these live itself, per sub-tab.
          <div className="pane">
            <Suspense fallback={<div className="faint">正在打开…</div>}>
              <AssistantSettings subTab={assistantTab} onSubTab={setAssistantTab} />
            </Suspense>
          </div>
        );
      case "plugins": {
        const validTab =
          subTab === "themes" ||
          subTab === "icon-themes" ||
          subTab === "plugins" ||
          subTab === "installed" ||
          subTab === "sources" ||
          subTab === "all"
            ? (subTab as MarketplaceTab)
            : "all";
        return <PluginsPane initialTab={validTab} hidePageTitle headerActionsContainer={headerActionsEl} />;
      }
      case "browser":
        return <BrowserPane />;
      case "performance":
        return <PerformancePane />;
      case "logs":
        return <LogsPane />;
      case "experimental":
        return <ExperimentalPane />;
      case "about":
        return <AboutPane onReopenGuide={onReopenGuide} />;
      default:
        return null;
    }
  })();

  const currentItem = SETTINGS_ITEMS.find((s) => s.id === section);
  const title = currentItem?.title ?? "设置";
  const q = navQuery.trim().toLowerCase();
  const filteredGroups = NAV_GROUPS.map((g) => ({
    label: g.label,
    items: g.items.filter(
      (it) =>
        !q ||
        it.title.toLowerCase().includes(q) ||
        it.subtitle.toLowerCase().includes(q) ||
        it.keys.toLowerCase().includes(q),
    ),
  })).filter((g) => g.items.length > 0);
  const results = filteredGroups.flatMap(group => group.items);
  const tabStop = results.find(item => item.id === section)?.id ?? results[0]?.id;

  return (
    <>
    <Dialog.Root
      open={open}
      onOpenChange={(v) => {
        if (!v && isModalSuspended(modalId)) return;
        if (!v) closeSettingsFrame();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay
          className={`sf-backdrop${suspended ? " pk-modal-suspended" : ""}`}
          data-modal-suspended={suspended ? "true" : undefined}
        />
        <Dialog.Content
          className={`settings-frame${section === "assistant" && assistantTab === "memories" ? " is-memory-wide" : ""}${section === "plugins" ? " is-plugins-wide" : ""}${section === "quotas" || section === "logs" ? " is-wide-pane" : ""}${suspended ? " pk-modal-suspended" : ""}`}
          data-tour="settings-frame"
          data-narrow-view={narrowView}
          data-modal-suspended={suspended ? "true" : undefined}
          onPointerDownOutside={(e) => {
            if (isModalSuspended(modalId) || (e.target as HTMLElement | null)?.closest?.('[data-tour-ui="true"]')) {
              e.preventDefault();
            }
          }}
          onInteractOutside={(e) => {
            if (isModalSuspended(modalId) || (e.target as HTMLElement | null)?.closest?.('[data-tour-ui="true"]')) {
              e.preventDefault();
            }
          }}
          onFocusOutside={(e) => {
            if (isModalSuspended(modalId) || (e.target as HTMLElement | null)?.closest?.('[data-tour-ui="true"]')) {
              e.preventDefault();
            }
          }}
          onEscapeKeyDown={(e) => {
            if (isModalSuspended(modalId)) {
              e.preventDefault();
              return;
            }
            const target = e.target as HTMLElement | null;
            if (target?.dataset?.escapeLocal === "true") {
              e.preventDefault();
            }
          }}
          onOpenAutoFocus={(e) => {
            // Start on the selected section, not on the first control of the page.
            e.preventDefault();
            if (typeof window !== "undefined" && window.innerWidth <= 680 && narrowView === "detail") {
              bodyRef.current?.focus();
            } else {
              navRef.current?.querySelector<HTMLButtonElement>(".sf-nav-item.active")?.focus();
            }
          }}
          onCloseAutoFocus={(e) => {
            if (restoreSavedFocus()) {
              e.preventDefault();
            }
          }}
          aria-describedby={undefined}
        >
          <nav className="sf-nav" ref={navRef} aria-label="设置分类" onKeyDown={onNavKey}>
            <div className="sf-nav-head">
              <Dialog.Title className="sf-title">设置</Dialog.Title>
              <Dialog.Close className="sf-nav-close" aria-label="关闭设置">
                <X size={15} />
              </Dialog.Close>
            </div>
            <div className="sf-search-wrap">
              <Search size={12} className="sf-search-ic" aria-hidden />
              <input
                ref={searchInputRef}
                type="text"
                className="sf-search-input"
                value={navQuery}
                onChange={(e) => setNavQuery(e.target.value)}
                placeholder="搜索设置…"
                aria-label="搜索设置项"
              />
            </div>
            <div className="sf-nav-list">
              {filteredGroups.length ? (
                filteredGroups.map((g) => (
                  <div key={g.label} className="sf-nav-group" data-nav-group={g.label}>
                    <div className="sf-nav-group-label">{g.label}</div>
                    {g.items.map(navButton)}
                  </div>
                ))
              ) : (
                <div className="faint" style={{ padding: "10px 8px", fontSize: 12 }}>
                  未找到匹配项
                </div>
              )}
            </div>
            <div className="sf-nav-footer">
              <button
                type="button"
                className="sf-outline-btn"
                title="重温新手引导"
                onClick={() => {
                  closeSettingsFrame();
                  openInteractiveTutorialReplay();
                }}
              >
                <GraduationCap size={13} />
                <span>引导</span>
              </button>
              <button
                type="button"
                className="sf-outline-btn"
                title="导出诊断信息"
                disabled={!native.available()}
                onClick={() => void exportDiagnostics()}
              >
                <FileDown size={13} />
                <span>诊断</span>
              </button>
            </div>
          </nav>
          <div className="sf-main">
            <div className="sf-main-head">
              <div className="sf-main-head-left">
                <button
                  type="button"
                  className="sf-narrow-back"
                  data-testid="sf-narrow-back-btn"
                  aria-label="返回设置分类"
                  onClick={() => {
                    setNarrowView("nav");
                    requestAnimationFrame(() => {
                      navRef.current?.querySelector<HTMLButtonElement>(".sf-nav-item.active")?.focus();
                    });
                  }}
                >
                  <ChevronLeft size={14} aria-hidden="true" />
                  <span>分类</span>
                </button>
                <span className="sf-main-head-title">{title}</span>
              </div>
              <div className="sf-main-head-right">
                <div className="sf-main-head-actions" ref={setHeaderActionsEl} />
                <Dialog.Close className="sf-close" aria-label="关闭设置">
                  <X size={15} />
                </Dialog.Close>
              </div>
            </div>
            <div className="sf-body tinted" ref={bodyRef} role="region" aria-label={title} tabIndex={-1}>
              <div key={section ?? "empty"} className="sf-page sf-page-enter">
                {pane}
              </div>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
    <WorkspaceImportModal />
    </>
  );
}
