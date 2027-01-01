/**
 * Shared 2-click Pocket-native deletion modal and cleanup coordinator for
 * collaborative specialist assistants across QuickRail, DirectHeader, Roster, and H5 Hub.
 */
import { useState } from "react";
import { Trash2 } from "lucide-react";
import { assistantStageNavStore, navigateAssistantStage } from "../lib/assistantQuickRail";
import { deleteProjectBot } from "../lib/projectBotClient";
import { retireBotTopics } from "./collabBotClient";
import { PocketButton, PocketModal, useToast } from "./PocketUI";
import "../styles/collab-bot-stage.css";

export interface DeleteCollabBotDeps {
  deleteBot?: (id: string) => Promise<void>;
  retireTopics?: (id: string) => void;
  getActiveAssistantId?: () => string;
  navigateToMain?: () => void;
}

/**
 * Deletes a collaborative assistant, purges all local direct topics/drafts,
 * and returns the main stage to `"main"` if the deleted assistant was active.
 */
export async function deleteCollaborativeBotAndCleanup(
  botId: string,
  deps: DeleteCollabBotDeps = {},
): Promise<void> {
  const cleanId = botId.trim();
  if (!cleanId) return;
  const del = deps.deleteBot ?? deleteProjectBot;
  const retire = deps.retireTopics ?? retireBotTopics;
  const activeId = (deps.getActiveAssistantId ?? (() => assistantStageNavStore.get().activeAssistantId))();
  const goMain = deps.navigateToMain ?? (() => navigateAssistantStage("main"));

  await del(cleanId);
  retire(cleanId);
  if (activeId === cleanId) {
    goMain();
  }
}

export interface CollabBotDeleteModalProps {
  botId: string;
  botName: string;
  onClose: () => void;
  onDeleted?: () => void;
  deps?: DeleteCollabBotDeps;
}

export function CollabBotDeleteModal({
  botId,
  botName,
  onClose,
  onDeleted,
  deps,
}: CollabBotDeleteModalProps) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const handleConfirm = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await deleteCollaborativeBotAndCleanup(botId, deps);
      onDeleted?.();
      onClose();
      toast("已删除助理和专属资料");
    } catch (err) {
      setError(err instanceof Error && err.message.trim() ? err.message.trim() : "未能删除这位助理，请重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <PocketModal
      open
      title="删除这位助理？"
      icon={<Trash2 size={18} />}
      tone="danger"
      width={420}
      className="cb-modal cb-confirm-modal"
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <div className="cb-confirm-impact" role="note">
        <strong>此操作不可撤销 · 将永久删除「{botName}」</strong>
        <span>将永久删除全部话题、专属记忆、工作笔记、巡检与绑定；已经投递到其他会话的任务不会撤回。</span>
      </div>
      {error ? (
        <small className="cb-error" role="alert">
          {error}
        </small>
      ) : null}
      <div className="cb-actions cb-confirm-actions">
        <PocketButton variant="ghost" disabled={busy} data-testid="collab-delete-cancel-btn" onClick={onClose}>
          取消
        </PocketButton>
        <PocketButton
          variant="danger"
          disabled={busy}
          data-testid="collab-delete-confirm-btn"
          onClick={() => void handleConfirm()}
        >
          {busy ? "正在删除…" : "确认删除"}
        </PocketButton>
      </div>
    </PocketModal>
  );
}
