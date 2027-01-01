/** Shared by relay persistence and assistant configuration. No settings or plugin dependencies. */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

export interface Sealed {
  iv: string;
  tag: string;
  data: string;
}

/** AES-256-GCM with a key in a file of its own (created on first use, owner-only). */
export class Sealer {
  private readonly key: Buffer;

  /** `path` null: the key lives in memory only (an in-memory database). */
  constructor(path: string | null) {
    if (!path) {
      this.key = randomBytes(32);
      return;
    }
    try {
      this.key = Buffer.from(readFileSync(path, "utf8").trim(), "base64");
      if (this.key.length !== 32) throw new Error(`${path} does not hold a 32-byte key`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      this.key = randomBytes(32);
      writeFileSync(path, `${this.key.toString("base64")}\n`, { mode: 0o600, flag: "wx" });
    }
  }

  seal(plain: string): Sealed {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
  }

  hmacSha256(data: string): string {
    return createHmac("sha256", this.key).update(data, "utf8").digest("base64url");
  }

  /** Undefined when it cannot be opened (another key file, a damaged value). */
  open(s: Sealed | undefined): string | undefined {
    if (!s) return undefined;
    try {
      const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(s.iv, "base64"));
      d.setAuthTag(Buffer.from(s.tag, "base64"));
      return Buffer.concat([d.update(Buffer.from(s.data, "base64")), d.final()]).toString("utf8");
    } catch {
      return undefined;
    }
  }
}
