/**
 * H5 / HarmonyOS 1-2 tap quota status dot & quick-switch sheet.
 * Shares exact `accounts.switchAndRecover` / `accounts.recoverStuck` RPC contract
 * with Native Mobile and Desktop.
 */
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import * as LucideIcons from "lucide-react";
const QuotaIcon = LucideIcons.Gauge ?? LucideIcons.Clock;
const RefreshIcon = LucideIcons.RefreshCw ?? LucideIcons.Clock;
const BoltIcon = LucideIcons.Zap ?? LucideIcons.ArrowUp;
import {
  classifyAgentErrorCategory,
  type Agent,
  type Device,
  type ManagedAccountProvider,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { PocketBadge, PocketButton, PocketIconButton, PocketModal, useToast } from "../components/PocketUI";
import { quotaAlertCenterStore } from "../lib/hostQuotasStore";
import { rpcCall } from "../lib/relay";
import { liveStore } from "../lib/store";

const WEB_RECOVERY_TIMEOUT_MS = 45_000;
const WEB_ACCOUNTS_LIST_TIMEOUT_MS = 12_000;

type DynamicRpcCall = (
  deviceId: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<unknown>;

interface WebSwitchAndRecoverResult {
  readonly ok: boolean;
  readonly activeAccountLabel?: string;
  readonly activeRemainPct?: number;
  readonly error?: string;
  readonly summaryText?: string;
}

export function resolveWebHarnessManagedProvider(harness?: string | null): ManagedAccountProvider | null {
  const key = (harness ?? "").trim().toLowerCase();
  if (!key) return null;
  if (key.includes("claude")) return "claude";
  if (key.includes("codex") || key.includes("openai")) return "codex";
  if (key.includes("agy") || key.includes("antigravity") || key.includes("gemini") || key.includes("google")) {
    return "google";
  }
  return null;
}

export function countWebQuotaStuckAgents(
  agentsMap: Readonly<Record<string, readonly Agent[]>>,
  devices: Readonly<Record<string, Device | undefined>>,
  hostId?: string,
  provider?: ManagedAccountProvider,
): number {
  let count = 0;
  for (const [hid, list] of Object.entries(agentsMap)) {
    if (hostId && hid !== hostId) continue;
    if (!devices[hid]?.online) continue;
    for (const a of list ?? []) {
      if (a.isShell || !a.errored) continue;
      const cat = classifyAgentErrorCategory(a.statusNote);
      if (cat !== "quota" && cat !== "rate_limit") continue;
      if (provider && resolveWebHarnessManagedProvider(a.harness) !== provider) continue;
      count += 1;
    }
  }
  return count;
}

export function pickBestWebStandbyAccount(
  accounts: readonly RegisteredAccountView[],
  provider: ManagedAccountProvider,
  hostId?: string,
  nowMs = Date.now(),
): RegisteredAccountView | null {
  const candidates = accounts.filter((a) => {
    if (a.provider !== provider || a.isActive || !a.switchable || a.slotAvailable === false) return false;
    if (hostId && a.hostId && a.hostId !== hostId) return false;
    if (a.status === "expired" || a.status === "signed_out") return false;
    if (typeof a.primaryRemainPct === "number" && a.primaryRemainPct <= 0 && typeof a.primaryResetAt === "number" && a.primaryResetAt > nowMs) {
      return false;
    }
    return true;
  });
  candidates.sort((a, b) => (b.primaryRemainPct ?? -1) - (a.primaryRemainPct ?? -1));
  return candidates[0] ?? null;
}

/** Lightweight topbar quota status dot for H5 / HarmonyOS mobile assistant & sessions hubs. */
export const MobileQuotaStatusDotWeb = memo(function MobileQuotaStatusDotWeb({
  onOpen,
  testId = "mobile-web-topbar-quota-dot",
  alertOnly = false,
}: {
  onOpen: () => void;
  testId?: string;
  /** When true, hide dot while quotas are healthy to keep mobile topbars calm. */
  alertOnly?: boolean;
}) {
  const devices = liveStore.use((s) => s.devices);
  const agents = liveStore.use((s) => s.agents);
  const alerts = quotaAlertCenterStore.use((s) => s.alerts);
  const onlineHosts = useMemo(() => Object.values(devices).filter((d) => d.kind === "host" && d.online), [devices]);
  const stuckCount = useMemo(() => countWebQuotaStuckAgents(agents, devices), [agents, devices]);

  if (onlineHosts.length === 0) return null;
  const hasExhausted = stuckCount > 0 || alerts.some((a) => a.severity === "exhausted");
  const hasWarn = alerts.some((a) => a.severity === "critical" || a.severity === "warn");
  if (alertOnly && !hasExhausted && !hasWarn) return null;
  const dotColor = hasExhausted ? "var(--danger, #e11d48)" : hasWarn ? "var(--warn, #d97706)" : "var(--mint-text)";
  const tooltip = hasExhausted
    ? stuckCount > 0
      ? `额度已耗尽（${stuckCount} 个受阻会话），点按一键换号续跑`
      : "额度已耗尽，点按快速切换账号"
    : hasWarn
      ? "低额度提醒，点按查看与切号"
      : "订阅与额度（快速切号）";

  return (
    <PocketIconButton tooltip={tooltip} aria-label={tooltip} data-testid={testId} onClick={onOpen}>
      <span style={{ position: "relative", display: "inline-flex", alignItems: "center", justifyContent: "center" }}>
        <QuotaIcon size={18} />
        <span
          aria-hidden="true"
          style={{
            position: "absolute",
            top: -2,
            right: -2,
            width: 7,
            height: 7,
            borderRadius: 999,
            background: dotColor,
            border: "1.5px solid var(--surface)",
          }}
        />
      </span>
    </PocketIconButton>
  );
});

/** Bottom-sheet modal for 1-2 tap H5 / HarmonyOS account switching + stuck session recovery. */
export const MobileQuotaQuickSwitchSheetWeb = memo(function MobileQuotaQuickSwitchSheetWeb({
  open,
  onOpenChange,
  onOpenFullQuotas,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onOpenFullQuotas?: () => void;
}) {
  const toast = useToast();
  const devices = liveStore.use((s) => s.devices);
  const agents = liveStore.use((s) => s.agents);
  const alerts = quotaAlertCenterStore.use((s) => s.alerts);
  const onlineHosts = useMemo(() => Object.values(devices).filter((d) => d.kind === "host" && d.online), [devices]);

  const [accounts, setAccounts] = useState<RegisteredAccountView[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const loadAccounts = useCallback(
    async (forceRefresh = false) => {
      if (onlineHosts.length === 0) {
        setAccounts([]);
        return;
      }
      setLoading(true);
      try {
        const invoke = rpcCall as unknown as DynamicRpcCall;
        const settled = await Promise.allSettled(
          onlineHosts.map(async (h) => {
            const res = (await invoke(h.id, "accounts.list", forceRefresh ? { forceRefresh: true } : {}, WEB_ACCOUNTS_LIST_TIMEOUT_MS)) as { accounts?: RegisteredAccountView[] };
            return (res?.accounts ?? []).map((a) => ({ ...a, hostId: a.hostId || h.id, hostName: a.hostName || h.name }));
          }),
        );
        const merged: RegisteredAccountView[] = [];
        for (const item of settled) {
          if (item.status === "fulfilled") merged.push(...item.value);
        }
        setAccounts(merged);
      } finally {
        setLoading(false);
      }
    },
    [onlineHosts],
  );

  useEffect(() => {
    if (open) void loadAccounts(false);
  }, [loadAccounts, open]);

  const quickPlan = useMemo(() => {
    const providers: ManagedAccountProvider[] = ["google", "codex", "claude"];
    for (const host of onlineHosts) {
      for (const provider of providers) {
        const stuck = countWebQuotaStuckAgents(agents, devices, host.id, provider);
        const exhaustedAlert = alerts.some((a) => a.severity === "exhausted" && (!a.hostId || a.hostId === host.id));
        if (stuck <= 0 && !exhaustedAlert) continue;
        const best = pickBestWebStandbyAccount(accounts, provider, host.id);
        if (best) {
          return { hostId: host.id, hostName: host.name, provider, target: best, stuckCount: stuck };
        }
      }
    }
    return null;
  }, [accounts, agents, alerts, devices, onlineHosts]);

  const runSwitchAndRecover = useCallback(
    async (hostId: string, provider: ManagedAccountProvider, accountId?: string) => {
      const key = `${hostId}:${provider}:${accountId ?? "auto"}`;
      setBusyKey(key);
      try {
        const invoke = rpcCall as unknown as DynamicRpcCall;
        const res = (await invoke(
          hostId,
          "accounts.switchAndRecover",
          {
            provider,
            ...(accountId ? { accountId } : {}),
            recoverStuck: true,
            scope: "quota_stuck_only",
            autoContinue: true,
            continueText: "继续",
            trigger: "manual",
          },
          WEB_RECOVERY_TIMEOUT_MS,
        )) as WebSwitchAndRecoverResult;
        if (res?.ok) {
          toast(res.summaryText || `已切至 ${res.activeAccountLabel || "高额账号"} 并续跑受阻会话`);
          await loadAccounts(true);
        } else {
          toast(res?.error || res?.summaryText || "换号续跑失败", true);
        }
      } catch (err) {
        toast(`换号续跑失败：${err instanceof Error ? err.message : String(err)}`, true);
      } finally {
        setBusyKey(null);
      }
    },
    [loadAccounts, toast],
  );

  return (
    <PocketModal open={open} onOpenChange={onOpenChange} title="快速切号与额度" subtitle="1 点切换高额账号并续跑受阻会话" width={400}>
      <div className="stack" style={{ gap: 10 }} data-testid="mobile-web-quota-quick-switch-sheet">
        {quickPlan ? (
          <div style={{ padding: 12, borderRadius: 12, background: "var(--accent-soft)", border: "1px solid var(--line-pink)", display: "flex", flexDirection: "column", gap: 8 }}>
            <div className="row" style={{ gap: 6 }}>
              <BoltIcon size={15} style={{ color: "var(--accent-text)", flexShrink: 0 }} />
              <strong style={{ fontSize: 13.5, color: "var(--accent-text)" }}>
                推荐切至 {quickPlan.target.label}{typeof quickPlan.target.primaryRemainPct === "number" ? `（剩 ${Math.round(quickPlan.target.primaryRemainPct)}%）` : ""}
              </strong>
            </div>
            <PocketButton
              variant="primary"
              data-testid="mobile-web-one-tap-switch-btn"
              disabled={busyKey !== null}
              onClick={() => void runSwitchAndRecover(quickPlan.hostId, quickPlan.provider, quickPlan.target.id)}
            >
              {busyKey !== null
                ? "正在换号并续跑…"
                : quickPlan.stuckCount > 0
                  ? `一键换高额号并续跑 ${quickPlan.stuckCount} 个会话`
                  : "一键切换高额账号"}
            </PocketButton>
          </div>
        ) : null}

        {loading && accounts.length === 0 ? (
          <div className="faint" style={{ textAlign: "center", padding: 16, fontSize: 13 }}>正在读取各电脑已登记账号…</div>
        ) : accounts.length === 0 ? (
          <div className="faint" style={{ textAlign: "center", padding: 16, fontSize: 13 }}>暂未检测到已登记多账号，可在完整额度页登记当前账号。</div>
        ) : (
          <div className="stack" style={{ gap: 6 }}>
            {accounts.map((acct) => {
              const hostId = acct.hostId || onlineHosts[0]?.id || "";
              const stuck = hostId ? countWebQuotaStuckAgents(agents, devices, hostId, acct.provider) : 0;
              return (
                <div key={`${hostId}:${acct.provider}:${acct.id}`} className="mp-exp-modal-item">
                  <div className="grow" style={{ minWidth: 0 }}>
                    <div className="row" style={{ gap: 6 }}>
                      <strong className="truncate">{acct.label}</strong>
                      <PocketBadge tone={acct.isActive ? "mint" : "neutral"}>{acct.isActive ? "当前" : "待命"}</PocketBadge>
                    </div>
                    <span className="faint mono truncate" style={{ display: "block", fontSize: 11.5 }}>
                      {[acct.provider, acct.maskedEmail, typeof acct.primaryRemainPct === "number" ? `剩 ${Math.round(acct.primaryRemainPct)}%` : ""].filter(Boolean).join(" · ")}
                    </span>
                  </div>
                  {!acct.isActive && acct.switchable ? (
                    <PocketButton
                      size="sm"
                      variant="soft"
                      disabled={busyKey !== null || !hostId}
                      onClick={() => void runSwitchAndRecover(hostId, acct.provider, acct.id)}
                    >
                      {stuck > 0 ? "切号并续跑" : "切换"}
                    </PocketButton>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}

        <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
          <PocketButton size="sm" variant="ghost" disabled={loading || busyKey !== null} onClick={() => void loadAccounts(true)}>
            <RefreshIcon size={13} />刷新
          </PocketButton>
          {onOpenFullQuotas ? (
            <PocketButton size="sm" variant="soft" onClick={() => { onOpenChange(false); onOpenFullQuotas(); }}>
              完整额度与设置
            </PocketButton>
          ) : null}
        </div>
      </div>
    </PocketModal>
  );
});
