import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  BOT_DAILY_TIME_RE, BOT_TURN_ERRORS, PROJECT_BOT_LIMITS,
  type CollabBotProfile, type CollabBotProfilePatch, type CollabBotRoutine,
} from "@herdr-pocket/protocol";
import { conflict, invalid, missing, required } from "./botCollaborationProfile.ts";

function note(value: unknown): string {
  if (typeof value !== "string" || value.length > PROJECT_BOT_LIMITS.maxSummaryChars ||
      value.includes("\0") || /[\uD800-\uDFFF]/u.test(value)) invalid("请检查档案内容和长度");
  return value.trim();
}

function routine(value: CollabBotRoutine): CollabBotRoutine {
  if (!value || typeof value.enabled !== "boolean" || typeof value.time !== "string" || !BOT_DAILY_TIME_RE.test(value.time)) {
    invalid("请指定有效的每日巡检时间");
  }
  const timeZone = required(value.timeZone, PROJECT_BOT_LIMITS.maxNameChars);
  try { new Intl.DateTimeFormat("en", { timeZone }); }
  catch { invalid("请选择有效时区"); }
  return {
    id: required(value.id, PROJECT_BOT_LIMITS.maxNameChars), time: value.time, enabled: value.enabled,
    timeZone, prompt: required(value.prompt, PROJECT_BOT_LIMITS.maxSummaryChars),
  };
}

export function changeProfile(current: CollabBotProfile, patch: CollabBotProfilePatch): CollabBotProfile {
  if (current.revision !== patch.revision) conflict("档案已更新，请重新打开后再编辑");
  const next: CollabBotProfile = { ...current, revision: randomUUID() };
  for (const field of ["soul", "memory", "notes"] as const) {
    if (patch[field] === undefined) continue;
    next[field] = note(patch[field]);
    if (field !== "soul" && current[field] && !next[field] && patch.confirmForget !== true) {
      conflict("清空记忆或笔记前请再次确认");
    }
  }
  if (patch.routines !== undefined) {
    if (!Array.isArray(patch.routines) || patch.routines.length > PROJECT_BOT_LIMITS.maxBots) invalid("请检查巡检列表");
    next.routines = patch.routines.map(routine);
    if (new Set(next.routines.map(r => r.id)).size !== next.routines.length) invalid("巡检标识重复");
  }
  return next;
}

/** All mutations belong to the caller's synchronous collaboration transaction.
 * Private fields do not share the project serializer, prompt summaries or group context. */
export class CollabBotArchives {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  install() {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS bot_private_profile (" +
      "generation TEXT PRIMARY KEY, data TEXT NOT NULL, day TEXT, turns INTEGER NOT NULL DEFAULT 0);" +
      "CREATE TABLE IF NOT EXISTS bot_routine_claim (" +
      "generation TEXT NOT NULL, routine_id TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY(generation,routine_id));" +
      "CREATE TRIGGER IF NOT EXISTS bot_private_drop AFTER DELETE ON project_bots BEGIN " +
      "DELETE FROM bot_private_profile WHERE generation=OLD.generation; " +
      "DELETE FROM bot_routine_claim WHERE generation=OLD.generation; END;"
    );
    for (const row of this.db.prepare("SELECT generation FROM project_bots WHERE generation NOT IN (SELECT generation FROM bot_private_profile)").all()) {
      this.init(String(row.generation));
    }
  }

  init(generation: string) {
    const empty: CollabBotProfile = { revision: randomUUID(), soul: "", memory: "", notes: "", routines: [] };
    this.db.prepare("INSERT INTO bot_private_profile(generation,data) VALUES(?,?)").run(generation, JSON.stringify(empty));
  }

  read(id: string): CollabBotProfile {
    const row = this.db.prepare("SELECT p.data FROM bot_private_profile p JOIN project_bots b USING(generation) WHERE b.project_id=?").get(id);
    if (!row) missing("协作助理不存在");
    return JSON.parse(String(row.data));
  }

  edit(id: string, patch: CollabBotProfilePatch): CollabBotProfile {
    const next = changeProfile(this.read(id), patch);
    const generation = String(this.db.prepare("SELECT generation FROM project_bots WHERE project_id=?").get(id)!.generation);
    this.db.prepare("UPDATE bot_private_profile SET data=? WHERE generation=?").run(JSON.stringify(next), generation);
    this.db.prepare("DELETE FROM bot_routine_claim WHERE generation=? AND routine_id NOT IN " +
      "(SELECT json_extract(value,'$.id') FROM json_each(?))").run(generation, JSON.stringify(next.routines));
    return next;
  }

  /** Reserve before dispatch; concurrent writers cannot both consume the last turn.
   * Unlimited periods still accrue usage, so toggling a limit cannot reset the count. */
  reserve(id: string, now: number) {
    const bot = this.db.prepare("SELECT generation,collaboration_json FROM project_bots WHERE project_id=?").get(id);
    if (!bot) missing("协作助理不存在");
    const { enabled, dailyTurnLimit } = JSON.parse(String(bot.collaboration_json));
    if (enabled === false) conflict(BOT_TURN_ERRORS.disabled);
    const day = new Date(now).toISOString().split("T")[0]!;
    const count = this.db.prepare("UPDATE bot_private_profile SET turns=CASE WHEN day=? THEN turns+1 ELSE 1 END, day=? " +
      "WHERE generation=? AND (day IS NOT ? OR ?=0 OR turns<?)").run(day, day, bot.generation!, day, dailyTurnLimit ?? 0, dailyTurnLimit ?? 0);
    if (!count.changes) conflict(BOT_TURN_ERRORS.budget);
  }

  scheduled() {
    return this.db.prepare("SELECT b.project_id, b.generation, r.value FROM project_bots b JOIN bot_private_profile p USING(generation), " +
      "json_each(p.data, '$.routines') r WHERE json_extract(r.value,'$.enabled')=1 AND " +
      "COALESCE(json_extract(b.collaboration_json,'$.enabled'),1)<>0").all()
      .map(row => ({ id: String(row.project_id), generation: String(row.generation), routine: JSON.parse(String(row.value)) as CollabBotRoutine }));
  }

  claim(generation: string, routineId: string, day: string) {
    return !!this.db.prepare("INSERT INTO bot_routine_claim(generation,routine_id,day) VALUES (?,?,?) " +
      "ON CONFLICT(generation,routine_id) DO UPDATE SET day=excluded.day WHERE day<excluded.day")
      .run(generation, routineId, day).changes;
  }
}
