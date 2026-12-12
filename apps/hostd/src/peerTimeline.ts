import { parseConvPos } from "@herdr-pocket/protocol";
import { createHash } from "node:crypto";
import { readFile, rename, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { ConvEvent, PeerAgentRef, PeerDelivery } from "@herdr-pocket/protocol";

export function peerEnvelope(id: string, from: string, text: string) {
  return JSON.stringify({ type: "peer_message", id, from, text, replyVia: "hrp agents reply <id> <text>" });
}
interface Delivery {
  peer: PeerDelivery;
  recipient: PeerAgentRef;
  digest: string;
  event?: string;
  baselinePos?: number;
  baselineEventId?: string;
}
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const LIMIT = 512;
/** Keep delivery provenance after a receipt has been consumed. No prompt bodies on disk. */
export class PeerTimeline {
  private deliveries = new Map<string, Delivery>();
  private path?: string;
  private writing?: Promise<void>;
  private dirty = false;
  async load(path: string) {
    this.path = path;
    try {
      const rows: Delivery[] = JSON.parse(await readFile(path, "utf8"));
      for (const row of rows.slice(-LIMIT))
        if (row.peer?.id && row.recipient?.agent && row.digest && row.event) this.deliveries.set(row.peer.id, row);
    } catch {
      /* Missing or unreadable history is never evidence of delivery. */
    }
  }
  private save() {
    const path = this.path;
    if (!path) return;
    this.dirty = true;
    if (this.writing) return;
    this.writing = (async () => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      while (this.dirty) {
        this.dirty = false;
        const bound = [...this.deliveries.values()].filter((row) => row.event);
        const tmp = `${path}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(bound), { mode: 0o600 });
        await rename(tmp, path);
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.writing = undefined;
      });
  }
  flush() {
    return this.writing;
  }
  record(
    peer: PeerDelivery,
    recipient: PeerAgentRef,
    envelope: string,
    watermark?: { baselinePos?: number; baselineEventId?: string } | null,
  ) {
    if (this.deliveries.has(peer.id)) throw Error("duplicate peer delivery");
    if (this.deliveries.size >= LIMIT) this.deliveries.delete(this.deliveries.keys().next().value!);
    this.deliveries.set(peer.id, { peer, recipient, digest: digest(envelope), ...watermark });
  }
  forget(id: string) {
    this.deliveries.delete(id);
  }
  project(e: ConvEvent, owner?: PeerAgentRef): ConvEvent {
    if (e.kind === "system" && e.peer) {
      const { peer, ...plain } = e;
      return plain;
    }
    if (
      e.kind !== "user_message" ||
      e.partial ||
      e.synthetic ||
      !e.id ||
      !e.session ||
      !e.text.startsWith('{"type":"peer_message","id":"')
    )
      return e;
    let raw;
    try {
      raw = JSON.parse(e.text);
    } catch {
      return e;
    }
    const row = this.deliveries.get(raw.id);
    if (
      !row ||
      (owner && owner.agent !== row.recipient.agent) ||
      (row.event && e.id !== row.event) ||
      row.peer.sender.agent !== raw.from ||
      typeof raw.text !== "string" ||
      digest(e.text) !== row.digest
    )
      return e;
    const target = row.recipient;
    if (
      target.sessionKey
        ? target.sessionKey !== e.session
        : !owner ||
          owner.sessionKey !== e.session ||
          !target.programPid ||
          owner.programPid !== target.programPid ||
          owner.sessionClearedAt !== target.sessionClearedAt
    )
      return e;
    if (!row.event) {
      if (!owner || e.id === row.baselineEventId) return e;
      if (row.baselinePos !== undefined && (parseConvPos(e.pos) ?? -1) <= row.baselinePos) return e;
      row.event = e.id;
      row.recipient = { ...target, sessionKey: e.session };
      this.save();
    }
    return {
      kind: "system",
      subtype: "peer",
      peer: row.peer,
      summary: row.peer.alias,
      text: raw.text,
      id: e.id,
      session: e.session,
      ts: e.ts,
      pos: e.pos,
    };
  }
}
