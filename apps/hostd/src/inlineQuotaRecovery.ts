import { createHash } from "node:crypto";
import { isQuotaOrRateLimitErrorText, parseConvPos, type Agent, type ConvEvent } from "@herdr-pocket/protocol";
import { type HcTerminal } from "./hc.ts";
import { detectScreenInlineError } from "./screenErrorDetector.ts";

/** Local menu commands do not establish a new provider turn. */
export function foregroundEventRole(ev: ConvEvent) {
  if (ev.kind === "system" && (ev.subtype === "error" || ev.subtype === "quota" ||
      ev.subtype === "rate_limit" || isQuotaOrRateLimitErrorText(ev.text))) return "error";
  if (ev.kind === "user_message" &&
      /^\/(?:credits|usage|status|help|model|models|clear|new|reset|login|auth|cost|theme|plan|billing|upgrade)\b/i.test(
        (ev.text ?? "").trim(),
      )) return "local";
  if (ev.kind === "turn_start" || ev.kind === "user_message" || ev.kind === "reasoning" ||
      ev.kind === "tool_call" || ev.kind === "tool_result" ||
      (ev.kind === "assistant_message" && ev.partial === true)) return "work";
  return "other";
}

interface Observation {
  owner: string;
  screen: string;
  /** Start at observation time; the first event must strictly postdate the screen. */
  ts: number;
  pos: number | null;
  phase: "limit" | "started" | "replied" | "succeeded";
  end?: string;
}

function owner(a: Agent, t?: HcTerminal) {
  if (a.source !== "hc" || a.harness !== "codex" || !a.sessionKey || a.isShell || a.exitedToShell ||
      a.dormant || t?.address !== a.localId || t?.state !== "live" || !a.programPid ||
      t.foreground?.pid !== a.programPid || !t.created_ms || t.parent) return;
  return JSON.stringify([a.sessionKey, a.sessionClearedAt, a.programPid, t.created_ms, t.pid]);
}

function idleEpoch(t: HcTerminal) {
  if ((t.status?.state !== "idle" && t.status?.state !== "done") || t.status.kind ||
      (!Number.isSafeInteger(t.turn) && !t.status_ms)) return;
  return JSON.stringify([t.turn, t.status_ms, t.status.state, t.status.msg]);
}

/**
 * An idle prompt is also painted after a real limit. Only a successful *later*
 * turn in the same foreground may retire the identical screen. Never suppress
 * a changed screen, another turn, or a new error (including the same text).
 * Retain neither terminal contents nor message bodies.
 */
export class InlineQuotaRecovery {
  private readonly observations = new Map<string, Observation>();

  pending(key: string) {
    const o = this.observations.get(key);
    return !!o && o.phase !== "succeeded";
  }


  prune(live: ReadonlySet<string>) {
    for (const key of this.observations.keys()) if (!live.has(key)) this.observations.delete(key);
  }

  scan(a: Agent, t: HcTerminal, text: string, harness: string) {
    const error = detectScreenInlineError(text, { harness });
    const instance = error && harness === "codex" && owner(a, t);
    if (!instance) {
      this.observations.delete(a.key);
      return error;
    }
    const screen = createHash("sha256").update(text).digest("base64url");
    const o = this.observations.get(a.key);
    if (o && o.owner === instance && o.screen === screen) {
      if (o.phase !== "succeeded") return error;
      if (o.end && o.end === idleEpoch(t)) return null;
    }
    this.observations.set(a.key, { owner: instance, screen, ts: Date.now(), pos: null, phase: "limit" });
    return error;
  }

  /** True only on the transition to a verified newer completion. */
  observe(a: Agent, t: HcTerminal | undefined, ev: ConvEvent, role: ReturnType<typeof foregroundEventRole>) {
    const o = this.observations.get(a.key);
    if (!o || ev.session !== a.sessionKey) return false;
    if (!t || o.owner !== owner(a, t) || role === "error") {
      this.observations.delete(a.key);
      return false;
    }
    if (role === "local" || ev.kind === "usage" || ev.kind === "system") return false;
    const pos = parseConvPos(ev.pos);
    const ordered = Number.isSafeInteger(ev.ts) && ev.ts <= Date.now() &&
      ev.ts >= o.ts && (o.pos !== null && pos !== null ? pos > o.pos : ev.ts > o.ts);
    if (!ordered || ev.truncated) {
      o.phase = "limit";
      return false;
    }
    o.ts = ev.ts;
    o.pos = pos;
    if ((ev.kind === "user_message" || ev.kind === "turn_start") && !ev.partial) {
      o.phase = "started";
    } else if (ev.kind === "assistant_message" && !ev.partial && ev.text?.trim() &&
        !isQuotaOrRateLimitErrorText(ev.text) && (o.phase === "started" || o.phase === "replied")) {
      o.phase = "replied";
    } else if (ev.kind === "turn_end" && !ev.partial && o.phase === "replied" &&
        (!ev.reason || /^(?:completed|end_turn|task_complete|stop)$/.test(ev.reason))) {
      o.end = idleEpoch(t);
      if (!o.end) { o.phase = "limit"; return false; }
      o.phase = "succeeded";
      return true;
    } else {
      o.phase = role === "work" && (o.phase === "started" || o.phase === "replied") ? "started" : "limit";
    }
    return false;
  }
}
