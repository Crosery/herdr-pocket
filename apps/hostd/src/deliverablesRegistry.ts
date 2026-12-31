/**
 * Hostd session-scoped deliverables registry, symlink-safe path guard,
 * lightweight event injector, and direct HTTP static reader delegation.
 *
 * Security model:
 * - Every file/photo deliverable is canonicalized via `fs.realpath` and checked
 *   against protocol sensitive-path rules + hostd credential/config roots BOTH
 *   at registration time and again at read time (defending against symlink escape
 *   and TOCTOU symlink swaps).
 * - Whitelist access is strictly scoped by `(sessionKey, opaqueToken)`:
 *   arbitrary file reads and cross-session token reuse are unconditionally refused.
 * - Session events store ONLY compact metadata (never raw file bytes or base64).
 */

import { realpathSync } from "node:fs";
import { mkdir, open, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import {
  CHAT_DELIVERABLE_LIMITS,
  CHAT_DELIVERABLE_SCHEMA_VERSION,
  buildChatDeliverableConvEvent,
  checkSensitiveDeliverablePath,
  clampWidgetHeightPx,
  inferDeliverableMime,
  isDeliverableWhitelisted,
  isValidDeliverableToken,
  sanitizeDeliverableDisplayPath,
  validateChatDeliverableItem,
  type ChatDeliverableCardItem,
  type ChatDeliverableFileItem,
  type ChatDeliverableItem,
  type ChatDeliverablePhotoItem,
  type ConvEvent,
} from "@herdr-pocket/protocol";
import {
  handleDeliverableHttpRequest,
  parseRasterImageDimensions,
  type VerifiedDeliverableAsset,
} from "./deliverablesHttp.ts";
import { isPrivateAgentCredentialsPath } from "./files.ts";
import type { EventsPageResult } from "./unifloEventsResilience.ts";

export { parseRasterImageDimensions } from "./deliverablesHttp.ts";

export type DeliverableErrorCode = "bad_request" | "forbidden" | "not_found" | "too_large";

export class DeliverableError extends Error {
  readonly code: DeliverableErrorCode;
  readonly reason?: string;
  constructor(code: DeliverableErrorCode, message: string, reason?: string) {
    super(message);
    this.name = "DeliverableError";
    this.code = code;
    this.reason = reason;
  }
}

interface StoredDeliverableRecord {
  readonly item: ChatDeliverableItem;
  readonly realPath?: string;
  readonly registeredAt: number;
}

export interface DeliverablesRegistryOptions {
  readonly homeDir?: string;
  readonly excludeRoots?: readonly string[];
  readonly maxSessionDeliverables?: number;
  readonly maxGlobalDeliverables?: number;
}

export interface RegisterFileParams {
  readonly sessionKey: string;
  readonly path: string;
  readonly cwd?: string;
  readonly title?: string;
  readonly now?: number;
}

export interface RegisterPhotoParams {
  readonly sessionKey: string;
  readonly path: string;
  readonly cwd?: string;
  readonly caption?: string;
  readonly alt?: string;
  readonly now?: number;
}

export interface RegisterCardParams {
  readonly sessionKey: string;
  readonly title: string;
  readonly html?: string;
  readonly htmlFile?: string;
  readonly cwd?: string;
  readonly heightHintPx?: number;
  readonly allowPromptBridge?: boolean;
  readonly summary?: string;
  readonly now?: number;
}

export interface DeliverableControlRequest {
  readonly action: string;
  readonly sessionKey?: string;
  readonly path?: string;
  readonly title?: string;
  readonly caption?: string;
  readonly alt?: string;
  readonly html?: string;
  readonly htmlFile?: string;
  readonly cwd?: string;
  readonly heightHintPx?: number;
  readonly allowPromptBridge?: boolean;
  readonly summary?: string;
}

const IMAGE_HEADER_PROBE_BYTES = 64 * 1024;

function isInsideRoot(target: string, root: string): boolean {
  const normRoot = root.endsWith(sep) ? root.slice(0, -1) : root;
  return target === normRoot || target.startsWith(`${normRoot}${sep}`);
}

export class DeliverablesRegistry {
  private readonly recordsByToken = new Map<string, StoredDeliverableRecord>();
  private readonly tokensBySession = new Map<string, string[]>();
  private readonly homeDir: string;
  private readonly excludeRoots: string[];
  private readonly maxSessionDeliverables: number;
  private readonly maxGlobalDeliverables: number;
  private persistPath?: string;
  private writing?: Promise<void>;
  private dirty = false;

  constructor(opts: DeliverablesRegistryOptions = {}) {
    this.homeDir = opts.homeDir ?? homedir();
    const roots = new Set<string>();
    for (const r of opts.excludeRoots ?? []) {
      const abs = resolve(r);
      roots.add(abs);
      try {
        roots.add(realpathSync(abs));
      } catch {
        /* Root may not exist yet; resolved dynamically on read/register too. */
      }
    }
    this.excludeRoots = [...roots];
    this.maxSessionDeliverables = Math.max(1, opts.maxSessionDeliverables ?? CHAT_DELIVERABLE_LIMITS.maxSessionDeliverables);
    this.maxGlobalDeliverables = Math.max(this.maxSessionDeliverables, opts.maxGlobalDeliverables ?? CHAT_DELIVERABLE_LIMITS.maxGlobalDeliverables);
  }

  private async isExcludedRootPath(realTarget: string): Promise<boolean> {
    for (const root of this.excludeRoots) {
      if (isInsideRoot(realTarget, root)) return true;
      const realRoot = await realpath(root).catch(() => null);
      if (realRoot && isInsideRoot(realTarget, realRoot)) return true;
    }
    return false;
  }

  async load(path: string): Promise<void> {
    this.persistPath = path;
    try {
      const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
      if (!Array.isArray(raw)) return;
      for (const entry of raw.slice(-this.maxGlobalDeliverables)) {
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as Partial<StoredDeliverableRecord>;
        const item = validateChatDeliverableItem(rec.item);
        if (!item) continue;
        const realPath = typeof rec.realPath === "string" && rec.realPath.trim() ? rec.realPath : undefined;
        if (realPath && !checkSensitiveDeliverablePath(realPath).ok) continue;
        this.insertRecord({
          item,
          ...(realPath ? { realPath } : {}),
          registeredAt: typeof rec.registeredAt === "number" && Number.isFinite(rec.registeredAt) ? rec.registeredAt : item.createdAt,
        });
      }
    } catch {
      /* Missing or unreadable state starts clean without granting whitelist access. */
    }
  }

  flush(): Promise<void> | undefined {
    return this.writing;
  }

  private save(): void {
    const path = this.persistPath;
    if (!path) return;
    this.dirty = true;
    if (this.writing) return;
    this.writing = (async () => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      while (this.dirty) {
        this.dirty = false;
        const snapshot = [...this.recordsByToken.values()].slice(-this.maxGlobalDeliverables);
        const tmp = `${path}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(snapshot), { mode: 0o600 });
        await rename(tmp, path);
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.writing = undefined;
      });
  }

  private insertRecord(record: StoredDeliverableRecord): void {
    const { token, sessionKey } = record.item;
    this.recordsByToken.set(token, record);
    let sessionList = this.tokensBySession.get(sessionKey);
    if (!sessionList) {
      sessionList = [];
      this.tokensBySession.set(sessionKey, sessionList);
    }
    sessionList.push(token);
    while (sessionList.length > this.maxSessionDeliverables) {
      const evicted = sessionList.shift();
      if (evicted) this.recordsByToken.delete(evicted);
    }
    while (this.recordsByToken.size > this.maxGlobalDeliverables) {
      const oldest = this.recordsByToken.keys().next().value;
      if (!oldest) break;
      const rec = this.recordsByToken.get(oldest);
      this.recordsByToken.delete(oldest);
      if (rec) {
        const list = this.tokensBySession.get(rec.item.sessionKey);
        if (list) {
          const idx = list.indexOf(oldest);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.tokensBySession.delete(rec.item.sessionKey);
        }
      }
    }
  }

  private expandUserPath(rawPath: string, cwd?: string): string {
    const trimmed = rawPath.trim();
    if (trimmed === "~") return this.homeDir;
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
      return resolve(this.homeDir, trimmed.slice(2));
    }
    return isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd || process.cwd(), trimmed);
  }

  private async resolveSafeDiskFile(
    rawPath: string,
    cwd: string | undefined,
    maxBytes: number,
  ): Promise<{ realPath: string; sizeBytes: number; displayPath: string; fileName: string }> {
    const rawCheck = checkSensitiveDeliverablePath(rawPath);
    if (!rawCheck.ok) {
      throw new DeliverableError(
        rawCheck.reason === "empty_path" ? "bad_request" : "forbidden",
        `拒绝交付敏感或非法路径（规则：${rawCheck.matchedRule}）`,
        rawCheck.reason,
      );
    }

    const candidate = this.expandUserPath(rawPath, cwd);
    const candCheck = checkSensitiveDeliverablePath(candidate);
    if (!candCheck.ok) {
      throw new DeliverableError("forbidden", `拒绝交付敏感路径（规则：${candCheck.matchedRule}）`, candCheck.reason);
    }

    let real: string;
    try {
      real = await realpath(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new DeliverableError("not_found", `文件不存在：${sanitizeDeliverableDisplayPath(rawPath, { cwd, homeDir: this.homeDir })}`);
      }
      throw new DeliverableError("forbidden", `无法访问目标路径：${(err as Error).message}`);
    }

    // Re-check canonical realpath to block symlink escapes into sensitive locations.
    const realCheck = checkSensitiveDeliverablePath(real);
    if (!realCheck.ok) {
      throw new DeliverableError("forbidden", `拒绝交付敏感目标（符号链接命中规则：${realCheck.matchedRule}）`, realCheck.reason);
    }

    if (isPrivateAgentCredentialsPath(real) || (await this.isExcludedRootPath(real))) {
      throw new DeliverableError("forbidden", "拒绝交付宿主凭据或受保护目录中的文件", "sensitive_directory");
    }

    const st = await stat(real);
    if (!st.isFile()) {
      throw new DeliverableError("bad_request", "仅支持交付普通文件，不支持目录或特殊设备");
    }
    if (st.size > maxBytes) {
      throw new DeliverableError("too_large", `文件体积超限（${st.size} > ${maxBytes} 字节）`);
    }

    const canonicalCwd = cwd ? await realpath(cwd).catch(() => cwd) : undefined;
    const canonicalHome = await realpath(this.homeDir).catch(() => this.homeDir);
    const displayPath = sanitizeDeliverableDisplayPath(real, { cwd: canonicalCwd, homeDir: canonicalHome });
    return { realPath: real, sizeBytes: st.size, displayPath, fileName: basename(real) };
  }

  async registerFile(params: RegisterFileParams): Promise<{
    readonly item: ChatDeliverableFileItem;
    readonly event: Extract<ConvEvent, { kind: "system" }>;
  }> {
    const sessionKey = params.sessionKey.trim();
    if (!sessionKey) throw new DeliverableError("bad_request", "缺少当前会话标识（sessionKey）");
    const resolved = await this.resolveSafeDiskFile(params.path, params.cwd, CHAT_DELIVERABLE_LIMITS.maxFileSizeBytes);
    const mime = inferDeliverableMime(resolved.fileName, "file");
    const now = params.now ?? Date.now();
    const title = params.title?.trim().slice(0, CHAT_DELIVERABLE_LIMITS.maxTitleChars) || undefined;
    const item: ChatDeliverableFileItem = {
      kind: "file",
      id: randomUUID(),
      version: CHAT_DELIVERABLE_SCHEMA_VERSION,
      sessionKey,
      createdAt: now,
      token: randomBytes(CHAT_DELIVERABLE_LIMITS.tokenBytes).toString("base64url"),
      path: resolved.displayPath,
      fileName: resolved.fileName,
      mime,
      sizeBytes: resolved.sizeBytes,
      ...(title ? { title } : {}),
    };
    this.insertRecord({ item, realPath: resolved.realPath, registeredAt: now });
    this.save();
    return { item, event: buildChatDeliverableConvEvent(item) };
  }

  async registerPhoto(params: RegisterPhotoParams): Promise<{
    readonly item: ChatDeliverablePhotoItem;
    readonly event: Extract<ConvEvent, { kind: "system" }>;
  }> {
    const sessionKey = params.sessionKey.trim();
    if (!sessionKey) throw new DeliverableError("bad_request", "缺少当前会话标识（sessionKey）");
    const resolved = await this.resolveSafeDiskFile(params.path, params.cwd, CHAT_DELIVERABLE_LIMITS.maxFileSizeBytes);
    const mime = inferDeliverableMime(resolved.fileName, "photo");
    if (!mime.startsWith("image/")) {
      throw new DeliverableError("bad_request", `图片交付仅支持常见图片格式，当前文件不支持：${resolved.fileName}`);
    }

    let dims: { width: number; height: number } | null = null;
    if (resolved.sizeBytes > 0 && mime !== "image/svg+xml") {
      const fh = await open(resolved.realPath, "r");
      try {
        const probeLen = Math.min(resolved.sizeBytes, IMAGE_HEADER_PROBE_BYTES);
        const buf = Buffer.alloc(probeLen);
        const { bytesRead } = await fh.read(buf, 0, probeLen, 0);
        dims = parseRasterImageDimensions(buf.subarray(0, bytesRead));
      } finally {
        await fh.close();
      }
    }

    const now = params.now ?? Date.now();
    const caption = params.caption?.trim().slice(0, CHAT_DELIVERABLE_LIMITS.maxCaptionChars) || undefined;
    const alt = params.alt?.trim().slice(0, CHAT_DELIVERABLE_LIMITS.maxCaptionChars) || undefined;
    const item: ChatDeliverablePhotoItem = {
      kind: "photo",
      id: randomUUID(),
      version: CHAT_DELIVERABLE_SCHEMA_VERSION,
      sessionKey,
      createdAt: now,
      token: randomBytes(CHAT_DELIVERABLE_LIMITS.tokenBytes).toString("base64url"),
      path: resolved.displayPath,
      fileName: resolved.fileName,
      mime,
      sizeBytes: resolved.sizeBytes,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
      ...(caption ? { caption } : {}),
      ...(alt ? { alt } : {}),
    };
    this.insertRecord({ item, realPath: resolved.realPath, registeredAt: now });
    this.save();
    return { item, event: buildChatDeliverableConvEvent(item) };
  }

  async registerCard(params: RegisterCardParams): Promise<{
    readonly item: ChatDeliverableCardItem;
    readonly event: Extract<ConvEvent, { kind: "system" }>;
  }> {
    const sessionKey = params.sessionKey.trim();
    if (!sessionKey) throw new DeliverableError("bad_request", "缺少当前会话标识（sessionKey）");
    const title = params.title?.trim().slice(0, CHAT_DELIVERABLE_LIMITS.maxTitleChars) ?? "";
    if (!title) throw new DeliverableError("bad_request", "交互微组件必须提供非空 --title");

    let html = params.html ?? "";
    let sourcePath: string | undefined;
    if (params.htmlFile) {
      const resolved = await this.resolveSafeDiskFile(params.htmlFile, params.cwd, CHAT_DELIVERABLE_LIMITS.maxCardHtmlBytes);
      html = await readFile(resolved.realPath, "utf8");
      sourcePath = resolved.displayPath;
    }

    const byteLen = Buffer.byteLength(html, "utf8");
    if (!html.trim()) throw new DeliverableError("bad_request", "交互微组件 HTML/SVG 内容不能为空");
    if (byteLen > CHAT_DELIVERABLE_LIMITS.maxCardHtmlBytes) {
      throw new DeliverableError("too_large", `微组件 HTML 体积超限（${byteLen} > ${CHAT_DELIVERABLE_LIMITS.maxCardHtmlBytes} 字节）`);
    }

    const now = params.now ?? Date.now();
    const summary = params.summary?.trim().slice(0, CHAT_DELIVERABLE_LIMITS.maxCaptionChars) || undefined;
    const heightHintPx = params.heightHintPx !== undefined ? clampWidgetHeightPx(params.heightHintPx) : undefined;
    const item: ChatDeliverableCardItem = {
      kind: "card",
      id: randomUUID(),
      version: CHAT_DELIVERABLE_SCHEMA_VERSION,
      sessionKey,
      createdAt: now,
      token: randomBytes(CHAT_DELIVERABLE_LIMITS.tokenBytes).toString("base64url"),
      title,
      html,
      ...(heightHintPx !== undefined ? { heightHintPx } : {}),
      allowPromptBridge: params.allowPromptBridge !== false,
      ...(summary ? { summary } : {}),
      ...(sourcePath ? { sourcePath } : {}),
    };
    this.insertRecord({ item, registeredAt: now });
    this.save();
    return { item, event: buildChatDeliverableConvEvent(item) };
  }

  listSessionDeliverables(sessionKey: string): ChatDeliverableItem[] {
    const tokens = this.tokensBySession.get(sessionKey);
    if (!tokens || tokens.length === 0) return [];
    const out: ChatDeliverableItem[] = [];
    for (const token of tokens) {
      const rec = this.recordsByToken.get(token);
      if (rec) out.push(rec.item);
    }
    return out;
  }

  getSessionEvents(sessionKey: string): Extract<ConvEvent, { kind: "system" }>[] {
    return this.listSessionDeliverables(sessionKey).map((item) => buildChatDeliverableConvEvent(item));
  }

  /** Merges registered lightweight deliverable events into a session page without duplicating IDs. */
  mergeIntoPage(sessionKey: string, page: EventsPageResult, opts?: { readonly before?: string }): EventsPageResult {
    const extra = this.getSessionEvents(sessionKey);
    if (extra.length === 0) return page;
    const existingIds = new Set(page.events.map((e) => e.id));
    let filtered = extra.filter((e) => !existingIds.has(e.id));
    if (opts?.before && page.events.length > 0) {
      const maxTs = page.events.reduce((m, e) => Math.max(m, e.ts), 0);
      const minTs = page.events.reduce((m, e) => Math.min(m, e.ts), Number.MAX_SAFE_INTEGER);
      filtered = filtered.filter((e) => e.ts >= minTs && e.ts <= maxTs);
    }
    if (filtered.length === 0) return page;
    return { ...page, events: [...page.events, ...filtered].sort((a, b) => a.ts - b.ts) };
  }

  /**
   * Verifies session-level whitelist membership and performs a fresh read-time `realpath` check
   * (protecting against post-registration symlink swaps and arbitrary path reads).
   */
  async verifyWhitelistedRead(params: { readonly sessionKey: string; readonly token: string }): Promise<VerifiedDeliverableAsset> {
    if (!params.sessionKey.trim() || !isValidDeliverableToken(params.token)) {
      throw new DeliverableError("forbidden", "缺少或无效的会话交付令牌");
    }
    const rec = this.recordsByToken.get(params.token);
    if (
      !rec ||
      !rec.realPath ||
      rec.item.kind === "card" ||
      !isDeliverableWhitelisted({ sessionKey: rec.item.sessionKey, token: rec.item.token, realPath: rec.realPath }, params)
    ) {
      throw new DeliverableError("forbidden", "文件不在当前会话交付白名单内，拒绝读取");
    }

    let currentReal: string;
    try {
      currentReal = await realpath(rec.realPath);
    } catch {
      throw new DeliverableError("not_found", "已交付文件已移动或删除");
    }

    if (
      currentReal !== rec.realPath ||
      !checkSensitiveDeliverablePath(currentReal).ok ||
      isPrivateAgentCredentialsPath(currentReal) ||
      (await this.isExcludedRootPath(currentReal))
    ) {
      throw new DeliverableError("forbidden", "目标路径安全校验未通过，拒绝读取");
    }

    const st = await stat(currentReal);
    if (!st.isFile() || st.size > CHAT_DELIVERABLE_LIMITS.maxFileSizeBytes) {
      throw new DeliverableError("forbidden", "目标文件状态异常，拒绝读取");
    }
    return { realPath: currentReal, item: rec.item, sizeBytes: st.size, mime: rec.item.mime };
  }

  /** Reads bytes of a whitelisted file/photo deliverable for RPC or test callers. */
  async readWhitelistedFile(params: {
    readonly sessionKey: string;
    readonly token: string;
    readonly maxBytes?: number;
  }): Promise<{
    readonly item: ChatDeliverableFileItem | ChatDeliverablePhotoItem;
    readonly mime: string;
    readonly sizeBytes: number;
    readonly bytes: Buffer;
  }> {
    const asset = await this.verifyWhitelistedRead(params);
    const limit = Math.min(params.maxBytes ?? CHAT_DELIVERABLE_LIMITS.maxFileSizeBytes, CHAT_DELIVERABLE_LIMITS.maxFileSizeBytes);
    if (asset.sizeBytes > limit) {
      throw new DeliverableError("too_large", `读取超出单次上限（${asset.sizeBytes} > ${limit} 字节）`);
    }
    const bytes = await readFile(asset.realPath);
    return { item: asset.item, mime: asset.mime, sizeBytes: asset.sizeBytes, bytes };
  }

  /** Handles direct hostd HTTP static reads at `/v1/deliverables/file/<token>?session=<sessionKey>`. */
  handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    return handleDeliverableHttpRequest(req, res, (params) => this.verifyWhitelistedRead(params));
  }

  /** Control-socket entrypoint invoked by `hrp deliver file|photo|card|list`. */
  async handleControl(
    req: DeliverableControlRequest,
    resolveBound: () => Promise<{ sessionKey: string; cwd?: string }>,
  ): Promise<{
    readonly sessionKey: string;
    readonly item?: ChatDeliverableItem;
    readonly items?: readonly ChatDeliverableItem[];
    readonly event?: Extract<ConvEvent, { kind: "system" }>;
  }> {
    const bound = req.sessionKey?.trim() ? { sessionKey: req.sessionKey.trim(), cwd: req.cwd } : await resolveBound();
    const cwd = req.cwd ?? bound.cwd;

    switch (req.action) {
      case "file": {
        if (!req.path) throw new DeliverableError("bad_request", "缺少文件路径参数 <path>");
        const res = await this.registerFile({ sessionKey: bound.sessionKey, path: req.path, cwd, title: req.title });
        return { sessionKey: bound.sessionKey, item: res.item, event: res.event };
      }
      case "photo": {
        if (!req.path) throw new DeliverableError("bad_request", "缺少图片路径参数 <path>");
        const res = await this.registerPhoto({ sessionKey: bound.sessionKey, path: req.path, cwd, caption: req.caption, alt: req.alt });
        return { sessionKey: bound.sessionKey, item: res.item, event: res.event };
      }
      case "card": {
        if (!req.title) throw new DeliverableError("bad_request", "缺少微组件标题参数 --title");
        const res = await this.registerCard({
          sessionKey: bound.sessionKey,
          title: req.title,
          html: req.html,
          htmlFile: req.htmlFile,
          cwd,
          heightHintPx: req.heightHintPx,
          allowPromptBridge: req.allowPromptBridge,
          summary: req.summary,
        });
        return { sessionKey: bound.sessionKey, item: res.item, event: res.event };
      }
      case "list":
        return { sessionKey: bound.sessionKey, items: this.listSessionDeliverables(bound.sessionKey) };
      default:
        throw new DeliverableError("bad_request", `未知的 deliver 子命令：${req.action}`);
    }
  }
}
