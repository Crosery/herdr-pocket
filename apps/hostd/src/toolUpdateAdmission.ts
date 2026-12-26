import { randomUUID } from "node:crypto";
import type { GuardedUpdateMode, HostToolId, ToolUpdateJobSnapshot } from "@herdr-pocket/protocol";

interface UpdatePolicy {
  mode?: GuardedUpdateMode;
  allowBusy: boolean;
}

/** Only compatible requests can share a proof of installation. A refusal must not mutate the queue. */
export function tryJoinUpdate(
  active: UpdatePolicy & { snapshot: ToolUpdateJobSnapshot },
  request: UpdatePolicy,
  targets: HostToolId[],
): string | undefined {
  if (active.mode !== request.mode || active.allowBusy !== request.allowBusy) {
    return "正在执行另一种更新模式，本次请求未加入，请在当前任务结束后重试";
  }
  const snap = active.snapshot;
  const additions = targets.filter((id) => !snap.targets.includes(id));
  if (!additions.length) return;
  if (snap.current === "hostd" || snap.completed.some((item) => item.id === "hostd")) {
    return "hostd 正在升级，本次请求未加入，重连后请重试其他组件";
  }

  // A restart discards the queue: insert other components ahead of the reserved hostd slot.
  const pos = snap.targets.indexOf("hostd");
  snap.targets.splice(pos < 0 ? snap.targets.length : pos, 0, ...additions.filter((id) => id !== "hostd"));
  if (additions.includes("hostd")) {
    snap.handoffId = randomUUID();
    snap.targets.push("hostd");
  }
}
