/**
 * Single-column mobile drill-in view for adding or editing one API model provider
 * inside Companion Phone OS ("服务商与模型" -> provider detail).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, CloudDownload, Loader2, Save, Trash2, Zap } from "lucide-react";
import {
  PROVIDER_PRESETS,
  type AssistantConfigView,
  type ModelAuth,
  type ModelProtocol,
  type ModelRef,
  type ModelTestResult,
  type ProviderPatch,
  type ProviderPresetItem,
  type ProviderView,
} from "@herdr-pocket/protocol";
import {
  assistantActionError,
  fetchAssistantProviderModels,
  saveAssistantConfig,
} from "../lib/assistant";
import { modelErrorText } from "../lib/modelErrors";
import { SOTA_TEXT_PRESETS } from "../lib/voicePresets";
import {
  MAX_MODELS,
  PROTOCOL_LABEL,
  URL_HINTS,
  providerName,
  speedLine,
  testDraft,
} from "../views/settings/modelTests";
import { ModelBrandIcon } from "./ModelBrandIcon";
import {
  PocketButton,
  PocketInput,
  PocketSelect,
  PocketSwitch,
  useToast,
} from "./PocketUI";

const ALL_PRESETS: readonly ProviderPresetItem[] = [
  ...PROVIDER_PRESETS,
  ...SOTA_TEXT_PRESETS.filter((p) => !PROVIDER_PRESETS.some((x) => x.id === p.id)),
];

// The provider editor coalesces a burst of URL/key edits for half a second.
// This is input debounce, not a request deadline; the explicit scan bypasses it.
const MODEL_SCAN_IDLE_MS = 500;
const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const HTTP_RE = /^https?:\/\/\S+$/i;

function deriveProviderId(
  presetId: string | null,
  label: string,
  url: string,
  existing: readonly string[],
): string {
  const taken = new Set(existing);
  let raw = presetId && presetId !== "custom" ? presetId : "";
  if (!raw && label.trim()) {
    raw = label.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  }
  if (!raw && url.trim()) {
    try {
      const host = new URL(url.trim()).hostname.replace(/^(api|llm|gateway|token-plan(?:-cn)?)\./i, "");
      raw = (host.split(".")[0] ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "");
    } catch {
      raw = "";
    }
  }
  if (!raw || !/^[a-z]/.test(raw)) raw = raw ? `p-${raw}` : "custom-gw";
  const base = raw.slice(0, 26);
  if (!taken.has(base)) return base;
  for (let i = 2; i < 99; i++) {
    if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
  }
  return `gw-${Date.now().toString(36).slice(-4)}`;
}

export function PhoneProviderDetailView({
  cfg,
  current,
  onBack,
  onSaved,
  onDeleted,
}: {
  cfg: AssistantConfigView;
  current: ProviderView | null;
  onBack: () => void;
  onSaved: (id: string) => void;
  onDeleted: () => void;
}) {
  const toast = useToast();
  const firstPreset = PROVIDER_PRESETS[0];
  const [presetId, setPresetId] = useState<string | null>(
    current ? null : (firstPreset?.id ?? "custom"),
  );
  const [label, setLabel] = useState(current?.label ?? firstPreset?.label ?? "");
  const [protocol, setProtocol] = useState<ModelProtocol>(
    current?.protocol ?? firstPreset?.protocol ?? "openai",
  );
  const [url, setUrl] = useState(current?.baseUrl ?? firstPreset?.baseUrl ?? "");
  const [auth, setAuth] = useState<"" | ModelAuth>(
    current?.auth ?? (current ? "" : (firstPreset?.auth ?? "")),
  );
  const [apiKey, setApiKey] = useState("");
  const [scanned, setScanned] = useState<string[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>(
    !current && firstPreset?.recommendedModel ? [firstPreset.recommendedModel] : [],
  );
  const [manualModel, setManualModel] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ModelTestResult | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const scanSeqRef = useRef(0);

  const id = useMemo(
    () =>
      current
        ? current.id
        : deriveProviderId(
            presetId,
            label,
            url,
            cfg.providers.map((x) => x.id),
          ),
    [current, presetId, label, url, cfg.providers],
  );

  const enabledModels = useMemo(
    () => (current ? cfg.models.filter((m) => m.provider === current.id) : []),
    [cfg.models, current],
  );
  const enabledNames = useMemo(() => new Set(enabledModels.map((m) => m.model)), [enabledModels]);
  const keyFree = protocol === "ollama" || auth === "none";
  const canScan =
    HTTP_RE.test(url.trim()) && (Boolean(apiKey.trim()) || Boolean(current?.key.set) || keyFree);

  const draftPatch = useCallback((): ProviderPatch => ({
    id,
    ...(label.trim() ? { label: label.trim() } : {}),
    protocol,
    baseUrl: url.trim(),
    ...(auth ? { auth } : {}),
    ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
  }), [id, label, protocol, url, auth, apiKey]);

  const handleScanModels = useCallback(async (quiet = false) => {
    if (!canScan) return;
    const seq = ++scanSeqRef.current;
    setScanning(true);
    setScanError(null);
    try {
      const names = await fetchAssistantProviderModels(draftPatch());
      if (scanSeqRef.current !== seq) return;
      setScanned(names);
      if (!names.length && !quiet) toast("上游未返回模型列表，可手动输入模型名");
    } catch (e) {
      if (scanSeqRef.current !== seq) return;
      setScanned([]);
      setScanError(assistantActionError(e, "拉取模型失败"));
    } finally {
      if (scanSeqRef.current === seq) setScanning(false);
    }
  }, [canScan, draftPatch, toast]);

  useEffect(() => {
    // Invalidate even if the new draft cannot scan. Neither an earlier success
    // nor its failure may replace the current provider's list or loading state.
    setScanning(false);
    setScanned(null);
    setScanError(null);
    if (!canScan) return;
    const scheduledFor = scanSeqRef.current;
    const timer = window.setTimeout(() => {
      if (scanSeqRef.current === scheduledFor) void handleScanModels(true);
    }, MODEL_SCAN_IDLE_MS);
    return () => {
      window.clearTimeout(timer);
      scanSeqRef.current += 1;
    };
  }, [canScan, handleScanModels]);

  const applyPreset = (item: ProviderPresetItem | "custom") => {
    setScanned(null);
    setScanError(null);
    setTestResult(null);
    if (item === "custom") {
      setPresetId("custom");
      setLabel("");
      setProtocol("openai");
      setUrl("");
      setAuth("");
      setPicked([]);
      return;
    }
    setPresetId(item.id);
    setLabel(item.label);
    setProtocol(item.protocol);
    setUrl(item.baseUrl);
    setAuth(item.auth ?? "");
    setPicked(item.recommendedModel ? [item.recommendedModel] : []);
  };

  const toggleExistingModel = async (modelName: string, enable: boolean) => {
    if (!current || saving) return;
    setSaving(true);
    try {
      const targetKey = `${current.id}:${modelName}`;
      const rest = cfg.models.filter((m) => `${m.provider}:${m.model}` !== targetKey);
      const next = enable
        ? [...rest, { provider: current.id, model: modelName }].slice(0, MAX_MODELS)
        : rest;
      await saveAssistantConfig({ rev: cfg.rev, models: next });
      toast(enable ? `已启用 ${modelName}` : `已停用 ${modelName}`);
    } catch (e) {
      toast(assistantActionError(e, "更新模型开关失败"), true);
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    if (!current && !ID_RE.test(id)) {
      toast("服务商代号格式不合法", true);
      return;
    }
    if (!HTTP_RE.test(url.trim())) {
      toast("请填写 http:// 或 https:// 开头的接口地址", true);
      return;
    }
    setSaving(true);
    try {
      const patch: ProviderPatch = {
        id,
        label: label.trim(),
        protocol,
        baseUrl: url.trim(),
        auth: auth || null,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      };
      const addedNames: string[] = [];
      for (const m of [...picked, manualModel]) {
        const clean = m.trim();
        if (clean && !addedNames.includes(clean) && !enabledNames.has(clean)) {
          addedNames.push(clean);
        }
      }
      let nextModels: ModelRef[] | undefined;
      if (addedNames.length > 0) {
        const added = addedNames.map((model) => ({ provider: id, model }));
        const addedKeys = new Set(added.map((m) => `${m.provider}:${m.model}`));
        const rest = cfg.models.filter((m) => !addedKeys.has(`${m.provider}:${m.model}`));
        nextModels = (!current ? [...added, ...rest] : [...rest, ...added]).slice(0, MAX_MODELS);
      }
      await saveAssistantConfig({
        rev: cfg.rev,
        providers: [patch],
        ...(nextModels ? { models: nextModels } : {}),
      });
      toast(addedNames.length ? `已保存并启用 ${addedNames.length} 个模型` : "服务商已保存");
      setApiKey("");
      setManualModel("");
      setPicked([]);
      onSaved(id);
    } catch (e) {
      toast(assistantActionError(e, "保存服务商失败"), true);
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    const targetModel = manualModel.trim() || picked[0] || enabledModels[0]?.model;
    if (!targetModel) {
      toast("请先选择或填写一个模型名称再测速", true);
      return;
    }
    setTesting(true);
    try {
      const res = await testDraft(draftPatch(), targetModel);
      setTestResult(res);
    } finally {
      setTesting(false);
    }
  };

  const handleDelete = async () => {
    if (!current || saving) return;
    setSaving(true);
    try {
      const leftModels = cfg.models.filter((m) => m.provider !== current.id);
      await saveAssistantConfig({
        rev: cfg.rev,
        providers: [{ id: current.id, remove: true }],
        ...(enabledModels.length ? { models: leftModels } : {}),
      });
      toast(`已删除「${providerName(current)}」`);
      onDeleted();
    } catch (e) {
      toast(assistantActionError(e, "删除服务商失败"), true);
    } finally {
      setSaving(false);
    }
  };

  const candidateList = useMemo(() => {
    const merged = new Set<string>();
    for (const m of enabledModels) merged.add(m.model);
    for (const m of picked) merged.add(m);
    for (const m of scanned ?? []) merged.add(m);
    return Array.from(merged).slice(0, 16);
  }, [enabledModels, picked, scanned]);

  return (
    <div className="pso-native-stack" data-testid="assistant-drawer-models-quick">
      <div className="pso-drill-bar">
        <button
          type="button"
          className="pso-drill-back"
          data-testid="drawer-provider-drill-back"
          onClick={onBack}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>服务商与模型</span>
        </button>
        <strong className="pso-drill-name truncate">
          {current ? providerName(current) : "添加服务商"}
        </strong>
      </div>

      {!current ? (
        <div className="pso-group">
          <div className="pso-group-label">快速预设</div>
          <div className="pso-chip-strip" role="group" aria-label="服务商预设">
            {ALL_PRESETS.slice(0, 8).map((item) => (
              <button
                key={item.id}
                type="button"
                className={`pso-harness-chip${presetId === item.id ? " is-selected" : ""}`}
                onClick={() => applyPreset(item)}
              >
                <span>{item.label}</span>
              </button>
            ))}
            <button
              type="button"
              className={`pso-harness-chip${presetId === "custom" ? " is-selected" : ""}`}
              onClick={() => applyPreset("custom")}
            >
              <span>自定义</span>
            </button>
          </div>
        </div>
      ) : null}

      <div className="pso-group">
        <div className="pso-group-label">基础连接</div>
        <div className="pso-card pso-form-card">
          <div className="pso-field">
            <label className="pso-field-label">显示名称</label>
            <PocketInput
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="例如：主力网关"
            />
          </div>

          <div className="pso-field">
            <label className="pso-field-label">接口协议</label>
            <PocketSelect
              ariaLabel="接口协议"
              value={protocol}
              onValueChange={(v) => setProtocol(v as ModelProtocol)}
              options={(Object.keys(PROTOCOL_LABEL) as ModelProtocol[]).map((key) => ({
                value: key,
                label: PROTOCOL_LABEL[key],
              }))}
            />
          </div>

          <div className="pso-field">
            <label className="pso-field-label">接口地址</label>
            <PocketInput
              mono
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={URL_HINTS[protocol]}
            />
          </div>

          {!keyFree ? (
            <div className="pso-field">
              <label className="pso-field-label">API 密钥</label>
              <PocketInput
                mono
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={
                  current?.key.set ? `已保存密钥 ···${current.key.hint || ""}` : "输入 API Key"
                }
              />
            </div>
          ) : null}
        </div>
      </div>

      <div className="pso-group">
        <div className="pso-group-head">
          <span className="pso-group-label">模型开关</span>
          <PocketButton
            size="sm"
            variant="ghost"
            disabled={!canScan || scanning}
            onClick={() => void handleScanModels(false)}
          >
            {scanning ? <Loader2 size={12} className="pk-spin" /> : <CloudDownload size={12} />}
            <span>{scanning ? "拉取中" : "获取列表"}</span>
          </PocketButton>
        </div>

        <div className="pso-card pso-list-card">
          {scanError ? <div className="pso-inline-note is-error">{scanError}</div> : null}

          {candidateList.map((modelName) => {
            const isEnabled = current ? enabledNames.has(modelName) : picked.includes(modelName);
            return (
              <div key={modelName} className="pso-switch-row">
                <span className="pso-model-ic" aria-hidden="true">
                  <ModelBrandIcon model={modelName} provider={protocol} size={15} />
                </span>
                <div className="pso-row-copy">
                  <strong className="mono truncate">{modelName}</strong>
                </div>
                <PocketSwitch
                  checked={isEnabled}
                  disabled={saving}
                  label={modelName}
                  onCheckedChange={(next) => {
                    if (current) {
                      void toggleExistingModel(modelName, next);
                    } else {
                      setPicked((prev) =>
                        next ? [...prev, modelName] : prev.filter((x) => x !== modelName),
                      );
                    }
                  }}
                />
              </div>
            );
          })}

          <div className="pso-manual-model-row">
            <PocketInput
              mono
              value={manualModel}
              onChange={(e) => setManualModel(e.target.value)}
              placeholder="手动补充模型名，如 gpt-5.4"
            />
          </div>
        </div>
      </div>

      {testResult ? (
        <div className={`pso-test-banner${testResult.ok ? " is-ok" : " is-err"}`} role="status">
          <strong>{testResult.ok ? "连通正常" : "连通失败"}</strong>
          <small>
            {testResult.ok ? speedLine(testResult) : modelErrorText(testResult.error).title}
          </small>
        </div>
      ) : null}

      <div className="pso-action-stack">
        <div className="pso-action-pair">
          <PocketButton
            size="sm"
            variant="soft"
            disabled={testing || saving}
            onClick={() => void handleTest()}
          >
            {testing ? <Loader2 size={13} className="pk-spin" /> : <Zap size={13} />}
            <span>{testing ? "测速中…" : "测试连通"}</span>
          </PocketButton>
          <PocketButton
            size="sm"
            variant="primary"
            disabled={saving}
            data-testid="phone-provider-save-btn"
            onClick={() => void handleSave()}
          >
            <Save size={13} />
            <span>{saving ? "保存中…" : "保存服务商"}</span>
          </PocketButton>
        </div>

        {current ? (
          confirmDelete ? (
            <div className="pso-danger-confirm">
              <span>删除后同时停用其下模型？</span>
              <div className="pso-danger-btns">
                <PocketButton size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                  取消
                </PocketButton>
                <PocketButton
                  size="sm"
                  variant="danger"
                  disabled={saving}
                  onClick={() => void handleDelete()}
                >
                  确认删除
                </PocketButton>
              </div>
            </div>
          ) : (
            <PocketButton
              size="sm"
              variant="ghost"
              className="pso-danger-link"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={13} />
              <span>删除此服务商</span>
            </PocketButton>
          )
        ) : null}
      </div>
    </div>
  );
}
