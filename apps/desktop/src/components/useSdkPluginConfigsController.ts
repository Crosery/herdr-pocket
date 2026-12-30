import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getOfficialAssistantPluginMeta,
  type AssistantPluginConfigView,
  type AssistantPluginHealth,
  type OfficialAssistantPluginCatalogEntry,
} from "@herdr-pocket/protocol";
import {
  assistantConfigStore,
  assistantStore,
  loadAssistantPluginConfigs,
  saveAssistantPluginConfig,
  testAssistantPluginConfig,
} from "../lib/assistant";
import { useToast } from "./PocketUI";
import {
  PluginConfigOperationFence,
  buildPluginTestDraftPayload,
  computeAssistantPrimaryModelSignature,
  computePluginConfigFingerprint,
  stripStalePluginLiveVerification,
  type AssistantModelContextLike,
  type AssistantPluginConfigWithReuse,
  type PluginSaveTicket,
} from "../lib/pluginZeroBurdenHelper";

export interface PluginFormDraft {
  values: Record<string, string | number | boolean>;
  secrets: Record<string, string>;
  clearSecrets: Record<string, true>;
}

export function buildInitialDraft(
  entry: OfficialAssistantPluginCatalogEntry,
  saved: AssistantPluginConfigView | undefined,
): PluginFormDraft {
  const values: Record<string, string | number | boolean> = {};
  for (const field of entry.configFields ?? []) {
    if (field.type === "secret") continue;
    const savedVal = saved?.values?.[field.key];
    if (savedVal !== undefined) values[field.key] = savedVal;
    else if (field.defaultValue !== undefined) values[field.key] = field.defaultValue;
    else if (field.type === "boolean") values[field.key] = false;
    else values[field.key] = "";
  }
  return { values, secrets: {}, clearSecrets: {} };
}

export interface SdkPluginConfigsController {
  effectiveConfigs: Record<string, AssistantPluginConfigView>;
  drafts: Record<string, PluginFormDraft>;
  busyPluginId: string | null;
  testingId: string | null;
  testResults: Record<string, AssistantPluginHealth>;
  dirtyByPlugin?: Record<string, boolean>;
  modelSwitchDirty?: boolean;
  assistantContext?: AssistantModelContextLike | null;
  resetDraft: (pluginId: string) => void;
  updateFieldValue: (pluginId: string, key: string, value: string | number | boolean) => void;
  updateSecretValue: (pluginId: string, key: string, value: string) => void;
  handleSaveForm: (entry: OfficialAssistantPluginCatalogEntry) => Promise<void>;
  handleClearSecret: (entry: OfficialAssistantPluginCatalogEntry, fieldKey: string) => Promise<void>;
  handleTestConnection: (entry: OfficialAssistantPluginCatalogEntry) => Promise<void>;
  refreshConfigs?: () => Promise<void>;
}

/** Shared state controller so PluginsPane catalog slices and full-pane detail subpage reuse 1 single-flight config fetch. */
export function useSdkPluginConfigsController(
  serverConnected: boolean,
  pluginConfigs?: Record<string, AssistantPluginConfigView>,
): SdkPluginConfigsController {
  const toast = useToast();
  const [drafts, setDrafts] = useState<Record<string, PluginFormDraft>>({});
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, AssistantPluginHealth>>({});
  const [dirtyByPlugin, setDirtyByPlugin] = useState<Record<string, boolean>>({});
  const [modelSwitchDirty, setModelSwitchDirty] = useState(false);
  const [loadedConfigs, setLoadedConfigs] = useState<Record<string, AssistantPluginConfigView>>({});
  const refreshSeqRef = useRef(0);
  const opFenceRef = useRef(new PluginConfigOperationFence());
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const assistantModel = assistantStore.use((s) => s.model);
  const assistantConfig = assistantConfigStore.use((s) => s.config);
  const assistantModelSig = computeAssistantPrimaryModelSignature(assistantModel, assistantConfig);
  const modelSigRef = useRef(assistantModelSig);
  modelSigRef.current = assistantModelSig;
  const assistantContext = useMemo<AssistantModelContextLike>(
    () => ({ activeModel: assistantModel, config: assistantConfig }),
    [assistantConfig, assistantModel],
  );
  const prevModelSigRef = useRef(assistantModelSig);
  const sigChangedNow = prevModelSigRef.current !== assistantModelSig;
  const effectiveModelSwitchDirty = modelSwitchDirty || sigChangedNow;

  const refreshConfigs = useCallback(async () => {
    if (!serverConnected) return;
    const seq = ++refreshSeqRef.current;
    try {
      const res = await loadAssistantPluginConfigs();
      if (refreshSeqRef.current !== seq) return;
      const merged: Record<string, AssistantPluginConfigView> = {};
      const allIds = new Set([...Object.keys(res.configs), ...Object.keys(res.health)]);
      for (const id of allIds) {
        const base = res.configs[id] ?? { values: {}, secrets: {} };
        merged[id] = { ...base, ...(res.health[id] ? { health: res.health[id] } : {}) };
      }
      setLoadedConfigs(merged);
      setModelSwitchDirty(false);
    } catch {
      // ignore transient refresh failures; keep modelSwitchDirty true so stale verified cannot reappear
    }
  }, [serverConnected]);

  useEffect(() => {
    if (prevModelSigRef.current !== assistantModelSig) {
      prevModelSigRef.current = assistantModelSig;
      opFenceRef.current.invalidateAllProbes();
      setTestingId(opFenceRef.current.activeProbingPluginId());
      setTestResults({});
      setModelSwitchDirty(true);
      setDirtyByPlugin({});
    }
    if (!serverConnected) return;
    void refreshConfigs();
  }, [assistantModelSig, refreshConfigs, serverConnected]);

  const effectiveConfigs = useMemo(() => {
    const out: Record<string, AssistantPluginConfigView> = { ...loadedConfigs };
    for (const [id, cfg] of Object.entries(pluginConfigs ?? {})) {
      out[id] = { ...(out[id] ?? { values: {}, secrets: {} }), ...cfg, ...(testResults[id] ? { health: testResults[id] } : {}) };
    }
    for (const [id, health] of Object.entries(testResults)) {
      out[id] = { ...(out[id] ?? { values: {}, secrets: {} }), health };
    }
    for (const id of Object.keys(out)) {
      const isDirty = dirtyByPlugin[id] === true || (effectiveModelSwitchDirty && dirtyByPlugin[id] !== false);
      if (isDirty && out[id]) out[id] = stripStalePluginLiveVerification(out[id]!);
    }
    return out;
  }, [dirtyByPlugin, effectiveModelSwitchDirty, loadedConfigs, pluginConfigs, testResults]);
  const effectiveConfigsRef = useRef(effectiveConfigs);
  effectiveConfigsRef.current = effectiveConfigs;

  const fingerprintRef = useRef<(pluginId: string) => string>(() => "");
  fingerprintRef.current = (pluginId: string) => {
    const cfg = effectiveConfigsRef.current[pluginId] as AssistantPluginConfigWithReuse | undefined;
    const dr = draftsRef.current[pluginId];
    return computePluginConfigFingerprint({
      assistantModelSig: modelSigRef.current,
      inheritedFromAssistant: Boolean(cfg?.inheritedFromAssistant || cfg?.health?.inheritedFromAssistant),
      values: cfg?.values,
      secrets: cfg?.secrets,
      draftValues: dr?.values,
      draftSecrets: dr?.secrets,
    });
  };

  const invalidatePluginProbe = useCallback((pluginId: string, markDirty = true, bumpDraft = false) => {
    if (bumpDraft) opFenceRef.current.markDraftEdited(pluginId);
    else opFenceRef.current.invalidateProbe(pluginId);
    setTestingId(opFenceRef.current.activeProbingPluginId());
    if (markDirty) setDirtyByPlugin((prev) => (prev[pluginId] ? prev : { ...prev, [pluginId]: true }));
    setTestResults((prev) => {
      if (!(pluginId in prev)) return prev;
      const next = { ...prev };
      delete next[pluginId];
      return next;
    });
  }, []);

  const resetDraft = useCallback(
    (pluginId: string) => {
      invalidatePluginProbe(pluginId, false, true);
      if (!(pluginId in draftsRef.current)) return;
      const next = { ...draftsRef.current };
      delete next[pluginId];
      draftsRef.current = next;
      setDrafts(next);
    },
    [invalidatePluginProbe],
  );

  const updateFieldValue = useCallback(
    (pluginId: string, key: string, value: string | number | boolean) => {
      invalidatePluginProbe(pluginId, true, true);
      const entry = getOfficialAssistantPluginMeta(pluginId);
      const cur =
        draftsRef.current[pluginId] ??
        (entry ? buildInitialDraft(entry, effectiveConfigsRef.current[pluginId]) : { values: {}, secrets: {}, clearSecrets: {} });
      const next = { ...draftsRef.current, [pluginId]: { ...cur, values: { ...cur.values, [key]: value } } };
      draftsRef.current = next;
      setDrafts(next);
    },
    [invalidatePluginProbe],
  );

  const updateSecretValue = useCallback(
    (pluginId: string, key: string, value: string) => {
      invalidatePluginProbe(pluginId, true, true);
      const entry = getOfficialAssistantPluginMeta(pluginId);
      const cur =
        draftsRef.current[pluginId] ??
        (entry ? buildInitialDraft(entry, effectiveConfigsRef.current[pluginId]) : { values: {}, secrets: {}, clearSecrets: {} });
      const nextClear = { ...cur.clearSecrets };
      delete nextClear[key];
      const next = {
        ...draftsRef.current,
        [pluginId]: { ...cur, secrets: { ...cur.secrets, [key]: value }, clearSecrets: nextClear },
      };
      draftsRef.current = next;
      setDrafts(next);
    },
    [invalidatePluginProbe],
  );

  const applySavedResult = useCallback(
    (
      entry: OfficialAssistantPluginCatalogEntry,
      ticket: PluginSaveTicket,
      res: { config: AssistantPluginConfigView; health: AssistantPluginHealth },
      okMsg: string,
      staleDraftMsg: string,
    ) => {
      const outcome = opFenceRef.current.classifySaveCommit(ticket, modelSigRef.current);
      if (outcome === "superseded") return;
      setLoadedConfigs((prev) => ({ ...prev, [entry.id]: res.config }));
      if (outcome === "stale_draft") {
        toast(staleDraftMsg);
        return;
      }
      const nextDraft = buildInitialDraft(entry, res.config);
      draftsRef.current = { ...draftsRef.current, [entry.id]: nextDraft };
      setDrafts(draftsRef.current);
      if (outcome === "stale_model") {
        toast(`${okMsg}（主模型已切换，请重新测试连接）`);
        return;
      }
      setTestResults((prev) => ({ ...prev, [entry.id]: res.health }));
      setDirtyByPlugin((prev) => ({ ...prev, [entry.id]: false }));
      toast(okMsg);
    },
    [toast],
  );

  const handleSaveForm = useCallback(
    async (entry: OfficialAssistantPluginCatalogEntry) => {
      const acquired = opFenceRef.current.beginSave(entry.id, modelSigRef.current);
      if (!acquired) return;
      setTestingId(opFenceRef.current.activeProbingPluginId());
      setBusyPluginId(opFenceRef.current.activeSavingPluginId());
      const draft = draftsRef.current[entry.id] ?? buildInitialDraft(entry, effectiveConfigsRef.current[entry.id]);
      const valuesPayload: Record<string, string | number | boolean | null> = {};
      const secretsPayload: Record<string, string | null> = {};
      for (const field of entry.configFields ?? []) {
        if (field.type === "secret") {
          if (draft.clearSecrets[field.key]) secretsPayload[field.key] = null;
          else {
            const raw = (draft.secrets[field.key] ?? "").trim();
            if (raw) secretsPayload[field.key] = raw;
          }
        } else {
          const raw = draft.values[field.key];
          if (field.type === "number") {
            const num = typeof raw === "number" ? raw : Number(raw);
            valuesPayload[field.key] = Number.isFinite(num) ? num : null;
          } else if (field.type === "boolean") {
            valuesPayload[field.key] = raw === true;
          } else {
            valuesPayload[field.key] = String(raw ?? "").trim() || null;
          }
        }
      }
      try {
        const res = await saveAssistantPluginConfig(entry.id, {
          values: valuesPayload,
          ...(Object.keys(secretsPayload).length > 0 ? { secrets: secretsPayload } : {}),
        });
        applySavedResult(
          entry,
          acquired.ticket,
          res,
          `已保存「${entry.nameZh}」参数`,
          `已保存「${entry.nameZh}」上一份参数，当前编辑内容尚未保存`,
        );
      } catch (err) {
        toast((err as Error).message || "保存参数失败", true);
      } finally {
        opFenceRef.current.finishSave(acquired.ticket);
        setBusyPluginId(opFenceRef.current.activeSavingPluginId());
      }
    },
    [applySavedResult, toast],
  );

  const handleClearSecret = useCallback(
    async (entry: OfficialAssistantPluginCatalogEntry, fieldKey: string) => {
      const acquired = opFenceRef.current.beginSave(entry.id, modelSigRef.current);
      if (!acquired) return;
      setTestingId(opFenceRef.current.activeProbingPluginId());
      setBusyPluginId(opFenceRef.current.activeSavingPluginId());
      try {
        const res = await saveAssistantPluginConfig(entry.id, { secrets: { [fieldKey]: null } });
        applySavedResult(
          entry,
          acquired.ticket,
          res,
          `已清除「${entry.nameZh}」密钥`,
          `已清除「${entry.nameZh}」旧密钥，当前编辑内容尚未保存`,
        );
      } catch (err) {
        toast((err as Error).message || "清除密钥失败", true);
      } finally {
        opFenceRef.current.finishSave(acquired.ticket);
        setBusyPluginId(opFenceRef.current.activeSavingPluginId());
      }
    },
    [applySavedResult, toast],
  );

  const handleTestConnection = useCallback(
    async (entry: OfficialAssistantPluginCatalogEntry) => {
      const ticket = opFenceRef.current.beginProbe(entry.id, fingerprintRef.current(entry.id));
      if (!ticket) return;
      const draftPayload = buildPluginTestDraftPayload(
        entry.configFields,
        effectiveConfigsRef.current[entry.id] as AssistantPluginConfigWithReuse | undefined,
        draftsRef.current[entry.id],
      );
      setTestingId(opFenceRef.current.activeProbingPluginId());
      try {
        const res = draftPayload
          ? await testAssistantPluginConfig(entry.id, draftPayload)
          : await testAssistantPluginConfig(entry.id);
        if (!opFenceRef.current.canCommitProbe(ticket, fingerprintRef.current(entry.id))) return;
        setTestResults((prev) => ({ ...prev, [entry.id]: res }));
        setDirtyByPlugin((prev) => ({ ...prev, [entry.id]: false }));
        toast(`${entry.nameZh}：${res.message}`, !res.ok || res.state !== "ready");
      } catch (err) {
        if (!opFenceRef.current.canCommitProbe(ticket, fingerprintRef.current(entry.id))) return;
        const msg = (err as Error).message || "测试连接失败";
        setTestResults((prev) => ({ ...prev, [entry.id]: { ok: false, state: "error", message: msg } }));
        toast(msg, true);
      } finally {
        if (opFenceRef.current.finishProbe(ticket)) setTestingId(opFenceRef.current.activeProbingPluginId());
      }
    },
    [toast],
  );

  return useMemo(
    () => ({
      effectiveConfigs,
      drafts,
      busyPluginId,
      testingId,
      testResults,
      dirtyByPlugin,
      modelSwitchDirty: effectiveModelSwitchDirty,
      assistantContext,
      resetDraft,
      updateFieldValue,
      updateSecretValue,
      handleSaveForm,
      handleClearSecret,
      handleTestConnection,
      refreshConfigs,
    }),
    [
      assistantContext,
      busyPluginId,
      dirtyByPlugin,
      drafts,
      effectiveConfigs,
      effectiveModelSwitchDirty,
      handleClearSecret,
      handleSaveForm,
      handleTestConnection,
      refreshConfigs,
      resetDraft,
      testResults,
      testingId,
      updateFieldValue,
      updateSecretValue,
    ],
  );
}
