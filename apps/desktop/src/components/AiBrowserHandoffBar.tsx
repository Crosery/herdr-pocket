import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ExternalLink, Hand, Play } from "lucide-react";
import type { BrowserSpaceOwnership, PortalInputAction } from "@herdr-pocket/protocol";
import { openExternalUrl } from "../lib/bridge";
import { rpcCall } from "../lib/relay";
import { PocketButton, fs } from "./PocketUI";

/** Bounded RPC timeout (ms) for desktop `portal.input` human actions so a stalled click never wedges the queue. */
export const DESKTOP_PORTAL_INPUT_TIMEOUT_MS = 3_500;
/** Maximum queued discrete human inputs awaiting dispatch before evicting the oldest non-`up` item. */
export const DESKTOP_PORTAL_INPUT_MAX_QUEUE = 6;
/** Duration (ms) to keep lightweight timeout recovery feedback visible when no newer input clears it first. */
export const DESKTOP_PORTAL_INPUT_FEEDBACK_MS = 3_000;
export const DESKTOP_PORTAL_INPUT_TIMEOUT_MESSAGE = "点击响应超时，正在恢复连接…";

/** Strictly permits only `http:` and `https:` URLs for 1-click system browser handoff (rejects javascript:/file:/data:). */
export function resolveSafeExternalHttpUrl(rawUrl?: string | null): string | null {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname ? parsed.toString() : null;
  } catch {
    return null;
  }
}

const isDiscretePortalInput = (input: PortalInputAction): boolean =>
  (input.type === "pointer" && (input.action === "down" || input.action === "up" || input.action === "click" || input.action === "dblclick")) ||
  input.type === "key" || input.type === "text" || input.type === "navigate";

const isPointerUpInput = (input: PortalInputAction): boolean => input.type === "pointer" && input.action === "up";

function isTimeoutError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; timedOut?: unknown; message?: unknown };
    if (rec.code === "HUMAN_INPUT_TIMEOUT" || rec.timedOut === true) return true;
    if (typeof rec.message === "string" && /超时|timeout/i.test(rec.message)) return true;
  }
  return err instanceof Error && /超时|timeout/i.test(err.message);
}

export interface DesktopPortalInputDispatcher {
  dispatch(input: PortalInputAction): Promise<void>;
  dispose(): void;
  getPendingCount(): number;
}

/** Bounded, non-wedging client dispatcher for `portal.input` preserving paired `down`/`up` integrity. */
export function createDesktopPortalInputDispatcher(opts: {
  send: (input: PortalInputAction, timeoutMs: number) => Promise<unknown>;
  timeoutMs?: number;
  maxQueue?: number;
  onTimeoutFeedback?: (message: string | null) => void;
}): DesktopPortalInputDispatcher {
  const timeoutMs = typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Math.round(opts.timeoutMs) : DESKTOP_PORTAL_INPUT_TIMEOUT_MS;
  const maxQueue = typeof opts.maxQueue === "number" && Number.isFinite(opts.maxQueue) && opts.maxQueue >= 1 ? Math.floor(opts.maxQueue) : DESKTOP_PORTAL_INPUT_MAX_QUEUE;
  const queue: Array<{ input: PortalInputAction; resolve: () => void }> = [];
  let running = false;
  let disposed = false;

  const runBounded = (input: PortalInputAction): Promise<"ok" | "timeout" | "error"> =>
    new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => { if (!settled) { settled = true; resolve("timeout"); } }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      Promise.resolve().then(() => opts.send(input, timeoutMs)).then(
        () => { if (!settled) { settled = true; clearTimeout(timer); resolve("ok"); } },
        (err) => { if (!settled) { settled = true; clearTimeout(timer); resolve(isTimeoutError(err) ? "timeout" : "error"); } },
      );
    });

  const pump = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      while (!disposed && queue.length > 0) {
        const entry = queue.shift()!;
        const outcome = await runBounded(entry.input);
        if (!disposed) {
          if (outcome === "timeout") opts.onTimeoutFeedback?.(DESKTOP_PORTAL_INPUT_TIMEOUT_MESSAGE);
          else if (outcome === "ok") opts.onTimeoutFeedback?.(null);
        }
        entry.resolve();
      }
    } finally {
      running = false;
      if (!disposed && queue.length > 0) void pump();
    }
  };

  return {
    async dispatch(input: PortalInputAction): Promise<void> {
      if (disposed) return;
      if (!isDiscretePortalInput(input)) { await runBounded(input); return; }
      if (!isPointerUpInput(input)) {
        while (queue.length >= maxQueue) {
          const idx = queue.findIndex((item) => !isPointerUpInput(item.input));
          if (idx < 0) break;
          queue.splice(idx, 1)[0]?.resolve();
        }
      }
      await new Promise<void>((resolve) => { queue.push({ input, resolve }); if (!running) void pump(); });
    },
    dispose(): void { disposed = true; while (queue.length > 0) queue.shift()?.resolve(); },
    getPendingCount(): number { return queue.length; },
  };
}

/** React hook binding bounded `portal.input` dispatch + auto-clearing transient timeout feedback. */
export function useDesktopPortalInputDispatch(hostId: string, portalId: string) {
  const [inputFeedback, setInputFeedback] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dispatcher = useMemo(
    () =>
      createDesktopPortalInputDispatcher({
        send: (input, timeoutMs) => rpcCall(hostId, "portal.input", { portalId, input }, timeoutMs),
        onTimeoutFeedback: (msg) => {
          if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
          setInputFeedback(msg);
          if (msg) timerRef.current = setTimeout(() => { timerRef.current = null; setInputFeedback(null); }, DESKTOP_PORTAL_INPUT_FEEDBACK_MS);
        },
      }),
    [hostId, portalId],
  );
  useEffect(() => () => {
    dispatcher.dispose();
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    setInputFeedback(null);
  }, [dispatcher]);
  return { handleSendInput: useCallback((input: PortalInputAction) => dispatcher.dispatch(input), [dispatcher]), inputFeedback };
}

/** Tracks whether an active human session originated from an AI handoff until control returns to AI. */
export function useHandoffOriginated(hostId: string, spaceId: string, ownership: BrowserSpaceOwnership, hasHandoffSignal: boolean): boolean {
  const spaceKey = `${hostId}:${spaceId}`;
  const [originatedKey, setOriginatedKey] = useState<string | null>(null);
  useEffect(() => {
    if (hasHandoffSignal) setOriginatedKey(spaceKey);
    else if (ownership === "agentWorking") setOriginatedKey((prev) => (prev === spaceKey ? null : prev));
  }, [hasHandoffSignal, ownership, spaceKey]);
  return hasHandoffSignal || originatedKey === spaceKey;
}

export interface AiBrowserHandoffBarProps {
  ownership: BrowserSpaceOwnership;
  hasLiveSession: boolean;
  isAiAssociated: boolean;
  handoffOriginated: boolean;
  handoffReason?: string;
  statusText: string;
  currentUrl: string;
  busyOp: string | null;
  inputFeedback?: string | null;
  onTakeover: () => void;
  onResume: () => void;
  onOpenExternal?: (safeUrl: string) => void | Promise<void>;
}

/** Actionable AI handoff & user-takeover strip with 1-click safe system browser handoff + timeout feedback. */
export function AiBrowserHandoffBar(props: AiBrowserHandoffBarProps) {
  const { ownership, hasLiveSession, isAiAssociated, handoffOriginated, handoffReason, statusText, currentUrl, busyOp, inputFeedback, onTakeover, onResume, onOpenExternal } = props;
  const safeExternalUrl = resolveSafeExternalHttpUrl(currentUrl);
  const showHandoff = ownership === "agentHandoff";
  const showTakeover = !showHandoff && hasLiveSession && ownership === "user" && isAiAssociated;
  if (!showHandoff && !showTakeover && !inputFeedback) return null;

  const handleOpenExternal = () => {
    if (!safeExternalUrl) return;
    void (onOpenExternal ? onOpenExternal(safeExternalUrl) : openExternalUrl(safeExternalUrl));
  };

  return (
    <>
      {showHandoff || showTakeover ? (
        <div
          className="aib-handoff-banner inline-alert"
          role="status"
          data-testid={showHandoff ? "ai-browser-handoff-banner" : "ai-browser-takeover-bar"}
          style={{ flexWrap: "wrap", rowGap: 6, ...(!showHandoff ? { background: "linear-gradient(90deg, var(--mint-soft), var(--accent-soft))" } : {}) }}
        >
          <div className="aib-handoff-copy" style={showHandoff ? { alignItems: "flex-start" } : undefined}>
            <span className={`aib-pulse-dot${showHandoff ? " is-handoff" : ""}`} style={showHandoff ? { marginTop: 4 } : { background: "var(--mint-text)" }} aria-hidden />
            <div style={{ minWidth: 0, flex: "1 1 auto", display: "flex", flexDirection: "column", gap: 2 }}>
              <span className="aib-handoff-text truncate" title={showHandoff ? (handoffReason || statusText) : undefined}>
                {showHandoff
                  ? `AI 需要你协助：${handoffReason || statusText}`
                  : handoffOriginated
                    ? "你已接管协助操作，可直接点击或点右侧在系统浏览器中打开，完成后交还 AI"
                    : "你已接管当前页面，完成后可点击右侧交还 AI"}
              </span>
              {showHandoff ? (
                <span className="truncate" style={{ fontSize: fs(11), color: "var(--muted)", minWidth: 0 }} title="如页面需要真人验证或登录，可在此直接点击操作，或点右侧在系统浏览器中打开">
                  如页面需要真人验证或登录，可在此直接点击操作，或点右侧在系统浏览器中打开
                </span>
              ) : null}
            </div>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flex: "none", marginLeft: "auto" }}>
            <PocketButton size="sm" variant="soft" data-testid="ai-browser-open-external-btn" disabled={!safeExternalUrl} title={safeExternalUrl ? `在系统浏览器中打开 ${safeExternalUrl}` : "当前页面地址不支持在系统浏览器打开"} onClick={handleOpenExternal}>
              <ExternalLink size={12} />
              <span>系统浏览器打开</span>
            </PocketButton>
            <PocketButton size="sm" variant="primary" data-testid={showHandoff ? "ai-browser-takeover-btn" : "ai-browser-resume-btn"} disabled={busyOp !== null} onClick={showHandoff ? onTakeover : onResume}>
              {showHandoff ? <Hand size={12} /> : <Play size={12} />}
              <span>{showHandoff ? "开始处理" : "交还 AI"}</span>
            </PocketButton>
          </div>
        </div>
      ) : null}
      {inputFeedback ? (
        <div role="status" aria-live="polite" data-testid="ai-browser-input-feedback" style={{ display: "flex", alignItems: "center", gap: 6, padding: "4px 10px", background: "var(--warn-soft)", color: "var(--warn-text)", borderBottom: "1px solid var(--divider)", fontSize: fs(11.5), fontWeight: 600, flex: "none", minWidth: 0 }}>
          <AlertTriangle size={12} style={{ flex: "none" }} />
          <span className="truncate">{inputFeedback}</span>
        </div>
      ) : null}
    </>
  );
}
