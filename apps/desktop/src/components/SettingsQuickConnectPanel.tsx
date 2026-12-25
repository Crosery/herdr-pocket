/**
 * Unified 1-click Quick-Connect panel embedded in Desktop Settings -> Connections
 * for all non-IM services (`github`, `rss`, `webhook`, `email`, `calendar`, `slack`,
 * `discord`, `telegram`, `custom_api`), keeping manual fallback cleanly folded.
 */
import { useMemo, useState } from "react";
import { Sparkles } from "lucide-react";
import {
  getConnectorQuickAuthMeta,
  getConnectorSetupTemplate,
  resolveDefaultConnectorQuickAuthMode,
  sanitizeConnectorSetupCard,
  type AssistantConnectorKind,
  type ConnectorSetupCardPayload,
} from "@herdr-pocket/protocol";
import { loadAssistantConfig } from "../lib/assistant";
import { ConnectorSetupCard } from "./ConnectorSetupCard";
import { PocketButton, PocketInput, useToast } from "./PocketUI";

const QUICK_SERVICE_KINDS: readonly AssistantConnectorKind[] = ["github", "rss", "calendar", "custom_api"] as const;

export function buildSettingsQuickSetupCard(kind: AssistantConnectorKind): ConnectorSetupCardPayload {
  const tpl = getConnectorSetupTemplate(kind);
  const meta = getConnectorQuickAuthMeta(kind);
  return sanitizeConnectorSetupCard({
    setupId: `csetup_settings_${kind}`,
    connectorKind: kind,
    title: tpl.title,
    reason: tpl.defaultReason,
    requiredPermissions: [...tpl.requiredPermissions],
    fields: tpl.fields.map((f) => ({ ...f })),
    quickAuthMode: resolveDefaultConnectorQuickAuthMode(kind),
    quickAuthActionLabel: meta.quickAuthActionLabel,
    ...(meta.quickAuthUrl ? { quickAuthUrl: meta.quickAuthUrl } : {}),
    ...(meta.quickAuthPresets?.length ? { quickAuthPresets: meta.quickAuthPresets } : {}),
    status: "pending",
    createdAt: Date.now(),
  });
}

export interface SettingsNonImConnectorDetailProps {
  kind: AssistantConnectorKind;
  name: string;
  endpointLabel: string;
  endpointPlaceholder: string;
  steps: readonly string[];
  connLabel: string;
  connEndpoint: string;
  connNote: string;
  saving: boolean;
  disabled: boolean;
  onChangeLabel: (v: string) => void;
  onChangeEndpoint: (v: string) => void;
  onChangeNote: (v: string) => void;
  onSaveManual: () => void;
  onConnected?: () => void;
}

export function SettingsNonImConnectorDetail({
  kind,
  name,
  endpointLabel,
  endpointPlaceholder,
  steps,
  connLabel,
  connEndpoint,
  connNote,
  saving,
  disabled,
  onChangeLabel,
  onChangeEndpoint,
  onChangeNote,
  onSaveManual,
  onConnected,
}: SettingsNonImConnectorDetailProps) {
  const toast = useToast();
  const [showManual, setShowManual] = useState(false);
  const [card, setCard] = useState<ConnectorSetupCardPayload>(() => buildSettingsQuickSetupCard(kind));

  return (
    <div className="stack" style={{ gap: 10 }} data-testid="social-account-inline-form">
      <ConnectorSetupCard
        card={card}
        onCardUpdated={(next) => {
          setCard(next);
          if (next.status === "connected") {
            toast(`已一键接入「${name}」`);
            void loadAssistantConfig();
            onConnected?.();
          }
        }}
      />
      <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
        <PocketButton size="sm" variant="ghost" data-testid="settings-connector-legacy-toggle" onClick={() => setShowManual((v) => !v)}>
          {showManual ? "收起高级自定义表单" : "高级自定义表单"}
        </PocketButton>
      </div>
      {showManual ? (
        <div className="v3-asst-conn-form">
          <div className="v3-social-guide-box">
            <strong>快速接入步骤</strong>
            <ol>{steps.map((step) => <li key={step}>{step}</li>)}</ol>
          </div>
          <div className="stack" style={{ gap: 4 }}>
            <label className="faint">名称</label>
            <PocketInput value={connLabel} onChange={(e) => onChangeLabel(e.target.value)} placeholder={`例如：${name}工作群`} />
          </div>
          <div className="stack" style={{ gap: 4 }}>
            <label className="faint">{endpointLabel}</label>
            <PocketInput mono value={connEndpoint} onChange={(e) => onChangeEndpoint(e.target.value)} placeholder={endpointPlaceholder} />
          </div>
          <div className="stack" style={{ gap: 4 }}>
            <label className="faint">备注（可选）</label>
            <PocketInput value={connNote} onChange={(e) => onChangeNote(e.target.value)} placeholder="例如：仅提醒 @我 的消息" />
          </div>
          <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
            <PocketButton size="sm" variant="primary" disabled={saving || disabled} onClick={onSaveManual}>
              保存并连接
            </PocketButton>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function SettingsQuickServiceStrip({ disabled }: { disabled: boolean }) {
  const toast = useToast();
  const [activeKind, setActiveKind] = useState<AssistantConnectorKind | null>(null);
  const activeCard = useMemo(() => (activeKind ? buildSettingsQuickSetupCard(activeKind) : null), [activeKind]);

  return (
    <div className="stack" style={{ gap: 8 }} data-testid="settings-quick-connect-strip">
      <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <span className="v3-social-section-label">常用外部服务一键接入</span>
        {activeKind ? (
          <PocketButton size="sm" variant="ghost" onClick={() => setActiveKind(null)}>收起</PocketButton>
        ) : null}
      </div>
      <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
        {QUICK_SERVICE_KINDS.map((kind) => {
          const tpl = getConnectorSetupTemplate(kind);
          return (
            <PocketButton
              key={kind}
              size="sm"
              variant={activeKind === kind ? "primary" : "soft"}
              disabled={disabled}
              data-testid={`settings-quick-connect-${kind}`}
              onClick={() => setActiveKind((cur) => (cur === kind ? null : kind))}
            >
              <Sparkles size={12} aria-hidden="true" />
              <span>{tpl.title}</span>
            </PocketButton>
          );
        })}
      </div>
      {activeCard ? (
        <ConnectorSetupCard
          key={activeCard.setupId}
          card={activeCard}
          onCardUpdated={(next) => {
            if (next.status === "connected") {
              toast(`已一键接入「${activeCard.title.replace(/^接入\s*/, "")}」`);
              void loadAssistantConfig();
              setActiveKind(null);
            }
          }}
        />
      ) : null}
    </div>
  );
}
