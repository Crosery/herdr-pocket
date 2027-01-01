import { useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import {
  PROVIDER_PRESETS, type AssistantConfigView, type ModelProtocol, type ProviderPatch, type ProviderView,
} from "@herdr-pocket/protocol";
import { fetchAssistantProviderModels, saveAssistantConfig } from "../lib/assistant";
import { keyState, MAX_MODELS, PROTOCOL_LABEL, testDraft, URL_HINTS } from "../views/settings/modelTests";
import { PocketButton, PocketInput, PocketSelect, PocketSwitch } from "./PocketUI";

function validEndpoint(value: string) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

/** Create only. An endpoint is not the identity of an existing service: two accounts can use it. */
function newId(base: string, cfg: AssistantConfigView) {
  const taken = new Set([...cfg.providers.map(p => p.id), ...cfg.models.map(ref => ref.provider)]);
  let id = base;
  for (let suffix = 2; taken.has(id); suffix++) id = base + "-" + suffix;
  return id;
}

export function AssistantSetupService({ cfg, builtin, disabled, onBack, onSaved, onSaving }: {
  onSaving?: (saving: boolean) => void;
  cfg: AssistantConfigView;
  builtin: boolean;
  disabled?: boolean;
  onBack: () => void;
  onSaved: (provider: ProviderView, model: string) => void;
}) {
  const [presetId, setPresetId] = useState("");
  const [name, setName] = useState("");
  const [protocol, setProtocol] = useState<ModelProtocol>("openai");
  const [endpoint, setEndpoint] = useState("");
  const [key, setKey] = useState("");
  const [anonymous, setAnonymous] = useState(false);
  const [model, setModel] = useState("");
  const [catalog, setCatalog] = useState<string[]>([]);
  const [tested, setTested] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<"scan" | "test" | "save" | null>(null);
  const alive = useRef(false);
  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const preset = PROVIDER_PRESETS.find(item => item.id === presetId);
  const baseUrl = preset?.baseUrl ?? endpoint.trim();
  const label = preset?.label ?? name.trim();
  const method = preset?.protocol ?? protocol;
  const noKey = (builtin ? preset?.auth === "none" : anonymous) || method === "ollama";
  const target = model.trim();
  const full = cfg.models.length >= MAX_MODELS;
  useLayoutEffect(() => {
    if (busy !== "save" || !onSaving) return;
    onSaving(true);
    return () => onSaving(false);
  }, [busy, onSaving]);
  const locked = disabled || !!busy;
  const canRead = !locked && label && validEndpoint(baseUrl) && (noKey || key.trim());
  const draft: ProviderPatch = {
    id: newId(preset?.id ?? "custom", cfg), label, protocol: method, baseUrl,
    ...(noKey ? { auth: "none" } : { auth: preset?.auth, apiKey: key.trim() }),
  };

  // A changed destination must never inherit a previous service's credential, result or selection.
  function clearDestination() {
    setKey("");
    setAnonymous(false);
    setModel("");
    invalidate();
  }
  function invalidate() {
    setMessage("");
    setCatalog([]);
    setTested(false);
  }
  function pick(id: string) {
    setModel(id);
    setMessage("");
    setTested(false);
  }

  async function act(action: NonNullable<typeof busy>) {
    if (!canRead || (action !== "scan" && !target)) return;
    setBusy(action);
    setMessage("");
    try {
      if (action === "scan") {
        invalidate();
        const models = [...new Set((await fetchAssistantProviderModels(draft)).filter(id => id.trim()))];
        setCatalog(models);
        if (!models.length) setMessage("未返回列表，可以填写模型 ID 后测试。");
      } else if (action === "test") {
        setTested(false);
        const result = await testDraft(draft, target);
        setTested(result.ok);
        if (!result.ok) setMessage("测试未通过。请检查服务地址、密钥和模型 ID 后重试。");
      } else {
        if (!tested || full) return;
        // Never write model order, execution mode or other preferences during setup.
        const view = await saveAssistantConfig({ rev: cfg.rev, providers: [draft] });
        const created = view.providers.find(p => p.id === draft.id);
        if (!created || !keyState(created).ok || view.rev <= cfg.rev) throw new Error("unconfirmed");
        if (alive.current) {
          setKey("");
          onSaved(created, target);
        }
      }
    } catch {
      setMessage(action === "save" ? "服务未确认保存。请检查连接；若设置已更新，请返回后重新添加。"
        : "读取失败。请检查地址和密钥后重试，也可以直接填写模型 ID 测试。");
    } finally {
      if (alive.current) setBusy(null);
    }
  }

  return <>
    <div className="asm-path">
      <PocketButton className="asm-back" variant="ghost" size="sm" data-testid="setup-model-back" onClick={onBack}
        disabled={busy === "save"}><ArrowLeft size={16} />返回</PocketButton>
      <strong>添加{builtin ? "内置" : "自定义"}服务</strong>
    </div>
    {full ? <p role="status">模型顺位已满，请先在设置中腾出空位。</p> : <>
      {builtin ? <div data-testid="setup-service-preset">
        <PocketSelect ariaLabel="服务平台" placeholder="选择服务平台" disabled={locked} value={presetId}
          options={PROVIDER_PRESETS.map(p => ({ value: p.id, label: p.label }))}
          onValueChange={id => {
            clearDestination();
            setPresetId(id);
            setModel(PROVIDER_PRESETS.find(p => p.id === id)?.recommendedModel ?? "");
          }} />
      </div> : <>
        <label>服务名称<PocketInput data-testid="setup-service-name" value={name} disabled={locked}
          onChange={e => setName(e.target.value)} /></label>
        <div data-testid="setup-service-protocol"><PocketSelect value={protocol} ariaLabel="接口协议" disabled={locked}
          options={Object.entries(PROTOCOL_LABEL).map(([value, label]) => ({ value, label }))}
          onValueChange={value => { clearDestination(); setProtocol(value as ModelProtocol); }} /></div>
        <label>接口地址<PocketInput mono type="url" data-testid="setup-service-url" value={endpoint}
          placeholder={URL_HINTS[method]} disabled={locked} onChange={e => { clearDestination(); setEndpoint(e.target.value); }} /></label>
        {baseUrl && !validEndpoint(baseUrl) && <p role="alert">请填写不含账号、密码和查询参数的 HTTP 或 HTTPS 地址。</p>}
        {method !== "ollama" && <div className="asm-line"><span>无需密钥</span>
          <PocketSwitch checked={anonymous} label="无需密钥" data-testid="setup-service-anonymous" disabled={locked}
            onCheckedChange={value => { setAnonymous(value); setKey(""); invalidate(); }} /></div>}
      </>}
      {(!builtin || preset) && <>
        {!noKey && <label>API 密钥<PocketInput type="password" autoComplete="new-password" data-testid="setup-service-key"
          disabled={locked} value={key} onChange={e => { invalidate(); setKey(e.target.value); }} /></label>}
        <div className="asm-line">
          <strong>模型 ID</strong>
          <PocketButton variant="soft" size="sm" data-testid="setup-service-scan" disabled={!canRead} onClick={() => void act("scan")}>
            <RefreshCw size={14} />{busy === "scan" ? "正在读取" : "读取列表"}
          </PocketButton>
        </div>
        {catalog.length > 0 && <div data-testid="setup-service-catalog">
          <PocketSelect ariaLabel="从服务中选择模型" value={catalog.includes(target) ? target : ""} disabled={locked}
            options={catalog.map(id => ({ value: id, label: id }))} placeholder="从列表选择" onValueChange={pick} />
        </div>}
        <PocketInput mono value={model} data-testid="setup-service-model" aria-label="模型 ID" placeholder="填写模型 ID"
          disabled={locked} onChange={e => pick(e.target.value)} />
        <p role="status">{message || (tested ? "测试通过。保存会新增服务，不会覆盖现有设置。" : "测试会向该服务发送一次简短的模型请求。")}</p>
        <div className="asm-line">
          <PocketButton data-testid="setup-service-test" variant="soft" disabled={!canRead || !target}
            onClick={() => void act("test")}>{busy === "test" ? "正在测试" : "测试模型"}</PocketButton>
          <PocketButton data-testid="setup-service-save" disabled={!canRead || !tested}
            onClick={() => void act("save")}>{busy === "save" ? "正在保存" : "保存服务并选用"}</PocketButton>
        </div>
      </>}
    </>}
  </>;
}
