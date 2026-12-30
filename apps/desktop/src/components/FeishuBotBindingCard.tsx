/**
 * Per-assistant Feishu Bot binding, identity drift sync, scenario selector,
 * pure-LLM reply decision switch, and Bot-to-Bot in-thread collaboration card.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, ExternalLink, Loader2, Minus, Plus, QrCode, RefreshCw, Trash2, X } from "lucide-react";
import { sanitizeConnectorQrUrl } from "@herdr-pocket/protocol";
import { copyToClipboard, openExternalUrl } from "../lib/bridge";
import {
  QR_COUNTDOWN_TICK_MS, QR_POLL_INTERVAL_MS, QR_QUIET_ZONE_MODULES,
  buildQrSvgData, formatQrCountdown, isQrCreateLoaded, loadQrCreate,
} from "../lib/connectorSetupClient";
import {
  FEISHU_BOT_CHAIN_DEPTH_MAX, FEISHU_BOT_CHAIN_DEPTH_MIN, FEISHU_SCENARIO_OPTIONS,
  beginFeishuBotProvision, cancelFeishuBotProvision, clampFeishuBotChainDepth, describeFeishuSyncDrift,
  fetchFeishuBindings, findFeishuBindingForAssistant, formatFeishuGroupCapabilityLabel, isDemoMode,
  pollFeishuBotProvision, resolveFeishuConsoleUrl, revokeFeishuBotBinding, syncFeishuBotIdentity,
  updateFeishuBotBinding, type FeishuBindingClientOptions, type FeishuBotIdentityView,
  type FeishuBotProvisionAttemptView, type FeishuBotRegion, type FeishuScenarioMode, type FeishuTargetKind,
} from "../lib/feishuBotBindings";
import { PocketBadge, PocketButton, PocketModal, PocketSelect, PocketSwitch, useToast, type SelectOption } from "./PocketUI";
import { SocialBrandIcon } from "./SocialBrandIcons";
import "../styles/feishu-bot-binding.css";

const REGION_OPTIONS: SelectOption[] = [
  { value: "feishu", label: "飞书（中国版）" },
  { value: "lark", label: "Lark（国际版）" },
];
const SCENARIO_OPTIONS: SelectOption[] = FEISHU_SCENARIO_OPTIONS.map((item) => ({ value: item.value, label: item.label }));

export interface FeishuBotBindingCardProps {
  targetKind: FeishuTargetKind;
  botId?: string;
  assistantName: string;
  assistantDesc?: string;
  compact?: boolean;
  initialBinding?: FeishuBotIdentityView | null;
  apiOptions?: FeishuBindingClientOptions;
  pollIntervalMs?: number;
  onAssistantNameSynced?: (nextName: string) => void;
  onBindingChange?: (binding: FeishuBotIdentityView | null) => void;
}

export const FeishuBotBindingCard = memo(function FeishuBotBindingCard({
  targetKind, botId, assistantName, assistantDesc, compact = false, initialBinding,
  apiOptions, pollIntervalMs = QR_POLL_INTERVAL_MS, onAssistantNameSynced, onBindingChange,
}: FeishuBotBindingCardProps) {
  const toast = useToast();
  const demo = isDemoMode(apiOptions);
  const [binding, setBinding] = useState<FeishuBotIdentityView | null>(initialBinding ?? null);
  const [loading, setLoading] = useState(initialBinding === undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [region, setRegion] = useState<FeishuBotRegion>("feishu");
  const [attempt, setAttempt] = useState<FeishuBotProvisionAttemptView | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [qrReady, setQrReady] = useState(() => isQrCreateLoaded());

  const mountedRef = useRef(true);
  const attemptIdRef = useRef<string | null>(null);
  const pollingRef = useRef(false);
  const onBindingChangeRef = useRef(onBindingChange);
  onBindingChangeRef.current = onBindingChange;
  const onAssistantNameSyncedRef = useRef(onAssistantNameSynced);
  onAssistantNameSyncedRef.current = onAssistantNameSynced;

  const loadBinding = useCallback(async (notify = false) => {
    setErrorText(null);
    setLoading(true);
    try {
      const res = await fetchFeishuBindings(apiOptions);
      if (!mountedRef.current) return;
      const hit = findFeishuBindingForAssistant(res.bindings ?? [], targetKind, botId) ?? null;
      setBinding(hit);
      setAvatarFailed(false);
      if (notify) onBindingChangeRef.current?.(hit);
    } catch (err) {
      if (mountedRef.current) setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "暂时无法读取飞书机器人状态");
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [apiOptions, botId, targetKind]);

  useEffect(() => {
    mountedRef.current = true;
    if (initialBinding === undefined) void loadBinding();
    return () => {
      mountedRef.current = false;
      const id = attemptIdRef.current;
      attemptIdRef.current = null;
      if (id) void cancelFeishuBotProvision(id, apiOptions);
    };
  }, [apiOptions, initialBinding, loadBinding]);

  const safeQrUrl = useMemo(() => (attempt?.qrUrl ? sanitizeConnectorQrUrl(attempt.qrUrl, "feishu") : undefined), [attempt?.qrUrl]);

  useEffect(() => {
    if (!safeQrUrl || qrReady) return;
    let alive = true;
    void loadQrCreate().then((fn) => { if (alive && fn) setQrReady(true); });
    return () => { alive = false; };
  }, [qrReady, safeQrUrl]);

  const qrSvgData = useMemo(() => (safeQrUrl && qrReady ? buildQrSvgData(safeQrUrl) : null), [qrReady, safeQrUrl]);

  useEffect(() => {
    if (!attempt || (attempt.status !== "pending" && attempt.status !== "scanned")) return;
    const id = setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= attempt.expiresAt) {
        attemptIdRef.current = null;
        setAttempt((cur) => (cur ? { ...cur, status: "expired", statusText: "授权链接已过期，点击刷新即可重试" } : null));
      }
    }, QR_COUNTDOWN_TICK_MS);
    return () => clearInterval(id);
  }, [attempt]);

  const pollOnce = useCallback(async (id: string) => {
    if (pollingRef.current) return;
    pollingRef.current = true;
    try {
      const next = await pollFeishuBotProvision(id, apiOptions);
      if (!mountedRef.current || attemptIdRef.current !== id) return;
      if (next.status === "connected") {
        attemptIdRef.current = null;
        setAttempt(null);
        await loadBinding(true);
        toast("已为该助理接入飞书机器人");
        return;
      }
      if (next.status === "expired" || next.status === "failed" || next.status === "cancelled") attemptIdRef.current = null;
      setAttempt(next);
    } catch (err) {
      if (!mountedRef.current) return;
      attemptIdRef.current = null;
      setAttempt(null);
      setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "轮询授权状态失败，请重试");
    } finally {
      pollingRef.current = false;
    }
  }, [apiOptions, loadBinding, toast]);

  useEffect(() => {
    if (!attempt || demo || (attempt.status !== "pending" && attempt.status !== "scanned" && attempt.status !== "saving")) return;
    const timer = setInterval(() => { void pollOnce(attempt.id); }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [attempt, demo, pollIntervalMs, pollOnce]);

  const startProvision = useCallback(async () => {
    const cleanName = assistantName.trim() || (targetKind === "main" ? "小羊" : "协作助理");
    const cleanDesc = assistantDesc?.trim() || undefined;
    // For the main assistant against a live relay, let the relay coordinator resolve the authoritative
    // customized main assistant name (`settings.customName`) instead of overwriting it with stale config defaults.
    const includeExplicitName = targetKind === "project" || isDemoMode(apiOptions);
    setBusy("provision");
    setErrorText(null);
    try {
      if (attemptIdRef.current) void cancelFeishuBotProvision(attemptIdRef.current, apiOptions);
      const res = await beginFeishuBotProvision({
        targetKind, ...(targetKind === "project" && botId ? { botId } : {}), region,
        ...(includeExplicitName && cleanName ? { name: cleanName } : {}),
        ...(cleanDesc ? { desc: cleanDesc } : {}), scenario: targetKind === "project" ? "multi_bot_war_room" : "owner_dm",
      }, apiOptions);
      if (!mountedRef.current) return;
      attemptIdRef.current = res.attempt.id;
      setAttempt(res.attempt);
      setNowMs(Date.now());
    } catch (err) {
      if (mountedRef.current) setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "暂时无法发起飞书 Bot 申请");
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }, [apiOptions, assistantDesc, assistantName, botId, region, targetKind]);

  const cancelProvision = useCallback(() => {
    const id = attemptIdRef.current;
    attemptIdRef.current = null;
    setAttempt(null);
    if (id) void cancelFeishuBotProvision(id, apiOptions);
  }, [apiOptions]);

  const handleSync = useCallback(async (direction: "probe" | "pull_to_assistant") => {
    if (!binding) return;
    setBusy("sync");
    setErrorText(null);
    try {
      const res = await syncFeishuBotIdentity(binding.bindingId, direction, apiOptions);
      if (!mountedRef.current) return;
      setBinding(res.binding);
      setAvatarFailed(false);
      onBindingChangeRef.current?.(res.binding);
      const remoteName = res.binding.feishuName?.trim() || "";
      const hasUnknown = res.binding.syncStates.includes("unknown");
      if (direction === "pull_to_assistant") {
        const syncedName = res.updatedAssistant?.name?.trim() || "";
        if (!remoteName || !syncedName) {
          setErrorText("飞书侧未返回机器人名称，已保留当前本地名称");
          return;
        }
        onAssistantNameSyncedRef.current?.(syncedName);
        toast("已将飞书机器人名称同步到当前助理");
        return;
      }
      if (!remoteName) {
        setErrorText("飞书侧未返回机器人名称，已保留本地名称并待重新核对");
        return;
      }
      if (hasUnknown) {
        setErrorText("部分飞书机器人资料暂未核对完成，请稍后重试");
        return;
      }
      toast(
        res.binding.syncStates.includes("name_drift")
          ? "已刷新飞书机器人资料（检测到名称差异，已保留本地名称）"
          : "已刷新飞书机器人资料与权限状态",
      );
    } catch (err) {
      if (mountedRef.current) setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "同步飞书资料失败");
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }, [apiOptions, binding, toast]);

  const handleOpenConsole = useCallback(async () => {
    if (!binding) return;
    setErrorText(null);
    const nameToCopy =
      targetKind === "main"
        ? (binding.assistantName?.trim() || assistantName.trim())
        : (assistantName.trim() || binding.assistantName?.trim() || "");
    let copied = false;
    if (nameToCopy) {
      try {
        copied = (await copyToClipboard(nameToCopy)) !== false;
      } catch {
        copied = false;
      }
    }
    let openError: string | null = null;
    try {
      const openedResult = await openExternalUrl(resolveFeishuConsoleUrl(binding)) as unknown;
      if (openedResult === false) {
        openError = "无法打开飞书开放平台后台，请手动访问";
      }
    } catch (err) {
      openError =
        err instanceof Error && err.message.trim()
          ? `无法打开飞书开放平台后台：${err.message.trim()}`
          : "无法打开飞书开放平台后台，请手动访问";
    }
    if (!mountedRef.current) return;
    if (openError) {
      setErrorText(copied ? `${openError}（助理名称已复制到剪贴板）` : openError);
      return;
    }
    if (nameToCopy && !copied) {
      toast("正在打开飞书后台（复制助理名称失败，请手动输入）");
      return;
    }
    toast(copied ? "已复制助理名称，正在打开飞书后台" : "正在打开飞书后台");
  }, [assistantName, binding, targetKind, toast]);

  const handlePatch = useCallback(async (patch: Parameters<typeof updateFeishuBotBinding>[1]) => {
    if (!binding) return;
    setBusy("patch");
    setErrorText(null);
    try {
      const res = await updateFeishuBotBinding(binding.bindingId, patch, apiOptions);
      if (!mountedRef.current) return;
      setBinding(res.binding);
      onBindingChangeRef.current?.(res.binding);
    } catch (err) {
      if (mountedRef.current) setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "保存飞书机器人设置失败");
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }, [apiOptions, binding]);

  const handleRevoke = useCallback(async () => {
    if (!binding) return;
    setBusy("revoke");
    setErrorText(null);
    try {
      await revokeFeishuBotBinding(binding.bindingId, apiOptions);
      if (!mountedRef.current) return;
      setRevokeOpen(false);
      setBinding(null);
      onBindingChangeRef.current?.(null);
      toast("已解除该助理的飞书机器人绑定");
    } catch (err) {
      if (mountedRef.current) setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "解除绑定失败，请重试");
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }, [apiOptions, binding, toast]);

  const drift = useMemo(() => (binding ? describeFeishuSyncDrift(binding.syncStates) : null), [binding]);
  const chainDepth = clampFeishuBotChainDepth(binding?.maxBotChainDepth);
  const safeAvatarUrl = binding?.feishuAvatarUrl && /^https:\/\//i.test(binding.feishuAvatarUrl) && !avatarFailed ? binding.feishuAvatarUrl : null;
  const remainingMs = attempt ? Math.max(0, attempt.expiresAt - nowMs) : null;
  const scenarioHint = binding ? FEISHU_SCENARIO_OPTIONS.find((s) => s.value === binding.defaultScenario)?.hint : undefined;

  return (
    <section
      className={`fbb-card${compact ? " is-compact" : ""}`}
      data-testid="feishu-bot-binding-card"
      data-target-kind={targetKind}
      data-binding-state={binding ? "bound" : "unbound"}
    >
      <div className="fbb-head">
        <div className="fbb-head-main">
          {safeAvatarUrl ? (
            <img src={safeAvatarUrl} alt={binding?.feishuName || assistantName} className="fbb-avatar" onError={() => setAvatarFailed(true)} />
          ) : (
            <SocialBrandIcon brand="feishu" size={34} />
          )}
          <div className="fbb-head-copy">
            <div className="fbb-title-row">
              <strong className="fbb-title truncate">{binding ? (binding.feishuName || binding.assistantName) : "飞书接入与群聊协作"}</strong>
              {binding ? (
                <>
                  <PocketBadge tone="sky">{binding.region === "lark" ? "Lark" : "飞书"}</PocketBadge>
                  <PocketBadge tone="neutral">{formatFeishuGroupCapabilityLabel(binding.groupMsgCapability)}</PocketBadge>
                </>
              ) : (
                <PocketBadge tone="neutral">{loading ? "读取中" : "未绑定"}</PocketBadge>
              )}
            </div>
            <span className="fbb-sub">
              {binding
                ? (binding.appIdHint ? `应用标识 ${binding.appIdHint} · 独立收发私聊与项目群消息` : "独立收发该助理的飞书私聊与群聊消息")
                : `为「${assistantName.trim() || "当前助理"}」绑定独立飞书机器人，支持私聊与多助理项目群协同`}
            </span>
          </div>
        </div>
      </div>

      {!binding ? (
        <>
          <div className="fbb-unbound-bar">
            <div className="fbb-region-wrap">
              <PocketSelect size="sm" ariaLabel="选择飞书区域" value={region} disabled={busy !== null} options={REGION_OPTIONS}
                onValueChange={(v) => setRegion(v === "lark" ? "lark" : "feishu")} />
            </div>
            <PocketButton variant="primary" size="sm" disabled={busy !== null} data-testid="feishu-bot-provision-btn" onClick={() => void startProvision()}>
              {busy === "provision" ? <Loader2 size={14} className="fbb-spin" /> : <QrCode size={14} />}
              <span>为该助理申请飞书 Bot</span>
            </PocketButton>
          </div>
          {attempt ? (
            <div className="fbb-qr-stage" data-testid="feishu-bot-qr-stage">
              <div className="fbb-qr-info">
                <div className="fbb-qr-status">
                  {attempt.status === "saving" ? <CheckCircle2 size={13} /> : <Loader2 size={13} className="fbb-spin" />}
                  <span>{attempt.statusText || attempt.instruction}</span>
                  {remainingMs !== null && (attempt.status === "pending" || attempt.status === "scanned") ? (
                    <span className="mono">剩余 {formatQrCountdown(remainingMs)}</span>
                  ) : null}
                </div>
                <div className="fbb-qr-actions">
                  {safeQrUrl ? (
                    <PocketButton size="sm" variant="primary" data-testid="feishu-bot-open-qr-url" onClick={() => void openExternalUrl(safeQrUrl)}>
                      <ExternalLink size={13} /><span>前往{region === "lark" ? " Lark " : "飞书"}确认</span>
                    </PocketButton>
                  ) : null}
                  {demo ? (
                    <PocketButton size="sm" variant="soft" data-testid="feishu-bot-demo-complete-btn" onClick={() => void pollOnce(attempt.id)}>
                      <CheckCircle2 size={13} /><span>模拟扫码完成</span>
                    </PocketButton>
                  ) : null}
                  <PocketButton size="sm" variant="ghost" disabled={busy !== null} onClick={() => void startProvision()}><RefreshCw size={12} /><span>刷新二维码</span></PocketButton>
                  <PocketButton size="sm" variant="ghost" onClick={cancelProvision}><X size={12} /><span>取消</span></PocketButton>
                </div>
              </div>
              {qrSvgData && safeQrUrl ? (
                <div className="fbb-qr-plate" data-testid="feishu-bot-qr-plate">
                  <svg className="fbb-qr-svg" data-qr-url={safeQrUrl} role="img" aria-label="飞书机器人申请二维码" shapeRendering="crispEdges"
                    viewBox={`${-QR_QUIET_ZONE_MODULES} ${-QR_QUIET_ZONE_MODULES} ${qrSvgData.size + QR_QUIET_ZONE_MODULES * 2} ${qrSvgData.size + QR_QUIET_ZONE_MODULES * 2}`}>
                    <rect x={-QR_QUIET_ZONE_MODULES} y={-QR_QUIET_ZONE_MODULES} width={qrSvgData.size + QR_QUIET_ZONE_MODULES * 2} height={qrSvgData.size + QR_QUIET_ZONE_MODULES * 2} fill="#FFFFFF" />
                    <path d={qrSvgData.path} fill="#2B2236" />
                  </svg>
                  <span className="fbb-qr-caption">手机飞书扫一扫</span>
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      ) : (
        <>
          <div className={`fbb-drift-bar${drift?.hasDrift ? " has-drift" : ""}`} data-testid="feishu-bot-drift-bar">
            <div className="fbb-badges">
              {drift?.badges.map((b) => <PocketBadge key={b.state} tone={b.tone}>{b.label}</PocketBadge>)}
            </div>
            <div className="fbb-drift-actions">
              <PocketButton size="sm" variant="soft" disabled={busy !== null} data-testid="feishu-bot-sync-btn"
                onClick={() => void handleSync("probe")}>
                {busy === "sync" ? <Loader2 size={12} className="fbb-spin" /> : <RefreshCw size={12} />}<span>同步飞书资料</span>
              </PocketButton>
              {drift?.hasNameDrift && binding.feishuName?.trim() ? (
                <PocketButton size="sm" variant="ghost" disabled={busy !== null} data-testid="feishu-bot-pull-name-btn"
                  onClick={() => void handleSync("pull_to_assistant")}>
                  <span>用飞书名覆盖本地</span>
                </PocketButton>
              ) : null}
              <PocketButton size="sm" variant="ghost" disabled={busy !== null} data-testid="feishu-bot-console-btn"
                title="复制本地助理名称并打开飞书开放平台修改名称或头像"
                onClick={() => void handleOpenConsole()}>
                <ExternalLink size={12} /><span>飞书后台修改头像</span>
              </PocketButton>
            </div>
          </div>

          <div className="fbb-field">
            <span className="fbb-field-label">默认对话场景</span>
            <PocketSelect size="sm" ariaLabel="默认对话场景" value={binding.defaultScenario} disabled={busy !== null} options={SCENARIO_OPTIONS}
              onValueChange={(v) => void handlePatch({ defaultScenario: v as FeishuScenarioMode })} />
            {scenarioHint ? <span className="fbb-toggle-desc">{scenarioHint}</span> : null}
          </div>

          <label className="fbb-toggle-row">
            <span className="fbb-toggle-copy">
              <span className="fbb-toggle-title">自主判断是否回复</span>
              <span className="fbb-toggle-desc">群消息由模型结合上下文自主判断是否回复，不依赖死板关键词</span>
            </span>
            <PocketSwitch label="自主判断是否回复" data-testid="feishu-bot-pure-llm-switch" checked={binding.pureLlmReplyEnabled}
              disabled={busy !== null} onCheckedChange={(pureLlmReplyEnabled) => void handlePatch({ pureLlmReplyEnabled })} />
          </label>

          <label className="fbb-toggle-row">
            <span className="fbb-toggle-copy">
              <span className="fbb-toggle-title">话题内多助理接力协作</span>
              <span className="fbb-toggle-desc">多助理在项目群话题内接力讨论，防止循环刷屏</span>
            </span>
            <PocketSwitch label="话题内多助理接力协作" data-testid="feishu-bot-b2b-switch" checked={binding.botToBotThreadEnabled}
              disabled={busy !== null} onCheckedChange={(botToBotThreadEnabled) => void handlePatch({ botToBotThreadEnabled })} />
          </label>

          <div className="fbb-stepper-row" data-testid="feishu-bot-chain-depth-stepper">
            <div className="fbb-toggle-copy">
              <span className="fbb-toggle-title">单话题最大接力轮数</span>
              <span className="fbb-toggle-desc">限制多助理连续接力上限（1 至 8 轮，默认 4 轮）</span>
            </div>
            <div className="fbb-stepper-ctrl">
              <PocketButton size="sm" variant="ghost" aria-label="减少最大接力轮数"
                disabled={busy !== null || !binding.botToBotThreadEnabled || chainDepth <= FEISHU_BOT_CHAIN_DEPTH_MIN}
                onClick={() => void handlePatch({ maxBotChainDepth: clampFeishuBotChainDepth(chainDepth - 1) })}><Minus size={13} /></PocketButton>
              <span className="fbb-stepper-val mono" data-testid="feishu-bot-chain-depth-value">{chainDepth}</span>
              <PocketButton size="sm" variant="ghost" aria-label="增加最大接力轮数"
                disabled={busy !== null || !binding.botToBotThreadEnabled || chainDepth >= FEISHU_BOT_CHAIN_DEPTH_MAX}
                onClick={() => void handlePatch({ maxBotChainDepth: clampFeishuBotChainDepth(chainDepth + 1) })}><Plus size={13} /></PocketButton>
            </div>
          </div>

          <div className="fbb-footer">
            <span className="fbb-sub">解除绑定后可随时重新为该助理申请飞书机器人</span>
            <PocketButton size="sm" variant="ghost" className="cb-danger" disabled={busy !== null} data-testid="feishu-bot-revoke-btn" onClick={() => setRevokeOpen(true)}>
              <Trash2 size={13} /><span>解除绑定</span>
            </PocketButton>
          </div>
        </>
      )}

      {errorText ? (
        <div className="fbb-error" role="alert" data-testid="feishu-bot-error">
          <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 2 }} /><span>{errorText}</span>
        </div>
      ) : null}

      <PocketModal open={revokeOpen} onOpenChange={(open) => { if (!open && busy !== "revoke") setRevokeOpen(false); }}
        title="解除飞书机器人绑定？" subtitle="解除后该助理将停止接收飞书私聊与群聊消息，不会删除已有历史记录，之后可随时重新绑定。" tone="danger" width={420}>
        <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
          <PocketButton variant="ghost" disabled={busy === "revoke"} onClick={() => setRevokeOpen(false)}>取消</PocketButton>
          <PocketButton variant="danger" disabled={busy === "revoke"} data-testid="feishu-bot-revoke-confirm-btn" onClick={() => void handleRevoke()}>
            {busy === "revoke" ? "解除中…" : "确认解除绑定"}
          </PocketButton>
        </div>
      </PocketModal>
    </section>
  );
});
