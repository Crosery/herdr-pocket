import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DirectReceipt, DirectRecovery } from "../lib/directRoomRecovery";
import { CollabModelFields, canApplyBotModel } from "./CollabBotModelControls";
import type { BotChatModel, CollabBotHeader, CollabBotSettings, CollabClient } from "./collabBotClient";
import { PocketButton, PocketModal } from "./PocketUI";

type Prefill = (question: string) => boolean;
type Options = {
  roomId: string;
  client: CollabClient;
  receipts: ReadonlyMap<string, DirectReceipt>;
  settings: CollabBotHeader;
  setSettings: (next: CollabBotSettings) => void;
  enabled: boolean;
  online: boolean;
  busy: boolean;
};
type Confirmation = { id: string; revision: string; model?: BotChatModel };
type Outcome = { reason: string; finished: boolean };

function sameModel(a: BotChatModel, b: BotChatModel) {
  if (a.executionMode === "follow_main") return b.executionMode === "follow_main";
  if (a.executionMode === "cloud") return b.executionMode === "cloud" && a.providerId === b.providerId && a.model.trim() === b.model.trim();
  return b.executionMode === "acp" && a.acpDeviceId === b.acpDeviceId && a.acpHarness === b.acpHarness && a.acpModel.trim() === b.acpModel.trim();
}

/** Kept outside the composer: no new user turn, no optimistic append, and no
 * clearing the current draft or its attachments when retrying a previous turn. */
export function useDirectRecovery(options: Options) {
  const { roomId, client, receipts, settings, setSettings, enabled, online, busy } = options;
  const [pendingId, setPendingId] = useState<string>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [outcomes, setOutcomes] = useState(() => new Map<string, Outcome>());
  const prefill = useRef<Prefill | null>(null);
  const setRetryPrefill = useCallback((next: Prefill | null) => { prefill.current = next; }, []);
  const lock = useRef(false);
  const alive = useRef(false);
  const latest = useRef(options);
  useLayoutEffect(() => { latest.current = options; });
  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const run = useCallback(async (id: string, change?: Confirmation) => {
    const receipt = receipts.get(id);
    const { replyToMessageId: messageId, runId } = receipt ?? {};
    const current = () => alive.current && client.current() && latest.current.roomId === roomId;
    if (!current() || lock.current || !receipt || !messageId || !runId || receipt.reason || outcomes.get(id)?.finished ||
        !enabled || !online || busy || latest.current.receipts.get(id)?.runId !== runId) return;
    lock.current = true;
    setConfirmation(undefined);
    setPendingId(id);
    let saved = false;
    let posted = false;
    const finish = (reason: string, finished = false) => {
      if (current()) {
        setOutcomes(prev => new Map(prev).set(id, { reason: (saved ? "模型已更新。" : "") + reason, finished }));
      }
    };
    try {
      if (change?.model) {
        if (change.revision !== settings.profile.revision || !canApplyBotModel(change.model) ||
            sameModel(change.model, settings.chatModel)) return;
        const updated = await client.save({ ...change.model, revision: change.revision });
        if (!current()) return;
        setSettings(updated);
        if (!updated.chatModel.enabled || !sameModel(change.model, updated.chatModel)) {
          finish("无法确认所选模型，未重试。");
          return;
        }
        saved = true;
      }
      if (!current() || !latest.current.online || latest.current.busy || !latest.current.enabled) {
        finish("话题状态已变化，未重试。");
        return;
      }
      posted = true;
      const result = await client.retry({ roomId, receiptId: id, messageId, runId });
      if (!current()) return;
      if (result.status === "unsupported") {
        const restored = prefill.current?.(result.question) ?? false;
        finish("服务器不支持重试，未发送。" + (restored ? "原问题已填入输入框。" : "原问题与当前草稿均已保留。") +
          (result.hasImages ? "如需新发，请重新附图。" : ""), true);
      } else if (result.status === "rejected") finish(result.reason);
      else finish("重试请求已受理。", true);
    } catch {
      finish(posted ? "未能确认重试结果，请先核对话题记录。" : "无法确认模型已保存，未重试。");
    } finally {
      lock.current = false;
      if (alive.current) setPendingId(undefined);
    }
  }, [busy, client, enabled, online, outcomes, receipts, roomId, setSettings, settings]);

  const recoveries = useMemo(() => {
    const result = new Map<string, DirectRecovery>();
    for (const [id, receipt] of receipts) {
      const outcome = outcomes.get(id);
      const canRetry = !receipt.reason && !outcome?.finished && enabled && online && !busy && !pendingId;
      function begin(switchModel: boolean) {
        if (!canRetry || lock.current || !alive.current) return;
        if (switchModel || receipt.runStatus === "unverified") {
          setConfirmation({ id, revision: settings.profile.revision, model: switchModel ? settings.chatModel : undefined });
        } else void run(id);
      }
      result.set(id, {
        ...receipt, reason: receipt.reason ?? outcome?.reason, canRetry, pending: pendingId === id,
        retry: () => begin(false), changeModelAndRetry: () => begin(true),
      });
    }
    return result;
  }, [busy, enabled, online, outcomes, pendingId, receipts, run, settings]);

  const selected = confirmation && recoveries.get(confirmation.id);
  const model = confirmation?.model;
  const changed = confirmation && confirmation.revision !== settings.profile.revision;
  const close = () => setConfirmation(undefined);
  const dialog = confirmation && selected && (
    <PocketModal open className="cb-modal" title={model ? "换模型重试" : "确认重试"}
      subtitle={model ? "更改这位助理的模型，并用原问题和原附件重试。" : "上次回复结果未确认，请先核对记录，避免重复执行。"}
      width={460} onOpenChange={open => { if (!open) close(); }}>
      <div className="cb-fields cb-scroll" data-testid="direct-retry-confirm">
        {model && <CollabModelFields value={model} part="model" change={next => setConfirmation({ ...confirmation, model: next })} />}
        {model && selected.runStatus === "unverified" && <small>上次结果未确认，请先核对记录，避免重复执行。</small>}
        {(changed || !selected.canRetry) && <small role="status">话题或模型状态已变化，请返回核对。</small>}
      </div>
      <div className="cb-actions">
        <PocketButton variant="ghost" onClick={close}>取消</PocketButton>
        <PocketButton disabled={changed || !selected.canRetry || !!model && (!canApplyBotModel(model) || sameModel(model, settings.chatModel))}
          onClick={() => void run(confirmation.id, confirmation)}>{model ? "保存并重试" : "确认重试"}</PocketButton>
      </div>
    </PocketModal>
  );
  return { recoveries, dialog, pending: !!pendingId, setRetryPrefill };
}
