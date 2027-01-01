import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleUserRound,
  Cloud,
  Copy,
  KeyRound,
  LogOut,
  Monitor,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import {
  isSameOfficialRelayServer,
  OFFICIAL_RELAY_DISPLAY_NAME,
  OFFICIAL_RELAY_REGION_BADGE,
  readOfficialRelayUrl,
  type PairResponse,
} from "@herdr-pocket/protocol";
import { copyToClipboard, defaultDeviceName, isH5Web, openExternalUrl } from "../lib/bridge";
import { isMockServer } from "../lib/mock";
import { applyAuthenticatedPairResponse, normalizeServer } from "../lib/relay";
import { settingsStore } from "../lib/store";
import {
  appAuthReturn,
  officialServerAddress,
  officialServerAuth as auth,
  prepareBrowserLogin,
  type OfficialLoginWindow,
  type OfficialProvider,
} from "../lib/officialServerAuth";
import { classifyAccountServerTarget } from "../lib/entryScreenMeta";
import { PocketBadge, PocketButton, PocketInput } from "./PocketUI";

const providerName: Record<OfficialProvider, string> = { google: "Google", github: "GitHub" };
const PROVIDER_DISPLAY_ORDER: readonly OfficialProvider[] = ["google", "github"];

/** Standard 4-color Google "G" mark. */
export function GoogleBrandIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 18 18"
      aria-hidden="true"
      data-testid="official-icon-google"
      style={{ flexShrink: 0, display: "block" }}
    >
      <path
        fill="#4285F4"
        d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.71-1.57 2.68-3.89 2.68-6.62Z"
      />
      <path
        fill="#34A853"
        d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.81.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.71H.96v2.33A9 9 0 0 0 9 18Z"
      />
      <path
        fill="#FBBC05"
        d="M3.97 10.71a5.41 5.41 0 0 1 0-3.42V4.96H.96a9 9 0 0 0 0 8.08l3.01-2.33Z"
      />
      <path
        fill="#EA4335"
        d="M9 3.58c1.32 0 2.51.45 3.44 1.35l2.58-2.58C13.46.89 11.43 0 9 0A9 9 0 0 0 .96 4.96l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58Z"
      />
    </svg>
  );
}

/** Standard monochrome GitHub Octocat mark adapting to Light/Dark surface color. */
export function GitHubBrandIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      data-testid="official-icon-github"
      style={{ flexShrink: 0, display: "block" }}
    >
      <path d="M8 0.5a7.5 7.5 0 0 0-2.37 14.62c.38.07.52-.16.52-.36v-1.28c-2.1.46-2.55-1.01-2.55-1.01-.34-.88-.84-1.11-.84-1.11-.69-.47.05-.46.05-.46.76.05 1.16.78 1.16.78.67 1.16 1.77.82 2.2.63.07-.49.26-.82.48-1.01-1.68-.19-3.44-.84-3.44-3.73 0-.82.3-1.5.78-2.03-.08-.19-.34-.96.07-2 0 0 .64-.2 2.09.78a7.2 7.2 0 0 1 3.8 0c1.45-.98 2.09-.78 2.09-.78.41 1.04.15 1.81.07 2 .49.53.78 1.21.78 2.03 0 2.9-1.77 3.54-3.45 3.72.27.23.51.7.51 1.41v2.09c0 .2.14.44.52.36A7.5 7.5 0 0 0 8 0.5Z" />
    </svg>
  );
}

function ProviderIcon({ provider }: { provider: OfficialProvider }) {
  return provider === "github" ? <GitHubBrandIcon /> : <GoogleBrandIcon />;
}

function prepareLogin(): OfficialLoginWindow {
  if (isH5Web()) return prepareBrowserLogin();
  return { callback: appAuthReturn, open: openExternalUrl, close() {} };
}

type Props = {
  server?: string | null;
  fixedServer?: string | null;
  introductory?: boolean;
  defaultExpanded?: boolean;
  autoConnectOnSignIn?: boolean;
  deviceName?: string;
  disabled?: boolean;
  onConnecting?: (busy: boolean) => void;
  onConnected?: (pair: PairResponse) => void;
};

export function OfficialServerLoginCard({
  server,
  fixedServer,
  introductory = false,
  defaultExpanded = false,
  autoConnectOnSignIn,
  deviceName,
  disabled,
  onConnecting,
  onConnected,
}: Props) {
  const configuredOfficial = readOfficialRelayUrl();
  const [switchingToOfficial, setSwitchingToOfficial] = useState(false);
  const lockedAddress = fixedServer
    ? officialServerAddress(fixedServer)
    : switchingToOfficial && configuredOfficial
      ? configuredOfficial
      : "";
  const isFixedOfficial = Boolean(lockedAddress);
  const shouldAutoConnect = autoConnectOnSignIn ?? isFixedOfficial;
  const effectiveServer = isFixedOfficial ? lockedAddress : server;
  const [owner] = useState(() => Symbol());
  const [expanded, setExpanded] = useState(() => Boolean(defaultExpanded || isFixedOfficial));
  const [edited, setEdited] = useState<string | null>(null);
  const [action, setAction] = useState<"viewer" | "code" | null>(null);
  const [issue, setIssue] = useState("");
  const [invite, setInvite] = useState<{ code: string; expiresAt: number } | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const connected = settingsStore.use((s) => s.server);
  const view = useSyncExternalStore(auth.subscribe, auth.snapshot, auth.snapshot);
  const mounted = useRef(false);
  const previousServer = useRef(effectiveServer);
  const autoProbedRef = useRef<string | null>(null);
  const previousPhaseRef = useRef(view.phase);
  const autoConnectedKeyRef = useRef<string | null>(null);
  const account = "account" in view ? view.account : null;
  const address = isFixedOfficial ? lockedAddress : (edited ?? officialServerAddress(server));
  const busy = disabled || Boolean(action) || view.phase === "signingOut";
  const activeServer = "server" in view ? view.server : (address || effectiveServer || "");
  const hasRealConnected = Boolean(connected && !isMockServer(connected));
  const alreadyOnTarget = Boolean(
    hasRealConnected && activeServer && normalizeServer(connected!) === normalizeServer(activeServer),
  );
  const isSwitchingFromOther = Boolean(hasRealConnected && !alreadyOnTarget);
  const confirmInSettings = hasRealConnected && autoConnectOnSignIn === false;
  const canOfferQuickSwitch = Boolean(
    !fixedServer &&
      !(confirmInSettings && account) &&
      !switchingToOfficial &&
      configuredOfficial &&
      !isSameOfficialRelayServer(server ?? connected, configuredOfficial),
  );
  const onConfiguredOfficial = Boolean(
    configuredOfficial && isSameOfficialRelayServer(activeServer || server || connected, configuredOfficial),
  );

  useEffect(() => {
    mounted.current = true;
    auth.checkExpiry();
    window.addEventListener("focus", auth.checkExpiry);
    return () => {
      mounted.current = false;
      window.removeEventListener("focus", auth.checkExpiry);
      auth.cancel(owner);
    };
  }, [owner]);

  useEffect(() => {
    if (previousServer.current !== effectiveServer) {
      previousServer.current = effectiveServer;
      autoProbedRef.current = null;
      auth.cancel(owner);
      setInvite(null);
      setIssue("");
    }
  }, [owner, effectiveServer]);

  useEffect(() => {
    if (!isFixedOfficial || !lockedAddress || account) return;
    if (autoProbedRef.current === lockedAddress) return;
    autoProbedRef.current = lockedAddress;
    if (auth.snapshot().phase === "idle") {
      void auth.probe(lockedAddress, owner, { silent: true });
    }
  }, [isFixedOfficial, lockedAddress, account, owner]);

  useEffect(() => {
    if (!account) {
      setIssue("");
      setInvite(null);
      setCopiedCode(false);
      autoConnectedKeyRef.current = null;
    }
  }, [account]);

  useEffect(() => {
    if (!invite) return;
    const clear = () => {
      if (invite.expiresAt <= Date.now()) setInvite(null);
    };
    const timer = setTimeout(clear, Math.max(0, invite.expiresAt - Date.now()));
    window.addEventListener("focus", clear);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", clear);
    };
  }, [invite]);

  const connect = useCallback(async () => {
    const snap = auth.snapshot();
    if (busy || snap.phase !== "signedIn") return;
    const curServer = settingsStore.get().server;
    if (confirmInSettings && (curServer !== connected || (lockedAddress && snap.server !== lockedAddress))) return;
    const sameServer = Boolean(
      curServer && !isMockServer(curServer) && normalizeServer(curServer) === normalizeServer(snap.server),
    );
    if (sameServer) return;
    setAction("viewer");
    setIssue("");
    onConnecting?.(true);
    try {
      const result = await auth.enrollViewer(owner, deviceName?.trim() || defaultDeviceName(), async (target, pair) => {
        if (!mounted.current) throw new Error();
        if (confirmInSettings && settingsStore.get().server !== curServer) throw new Error();
        await applyAuthenticatedPairResponse(target, pair, {
          isOfficial: isFixedOfficial || Boolean(configuredOfficial && isSameOfficialRelayServer(target, configuredOfficial)),
          account: { kind: "official", label: snap.account.name, provider: snap.account.provider },
        });
        if (settingsStore.get().server === target && settingsStore.get().deviceId === pair.device.id) {
          onConnected?.(pair);
        }
      });
      if (mounted.current) setIssue(result ?? "");
    } finally {
      if (mounted.current) {
        onConnecting?.(false);
        setAction(null);
      }
    }
  }, [busy, confirmInSettings, connected, deviceName, lockedAddress, onConnected, onConnecting, owner]);

  useEffect(() => {
    const prev = previousPhaseRef.current;
    previousPhaseRef.current = view.phase;
    if (!shouldAutoConnect || prev !== "checking" || view.phase !== "signedIn" || alreadyOnTarget || busy) return;
    const key = `${view.server}:${view.account.provider}:${view.account.expiresAt}`;
    if (autoConnectedKeyRef.current === key) return;
    autoConnectedKeyRef.current = key;
    void connect();
  }, [alreadyOnTarget, busy, connect, shouldAutoConnect, view]);

  const inviteComputer = async () => {
    if (busy) return;
    setAction("code");
    setIssue("");
    setCopiedCode(false);
    const result = await auth.issueHostCode(owner, (code, expiresAt) => setInvite({ code, expiresAt }));
    if (mounted.current) {
      setIssue(result ?? "");
      setAction(null);
    }
  };

  const copyInviteCode = async () => {
    if (!invite) return;
    const ok = await copyToClipboard(invite.code);
    if (ok && mounted.current) setCopiedCode(true);
  };

  const retryProbe = () => {
    if (busy) return;
    setIssue("");
    const target = isFixedOfficial ? lockedAddress : address;
    if (target) void auth.probe(target, owner);
  };

  const open = isFixedOfficial || expanded || Boolean(account);
  const message = issue || ("issue" in view && view.issue);
  const targetMeta = classifyAccountServerTarget(address || effectiveServer);
  const heading = isFixedOfficial ? (introductory ? "官方登录" : "官方服务器登录") : targetMeta.heading;
  const serverKind = isFixedOfficial ? "official" : targetMeta.kind;
  const cardClass = isFixedOfficial
    ? "choice-card primary column official-server-card official-server-card-primary"
    : "choice-card column h5-compact-secondary official-server-card";
  const connectLabel =
    action === "viewer"
      ? isSwitchingFromOther
        ? "正在切换…"
        : "正在连接…"
      : isSwitchingFromOther
        ? confirmInSettings ? "确认切换本机连接" : "一键切用官方香港服务器"
        : isFixedOfficial
          ? "连接此设备到官方服务器"
          : "连接此设备";

  const orderedProviders =
    view.phase === "ready"
      ? PROVIDER_DISPLAY_ORDER.filter((id) => view.providers.includes(id))
      : [];

  const inFlightStatusLabel =
    view.phase === "probing"
      ? "正在连接官方高速节点并读取登录方式…"
      : view.phase === "starting"
        ? `正在前往 ${providerName[view.provider]} 授权页…`
        : view.phase === "waiting"
          ? `请在弹出的 ${providerName[view.provider]} 页面完成授权，${confirmInSettings ? "返回后再确认是否切换" : "完成后将自动返回接入"}`
          : view.phase === "checking"
            ? confirmInSettings ? "正在核验账号，当前连接不变…" : "正在核验身份并签发本机加密连接…"
            : "";

  return (
    <section
      className={cardClass}
      data-testid="official-server-login"
      data-server-kind={serverKind}
      data-sensitive="true"
      aria-label={heading}
      style={{ gap: 11, overflowWrap: "anywhere" }}
    >
      <div className="official-card-head">
        <div className="row wrap" style={{ gap: 7, alignItems: "center", minWidth: 0 }}>
          <strong className="choice-title row" style={{ gap: 7 }}>
            <Cloud size={15} aria-hidden="true" />
            {heading}
          </strong>
          {isFixedOfficial ? (
            <span data-testid="official-hk-node-badge">
              <PocketBadge tone="pink">{introductory ? OFFICIAL_RELAY_REGION_BADGE : OFFICIAL_RELAY_DISPLAY_NAME}</PocketBadge>
            </span>
          ) : onConfiguredOfficial ? (
            <span data-testid="official-hk-node-badge">
              <PocketBadge tone="pink">{OFFICIAL_RELAY_REGION_BADGE}</PocketBadge>
            </span>
          ) : null}
        </div>
        {account ? (
          <PocketButton
            size="sm"
            variant="ghost"
            disabled={busy}
            data-testid="official-logout"
            onClick={() => void auth.logout()}
          >
            <LogOut size={14} />
            退出账号
          </PocketButton>
        ) : switchingToOfficial ? (
          <PocketButton
            size="sm"
            variant="ghost"
            disabled={busy}
            data-testid="official-quick-switch-back"
            onClick={() => {
              auth.cancel(owner);
              setSwitchingToOfficial(false);
            }}
          >
            <ArrowLeft size={14} />
            返回当前服务器
          </PocketButton>
        ) : isFixedOfficial ? null : (
          <PocketButton
            size="sm"
            variant="soft"
            aria-expanded={open}
            disabled={disabled}
            data-testid="official-login-toggle"
            onClick={() => {
              if (open) auth.cancel(owner);
              setExpanded(!open);
            }}
          >
            {open ? <ChevronDown size={14} /> : <CircleUserRound size={14} />}
            {open ? "收起" : "登录账号"}
          </PocketButton>
        )}
      </div>

      {canOfferQuickSwitch ? (
        <div className="official-quick-switch-strip" data-testid="official-quick-switch-banner">
          <div className="grow min-w-0">
            <div className="official-quick-switch-title">{OFFICIAL_RELAY_DISPLAY_NAME}</div>
            <div className="faint" style={{ fontSize: "calc(12px * var(--ts, 1))" }}>
              {confirmInSettings
                ? "登录不会更换连接。确认切换后，再选择要迁入的电脑和数据；可从档案切回自建服务器。"
                : "自建用户也可一键登录切用香港高速节点，端到端加密密钥仅留本机。"}
            </div>
          </div>
          <PocketButton
            size="sm"
            variant="primary"
            disabled={busy}
            data-testid="official-quick-switch-btn"
            onClick={() => {
              auth.cancel(owner);
              setExpanded(true);
              setSwitchingToOfficial(true);
            }}
          >
            <Cloud size={14} />
            {confirmInSettings ? "登录官方账号" : "一键切用官方香港服务器"}
          </PocketButton>
        </div>
      ) : null}

      {open ? (
        <>
          {isFixedOfficial && introductory && !isSwitchingFromOther ? (
            <details className="wf-node" data-testid="official-trust-line">
              <summary>连接官方高速节点 · 端到端加密</summary>
              <span className="mono wrap-anywhere" dir="ltr" data-testid="official-fixed-address">{lockedAddress}</span>
            </details>
          ) : isFixedOfficial ? (
            <div className="official-trust-strip" data-testid="official-trust-line">
              <div className="official-trust-copy">
                <ShieldCheck size={14} aria-hidden="true" className="official-trust-icon" />
                <span>
                  {isSwitchingFromOther
                    ? confirmInSettings ? "只授权登录，不切换连接、不迁移数据" : "连接官方高速节点 · 登录后自动签发本机凭证并切换"
                    : "连接官方高速节点 · 端到端加密，密钥仅留本机"}
                </span>
              </div>
              <div
                className="mono faint wrap-anywhere official-trust-addr"
                dir="ltr"
                data-testid="official-fixed-address"
              >
                {view.phase === "idle" ? lockedAddress : view.server}
              </div>
            </div>
          ) : view.phase === "idle" ? (
            <form
              className="stack"
              style={{ gap: 8 }}
              onSubmit={(event) => {
                event.preventDefault();
                if (!busy) void auth.probe(address, owner);
              }}
            >
              <label className="field">
                <span className="field-label">服务器地址</span>
                <PocketInput
                  aria-label="账号服务器地址"
                  placeholder="https://pocket.example.com"
                  data-testid="official-server-address"
                  autoComplete="off"
                  spellCheck={false}
                  value={address}
                  onChange={(event) => setEdited(event.target.value)}
                />
              </label>
              <div className="row wrap" style={{ justifyContent: "space-between", gap: 6 }}>
                <span className="muted">请确认这是你信任的服务器。</span>
                <PocketButton
                  type="submit"
                  size="sm"
                  disabled={busy || !address.trim()}
                  data-testid="official-probe"
                >
                  查看登录方式
                  <ArrowRight size={14} />
                </PocketButton>
              </div>
            </form>
          ) : (
            <div className="mono muted wrap-anywhere" dir="ltr">
              {view.server}
            </div>
          )}

          {view.phase === "idle" && isFixedOfficial ? (
            <div className="official-retry-bar">
              <span className="muted" style={{ fontSize: "calc(12.5px * var(--ts, 1))" }}>
                {message ? "官方节点暂时未响应，请重试。" : "准备就绪，点击检测 Google 与 GitHub 登录方式。"}
              </span>
              <PocketButton
                type="button"
                size="sm"
                variant="primary"
                disabled={busy}
                data-testid="official-probe"
                onClick={retryProbe}
              >
                <RefreshCw size={14} />
                {message ? "重试连接" : "检测登录方式"}
              </PocketButton>
            </div>
          ) : null}

          {view.phase === "ready" ? (
            <div className="official-oauth-actions" data-testid="official-oauth-actions">
              {orderedProviders.length === 0 ? (
                <span role="status" className="muted">
                  此服务器未开启账号登录，请使用配对码。
                </span>
              ) : null}
              {orderedProviders.map((id) => (
                <PocketButton
                  key={id}
                  variant={id === "github" && isFixedOfficial ? "primary" : "soft"}
                  className={`official-oauth-btn official-oauth-btn-${id}`}
                  disabled={busy}
                  data-testid={`official-login-${id}`}
                  aria-label={`使用 ${providerName[id]} 继续登录`}
                  onClick={(event) => {
                    // Opening the popup consumes activation. Don't forward that gesture to document shortcuts.
                    event.stopPropagation();
                    void auth.start(id, prepareLogin, owner);
                  }}
                >
                  <ProviderIcon provider={id} />
                  <span>使用 {providerName[id]} 登录</span>
                </PocketButton>
              ))}
              {!isFixedOfficial ? (
                <PocketButton
                  size="sm"
                  variant="ghost"
                  onClick={() => auth.cancel()}
                  data-testid="official-change-server"
                >
                  更改地址
                </PocketButton>
              ) : null}
            </div>
          ) : null}

          {view.phase !== "idle" && view.phase !== "ready" && !account ? (
            <div className="official-status-strip" data-testid="official-oauth-status">
              <RefreshCw size={14} aria-hidden="true" className="official-spin" />
              <span role="status" className="grow min-w-0">
                {inFlightStatusLabel}
              </span>
              <PocketButton
                size="sm"
                variant="ghost"
                data-testid="official-login-cancel"
                onClick={() => {
                  auth.cancel();
                  if (isFixedOfficial && lockedAddress) void auth.probe(lockedAddress, owner, { silent: true });
                }}
              >
                取消
              </PocketButton>
            </div>
          ) : null}

          {account ? (
            <div className="stack" style={{ gap: 10 }}>
              <div role="status" data-testid="official-account" className="official-account-box">
                <div className="row wrap" style={{ gap: 6, alignItems: "center" }}>
                  <ShieldCheck size={16} aria-hidden="true" />
                  <strong>{account.name} · 已登录</strong>
                  {confirmInSettings && isSwitchingFromOther ? <span dir="ltr" className="mono wrap-anywhere">{activeServer}</span> : null}
                  {alreadyOnTarget ? (
                    <span data-testid="official-connected-badge">
                      <PocketBadge tone="mint">
                        <CheckCircle2 size={12} />
                        已接入此服务器
                      </PocketBadge>
                    </span>
                  ) : null}
                </div>
                <div className="faint" style={{ fontSize: "calc(12px * var(--ts, 1))" }}>
                  已关联{" "}
                  {account.linked
                    .map(
                      (id) =>
                        providerName[id] +
                        (account.linked.length > 1 && id === account.provider ? "（当前）" : ""),
                    )
                    .join("、")}
                  {" · "}
                  {alreadyOnTarget
                    ? "账号与设备独立管理，退出账号不断开连接"
                    : isSwitchingFromOther
                      ? confirmInSettings
                        ? "仍在使用原服务器。确认后仅切换本机，不迁移电脑或数据；可从服务器档案切回。"
                        : "点击下方按钮为本机签发凭证并切用高速节点"
                      : "点击下方按钮即可为本机签发加密连接凭证"}
                </div>
              </div>
              <div className="row wrap" style={{ gap: 8 }}>
                {!alreadyOnTarget ? (
                  <PocketButton
                    variant="primary"
                    disabled={busy}
                    onClick={() => void connect()}
                    data-testid="official-connect-viewer"
                  >
                    <Monitor size={15} />
                    {connectLabel}
                  </PocketButton>
                ) : null}
                <PocketButton
                  disabled={busy}
                  variant="soft"
                  onClick={() => (invite ? setInvite(null) : void inviteComputer())}
                  data-testid="official-host-code"
                >
                  <KeyRound size={15} />
                  {invite ? "隐藏配对码" : action === "code" ? "正在生成…" : "生成电脑配对码"}
                </PocketButton>
              </div>
              {invite ? (
                <div className="official-code-strip">
                  <div className="grow min-w-0">
                    <strong className="mono" data-testid="official-host-code-value">
                      {invite.code}
                    </strong>
                    <div className="faint" style={{ fontSize: "calc(11.5px * var(--ts, 1))" }}>
                      在电脑终端运行 <code className="mono">atma up</code> 并输入，
                      {new Date(invite.expiresAt).toLocaleTimeString()} 前有效
                    </div>
                  </div>
                  <PocketButton size="sm" variant="soft" onClick={() => void copyInviteCode()}>
                    {copiedCode ? <Check size={13} /> : <Copy size={13} />}
                    {copiedCode ? "已复制" : "复制"}
                  </PocketButton>
                </div>
              ) : null}
            </div>
          ) : null}

          {message ? (
            <div role="alert" className="inline-alert official-alert-row" data-testid="official-oauth-error">
              <span className="grow min-w-0">{message}</span>
              {!account && view.phase !== "idle" ? (
                <PocketButton
                  size="sm"
                  variant="soft"
                  data-testid="official-oauth-retry"
                  onClick={retryProbe}
                >
                  <RefreshCw size={13} />
                  重试
                </PocketButton>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
