/**
 * Messages sent from this phone to an agent. Each shows in the agent's
 * conversation at once, as the person's own bubble, and is followed until the
 * conversation shows its own copy: sending, then sent (typed in), or queued
 * (the agent is in a turn and its program holds the text), or failed (with a
 * retry). Sends to one agent go out one after another in the order written, so
 * a message with pictures is never overtaken by a quicker one after it.
 */
import { create } from "zustand";
import { buildQueueAckKey, extractHostIdFromAgentKey, matchesQueueEventAck, type Agent, type AgentDeliveryTargetFence } from "@herdr-pocket/protocol";
import * as attachMod from "./attach";
import { sameMessage, SendCancelledError, sendWithPictures, type Attachment } from "./attach";
import { registerMobileDeliverySignOutCleanup, snapshotMobileDeliveryTarget, verifyMobileLiveTarget } from "./mobileDeliveryGuard";
import {
  matchMobilePendingUserText,
  reconcileMobilePendingSends,
  type MobileConvRowLike,
  type MobileFollowedResult,
} from "./mobileChatDedup";
import { samePendingAttachmentSet } from "./mobilePendingAttachments.ts";
import { RelayError } from "./relay";
import {
  getMobileSessionEvents,
  registerMobileSessionResetCleanup,
  triggerMobileSessionReset,
} from "./sessionReset";
import { findAgent, useLive, usePending, type PendingAttachmentMeta, type PendingSend, type PendingUploadProgress } from "./store";

/** A send-queue event from the computer (`queue` on the terminal stream). */
export interface QueueEvent {
  queueId: string;
  deviceId?: string;
  agentKey?: string;
  sessionKey?: string;
  status: "queued" | "sending" | "sent" | "failed";
  position?: number;
  message?: string;
}

export type SendResult = { ok: true } | { ok: false; message: string };

/** Explicit error when retrying a pending message whose non-image file source is no longer available. */
export const MISSING_FILE_ATTACHMENT_ERROR = "原文件附件已失效，请重新选择文件后发送";

/** Pictures and files of messages not delivered yet, kept for a retry, by message id. */
const keep = new Map<string, Attachment[]>();
/** Active upload AbortControllers keyed by pending message id for instant cancellation. */
const controllers = new Map<string, AbortController>();
/** Cancelled / forgotten message ids that must abort before calling `terminal.send` (CLI-P1-10). */
const cancelled = new Set<string>();
/** Per agent: the send in progress, so the next one waits its turn. */
const lines = new Map<string, Promise<unknown>>();
/** Queue events that arrived before the send's own answer, keyed by `(deviceId, agentKey, queueId)`. */
const early = new Map<string, QueueEvent>();

export interface CapturedMobileCommand {
  id: string;
  agentKey: string;
  command: string;
  output: string;
  isError: boolean;
  panelState: "none" | "closed" | "interactive_open";
  ts: number;
}

const EMPTY_CAPTURED_MOBILE: CapturedMobileCommand[] = [];

/**
 * Ephemeral, non-persisted upload progress store keyed by pending message id.
 * Isolates high-frequency upload progress callbacks from persisted `usePending` so
 * AsyncStorage serialization never runs during chunked file uploads.
 */
export const useUploadProgress = create<{
  byId: Record<string, PendingUploadProgress>;
  set: (id: string, progress: PendingUploadProgress) => void;
  clear: (id: string) => void;
  clearMany: (ids: readonly string[]) => void;
}>((set) => ({
  byId: {},
  set: (id, progress) =>
    set((s) => ({
      byId: { ...s.byId, [id]: progress },
    })),
  clear: (id) =>
    set((s) => {
      if (!s.byId[id]) return s;
      const next = { ...s.byId };
      delete next[id];
      return { byId: next };
    }),
  clearMany: (ids) =>
    set((s) => {
      let changed = false;
      for (const id of ids) {
        if (s.byId[id]) {
          changed = true;
          break;
        }
      }
      if (!changed) return s;
      const next = { ...s.byId };
      for (const id of ids) delete next[id];
      return { byId: next };
    }),
}));

export function getUploadProgress(id: string): PendingUploadProgress | undefined {
  return useUploadProgress.getState().byId[id];
}

export const useCapturedCommands = create<{
  byAgent: Record<string, CapturedMobileCommand[]>;
  add: (entry: CapturedMobileCommand) => void;
  dismiss: (agentKey: string, id: string) => void;
  clearAgent: (agentKey: string) => void;
  markPanelClosed: (agentKey: string, id: string) => void;
}>((set) => ({
  byAgent: {},
  add: (entry) =>
    set((s) => ({
      byAgent: {
        ...s.byAgent,
        [entry.agentKey]: [...(s.byAgent[entry.agentKey] ?? EMPTY_CAPTURED_MOBILE), entry].slice(-12),
      },
    })),
  dismiss: (agentKey, id) =>
    set((s) => {
      const cur = s.byAgent[agentKey];
      if (!cur) return s;
      const next = cur.filter((c) => c.id !== id);
      const map = { ...s.byAgent };
      if (next.length) map[agentKey] = next;
      else delete map[agentKey];
      return { byAgent: map };
    }),
  clearAgent: (agentKey) =>
    set((s) => {
      if (!s.byAgent[agentKey]) return s;
      const map = { ...s.byAgent };
      delete map[agentKey];
      return { byAgent: map };
    }),
  markPanelClosed: (agentKey, id) =>
    set((s) => {
      const cur = s.byAgent[agentKey];
      if (!cur) return s;
      return {
        byAgent: {
          ...s.byAgent,
          [agentKey]: cur.map((c) => (c.id === id ? { ...c, panelState: "closed" } : c)),
        },
      };
    }),
}));

const patch = (agentKey: string, id: string, p: Partial<Omit<PendingSend, "id">>) => usePending.getState().update(agentKey, id, p);
const find = (agentKey: string, id: string) => usePending.getState().byAgent[agentKey]?.find((x) => x.id === id);

/** Local image check that tolerates minimal `./attach` mocks in isolated unit tests. */
function isImageAtt(a: Attachment): boolean {
  return (a as { kind?: string }).kind !== "file";
}

function safeReleaseStaged(items: readonly Attachment[]): void {
  attachMod.releaseStagedAttachments?.(items);
}

/** Sweeps `keep` Map so entries evicted by `usePending`'s `.slice(-20)` cap never leak base64 pictures (CLI-P2-04). */
function sweepOrphanedKeep(): void {
  if (keep.size === 0) return;
  const activeIds = new Set<string>();
  const byAgent = usePending.getState().byAgent;
  for (const list of Object.values(byAgent)) {
    for (const item of list) activeIds.add(item.id);
  }
  for (const id of keep.keys()) {
    if (!activeIds.has(id)) {
      const stale = keep.get(id);
      if (stale) safeReleaseStaged(stale);
      keep.delete(id);
    }
  }
}

function snapshotBaselineEventIds(agentKey: string): string[] | undefined {
  const evs = getMobileSessionEvents(agentKey);
  if (evs === undefined) return undefined;
  if (evs.length === 0) return [];
  const ids: string[] = [];
  for (let i = evs.length - 1; i >= 0 && ids.length < 64; i -= 1) {
    const e = evs[i]!;
    if (
      e.kind === "user_message" ||
      e.kind === "assistant_message" ||
      e.kind === "reasoning" ||
      e.kind === "tool_call" ||
      e.kind === "turn_end" ||
      e.kind === "system"
    ) {
      ids.push(e.id);
    }
  }
  ids.reverse();
  return ids;
}

function attachmentsFromDataUris(id: string, uris?: string[]): Attachment[] {
  if (!uris?.length) return [];
  const out: Attachment[] = [];
  uris.forEach((uri, idx) => {
    const m = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/i.exec(uri.trim());
    if (!m) return;
    const mime = m[1]!.toLowerCase();
    const data = m[2]!;
    const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    const bytes = Math.max(0, Math.floor((data.length * 3) / 4) - pad);
    const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
    out.push({
      id: `${id}-att-${idx}`,
      kind: "image",
      name: `image-${idx + 1}.${ext}`,
      mime,
      data,
      width: 0,
      height: 0,
      bytes,
    });
  });
  return out;
}

function restoreAttachmentsForPending(x: PendingSend): { list: Attachment[]; missingFiles: boolean } {
  const list: Attachment[] = attachmentsFromDataUris(x.id, x.pictures);
  const fileMetas = (x.attachments ?? []).filter((a) => a.kind === "file");
  if (!fileMetas.length) return { list, missingFiles: false };

  const canReadStaged = Boolean(attachMod.canReadStagedFiles?.());
  let missingFiles = false;
  for (const meta of fileMetas) {
    if (canReadStaged && meta.uri && meta.bytes > 0) {
      list.push({
        id: meta.id,
        kind: "file",
        name: meta.name,
        mime: meta.mime,
        bytes: meta.bytes,
        uri: meta.uri,
        data: "",
      });
    } else {
      missingFiles = true;
    }
  }
  return { list, missingFiles };
}

function buildPendingAttachmentMeta(items: readonly Attachment[]): PendingAttachmentMeta[] {
  return items.map((x) => {
    const isImg = isImageAtt(x);
    return {
      id: x.id,
      kind: isImg ? "image" : "file",
      name: x.name,
      mime: x.mime,
      bytes: x.bytes,
      ...(!isImg && "uri" in x && x.uri ? { uri: x.uri } : {}),
      ...(isImg && x.data ? { previewUri: `data:${x.mime};base64,${x.data}` } : {}),
    };
  });
}

/** Shows the message at once, then sends it after any earlier ones to the same agent. */
export function sendOut(
  agent: Agent,
  text: string,
  pictures: Attachment[] = [],
  delivery: "auto" | "steer" = "auto",
  opts?: { target?: AgentDeliveryTargetFence },
): Promise<SendResult> {
  // Store-level rapid double-submit guard (PC parity with Desktop `sendPromptNow`).
  const now = Date.now();
  const existing = usePending.getState().byAgent[agent.key] ?? [];
  const imageUris = pictures
    .filter((x) => isImageAtt(x) && Boolean(x.data))
    .map((x) => `data:${x.mime};base64,${x.data}`);
  const attachmentsMeta = pictures.length ? buildPendingAttachmentMeta(pictures) : undefined;
  const dupRecent = existing.find(
    (x) =>
      x.state !== "failed" &&
      !x.echo &&
      now - x.ts < 800 &&
      samePendingAttachmentSet({ pictures: imageUris, attachments: attachmentsMeta }, x) &&
      (text.trim() === "" && pictures.length > 0 ? true : sameMessage(x.text, text, pictures.length > 0)),
  );
  if (dupRecent) return Promise.resolve({ ok: true });
  const target = opts?.target ?? snapshotMobileDeliveryTarget(agent);
  const baselineIds = snapshotBaselineEventIds(agent.key);
  const id = usePending.getState().add(
    agent.key,
    text,
    imageUris,
    baselineIds,
    attachmentsMeta,
  );
  patch(agent.key, id, {
    deviceId: target.deviceId ?? agent.deviceId,
    ...(target.sessionKey ? { expectedSessionKey: target.sessionKey } : {}),
    ...(target.programPid !== undefined ? { expectedProgramPid: target.programPid } : {}),
    ...(target.harness ? { harness: target.harness } : {}),
    ...(target.requireAgent ? { requireAgent: true } : {}),
  });
  if (pictures.length) keep.set(id, pictures);
  sweepOrphanedKeep();
  return deliver(agent, id, text, delivery, target);
}

/** Resends a message in place. An unconfirmed send needs explicit consent to risk a duplicate. */
export function resend(agentKey: string, id: string, allowDuplicate = false): Promise<SendResult> {
  const x = find(agentKey, id);
  const agent = findAgent(agentKey);
  if (!x || x.echo || (x.state !== "failed" && !(allowDuplicate && x.state === "uncertain"))) return Promise.resolve({ ok: false, message: "这条消息不能重发" });
  if (!agent) {
    patch(agentKey, id, { error: "找不到这个 agent 了" });
    return Promise.resolve({ ok: false, message: "找不到这个 agent 了" });
  }
  const expectedTarget: AgentDeliveryTargetFence = {
    deviceId: x.deviceId ?? extractHostIdFromAgentKey(agentKey) ?? agent.deviceId,
    ...(x.expectedSessionKey ?? x.sessionKey ? { sessionKey: x.expectedSessionKey ?? x.sessionKey } : {}),
    ...(x.expectedProgramPid !== undefined ? { programPid: x.expectedProgramPid } : {}),
    ...(x.harness ? { harness: x.harness } : {}),
    ...(x.requireAgent ? { requireAgent: true } : {}),
  };
  const online = Boolean(useLive.getState().devices[agent.deviceId]?.online);
  const check = verifyMobileLiveTarget(expectedTarget, agent, online);
  if (!check.ok) {
    patch(agentKey, id, { state: "failed", error: check.reason });
    return Promise.resolve({ ok: false, message: check.reason });
  }
  cancelled.delete(id);
  const expectedFiles = (x.attachments ?? []).filter((a) => a.kind === "file").length;
  const kept = keep.get(id);
  const keptFiles = (kept ?? []).filter((a) => !isImageAtt(a)).length;
  if (!kept || (expectedFiles > 0 && keptFiles < expectedFiles)) {
    const restored = restoreAttachmentsForPending(x);
    if (restored.missingFiles) {
      useUploadProgress.getState().clear(id);
      patch(agentKey, id, {
        state: "failed",
        error: MISSING_FILE_ATTACHMENT_ERROR,
      });
      return Promise.resolve({ ok: false, message: MISSING_FILE_ATTACHMENT_ERROR });
    }
    if (restored.list.length) keep.set(id, restored.list);
  }
  const baselineIds = snapshotBaselineEventIds(agentKey);
  patch(agentKey, id, {
    state: "sending",
    ts: Date.now(),
    error: undefined,
    queueId: undefined,
    waiting: undefined,
    sentAt: undefined,
    hostTs: undefined,
    baselineEventId: undefined,
    baselinePos: undefined,
    ...(baselineIds ? { baselineIds } : {}),
  });
  return deliver(agent, id, x.text, "auto", expectedTarget);
}

/** Takes messages off the screen (and their kept attachments), aborting any queued/uploading send (CLI-P1-10). */
export function forget(agentKey: string, ids: string[]) {
  for (const id of ids) {
    cancelled.add(id);
    const ctrl = controllers.get(id);
    if (ctrl) {
      controllers.delete(id);
      ctrl.abort();
    }
    const kept = keep.get(id);
    if (kept) safeReleaseStaged(kept);
    keep.delete(id);
  }
  useUploadProgress.getState().clearMany(ids);
  usePending.getState().drop(agentKey, ids);
  if (cancelled.size > 256) {
    const iter = cancelled.values();
    while (cancelled.size > 128) {
      const next = iter.next();
      if (next.done) break;
      cancelled.delete(next.value);
    }
  }
}

/** Clears every pending send and cached attachment for an agent (used on clean session reset / exit). */
export function forgetAllForAgent(agentKey: string): void {
  const list = usePending.getState().byAgent[agentKey];
  if (list?.length) {
    forget(agentKey, list.map((x) => x.id));
  } else {
    usePending.getState().clearAgent(agentKey);
  }
  sweepOrphanedKeep();
}

registerMobileSessionResetCleanup((agentKey) => {
  forgetAllForAgent(agentKey);
  useCapturedCommands.getState().clearAgent(agentKey);
});

registerMobileDeliverySignOutCleanup(() => {
  for (const ctrl of controllers.values()) ctrl.abort();
  controllers.clear();
  for (const kept of keep.values()) safeReleaseStaged(kept);
  keep.clear();
  early.clear();
  cancelled.clear();
  useUploadProgress.setState({ byId: {} });
  useCapturedCommands.setState({ byAgent: {} });
  usePending.getState().clearAll();
});

function deliver(agent: Agent, id: string, text: string, delivery: "auto" | "steer" = "auto", target?: AgentDeliveryTargetFence): Promise<SendResult> {
  const isAborted = () => cancelled.has(id) || !find(agent.key, id);
  const run = (lines.get(agent.key) ?? Promise.resolve()).then(async (): Promise<SendResult> => {
    if (isAborted()) {
      cancelled.delete(id);
      const stale = keep.get(id);
      if (stale) safeReleaseStaged(stale);
      keep.delete(id);
      return { ok: false, message: "已取消发送" };
    }
    const ctrl = new AbortController();
    controllers.set(id, ctrl);
    try {
      const curItem = find(agent.key, id);
      const expectedFiles = (curItem?.attachments ?? []).filter((a) => a.kind === "file").length;
      let pictures = keep.get(id);
      const keptFiles = (pictures ?? []).filter((a) => !isImageAtt(a)).length;
      if (!pictures?.length || (expectedFiles > 0 && keptFiles < expectedFiles)) {
        if (curItem) {
          const restored = restoreAttachmentsForPending(curItem);
          if (restored.missingFiles) {
            useUploadProgress.getState().clear(id);
            patch(agent.key, id, {
              state: "failed",
              error: MISSING_FILE_ATTACHMENT_ERROR,
            });
            return { ok: false, message: MISSING_FILE_ATTACHMENT_ERROR };
          }
          if (restored.list.length) {
            keep.set(id, restored.list);
            pictures = restored.list;
          }
        }
      }
      const { accepted, sent, paths } = await sendWithPictures(agent, text, pictures ?? [], delivery, {
        isCancelled: isAborted,
        signal: ctrl.signal,
        target,
        onProgress: (prog) => {
          if (isAborted()) return;
          useUploadProgress.getState().set(id, {
            pct: prog.pct,
            fileName: prog.fileName,
            fileIndex: prog.fileIndex,
            fileCount: prog.fileCount,
            mode: prog.mode,
          });
        },
      });
      useUploadProgress.getState().clear(id);
      if (isAborted()) {
        cancelled.delete(id);
        const stale = keep.get(id);
        if (stale) safeReleaseStaged(stale);
        keep.delete(id);
        return { ok: false, message: "已取消发送" };
      }
      if (!accepted.queueId) {
        const doneAtts = keep.get(id);
        if (doneAtts) safeReleaseStaged(doneAtts);
        keep.delete(id);
      }
      const watermarkPatch: Partial<Omit<PendingSend, "id">> = {
        ...(typeof accepted.hostTs === "number" && Number.isFinite(accepted.hostTs) ? { hostTs: accepted.hostTs } : {}),
        ...(typeof accepted.baselineEventId === "string" && accepted.baselineEventId ? { baselineEventId: accepted.baselineEventId } : {}),
        ...(typeof accepted.baselinePos === "number" && Number.isFinite(accepted.baselinePos) ? { baselinePos: accepted.baselinePos } : {}),
        ...(typeof accepted.sessionKey === "string" && accepted.sessionKey ? { sessionKey: accepted.sessionKey } : {}),
      };
      if (sent || paths.length || Object.keys(watermarkPatch).length > 0) {
        patch(agent.key, id, {
          ...watermarkPatch,
          ...(sent ? { deliveredText: sent } : {}),
          ...(paths.length ? { uploadedPaths: paths } : {}),
        });
      }

      const effect = accepted.commandEffect;
      if (effect) {
        if (effect.kind === "session_cleared" || effect.kind === "session_rotated") {
          triggerMobileSessionReset(agent.key, {
            command: effect.command || text.trim(),
            boundaryTs: effect.boundaryTs || Date.now(),
            notice: effect.notice || "已开启新对话",
            nextSessionKey: effect.nextSessionKey,
          });
          return { ok: true };
        }
        if (effect.kind === "exited") {
          forgetAllForAgent(agent.key);
          useCapturedCommands.getState().clearAgent(agent.key);
          return { ok: true };
        }
      }

      const cap = accepted.commandCapture;
      if (cap && (cap.output || cap.panelState === "interactive_open")) {
        useCapturedCommands.getState().add({
          id: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          agentKey: agent.key,
          command: cap.command || text.trim(),
          output: cap.output ?? "",
          isError: Boolean(cap.isError),
          panelState: cap.panelState ?? "none",
          ts: Date.now(),
        });
        forget(agent.key, [id]);
        return { ok: true };
      }

      if (effect && (effect.kind === "mode_toggled" || effect.kind === "session_switched")) {
        forget(agent.key, [id]);
        return { ok: true };
      }

      if (accepted.deviceId && accepted.deviceId !== agent.deviceId) {
        throw new Error("目标设备回执不匹配，已终止确认");
      }
      if (accepted.sessionKey && target?.sessionKey && accepted.sessionKey !== target.sessionKey) {
        throw new Error("目标会话回执不匹配，已终止确认");
      }
      const waiting = !!accepted.waiting;
      const behind = (accepted.position ?? 0) > 0;
      // Older computers send no queue events: accepted is as far as the phone can follow.
      patch(agent.key, id, { queueId: accepted.queueId, waiting, sentAt: Date.now(), state: waiting || behind ? "queued" : accepted.queueId ? "sending" : "sent" });
      if (accepted.queueId) {
        const scopedKey = buildQueueAckKey(agent.key, accepted.queueId, accepted.deviceId ?? agent.deviceId);
        const legacyKey = buildQueueAckKey(agent.key, accepted.queueId, "");
        const earlyKey = early.has(scopedKey) ? scopedKey : early.has(legacyKey) ? legacyKey : null;
        const ev = earlyKey ? early.get(earlyKey) : undefined;
        if (ev && earlyKey) {
          early.delete(earlyKey);
          if (matchesQueueEventAck({ queueId: accepted.queueId, deviceId: agent.deviceId, agentKey: agent.key, sessionKey: accepted.sessionKey ?? target?.sessionKey }, ev)) {
            onQueueEvent(agent.key, ev);
          }
        }
      }
      if (accepted.queueId && !waiting && !behind) {
        setTimeout(() => {
          const x = find(agent.key, id);
          if (x?.state === "sending") patch(agent.key, id, { state: "uncertain" });
        }, 8000);
      }
      return { ok: true };
    } catch (e) {
      if (e instanceof SendCancelledError || isAborted()) {
        cancelled.delete(id);
        const stale = keep.get(id);
        if (stale) safeReleaseStaged(stale);
        keep.delete(id);
        return { ok: false, message: "已取消发送" };
      }
      const uncertain = e instanceof RelayError && e.uncertain;
      const message = uncertain ? "发送结果待确认" : (e as Error).message || "没发出去";
      useUploadProgress.getState().clear(id);
      patch(agent.key, id, { state: uncertain ? "uncertain" : "failed", error: message });
      return { ok: false, message };
    } finally {
      if (controllers.get(id) === ctrl) controllers.delete(id);
    }
  });
  lines.set(agent.key, run);
  void run.then(() => {
    if (lines.get(agent.key) === run) lines.delete(agent.key);
  });
  return run;
}

/** Follows the computer's send queue for messages from this phone. */
export function onQueueEvent(agentKey: string, ev: QueueEvent) {
  const expectedDeviceId = extractHostIdFromAgentKey(agentKey) ?? undefined;
  if (ev.agentKey && ev.agentKey !== agentKey) return;
  if (ev.deviceId && expectedDeviceId && ev.deviceId !== expectedDeviceId) return;
  const x = usePending.getState().byAgent[agentKey]?.find(
    (m) =>
      m.queueId === ev.queueId &&
      matchesQueueEventAck(
        { queueId: m.queueId, deviceId: m.deviceId ?? expectedDeviceId, agentKey, sessionKey: m.sessionKey ?? m.expectedSessionKey },
        ev,
      ),
  );
  if (!x) {
    // It can beat the send's own answer; keep scoped by `(deviceId, agentKey, queueId)`.
    const earlyKey = buildQueueAckKey(agentKey, ev.queueId, ev.deviceId ?? expectedDeviceId);
    early.set(earlyKey, ev);
    const t = setTimeout(() => {
      if (early.get(earlyKey) === ev) early.delete(earlyKey);
    }, 15_000);
    if (typeof t === "object" && t !== null && "unref" in t) (t as { unref: () => void }).unref();
    return;
  }
  if (ev.status === "queued" && (ev.position ?? 0) > 0) patch(agentKey, x.id, { state: "queued" });
  else if (ev.status === "sending" && !x.waiting && x.state !== "sent") patch(agentKey, x.id, { state: "sending" });
  else if (ev.status === "sent") {
    const doneAtts = keep.get(x.id);
    if (doneAtts) safeReleaseStaged(doneAtts);
    keep.delete(x.id);
    useUploadProgress.getState().clear(x.id);
    patch(agentKey, x.id, { state: x.waiting ? "queued" : "sent", sentAt: Date.now() });
  }
  else if (ev.status === "failed") patch(agentKey, x.id, { state: "failed", error: ev.message || "电脑那边没打进去" });
}

/** The conversation rows `followSends` reads: user messages, commands, folded tool notes, and replies. */
export type ConvRow = MobileConvRowLike;

export type Followed = MobileFollowedResult;

/** PC-parity user echo matcher supporting `deliveredText`, `uploadedPaths`, shell-escaped paths, and long-text PTY drift. */
export const pendingMatchesUserText = matchMobilePendingUserText;

/**
 * Matches messages sent from this phone with the conversation: each user
 * message in it stands for at most one sent message (anchored by baseline
 * watermark so cross-device clock skew never duplicates bubbles or flips order).
 */
export function followSends(
  sends: PendingSend[],
  rows: readonly ConvRow[],
  agent: Pick<Agent, "status" | "queued"> & { harness?: string; hostClockOffsetMs?: number },
  now: number,
): Followed {
  return reconcileMobilePendingSends(sends, rows, agent, now);
}
