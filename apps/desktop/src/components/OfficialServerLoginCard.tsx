import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowRight, ChevronDown, CircleUserRound, Cloud, KeyRound, LogOut, Monitor, ShieldCheck } from "lucide-react";
import type { PairResponse } from "@herdr-pocket/protocol";
import { defaultDeviceName, isH5Web, openExternalUrl } from "../lib/bridge";
import { applyAuthenticatedPairResponse } from "../lib/relay";
import { settingsStore } from "../lib/store";
import {
  appAuthReturn, officialServerAddress, officialServerAuth as auth, prepareBrowserLogin,
  type OfficialLoginWindow, type OfficialProvider,
} from "../lib/officialServerAuth";
import { classifyAccountServerTarget } from "../lib/entryScreenMeta";
import { PocketButton, PocketInput } from "./PocketUI";

const providerName: Record<OfficialProvider, string> = { github: "GitHub", google: "Google" };

function prepareLogin(): OfficialLoginWindow {
  if (isH5Web()) return prepareBrowserLogin();
  return { callback: appAuthReturn, open: openExternalUrl, close() {} };
}

type Props = {
  server?: string | null;
  fixedServer?: string | null;
  defaultExpanded?: boolean;
  deviceName?: string;
  disabled?: boolean;
  onConnecting?: (busy: boolean) => void;
  onConnected?: (pair: PairResponse) => void;
};

export function OfficialServerLoginCard({
  server,
  fixedServer,
  defaultExpanded = false,
  deviceName,
  disabled,
  onConnecting,
  onConnected,
}: Props) {
  const lockedAddress = fixedServer ? officialServerAddress(fixedServer) : "";
  const isFixedOfficial = Boolean(lockedAddress);
  const effectiveServer = isFixedOfficial ? lockedAddress : server;
  const [owner] = useState(() => Symbol());
  const [expanded, setExpanded] = useState(() => Boolean(defaultExpanded || isFixedOfficial));
  const [edited, setEdited] = useState<string | null>(null);
  const [action, setAction] = useState<"viewer" | "code" | null>(null);
  const [issue, setIssue] = useState("");
  const [invite, setInvite] = useState<{ code: string; expiresAt: number } | null>(null);
  const connected = settingsStore.use(s => s.server);
  const view = useSyncExternalStore(auth.subscribe, auth.snapshot, auth.snapshot);
  const mounted = useRef(false);
  const previousServer = useRef(effectiveServer);
  const autoProbedRef = useRef<string | null>(null);
  const account = "account" in view ? view.account : null;
  const address = isFixedOfficial ? lockedAddress : (edited ?? officialServerAddress(server));
  const busy = disabled || Boolean(action) || view.phase === "signingOut";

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
      auth.cancel(owner);
      setInvite(null);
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
    if (!account) { setIssue(""); setInvite(null); }
  }, [account]);
  useEffect(() => {
    if (!invite) return;
    const clear = () => { if (invite.expiresAt <= Date.now()) setInvite(null); };
    const timer = setTimeout(clear, Math.max(0, invite.expiresAt - Date.now()));
    window.addEventListener("focus", clear);
    return () => { clearTimeout(timer); window.removeEventListener("focus", clear); };
  }, [invite]);

  const connect = async () => {
    if (busy || settingsStore.get().server) return;
    setAction("viewer");
    setIssue("");
    onConnecting?.(true);
    try {
      const result = await auth.enrollViewer(owner, deviceName?.trim() || defaultDeviceName(), async (target, pair) => {
        if (!mounted.current || settingsStore.get().server) throw new Error();
        await applyAuthenticatedPairResponse(target, pair);
        if (settingsStore.get().server === target && settingsStore.get().deviceId === pair.device.id) onConnected?.(pair);
      });
      if (mounted.current) setIssue(result ?? "");
    } finally {
      if (mounted.current) { onConnecting?.(false); setAction(null); }
    }
  };

  const inviteComputer = async () => {
    if (busy) return;
    setAction("code");
    setIssue("");
    const result = await auth.issueHostCode(owner, (code, expiresAt) => setInvite({ code, expiresAt }));
    if (mounted.current) { setIssue(result ?? ""); setAction(null); }
  };

  const open = isFixedOfficial || expanded || Boolean(account);
  const message = issue || ("issue" in view && view.issue);
  const targetMeta = classifyAccountServerTarget(address || effectiveServer);
  const heading = isFixedOfficial ? "官方服务器登录" : targetMeta.heading;
  const serverKind = isFixedOfficial ? "official" : targetMeta.kind;
  const cardClass = isFixedOfficial
    ? "choice-card primary column"
    : "choice-card column h5-compact-secondary";
  return (
    <section className={cardClass} data-testid="official-server-login" data-server-kind={serverKind} data-sensitive="true"
      aria-label={heading} style={{ gap: 10, overflowWrap: "anywhere" }}>
      <div className="row wrap" style={{ justifyContent: "space-between", gap: 6 }}>
        <strong className="choice-title row" style={{ gap: 7 }}>
          <Cloud size={16} aria-hidden="true" />{heading}
        </strong>
        {account ? (
          <PocketButton size="sm" variant="ghost" disabled={busy} data-testid="official-logout"
            onClick={() => void auth.logout()}><LogOut size={14} />退出账号</PocketButton>
        ) : isFixedOfficial ? null : (
          <PocketButton size="sm" variant="soft" aria-expanded={open} disabled={disabled}
            data-testid="official-login-toggle" onClick={() => {
              if (open) auth.cancel(owner);
              setExpanded(!open);
            }}>
            {open ? <ChevronDown size={14} /> : <CircleUserRound size={14} />}{open ? "收起" : "登录账号"}
          </PocketButton>
        )}
      </div>
      {open && <>
        {view.phase === "idle" ? (
          isFixedOfficial ? (
            <div className="stack" style={{ gap: 8 }}>
              <div className="mono muted wrap-anywhere" dir="ltr" data-testid="official-fixed-address">{lockedAddress}</div>
              <div className="row wrap" style={{ justifyContent: "space-between", gap: 6 }}>
                <span className="muted">登录官方账号即可一键接入设备，端到端加密密钥始终保存在本机。</span>
                <PocketButton type="button" size="sm" variant="primary" disabled={busy} data-testid="official-probe"
                  onClick={() => void auth.probe(lockedAddress, owner)}>
                  查看登录方式<ArrowRight size={14} />
                </PocketButton>
              </div>
            </div>
          ) : (
            <form className="stack" style={{ gap: 8 }} onSubmit={event => {
              event.preventDefault();
              if (!busy) void auth.probe(address, owner);
            }}>
              <label className="field">
                <span className="field-label">服务器地址</span>
                <PocketInput aria-label="账号服务器地址" placeholder="https://pocket.example.com"
                  data-testid="official-server-address" autoComplete="off" spellCheck={false}
                  value={address} onChange={event => setEdited(event.target.value)} />
              </label>
              <div className="row wrap" style={{ justifyContent: "space-between", gap: 6 }}>
                <span className="muted">请确认这是你信任的服务器。</span>
                <PocketButton type="submit" size="sm" disabled={busy || !address.trim()} data-testid="official-probe">
                  查看登录方式<ArrowRight size={14} />
                </PocketButton>
              </div>
            </form>
          )
        ) : (
          <div className="mono muted wrap-anywhere" dir="ltr" data-testid={isFixedOfficial ? "official-fixed-address" : undefined}>{view.server}</div>
        )}
        {view.phase === "ready" && (
          <div className="row wrap" style={{ gap: 8 }}>
            {view.providers.length === 0 && <span role="status">此服务器未开启账号登录，请使用配对码。</span>}
            {view.providers.map(id => (
              <PocketButton key={id} variant={isFixedOfficial ? "primary" : "soft"} disabled={busy} data-testid={"official-login-" + id}
                onClick={event => {
                  // Opening the popup consumes activation. Don't forward that gesture to the editor's clipboard listener.
                  event.stopPropagation();
                  void auth.start(id, prepareLogin, owner);
                }}>
                <KeyRound size={15} />{providerName[id]} 登录
              </PocketButton>
            ))}
            {!isFixedOfficial && (
              <PocketButton size="sm" variant="ghost" onClick={() => auth.cancel()} data-testid="official-change-server">
                更改地址
              </PocketButton>
            )}
          </div>
        )}
        {view.phase !== "idle" && view.phase !== "ready" && !account && (
          <div className="row wrap" style={{ gap: 8 }}>
            <span role="status">{view.phase === "probing" ? "正在读取登录方式…" :
              view.phase === "starting" ? "正在打开授权页…" : view.phase === "waiting" ?
                "请在浏览器中授权，完成后回到这里。" : "正在核对登录身份…"}</span>
            <PocketButton size="sm" variant="ghost" data-testid="official-login-cancel"
              onClick={() => auth.cancel()}>取消</PocketButton>
          </div>
        )}
        {account && (
          <>
            <div role="status" data-testid="official-account" className="stack" style={{ gap: 4 }}>
              <strong className="row wrap" style={{ gap: 6 }}>
                <ShieldCheck size={16} />{account.name} · 已登录
              </strong>
              <span>已关联 {account.linked.map(id => providerName[id] + (account.linked.length > 1 && id === account.provider ? "（当前）" : "")).join("、")}</span>
              <span className="muted">{connected ? "账号登录与设备连接相互独立。退出账号不会断开设备。" :
                "仅登录了账号，尚未连接此设备。你也可以继续使用配对码。"}</span>
            </div>
            <div className="row wrap" style={{ gap: 8 }}>
              {!connected && (
                <PocketButton disabled={busy} onClick={() => void connect()} data-testid="official-connect-viewer">
                  <Monitor size={15} />{action === "viewer" ? "正在连接…" : "连接此设备"}
                </PocketButton>
              )}
              <PocketButton disabled={busy} variant="soft" onClick={() => invite ? setInvite(null) : void inviteComputer()}
                data-testid="official-host-code">
                <KeyRound size={15} />{invite ? "隐藏配对码" : action === "code" ? "正在生成…" : "生成电脑配对码"}
              </PocketButton>
            </div>
            {invite && <div className="stack" style={{ gap: 5 }}>
              <strong className="mono" data-testid="official-host-code-value">{invite.code}</strong>
              <span className="muted">仅在你自己的电脑上输入，{new Date(invite.expiresAt).toLocaleTimeString()} 前有效。</span>
            </div>}
          </>
        )}
        {message && <div role="alert" className="inline-alert">{message}</div>}
      </>}
    </section>
  );
}
