import { memo, useEffect, useState } from "react";
import { assistantConfigStore, assistantStore } from "../lib/assistant";
import { fetchFeishuBindings, type FeishuBotIdentityView, type FeishuRoomPolicyView } from "../lib/feishuBotBindings";
import { phoneSyncEpoch } from "../lib/phoneSyncState";
import { FeishuBotBindingCard } from "./FeishuBotBindingCard";
import { refreshPhoneConnections } from "./usePhoneConnections";

interface FeishuSocialAccountsEnhanceProps {
  assistantId?: string;
  assistantName?: string;
  connectorId?: string;
}

/** The default bot picker is assistant-scoped. A specific account must
 * never render the first main bot's settings or its unbind action. */
function ManagedFeishuBinding({ connectorId, name }: { connectorId: string; name: string }) {
  const [binding, setBinding] = useState<FeishuBotIdentityView | null>();
  const [roomPolicies, setRoomPolicies] = useState<FeishuRoomPolicyView[]>([]);
  const [failed, setFailed] = useState(false);
  const epoch = phoneSyncEpoch();
  useEffect(() => {
    let active = true;
    void fetchFeishuBindings().then(({ bindings, roomPolicies: policies }) => {
      if (!active || epoch !== phoneSyncEpoch()) return;
      const found = bindings.filter(b => b.connectorId === connectorId && b.status !== "revoked");
      const hit = found.length === 1 && found[0]?.targetKind === "main" ? found[0] : null;
      setBinding(hit);
      setRoomPolicies(hit ? (policies ?? []).filter(p => p.bindingId === hit.bindingId) : []);
    }).catch(() => { if (active && epoch === phoneSyncEpoch()) setFailed(true); });
    return () => { active = false; };
  }, [connectorId, epoch]);
  if (failed) return <p className="ap-note" role="status">暂时无法读取此账号的机器人绑定。</p>;
  if (binding === undefined) return <p className="ap-note">正在读取绑定…</p>;
  if (!binding || binding.connectorId !== connectorId) return null;
  return (
    <FeishuBotBindingCard targetKind="main" assistantName={name} compact initialBinding={binding} initialRoomPolicies={roomPolicies}
      onBindingChange={next => {
        if (epoch !== phoneSyncEpoch()) return;
        setBinding(next?.targetKind === "main" && next.connectorId === connectorId ? next : null);
        refreshPhoneConnections();
      }} />
  );
}

/** The phone header is the identity picker. Never recreate that picker here:
 * a project missing from the overview must not silently bind the main bot. */
export const FeishuSocialAccountsEnhance = memo(function FeishuSocialAccountsEnhance({
  assistantId = "main",
  assistantName,
  connectorId,
}: FeishuSocialAccountsEnhanceProps) {
  const configuredName = assistantConfigStore.use(s => s.config?.name);
  const customName = assistantStore.use(s => s.settings.customName);
  const project = assistantId !== "main";
  const name = assistantName?.trim() || (project ? "当前助理" : customName?.trim() || configuredName?.trim() || "小羊");
  if (!assistantId.trim()) return <p role="status">无法确认助理身份，请重新选择助理。</p>;
  return (
    <div className="phone-feishu-binding" data-testid="social-feishu-scenario-enhance">
      {!project && connectorId ? (
        <ManagedFeishuBinding key={JSON.stringify([connectorId, phoneSyncEpoch()])} connectorId={connectorId} name={name} />
      ) : (
        <FeishuBotBindingCard
          key={JSON.stringify([assistantId, phoneSyncEpoch()])}
          targetKind={project ? "project" : "main"}
          botId={project ? assistantId : undefined}
          assistantName={name}
          compact
          onBindingChange={() => refreshPhoneConnections()}
        />
      )}
    </div>
  );
});
