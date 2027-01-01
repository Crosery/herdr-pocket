import { useEffect, useState } from "react";
import { AlertTriangle, CloudDownload, KeyRound, Pencil, Plus, RotateCcw, Save, Server, Trash2 } from "lucide-react";
import { PROTOCOL_LABEL, adminApi, fmtAgo, type AssistantConfigView, type ModelRef, type ProviderView } from "../lib/api";
import {
  PocketButton, PocketCard, PocketConfirmDialog, PocketInput, PocketDialog, useToast,
} from "../components/ui/PocketUI";
import { ModelChain } from "../components/models/ModelChain";
import { providerRemoval, withModels } from "../components/models/modelOrder";
import { ProviderEditor } from "../components/models/ProviderEditor";
import "../styles/models.css";

export function ModelsView({
  config,
  onConfigUpdated,
}: {
  config: AssistantConfigView;
  onConfigUpdated: (cfg: AssistantConfigView) => void;
}) {
  const toast = useToast();
  const [nameDraft, setNameDraft] = useState(config.name || "小羊");
  const [savingName, setSavingName] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);

  const [fetchedByProv, setFetchedByProv] = useState<Record<string, string[]>>({});
  const [deleteProvTarget, setDeleteProvTarget] = useState<{ id: string; rev: number; affected: number } | null>(null);
  const [editing, setEditing] = useState<ProviderView | null>();
  const [savingOrder, setSavingOrder] = useState(false);

  useEffect(() => { setNameDraft(config.name || "小羊"); }, [config.name]);

  const saveName = async () => {
    setSavingName(true);
    try {
      const cfg = await adminApi.saveConfig({ rev: config.rev, name: nameDraft.trim() });
      onConfigUpdated(cfg);
      toast("助理名字已更新");
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setSavingName(false);
    }
  };

  async function saveOrder(models: ModelRef[], message?: string) {
    if (!models.length) {
      toast("至少保留一个模型。", true);
      return false;
    }
    setSavingOrder(true);
    try {
      onConfigUpdated(await adminApi.saveConfig({ rev: config.rev, models }));
      if (message) toast(message);
      return true;
    } catch (error) {
      toast((error as Error).message, true);
      return false;
    } finally {
      setSavingOrder(false);
    }
  }

  async function addModel(id: string, name: string, promote: boolean) {
    const provider = id.trim();
    const model = name.trim();
    if (!provider || !model) {
      toast("先选好服务商并填上模型名", true);
      return false;
    }
    const order = withModels(config.models, [{ provider, model }], promote);
    if (!order.ok) {
      toast(order.reason, true);
      return false;
    }
    return saveOrder(order.models, promote ? `已将 ${model} 添加并设为主模型` : `已追加模型 ${model}`);
  }

  function updateProviders(next: AssistantConfigView) {
    setFetchedByProv({});
    onConfigUpdated(next);
  }

  function requestRemoval(id: string) {
    const { affected, wouldEmpty } = providerRemoval(config.models, id);
    if (wouldEmpty) {
      toast("请先添加其他服务商的模型，再删除此服务商。", true);
      return;
    }
    setDeleteProvTarget({ id, rev: config.rev, affected });
  }

  const resetOneProvider = async (provId: string) => {
    try {
      const cfg = await adminApi.saveConfig({ rev: config.rev, providers: [{ id: provId, reset: true }] });
      updateProviders(cfg);
      toast(`已恢复「${provId}」为服务器原始配置`);
    } catch (e) {
      toast((e as Error).message, true);
    }
  };

  return (
    <div className="models-workspace">
      {!!config.warnings.length && <PocketCard className="panel model-warning">
        <strong className="row"><AlertTriangle size={16} />配置需要注意</strong>
        {config.warnings.map((message, i) => <div key={i}>{message}</div>)}
      </PocketCard>}
      <div className="models-grid">
        <ModelChain config={config} fetched={fetchedByProv} onOrder={saveOrder} onAdd={addModel} busy={savingOrder} />
        <PocketCard className="panel model-profile">
          <div className="model-heading">
            <h3 className="panel-title">助理名字</h3>
            <span className="faint num">
              {config.edited
                ? `已修改 · rev ${config.rev} · ${fmtAgo(config.updatedAt)} · ${config.updatedBy || "控制台"}`
                : `使用服务器默认配置 · rev ${config.rev}`}
            </span>
          </div>
          <div className="model-profile-form">
            <PocketInput aria-label="助理名字" value={nameDraft} onChange={e => setNameDraft(e.target.value)} placeholder="小羊" />
            <PocketButton variant="primary" onClick={saveName} disabled={savingName}>
              <Save size={15} />{savingName ? "保存中…" : "保存名字"}
            </PocketButton>
            <PocketButton variant="danger" onClick={() => setResetConfirmOpen(true)}>
              <RotateCcw size={14} />恢复服务器默认
            </PocketButton>
          </div>
        </PocketCard>
        <PocketCard className="panel model-providers">
          <div className="pk-card-head">
            <h3 className="panel-title"><Server size={17} />文字模型服务商</h3>
            <PocketButton variant="soft" size="sm" onClick={() => setEditing(null)}>
              <Plus size={14} />新增服务商
            </PocketButton>
          </div>
          {config.providers.map(p => (
            <ProviderRow key={p.id} provider={p} edited={config.edited} pulled={fetchedByProv[p.id]}
              busy={savingOrder} onPull={items => setFetchedByProv(prev => ({...prev, [p.id]: items}))}
              onAdd={model => void addModel(p.id, model, false)} onEdit={() => setEditing(p)}
              onReset={() => void resetOneProvider(p.id)} onDelete={() => requestRemoval(p.id)} />
          ))}
          {!config.providers.length && <p className="model-empty">暂无服务商。新增服务商后即可选择模型。</p>}
        </PocketCard>
      </div>
      {editing !== undefined && (
        <ProviderEditor config={config} editingProv={editing} onClose={() => setEditing(undefined)}
          onConfigUpdated={updateProviders} />
      )}
      <PocketConfirmDialog
        open={resetConfirmOpen}
        onOpenChange={setResetConfirmOpen}
        title="恢复所有服务器默认配置？"
        description="这会清空通过手机或网页控制台修改的助理名、自定义服务商、模型顺位以及语音覆写。"
        confirmLabel="恢复默认"
        onConfirm={async () => {
          const cfg = await adminApi.saveConfig({ rev: config.rev, reset: true });
          updateProviders(cfg);
          toast("已恢复服务器默认配置");
        }}
      />

      <PocketConfirmDialog
        open={!!deleteProvTarget}
        onOpenChange={(open) => {
          if (!open) setDeleteProvTarget(null);
        }}
        title="删除自定义服务商？"
        description={deleteProvTarget ? `将移除服务商「${deleteProvTarget.id}」及其密封保存的密钥。` +
          (deleteProvTarget.affected ? `顺位中关联的 ${deleteProvTarget.affected} 个模型也将移除。` : "") : ""}
        confirmLabel="确认删除"
        onConfirm={async () => {
          if (!deleteProvTarget) return;
          const { id, rev } = deleteProvTarget;
          if (rev !== config.rev || providerRemoval(config.models, id).wouldEmpty) {
            toast("配置已变化，请重新核对模型顺位后再删除。", true);
            return;
          }
          try {
            const cfg = await adminApi.saveConfig({ rev, providers: [{ id, remove: true }] });
            updateProviders(cfg);
            toast(`已删除 ${id}`);
          } catch (error) {
            toast((error as Error).message, true);
          }
        }}
      />
    </div>
  );
}

function ProviderRow({ provider: p, edited, pulled, busy, onPull, onAdd, onEdit, onReset, onDelete }: {
  provider: ProviderView;
  edited: boolean;
  pulled?: string[];
  busy: boolean;
  onPull: (items: string[]) => void;
  onAdd: (model: string) => void;
  onEdit: () => void;
  onReset: () => void;
  onDelete: () => void;
}) {
  const toast = useToast();
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const noKey = p.auth === "none" || p.protocol === "ollama";
  async function pull() {
    setCatalogOpen(true);
    setLoading(true);
    try {
      const { models } = await adminApi.fetchProviderModels(p.id);
      onPull(models);
      if (!models.length) toast("服务商返回了空的模型列表", true);
    } catch (error) {
      toast((error as Error).message, true);
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="model-provider">
      <div className="model-heading">
        <strong>{p.label || p.id}</strong>
        <span className={`pk-pill ${p.key.set || noKey ? "working" : "blocked"}`}>
          <KeyRound size={12} />{p.key.set ? `··${p.key.hint || "****"}` : noKey ? "免密钥" : "缺密钥"}
        </span>
      </div>
      <span className="faint">{PROTOCOL_LABEL[p.protocol] ?? p.protocol} · {p.from === "phone" ? "控制台 / 手机新增" : "服务器预设"}</span>
      <span className="faint mono">{p.baseUrl}</span>
      <div className="model-controls">
        <PocketButton variant="ghost" size="sm" onClick={onEdit}><Pencil size={13} />编辑 / 选模型</PocketButton>
        <PocketButton variant="soft" size="sm" disabled={loading} onClick={pull}>
            <CloudDownload size={13} />{loading ? "拉取中…" : "拉取模型"}
        </PocketButton>
        <PocketDialog open={catalogOpen} onOpenChange={setCatalogOpen} title={(p.label || p.id) + " 可用模型"}>
          <div className="model-catalog stack">
            {loading ? <span>正在请求服务端点…</span> : !pulled?.length ? <span>暂无可用模型</span> :
              pulled.map(m => (
                <button type="button" className="prompt-item mono" key={m} disabled={busy} onClick={() => { setCatalogOpen(false); onAdd(m); }}>
                  {m}<Plus size={13} />
                </button>
              ))}
          </div>
        </PocketDialog>
        {p.from === "server" && edited && (
          <PocketButton variant="ghost" size="sm" onClick={onReset}><RotateCcw size={13} />还原</PocketButton>
        )}
        {p.from === "phone" && (
          <PocketButton variant="danger" size="sm" aria-label={`删除 ${p.label || p.id}`} onClick={onDelete}><Trash2 size={13} /></PocketButton>
        )}
      </div>
    </section>
  );
}
