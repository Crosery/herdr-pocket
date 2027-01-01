import { nextSetting } from "../../lib/interactionScope";
import { Suspense, lazy, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ChevronLeft, FileDown, GraduationCap, Search, Sparkles, X } from "lucide-react";
import {
  PocketButton,
  isModalSuspended,
  modalStackStore,
  overlayStore,
  registerOpenModal,
  unregisterOpenModal,
  useIsTopModal,
  useToast,
} from "../../components/PocketUI";
import { openInteractiveTutorialReplay } from "../../components/TutorialSandboxStage";
const VoiceInputSetup = lazy(() => import("../../components/VoiceInput").then((m) => ({ default: m.VoiceInputSetup })));
import { appVersion, detectPlatform, isH5Web } from "../../lib/bridge";
import { native } from "../../lib/native";
import { isMockServer } from "../../lib/mock";
import { liveStore, settingsStore } from "../../lib/store";
import { PANE_FIND_EVENT, restoreSavedFocus, type PaneFindEventDetail } from "../../lib/paneFind";
import { isDesktopUpdateBadgeVisible, updateStore } from "../../lib/updates";
import { openAssistantPhoneSettings } from "../../shell/assistantSettingsNav";
import { closeSettingsFrame, openSettingsFrame, shellStore, type FrameSection } from "../../shell/shellStore";
import { AboutPane, BrowserPane, NotificationsPane, PerformancePane, UpdatesPane } from "./Panes";
import type { MarketplaceTab } from "./PluginsPane";
import { KeyboardPane, LookPane, MachinesPane, PrivacyPane } from "./FramePanes";
import { PaneTitle } from "./rows";
import { buildSettingsNavGroups, filterSettingsNavGroups, type SettingsNavItem } from "./settingsGroups";
import "../../styles/settings-frame.css";

// Heavy secondary settings panes load lazily on first visit to keep cold-start bundle & memory lean.
const PluginsPane = lazy(() => import("./PluginsPane").then((m) => ({ default: m.PluginsPane })));
const QuotasPane = lazy(() => import("./QuotasPane").then((m) => ({ default: m.QuotasPane })));
const LogsPane = lazy(() => import("./LogsPane").then((m) => ({ default: m.LogsPane })));
const ExperimentalPane = lazy(() => import("./ExperimentalPane").then((m) => ({ default: m.ExperimentalPane })));

export interface SettingsFrameProps {
  onPairPhone: () => void;
  onConnectRelay: () => void;
  onAddComputer: () => void;
  onReopenGuide: () => void;
}

type Item = SettingsNavItem;
const NAV_GROUPS = buildSettingsNavGroups();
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
  const [navQuery, setNavQuery] = useState("");
  const [narrowView, setNarrowView] = useState<"detail" | "nav">("detail");
  const [headerActionsEl, setHeaderActionsEl] = useState<HTMLDivElement | null>(null);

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
    void import("./PluginsPane").then((m) => m.prewarmPluginsPaneStatus()).catch(() => {});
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
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "10px 12px", borderRadius: 10, background: "var(--surface-2)", border: "1px solid var(--divider)", marginBottom: 12 }}>
              <span className="faint" style={{ fontSize: "calc(12px * var(--ts, 1))" }}>
                助理回复方式、模型队列、名字与说话风格统一在小羊手机设置中管理。
              </span>
              <PocketButton
                size="sm"
                variant="soft"
                data-testid="sf-open-assistant-settings-btn"
                onClick={() => openAssistantPhoneSettings()}
              >
                <Sparkles size={13} />
                <span>打开助理设置</span>
              </PocketButton>
            </div>
            <VoiceInputSetup />
          </div>
        );
      case "plugins": {
        const pluginDeepLinkId =
          typeof subTab === "string" && subTab.startsWith("plugin:") ? subTab.slice("plugin:".length) || null : null;
        const validTab: MarketplaceTab = pluginDeepLinkId
          ? "plugins"
          : subTab === "themes" ||
              subTab === "icon-themes" ||
              subTab === "plugins" ||
              subTab === "installed" ||
              subTab === "sources" ||
              subTab === "all"
            ? (subTab as MarketplaceTab)
            : "all";
        return (
          <PluginsPane
            initialTab={validTab}
            initialExpandedId={pluginDeepLinkId}
            hidePageTitle
            headerActionsContainer={headerActionsEl}
          />
        );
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
  const filteredGroups = filterSettingsNavGroups(NAV_GROUPS, navQuery);
  const results = filteredGroups.flatMap(group => group.items);
  const tabStop = results.find(item => item.id === section)?.id ?? results[0]?.id;

  return (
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
          className={`settings-frame${section === "plugins" ? " is-plugins-wide" : ""}${section === "quotas" || section === "logs" ? " is-wide-pane" : ""}${suspended ? " pk-modal-suspended" : ""}`}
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
                <div className="faint" style={{ padding: "10px 8px", fontSize: 12, display: "flex", flexDirection: "column", gap: 8 }}>
                  <span>未找到匹配项</span>
                  {/助理|小羊|模型|服务商|回复|提示词|记忆|名字|assistant|model|provider|prompt/i.test(navQuery) ? (
                    <PocketButton
                      size="sm"
                      variant="soft"
                      data-testid="sf-search-open-assistant-settings"
                      onClick={() => openAssistantPhoneSettings()}
                    >
                      <Sparkles size={12} />
                      <span>前往助理设置</span>
                    </PocketButton>
                  ) : null}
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
                <Suspense fallback={<div className="faint">正在打开…</div>}>
                  {pane}
                </Suspense>
              </div>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
