import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ChevronLeft, Cookie, Search, ShieldCheck } from "lucide-react";
import * as PocketUI from "./PocketUI";
import { importCookies as importCookiesViaBridge } from "../lib/bridge";
import {
  autoCookieSync,
  makeAutoCookieTargetKey,
  readBrowserAutoCookieConfig,
  type AutoCookieSyncController,
  type AutoCookieTarget,
} from "../lib/autoCookieSync";
import { native, type CookieImportResult, type CookieSource } from "../lib/native";
import * as clientConfig from "../lib/config";
import { logger } from "../lib/log";
import { rpcCall } from "../lib/relay";

export interface CookieCdpTarget {
  hostId: string;
  spaceId: string;
  /** Inject directly into standalone CEF 158 CookieManager without requiring hostd bridge. */
  useCefDirect?: boolean;
  /** True when targeting an ephemeral CEF context that must stay isolated from global CEF cookies. */
  ephemeral?: boolean;
  onImported?: (count: number, sourceLabel: string) => void;
}

/** One sentence per import warning, each saying what to do next. */
export function describeImport(r: CookieImportResult, from: string): { summary: string; notes: string[] } {
  const siteCount =
    typeof r.domainCount === "number" && Number.isFinite(r.domainCount)
      ? r.domainCount
      : r.domains.filter((d) => d !== "*").length;
  const summary = `已从 ${from} 导入 ${r.imported} 个 Cookie（${siteCount} 个站点）${r.skipped ? `，跳过 ${r.skipped} 个` : ""}。`;
  const notes = r.warnings.map((w) => {
    switch (w.code) {
      case "app_bound":
        return `${w.count} 个用了 Chrome 127 起的“应用绑定加密”，别的程序读不出来，我们也不会去绕过它：这些网站请在内置浏览器里直接登录。`;
      case "session":
        return `${w.count} 个是关掉浏览器就失效的会话 Cookie，没有导入；需要的话勾选“也导入会话 Cookie”再导一次。`;
      case "expired":
        return `${w.count} 个已经过期，跳过了。`;
      default:
        return `${w.count} 个读不出来，跳过了；这些网站请在内置浏览器里直接登录。`;
    }
  });
  if (r.note) notes.push(r.note);
  return { summary, notes };
}

const bare = (d: string) => d.replace(/^\./, "").toLowerCase();

/** Whether a cookie domain belongs to the site at `host` (same site or a parent domain of it). */
function matchesHost(domain: string, host: string): boolean {
  const d = bare(domain);
  const h = host.toLowerCase();
  return h === d || h.endsWith(`.${d}`) || d.endsWith(`.${h}`);
}

type Domain = { domain: string; count: number };

export function CookieImportDialog({
  open,
  onOpenChange,
  currentHost,
  cdpTarget,
  autoSyncController,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  currentHost?: string;
  cdpTarget?: CookieCdpTarget;
  autoSyncController?: AutoCookieSyncController;
}) {
  const { PocketButton, PocketCheckbox, PocketInput, PocketModal, PocketSelect, PocketSwitch, useToast } = PocketUI;
  const toast = useToast();
  const supported = native.cookieImportSupported();
  const ctrl = autoSyncController ?? autoCookieSync;
  const autoSyncState = useSyncExternalStore(
    ctrl.subscribe,
    () => ctrl.getState(),
    () => ctrl.getState(),
  );
  const browserCfg = clientConfig.useClientConfig().browser;
  const autoCookieCfg = readBrowserAutoCookieConfig(browserCfg);
  const [sources, setSources] = useState<CookieSource[] | null>(null);
  const [source, setSource] = useState<CookieSource | null>(null);
  const [domains, setDomains] = useState<Domain[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [includeSession, setIncludeSession] = useState(true);
  const [busySourceId, setBusySourceId] = useState<string | null>(null);
  const [reauthBusy, setReauthBusy] = useState(false);
  const [result, setResult] = useState<{ summary: string; notes: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [storeKind, setStoreKind] = useState<"persistent" | "session" | null>(null);

  const busy = busySourceId !== null;
  const syncTargetKind: AutoCookieTarget = cdpTarget ? (cdpTarget.useCefDirect ? "cef" : "cdp") : "native";
  const syncSpaceId = cdpTarget
    ? cdpTarget.useCefDirect && !cdpTarget.ephemeral
      ? undefined
      : cdpTarget.spaceId
    : undefined;
  const currentTargetKey = makeAutoCookieTargetKey(syncTargetKind, syncSpaceId);
  const lastAutoRecord = autoSyncState.records[currentTargetKey] ?? autoSyncState.records["native"] ?? null;

  const autoSourceOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      { value: "auto", label: "自动（最近使用的本机浏览器）" },
      { value: "chrome", label: "优先 Google Chrome" },
    ];
    for (const s of sources ?? []) {
      if (!s.importable) continue;
      if (!opts.some((o) => o.value === s.id)) {
        opts.push({ value: s.id, label: s.label });
      }
    }
    if (!opts.some((o) => o.value === autoCookieCfg.autoImportSource)) {
      opts.push({ value: autoCookieCfg.autoImportSource, label: autoCookieCfg.autoImportSource });
    }
    return opts;
  }, [autoCookieCfg.autoImportSource, sources]);

  const handleReauthSync = async () => {
    setReauthBusy(true);
    setError(null);
    try {
      const outcome = await ctrl.syncTarget({
        target: syncTargetKind,
        ...(syncSpaceId ? { spaceId: syncSpaceId } : {}),
        isLocalHost: true,
        trigger: "manual",
        interactive: true,
        force: true,
        reloadPanels: false,
      });
      if (outcome.status === "synced") {
        toast(`已从 ${outcome.sourceLabel || "本机浏览器"} 同步 ${outcome.imported ?? 0} 个 Cookie`);
      } else if (outcome.status === "unchanged") {
        toast("本机浏览器登录态已是最新");
      } else if (outcome.status === "permission_denied") {
        setError(outcome.reason || "钥匙串仍未授权，请在系统弹窗中允许访问后重试");
      } else if (outcome.status === "error" && outcome.reason) {
        setError(outcome.reason);
      }
    } finally {
      setReauthBusy(false);
    }
  };

  const domainPickerSeqRef = useRef(0);

  useEffect(() => {
    if (!open) return;
    domainPickerSeqRef.current += 1;
    setSource(null);
    setDomains(null);
    setResult(null);
    setError(null);
    setBusySourceId(null);
    if (!supported) return;
    void native.listCookieSources().then(setSources, () => setSources([]));
    void native.browserStoreKind().then(setStoreKind, () => setStoreKind(null));
  }, [open, supported]);

  useEffect(() => {
    if (!open || !supported) return;
    const refreshSources = () => {
      void native.listCookieSources().then(setSources).catch(() => {});
    };
    const offPerms = native.onPermissionsChanged(refreshSources);
    window.addEventListener("focus", refreshSources);
    return () => {
      offPerms();
      window.removeEventListener("focus", refreshSources);
    };
  }, [open, supported]);

  const openDomainPicker = (s: CookieSource) => {
    const seq = ++domainPickerSeqRef.current;
    setSource(s);
    setDomains(null);
    setResult(null);
    setError(null);
    setFilter("");
    // Host names only: nothing is decrypted yet, so no Keychain prompt here.
    void native.listCookieDomains(s.id).then(
      (list) => {
        if (domainPickerSeqRef.current !== seq) return;
        setDomains(list);
        setPicked(new Set(currentHost ? list.filter((d) => matchesHost(d.domain, currentHost)).map((d) => d.domain) : []));
      },
      (e: Error) => {
        if (domainPickerSeqRef.current !== seq) return;
        setDomains([]);
        setError(`${e.message}。`);
      },
    );
  };

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (domains ?? []).filter((d) => !q || d.domain.toLowerCase().includes(q));
  }, [domains, filter]);

  const toggle = (domain: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(domain)) next.delete(domain);
      else next.add(domain);
      return next;
    });

  const deliverCookies = async (
    s: CookieSource,
    targetDomains: string[],
    withSession: boolean,
  ): Promise<CookieImportResult> => {
    if (!cdpTarget) {
      return native.importCookies({ sourceId: s.id, domains: targetDomains, includeSession: withSession });
    }
    if (cdpTarget.useCefDirect) {
      const res = await native.importCookiesToCef({
        sourceId: s.id,
        domains: targetDomains,
        includeSession: withSession,
        ...(cdpTarget.ephemeral ? { spaceId: cdpTarget.spaceId } : {}),
      });
      if (res.imported > 0) {
        cdpTarget.onImported?.(res.imported, s.label);
      }
      return res;
    }
    const res = await native.injectCookiesToLocalCdpSpace({
      sourceId: s.id,
      domains: targetDomains,
      includeSession: withSession,
      spaceId: cdpTarget.spaceId,
      sourceLabel: s.label,
    });
    if (res.imported > 0) {
      void rpcCall(
        cdpTarget.hostId,
        "browser.act",
        { op: "reload", actor: "user", spaceId: cdpTarget.spaceId },
        10_000,
      ).catch(() => {});
      cdpTarget.onImported?.(res.imported, s.label);
    }
    return res;
  };

  const fullImport = async (s: CookieSource) => {
    setBusySourceId(s.id);
    setError(null);
    setResult(null);
    try {
      const r = await deliverCookies(s, ["*"], includeSession);
      const d = describeImport(r, s.label);
      setResult(d);
      toast(d.summary);
      const sites = r.domainCount ?? r.domains.filter((x) => x !== "*").length;
      logger.info("cookie", `full imported ${r.imported}, skipped ${r.skipped}, sites ${sites} from ${s.browser}${cdpTarget ? " (cdp)" : ""}`);
    } catch (e) {
      const msg = (e as Error).message;
      setError(msg);
      logger.warn("cookie", `full import from ${s.browser} failed: ${msg}`);
    } finally {
      setBusySourceId(null);
    }
  };

  const importJsonFile = async () => {
    setBusySourceId("__file__");
    setError(null);
    setResult(null);
    try {
      const r = await importCookiesViaBridge({
        file: true,
        includeSession,
        ...(cdpTarget ? { spaceId: cdpTarget.spaceId, useCefDirect: cdpTarget.useCefDirect } : {}),
      });
      if (cdpTarget && r.imported > 0) {
        if (!cdpTarget.useCefDirect) {
          void rpcCall(
            cdpTarget.hostId,
            "browser.act",
            { op: "reload", actor: "user", spaceId: cdpTarget.spaceId },
            10_000,
          ).catch(() => {});
        }
        cdpTarget.onImported?.(r.imported, "Cookie 文件");
      }
      const d = describeImport(r, "JSON 文件");
      setResult(d);
      toast(d.summary);
      logger.info("cookie", `file imported ${r.imported}, skipped ${r.skipped}, sites ${r.domainCount ?? 0}`);
    } catch (e) {
      const msg = (e as Error).message;
      if (!/取消/.test(msg)) {
        setError(msg);
        logger.warn("cookie", `file cookie import failed: ${msg}`);
      }
    } finally {
      setBusySourceId(null);
    }
  };

  const run = async (all: boolean) => {
    if (!source) return;
    const list = all ? ["*"] : [...picked];
    if (!list.length) return;
    setBusySourceId(source.id);
    setError(null);
    setResult(null);
    try {
      const r = await deliverCookies(source, list.map((d) => (d === "*" ? "*" : bare(d))), includeSession);
      const d = describeImport(r, source.label);
      setResult(d);
      toast(d.summary);
      const sites = r.domainCount ?? r.domains.filter((x) => x !== "*").length;
      logger.info("cookie", `imported ${r.imported}, skipped ${r.skipped}, sites ${sites} from ${source.browser}${cdpTarget ? " (cdp)" : ""}`);
    } catch (e) {
      const msg = (e as Error).message;
      setError(msg);
      logger.warn("cookie", `import from ${source.browser} failed: ${msg}`);
    } finally {
      setBusySourceId(null);
    }
  };

  const total = domains?.length ?? 0;
  const firstImportable = sources?.find((s) => s.importable) ?? null;

  return (
    <PocketModal
      open={open}
      onOpenChange={onOpenChange}
      title={cdpTarget ? "导入本机浏览器登录态" : "导入浏览器数据"}
      subtitle={
        cdpTarget
          ? "一键全量导入本机 Chrome / Edge / Arc / Firefox / Safari 等浏览器的全部网站 Cookie"
          : "一键全量导入本机其他浏览器里的全部网站登录态到内置浏览器"
      }
      width={540}
    >
      <div className="stack" style={{ gap: 12 }}>
        <div className="inline-alert soft">
          <ShieldCheck size={16} />
          <span>只读这台电脑上的浏览器，Cookie 只存在本机，不会上传。macOS 在导入时会弹一次钥匙串授权，点“允许”即可。</span>
        </div>
        {storeKind === "session" ? (
          <div className="inline-alert">这台 Mac 的系统版本较旧：导入的 Cookie 只保留到关闭内置浏览器为止。</div>
        ) : null}

        {supported ? (
          <div className="choice-card column" style={{ gap: 10 }}>
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 12 }}>
              <div className="grow" style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 700 }}>自动同步本机浏览器登录态</div>
                <div className="faint">启动与切回应用时自动检测变更并静默同步，不强制刷新已打开页面</div>
              </div>
              <PocketSwitch
                checked={autoCookieCfg.autoImportCookies}
                label="自动同步本机浏览器登录态"
                onCheckedChange={(next) => {
                  void clientConfig.setConfig("browser.autoImportCookies", next).then(
                    () => {
                      if (next) {
                        void ctrl.syncTarget({
                          target: syncTargetKind,
                          ...(syncSpaceId ? { spaceId: syncSpaceId } : {}),
                          isLocalHost: true,
                          trigger: "manual",
                          interactive: false,
                          reloadPanels: false,
                        });
                      }
                    },
                    (e: Error) => toast(e.message, true),
                  );
                }}
              />
            </div>
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 12 }}>
              <span className="faint" style={{ flexShrink: 0 }}>
                自动同步来源
              </span>
              <div style={{ minWidth: 200, maxWidth: 280, flex: "0 1 260px" }}>
                <PocketSelect
                  size="sm"
                  ariaLabel="自动同步来源"
                  value={autoCookieCfg.autoImportSource}
                  disabled={!autoCookieCfg.autoImportCookies}
                  options={autoSourceOptions}
                  onValueChange={(next) => {
                    void clientConfig.setConfig("browser.autoImportSource", next).catch((e: Error) =>
                      toast(e.message, true),
                    );
                  }}
                />
              </div>
            </div>
            {autoSyncState.permissionDenied ? (
              <div
                className="inline-alert"
                role="status"
                style={{ justifyContent: "space-between", alignItems: "center", gap: 10 }}
              >
                <span style={{ minWidth: 0 }}>钥匙串未授权，本会话已暂停自动同步</span>
                <PocketButton
                  size="sm"
                  variant="primary"
                  disabled={busy || reauthBusy}
                  onClick={() => void handleReauthSync()}
                >
                  {reauthBusy ? "同步中…" : "重新授权并同步"}
                </PocketButton>
              </div>
            ) : lastAutoRecord ? (
              <div className="faint" role="status">
                最近自动同步：{lastAutoRecord.sourceLabel || lastAutoRecord.sourceId}（{lastAutoRecord.imported} 个 Cookie，
                {lastAutoRecord.domains} 个站点）
              </div>
            ) : null}
          </div>
        ) : null}

        {!supported ? (
          <div className="muted">导入 Cookie 需要 Herdr Pocket 桌面版。</div>
        ) : !source ? (
          sources === null ? (
            <div className="muted">正在查找这台电脑上的浏览器…</div>
          ) : sources.length === 0 ? (
            <div className="stack" style={{ gap: 8 }}>
              <div className="muted">没找到本机已安装的浏览器配置（支持 Chrome、Edge、Brave、Arc、Chromium、Vivaldi、Firefox、Safari 等），可从 JSON 文件导入或直接在内置浏览器里登录。</div>
              <div className="row" style={{ justifyContent: "flex-end" }}>
                <PocketButton size="sm" variant="soft" disabled={busy} onClick={() => void importJsonFile()}>
                  {busySourceId === "__file__" ? "导入中…" : "从 JSON 文件导入"}
                </PocketButton>
              </div>
            </div>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {currentHost && firstImportable ? (
                <div className="inline-alert soft" style={{ justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                  <span style={{ minWidth: 0 }}>
                    当前打开 <strong>{currentHost}</strong>，可一键全量导入全部网站登录态：
                  </span>
                  <PocketButton
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    onClick={() => void fullImport(firstImportable)}
                  >
                    {busySourceId === firstImportable.id ? "全量导入中…" : `从 ${firstImportable.label} 全量导入`}
                  </PocketButton>
                </div>
              ) : null}
              <div className="faint">选择浏览器配置，一键全量导入所有网站 Cookie</div>
              {sources.map((s) => (
                <div key={s.id} className="choice-card">
                  <Cookie size={16} />
                  <div className="grow" style={{ minWidth: 0 }}>
                    <div className="truncate" style={{ fontWeight: 700 }}>
                      {s.label}
                    </div>
                    {s.note ? <div className="faint">{s.note}</div> : null}
                  </div>
                  {s.importable ? (
                    <div className="row" style={{ gap: 6, flexShrink: 0 }}>
                      <PocketButton
                        size="sm"
                        variant="primary"
                        disabled={busy}
                        onClick={() => void fullImport(s)}
                      >
                        {busySourceId === s.id ? "导入中…" : "全量导入"}
                      </PocketButton>
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => openDomainPicker(s)}
                      >
                        按站点筛选
                      </PocketButton>
                    </div>
                  ) : s.settings === "fullDiskAccess" ? (
                    <PocketButton
                      size="sm"
                      variant="soft"
                      onClick={() => {
                        void native.openPermissionSettings("fullDiskAccess", true);
                      }}
                    >
                      去开启权限
                    </PocketButton>
                  ) : null}
                </div>
              ))}
              <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <div
                  role="button"
                  tabIndex={0}
                  className="cookie-domain plain"
                  onClick={() => setIncludeSession((v) => !v)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setIncludeSession((v) => !v);
                    }
                  }}
                >
                  <PocketCheckbox checked={includeSession} onCheckedChange={setIncludeSession} ariaLabel="也导入会话 Cookie" />
                  <span>也导入会话 Cookie（关掉浏览器就失效的那种）</span>
                </div>
                <PocketButton size="sm" variant="ghost" disabled={busy} onClick={() => void importJsonFile()}>
                  {busySourceId === "__file__" ? "导入中…" : "JSON 文件…"}
                </PocketButton>
              </div>
            </div>
          )
        ) : (
          <div className="stack" style={{ gap: 10 }}>
            <button className="back-link" onClick={() => setSource(null)}>
              <ChevronLeft size={16} />
              <span>返回浏览器列表（现在：{source.label}）</span>
            </button>
            <div className="faint">按站点筛选导入（也可直接全量导入全部网站）{currentHost ? `，已预选当前打开的 ${currentHost}` : ""}</div>
            {domains === null ? (
              <div className="muted">正在读取网站列表…</div>
            ) : total === 0 ? (
              <div className="muted">这个浏览器配置里没有 Cookie。</div>
            ) : (
              <>
                <div className="cookie-filter">
                  <Search size={14} />
                  <PocketInput placeholder={`在 ${total} 个网站里筛选`} value={filter} onChange={(e) => setFilter(e.target.value)} />
                </div>
                <div className="cookie-domains" role="group" aria-label="网站">
                  {shown.slice(0, 200).map((d) => {
                    const checked = picked.has(d.domain);
                    return (
                      <div
                        key={d.domain}
                        role="button"
                        tabIndex={0}
                        className="cookie-domain"
                        onClick={() => toggle(d.domain)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            toggle(d.domain);
                          }
                        }}
                      >
                        <PocketCheckbox checked={checked} onCheckedChange={() => toggle(d.domain)} ariaLabel={`选择 ${bare(d.domain)}`} />
                        <span className="grow truncate mono">{bare(d.domain)}</span>
                        <span className="faint num">{d.count}</span>
                      </div>
                    );
                  })}
                  {shown.length > 200 ? <div className="faint">还有 {shown.length - 200} 个，输入网址筛选。</div> : null}
                </div>
                <div
                  role="button"
                  tabIndex={0}
                  className="cookie-domain plain"
                  onClick={() => setIncludeSession((v) => !v)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setIncludeSession((v) => !v);
                    }
                  }}
                >
                  <PocketCheckbox checked={includeSession} onCheckedChange={setIncludeSession} ariaLabel="也导入会话 Cookie" />
                  <span>也导入会话 Cookie（关掉浏览器就失效的那种）</span>
                </div>
                <div className="row wrap" style={{ gap: 8, justifyContent: "flex-end" }}>
                  <PocketButton size="sm" variant="soft" disabled={busy || picked.size === 0} onClick={() => void run(false)}>
                    {busy ? "导入中…" : picked.size ? `仅导入已选 ${picked.size} 个站点` : "先勾选站点"}
                  </PocketButton>
                  <PocketButton size="sm" variant="primary" disabled={busy} onClick={() => void run(true)}>
                    {busy ? "导入中…" : `全量导入全部 ${total} 个站点`}
                  </PocketButton>
                </div>
              </>
            )}
          </div>
        )}

        {result ? (
          <div className="choice-card primary column">
            <div style={{ fontWeight: 800 }}>{result.summary}</div>
            {result.notes.map((n) => (
              <div key={n} className="faint">
                {n}
              </div>
            ))}
          </div>
        ) : null}
        {error ? <div className="inline-alert">{error}</div> : null}
      </div>
    </PocketModal>
  );
}

export function CookieImportButton({
  size = "sm",
  compact = false,
  currentHost,
  cdpTarget,
}: {
  size?: "sm" | "md";
  compact?: boolean;
  currentHost?: string;
  cdpTarget?: CookieCdpTarget;
}) {
  const { PocketButton } = PocketUI;
  const [open, setOpen] = useState(false);
  const mode = clientConfig.useClientConfig().browser.cookieImport;
  if (mode === "off") return null;
  const label = cdpTarget ? "导入 Chrome / 本机浏览器登录态" : "导入其他浏览器 Cookie";
  return (
    <>
      <PocketButton
        size={size}
        variant="soft"
        aria-label={compact ? label : undefined}
        title={compact ? label : undefined}
        onClick={() => setOpen(true)}
      >
        <Cookie size={14} />
        {compact ? null : <span>{cdpTarget ? "导入登录态…" : "导入浏览器数据…"}</span>}
      </PocketButton>
      <CookieImportDialog open={open} onOpenChange={setOpen} currentHost={currentHost} cdpTarget={cdpTarget} />
    </>
  );
}
