/**
 * Feishu Inbound Rich/Media Content Parser & Persistent Scoped Recall Tombstone Helpers.
 *
 * Single source of truth for:
 * 1. Parsing Feishu `text`, `post` (preserving link labels + real URLs without auto-fetching),
 *    `image`, `file`, `interactive` cards, and other non-text payloads into visible Social Phone
 *    inbox entries + honest model context (never hiding media or fabricating reads).
 * 2. Decoding `im.message.recalled_v1` events and persisting strictly scoped recall tombstones
 *    `(channel, bindingId/connectorId, roomId, externalMessageId)` with atomic message redaction,
 *    thread snippet recomputation, and pending-approval invalidation across restarts.
 */
import type { SocialPhoneMessageAttachment } from "@herdr-pocket/protocol";
export {
  SOCIAL_PHONE_RECALLED_APPROVAL_BY,
  SOCIAL_PHONE_RECALLED_APPROVAL_REASON,
  SOCIAL_PHONE_RECALLED_PLACEHOLDER,
  SOCIAL_PHONE_RECALLED_STATUS_TAG,
  SOCIAL_PHONE_RECALL_SCHEMA_DDL,
  applyMessageRecallInTx,
  buildSocialPhoneRecallScopeKey,
  checkApprovalRecalledInTx,
  decodeFeishuRecalledEvent,
  insertRecalledPlaceholderInTx,
  isRecallTombstoneInTx,
  type DecodedFeishuRecalledEvent,
  type SocialPhoneRecallScope,
} from "./feishuRecallLedger.ts";

const MAX_EXTRACTED_TEXT_CHARS = 4_000;
const MAX_CARD_WALK_DEPTH = 8;

export interface FeishuExtractedLink {
  text?: string;
  href: string;
}

export interface FeishuRawMention {
  key?: string;
  name?: string;
  open_id?: string;
  id?: { open_id?: string; user_id?: string; union_id?: string };
}

export interface ParsedFeishuInboundContent {
  /** Cleaned readable text for `text` and text-bearing `post` messages, or `null` for pure non-text payloads. */
  text: string | null;
  /** Visible inbox text for Social Phone (`""` only when payload is completely empty/unusable). */
  displayText: string;
  /** Honest text handed to the assistant model (separates readable text vs unread attachments/cards). */
  modelText: string;
  /** Structured media/file attachments preserved with keys & names (never auto-downloaded here). */
  attachments: SocialPhoneMessageAttachment[];
  /** Normalized Feishu message type. */
  messageType: string;
  /** True only when `mentions` (or rich-text `post` `at` tags) explicitly include `botOpenId`. */
  mentionedBot: boolean;
  /** Structured open_id / user_id mention targets extracted from `mentions` and `post` `at` tags (never guessed by name). */
  mentionedOpenIds: string[];
  /** True when the message contains unreadable media/files not directly inspected by the model. */
  hasUnreadAttachment: boolean;
  /** True when the message contains non-mention readable content (false for pure `@` mentions with no body). */
  hasProseContent: boolean;
  /** Extracted link labels + URLs preserved verbatim (never auto-visited). */
  links: FeishuExtractedLink[];
}

const RAW_FEISHU_ID_RE = /^(?:ou|on|cli|oc)_[a-z0-9_-]+$/i;
const RAW_MENTION_KEY_RE = /^@_user_\d+$/i;

function cleanStr(value: unknown, maxLen = 1024): string {
  return typeof value === "string" ? value.trim().slice(0, maxLen) : "";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeTextLines(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, MAX_EXTRACTED_TEXT_CHARS);
}

function sanitizeMentionDisplayName(rawName: unknown): string {
  if (typeof rawName !== "string") return "";
  const stripped = rawName
    .replace(/<[^>]*>/g, " ")
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ")
    .replace(/^@+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64);
  if (!stripped || RAW_FEISHU_ID_RE.test(stripped) || RAW_MENTION_KEY_RE.test(stripped)) return "";
  return stripped;
}

interface MentionResolutionTable {
  keyReplacements: Map<string, string>;
  byKeyOrId: Map<string, { openId: string; isSelf: boolean; label: string }>;
  allKeys: string[];
}

function buildMentionResolutionTable(
  botOpenId: string | undefined,
  mentions?: readonly FeishuRawMention[],
  extraAtNames?: readonly { idOrKey: string; userName?: string }[],
): MentionResolutionTable {
  const selfId = cleanStr(botOpenId, 128);
  const keyReplacements = new Map<string, string>();
  const byKeyOrId = new Map<string, { openId: string; isSelf: boolean; label: string }>();
  const allKeys = new Set<string>();
  const entries: Array<{ key: string; openId: string; isSelf: boolean; baseName: string }> = [];

  if (Array.isArray(mentions)) {
    for (const m of mentions) {
      const key = cleanStr(m?.key, 64);
      const oid = cleanStr(m?.id?.open_id ?? m?.open_id, 128);
      if (key) allKeys.add(key);
      const isAll = key.toLowerCase() === "@_all" || oid.toLowerCase() === "all";
      const isSelf = Boolean(!isAll && selfId && oid && oid === selfId);
      const baseName = isAll ? (sanitizeMentionDisplayName(m?.name) || "所有人") : sanitizeMentionDisplayName(m?.name);
      entries.push({ key, openId: oid, isSelf, baseName });
    }
  }
  if (Array.isArray(extraAtNames)) {
    for (const seg of extraAtNames) {
      const idOrKey = cleanStr(seg.idOrKey, 128);
      if (!idOrKey) continue;
      if (entries.some((e) => (e.key && e.key === idOrKey) || (e.openId && e.openId === idOrKey))) continue;
      const isAll = idOrKey.toLowerCase() === "all" || idOrKey.toLowerCase() === "@_all";
      const oid = idOrKey.startsWith("@_") ? "" : idOrKey;
      const isSelf = Boolean(!isAll && selfId && oid && oid === selfId);
      const baseName = isAll ? (sanitizeMentionDisplayName(seg.userName) || "所有人") : sanitizeMentionDisplayName(seg.userName);
      entries.push({ key: idOrKey.startsWith("@_") ? idOrKey : "", openId: oid, isSelf, baseName });
    }
  }

  // Disambiguate distinct non-self open_ids that share an identical display name without ever leaking open_id.
  const nameToDistinctIds = new Map<string, string[]>();
  for (const e of entries) {
    if (e.isSelf || !e.baseName) continue;
    const identity = e.openId || e.key || e.baseName;
    const list = nameToDistinctIds.get(e.baseName) ?? [];
    if (!list.includes(identity)) list.push(identity);
    nameToDistinctIds.set(e.baseName, list);
  }

  for (const e of entries) {
    let label = "";
    if (!e.isSelf && e.baseName) {
      const identity = e.openId || e.key || e.baseName;
      const siblings = nameToDistinctIds.get(e.baseName) ?? [];
      const idx = siblings.length > 1 ? siblings.indexOf(identity) + 1 : 0;
      label = idx > 0 ? `@${e.baseName}(${idx})` : `@${e.baseName}`;
    }
    const resolved = { openId: e.openId, isSelf: e.isSelf, label };
    if (e.key) {
      keyReplacements.set(e.key, e.isSelf ? " " : (label || " "));
      byKeyOrId.set(e.key, resolved);
    }
    if (e.openId) byKeyOrId.set(e.openId, resolved);
  }

  return {
    keyReplacements,
    byKeyOrId,
    allKeys: [...allKeys].sort((a, b) => b.length - a.length),
  };
}

function replaceMentionsInText(raw: string, table: MentionResolutionTable): string {
  let cleaned = raw;
  if (table.allKeys.length > 0) {
    const pattern = new RegExp(table.allKeys.map(escapeRegExp).join("|"), "g");
    cleaned = cleaned.replace(pattern, (matched) => table.keyReplacements.get(matched) ?? " ");
  }
  return normalizeTextLines(cleaned.replace(/@_user_\d+/g, " "));
}

function stripAllMentionsForProseCheck(raw: string, table: MentionResolutionTable): string {
  let cleaned = raw;
  if (table.allKeys.length > 0) {
    const pattern = new RegExp(table.allKeys.map(escapeRegExp).join("|"), "g");
    cleaned = cleaned.replace(pattern, " ");
  }
  return normalizeTextLines(cleaned.replace(/@_user_\d+/g, " ").replace(/@_all\b/gi, " "));
}

function formatLinkSegment(labelRaw: string, hrefRaw: string, links: FeishuExtractedLink[]): string {
  const label = labelRaw.trim();
  const href = hrefRaw.trim();
  if (href) {
    links.push({ ...(label ? { text: label } : {}), href });
  }
  if (label && href) {
    return label.includes(href) ? label : `${label} (${href})`;
  }
  return label || href;
}

function resolvePostRoot(parsed: Record<string, unknown>): Record<string, unknown> | null {
  if (Array.isArray(parsed.content)) return parsed;
  for (const localeKey of ["zh_cn", "en_us", "ja_jp"] as const) {
    const candidate = parsed[localeKey];
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const obj = candidate as Record<string, unknown>;
      if (Array.isArray(obj.content) || typeof obj.title === "string") return obj;
    }
  }
  for (const value of Object.values(parsed)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      if (Array.isArray(obj.content)) return obj;
    }
  }
  return null;
}

function walkCardNode(
  node: unknown,
  lines: string[],
  links: FeishuExtractedLink[],
  attachments: SocialPhoneMessageAttachment[],
  depth: number,
): void {
  if (depth > MAX_CARD_WALK_DEPTH || node === null || node === undefined) return;
  if (typeof node === "string") {
    const s = node.trim();
    if (s) lines.push(s);
    return;
  }
  if (Array.isArray(node)) {
    const inlineParts: string[] = [];
    for (const item of node) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        const tag = cleanStr(rec.tag, 32).toLowerCase();
        if (tag === "a" || typeof rec.href === "string") {
          const seg = formatLinkSegment(cleanStr(rec.text, 512), cleanStr(rec.href, 1024), links);
          if (seg) inlineParts.push(seg);
          continue;
        }
        if (tag === "text" && typeof rec.text === "string") {
          inlineParts.push(rec.text);
          continue;
        }
        if ((tag === "img" || tag === "image") && typeof rec.image_key === "string" && rec.image_key.trim()) {
          attachments.push({
            id: `card_img_${attachments.length + 1}`,
            kind: "image",
            fileKey: rec.image_key.trim().slice(0, 256),
            caption: cleanStr((rec.alt as Record<string, unknown> | undefined)?.content, 120) || "卡片图片",
          });
          continue;
        }
      }
      if (inlineParts.length > 0) {
        const joined = inlineParts.join("").trim();
        if (joined) lines.push(joined);
        inlineParts.length = 0;
      }
      walkCardNode(item, lines, links, attachments, depth + 1);
    }
    if (inlineParts.length > 0) {
      const joined = inlineParts.join("").trim();
      if (joined) lines.push(joined);
    }
    return;
  }
  if (typeof node !== "object") return;

  const obj = node as Record<string, unknown>;
  const tag = cleanStr(obj.tag, 32).toLowerCase();
  if (tag === "a" || typeof obj.href === "string") {
    const seg = formatLinkSegment(cleanStr(obj.text, 512), cleanStr(obj.href, 1024), links);
    if (seg) lines.push(seg);
    return;
  }
  if ((tag === "img" || tag === "image") && typeof obj.image_key === "string" && obj.image_key.trim()) {
    attachments.push({
      id: `card_img_${attachments.length + 1}`,
      kind: "image",
      fileKey: obj.image_key.trim().slice(0, 256),
      caption: cleanStr((obj.alt as Record<string, unknown> | undefined)?.content, 120) || "卡片图片",
    });
    return;
  }
  if (typeof obj.content === "string" && obj.content.trim()) {
    lines.push(obj.content.trim());
  } else if (typeof obj.text === "string" && obj.text.trim()) {
    lines.push(obj.text.trim());
  } else if (obj.text && typeof obj.text === "object") {
    walkCardNode(obj.text, lines, links, attachments, depth + 1);
  }
  if (obj.title !== undefined) {
    walkCardNode(obj.title, lines, links, attachments, depth + 1);
  }
  if (obj.header && typeof obj.header === "object") {
    walkCardNode(obj.header, lines, links, attachments, depth + 1);
  }
  if (Array.isArray(obj.fields)) {
    for (const f of obj.fields) walkCardNode(f, lines, links, attachments, depth + 1);
  }
  if (Array.isArray(obj.elements)) {
    walkCardNode(obj.elements, lines, links, attachments, depth + 1);
  }
  if (Array.isArray(obj.actions)) {
    for (const act of obj.actions) {
      if (act && typeof act === "object") {
        const rec = act as Record<string, unknown>;
        const btnText =
          typeof rec.text === "string"
            ? rec.text.trim()
            : cleanStr((rec.text as Record<string, unknown> | undefined)?.content, 128);
        const btnUrl = cleanStr(rec.url, 1024);
        if (btnText || btnUrl) {
          lines.push(formatLinkSegment(btnText, btnUrl, links));
        }
      }
    }
  }
}

/**
 * Decodes any Feishu inbound message payload into:
 * - `text`: backward-compatible cleaned text (now retaining `post` link URLs),
 * - `displayText` + `attachments`: visible Social Phone inbox representation,
 * - `modelText`: honest text for the assistant model distinguishing readable text vs unread attachments.
 */
export function parseFeishuInboundContent(
  rawMsgType: string,
  rawContent: string,
  botOpenId?: string,
  mentions?: readonly FeishuRawMention[],
): ParsedFeishuInboundContent {
  const messageType = cleanStr(rawMsgType, 32).toLowerCase() || "text";
  const mentionedOpenIdSet = new Set<string>();
  if (Array.isArray(mentions)) {
    for (const m of mentions) {
      const oid = cleanStr(m?.id?.open_id ?? m?.open_id, 128);
      if (oid && oid.toLowerCase() !== "all") mentionedOpenIdSet.add(oid);
    }
  }
  const resolveMentioned = () => {
    const mentionedOpenIds = [...mentionedOpenIdSet];
    const mentionedBot = Boolean(botOpenId && mentionedOpenIdSet.has(botOpenId));
    return { mentionedBot, mentionedOpenIds };
  };
  const links: FeishuExtractedLink[] = [];
  const attachments: SocialPhoneMessageAttachment[] = [];

  let parsed: Record<string, unknown> | null = null;
  try {
    const val = JSON.parse(rawContent);
    if (val && typeof val === "object" && !Array.isArray(val)) {
      parsed = val as Record<string, unknown>;
    }
  } catch {
    return {
      text: null,
      displayText: "",
      modelText: "",
      attachments,
      messageType,
      ...resolveMentioned(),
      hasUnreadAttachment: false,
      hasProseContent: false,
      links,
    };
  }
  if (!parsed) {
    return {
      text: null,
      displayText: "",
      modelText: "",
      attachments,
      messageType,
      ...resolveMentioned(),
      hasUnreadAttachment: false,
      hasProseContent: false,
      links,
    };
  }

  if (messageType === "text" && typeof parsed.text === "string") {
    const table = buildMentionResolutionTable(botOpenId, mentions);
    const cleaned = replaceMentionsInText(parsed.text, table);
    const hasProseContent = Boolean(stripAllMentionsForProseCheck(parsed.text, table));
    return {
      text: cleaned,
      displayText: cleaned,
      modelText: cleaned,
      attachments,
      messageType,
      ...resolveMentioned(),
      hasUnreadAttachment: false,
      hasProseContent,
      links,
    };
  }

  if (messageType === "post") {
    const root = resolvePostRoot(parsed);
    if (!root) {
      return {
        text: null,
        displayText: "[富文本消息]",
        modelText: "[收到一条飞书富文本消息（未解析到可读正文，请回原消息查看）]",
        attachments,
        messageType,
        ...resolveMentioned(),
        hasUnreadAttachment: true,
        hasProseContent: false,
        links,
      };
    }
    const extraAtNames: Array<{ idOrKey: string; userName?: string }> = [];
    if (Array.isArray(root.content)) {
      for (const para of root.content) {
        if (!Array.isArray(para)) continue;
        for (const seg of para) {
          if (!seg || typeof seg !== "object") continue;
          const s = seg as Record<string, unknown>;
          if (cleanStr(s.tag, 32).toLowerCase() === "at") {
            const idOrKey = cleanStr(s.user_id ?? s.open_id, 128);
            const userName = cleanStr(s.user_name, 64) || undefined;
            if (idOrKey) extraAtNames.push({ idOrKey, ...(userName ? { userName } : {}) });
          }
        }
      }
    }
    const table = buildMentionResolutionTable(botOpenId, mentions, extraAtNames);
    const lines: string[] = [];
    const proseLines: string[] = [];
    if (typeof root.title === "string" && root.title.trim()) {
      lines.push(root.title.trim());
      proseLines.push(root.title.trim());
    }
    if (Array.isArray(root.content)) {
      for (const para of root.content) {
        if (!Array.isArray(para)) continue;
        const parts: string[] = [];
        const proseParts: string[] = [];
        for (const seg of para) {
          if (!seg || typeof seg !== "object") continue;
          const s = seg as Record<string, unknown>;
          const tag = cleanStr(s.tag, 32).toLowerCase();
          if (tag === "at") {
            const rawId = cleanStr(s.user_id ?? s.open_id, 128);
            const entry = rawId ? table.byKeyOrId.get(rawId) : undefined;
            const resolvedOid = entry?.openId || (rawId && !rawId.startsWith("@_") ? rawId : "");
            if (resolvedOid && resolvedOid.toLowerCase() !== "all") mentionedOpenIdSet.add(resolvedOid);
            if (entry && !entry.isSelf && entry.label) {
              parts.push(entry.label);
            } else if (!entry) {
              const isAll = rawId.toLowerCase() === "all" || rawId.toLowerCase() === "@_all";
              const isSelf = Boolean(!isAll && botOpenId && resolvedOid && resolvedOid === botOpenId);
              if (!isSelf) {
                const fallbackName = isAll ? (sanitizeMentionDisplayName(s.user_name) || "所有人") : sanitizeMentionDisplayName(s.user_name);
                if (fallbackName) parts.push(`@${fallbackName}`);
              }
            }
          } else if (tag === "a" || typeof s.href === "string") {
            const formatted = formatLinkSegment(
              typeof s.text === "string" ? s.text : "",
              typeof s.href === "string" ? s.href : "",
              links,
            );
            if (formatted) {
              parts.push(formatted);
              proseParts.push(formatted);
            }
          } else if (tag === "img" || (typeof s.image_key === "string" && s.image_key.trim())) {
            const imgKey = cleanStr(s.image_key, 256);
            if (imgKey) {
              attachments.push({
                id: `post_img_${attachments.length + 1}`,
                kind: "image",
                fileKey: imgKey,
                caption: "富文本图片",
              });
            }
          } else if (tag === "media" || (typeof s.file_key === "string" && s.file_key.trim())) {
            const fileKey = cleanStr(s.file_key, 256);
            const fileName = cleanStr(s.file_name, 128);
            if (fileKey) {
              attachments.push({
                id: `post_media_${attachments.length + 1}`,
                kind: tag === "media" ? "video" : "file",
                fileKey,
                ...(fileName ? { name: fileName } : {}),
              });
            }
          } else if (typeof s.text === "string") {
            parts.push(s.text);
            proseParts.push(s.text);
          }
        }
        const line = parts.join("").trim();
        if (line) lines.push(line);
        const proseLine = proseParts.join("").trim();
        if (proseLine) proseLines.push(proseLine);
      }
    }
    const cleaned = replaceMentionsInText(lines.join("\n"), table);
    const hasProseContent = Boolean(stripAllMentionsForProseCheck(proseLines.join("\n"), table));
    const hasUnreadAttachment = attachments.length > 0;
    const mentionInfo = resolveMentioned();
    if (cleaned) {
      const attHint = hasUnreadAttachment
        ? `\n[附带 ${attachments.length} 个未直接读取的媒体附件；未读取前请勿声称已查看附件内容，如需核对请引导回原消息]`
        : "";
      return {
        text: cleaned,
        displayText: cleaned,
        modelText: `${cleaned}${attHint}`,
        attachments,
        messageType,
        ...mentionInfo,
        hasUnreadAttachment,
        hasProseContent,
        links,
      };
    }
    if (attachments.length > 0) {
      const imgOnly = attachments.every((a) => a.kind === "image");
      const displayText = imgOnly
        ? attachments.length === 1 ? "[图片消息]" : `[图片 x${attachments.length}]`
        : `[富文本附件 x${attachments.length}]`;
      const modelText = imgOnly
        ? `[收到一条飞书富文本图片消息（共 ${attachments.length} 张，暂未直接读取图片内容；未读取前严禁声称已查看图片，可提醒对方补充文字说明或回原消息确认）]`
        : `[收到一条飞书富文本附件消息（共 ${attachments.length} 个，暂未直接读取附件内容；未读取前严禁声称已查看）]`;
      return {
        text: null,
        displayText,
        modelText,
        attachments,
        messageType,
        ...mentionInfo,
        hasUnreadAttachment: true,
        hasProseContent: false,
        links,
      };
    }
    return {
      text: null,
      displayText: "",
      modelText: "",
      attachments,
      messageType,
      ...mentionInfo,
      hasUnreadAttachment: false,
      hasProseContent: false,
      links,
    };
  }

  if (messageType === "image") {
    const imageKey = cleanStr(parsed.image_key, 256);
    if (imageKey) {
      attachments.push({ id: `img_${imageKey.slice(0, 24)}`, kind: "image", fileKey: imageKey, caption: "图片消息" });
    }
    return {
      text: null,
      displayText: "[图片消息]",
      modelText: "[收到一条飞书图片消息（暂未直接读取图片内容，原消息已保留；未读取前严禁声称已查看图片，可提醒对方补充说明或回原消息核对）]",
      attachments,
      messageType,
      ...resolveMentioned(),
      hasUnreadAttachment: true,
      hasProseContent: false,
      links,
    };
  }

  if (messageType === "file") {
    const fileKey = cleanStr(parsed.file_key, 256);
    const fileName = cleanStr(parsed.file_name, 128);
    if (fileKey || fileName) {
      attachments.push({
        id: `file_${(fileKey || "item").slice(0, 24)}`,
        kind: "file",
        ...(fileKey ? { fileKey } : {}),
        ...(fileName ? { name: fileName } : {}),
      });
    }
    const displayText = fileName ? `[文件] ${fileName}` : "[文件消息]";
    const modelText = fileName
      ? `[收到一条飞书文件消息：${fileName}（暂未直接读取文件内容，原消息已保留；未读取前严禁声称已查看文件，可提醒对方补充要点或回原消息核对）]`
      : "[收到一条飞书文件消息（暂未直接读取文件内容，原消息已保留；未读取前严禁声称已查看文件）]";
    return {
      text: null,
      displayText,
      modelText,
      attachments,
      messageType,
      ...resolveMentioned(),
      hasUnreadAttachment: true,
      hasProseContent: false,
      links,
    };
  }

  if (messageType === "interactive") {
    const table = buildMentionResolutionTable(botOpenId, mentions);
    const cardLines: string[] = [];
    walkCardNode(parsed, cardLines, links, attachments, 0);
    const dedupLines: string[] = [];
    for (const line of cardLines) {
      const norm = replaceMentionsInText(line, table);
      if (norm && dedupLines[dedupLines.length - 1] !== norm) dedupLines.push(norm);
    }
    const summary = dedupLines.join("\n").trim().slice(0, MAX_EXTRACTED_TEXT_CHARS);
    const displayText = summary ? `[卡片] ${summary}` : "[飞书互动卡片]";
    const modelText = summary
      ? `[飞书互动卡片] ${summary}\n[仅提取到卡片可见文本，未自动点击卡片操作按钮或访问外链；如需完整交互请回原消息操作]`
      : "[收到一条飞书互动卡片（暂未提取到可读文本，请回原消息查看）]";
    return {
      text: null,
      displayText,
      modelText,
      attachments,
      messageType,
      ...resolveMentioned(),
      hasUnreadAttachment: !summary || attachments.length > 0,
      hasProseContent: Boolean(summary),
      links,
    };
  }

  if (messageType === "audio" || messageType === "media" || messageType === "video") {
    const fileKey = cleanStr(parsed.file_key, 256);
    const fileName = cleanStr(parsed.file_name, 128);
    const kind = messageType === "audio" ? "audio" : "video";
    if (fileKey || fileName) {
      attachments.push({
        id: `${kind}_${(fileKey || "item").slice(0, 24)}`,
        kind,
        ...(fileKey ? { fileKey } : {}),
        ...(fileName ? { name: fileName } : {}),
      });
    }
    const tag = kind === "audio" ? "语音" : "视频";
    const displayText = fileName ? `[${tag}] ${fileName}` : `[${tag}消息]`;
    return {
      text: null,
      displayText,
      modelText: `[收到一条飞书${tag}消息${fileName ? `：${fileName}` : ""}（暂未直接读取内容，请回原消息查看）]`,
      attachments,
      messageType,
      ...resolveMentioned(),
      hasUnreadAttachment: true,
      hasProseContent: false,
      links,
    };
  }

  const fallbackLabels: Record<string, string> = {
    sticker: "[表情]",
    share_chat: "[分享群名片]",
    share_user: "[分享联系人名片]",
    merge_forward: "[合并转发消息]",
  };
  const label = fallbackLabels[messageType];
  if (label) {
    return {
      text: null,
      displayText: label,
      modelText: `[收到一条飞书${label.slice(1, -1)}（暂未展开完整内容，请回原消息查看）]`,
      attachments,
      messageType,
      ...resolveMentioned(),
      hasUnreadAttachment: true,
      hasProseContent: false,
      links,
    };
  }

  return {
    text: null,
    displayText: "",
    modelText: "",
    attachments,
    messageType,
    ...resolveMentioned(),
    hasUnreadAttachment: false,
    hasProseContent: false,
    links,
  };
}
