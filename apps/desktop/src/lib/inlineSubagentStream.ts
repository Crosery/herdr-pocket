import { mergeConvEvents } from "./chatFold";
import { extractResponseCooldownFailure, parseSessionEventsError, type SessionEventsFailureInfo } from "./chatEmptyNotice";
import { createSubagentSessionStreamController, type SubagentSessionStreamControllerOptions } from "./useSubagentSessionStream";

type Stream = SubagentSessionStreamControllerOptions;
type InlineOptions = Pick<Stream, "deviceId" | "agentKey" | "subKey" | "fetchEvents" | "subscribe" | "onEventsChange">
  & Required<Pick<Stream, "fetchChildren" | "onChildrenChange">> & {
    onStatus: (error: SessionEventsFailureInfo | null) => void;
    invalidateRetry: () => void;
  };

// Same incremental window for reconnect, foreground wake and the existing inline poll.
const BACKFILL_LIMIT = 120;

/** The inline timeline also owns a child list, a cooldown notice and a manual retry.
 * Fence these against the same control frames as the shared stream's event pages. */
export function startInlineSubagentStream(options: InlineOptions) {
  let active = true;
  let epoch = 0;
  let childrenRequest = 0;
  let statusRequest = 0;
  const refreshChildren = async () => {
    if (!active) return;
    const request = ++childrenRequest;
    try {
      const { sessions } = await options.fetchChildren();
      if (active && request === childrenRequest) options.onChildrenChange(sessions);
    } catch {
      // The child list is optional; retry on the next visible tick.
    }
  };
  const fetchEvents = async (limit: number) => {
    const request = ++statusRequest;
    try {
      const res = await options.fetchEvents(limit);
      if (active && request === statusRequest) options.onStatus(extractResponseCooldownFailure(res));
      return res;
    } catch (err) {
      if (active && request === statusRequest) options.onStatus(parseSessionEventsError(err));
      throw err;
    }
  };
  const controller = createSubagentSessionStreamController({
    deviceId: options.deviceId,
    agentKey: options.agentKey,
    subKey: options.subKey,
    // AgentsView already owns a visibility-gated clock for both children and events.
    pollIntervalMs: 0,
    backfillLimit: BACKFILL_LIMIT,
    fetchEvents,
    onEventsChange: options.onEventsChange,
    subscribe: (accept, state) => options.subscribe(frame => {
      if (!active) return;
      if (frame?.kind === "session_replace" || frame?.kind === "session_cleared") {
        epoch++;
        childrenRequest++;
        options.invalidateRetry();
        options.onChildrenChange([]);
        if (frame.kind === "session_replace") void refreshChildren();
      }
      accept(frame);
    }, state),
    onEventAccepted: () => {
      statusRequest++;
      options.onStatus(null);
    },
  });
  void refreshChildren();
  return {
    isLive: controller.isLive,
    refreshChildren,
    async recover() {
      if (!active || controller.isLive()) return;
      const requestEpoch = epoch;
      const page = await fetchEvents(BACKFILL_LIMIT).catch(() => null);
      if (active && requestEpoch === epoch && page) {
        options.onEventsChange(prev => mergeConvEvents(prev, page.events));
      }
    },
    dispose() {
      active = false;
      controller.dispose();
    },
  };
}
