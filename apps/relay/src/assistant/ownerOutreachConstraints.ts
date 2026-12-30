/**
 * Owner Outreach Narrowing Constraints (主人外推约束硬闸).
 *
 * Enforces explicit owner-authored restrictions (from `owner_rules`, active owner `memory_nodes`,
 * or explicitly authorized owner `assistant_memos`) programmatically BEFORE external dispatch
 * and BEFORE every backup escalation wave.
 *
 * Invariants:
 * 1. Strictly narrowing ONLY — can ONLY remove external channels or suppress external outreach;
 *    a note or rule can NEVER grant, expand, or add external permissions/channels.
 * 2. Scoped by owner + topic + action + channel + exception + effective timestamp (`updatedAt ?? createdAt`) —
 *    expired, deleted, archived, non-owner, or quoted/meta-example material never fires, while quoted topic
 *    labels (e.g. `「晚报」不要发微信`) and explicitly adopted rules (e.g. `我的现行规则是「…」`) are honored.
 * 3. Sentence-level decomposition so multi-topic rules (`晚报只留在应用内。支付告警只发微信。`) stay cleanly
 *    separated, superseding overrides (`原来只发QQ，今天这次改成只发微信`) replace prior baselines instead of
 *    unioning them, and dual-send prohibitions (`不要同时用QQ和微信`) never over-block single-channel delivery.
 * 4. Active policy constraints are NEVER evicted by unrelated memo volume (no Top-N truncation).
 */
import type { AssistantReachoutChannel } from "@herdr-pocket/protocol";

export interface OwnerOutreachConstraintSource {
  id: string;
  source: "owner_rule" | "memory_mesh" | "assistant_memo";
  content: string;
  createdAt?: number;
  /** Effective revision timestamp (preferred over `createdAt` for single-day rules like "只今天"). */
  updatedAt?: number;
  expiresAt?: number | null;
}

export interface OwnerOutreachConstraint {
  id: string;
  source: OwnerOutreachConstraintSource["source"];
  content: string;
  mode: "in_app_only" | "block_channels" | "allow_only_channels" | "no_dual_channels";
  blockedChannels: readonly AssistantReachoutChannel[];
  /** Non-empty only when mode === "allow_only_channels" (blocks every OTHER external channel, never grants). */
  allowedExternalOnly?: readonly AssistantReachoutChannel[];
  /** Channel groups that must not be dispatched simultaneously in one delivery (single channel still allowed). */
  dualProhibitGroups?: ReadonlyArray<readonly AssistantReachoutChannel[]>;
  /** Empty = global across all topics; non-empty = matches when title/summary/dedupKey hits any keyword. */
  topicKeywords: readonly string[];
  /** True ONLY when the owner's rule explicitly carves out a true emergency exception ("只有真正急事才外发"). */
  allowSystemVerifiedEmergency?: boolean;
  expiresAt?: number;
  validDayKey?: string;
  /** Optional day key on which a baseline rule is temporarily superseded by an override in the same note. */
  supersededOnDayKey?: string;
}

export interface OutreachConstraintEvaluation {
  allowedChannels: AssistantReachoutChannel[];
  blockedChannels: AssistantReachoutChannel[];
  matchedConstraints: OwnerOutreachConstraint[];
  reason?: string;
}

const LOCAL_CHANNEL_SET = new Set<AssistantReachoutChannel>(["phone_push", "desktop_notify"]);

const META_NON_RULE_RE =
  /(?:反面示例|正面示例|示例原文|示例文案|仅作示例|测试例句|不是我的(?:通知|打扰|外推)?偏好|不是我的规则|不要当成规则|并非(?:我的)?(?:通知|打扰)?(?:偏好|规则))/;

const QUOTE_MATERIAL_FRAME_RE =
  /(?:引用素材|引用(?:原文|内容|自|如下)?|素材|摘录|原文|原话|示例|例句|范例|文案|案例|转发|转述|别人(?:的|说)|对方(?:的|说)|有人说|文章(?:里|中)?(?:写|说))/;

const ADOPT_QUOTE_FRAME_RE =
  /(?:(?:我的|本人|咱们的?|当前|目前|最新|正式|生效(?:中)?的?)\s*(?:现行|当前|目前|最新|正式)?(?:规则|偏好|通知偏好|外推规则|要求|原则|约定|设置|策略)\s*(?:是|为|如下)?\s*[：:]?\s*$|按(?:照)?(?:以下|这条)(?:规则|偏好)\s*[：:]?\s*$)/;

const ADOPT_QUOTE_SUFFIX_RE =
  /^\s*(?:是|为)(?:我的)?(?:现行|当前|最新|正式)?(?:规则|偏好|要求|原则)/;

const IN_APP_ONLY_CLAUSE_RE =
  /(?:(?:仅|只|就|都)(?:留|放|展示|记录|提醒|通知)?(?:在)?(?:这|本)?(?:个)?(?:应用|App|APP|软件|站|Pocket)(?:内|里)?|(?:不要|别|勿|禁止|切勿|不再|别再)(?:向|往|对)?外(?:推|发|催|通知|打扰|触达)|(?:外面|外部|应用外|站外).{0,8}(?:不要|别|勿|禁止|切勿|不再|别再).{0,6}(?:催|推|发|通知|打扰|联系)|不向外催|不要外推|只留(?:在)?(?:应用|站)内)/i;

const EMERGENCY_EXCEPTION_RE =
  /(?:只有|除非|仅当|仅在|除了).{0,10}(?:急事|紧急|特急|重要告警|故障|严重|P0).{0,8}(?:才|再|可|允许).{0,6}(?:外发|外推|发|推|通知|催|联系)/i;

const DUAL_SEND_PROHIBITION_RE =
  /(?:不要|别再|别|勿|禁止|切勿|不能|不可).{0,4}(?:同时|一起|双发|两[个边端]都|都发|全都发)/;

const PROHIBITION_CLAUSE_RE = /(?:不要|别再|别|勿|禁止|切勿|停止|屏蔽|不发|不推|别发|别推|不催|别催)/;
const ALLOW_ONLY_CLAUSE_RE = /(?:只发|仅发|只推|仅推|只走|仅走|只用|仅用)/;
const PRIOR_BASELINE_RE = /^(?:原来|原本|以前|之前|平时|本来|旧规则)/;
const OVERRIDE_MARKER_RE = /(?:改成|改为|改发|改用|换成|换为|现改|临时改|今天这次|今日这次|本次改|这次改|以此为准|以.*为准)/;
const SINGLE_DAY_RE = /(?:仅今天|只今天|仅今日|只今日|今天这次|今日这次|今天改|今日改|今天不要|今日不要|今晚不要|仅限今天|仅限今日)/;
const GLOBAL_SCOPE_RE = /(?:所有|全部|任何|一律|一概|全部通知|所有提醒|全局)/;

const CHANNEL_ALIAS_MAP: ReadonlyArray<{ channel: AssistantReachoutChannel; re: RegExp }> = [
  { channel: "qq", re: /\bqq\b|扣扣/i },
  { channel: "wechat", re: /微信|wechat/i },
  { channel: "feishu", re: /飞书|feishu|lark/i },
  { channel: "dingtalk", re: /钉钉|dingtalk/i },
  { channel: "wecom", re: /企微|企业微信|wecom/i },
];

const KNOWN_TOPICS = [
  "晚报", "早报", "日报", "周报", "月报", "清单", "简报", "例会", "会议",
  "支付", "付款", "订单", "账单", "报销", "构建", "部署", "发版", "告警", "故障", "中断",
  "日程", "待办", "汇总", "总结",
] as const;

const TOPIC_ALIAS_EXPAND: Readonly<Record<string, readonly string[]>> = {
  晚报: ["晚报", "evening", "evening-summary", "evening_summary"],
  早报: ["早报", "morning", "morning-summary"],
  日报: ["日报", "daily", "daily-summary"],
  周报: ["周报", "weekly"],
  清单: ["清单", "checklist"],
  简报: ["简报", "briefing"],
  支付: ["支付", "pay", "payment"],
};

function formatDayKey(ts: number): string {
  const d = new Date(ts);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const y = parts.find((p) => p.type === "year")?.value ?? String(d.getFullYear());
  const m = parts.find((p) => p.type === "month")?.value ?? String(d.getMonth() + 1).padStart(2, "0");
  const day = parts.find((p) => p.type === "day")?.value ?? String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function hasOutreachDirective(text: string): boolean {
  if (IN_APP_ONLY_CLAUSE_RE.test(text)) return true;
  const hasChannel = extractChannelsInText(text).length > 0;
  return hasChannel && (PROHIBITION_CLAUSE_RE.test(text) || ALLOW_ONLY_CLAUSE_RE.test(text) || DUAL_SEND_PROHIBITION_RE.test(text));
}

/**
 * Resolves quoted spans semantically instead of blindly stripping them:
 * - Quoted noun/topic labels without directives (e.g. `「晚报」不要发微信`) are unwrapped so topic scope survives.
 * - Explicitly adopted rule quotes (e.g. `我的现行规则是「晚报只留在应用里」`) are unwrapped so the rule fires.
 * - Cited material / examples (e.g. `这是引用素材：「…」`) are stripped so examples never turn into live blocks.
 */
function resolveQuotedText(content: string): string {
  const quoteRe = /[「“"]([^」”"]*)[」”"]/g;
  const outsideOnly = content.replace(quoteRe, " ");
  if (META_NON_RULE_RE.test(outsideOnly)) return "";

  let result = "";
  let lastIndex = 0;
  for (const match of content.matchAll(quoteRe)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const inner = (match[1] ?? "").trim();
    const prefix = content.slice(Math.max(0, start - 28), start);
    const suffix = content.slice(end, Math.min(content.length, end + 24));
    result += content.slice(lastIndex, start);

    if (!inner) {
      result += " ";
    } else if (!hasOutreachDirective(inner)) {
      // Quoted subject/topic/channel label (e.g. 「晚报」不要发微信) — preserve the label.
      result += inner;
    } else if (ADOPT_QUOTE_FRAME_RE.test(prefix) || ADOPT_QUOTE_SUFFIX_RE.test(suffix)) {
      // Explicitly endorsed active owner rule inside quotes — unwrap into active rule text.
      result += ` ${inner} `;
    } else if (QUOTE_MATERIAL_FRAME_RE.test(prefix) || QUOTE_MATERIAL_FRAME_RE.test(outsideOnly)) {
      // Quoted citation/material/example — exclude from live constraints.
      result += " ";
    } else {
      // Unframed quoted directive with no citation/example framing — unwrap conservatively (fail-safe).
      result += ` ${inner} `;
    }
    lastIndex = end;
  }
  result += content.slice(lastIndex);
  return result.trim();
}

function extractChannelsInText(clause: string): AssistantReachoutChannel[] {
  const out: AssistantReachoutChannel[] = [];
  for (const { channel, re } of CHANNEL_ALIAS_MAP) {
    if (re.test(clause)) out.push(channel);
  }
  return out;
}

const NON_TOPIC_TOKENS = /^(?:本应用|这个应用|应用内|应用里|消息|提醒|通知|外推|外部|外面|今天|今日|这次|本次|原来|原本|以前|之前|平时|现在|我的|现行规则|规则|偏好|以此为准)$/;

function extractTopicKeywords(sentence: string): string[] {
  if (GLOBAL_SCOPE_RE.test(sentence)) return [];
  const found = new Set<string>();
  for (const kw of KNOWN_TOPICS) {
    if (sentence.includes(kw)) {
      found.add(kw);
      const aliases = TOPIC_ALIAS_EXPAND[kw];
      if (aliases) for (const a of aliases) found.add(a);
    }
  }
  const m = /(?:留|关于|针对)([\u4e00-\u9fa5A-Za-z0-9]{2,8}?)(?:[，。、；,!！?？\s]|不要|别|勿|禁止|$)/.exec(sentence);
  if (m && m[1]) {
    const token = m[1].trim();
    if (token && !NON_TOPIC_TOKENS.test(token)) found.add(token);
  }
  // Leading subject right before directive marker (e.g. "快递通知不要发微信", "支付告警只发微信")
  const lead = /^(?:原来|原本|平时|只今天|仅今天|今天|今日)?[，,\s]*([\u4e00-\u9fa5A-Za-z0-9]{2,8}?)(?:只|仅|不要|别再|别|勿|禁止|切勿|不发|不推|就放在|都放)/.exec(sentence.trim());
  if (lead && lead[1]) {
    const token = lead[1].trim();
    if (token && !NON_TOPIC_TOKENS.test(token) && extractChannelsInText(token).length === 0) found.add(token);
  }
  return [...found];
}

interface ParsedDirective {
  isInAppOnly: boolean;
  allowSystemVerifiedEmergency: boolean;
  blocked: Set<AssistantReachoutChannel>;
  allowOnly: Set<AssistantReachoutChannel>;
  dualGroups: AssistantReachoutChannel[][];
  hasDirective: boolean;
  isSingleDay: boolean;
}

function emptyDirective(): ParsedDirective {
  return {
    isInAppOnly: false,
    allowSystemVerifiedEmergency: false,
    blocked: new Set(),
    allowOnly: new Set(),
    dualGroups: [],
    hasDirective: false,
    isSingleDay: false,
  };
}

function applyClauseToDirective(dir: ParsedDirective, clause: string): void {
  if (SINGLE_DAY_RE.test(clause)) dir.isSingleDay = true;
  if (EMERGENCY_EXCEPTION_RE.test(clause)) {
    dir.allowSystemVerifiedEmergency = true;
    dir.isInAppOnly = true;
    dir.hasDirective = true;
    return;
  }
  const mentioned = extractChannelsInText(clause);

  // Dual / simultaneous send prohibition ("不要同时用 QQ 和微信") must NOT block single-channel sends.
  if (DUAL_SEND_PROHIBITION_RE.test(clause)) {
    if (mentioned.length >= 2) {
      dir.dualGroups.push(mentioned);
      dir.hasDirective = true;
    }
    return;
  }
  if (PROHIBITION_CLAUSE_RE.test(clause) && mentioned.length > 0) {
    for (const ch of mentioned) dir.blocked.add(ch);
    dir.hasDirective = true;
    return;
  }
  if (ALLOW_ONLY_CLAUSE_RE.test(clause) && mentioned.length > 0) {
    for (const ch of mentioned) dir.allowOnly.add(ch);
    dir.hasDirective = true;
    return;
  }
  if (IN_APP_ONLY_CLAUSE_RE.test(clause)) {
    dir.isInAppOnly = true;
    dir.hasDirective = true;
  }
}

function buildConstraintFromDirective(
  src: OwnerOutreachConstraintSource,
  idSuffix: string,
  dir: ParsedDirective,
  topicKeywords: readonly string[],
  effectiveAt: number | undefined,
  opts?: { supersededOnDayKey?: string },
): OwnerOutreachConstraint | null {
  if (!dir.hasDirective) return null;
  let isInAppOnly = dir.isInAppOnly;
  const blockedChannels = [...dir.blocked];
  const allowedExternalOnly = [...dir.allowOnly].filter((ch) => !dir.blocked.has(ch));
  // Explicit allowed external channel (e.g. "只发QQ") only blocks OTHER external channels, not itself.
  if (allowedExternalOnly.length > 0) isInAppOnly = false;
  // Contradiction / ambiguity guard: if owner explicitly wrote both "只发X" and "不发X" in the same active
  // scope with no surviving allowed channel, fail safe to blocking rather than letting outreach slip through.
  if (!isInAppOnly && blockedChannels.length === 0 && allowedExternalOnly.length === 0 && dir.dualGroups.length === 0) {
    return null;
  }

  const expiresAt = typeof src.expiresAt === "number" && Number.isFinite(src.expiresAt) ? src.expiresAt : undefined;
  const validDayKey = dir.isSingleDay && effectiveAt !== undefined ? formatDayKey(effectiveAt) : undefined;
  const mode: OwnerOutreachConstraint["mode"] = isInAppOnly
    ? "in_app_only"
    : allowedExternalOnly.length > 0
      ? "allow_only_channels"
      : blockedChannels.length > 0
        ? "block_channels"
        : "no_dual_channels";

  return {
    id: idSuffix ? `${src.id}#${idSuffix}` : src.id,
    source: src.source,
    content: src.content.trim(),
    mode,
    blockedChannels,
    ...(allowedExternalOnly.length > 0 ? { allowedExternalOnly } : {}),
    ...(dir.dualGroups.length > 0 ? { dualProhibitGroups: dir.dualGroups } : {}),
    topicKeywords,
    ...(dir.allowSystemVerifiedEmergency ? { allowSystemVerifiedEmergency: true } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(validDayKey ? { validDayKey } : {}),
    ...(opts?.supersededOnDayKey ? { supersededOnDayKey: opts.supersededOnDayKey } : {}),
  };
}

function parseSentenceConstraints(
  src: OwnerOutreachConstraintSource,
  sentence: string,
  sentenceIdx: number,
  effectiveAt: number | undefined,
): OwnerOutreachConstraint[] {
  const clauses = sentence.split(/[，,]+/).map((c) => c.trim()).filter(Boolean);
  if (clauses.length === 0) return [];

  const topicKeywords = extractTopicKeywords(
    EMERGENCY_EXCEPTION_RE.test(sentence) ? sentence.replace(EMERGENCY_EXCEPTION_RE, " ") : sentence,
  );
  const sentenceSingleDay = SINGLE_DAY_RE.test(sentence);
  const hasPrior = clauses.some((c) => PRIOR_BASELINE_RE.test(c));
  const hasOverride = clauses.some((c) => OVERRIDE_MARKER_RE.test(c));

  if (hasPrior && hasOverride) {
    const baseline = emptyDirective();
    const override = emptyDirective();
    let inOverride = false;
    for (const clause of clauses) {
      if (OVERRIDE_MARKER_RE.test(clause)) inOverride = true;
      if (inOverride) applyClauseToDirective(override, clause);
      else applyClauseToDirective(baseline, clause);
    }
    const out: OwnerOutreachConstraint[] = [];
    const overrideRule = buildConstraintFromDirective(
      src,
      `${sentenceIdx}.override`,
      override,
      topicKeywords,
      effectiveAt,
    );
    if (overrideRule) out.push(overrideRule);
    // Keep permanent baseline ONLY for days when a temporary single-day override is NOT active.
    if (overrideRule?.validDayKey && !baseline.isSingleDay) {
      const baseRule = buildConstraintFromDirective(
        src,
        `${sentenceIdx}.base`,
        baseline,
        topicKeywords,
        effectiveAt,
        { supersededOnDayKey: overrideRule.validDayKey },
      );
      if (baseRule) out.push(baseRule);
    }
    return out;
  }

  const combined = emptyDirective();
  if (sentenceSingleDay) combined.isSingleDay = true;
  for (const clause of clauses) {
    // Mid-sentence override without explicit "原来" prefix (e.g. "晚报改发微信，以此为准") supersedes earlier allowOnly.
    if (OVERRIDE_MARKER_RE.test(clause) && ALLOW_ONLY_CLAUSE_RE.test(clause) && extractChannelsInText(clause).length > 0) {
      combined.allowOnly.clear();
      combined.isInAppOnly = false;
    }
    applyClauseToDirective(combined, clause);
  }
  const built = buildConstraintFromDirective(src, sentenceIdx > 0 ? String(sentenceIdx) : "", combined, topicKeywords, effectiveAt);
  return built ? [built] : [];
}

/** Parses a single owner-authored source into 0..N structured sentence-level outreach constraints. */
export function parseOwnerOutreachConstraints(src: OwnerOutreachConstraintSource): OwnerOutreachConstraint[] {
  const content = src.content.trim();
  if (!content) return [];
  const effectiveText = resolveQuotedText(content);
  if (!effectiveText) return [];

  const effectiveAt =
    typeof src.updatedAt === "number" && Number.isFinite(src.updatedAt)
      ? src.updatedAt
      : typeof src.createdAt === "number" && Number.isFinite(src.createdAt)
        ? src.createdAt
        : undefined;

  const sentences = effectiveText
    .split(/[。；;\n!！?？]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const out: OwnerOutreachConstraint[] = [];
  for (let i = 0; i < sentences.length; i += 1) {
    out.push(...parseSentenceConstraints(src, sentences[i]!, i, effectiveAt));
  }
  return out;
}

/** Backwards-compatible single-constraint wrapper returning the first parsed rule, if any. */
export function parseOwnerOutreachConstraint(src: OwnerOutreachConstraintSource): OwnerOutreachConstraint | null {
  return parseOwnerOutreachConstraints(src)[0] ?? null;
}

export function collectOwnerOutreachConstraints(
  sources: readonly OwnerOutreachConstraintSource[],
): OwnerOutreachConstraint[] {
  const out: OwnerOutreachConstraint[] = [];
  for (const src of sources) {
    out.push(...parseOwnerOutreachConstraints(src));
  }
  return out;
}

export function evaluateOwnerOutreachConstraints(
  constraints: readonly OwnerOutreachConstraint[],
  ctx: {
    title: string;
    summary: string;
    dedupKey?: string;
    channels: readonly AssistantReachoutChannel[];
    nowMs: number;
    /** Strictly gateway-verified true emergency signal (NEVER model-claimed urgency). */
    systemVerifiedEmergency?: boolean;
  },
): OutreachConstraintEvaluation {
  if (!constraints.length || !ctx.channels.length) {
    return { allowedChannels: [...ctx.channels], blockedChannels: [], matchedConstraints: [] };
  }
  const todayKey = formatDayKey(ctx.nowMs);
  const haystack = `${ctx.title} ${ctx.summary} ${ctx.dedupKey ?? ""}`.toLowerCase();

  const matched: OwnerOutreachConstraint[] = [];
  let blockAllExternal = false;
  const explicitBlocked = new Set<AssistantReachoutChannel>();
  const allowOnlySets: ReadonlyArray<AssistantReachoutChannel>[] = [];
  const dualGroups: ReadonlyArray<AssistantReachoutChannel>[] = [];

  for (const c of constraints) {
    if (c.expiresAt !== undefined && c.expiresAt <= ctx.nowMs) continue;
    if (c.validDayKey && c.validDayKey !== todayKey) continue;
    if (c.supersededOnDayKey && c.supersededOnDayKey === todayKey) continue;
    if (c.allowSystemVerifiedEmergency && ctx.systemVerifiedEmergency === true) continue;
    if (c.topicKeywords.length > 0 && !c.topicKeywords.some((kw) => haystack.includes(kw.toLowerCase()))) continue;
    matched.push(c);
    if (c.mode === "in_app_only") blockAllExternal = true;
    for (const ch of c.blockedChannels) explicitBlocked.add(ch);
    if (c.allowedExternalOnly && c.allowedExternalOnly.length > 0) allowOnlySets.push(c.allowedExternalOnly);
    if (c.dualProhibitGroups && c.dualProhibitGroups.length > 0) dualGroups.push(...c.dualProhibitGroups);
  }

  if (matched.length === 0) {
    return { allowedChannels: [...ctx.channels], blockedChannels: [], matchedConstraints: [] };
  }

  const allowedChannels: AssistantReachoutChannel[] = [];
  const blockedChannels: AssistantReachoutChannel[] = [];
  const dualKeptByGroup = new Map<number, AssistantReachoutChannel>();

  for (const ch of ctx.channels) {
    const isExternal = !LOCAL_CHANNEL_SET.has(ch);
    const blockedByAllowOnly = isExternal && allowOnlySets.some((set) => !set.includes(ch));
    let blockedByDual = false;
    if (isExternal && !blockAllExternal && !explicitBlocked.has(ch) && !blockedByAllowOnly && dualGroups.length > 0) {
      for (let gi = 0; gi < dualGroups.length; gi += 1) {
        const grp = dualGroups[gi]!;
        if (grp.includes(ch)) {
          const already = dualKeptByGroup.get(gi);
          if (already && already !== ch) {
            blockedByDual = true;
            break;
          }
          dualKeptByGroup.set(gi, ch);
        }
      }
    }
    if (isExternal && (blockAllExternal || explicitBlocked.has(ch) || blockedByAllowOnly || blockedByDual)) {
      blockedChannels.push(ch);
    } else {
      allowedChannels.push(ch);
    }
  }

  const reason = blockedChannels.length > 0
    ? `主人外推约束拦截外部渠道（${blockedChannels.join(",")}）：${matched[0]!.content.slice(0, 80)}`
    : undefined;
  return { allowedChannels, blockedChannels, matchedConstraints: matched, ...(reason ? { reason } : {}) };
}

/** Collects ALL active live owner-authored outreach narrowing constraints across owner_rules, memoryMesh, and authorized memos without Top-N eviction. */
export function collectAssistantOwnerOutreachConstraints(deps: {
  structuredMemory?: { list: (filter: { tier?: "owner_rules"; includeArchived?: boolean }) => Array<{ id: string; content: string; createdAt?: number; updatedAt?: number; archived?: boolean }> } | null;
  memoryMesh?: { list?: (filter?: { limit?: number }) => { nodes: Array<{ id: string; fact: string; authority?: string; validity?: string; createdAt?: number; updatedAt?: number }> } } | null;
  memoStore?: { listReferenceableForAssistant: (ctx: { assistantId: string; nowMs: number; speakerRole: "owner"; limit?: number }) => Array<{ id: string; content: string; createdAt?: number; updatedAt?: number; contentUpdatedAt?: number; expiresAt?: number | null }> } | null;
  nowMs: number;
}): OwnerOutreachConstraint[] {
  const sources: OwnerOutreachConstraintSource[] = [];
  if (deps.structuredMemory) {
    for (const rule of deps.structuredMemory.list({ tier: "owner_rules", includeArchived: false })) {
      if (!rule.archived && rule.content) {
        sources.push({ id: `rule:${rule.id}`, source: "owner_rule", content: rule.content, createdAt: rule.createdAt, updatedAt: rule.updatedAt });
      }
    }
  }
  if (deps.memoryMesh?.list) {
    for (const node of deps.memoryMesh.list({ limit: 500 }).nodes) {
      if (node.authority === "owner" && node.validity === "current" && node.fact) {
        sources.push({ id: `mem:${node.id}`, source: "memory_mesh", content: node.fact, createdAt: node.createdAt, updatedAt: node.updatedAt });
      }
    }
  }
  if (deps.memoStore) {
    // Active policy constraints MUST NEVER be dropped by unrelated note volume.
    // Bind single-day rules to `contentUpdatedAt` (not metadata-only pin/restore `updatedAt`).
    for (const memo of deps.memoStore.listReferenceableForAssistant({ assistantId: "main", nowMs: deps.nowMs, speakerRole: "owner", limit: 10_000 })) {
      sources.push({ id: `memo:${memo.id}`, source: "assistant_memo", content: memo.content, createdAt: memo.createdAt, updatedAt: memo.contentUpdatedAt ?? memo.createdAt, expiresAt: memo.expiresAt });
    }
  }
  return collectOwnerOutreachConstraints(sources);
}
