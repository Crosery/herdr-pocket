/**
 * Permissions, failover chain, and background upkeep sections for
 * Companion Phone OS "回复方式" subpage (`PhoneReplySettingsSubPage`).
 */
import { useState } from "react";
import {
  Brain,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Layers,
  Plus,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  formatAcpHarnessLabel,
  normalizeAcpFallbacksOnPrimarySwitch,
  type AcpFallbackCandidate,
  type AcpHarnessInfoView,
  type AssistantAcpConfig,
  type AssistantExecutionMode,
  type AssistantSubAssistantConfig,
} from "@herdr-pocket/protocol";
import { PocketButton, PocketIconButton, PocketInput, PocketSelect, PocketSwitch } from "./PocketUI";

export interface PhoneReplyUpkeepSectionProps {
  mode: AssistantExecutionMode;
  acp: AssistantAcpConfig;
  subCfg: AssistantSubAssistantConfig;
  harnesses: readonly AcpHarnessInfoView[];
  harnessSelectOptions: Array<{ value: string; label: string; badge?: string }>;
  subModelOptions: Array<{ value: string; label: string }>;
  subEngineFollowLabel: string;
  savingEngine: boolean;
  canSave: boolean;
  onChangeAcp: (next: AssistantAcpConfig, toastMsg?: string) => void;
  onChangeSub: (next: AssistantSubAssistantConfig) => void;
  onManualSave: () => void;
}

export function PhoneReplyUpkeepSection({
  mode,
  acp,
  subCfg,
  harnesses,
  harnessSelectOptions,
  subModelOptions,
  subEngineFollowLabel,
  savingEngine,
  canSave,
  onChangeAcp,
  onChangeSub,
  onManualSave,
}: PhoneReplyUpkeepSectionProps) {
  const [fallbacksOpen, setFallbacksOpen] = useState(false);
  const [fbHarness, setFbHarness] = useState("codex");
  const [fbModel, setFbModel] = useState("");

  const handleAddFallback = () => {
    const h = fbHarness.trim();
    const m = fbModel.trim();
    if (!h && !m) return;
    const candidate: AcpFallbackCandidate = {
      ...(h ? { harness: h } : {}),
      ...(m ? { model: m } : {}),
    };
    const nextAcp = { ...acp, fallbacks: [...(acp.fallbacks ?? []), candidate] };
    setFbModel("");
    onChangeAcp(nextAcp, "已添加备用智能体");
  };

  return (
    <>
      {mode === "acp" ? (
        <div className="pso-group">
          <div className="pso-group-label">权限与容灾</div>
          <div className="pso-card pso-list-card">
            <div className="pso-stacked-row">
              <div className="pso-row-top">
                <span className="pso-row-ic is-sky" aria-hidden="true">
                  <ShieldCheck size={14} />
                </span>
                <div className="pso-row-copy">
                  <strong>执行权限</strong>
                  <small>只读默认免打扰，敏感改动可要求确认</small>
                </div>
              </div>
              <PocketSelect
                ariaLabel="执行权限"
                value={acp.permissionMode ?? "auto"}
                onValueChange={(v) =>
                  onChangeAcp({
                    ...acp,
                    permissionMode: v === "ask" ? "ask" : "auto",
                  })
                }
                options={[
                  { value: "auto", label: "安全操作自动放行" },
                  { value: "ask", label: "敏感操作前询问" },
                ]}
              />
            </div>

            <div className="pso-switch-row">
              <span className="pso-row-ic is-pink" aria-hidden="true">
                <Cpu size={14} />
              </span>
              <div className="pso-row-copy">
                <strong>自动容灾切换</strong>
                <small>额度不足或离线时自动切换备用引擎</small>
              </div>
              <PocketSwitch
                checked={acp.fallbackToModel !== false}
                label="自动容灾切换"
                onCheckedChange={(v) =>
                  onChangeAcp({
                    ...acp,
                    fallbackToModel: v,
                    fallbacks: v
                      ? normalizeAcpFallbacksOnPrimarySwitch({
                          nextHarness: acp.harness,
                          nextModel: acp.model,
                          existingFallbacks: acp.fallbacks,
                          harnesses,
                          autoFailover: true,
                        })
                      : [],
                  })
                }
              />
            </div>

            <button
              type="button"
              className="pso-nav-row"
              aria-expanded={fallbacksOpen}
              onClick={() => setFallbacksOpen((v) => !v)}
            >
              <span className="pso-row-ic is-lav" aria-hidden="true">
                <Layers size={14} />
              </span>
              <span className="pso-row-copy">
                <strong>备用智能体顺序</strong>
                <small>
                  {(acp.fallbacks?.length ?? 0) > 0
                    ? `已设 ${acp.fallbacks!.length} 个备用接力`
                    : "自动选择可用备用"}
                </small>
              </span>
              {fallbacksOpen ? (
                <ChevronDown size={15} className="pso-chevron" aria-hidden="true" />
              ) : (
                <ChevronRight size={15} className="pso-chevron" aria-hidden="true" />
              )}
            </button>

            {fallbacksOpen ? (
              <div className="pso-sub-drawer">
                {(acp.fallbacks ?? []).map((fb, idx) => (
                  <div
                    key={`${fb.harness ?? ""}-${fb.model ?? ""}-${idx}`}
                    className="pso-fb-item"
                  >
                    <span className="pso-fb-idx mono">{idx + 1}</span>
                    <div className="pso-row-copy">
                      <strong className="truncate">
                        {formatAcpHarnessLabel(fb.harness || acp.harness)}
                      </strong>
                      <small className="mono truncate">{fb.model || "默认模型"}</small>
                    </div>
                    <PocketIconButton
                      size="sm"
                      aria-label={`移除第 ${idx + 1} 个备选项`}
                      onClick={() =>
                        onChangeAcp({
                          ...acp,
                          fallbacks: (acp.fallbacks ?? []).filter((_, i) => i !== idx),
                        })
                      }
                    >
                      <Trash2 size={13} />
                    </PocketIconButton>
                  </div>
                ))}
                <div className="pso-fb-add-form">
                  <PocketSelect
                    ariaLabel="备用智能体"
                    value={fbHarness}
                    onValueChange={setFbHarness}
                    options={harnessSelectOptions}
                  />
                  <div className="pso-fb-add-row">
                    <PocketInput
                      mono
                      value={fbModel}
                      onChange={(e) => setFbModel(e.target.value)}
                      placeholder="模型名（可留空）"
                    />
                    <PocketButton size="sm" variant="soft" onClick={handleAddFallback}>
                      <Plus size={13} />
                      <span>添加</span>
                    </PocketButton>
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="pso-group">
        <div className="pso-group-label">后台整理与提醒</div>
        <div className="pso-card pso-list-card">
          <div className="pso-switch-row">
            <span className="pso-row-ic is-mint" aria-hidden="true">
              <Sparkles size={14} />
            </span>
            <div className="pso-row-copy">
              <strong>在后台自动整理</strong>
              <small>对话结束后静默提炼记忆与日程</small>
            </div>
            <PocketSwitch
              checked={subCfg.enabled}
              label="在后台自动整理"
              onCheckedChange={(v) => onChangeSub({ ...subCfg, enabled: v })}
            />
          </div>

          {subCfg.enabled ? (
            <>
              <div className="pso-switch-row">
                <span className="pso-row-ic is-lav" aria-hidden="true">
                  <Brain size={14} />
                </span>
                <div className="pso-row-copy">
                  <strong>自动沉淀长期记忆</strong>
                  <small>记住你的偏好与项目背景</small>
                </div>
                <PocketSwitch
                  checked={subCfg.autoMemory}
                  label="自动沉淀长期记忆"
                  onCheckedChange={(v) => onChangeSub({ ...subCfg, autoMemory: v })}
                />
              </div>

              <div className="pso-switch-row">
                <span className="pso-row-ic is-sky" aria-hidden="true">
                  <Calendar size={14} />
                </span>
                <div className="pso-row-copy">
                  <strong>自动更新日程与待办</strong>
                  <small>同步约定的安排并勾掉已完成事项</small>
                </div>
                <PocketSwitch
                  checked={subCfg.autoCalendar}
                  label="自动更新日程与待办"
                  onCheckedChange={(v) => onChangeSub({ ...subCfg, autoCalendar: v })}
                />
              </div>

              <div className="pso-switch-row">
                <span className="pso-row-ic is-pink" aria-hidden="true">
                  <Layers size={14} />
                </span>
                <div className="pso-row-copy">
                  <strong>重要进展主动提醒</strong>
                  <small>任务完成或需拍板时及时通知</small>
                </div>
                <PocketSwitch
                  checked={subCfg.autoWake}
                  label="重要进展主动提醒"
                  onCheckedChange={(v) => onChangeSub({ ...subCfg, autoWake: v })}
                />
              </div>

              <div className="pso-stacked-row">
                <div className="pso-row-top">
                  <span className="pso-row-ic is-sky" aria-hidden="true">
                    <Cpu size={14} />
                  </span>
                  <div className="pso-row-copy">
                    <strong>整理所用模型</strong>
                    <small data-testid="sub-assistant-active-engine-detail" className="truncate">
                      {subCfg.model ? `独立模型：${subCfg.model.model}` : subEngineFollowLabel}
                    </small>
                  </div>
                </div>
                <PocketSelect
                  ariaLabel="整理所用模型"
                  value={subCfg.model ? `${subCfg.model.provider}::${subCfg.model.model}` : ""}
                  onValueChange={(v) => {
                    let nextModel: AssistantSubAssistantConfig["model"] = null;
                    if (v) {
                      const [provider, ...rest] = v.split("::");
                      const modelName = rest.join("::");
                      if (provider && modelName) nextModel = { provider, model: modelName };
                    }
                    onChangeSub({ ...subCfg, model: nextModel });
                  }}
                  options={subModelOptions}
                />
              </div>
            </>
          ) : null}
        </div>
      </div>

      <div className="pso-bottom-bar">
        <span className="pso-bottom-hint">
          {savingEngine ? "正在同步…" : "所有更改实时多端同步"}
        </span>
        <PocketButton
          variant="soft"
          size="sm"
          disabled={savingEngine || !canSave}
          data-testid="assistant-save-engine-btn"
          onClick={onManualSave}
        >
          <Check size={13} />
          <span>{savingEngine ? "同步中…" : "已保存偏好"}</span>
        </PocketButton>
      </div>
    </>
  );
}
