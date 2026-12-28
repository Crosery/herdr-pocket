import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  ASSISTANT_ATTACHMENT_LIMITS as limits, sniffVerifiedRasterMime, sniffRasterImageDimensions,
  type AssistantItemAttachment, type BotRoomMessage,
} from "@herdr-pocket/protocol";
import { conflict, invalid, missing } from "./botCollaborationProfile.ts";

interface Upload { meta: AssistantItemAttachment; bytes: Buffer }

function validate(raw: unknown): Upload[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > limits.maxImages) invalid("请检查图片数量");
  let total = 0;
  return raw.map(item => {
    if (!item || !limits.allowedImageMimes.includes(item.mime) || typeof item.data !== "string") invalid("不支持的图片格式");
    const header = "data:" + item.mime + ";base64,";
    const data = item.data.startsWith(header) ? item.data.slice(header.length) : item.data;
    const bytes = Buffer.from(data, "base64");
    total += bytes.byteLength;
    if (!bytes.length || bytes.length > limits.maxImageBytes || total > limits.maxTotalBytes) invalid("图片过大");
    if (bytes.toString("base64") !== data || sniffVerifiedRasterMime(bytes) !== item.mime) invalid("请上传有效的图片文件");
    if (typeof item.name !== "string" || item.name.length > limits.maxNameChars || !item.name.trim() ||
        /[\\/:<>\p{Cc}\p{Cf}]|\.\./u.test(item.name)) invalid("无效的图片文件名");
    const size = sniffRasterImageDimensions(bytes, item.mime);
    return { bytes, meta: { id: randomUUID(), kind: "image", mime: item.mime, name: item.name, size: bytes.length, ...size } };
  });
}

/** The image payload lives separately from the paged transcript, never in a task, a
 * provider reference or the main attachment index. A rollback removes bytes and message together. */
export class CollabBotImages {
  private readonly db: DatabaseSync;
  private pending?: { roomId: string; requestId: string; batch: Upload[] };
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  install() {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS bot_direct_images (id TEXT PRIMARY KEY, room_id TEXT NOT NULL, run_id TEXT NOT NULL, " +
      "mime TEXT NOT NULL, payload BLOB NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS bot_direct_images_turn ON bot_direct_images(room_id,run_id);" +
      "CREATE TRIGGER IF NOT EXISTS drop_bot_direct_images AFTER DELETE ON bot_rooms BEGIN " +
      "DELETE FROM bot_direct_images WHERE room_id=OLD.room_id; END;"
    );
  }

  /** Only the authenticated synchronous POST can bind a batch to the next exact user bubble. */
  withUpload<T>(roomId: string, requestId: string, raw: unknown, prior: BotRoomMessage | undefined, post: () => T): T {
    if (this.pending) conflict("已有图片正在提交");
    const batch = validate(raw);
    if (prior) {
      const same = prior.attachments?.length === batch.length && batch.every(({ meta, bytes }, i) => {
        const a = prior.attachments![i]!;
        return a.name === meta.name && a.mime === meta.mime && this.read(roomId, a.id).data === bytes.toString("base64");
      });
      if (!same) conflict("该请求标识已用于其他图片");
    }
    this.pending = { roomId, requestId, batch };
    try { return post(); }
    finally { this.pending = undefined; }
  }

  attach(message: BotRoomMessage): BotRoomMessage {
    const draft = this.pending;
    if (!draft || message.role !== "user" || message.roomId !== draft.roomId || message.requestId !== draft.requestId) return message;
    if (!message.runId || !this.db.isTransaction) conflict("图片未关联到直聊请求");
    const insert = this.db.prepare("INSERT INTO bot_direct_images(id,room_id,run_id,mime,payload) VALUES(?,?,?,?,?)");
    for (const { meta, bytes } of draft.batch) insert.run(meta.id, message.roomId, message.runId, meta.mime, bytes);
    return { ...message, attachments: draft.batch.map(row => row.meta) };
  }

  read(roomId: string, id: string) {
    const row = this.db.prepare("SELECT mime,payload FROM bot_direct_images WHERE room_id=? AND id=?").get(roomId, id);
    if (!row) missing("图片不存在");
    return { mime: String(row.mime), data: Buffer.from(row.payload as Uint8Array).toString("base64") };
  }

  forModel(roomId: string, runId: string) {
    return this.db.prepare("SELECT mime,payload FROM bot_direct_images WHERE room_id=? AND run_id=? ORDER BY rowid")
      .all(roomId, runId).map(row => ({
        type: "image" as const, mimeType: String(row.mime), data: Buffer.from(row.payload as Uint8Array).toString("base64"),
      }));
  }
}
