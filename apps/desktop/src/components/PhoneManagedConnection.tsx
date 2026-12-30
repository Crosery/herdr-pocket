import { useState } from "react";
import { Copy, KeyRound, Loader2, QrCode, Trash2 } from "lucide-react";
import { resolveConnectorQrPlatform, type AssistantConnectorConfig } from "@herdr-pocket/protocol";
import { assistantActionError, assistantConfigStore, saveAssistantConfig, testAssistantConnector } from "../lib/assistant";
import { phoneChannelName, phoneConnectorKind, phoneConnectorStatus } from "../lib/phoneConnectionCatalog";
import { phoneSyncEpoch } from "../lib/phoneSyncState";
import { PocketButton, PocketSwitch } from "./PocketUI";
import { refreshPhoneConnections } from "./usePhoneConnections";
import { SocialBrandIcon } from "./SocialBrandIcons";

interface PhoneManagedConnectionProps {
  connector: AssistantConnectorConfig;
  disabled: boolean;
  onRemoved?: () => void;
  onRescan?: () => void;
  onRepair?: () => void;
}

/** Changing one connection must preserve every other connection, including
 * entries owned by a different assistant and hidden from this screen. */
export function PhoneManagedConnection({
  connector: c, disabled, onRemoved, onRescan, onRepair,
}: PhoneManagedConnectionProps) {
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState("");
  const brand = phoneConnectorKind(c);
  const bridge = c.role !== "subscription" && resolveConnectorQrPlatform(brand);
  const rescan = !c.liveState || ["expired", "needs_credentials", "failed"].includes(c.liveState);
  const badge = phoneConnectorStatus(c);
  const locked = disabled || Boolean(busy);
  const epoch = phoneSyncEpoch();

  async function apply(enabled: boolean | null) {
    const cfg = assistantConfigStore.get().config;
    if (locked || !cfg?.connectors?.includes(c) || epoch !== phoneSyncEpoch()) return;
    const connectors = enabled == null
      ? cfg.connectors.filter(item => item !== c)
      : cfg.connectors.map(item => item === c ? { ...item, enabled } : item);
    setBusy("save");
    setNotice("");
    try {
      const saved = await saveAssistantConfig({ rev: cfg.rev, connectors });
      if (epoch !== phoneSyncEpoch()) return;
      if (saved.connectors?.length !== connectors.length ||
          connectors.some(row => !saved.connectors?.some(item => item.id === row.id && item.enabled === row.enabled))) {
        setNotice("未确认保存结果，请重新加载连接。");
        refreshPhoneConnections();
        return;
      }
      refreshPhoneConnections(false);
      if (enabled == null) onRemoved?.();
    } catch (e) {
      setNotice(assistantActionError(e, "保存连接失败"));
    } finally {
      setBusy(null);
      setConfirm(false);
    }
  }

  async function test() {
    if (locked || epoch !== phoneSyncEpoch()) return;
    setBusy("test");
    setNotice("");
    try {
      const result = await testAssistantConnector({ id: c.id, kind: c.kind, label: c.label, endpoint: c.endpoint });
      if (epoch === phoneSyncEpoch()) setNotice(result.message);
    } catch (e) {
      setNotice(assistantActionError(e, "暂时无法验证连接"));
    } finally {
      setBusy(null);
    }
  }

  async function copy(code: string) {
    try {
      await navigator.clipboard.writeText(code);
      setNotice("已复制配对码");
    } catch {
      setNotice("请手动选中配对码复制");
    }
  }

  return (
    <section className="phone-manage" data-testid={`social-managed-${c.id}`}>
      <div className="phone-account-line">
        <SocialBrandIcon brand={brand} size={30} />
        <span className="phone-account-title">
          <strong title={c.label}>{c.label}</strong>
          <small data-tone={badge.tone} data-testid={`social-live-badge-${brand}`}>{badge.label}</small>
        </span>
        <PocketSwitch checked={c.enabled} label={c.label} disabled={locked || confirm}
          onCheckedChange={enabled => void apply(enabled)} />
      </div>
      {bridge && c.pairingCode && !c.ownerPaired && (
        <div className="phone-pairing" data-testid={brand === "feishu" ? "social-feishu-pairing-box" : "social-pairing-box"}>
          <span>在{phoneChannelName[brand]}私聊机器人，发送配对码</span>
          <strong className="mono">{c.pairingCode}</strong>
          <PocketButton size="sm" variant="ghost" onClick={() => void copy(c.pairingCode!)}>
            <Copy size={13} />复制
          </PocketButton>
        </div>
      )}
      <div className="phone-manage-actions">
        {confirm ? (
          <>
            <span>确认移除连接？</span>
            <PocketButton size="sm" variant="ghost" disabled={!!busy} onClick={() => setConfirm(false)}>取消</PocketButton>
            <PocketButton size="sm" variant="soft" disabled={locked} onClick={() => void apply(null)}>移除</PocketButton>
          </>
        ) : (
          <>
            {bridge && rescan && onRescan && (
              <PocketButton size="sm" variant="soft" disabled={locked}
                data-testid={c.liveState === "expired" ? "social-rescan-expired-btn" : "social-rescan-btn"}
                onClick={onRescan}><QrCode size={13} />重新扫码</PocketButton>
            )}
            {bridge && c.liveState === "needs_credentials" && onRepair && (
              <PocketButton size="sm" variant="soft" disabled={locked}
                data-testid={brand === "feishu" ? "social-feishu-fill-secret-btn" : "social-fill-secret-btn"}
                onClick={onRepair}><KeyRound size={13} />补密钥</PocketButton>
            )}
            <PocketButton size="sm" variant="ghost" disabled={locked}
              data-testid={`social-test-btn-${c.id}`} onClick={() => void test()}>
              {busy === "test" && <Loader2 size={12} className="pk-spin" />}测试
            </PocketButton>
            <PocketButton size="sm" variant="ghost" disabled={locked}
              aria-label={`移除${c.label}`} onClick={() => setConfirm(true)}><Trash2 size={14} />移除</PocketButton>
          </>
        )}
      </div>
      {(notice || c.liveError) && <p role="status" className="phone-connection-note">{notice || c.liveError}</p>}
    </section>
  );
}
