import { useState } from "react";
import { ArrowDown, ArrowUp, Cpu, Gauge, Plus, Trash2 } from "lucide-react";
import { adminApi, type AssistantConfigView, type ModelRef, type ModelTestResult } from "../../lib/api";
import { PocketButton, PocketCard, PocketIconButton, PocketInput, PocketSelect, PocketSwitch } from "../ui/PocketUI";
import { MAX_MODELS } from "./modelOrder";

interface ChainProps {
  config: AssistantConfigView;
  fetched: Record<string, string[]>;
  busy: boolean;
  onOrder: (order: ModelRef[], message?: string) => Promise<boolean>;
  onAdd: (provider: string, name: string, promote: boolean) => Promise<boolean>;
}

function ModelRow({ config, index, entry, busy, onOrder }: Pick<ChainProps, "config" | "busy" | "onOrder"> & {
  index: number;
  entry: ModelRef;
}) {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ModelTestResult>();
  const main = index === 0;
  const models = config.models;
  const last = index === models.length - 1;
  const provider = config.providers.find((item) => item.id === entry.provider);

  async function test() {
    setRunning(true);
    setResult(undefined);
    try {
      setResult(await adminApi.testModel(entry.provider, entry.model));
    } catch (e) {
      setResult({ ok: false, error: (e as Error).message });
    } finally {
      setRunning(false);
    }
  }

  function move(to: number, promote = false) {
    if (to < 0 || to >= models.length || busy) return;
    const next = [...models];
    next.splice(index, 1);
    next.splice(to, 0, entry);
    void onOrder(next, promote ? `已将 ${entry.model} 设为主模型` : undefined);
  }

  return (
    <tr className={main ? "model-primary" : undefined}>
      <th scope="row">
        <span className={main ? "pk-pill pink" : "pk-pill"}>{main ? "主模型" : `备用 ${index}`}</span>
      </th>
      <td className="model-reference">
        <strong className="mono">{entry.model}</strong>
        <span className="faint">{provider?.label || entry.provider}</span>
      </td>
      <td className="model-timing" aria-live="polite">
        {running ? "正在测速…" : !result ? null : result.ok ? (
          <span className="model-success num">首字 {result.firstMs ?? "—"} ms · 总计 {result.totalMs ?? "—"} ms</span>
        ) : <span className="model-error">{result.error || "连接失败"}</span>}
      </td>
      <td className="model-controls">
        <PocketButton size="sm" variant="ghost" disabled={running} onClick={test}><Gauge size={14} />测速</PocketButton>
        {!main && <PocketButton size="sm" variant="soft" disabled={busy} onClick={() => move(0, true)}>设为主模型</PocketButton>}
        <PocketIconButton size="sm" tooltip="上移顺位" disabled={busy || main} onClick={() => move(index - 1)}><ArrowUp size={14} /></PocketIconButton>
        <PocketIconButton size="sm" tooltip="下移顺位" disabled={busy || last} onClick={() => move(index + 1)}><ArrowDown size={14} /></PocketIconButton>
        <PocketIconButton size="sm" tooltip="移除" disabled={busy || models.length <= 1}
          onClick={() => void onOrder(models.filter((_, i) => i !== index))}><Trash2 size={14} /></PocketIconButton>
      </td>
    </tr>
  );
}

export function ModelChain({ config, fetched, onOrder, onAdd, busy }: ChainProps) {
  const [preferred, setPreferred] = useState("");
  const [model, setModel] = useState("");
  const [promote, setPromote] = useState(false);
  const { models, providers } = config;
  const provider = providers.some(p => p.id === preferred) ? preferred : providers[0]?.id ?? "";
  const current = new Set(models.filter(ref => ref.provider === provider).map(ref => ref.model));
  const choices = [...new Set(fetched[provider])].filter(id => !current.has(id));

  async function add() {
    if (!busy && await onAdd(provider, model, promote)) setModel("");
  }

  return (
    <PocketCard className="panel model-order-panel">
      <div className="model-heading">
        <h3 className="panel-title"><Cpu size={17} />模型顺位</h3>
        <span className="faint num">{models.length} / {MAX_MODELS}</span>
      </div>
      <p className="model-caption">主模型超时或失败时，按顺序尝试备用模型。</p>
      {models.length ? (
        <div className="model-order">
          <table aria-label="模型调用顺位">
            <tbody>
              {models.map((entry, index) => (
                <ModelRow key={entry.provider + ":" + entry.model} entry={entry} index={index} config={config} busy={busy} onOrder={onOrder} />
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="model-empty">还没有主模型。先选择服务商，再添加模型。</p>}
      <div className="model-add">
        <PocketSelect value={provider} ariaLabel="选择服务商" placeholder="选择服务商" onValueChange={setPreferred}
          options={providers.map(p => ({ value: p.id, label: p.label ? `${p.label} (${p.id})` : p.id }))} />
        <PocketInput mono value={model} onChange={e => setModel(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void add(); }}
          aria-label="模型 ID" placeholder="输入模型 ID" />
        <label className="model-promote">
          <PocketSwitch checked={promote} onCheckedChange={setPromote} label="设为默认主模型" />
          设为主模型
        </label>
        <PocketButton disabled={busy} onClick={add}><Plus size={14} />加入顺位</PocketButton>
      </div>
      {!!choices.length && (
        <div className="model-suggestions">
          <span className="faint">快捷填入</span>
          {choices.slice(0, MAX_MODELS).map(id => (
            <button type="button" key={id} className="slot-chip" onClick={() => setModel(id)}>{id}</button>
          ))}
        </div>
      )}
    </PocketCard>
  );
}
