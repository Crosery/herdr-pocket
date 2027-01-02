/**
 * Inline elevated multi-account & provider registration panel for QuotasPane.
 * Renders inline inside SettingsFrame (zero nested PocketModal) while preserving
 * `data-testid="quotas-toolbar-login-tray"` and Escape-to-close ergonomics.
 */

import { useEffect, useMemo } from "react";
import { ArrowUpRight, Monitor, RefreshCw, ShieldCheck, UserPlus, X } from "lucide-react";
import {
  PROVIDER_PRESETS,
  resolveModelBrand,
  type ManagedAccountProvider,
  type ProviderPresetItem,
} from "@herdr-pocket/protocol";
import { AccountInlineLoginCard } from "../AccountInlineLoginCard";
import { ModelBrandIcon } from "../ModelBrandIcon";
import { PocketButton, PocketIconButton, PocketSelect, type SelectOption } from "../PocketUI";
import type { HostQuotaTarget } from "../../lib/hostQuotasStore";
import { SOTA_TEXT_PRESETS } from "../../lib/voicePresets";

interface ManagedProviderTileSpec {
  provider: ManagedAccountProvider;
  brand: string;
  title: string;
  subtitle: string;
}

const MANAGED_TILES: readonly ManagedProviderTileSpec[] = [
  {
    provider: "google",
    brand: "gemini",
    title: "Antigravity",
    subtitle: "Google Gemini OAuth",
  },
  {
    provider: "codex",
    brand: "openai",
    title: "Codex",
    subtitle: "OpenAI CLI OAuth",
  },
  {
    provider: "claude",
    brand: "claude",
    title: "Claude",
    subtitle: "Anthropic CLI OAuth",
  },
];

interface ApiProviderQuickTile {
  id: string;
  label: string;
  brand: string;
  hint: string;
}

const CURATED_API_TILE_ORDER = [
  "deepseek",
  "qwen",
  "moonshot",
  "zhipu",
  "minimax",
  "openrouter",
  "xai",
  "siliconflow",
  "mimo",
  "ollama",
] as const;

function buildApiProviderQuickTiles(): ApiProviderQuickTile[] {
  const byId = new Map<string, ProviderPresetItem>();
  for (const item of [...PROVIDER_PRESETS, ...SOTA_TEXT_PRESETS]) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  const extra: Record<string, { label: string; brand: string; hint: string }> = {
    deepseek: { label: "DeepSeek", brand: "deepseek", hint: "API Key" },
    qwen: { label: "通义千问", brand: "qwen", hint: "DashScope" },
    moonshot: { label: "Kimi", brand: "kimi", hint: "Moonshot" },
    zhipu: { label: "智谱 GLM", brand: "zhipu", hint: "BigModel" },
    minimax: { label: "MiniMax", brand: "minimax", hint: "Coding Plan" },
    openrouter: { label: "OpenRouter", brand: "openrouter", hint: "聚合路由" },
    xai: { label: "xAI Grok", brand: "xai", hint: "API Key" },
    siliconflow: { label: "SiliconFlow", brand: "siliconcloud", hint: "推理平台" },
    mimo: { label: "小米 MiMo", brand: "xiaomimimo", hint: "Token Plan" },
    ollama: { label: "Ollama", brand: "ollama", hint: "本机模型" },
  };
  const out: ApiProviderQuickTile[] = [];
  for (const id of CURATED_API_TILE_ORDER) {
    const preset = byId.get(id);
    const meta = extra[id];
    if (!meta && !preset) continue;
    out.push({
      id,
      label: meta?.label ?? preset!.label,
      brand: meta?.brand ?? id,
      hint: meta?.hint ?? (preset?.auth === "none" ? "本机" : "API Key"),
    });
  }
  return out;
}

const API_QUICK_TILES = buildApiProviderQuickTiles();

export interface AccountRegistrationModalProps {
  hosts: readonly HostQuotaTarget[];
  selectedHostId: string;
  onSelectHostId: (hostId: string) => void;
  selectedProvider: ManagedAccountProvider | null;
  onSelectProvider: (provider: ManagedAccountProvider | null) => void;
  registeredCountByProvider: Readonly<Partial<Record<ManagedAccountProvider, number>>>;
  capturing: boolean;
  onCaptureHost: (host: HostQuotaTarget) => void;
  onOpenApiProviders: () => void;
  onClose: () => void;
}

export function AccountRegistrationModal({
  hosts,
  selectedHostId,
  onSelectHostId,
  selectedProvider,
  onSelectProvider,
  registeredCountByProvider,
  capturing,
  onCaptureHost,
  onOpenApiProviders,
  onClose,
}: AccountRegistrationModalProps) {
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const activeHost = useMemo(
    () => hosts.find((h) => h.id === selectedHostId) ?? hosts[0] ?? null,
    [hosts, selectedHostId],
  );

  const hostOptions = useMemo<SelectOption[]>(
    () => hosts.map((h) => ({ value: h.id, label: h.name || h.id })),
    [hosts],
  );

  if (!activeHost) return null;

  return (
    <section
      className="sf-quota-toolbar-login-tray sf-reg-panel"
      data-testid="quotas-toolbar-login-tray"
      aria-label="新增或登记账号"
    >
      <div className="sf-reg-head">
        <div className="sf-reg-head-copy">
          <div className="sf-reg-title">新增或登记账号</div>
          <div className="sf-reg-sub">
            <ShieldCheck size={11.5} aria-hidden="true" />
            <span>写入「{activeHost.name}」本机凭据库 · 按设备隔离</span>
          </div>
        </div>
        <div className="sf-reg-head-right">
          {hosts.length > 1 ? (
            <div className="sf-reg-host-select">
              <Monitor size={12} aria-hidden="true" className="sf-reg-host-ic" />
              <PocketSelect
                size="sm"
                ariaLabel="选择目标设备"
                value={activeHost.id}
                options={hostOptions}
                onValueChange={onSelectHostId}
              />
            </div>
          ) : null}
          <PocketIconButton size="sm" aria-label="关闭新增账号面板" onClick={onClose}>
            <X size={13} />
          </PocketIconButton>
        </div>
      </div>

      {/* Section 1: Managed OAuth Multi-Account Subscriptions */}
      <div className="sf-reg-section">
        <div className="sf-reg-section-head">
          <span className="sf-reg-section-title">托管订阅账号（免终端 OAuth 登录）</span>
          <PocketButton
            size="sm"
            variant="soft"
            data-testid="quotas-modal-scan-cli-btn"
            disabled={capturing}
            onClick={() => onCaptureHost(activeHost)}
          >
            {capturing ? <RefreshCw size={12} className="spin" /> : <UserPlus size={12} />}
            <span>扫描并登记本机 CLI 已登录账号</span>
          </PocketButton>
        </div>

        <div className="sf-reg-managed-grid">
          {MANAGED_TILES.map((tile) => {
            const selected = selectedProvider === tile.provider;
            const count = registeredCountByProvider[tile.provider] ?? 0;
            const brandId = resolveModelBrand(undefined, { provider: tile.brand, label: tile.title }) ?? undefined;
            return (
              <button
                key={tile.provider}
                type="button"
                data-testid={`quotas-toolbar-login-${tile.provider}`}
                className={`sf-reg-vendor-tile is-managed${selected ? " is-selected" : ""}`}
                onClick={() => onSelectProvider(selected ? null : tile.provider)}
              >
                <span className="sf-vendor-icon-chip is-md" data-brand={brandId} aria-hidden="true">
                  <ModelBrandIcon provider={tile.brand} label={tile.title} size={18} />
                </span>
                <span className="sf-reg-vendor-copy">
                  <span className="sf-reg-vendor-name truncate">{tile.title}</span>
                  <span className="sf-reg-vendor-sub truncate">{tile.subtitle}</span>
                </span>
                <span className={`sf-reg-count-pill mono num${count > 0 ? " has-items" : ""}`}>
                  {count > 0 ? `已有 ${count}` : "未登记"}
                </span>
              </button>
            );
          })}
        </div>

        {selectedProvider ? (
          <div className="sf-reg-inline-login">
            <AccountInlineLoginCard
              host={activeHost}
              provider={selectedProvider}
              onCancel={() => onSelectProvider(null)}
              onCompleted={onClose}
            />
          </div>
        ) : null}
      </div>

      {/* Section 2: API Key & Model Gateway Providers */}
      <div className="sf-reg-section sf-reg-section-api">
        <div className="sf-reg-section-head">
          <span className="sf-reg-section-title">API Key 与模型服务商快捷入口</span>
          <button
            type="button"
            className="sf-reg-all-providers-link"
            data-testid="quotas-modal-open-api-providers"
            onClick={() => {
              onClose();
              onOpenApiProviders();
            }}
          >
            <span>全部模型服务商</span>
            <ArrowUpRight size={11.5} aria-hidden="true" />
          </button>
        </div>

        <div className="sf-reg-api-grid" data-testid="quotas-modal-api-grid">
          {API_QUICK_TILES.map((tile) => {
            const brandId = resolveModelBrand(undefined, { provider: tile.brand, label: tile.label }) ?? undefined;
            return (
              <button
                key={tile.id}
                type="button"
                className="sf-reg-api-tile"
                data-testid={`quotas-api-vendor-${tile.id}`}
                onClick={() => {
                  onClose();
                  onOpenApiProviders();
                }}
              >
                <span className="sf-vendor-icon-chip is-sm" data-brand={brandId} aria-hidden="true">
                  <ModelBrandIcon provider={tile.brand} label={tile.label} size={15} />
                </span>
                <span className="sf-reg-api-copy">
                  <span className="sf-reg-api-name truncate">{tile.label}</span>
                  <span className="sf-reg-api-hint truncate">{tile.hint}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
