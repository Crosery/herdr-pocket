import { useMemo, useRef, useState } from "react";
import { CloudDownload, Save, Sparkles } from "lucide-react";
import {
  ADMIN_PROVIDER_PRESETS, PROTOCOL_LABEL, adminApi, type AdminPresetItem, type AssistantConfigView,
  type ModelAuth, type ModelProtocol, type ModelTestResult, type ProviderView,
} from "../../lib/api";
import {
  PocketButton, PocketDialog, PocketInput, PocketSegmented, PocketSelect, PocketSwitch, useToast,
} from "../ui/PocketUI";
import { withModels } from "./modelOrder";

type Step = "preset" | "connection" | "models";
const steps: Array<{ value: Step; label: string }> = [
  { value: "preset", label: "快捷预设" },
  { value: "connection", label: "连接设置" },
  { value: "models", label: "模型与测速" },
];

function deriveProviderId(presetId: string | null, label: string, url: string, existing: readonly string[]): string {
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

// A fresh editor instance owns one draft. Cancel and reopen cannot inherit a key or a scan.
export function ProviderEditor({ config, editingProv, onConfigUpdated, onClose }: {
  config: AssistantConfigView;
  editingProv: ProviderView | null;
  onConfigUpdated: (cfg: AssistantConfigView) => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const initial = ADMIN_PROVIDER_PRESETS[0]!;
  const source = editingProv ?? initial;
  const recommended = editingProv ? undefined : initial.recommendedModel;
  const [step, setStep] = useState<Step>(editingProv ? "connection" : "preset");
  const [presetId, setPresetId] = useState<string | null>(editingProv ? null : initial.id);
  const [pId, setPId] = useState(editingProv?.id || "");
  const [pIdEdited, setPIdEdited] = useState(false);
  const [pLabel, setPLabel] = useState(source.label ?? "");
  const [pProtocol, setPProtocol] = useState<ModelProtocol>(source.protocol);
  const [pAuth, setPAuth] = useState<"" | ModelAuth>(source.auth ?? "");
  const [pUrl, setPUrl] = useState(source.baseUrl);
  const [pKey, setPKey] = useState("");
  const [pMore, setPMore] = useState(!!editingProv?.auth);
  // Modal upstream scanner + model enablement
  const [modalScanned, setModalScanned] = useState<string[] | null>(null);
  const [modalScanning, setModalScanning] = useState(false);
  const [modalScanErr, setModalScanErr] = useState<string | null>(null);
  const [modalFilter, setModalFilter] = useState("");
  const [modalPicked, setModalPicked] = useState<string[]>(recommended ? [recommended] : []);
  const [modalManualModel, setModalManualModel] = useState("");
  const [modalMakeMain, setModalMakeMain] = useState(!editingProv);
  const [modalTestModel, setModalTestModel] = useState(recommended ?? config.models.find(m => m.provider === editingProv?.id)?.model ?? "");
  const [modalTesting, setModalTesting] = useState(false);
  const [modalTestResult, setModalTestResult] = useState<ModelTestResult | null>(null);
  const [savingProv, setSavingProv] = useState(false);
  const scanSeqRef = useRef(0);
  const testSeqRef = useRef(0);
  const effectiveId = useMemo(
    () => (editingProv ? editingProv.id : pIdEdited && pId.trim() ? pId.trim() : deriveProviderId(presetId, pLabel, pUrl, config.providers.map((x) => x.id))),
    [editingProv, pIdEdited, pId, presetId, pLabel, pUrl, config.providers],
  );

  const applyPreset = (item: AdminPresetItem | "custom") => {
    if ((item === "custom" ? "custom" : item.id) === presetId) return;
    setPKey("");
    setPIdEdited(false);
    setPMore(false);
    setModalManualModel("");
    setModalScanned(null);
    setModalScanErr(null);
    setModalTestResult(null);
    if (item === "custom") {
      setPresetId("custom");
      setPLabel("");
      setPProtocol("openai");
      setPAuth("");
      setPUrl("");
      setModalPicked([]);
      setModalTestModel("");
      return;
    }
    setPresetId(item.id);
    setPLabel(item.label);
    setPProtocol(item.protocol);
    setPAuth(item.auth ?? "");
    setPUrl(item.baseUrl);
    setModalPicked(item.recommendedModel ? [item.recommendedModel] : []);
    setModalTestModel(item.recommendedModel ?? "");
  };

  const canScanDraft =
    /^https?:\/\/\S+$/i.test(pUrl.trim()) &&
    (Boolean(pKey.trim()) || Boolean(editingProv?.key.set) || pAuth === "none" || pProtocol === "ollama");

  const scanDraftModels = async (silent = false) => {
    if (!canScanDraft) return;
    const seq = ++scanSeqRef.current;
    setModalScanning(true);
    setModalScanErr(null);
    try {
      const draft: Record<string, unknown> = {
        id: effectiveId,
        protocol: pProtocol,
        baseUrl: pUrl.trim(),
        auth: pAuth || null,
      };
      if (pKey.trim()) draft.apiKey = pKey.trim();
      const res = await adminApi.fetchProviderModels(draft);
      if (scanSeqRef.current !== seq) return;
      setModalScanned(res.models);
      if (res.models.length) {
        setModalTestModel(prev => prev || res.models[0]!);
      }
      if (!res.models.length && !silent) toast("上游没有返回模型，可手动填模型名");
    } catch (e) {
      if (scanSeqRef.current !== seq) return;
      setModalScanned([]);
      setModalScanErr((e as Error).message);
    } finally {
      if (scanSeqRef.current === seq) setModalScanning(false);
    }
  };

  // Entering the model step commits the connection fields. No partial key or URL is sent as the user types.
  const changeStep = (next: Step) => {
    if (step === next) return;
    scanSeqRef.current++;
    testSeqRef.current++;
    setModalScanning(false);
    setModalTesting(false);
    setModalFilter("");
    setModalScanErr(null);
    setModalScanned(null);
    setModalTestResult(null);
    setStep(next);
    if (next === "models" && canScanDraft) void scanDraftModels(true);
  };

  const selectTestTarget = (target: string) => {
    testSeqRef.current++;
    setModalTesting(false);
    setModalTestResult(null);
    setModalTestModel(target);
  };

  const runDraftTest = async () => {
    const targetModel = modalTestModel.trim() || modalPicked[0] || modalManualModel.trim();
    if (!targetModel) {
      toast("先选一个或填写要测速的模型名", true);
      return;
    }
    const seq = ++testSeqRef.current;
    setModalTesting(true);
    setModalTestResult(null);
    try {
      const draft: Record<string, unknown> = {
        id: effectiveId,
        label: pLabel.trim(),
        protocol: pProtocol,
        baseUrl: pUrl.trim(),
        auth: pAuth || null,
      };
      if (pKey.trim()) draft.apiKey = pKey.trim();
      const res = await adminApi.testModel(draft, targetModel);
      if (testSeqRef.current === seq) setModalTestResult(res);
    } catch (e) {
      if (testSeqRef.current === seq) setModalTestResult({ ok: false, error: (e as Error).message });
    } finally {
      if (testSeqRef.current === seq) setModalTesting(false);
    }
  };

  const chosenModalModels = useMemo(() => {
    const out: string[] = [];
    for (const m of modalPicked) if (m.trim() && !out.includes(m.trim())) out.push(m.trim());
    if (modalManualModel.trim() && !out.includes(modalManualModel.trim())) out.push(modalManualModel.trim());
    return out;
  }, [modalPicked, modalManualModel]);

  const saveProvider = async () => {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(effectiveId)) {
      toast("服务商代号只能用小写字母开头 + 小写字母/数字/短横线", true);
      return;
    }
    if (!/^https?:\/\/\S+$/i.test(pUrl.trim())) {
      toast("请填写有效的 http:// 或 https:// 地址", true);
      return;
    }
    const picked = chosenModalModels.map(model => ({ provider: effectiveId, model }));
    const order = picked.length ? withModels(config.models, picked, modalMakeMain) : undefined;
    if (order && !order.ok) {
      toast(order.reason, true);
      return;
    }
    setSavingProv(true);
    try {
      const patch: Record<string, unknown> = {
        id: effectiveId,
        label: pLabel.trim(),
        protocol: pProtocol,
        baseUrl: pUrl.trim(),
        auth: pAuth || null,
      };
      if (pKey.trim()) patch.apiKey = pKey.trim();
      const cfg = await adminApi.saveConfig({
        rev: config.rev,
        providers: [patch],
        ...(order ? { models: order.models } : {}),
      });
      onConfigUpdated(cfg);
      onClose();
      toast(chosenModalModels.length ? `已保存「${pLabel.trim() || effectiveId}」并启用 ${chosenModalModels.join("、")}` : "服务商已保存");
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setSavingProv(false);
    }
  };

  const filteredModalModels = (modalScanned ?? []).filter((m) => !modalFilter.trim() || m.toLowerCase().includes(modalFilter.trim().toLowerCase()));

  return (
    <PocketDialog open wide onOpenChange={(open) => { if (!open && !savingProv) onClose(); }}
      title={editingProv ? `配置服务商：${editingProv.label || editingProv.id}` : "一键添加模型服务商"}>
      <PocketSegmented<Step> value={step} options={editingProv ? steps.filter(s => s.value !== "preset") : steps} onChange={changeStep} />
      <div key={step} className="stack provider-editor model-editor">
        {step === "preset" && (
          <>
            <div className="model-suggestions">
              {ADMIN_PROVIDER_PRESETS.map(item => (
                <button key={item.id} type="button" className="slot-chip" aria-pressed={presetId === item.id}
                  onClick={() => applyPreset(item)}>{item.label}</button>
              ))}
              <button type="button" className="slot-chip" aria-pressed={presetId === "custom"}
                onClick={() => applyPreset("custom")}>自定义接口</button>
            </div>
            <div className="model-preview">
              <strong>{pLabel || "自定义接口"}</strong>
              <span className="faint mono">{pUrl || "在连接设置中填写服务地址"}</span>
              {chosenModalModels.length > 0 && <span className="mono">待启用：{chosenModalModels.join("、")}</span>}
            </div>
            <PocketButton variant="soft" onClick={() => changeStep("connection")}>设置连接</PocketButton>
          </>
        )}
        {step === "connection" && <>
          <div className="model-fields">
            <div className="field">
              <span className="field-label">显示名称</span>
              <PocketInput value={pLabel} onChange={(e) => setPLabel(e.target.value)} placeholder={initial.label} />
            </div>
            <div className="field">
              <span className="field-label">协议类型</span>
              <PocketSelect
                value={pProtocol}
                onValueChange={(v) => setPProtocol(v as ModelProtocol)}
                ariaLabel="协议类型"
                options={Object.entries(PROTOCOL_LABEL).map(([value, label]) => ({ value, label }))}
              />
            </div>
          </div>

          <div className="field">
            <span className="field-label">接口 Base URL</span>
            <PocketInput
              mono
              value={pUrl}
              onChange={(e) => setPUrl(e.target.value)}
              placeholder={ADMIN_PROVIDER_PRESETS.find(p => p.protocol === pProtocol)?.baseUrl}
            />
          </div>

          {pProtocol !== "ollama" || pAuth === "bearer" ? (
            <div className="field">
              <span className="field-label">{editingProv?.key.set ? "API 密钥（留空保持原值）" : "API 密钥"}</span>
              <PocketInput
                mono
                type="password"
                value={pKey}
                onChange={(e) => setPKey(e.target.value)}
                placeholder={editingProv?.key.set ? `当前已设 ··${editingProv.key.hint || "****"}` : "输入或粘贴 API Key"}
              />
            </div>
          ) : (
            <div className="faint">Ollama 本地接口默认免密钥，填写地址即可直接扫描。</div>
          )}

          <div className="stack">
            <PocketButton size="sm" variant="ghost" onClick={() => setPMore((v) => !v)}>
              <span>{pMore ? "收起高级设置（代号 / 鉴权头）" : `高级设置（代号：${effectiveId}）`}</span>
            </PocketButton>
            {pMore ? (
              <div className="model-fields">
                <div className="field">
                  <span className="field-label">服务商代号 ID</span>
                  <PocketInput
                    mono
                    disabled={!!editingProv}
                    value={editingProv ? editingProv.id : pIdEdited ? pId : effectiveId}
                    onChange={(e) => {
                      setPIdEdited(true);
                      setPId(e.target.value.toLowerCase());
                    }}
                    placeholder="my-gateway"
                  />
                </div>
                <div className="field">
                  <span className="field-label">鉴权方式</span>
                  <PocketSelect
                    value={pAuth}
                    onValueChange={(v) => setPAuth(v as "" | ModelAuth)}
                    options={[
                      { value: "", label: "按协议自动匹配" },
                      { value: "bearer", label: "Bearer" },
                      { value: "x-api-key", label: "x-api-key" },
                      { value: "api-key", label: "api-key" },
                      { value: "x-goog-api-key", label: "x-goog-api-key" },
                      { value: "none", label: "无需密钥" },
                    ]}
                  />
                </div>
              </div>
            ) : null}
          </div>

          <PocketButton variant="soft" onClick={() => changeStep("models")}>选择模型</PocketButton>
        </>}
        {step === "models" && (
          <div className="stack">
            <div className="between wrap">
              <div>
                <div style={{ fontWeight: 800, fontSize: 13.5 }}>扫描上游模型并启用</div>
                <div className="faint">{canScanDraft ? "点击模型可多选，也能手动补充" : "请在连接设置中补全地址与鉴权信息"}</div>
              </div>
              <PocketButton size="sm" variant="soft" disabled={!canScanDraft || modalScanning} onClick={() => void scanDraftModels(false)}>
                <CloudDownload size={13} />
                <span>{modalScanning ? "扫描中…" : "扫描模型"}</span>
              </PocketButton>
            </div>

            {modalScanErr ? <div className="faint">自动扫描未取得列表（{modalScanErr}），可手动填入下方模型名。</div> : null}

            {modalScanned && modalScanned.length ? (
              <div className="stack" style={{ gap: 6 }}>
                <PocketInput mono aria-label="筛选模型" value={modalFilter} onChange={(e) => setModalFilter(e.target.value)}
                  placeholder={`筛选模型（共 ${modalScanned.length} 个）`} />
                {!filteredModalModels.length && <span className="faint">没有匹配的模型，请修改筛选词。</span>}
                <div className="model-suggestions">
                  {filteredModalModels.map((m) => {
                    const active = modalPicked.includes(m);
                    return (
                      <button
                        key={m}
                        type="button"
                        className="slot-chip"
                        aria-pressed={active}
                        onClick={() => {
                          setModalPicked((prev) => (prev.includes(m) ? prev.filter((x) => x !== m) : [...prev, m]));
                          selectTestTarget(active ? modalPicked.find(id => id !== m) ?? modalManualModel : m);
                        }}
                      >
                        {m}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            <div className="row wrap" style={{ gap: 8 }}>
              <div className="grow">
                <PocketInput
                  mono
                  value={modalManualModel}
                  onChange={(e) => {
                    setModalManualModel(e.target.value);
                    selectTestTarget(e.target.value.trim() || modalPicked[0] || "");
                  }}
                  placeholder="手动填或补充模型名，比如 mimo-v2.6-flash"
                />
              </div>
              <PocketButton
                size="sm"
                variant="soft"
                disabled={modalTesting || !canScanDraft}
                onClick={() => void runDraftTest()}
              >
                <Sparkles size={13} />
                <span>{modalTesting ? "测速中…" : "先测一下"}</span>
              </PocketButton>
            </div>

            {chosenModalModels.length ? (
              <div className="between wrap" style={{ background: "var(--surface-2)", padding: "8px 12px", borderRadius: 10 }}>
                <div className="faint mono">待启用：{chosenModalModels.join(", ")}</div>
                <label className="row" style={{ gap: 6, cursor: "pointer", fontSize: 13 }}>
                  <PocketSwitch checked={modalMakeMain} onCheckedChange={setModalMakeMain} label="保存后设为主模型" />
                  <span>设为默认主模型</span>
                </label>
              </div>
            ) : null}

            {modalTestResult ? (
              <div className="faint" style={{ color: modalTestResult.ok ? "var(--mint-text)" : "var(--blush-text)" }}>
                {modalTestResult.ok
                  ? `通了 · 首字 ${modalTestResult.firstMs ?? "-"}ms · 总 ${modalTestResult.totalMs ?? "-"}ms${modalTestResult.reply ? ` · 回：${modalTestResult.reply}` : ""}`
                  : `没通：${modalTestResult.error || "连接失败"}`}
              </div>
            ) : null}
          </div>
        )}
      </div>
      <div className="row wrap provider-actions">
        <PocketButton variant="ghost" disabled={savingProv} onClick={onClose}>取消</PocketButton>
        <PocketButton variant="primary" onClick={saveProvider} disabled={savingProv}>
          <Save size={15} />
          <span>{savingProv ? "保存中…" : chosenModalModels.length ? "保存并启用模型" : "保存服务商"}</span>
        </PocketButton>
      </div>
    </PocketDialog>
  );
}
