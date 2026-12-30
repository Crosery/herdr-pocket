/**
 * Reusable two-step zero-terminal managed OAuth / device-code login card.
 * Shared across StatusQuotaStrip's QuotaQuickSwitchSection and Settings QuotasPane.
 */

import { memo, useCallback, useEffect, useRef, useState } from "react";
import { Copy, ExternalLink, LogIn, RefreshCw, X } from "lucide-react";
import type { ManagedAccountProvider, RegisteredAccountView } from "@herdr-pocket/protocol";
import { PocketButton, PocketInput, useToast } from "./PocketUI";
import {
  ACCOUNT_LOGIN_POLL_INTERVAL_MS,
  pollManagedAccountLogin,
  startManagedAccountLogin,
  type AccountsLoginSessionView,
} from "../lib/accountRecoveryClient";
import type { HostQuotaTarget } from "../lib/hostQuotasStore";
import { copyToClipboard, openExternalUrl } from "../lib/bridge";

export const MANAGED_PROVIDER_DISPLAY_NAMES: Readonly<Record<ManagedAccountProvider, string>> = {
  google: "Antigravity / Gemini",
  codex: "Codex",
  claude: "Claude",
};

export interface AccountInlineLoginCardProps {
  host: HostQuotaTarget;
  provider: ManagedAccountProvider;
  /** Optional preset alias (e.g. re-authenticating an expired slot). */
  initialLabel?: string;
  /** When true, skips the optional alias input step and starts `accounts.loginStart` immediately. */
  autoStart?: boolean;
  onCancel: () => void;
  onCompleted?: (captured?: RegisteredAccountView) => void;
}

export const AccountInlineLoginCard = memo(function AccountInlineLoginCard({
  host,
  provider,
  initialLabel = "",
  autoStart = false,
  onCancel,
  onCompleted,
}: AccountInlineLoginCardProps) {
  const toast = useToast();
  const [alias, setAlias] = useState(initialLabel);
  const [session, setSession] = useState<AccountsLoginSessionView | null>(null);
  const [starting, setStarting] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedOnceRef = useRef(false);

  const stopPolling = useCallback(() => {
    if (pollRef.current !== null) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  useEffect(() => () => stopPolling(), [stopPolling]);

  const beginLogin = useCallback(
    async (labelOverride?: string) => {
      stopPolling();
      setStarting(true);
      try {
        const cleanLabel = (labelOverride ?? alias).trim() || undefined;
        const created = await startManagedAccountLogin(host, provider, cleanLabel);
        setSession(created);
        if (created.status === "completed") {
          const who = created.capturedAccount?.maskedEmail || created.capturedAccount?.label || provider;
          toast(`已登记账号：${who}`);
          onCompleted?.(created.capturedAccount);
          return;
        }
        if (created.status === "starting" || created.status === "awaiting_user") {
          pollRef.current = setInterval(() => {
            void pollManagedAccountLogin(host, created.sessionId)
              .then((next) => {
                setSession(next);
                if (next.status !== "starting" && next.status !== "awaiting_user") {
                  stopPolling();
                  if (next.status === "completed") {
                    const who = next.capturedAccount?.maskedEmail || next.capturedAccount?.label || provider;
                    toast(`已登记账号：${who}`);
                    onCompleted?.(next.capturedAccount);
                  } else if (next.status === "failed" || next.status === "expired") {
                    toast(next.error || "登录未完成，请重试", true);
                  }
                }
              })
              .catch(() => stopPolling());
          }, ACCOUNT_LOGIN_POLL_INTERVAL_MS);
        }
      } catch (err) {
        toast(err instanceof Error ? err.message : "启动托管登录失败", true);
      } finally {
        setStarting(false);
      }
    },
    [alias, host, onCompleted, provider, stopPolling, toast],
  );

  useEffect(() => {
    if (!autoStart || startedOnceRef.current) return;
    startedOnceRef.current = true;
    void beginLogin(initialLabel);
  }, [autoStart, beginLogin, initialLabel]);

  const handleClose = useCallback(() => {
    stopPolling();
    const cur = session;
    setSession(null);
    if (cur && (cur.status === "starting" || cur.status === "awaiting_user")) {
      void pollManagedAccountLogin(host, cur.sessionId, true).catch(() => undefined);
    }
    onCancel();
  }, [host, onCancel, session, stopPolling]);

  const providerName = MANAGED_PROVIDER_DISPLAY_NAMES[provider];
  const waiting = Boolean(session && (session.status === "starting" || session.status === "awaiting_user"));

  return (
    <div className="qqs-login-box" data-testid="managed-login-inline-panel" data-provider={provider} role="status">
      <div className="qqs-login-head">
        <span className="qqs-login-title truncate">
          {!session
            ? `登录 ${providerName} 新账号`
            : waiting
              ? `等待完成 ${providerName} 登录…`
              : session.status === "completed"
                ? "登录成功并已自动登记"
                : session.error || "登录已结束"}
        </span>
        <button type="button" className="qqs-micro-close" aria-label="取消登录" onClick={handleClose}>
          <X size={12} />
        </button>
      </div>

      {!session ? (
        <div className="qqs-login-step1">
          <PocketInput
            value={alias}
            placeholder="别名（可选，如：个人 / 工作）"
            aria-label="新账号别名"
            onChange={(e) => setAlias(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !starting) {
                e.preventDefault();
                void beginLogin();
              } else if (e.key === "Escape") {
                e.preventDefault();
                handleClose();
              }
            }}
          />
          <PocketButton
            size="sm"
            variant="primary"
            data-testid="managed-login-start-btn"
            disabled={starting}
            onClick={() => void beginLogin()}
          >
            {starting ? <RefreshCw size={12} className="spin" /> : <LogIn size={12} />}
            <span>{starting ? "拉起中…" : "开始登录"}</span>
          </PocketButton>
        </div>
      ) : (
        <>
          {session.instruction ? <div className="qqs-login-note">{session.instruction}</div> : null}
          {session.userCode ? (
            <div className="qqs-login-code-row" data-testid="managed-login-user-code">
              <span className="qqs-login-code mono">{session.userCode}</span>
              <PocketButton
                size="sm"
                variant="ghost"
                onClick={() =>
                  void copyToClipboard(session.userCode!).then((ok) =>
                    toast(ok ? "设备码已复制" : "复制失败", !ok),
                  )
                }
              >
                <Copy size={11} />
                <span>复制码</span>
              </PocketButton>
            </div>
          ) : null}
          {session.authUrl ? (
            <div className="qqs-login-actions">
              <PocketButton
                size="sm"
                variant="primary"
                data-testid="managed-login-open-url-btn"
                onClick={() => void openExternalUrl(session.authUrl!)}
              >
                <ExternalLink size={11} />
                <span>打开浏览器登录</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="ghost"
                data-testid="managed-login-copy-url-btn"
                onClick={() =>
                  void copyToClipboard(session.authUrl!).then((ok) =>
                    toast(ok ? "登录链接已复制" : "复制失败", !ok),
                  )
                }
              >
                <Copy size={11} />
                <span>复制登录链接</span>
              </PocketButton>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
});
