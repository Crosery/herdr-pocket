import type { BoardSync, TaskCard } from "./taskBoardStore";

export type BoardSyncBannerKind =
  | "demo"
  | "conflict"
  | "storage_failed"
  | "error"
  | "pending_offline"
  | "pending"
  | "offline"
  | "synced";

export interface BoardSyncBanner {
  kind: BoardSyncBannerKind;
  label: string;
  tone: "mint" | "sky" | "warn" | "danger" | "neutral";
  retryable: boolean;
  detail: string;
}

export type TaskTraceSyncStatus =
  | "conflict"
  | "synced"
  | "demo"
  | "storage_failed"
  | "failed"
  | "pending"
  | "empty";

export interface TaskTraceSyncPresentation {
  status: TaskTraceSyncStatus;
  hasCloudReceipt: boolean;
  hasConflict: boolean;
  hasLocalTrace: boolean;
  cardTitle: string;
  modalHeading: string;
  archivedSessionNote: string;
}

export function deriveBoardSyncBanner(input: {
  sync?: BoardSync;
  online: boolean;
  isDemo: boolean;
}): BoardSyncBanner {
  const { sync, online, isDemo } = input;
  if (isDemo) {
    return {
      kind: "demo",
      label: "演示本地",
      tone: "neutral",
      retryable: false,
      detail: "演示模式仅保存在本机，不会上传云端",
    };
  }
  const conflictCount = sync?.conflicts.length ?? 0;
  if (conflictCount > 0) {
    return {
      kind: "conflict",
      label: `同步冲突 ${conflictCount}`,
      tone: "warn",
      retryable: true,
      detail: "多设备同时修改了同一记录，请选择保留本机或采用云端版本",
    };
  }
  if (sync?.storageFailed) {
    return {
      kind: "storage_failed",
      label: "本机存储失败",
      tone: "danger",
      retryable: true,
      detail: sync.error || "本机缓存写入失败，未上传修改可能在退出后丢失，请点击重试云端同步",
    };
  }
  if (sync?.error) {
    return {
      kind: "error",
      label: "同步失败 · 重试",
      tone: "danger",
      retryable: true,
      detail: sync.error,
    };
  }
  const pending = sync?.pending ?? 0;
  if (pending > 0) {
    if (!online) {
      return {
        kind: "pending_offline",
        label: `待同步 ${pending}（离线）`,
        tone: "warn",
        retryable: true,
        detail: "当前离线，未上传修改已暂存本机，恢复连接后自动同步",
      };
    }
    return {
      kind: "pending",
      label: `待同步 ${pending}`,
      tone: "sky",
      retryable: true,
      detail: "等待云端确认回执，点击可立即重试同步",
    };
  }
  if (!online) {
    return {
      kind: "offline",
      label: "离线",
      tone: "neutral",
      retryable: true,
      detail: "当前未连接云端中继，恢复连接后将自动同步",
    };
  }
  return {
    kind: "synced",
    label: "已云端同步",
    tone: "mint",
    retryable: true,
    detail: "任务与来源已与云端保持同步，点击立即刷新",
  };
}

export function deriveTaskTraceSyncState(input: {
  task: Pick<TaskCard, "id" | "trace">;
  sync?: BoardSync;
  isDemo: boolean;
}): TaskTraceSyncPresentation {
  const { task, sync, isDemo } = input;
  const hasConflict = Boolean(sync?.conflicts.includes(task.id));
  const hasCloudReceipt = Boolean(task.trace?.cloudSyncedAt);
  const hasLocalTrace = Boolean(
    task.trace &&
      (Boolean(task.trace.executionResult?.trim()) ||
        (task.trace.messages?.length ?? 0) > 0 ||
        Boolean(task.trace.sessionSnapshot)),
  );

  if (hasConflict) {
    return {
      status: "conflict",
      hasCloudReceipt,
      hasConflict: true,
      hasLocalTrace,
      cardTitle: "存在云端同步冲突，请点击解决",
      modalHeading: "执行追溯 · 同步冲突",
      archivedSessionNote: "会话已离线/结束 · 本地与云端存在冲突，请先选择保留版本",
    };
  }

  if (isDemo) {
    return {
      status: "demo",
      hasCloudReceipt: false,
      hasConflict: false,
      hasLocalTrace,
      cardTitle: "演示模式本地追溯记录",
      modalHeading: "执行追溯 · 演示本地",
      archivedSessionNote: "会话已离线/结束 · 演示本地快照",
    };
  }

  if (hasCloudReceipt) {
    return {
      status: "synced",
      hasCloudReceipt: true,
      hasConflict: false,
      hasLocalTrace,
      cardTitle: "已收到云端回执，跨设备可追溯",
      modalHeading: "执行追溯 · 已云端同步",
      archivedSessionNote: "会话已离线/结束 · 云端快照仍可追溯",
    };
  }

  if (sync?.storageFailed) {
    return {
      status: "storage_failed",
      hasCloudReceipt: false,
      hasConflict: false,
      hasLocalTrace,
      cardTitle: "本机存储写入失败，尚未同步至云端",
      modalHeading: "执行追溯 · 本机未落盘且未同步",
      archivedSessionNote: "会话已离线/结束 · 本机存储不可用，请重试上传云端",
    };
  }

  if (sync?.error) {
    return {
      status: "failed",
      hasCloudReceipt: false,
      hasConflict: false,
      hasLocalTrace,
      cardTitle: `云端同步失败：${sync.error}`,
      modalHeading: "执行追溯 · 同步失败",
      archivedSessionNote: "会话已离线/结束 · 本地快照尚未同步至云端",
    };
  }

  if ((sync?.pending ?? 0) > 0 || hasLocalTrace) {
    return {
      status: "pending",
      hasCloudReceipt: false,
      hasConflict: false,
      hasLocalTrace,
      cardTitle: "待云端同步（尚未收到服务端回执）",
      modalHeading: "执行追溯 · 待云端同步",
      archivedSessionNote: "会话已离线/结束 · 本地快照待同步至云端",
    };
  }

  return {
    status: "empty",
    hasCloudReceipt: false,
    hasConflict: false,
    hasLocalTrace: false,
    cardTitle: "暂无追溯记录",
    modalHeading: "执行追溯",
    archivedSessionNote: "会话已离线/结束 · 本地快照待同步",
  };
}
