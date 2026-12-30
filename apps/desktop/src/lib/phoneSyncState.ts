import { assistantPhoneStore } from "./assistantPhoneState";
import { createStore, liveStore, settingsStore } from "./store";

type PhoneSyncState = {
  phase: "idle" | "loading" | "ready" | "error";
  reason: string;
};

const idle: PhoneSyncState = { phase: "idle", reason: "" };
export const phoneSyncStore = createStore<PhoneSyncState>(idle);

// A viewer can leave and return to the same server while the first GET is
// pending. Equality of server/device alone cannot fence that earlier request.
let epoch = 0;
let { server, deviceId } = settingsStore.get();
let { previewActive } = assistantPhoneStore.get();
let { link } = liveStore.get();

export function phoneSyncEpoch(): number {
  return epoch;
}

function resetOwner() {
  const next = settingsStore.get();
  const preview = assistantPhoneStore.get().previewActive;
  if (server === next.server && deviceId === next.deviceId && previewActive === preview) return;
  server = next.server;
  deviceId = next.deviceId;
  previewActive = preview;
  epoch++;
  phoneSyncStore.set(idle);
}

settingsStore.subscribe(resetOwner);
assistantPhoneStore.subscribe(resetOwner);
liveStore.subscribe(() => {
  const next = liveStore.get().link;
  if (link === next) return;
  link = next;
  if (next !== "idle" && next !== "unauthorized" && next !== "offline") return;
  epoch++;
  if (next === "idle" || !server || previewActive || phoneSyncStore.get().phase === "idle") {
    phoneSyncStore.set(idle);
  } else {
    phoneSyncStore.set({ phase: "error", reason: phoneSyncFailure({ code: next }) });
  }
});

// Phone clients store a string, not the transport object. Only these fixed
// messages may select a recovery flow. Never interpret connector error text.
export const phoneSyncReasons = {
  unauthorized: "设备授权已失效",
  forbidden: "没有同步权限",
  unsupported: "中继不支持手机同步",
  timeout: "同步超时",
  offline: "网络连接已中断",
  service: "同步服务暂不可用",
  unpaired: "请先登录或重新配对。",
  disconnected: "尚未连接服务器。",
} as const;
export type PhoneSyncIssue = keyof typeof phoneSyncReasons;

export function phoneSyncIssue(reason: string): PhoneSyncIssue {
  return (Object.keys(phoneSyncReasons) as PhoneSyncIssue[]).find(key => phoneSyncReasons[key] === reason) ?? "service";
}

export function phoneSyncFailure(error: unknown): string {
  const { code, httpStatus, name } = (error ?? {}) as { code?: unknown; httpStatus?: unknown; name?: unknown };
  if (httpStatus === 401 || code === "unauthorized") return phoneSyncReasons.unauthorized;
  if (httpStatus === 403 || code === "forbidden") return phoneSyncReasons.forbidden;
  if (httpStatus === 404 || httpStatus === 405 || code === "not_found" || code === "unsupported") return phoneSyncReasons.unsupported;
  if (httpStatus === 408 || httpStatus === 504 || code === "timeout" || name === "TimeoutError") return phoneSyncReasons.timeout;
  if (code === "offline") return phoneSyncReasons.offline;
  return phoneSyncReasons.service;
}

export async function retryPhoneSync(): Promise<boolean> {
  const owner = epoch;
  const { loadSocialPhoneState } = await import("./assistantPhoneClient");
  return owner === epoch && loadSocialPhoneState({ manual: true });
}
