import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Cpu,
  FileCode2,
  Laptop,
  LayoutGrid,
  LogOut,
  Menu,
  Mic,
  Moon,
  RefreshCw,
  Search,
  ArrowRight,
  Sun,
} from "lucide-react";
import {
  adminApi,
  assetUrl,
  fmtUptime,
  getSavedToken,
  setSavedToken,
  setUnauthorizedHandler,
  type AdminOverview,
  type AssistantConfigView,
  type Device,
  type PromptView,
} from "./lib/api";
import { initAdminAutoUpdate } from "./lib/autoUpdate";
import { XiaoyangOrb } from "./components/MascotAndVendor";
import {
  PocketButton,
  PocketIconButton,
  PocketInput,
  ToastProvider,
  useToast,
} from "./components/ui/PocketUI";
import { CommandPalette, type RouteId } from "./components/CommandPalette";
import { OverviewView } from "./views/OverviewView";
import { DevicesView } from "./views/DevicesView";
import { ModelsView } from "./views/ModelsView";
import { VoiceView } from "./views/VoiceView";
import { PromptsView } from "./views/PromptsView";
import { LogsView } from "./views/LogsView";

const ROUTE_META: Array<{ id: RouteId; label: string }> = [
  { id: "overview", label: "概览与智能体" },
  { id: "devices", label: "设备与配对" },
  { id: "models", label: "模型与服务商" },
  { id: "voice", label: "语音与通话" },
  { id: "prompts", label: "提示词工作台" },
  { id: "logs", label: "实时日志" },
];

const ROUTE_ICON: Record<RouteId, (size: number) => React.ReactNode> = {
  overview: (s) => <LayoutGrid size={s} />,
  devices: (s) => <Laptop size={s} />,
  models: (s) => <Cpu size={s} />,
  voice: (s) => <Mic size={s} />,
  prompts: (s) => <FileCode2 size={s} />,
  logs: (s) => <Activity size={s} />,
};

function readInitialDark(): boolean {
  try {
    return document.documentElement.getAttribute("data-theme") === "dark";
  } catch {
    return false;
  }
}

function readHashRoute(): RouteId {
  const raw = location.hash.replace(/^#/, "");
  return ROUTE_META.some((r) => r.id === raw) ? (raw as RouteId) : "overview";
}

function ConsoleInner() {
  const toast = useToast();
  const [dark, setDark] = useState(readInitialDark);
  const [tokenReady, setTokenReady] = useState(() => !!getSavedToken());
  const [tokenInput, setTokenInput] = useState("");
  const [loginErr, setLoginErr] = useState("");
  const [entering, setEntering] = useState(false);

  const [route, setRoute] = useState<RouteId>(readHashRoute);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const menuRef = useRef<HTMLButtonElement>(null);
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!drawerOpen) return;
    const trigger = menuRef.current;
    navRef.current?.querySelector<HTMLButtonElement>('[aria-current="page"]')?.focus();
    const observer = new ResizeObserver(() => {
      if (trigger && !trigger.getClientRects().length) setDrawerOpen(false);
    });
    if (trigger) observer.observe(trigger);
    return () => { observer.disconnect(); trigger?.focus({ preventScroll: true }); };
  }, [drawerOpen]);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [pairModalOpen, setPairModalOpen] = useState(false);

  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [config, setConfig] = useState<AssistantConfigView | null>(null);
  const [prompts, setPrompts] = useState<PromptView[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const autoUpdaterRef = useRef<ReturnType<typeof initAdminAutoUpdate> | null>(null);

  useEffect(() => {
    const updater = initAdminAutoUpdate();
    autoUpdaterRef.current = updater;
    return () => {
      autoUpdaterRef.current = null;
      updater.dispose();
    };
  }, []);

  const serverVersionTag = overview ? `${overview.version}:${overview.uiVersion ?? overview.version}` : "";
  useEffect(() => {
    if (serverVersionTag) autoUpdaterRef.current?.checkNow(true);
  }, [serverVersionTag]);

  const applyTheme = useCallback((nextDark: boolean, origin?: { x: number; y: number }) => {
    const val = nextDark ? "dark" : "light";
    const commit = () => {
      document.documentElement.setAttribute("data-theme", val);
      try {
        localStorage.setItem("herdr-pocket-admin-theme", val);
      } catch {}
      setDark(nextDark);
    };

    const doc = document as Document & {
      startViewTransition?: (cb: () => void) => { ready: Promise<void> };
    };
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (origin && doc.startViewTransition && !reduceMotion) {
      const maxR = Math.hypot(
        Math.max(origin.x, window.innerWidth - origin.x),
        Math.max(origin.y, window.innerHeight - origin.y),
      );
      const vt = doc.startViewTransition(commit);
      vt.ready
        .then(() => {
          document.documentElement.animate(
            {
              clipPath: [
                `circle(0px at ${origin.x}px ${origin.y}px)`,
                `circle(${maxR}px at ${origin.x}px ${origin.y}px)`,
              ],
            },
            { duration: 360, easing: "cubic-bezier(0.22, 1, 0.36, 1)", pseudoElement: "::view-transition-new(root)" },
          );
        })
        .catch(() => {});
    } else {
      commit();
    }
  }, []);

  const handleToggleTheme = useCallback(
    (e?: React.MouseEvent<HTMLElement>) => {
      const origin = e ? { x: e.clientX || window.innerWidth - 40, y: e.clientY || 40 } : undefined;
      applyTheme(!dark, origin);
    },
    [applyTheme, dark],
  );

  const logout = useCallback((err = "") => {
    setSavedToken("");
    setTokenReady(false);
    setOverview(null);
    setLoginErr(err);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => logout("令牌不对，或者已经更换"));
  }, [logout]);

  const loadAll = useCallback(async (withSpinner = false) => {
    if (withSpinner) setRefreshing(true);
    try {
      const [ov, dev, cfg, prm] = await Promise.all([
        adminApi.overview(),
        adminApi.devices(),
        adminApi.config(),
        adminApi.prompts(),
      ]);
      setOverview(ov);
      setDevices(dev.devices ?? []);
      setConfig(cfg);
      setPrompts(prm.prompts ?? []);
    } finally {
      if (withSpinner) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!tokenReady) return;
    loadAll(false).catch((e) => {
      if ((e as { status?: number }).status !== 401) toast((e as Error).message, true);
    });
    const t = setInterval(() => {
      if (!document.hidden) loadAll(false).catch(() => {});
    }, 30_000);
    return () => clearInterval(t);
  }, [tokenReady, loadAll, toast]);

  useEffect(() => {
    const onHash = () => setRoute(readHashRoute());
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) setDrawerOpen(false);
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (tokenReady) { setDrawerOpen(false); setCmdOpen((o) => !o); }
      }
    };
    window.addEventListener("hashchange", onHash);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("keydown", onKey);
    };
  }, [tokenReady]);

  const navigate = useCallback((r: RouteId) => {
    setRoute(r);
    setDrawerOpen(false);
    if (location.hash !== `#${r}`) location.hash = r;
  }, []);

  const submitLogin = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const t = tokenInput.trim();
    if (!t) {
      setLoginErr("先填管理员令牌再进入");
      return;
    }
    setEntering(true);
    setLoginErr("");
    try {
      const ov = await adminApi.overview(t);
      setSavedToken(t);
      setOverview(ov);
      setTokenInput("");
      setTokenReady(true);
    } catch (err) {
      setLoginErr((err as Error).message || "进不去，请核对令牌");
    } finally {
      setEntering(false);
    }
  };

  if (!tokenReady) {
    return (
      <div className="login-stage">
        <div style={{ position: "fixed", right: 20, top: 20, zIndex: 10 }}>
          <PocketIconButton tooltip={dark ? "切换到浅色模式" : "切换到暗夜模式"} onClick={handleToggleTheme}>
            {dark ? <Sun size={17} /> : <Moon size={17} />}
          </PocketIconButton>
        </div>

        <form className="login-card" onSubmit={submitLogin}>
          <div style={{ display: "flex", justifyContent: "center", marginBottom: 14 }}>
            <XiaoyangOrb mood="hello" size={74} />
          </div>
          <h1 className="brand-title">
            Atmamis
          </h1>
          <div className="muted" style={{ fontSize: 13.5, marginBottom: 20 }}>
            小羊控制台 · 输入管理员令牌进入（仅保存在当前标签页）
          </div>

          <div className="stack" style={{ gap: 12 }}>
            <PocketInput
              mono
              type="password"
              autoComplete="off"
              aria-label="管理员令牌"
              aria-invalid={!!loginErr}
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="POCKET_ADMIN_TOKEN"
            />
            <PocketButton variant="primary" size="lg" type="submit" disabled={entering} style={{ width: "100%" }}>
              <ArrowRight size={16} />
              <span>{entering ? "验证中…" : "进入小羊控制台"}</span>
            </PocketButton>
          </div>

          <div
            style={{
              minHeight: 22,
              marginTop: 12,
              fontSize: 13,
              fontWeight: 700,
              color: "var(--blush-text)",
            }}
          >
            <span role="alert">{loginErr}</span>
          </div>
        </form>

      </div>
    );
  }

  const nonShell = (overview?.agentList ?? []).filter((a) => !a.isShell);
  const blockedCount = nonShell.filter((a) => a.status === "blocked").length;
  const pendingJoins = overview?.joins.length ?? 0;

  const heading = ROUTE_META.find(item => item.id === route)?.label;
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K";

  return (
    <div className="app-shell">
      <div
        className={`drawer-backdrop${drawerOpen ? " open" : ""}`}
        onClick={() => setDrawerOpen(false)}
      />

      {/* Sidebar */}
      <aside ref={navRef} id="workspace-nav" className={`sidebar${drawerOpen ? " open" : ""}`}>
        <div className="sidebar-panel">
          <div className="brand-header">
            <img className="brand-logo" src={assetUrl("brand/logo-160.webp")} alt="Atmamis" />
            <div className="grow">
              <h1 className="brand-title">Atmamis</h1>
              <div className="faint">管理控制台</div>
            </div>
          </div>

          <nav className="nav-list" aria-label="控制台导航">
            {ROUTE_META.map((item) => {
              const badge = item.id === "overview" && blockedCount ? blockedCount + " 待处理"
                : item.id === "devices" && pendingJoins ? pendingJoins + " 待配对" : null;
              return (
                <PocketButton variant="ghost"
                  aria-current={route === item.id ? "page" : undefined}
                  key={item.id}
                  type="button"
                  data-route={item.id}
                  className={`nav-btn${route === item.id ? " active" : ""}`}
                  onClick={() => navigate(item.id)}
                >
                  {ROUTE_ICON[item.id](17)}
                  <span>{item.label}</span>
                  {badge ? <span className="nav-badge num">{badge}</span> : null}
                </PocketButton>
              );
            })}
          </nav>

          <div className="sidebar-foot">
            <div className="server-info num">
              {overview ? <>
                <span>已运行 {fmtUptime(overview.startedAt)}</span>
                <span>v{overview.uiVersion || overview.version} · 协议 {overview.protocol}</span>
              </> : <span>连接中…</span>}
            </div>
            <PocketButton variant="ghost" className="nav-btn" onClick={() => logout("")}>
              <LogOut size={16} />退出登录
            </PocketButton>
          </div>
        </div>
      </aside>

      {/* Main Column */}
      <div className="main-col" inert={drawerOpen}>
        <header className="topbar">
          <div className="row grow" style={{ minWidth: 0 }}>
            <PocketIconButton
              ref={menuRef} aria-expanded={drawerOpen} aria-controls="workspace-nav"
              className="menu-mobile-btn"
              aria-label="菜单"
              onClick={() => setDrawerOpen((v) => !v)}
            >
              <Menu size={18} />
            </PocketIconButton>
            <div className="topbar-greeting grow">
              <h2 className="truncate">{heading}</h2>
            </div>
          </div>

          <div className="row" style={{ gap: 8 }}>
            <PocketButton variant="ghost" aria-label="快速跳转" className="cmd-trigger" onClick={() => setCmdOpen(true)}>
              <Search size={14} />
              <span className="cmd-label">快速跳转…</span>
              <kbd className="kbd">{shortcut}</kbd>
            </PocketButton>

            <PocketIconButton tooltip={dark ? "浅色模式" : "暗夜模式"} onClick={handleToggleTheme}>
              {dark ? <Sun size={17} /> : <Moon size={17} />}
            </PocketIconButton>

            <PocketButton
              variant="ghost"
              size="sm"
              className="refresh-console" aria-label="刷新"
              disabled={refreshing}
              onClick={() =>
                loadAll(true)
                  .then(() => toast("所有状态已刷新"))
                  .catch((e) => toast((e as Error).message, true))
              }
            >
              <RefreshCw size={14} className={refreshing ? "spin" : undefined} />
              <span>刷新</span>
            </PocketButton>
          </div>
        </header>

        <main key={route} className="page-content">
          {route === "overview" && overview ? (
            <OverviewView
              overview={overview}
              assistantName={config?.name || "小羊"}
              devices={devices}
              dark={dark}
              onReload={() => loadAll(false)}
              onGoVoice={() => navigate("voice")}
              onGoDevices={() => navigate("devices")}
            />
          ) : null}

          {route === "devices" && overview ? (
            <DevicesView
              devices={devices}
              joins={overview.joins}
              pairModalOpen={pairModalOpen}
              onPairModalChange={setPairModalOpen}
              onReload={() => loadAll(false)}
            />
          ) : null}

          {route === "models" && config ? (
            <ModelsView config={config} onConfigUpdated={(c) => setConfig(c)} />
          ) : null}

          {route === "voice" && config ? (
            <VoiceView
              config={config}
              onConfigUpdated={(c) => {
                setConfig(c);
                loadAll(false).catch(() => {});
              }}
            />
          ) : null}

          {route === "prompts" ? (
            <PromptsView prompts={prompts} onPromptsUpdated={setPrompts} />
          ) : null}

          {route === "logs" ? <LogsView devices={devices} /> : null}


        </main>
      </div>

      <CommandPalette
        open={cmdOpen}
        onOpenChange={setCmdOpen}
        agents={overview?.agentList ?? []}
        devices={devices}
        dark={dark}
        onNavigate={navigate}
        onToggleTheme={() => applyTheme(!dark)}
        onOpenPair={() => setPairModalOpen(true)}
      />
    </div>
  );
}

export function App() {
  return (
    <ToastProvider>
      <ConsoleInner />
    </ToastProvider>
  );
}
