import type { CollabBotRoutine } from "@herdr-pocket/protocol";
import { SCHEDULE_MINUTE_MS } from "./scheduleNlp.ts";
import { MAX_PROJECT_BOT_BODY_BYTES, type BotCollaborationRuntime } from "./botCollaborationRuntime.ts";

function localDay(routine: CollabBotRoutine, now: number) {
  const formatter = new Intl.DateTimeFormat("en", {
    timeZone: routine.timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit",
    year: "numeric", month: "2-digit", day: "2-digit",
  });
  const { year, month, day, hour, minute } = Object.fromEntries(formatter.formatToParts(now).map(p => [p.type, p.value]));
  return hour + ":" + minute === routine.time ? [year, month, day].join("-") : undefined;
}

/** A scheduled report is an owner-authored, read-only direct request in a dedicated topic.
 * Never impersonate a human in the main timeline, send to a bound terminal or replay missed days. */
export class CollabBotRoutines {
  private timer?: ReturnType<typeof setTimeout>;
  private readonly runtime: BotCollaborationRuntime;
  private readonly now: () => number;
  private closed = false;

  constructor(runtime: BotCollaborationRuntime, now: () => number) {
    this.runtime = runtime;
    this.now = now;
  }

  refresh() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.closed || !this.runtime.store.open) return;
    try { if (!this.runtime.store.archives.scheduled().length) return; }
    catch { /* A temporarily busy store must not prevent the next minute's check. */ }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.closed && this.runtime.store.open) {
        try { this.tick(); }
        catch { /* A claim is never replayed following an uncertain dispatch. */ }
        finally { this.refresh(); }
      }
    }, SCHEDULE_MINUTE_MS - this.now() % SCHEDULE_MINUTE_MS);
    this.timer.unref?.();
  }

  tick() {
    const store = this.runtime.store;
    if (this.closed || !store.open) return 0;
    let count = 0;
    const now = this.now();
    for (const { id, generation, routine } of store.archives.scheduled()) {
      const day = localDay(routine, now);
      if (!day) continue;
      const authorized = () => !this.closed && store.open && store.generation(id) === generation &&
        store.archives.read(id).routines.some(current => current.id === routine.id && current.enabled && current.prompt === routine.prompt);
      try {
        const room = store.atomic(() => {
          if (!authorized() || !store.archives.claim(generation, routine.id, day)) return;
          return store.openDirectRoom(id, MAX_PROJECT_BOT_BODY_BYTES, { name: "每日巡检 · " + routine.time, id: "routine:" + routine.id });
        });
        if (!room) continue;
        this.runtime.postRoomMessage(room.roomId, "定时巡检：" + routine.prompt, "routine:" + day, authorized);
        count++;
      } catch {
        // Claim precedes dispatch. An uncertain submission is never retried, even on clock rollback.
        try {
          if (!authorized()) continue;
          const topic = store.openDirectRoom(id, MAX_PROJECT_BOT_BODY_BYTES, { name: "每日巡检 · " + routine.time, id: "routine:" + routine.id });
          store.appendMessage({ roomId: topic.roomId, role: "system", text: "本次巡检未能启动，请检查预算或稍后手动重试。" });
        } catch { /* Deleted or unavailable topic: never send to a different thread. */ }
      }
    }
    return count;
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
