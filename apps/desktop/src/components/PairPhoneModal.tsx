import { useCallback, useEffect, useRef, useState } from "react";
import { Copy, RefreshCw, Smartphone } from "lucide-react";
import { matchedViewer } from "../lib/onboarding";
import { viewerInviteWebAddress, type DeviceKind, type PairCode } from "@herdr-pocket/protocol";
import { PocketButton, PocketModal, useToast } from "./PocketUI";
import { copyToClipboard, getLocalPairCode, isTauri, type LocalPairCode } from "../lib/bridge";
import { createPairCode, getActiveToken, normalizeServer } from "../lib/relay";
import { isMockServer } from "../lib/mock";
import { liveStore, settingsStore } from "../lib/store";
import { subscribeSecondTick } from "../lib/energyClock";
import { useWindowHidden } from "../lib/layout";

/** Hold duration (ms) showing the pairing success confirmation before fade-out begins. */
export const PAIR_SUCCESS_HOLD_MS = 1_100;
/** Fade-out transition duration (ms) matching `.pk-dialog.is-pair-closing` before closing the modal. */
export const PAIR_SUCCESS_FADE_MS = 300;
/** Total auto-dismiss duration (~1.4s = 1100ms hold + 300ms smooth fade-out). */
export const PAIR_SUCCESS_AUTO_CLOSE_MS = PAIR_SUCCESS_HOLD_MS + PAIR_SUCCESS_FADE_MS;
/** Reduced-motion auto-dismiss delay (ms): crisp static confirmation without fade animation. */
export const PAIR_SUCCESS_REDUCED_MOTION_CLOSE_MS = 900;

export interface PairSuccessAutoDismissOptions {
  reducedMotion: boolean;
  onStartFade: () => void;
  onClose: () => void;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

/**
 * Schedules the post-pairing modal fade-out and auto-close sequence with strict cancellation on
 * unmount/early close and instant reduced-motion fallback (zero dangling timers).
 */
export function schedulePairSuccessAutoDismiss(opts: PairSuccessAutoDismissOptions): () => void {
  const schedule = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = opts.clearTimer ?? ((id) => clearTimeout(id));
  let cancelled = false;
  let primaryTimer: ReturnType<typeof setTimeout> | null = null;
  let fadeTimer: ReturnType<typeof setTimeout> | null = null;

  if (opts.reducedMotion) {
    primaryTimer = schedule(() => {
      primaryTimer = null;
      if (!cancelled) opts.onClose();
    }, PAIR_SUCCESS_REDUCED_MOTION_CLOSE_MS);
  } else {
    primaryTimer = schedule(() => {
      primaryTimer = null;
      if (cancelled) return;
      opts.onStartFade();
      fadeTimer = schedule(() => {
        fadeTimer = null;
        if (!cancelled) opts.onClose();
      }, PAIR_SUCCESS_FADE_MS);
    }, PAIR_SUCCESS_HOLD_MS);
  }

  return () => {
    cancelled = true;
    if (primaryTimer !== null) {
      cancel(primaryTimer);
      primaryTimer = null;
    }
    if (fadeTimer !== null) {
      cancel(fadeTimer);
      fadeTimer = null;
    }
  };
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function useCountdown(until: number | null): number {
  const hidden = useWindowHidden();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until || hidden) return;
    setNow(Date.now());
    return subscribeSecondTick((ts) => setNow(ts));
  }, [until, hidden]);
  return until ? Math.max(0, until - now) : 0;
}

function mmss(ms: number): string {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export interface PairCodeFallbackOptions {
  server: string;
  token: string | null;
  kind: DeviceKind;
  allowLocalFallback: boolean;
  createRemote: (server: string, token: string, kind?: DeviceKind) => Promise<PairCode>;
  getLocal: () => Promise<LocalPairCode>;
}

/**
 * Issues a pairing code via the active viewer session first; if the webview/viewer HTTP call
 * fails (e.g. WKWebView ATS on plain `http://` relays or transient viewer auth loss) on desktop,
 * seamlessly falls back to the local hostd native `hostd_local_pair_code` path when targeting
 * the same relay server.
 */
export async function resolvePairCodeWithLocalFallback(opts: PairCodeFallbackOptions): Promise<PairCode> {
  const { server, token, kind, allowLocalFallback, createRemote, getLocal } = opts;
  let primaryErr: unknown = null;
  if (token || isMockServer(server)) {
    try {
      return await createRemote(server, token || "", kind);
    } catch (err) {
      primaryErr = err;
    }
  } else {
    primaryErr = new Error("请重新连接服务器");
  }

  if (allowLocalFallback && kind === "viewer" && !isMockServer(server)) {
    try {
      const local = await getLocal();
      if (local?.code && normalizeServer(local.server) === normalizeServer(server)) {
        return {
          code: local.code,
          link: local.link,
          expiresAt: local.expiresAt,
        };
      }
    } catch {
      // Keep primary error when local fallback is unavailable or points to a different relay.
    }
  }
  throw primaryErr instanceof Error ? primaryErr : new Error(String(primaryErr ?? "无法生成配对码"));
}

/** One request per visible invitation. Server, device kind or refresh changes invalidate all earlier replies. */
export function useInvitation(kind: DeviceKind, open = true) {
  const server = settingsStore.use(s => s.server);
  const deviceId = settingsStore.use(s => s.deviceId);
  const [generation, setGeneration] = useState(0);
  const issue = useCallback(() => setGeneration(n => n + 1), []);
  const scope = JSON.stringify([server, deviceId, kind, generation, open]);
  const [result, setResult] = useState<{scope: string; pair?: PairCode; qr?: string; error?: string}>();
  const isDemo = isMockServer(server);
  useEffect(() => {
    if (!open || !server) { setResult(undefined); return; }
    if (isDemo) { setResult({ scope }); return; }
    let active = true;
    void (async () => {
      // Let React tear down a superseded mount before issuing a single-use code.
      await Promise.resolve();
      if (!active) return;
      const pair = await resolvePairCodeWithLocalFallback({
        server,
        token: getActiveToken(server),
        kind,
        allowLocalFallback: isTauri(),
        createRemote: createPairCode,
        getLocal: getLocalPairCode,
      });
      if (!active) return;
      if (pair.link.startsWith("demo://")) {
        setResult({ scope, pair });
        return;
      }
      if (kind === "viewer" && (!viewerInviteWebAddress(pair) || !Number.isFinite(pair.expiresAt))) {
        setResult({ scope, error: "邀请地址无效，请重新获取" });
        return;
      }
      // A failed QR render must not strand an otherwise usable invitation.
      const qr = await import("qrcode")
        .then(QRCode => QRCode.toDataURL(pair.link, { width: 400, margin: 1, color: { dark: "#2B2236", light: "#FFFFFF" } }))
        .catch(() => undefined);
      if (active) setResult({ scope, pair, qr });
    })().catch(() => {
      if (active) setResult({scope, error: "无法生成配对码，请检查连接后重试"});
    });
    return () => { active = false; };
  }, [server, scope, kind, open, isDemo]);
  const current = result?.scope === scope ? result : undefined;
  const pair = current?.pair;
  const left = useCountdown(pair?.expiresAt ?? null);
  const expired = !!pair && (left <= 0 || pair.expiresAt <= Date.now());
  const remaining = expired ? "已过期" : `还剩 ${mmss(left)}`;
  return { server, isDemo: isDemo || Boolean(pair?.link?.startsWith("demo://")), pair, qr: current?.qr, error: current?.error, loading: !!server && !isDemo && open && !current, issue, expired, remaining };
}

export function PairPhonePanel({
  onNeedRelay,
  onPaired,
  onDone,
}: {
  onNeedRelay?: () => void;
  onPaired?: (name: string) => void;
  onDone?: () => void;
}) {
  const link = liveStore.use((s) => s.link);
  const { server, isDemo, pair, qr, error, loading, issue, expired, remaining } = useInvitation("viewer");
  const [copy, setCopy] = useState<{ pair: PairCode; status: "pending" | "copied" | "failed" }>();
  const address = pair && !expired && viewerInviteWebAddress(pair);
  const status = address && copy && copy.pair === pair ? copy.status : undefined;
  async function copyInvite() {
    if (!pair || !address || pair.expiresAt <= Date.now() || status === "pending") return;
    setCopy({ pair, status: "pending" });
    const ok = await copyToClipboard(address).catch(() => false);
    setCopy({ pair, status: ok ? "copied" : "failed" });
  }
  const deviceId = settingsStore.use(s => s.deviceId);
  const devices = liveStore.use(s => s.devices);
  const matched = matchedViewer(Object.values(devices), pair?.invitationId, deviceId);
  const pairedIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!matched) {
      pairedIdRef.current = null;
      return;
    }
    const key = matched.id || matched.name;
    if (pairedIdRef.current === key) return;
    pairedIdRef.current = key;
    onPaired?.(matched.name);
  }, [matched, onPaired]);
  if (matched) {
    return (
      <div className="pair-success-card" data-testid="pair-success-card" role="status" aria-live="polite">
        <div className="pair-success-badge" aria-hidden="true">
          <svg className="pair-success-svg" viewBox="0 0 28 28" fill="none">
            <circle className="pair-success-ring" cx="14" cy="14" r="11" strokeWidth="1.75" />
            <path
              className="pair-success-check"
              d="M9.2 14.3 12.6 17.6 19.1 10.8"
              strokeWidth="2.1"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
        <div className="pair-success-title">已配对 · {matched.name}</div>
        <div className="pair-success-sub">手机已接入当前中转，正在返回工作台…</div>
        {onDone ? (
          <PocketButton size="sm" variant="ghost" onClick={onDone}>
            立即返回
          </PocketButton>
        ) : null}
      </div>
    );
  }

  if (!server) {
    return (
      <div className="stack" style={{ alignItems: "center", textAlign: "center", padding: "12px 0" }}>
        <Smartphone size={28} />
        <div style={{ fontWeight: 800 }}>先连接中转服务器</div>
        <div className="muted" style={{ maxWidth: 340 }}>手机要通过同一个中转服务器才能看到这台电脑上的 Agent。</div>
        {onNeedRelay ? (
          <PocketButton variant="primary" onClick={onNeedRelay}>
            连接中转服务器
          </PocketButton>
        ) : null}
      </div>
    );
  }

  if (isDemo) {
    return (
      <div className="stack" data-testid="pair-demo-notice" role="status" style={{ alignItems: "center", textAlign: "center", padding: "12px 0", gap: 10 }}>
        <Smartphone size={28} />
        <div style={{ fontWeight: 800 }}>演示模式（模拟，不会连接真实设备）</div>
        <div className="muted" style={{ maxWidth: 360 }}>
          当前处于本地离线演示环境，不会生成可扫码的真实配对码或链接。连接你自己的真实中转服务器后，即可扫码接入手机或其他电脑。
        </div>
        {onNeedRelay ? (
          <PocketButton variant="primary" onClick={onNeedRelay}>
            去连接真实服务器
          </PocketButton>
        ) : null}
      </div>
    );
  }

  return (
    <div className="pair-phone" style={{ alignItems: "center", justifyContent: "center" }}>
      <div className="pair-qr" style={address && qr ? undefined : { background: "var(--surface-2)" }}>
        {address && qr ? <img src={qr} alt="手机配对二维码" /> : (
          <div className="pair-qr-empty" role="status" style={{ color: "var(--ink)" }}>
            {loading ? "正在生成…" : expired ? "邀请已过期" : "暂无二维码"}
          </div>
        )}
      </div>
      <div className="stack grow" style={{ gap: 10, minWidth: 0, width: "min(100%, 15rem)" }}>
        <div>在手机上打开 Atmamis 扫码，或在另一台设备的浏览器中打开邀请链接。</div>
        <div className="muted">接入后可以查看和操作此工作台。只发给你信任的人。</div>
        {address && <div className="num" style={{ fontVariantNumeric: "tabular-nums" }}>仅限一次 · {remaining}</div>}
        {error && <div role="alert" className="inline-alert">{error}</div>}
        {link !== "online" && <div className="muted">连接已断开，请检查网络。</div>}
        <div className="row wrap" style={{ gap: 8 }}>
          <PocketButton data-testid="viewer-invite-copy" disabled={!address || status === "pending"} onClick={copyInvite}>
            <Copy size={15} aria-hidden />
            <span>{status === "pending" ? "复制中…" : "复制链接"}</span>
          </PocketButton>
          <PocketButton data-testid="viewer-invite-refresh" variant="ghost" disabled={loading || status === "pending"} onClick={issue}>
            <RefreshCw size={15} aria-hidden />
            <span>{error || expired ? "重新获取" : "换一个码"}</span>
          </PocketButton>
        </div>
        {status === "copied" && <div role="status">已复制邀请链接</div>}
        {status === "failed" && <div role="alert">复制失败，请检查剪贴板权限或使用二维码。</div>}
        {address && pair && (
          <details key={pair.invitationId ?? pair.expiresAt}>
            <summary className="muted" style={{ cursor: "pointer" }}>手动输入配对码</summary>
            <div className="pair-code mono num" style={{ fontVariantNumeric: "tabular-nums" }}>{pair.code}</div>
          </details>
        )}
      </div>
    </div>
  );
}

export function PairPhoneModal({
  open,
  onOpenChange,
  onNeedRelay,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onNeedRelay?: () => void;
}) {
  const toast = useToast();
  const [closingAfterPair, setClosingAfterPair] = useState(false);
  const cancelAutoDismissRef = useRef<(() => void) | null>(null);
  const openRef = useRef(open);
  openRef.current = open;

  const clearAutoDismiss = useCallback(() => {
    cancelAutoDismissRef.current?.();
    cancelAutoDismissRef.current = null;
  }, []);

  useEffect(() => {
    if (!open) {
      clearAutoDismiss();
      setClosingAfterPair(false);
    }
    return () => {
      clearAutoDismiss();
    };
  }, [open, clearAutoDismiss]);

  const handleCloseNow = useCallback(() => {
    clearAutoDismiss();
    setClosingAfterPair(false);
    onOpenChange(false);
  }, [clearAutoDismiss, onOpenChange]);

  const handlePaired = useCallback(
    (name: string) => {
      if (!openRef.current) return;
      toast(`已连接手机 · ${name}`);
      clearAutoDismiss();
      cancelAutoDismissRef.current = schedulePairSuccessAutoDismiss({
        reducedMotion: prefersReducedMotion(),
        onStartFade: () => {
          if (openRef.current) setClosingAfterPair(true);
        },
        onClose: () => {
          cancelAutoDismissRef.current = null;
          setClosingAfterPair(false);
          if (openRef.current) onOpenChange(false);
        },
      });
    },
    [clearAutoDismiss, onOpenChange, toast],
  );

  return (
    <PocketModal
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          clearAutoDismiss();
          setClosingAfterPair(false);
        }
        onOpenChange(next);
      }}
      title="邀请设备加入"
      width={600}
      className={closingAfterPair ? "is-pair-closing" : ""}
      overlayClassName={closingAfterPair ? "is-pair-closing" : ""}
      dataTour="pair-phone-modal"
    >
      {open ? <PairPhonePanel onNeedRelay={onNeedRelay} onPaired={handlePaired} onDone={handleCloseNow} /> : null}
    </PocketModal>
  );
}
