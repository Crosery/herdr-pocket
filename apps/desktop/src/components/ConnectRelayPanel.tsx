import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { AlertCircle, ArrowRight, Camera, ChevronDown, ChevronRight, ExternalLink, Fingerprint, ImageUp, Laptop, Link2, ScanLine, ShieldCheck } from "lucide-react";
import { parsePairInput, parseViewerInvite, readOfficialRelayUrl, RELEASE_REPO, type IdentityHintResponse, type PairResponse } from "@herdr-pocket/protocol";
import { PocketBadge, PocketButton, PocketInput, useToast } from "./PocketUI";
import { parseServerAddressSmartInput } from "../lib/connectionDiagnosticsModel";
import { decodeQrImageFile, extractScannedPair, H5QrScannerModal, type ScannedPairPayload } from "./H5QrScannerModal";
import { defaultDeviceName, getHostdStatus, isH5Web, openExternalUrl, type HostdLocalStatus } from "../lib/bridge";
import {
  fetchIdentityHint,
  inferRelayUrlFromLocation,
  isPasskeySupported,
  recognizeWebDevice,
  reconfirmWithPasskey,
  trySilentReconfirm,
} from "../lib/h5Identity";
import { isMockServer } from "../lib/mock";
import {
  applyAuthenticatedPairResponse,
  completePairing,
  normalizeServer,
  pairWithLocalHost,
} from "../lib/relay";
import { settingsStore } from "../lib/store";
import { OfficialServerLoginCard } from "./OfficialServerLoginCard";
import { logger } from "../lib/log";
import "../styles/entry-polish.css";

export const RELAY_EXPLAINER = "使用邀请链接，或填写服务器地址和配对码。";
export const RELAY_DEPLOY_DOCS = `https://github.com/${RELEASE_REPO}/tree/main/docs/deploy`;

/**
 * The ways to reach a relay: local herdr-pocket login, browser H5 camera QR scan and Passkey
 * identity recovery, a pasted invite, or a typed address and pair code.
 */
export function ConnectRelayPanel({
  onConnected,
  initialError,
  initialHint = null,
  autoFocus = false,
  hideDeviceBanner = false,
  onboarding = false,
  fromQuickSetup = false,
}: {
  onConnected?: (res?: PairResponse) => void;
  initialError?: string | null;
  initialHint?: IdentityHintResponse | null;
  autoFocus?: boolean;
  hideDeviceBanner?: boolean;
  onboarding?: boolean;
  fromQuickSetup?: boolean;
}) {
  const toast = useToast();
  const h5 = isH5Web();
  const lastServer = settingsStore.use((s) => s.lastServer);
  const recognized = useMemo(() => (h5 ? recognizeWebDevice() : null), [h5]);
  const officialRelayUrl = readOfficialRelayUrl();
  const hasOfficialRelay = !onboarding && Boolean(officialRelayUrl);
  const [entry, setEntry] = useState<"invite" | "code">("invite");
  const [local, setLocal] = useState<HostdLocalStatus | null>(null);
  const [server, setServer] = useState(() => (lastServer && !isMockServer(lastServer) ? lastServer : "") || (h5 && typeof window !== "undefined" ? inferRelayUrlFromLocation(window.location) : ""));
  const [code, setCode] = useState("");
  const [name, setName] = useState(() => defaultDeviceName());
  const [paste, setPaste] = useState("");
  const [busy, setBusy] = useState<"local" | "manual" | "reconfirm" | "scan" | "official" | null>(null);
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [manualOpen, setManualOpen] = useState(() => Boolean(initialError) || hasOfficialRelay);
  const [advancedOpen, setAdvancedOpen] = useState(() => Boolean(initialError));
  const [hint, setHint] = useState<IdentityHintResponse | null>(initialHint);
  const [scannerOpen, setScannerOpen] = useState(false);
  const qrFileRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const check = useCallback(async () => {
    if (h5) return;
    const status = await getHostdStatus();
    if (!mountedRef.current) return;
    setLocal(status);
    if (status?.configured && status.server) setServer((cur) => cur || status.server!);
    if (!status?.configured) setManualOpen(true);
  }, [h5]);

  useEffect(() => {
    void check();
  }, [check]);

  useEffect(() => {
    setError(initialError ?? null);
    if (initialError && hasOfficialRelay) setAdvancedOpen(true);
  }, [initialError, hasOfficialRelay]);

  useEffect(() => {
    if (initialHint) setHint(initialHint);
  }, [initialHint]);

  const normServer = normalizeServer(server);

  useEffect(() => {
    if (!h5 || !normServer || isMockServer(normServer)) return;
    let cancelled = false;
    void fetchIdentityHint(normServer).then((next) => {
      if (!cancelled && next) setHint(next);
    });
    return () => {
      cancelled = true;
    };
  }, [h5, normServer]);

  const handlePaste = (val: string) => {
    setPaste(val);
    const parsed = /:\/\//.test(val) ? parseViewerInvite(val) : parsePairInput(val);
    if (parsed) {
      if (parsed.server) setServer(parsed.server);
      setCode(parsed.code);
      setError(null);
      toast("已识别服务器地址和配对码");
    }
  };

  const fail = (err: unknown) => {
    const msg = (typeof err === "string" ? err : (err as Error)?.message) || "连接失败";
    setError(msg);
    logger.warn("connect", msg);
  };

  const connectLocal = async () => {
    setBusy("local");
    setError(null);
    try {
      const res = await pairWithLocalHost(name);
      toast("已用这台电脑的登录连上中转服务器");
      onConnected?.(res);
    } catch (err) {
      fail(err);
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const reconfirmIdentity = async () => {
    if (!normServer || isMockServer(normServer)) {
      return setError("先填写实际中转服务器地址再恢复本机身份");
    }
    setBusy("reconfirm");
    setError(null);
    try {
      let res: PairResponse | null = null;
      if (isPasskeySupported() && (hint?.passkeyLinked || !hint?.anchored)) {
        res = await reconfirmWithPasskey(normServer);
      } else {
        res = await trySilentReconfirm(normServer);
        if (!res && isPasskeySupported()) {
          res = await reconfirmWithPasskey(normServer);
        }
      }
      if (!res) {
        throw new Error("当前浏览器尚未在此服务器上保存或绑定可验证身份，请先扫码或输入一次配对码完成绑定");
      }
      await applyAuthenticatedPairResponse(normServer, res);
      toast("已确认本机设备身份");
      onConnected?.(res);
    } catch (err) {
      fail(err);
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleScanned = async (parsed: ScannedPairPayload) => {
    const targetServer = normalizeServer(parsed.server || server);
    if (!targetServer) {
      throw new Error("二维码未包含服务器地址，请先在下方填写服务器地址后再扫码");
    }
    if (!onboarding) { setServer(targetServer); setCode(parsed.code); }
    setBusy("scan");
    setError(null);
    try {
      const res = await completePairing(targetServer, parsed.code, name.trim() || defaultDeviceName(), "qr");
      if (mountedRef.current) setScannerOpen(false);
      toast("扫码连接成功");
      onConnected?.(res);
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const onPickQrFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusy("scan");
    setError(null);
    try {
      const raw = await decodeQrImageFile(file);
      if (!raw) {
        setError("图片里未识别到清晰的二维码，请换一张清晰截图或完整二维码图片");
        return;
      }
      const parsed = extractScannedPair(raw, typeof window !== "undefined" ? window.location.href : undefined);
      if (!parsed) {
        setError("识别到的二维码不是 Atmamis 配对码");
        return;
      }
      await handleScanned(parsed);
    } catch (err) {
      fail(err);
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    // The two drafts are independent. Never pair using fields hidden in the other tab.
    const viaInvite = onboarding && entry === "invite";
    const invite = viaInvite ? parseViewerInvite(paste) : null;
    if (viaInvite && !invite?.server) return setError("请粘贴完整的邀请链接，只有配对码时请改用手动配对。");
    const address = (invite?.server ?? server).trim();
    const pairingCode = (invite?.code ?? code).trim();
    if (!address || isMockServer(address)) return setError("请填写服务器地址");
    if (!pairingCode) return setError("先填配对码：在已登录的设备上点“扫码连接手机”，或在电脑终端运行 atma invite 生成");
    setBusy("manual");
    setError(null);
    try {
      // The relay's log records whether the code came from a pasted invite or was typed.
      const fromLink = onboarding ? viaInvite : parsePairInput(paste)?.code?.toUpperCase() === code.trim().toUpperCase();
      const res = await completePairing(address, pairingCode, name.trim() || defaultDeviceName(), fromLink ? "link" : "typed");
      if (!onboarding) toast("连接成功");
      onConnected?.(res);
    } catch (err) {
      const msg = (err as Error)?.message ?? "";
      fail(
        /配对码|expired|过期|invalid[_ ]code/i.test(msg)
          ? "邀请无效或已过期，请让对方重新生成邀请。"
          : err,
      );
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const localReady = !h5 && Boolean(local?.configured);
  const showH5Recovery = h5 && Boolean(normServer) && !isMockServer(normServer) && Boolean(hint?.anchored || hint?.passkeyLinked || isPasskeySupported());

  const codeFields = (
    <>
      <label className="field">
        <span className="field-label">服务器地址</span>
        <PocketInput
          placeholder="https://pocket.example.com"
          autoFocus={onboarding && autoFocus}
          data-testid="connect-server-input"
          value={server}
          onChange={(e) => {
            const nextVal = e.target.value;
            setError(null);
            const smart = parseServerAddressSmartInput(nextVal);
            if (smart) {
              if (!onboarding) setPaste(nextVal);
              setServer(smart.server);
              setCode(smart.code);
              toast("已自动识别服务器地址和配对码");
            } else {
              setServer(nextVal);
            }
          }}
        />
      </label>
      <label className="field">
        <span className="field-label">配对码</span>
        <PocketInput data-testid="onboarding-code" mono placeholder="MEOW-4821" value={code} onChange={(e) => { setCode(e.target.value.toUpperCase()); setError(null); }} />
      </label>
    </>
  );

  const selectEntry = (next: "invite" | "code") => {
    if (next === entry) return;
    setEntry(next);
    setError(null);
  };

  const selfHostedSections = (
    <>
      {h5 && !onboarding ? (
        <div className="choice-card primary column h5-choice-stack" data-testid="h5-qr-connect-card">
          <div className="choice-card-copy">
            <div className="choice-title">摄像头扫码连接</div>
            <div className="faint wrap-anywhere">扫描配对二维码，或从相册选二维码截图。</div>
          </div>
          <input
            ref={qrFileRef}
            type="file"
            accept="image/*"
            style={{ display: "none" }}
            aria-label="选择二维码图片连接"
            onChange={(e) => void onPickQrFile(e)}
          />
          <div className="choice-card-actions">
            <PocketButton variant="primary" disabled={busy !== null} onClick={() => setScannerOpen(true)}>
              <Camera size={15} />
              <span>{busy === "scan" ? "正在连接…" : "打开摄像头扫码"}</span>
            </PocketButton>
            <PocketButton variant="soft" disabled={busy !== null} onClick={() => qrFileRef.current?.click()}>
              <ImageUp size={15} />
              <span>选二维码图片</span>
            </PocketButton>
          </div>
        </div>
      ) : null}

      {localReady && !onboarding ? (
        <div className="choice-card primary">
          <div className="grow">
            <div className="choice-title">用这台电脑的登录一键连接</div>
            <div className="faint wrap-anywhere">
              这台电脑已登录 atma（{local?.deviceName || "本机"} · {local?.server}）
            </div>
          </div>
          <PocketButton variant="primary" disabled={busy !== null} onClick={() => void connectLocal()}>
            <Laptop size={15} />
            <span>{busy === "local" ? "正在连接…" : "一键连接"}</span>
          </PocketButton>
        </div>
      ) : null}

      {onboarding ? (
        <form className="wf-pair" onSubmit={submit} aria-label="连接工作台">
          {entry === "invite" ? (
            <>
              {fromQuickSetup ? <p className="wf-sub">复制终端里 <code>link=</code> 后的完整邀请地址。</p> : <>
                <p className="wf-sub">在已连接的设备上打开「连接手机」，获取邀请。</p>
                <PocketButton variant="soft" className="wf-scan-entry" data-testid="onboarding-scan"
                  disabled={busy !== null} onClick={() => { setError(null); setScannerOpen(true); }}>
                  <ScanLine aria-hidden />
                  <span><strong>扫码连接</strong><small>使用摄像头或选择二维码图片</small></span>
                  <ChevronRight size={17} aria-hidden />
                </PocketButton>
                <div className="wf-either"><span>或使用邀请地址</span></div>
              </>}
              <label className="wf-address">
                <Link2 size={17} aria-hidden />
                <PocketInput autoFocus={autoFocus || fromQuickSetup} aria-label="邀请地址" autoComplete="off"
                  data-testid="onboarding-invite" spellCheck={false} placeholder="粘贴邀请地址" value={paste}
                  onChange={e => { setPaste(e.target.value); setError(null); }} />
              </label>
            </>
          ) : codeFields}
          {error && <div className="wf-entry-error" role="alert">{error}</div>}
          <PocketButton size="lg" type="submit" disabled={busy !== null} data-testid="onboarding-pair">
            {busy === "manual" ? "正在连接…" : "连接工作台"} <ArrowRight size={16} />
          </PocketButton>
          <div className="wf-pair-options">
            <PocketButton variant="ghost" size="sm" className="wf-text-btn" disabled={busy !== null}
              data-testid={entry === "invite" ? "onboarding-use-code" : "onboarding-use-invite"}
              onClick={() => selectEntry(entry === "invite" ? "code" : "invite")}>
              {entry === "invite" ? "用配对码连接" : "返回邀请地址"}
            </PocketButton>
            <details className="wf-device">
              <summary>设备名称</summary>
              <label className="field">
                <span className="field-label">在其他设备上显示为</span>
                <PocketInput value={name} onChange={e => setName(e.target.value)} />
              </label>
            </details>
          </div>
          {localReady && <PocketButton variant="ghost" onClick={() => void connectLocal()} disabled={busy !== null}>
            使用本机已有的登录
          </PocketButton>}
          {initialError && (
            <PocketButton variant="ghost" className="wf-text-btn" onClick={() => void openExternalUrl(RELAY_DEPLOY_DOCS)}>
              如何搭建服务器 <ExternalLink size={13} />
            </PocketButton>
          )}
        </form>
      ) : (
        <div className="choice-card column" data-testid="h5-manual-connect-card">
          <button type="button" className="choice-toggle" onClick={() => setManualOpen((v) => !v)} aria-expanded={manualOpen}>
            {manualOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            <span className="choice-title">{localReady ? "连接别的服务器" : "填写邀请链接或配对码"}</span>
          </button>
          {manualOpen ? (
            <form className="stack" style={{ gap: 12 }} onSubmit={submit}>
              <label className="field">
                <span className="field-label">粘贴邀请链接（最省事）</span>
                <PocketInput
                  autoFocus={autoFocus && !localReady && !hasOfficialRelay}
                  placeholder="https://pocket.example.com/p/MEOW-4821"
                  value={paste}
                  onChange={(e) => handlePaste(e.target.value)}
                />
                <span className="field-hint">别人发给你的链接或整段邀请文字都可以，会自动识别地址和配对码。</span>
              </label>
              <div className="field-grid">
                {codeFields}
              </div>
              <label className="field">
                <span className="field-label">这台设备叫什么</span>
                <PocketInput value={name} onChange={(e) => setName(e.target.value)} />
                <span className="field-hint">会显示在其他设备的“设备”列表里，之后可以改。</span>
              </label>
              <div className="row wrap" style={{ justifyContent: "space-between" }}>
                <button type="button" className="link-btn" onClick={() => void openExternalUrl(RELAY_DEPLOY_DOCS)}>
                  <ExternalLink size={13} />
                  <span>还没有中转服务器？看部署说明</span>
                </button>
                <PocketButton variant={localReady || hasOfficialRelay ? "soft" : "primary"} type="submit" disabled={busy !== null}>
                  <Link2 size={15} />
                  <span>{busy === "manual" ? "正在连接…" : "连接"}</span>
                  <ArrowRight size={15} />
                </PocketButton>
              </div>
            </form>
          ) : null}
        </div>
      )}

      {showH5Recovery ? (
        <div
          className={`choice-card h5-compact-secondary${hint?.anchored || hint?.passkeyLinked ? " primary" : ""}`}
          data-testid="h5-passkey-recovery-card"
        >
          <div className="grow min-w-0">
            <div className="choice-title">
              {hint?.deviceName ? `通行密钥恢复（${hint.deviceName}）` : "通行密钥回到原身份"}
            </div>
            {hint?.anchored && !hint?.passkeyLinked ? (
              <div className="faint wrap-anywhere">沿用本机原设备 ID，不产生重复设备。</div>
            ) : null}
          </div>
          <PocketButton
            size="sm"
            variant={hint?.anchored || hint?.passkeyLinked ? "primary" : "soft"}
            disabled={busy !== null}
            onClick={() => void reconfirmIdentity()}
          >
            <Fingerprint size={14} />
            <span>{busy === "reconfirm" ? "验证中…" : hint?.anchored && !hint?.passkeyLinked ? "一键恢复" : "通行密钥登录"}</span>
          </PocketButton>
        </div>
      ) : null}
    </>
  );

  return (
    <div className="stack h5-connect-stack" style={{ gap: 10 }}>
      {error && !onboarding ? (
        <div className="inline-alert" role="alert">
          <AlertCircle size={16} />
          <span>{error}</span>
        </div>
      ) : null}

      {!onboarding && !hideDeviceBanner && recognized ? (
        <div className="h5-device-banner">
          <ShieldCheck size={15} className="h5-device-icon" />
          <div className="grow min-w-0">
            <div className="row wrap" style={{ gap: 6, alignItems: "center" }}>
              <span style={{ fontWeight: 700, fontSize: "calc(13px * var(--ts, 1))" }}>已识别当前设备</span>
              <PocketBadge tone="pink">{recognized.name}</PocketBadge>
            </div>
            <div className="faint" style={{ fontSize: "calc(12px * var(--ts, 1))", marginTop: 2 }}>
              将自动适配{recognized.formFactor === "desktop" ? "桌面多窗格" : "手机/平板触控"}界面。
            </div>
          </div>
        </div>
      ) : null}

      {hasOfficialRelay ? (
        <>
          <OfficialServerLoginCard
            fixedServer={officialRelayUrl}
            defaultExpanded
            autoConnectOnSignIn
            deviceName={name}
            disabled={busy !== null}
            onConnecting={active => setBusy(active ? "official" : null)}
            onConnected={onConnected}
          />
          <div className="choice-card column" data-testid="self-hosted-advanced">
            <button
              type="button"
              className="choice-toggle"
              data-testid="self-hosted-advanced-toggle"
              onClick={() => setAdvancedOpen((v) => !v)}
              aria-expanded={advancedOpen}
            >
              {advancedOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              <span className="choice-title">高级</span>
              <span className="faint" style={{ fontSize: "calc(12px * var(--ts, 1))", marginLeft: 4 }}>
                使用自建服务器 / 配对码
              </span>
            </button>
            {advancedOpen ? (
              <div className="stack" style={{ gap: 10 }} data-testid="self-hosted-advanced-body">
                {selfHostedSections}
              </div>
            ) : null}
          </div>
        </>
      ) : (
        selfHostedSections
      )}

      {(h5 || onboarding) && scannerOpen ? (
        <H5QrScannerModal
          open={scannerOpen}
          onOpenChange={setScannerOpen}
          parseInvite={onboarding ? parseViewerInvite : undefined}
          onScanned={handleScanned}
        />
      ) : null}
    </div>
  );
}
