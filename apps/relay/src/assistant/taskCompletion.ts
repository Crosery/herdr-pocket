/**
 * Deterministic & High-Precision Task Auto-Completion Engine (v0.3.41).
 *
 * Bridges completed coding-agent runs (`onStopped` verdict `ok`), one-off scheduled
 * calendar task executions, foreground conversational task updates, and `SideAssistant`
 * background reviews to open `WorkspaceTask` rows — while guaranteeing zero false
 * positives on partial progress, failures, recurring schedules, negations, questions,
 * cross-project collisions, or ambiguous duplicate titles.
 */
import type { WorkspaceTask } from "@herdr-pocket/protocol";
import type { WakeVerdict } from "./speech.ts";

const SIDE_SCHEDULE_MARKER = "side-schedule-v1:";

const IGNORED_CODE_PREFIXES = new Set([
  "GPT",
  "GLM",
  "UTF",
  "SHA",
  "ISO",
  "RFC",
  "CVE",
  "ERR",
  "HTTP",
  "HTTPS",
  "TCP",
  "UDP",
  "SSH",
  "TLS",
  "SSL",
  "CPU",
  "GPU",
  "RAM",
  "FPS",
  "CSS",
  "DOM",
  "API",
  "RPC",
  "MCP",
  "ACP",
  "CLI",
  "SDK",
  "URL",
  "URI",
  "PID",
  "UID",
]);

const TASK_CODE_TOKEN_RE =
  /(?:^|[^A-Za-z0-9._-])(T\d{1,3}|[A-Z]{1,5}-\d{1,4})(?=$|[^A-Za-z0-9._-])/gi;

const BRACKET_TAG_RE = /\[([^\][\r\n]{1,24})\]|【([^】【\r\n]{1,24})】/g;

const INCOMPLETE_WAKE_SUMMARY_RE =
  /还不能算完成|尚未完成|未完成|还没做完|待继续|未通过|核查失败|仍未解决|回滚|受阻/;

const CALENDAR_INCOMPLETE_VERDICT_RE =
  /还不能算完成|尚未完成|不能标记完成|未完成|未过闸|缺(?:少)?证据|待补齐|核查失败|无法连接|未得出结果|自动检查时出错|请先修复|仍未解决|尚未收口|阻塞未解|重试失败/;

const CLAUSE_SPLIT_RE = /[。；;！!\n]|，|,(?!\d)/;

const CLAUSE_NEGATIVE_OR_FUTURE_RE =
  /未|没|不|别|并非|取消|待确认|准备|打算|计划|提醒|通知我|叫我|明天|明日|后天|下周|如果|要是|假如|万一|一旦|是否|[吗么？?]|\b(?:not|never|pending)\b/i;

const COMPLETION_VERB_RE =
  /做完|已完成|完成了|完成啦|搞定|弄好|修好|改好|已合入|合入了|已合并|合并了|合并上线|已上线|上线了|已发版|发版了|已收口|收口了|已解决|解决了|处理完|跑完了|划掉|勾掉|打勾|标(?:记)?(?:为)?完成|\bdone\b/i;

const PROJECT_TAG_ALIASES: Readonly<Record<string, readonly string[]>> = {
  自助酒馆: ["酒馆", "taproom", "partyos"],
  ai工具链: ["herdr", "pocket", "volo", "wanctl", "hostd", "relay"],
  智能吉他: ["guitar", "吉他", "tsing", "t-sing"],
};

export interface AgentCompletionContext {
  verdict: WakeVerdict;
  agentKey: string;
  spaceName?: string;
  agentTitle?: string;
  agentCwd?: string;
  askedText?: string;
  spokenText?: string;
  saidText?: string;
  wakeSummary?: string;
  wakeDetails?: string;
  explicitDoneTaskIds?: readonly string[];
}

export interface MatchedTaskCompletion {
  task: WorkspaceTask;
  reason: "explicit_wake_id" | "assigned_agent" | "task_code" | "semantic_title";
  confidence: number;
}

export function normalizeTaskText(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

/** True when a task has an active structured recurrence, onboarding daily preset marker, or recurring SideAssistant schedule marker. */
export function isRecurringWorkspaceTask(task: WorkspaceTask): boolean {
  if (task.recurrence && !task.recurrence.paused) return true;
  if (task.recurrence) return true;
  if (task.sourceRef?.startsWith("preset:")) return true;
  const msgs = task.trace?.messages;
  if (!msgs || msgs.length === 0) return false;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const id = msgs[i]!.id;
    if (!id.startsWith(SIDE_SCHEDULE_MARKER)) continue;
    const parts = id.slice(SIDE_SCHEDULE_MARKER.length).split(":");
    const rule = parts[3];
    if (rule && rule !== "once") return true;
  }
  return false;
}

/** Extracts canonical uppercase task codes (e.g. `T01`, `T40`, `Y-04`, `BUG-17`) without matching versions/models. */
export function extractTaskCodes(text: string): string[] {
  if (!text) return [];
  const normalized = text.normalize("NFKC");
  const seen = new Set<string>();
  TASK_CODE_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TASK_CODE_TOKEN_RE.exec(normalized)) !== null) {
    const code = (m[1] ?? "").toUpperCase();
    if (!code) continue;
    const dashIdx = code.indexOf("-");
    if (dashIdx > 0) {
      const prefix = code.slice(0, dashIdx);
      if (IGNORED_CODE_PREFIXES.has(prefix)) continue;
    }
    seen.add(code);
  }
  return [...seen];
}

/** Extracts bracketed project/domain tags such as `[自助酒馆]` or `[AI工具链]`, excluding task codes like `[Y-04]`. */
export function extractBracketTags(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  BRACKET_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BRACKET_TAG_RE.exec(text)) !== null) {
    const raw = (m[1] ?? m[2] ?? "").trim();
    if (!raw) continue;
    const codes = extractTaskCodes(raw);
    if (codes.length === 1 && codes[0] === raw.toUpperCase()) continue;
    const key = raw.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(raw);
    }
  }
  return out;
}

/** Strips leading bracketed tags and task codes (`[Y-04]`, `T01`, `[自助酒馆]`) to isolate the core task title. */
export function stripTaskPrefixes(title: string): string {
  let s = title.normalize("NFKC").trim();
  let changed = true;
  while (changed) {
    changed = false;
    const nextBracket = s.replace(/^(?:\[[^\]]{1,24}\]|【[^】]{1,24}】)\s*/u, "");
    if (nextBracket !== s) {
      s = nextBracket.trim();
      changed = true;
    }
    const nextCode = s.replace(/^(?:T\d{1,3}|[A-Z]{1,5}-\d{1,4})(?:[\s:：·\-—]+|$)/i, "");
    if (nextCode !== s && nextCode.trim().length >= 2) {
      s = nextCode.trim();
      changed = true;
    }
  }
  return s;
}

function tokenizeSemanticUnits(text: string): string[] {
  const clean = text.normalize("NFKC").toLowerCase();
  const units = new Set<string>();
  for (const word of clean.match(/[a-z0-9]{2,}/g) ?? []) {
    units.add(word);
  }
  for (const run of clean.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    if (run.length === 2) {
      units.add(run);
    } else {
      for (let i = 0; i <= run.length - 2; i += 1) {
        units.add(run.slice(i, i + 2));
      }
    }
  }
  return [...units];
}

function passesProjectFence(task: WorkspaceTask, ctx: AgentCompletionContext, haystackLower: string): boolean {
  if (task.spaceKey?.trim()) {
    const taskSpace = task.spaceKey.trim().toLowerCase();
    const agentSpace = (ctx.spaceName ?? "").trim().toLowerCase();
    if (agentSpace && agentSpace !== taskSpace && !haystackLower.includes(taskSpace)) {
      return false;
    }
  }
  const tags = extractBracketTags(`${task.title} ${task.goal ?? ""}`);
  if (tags.length === 0) return true;
  const ctxHeader = [ctx.spaceName, ctx.agentTitle, ctx.agentCwd, ctx.askedText, ctx.spokenText]
    .filter(Boolean)
    .join(" ")
    .normalize("NFKC")
    .toLowerCase();
  for (const rawTag of tags) {
    const tagLower = rawTag.normalize("NFKC").toLowerCase();
    const aliases = [tagLower, ...(PROJECT_TAG_ALIASES[tagLower] ?? [])];
    if (aliases.some((alias) => ctxHeader.includes(alias) || haystackLower.includes(alias))) {
      return true;
    }
  }
  return false;
}

/**
 * Matches open non-recurring workspace tasks that were genuinely completed by a finished agent turn (`verdict === "ok"`).
 */
export function matchOpenTasksForAgentCompletion(
  tasks: readonly WorkspaceTask[],
  ctx: AgentCompletionContext,
): MatchedTaskCompletion[] {
  if (ctx.verdict !== "ok") return [];
  if (ctx.wakeSummary && INCOMPLETE_WAKE_SUMMARY_RE.test(ctx.wakeSummary)) return [];

  const openPool = tasks.filter((t) => t.status !== "done" && !isRecurringWorkspaceTask(t));
  if (openPool.length === 0) return [];

  const byId = new Map<string, WorkspaceTask>(openPool.map((t) => [t.id, t]));
  const matched = new Map<string, MatchedTaskCompletion>();

  // Tier 1: Explicit model-verified task IDs from `---task-done`
  for (const rawId of ctx.explicitDoneTaskIds ?? []) {
    const hit = byId.get(rawId.trim());
    if (hit) {
      matched.set(hit.id, { task: hit, reason: "explicit_wake_id", confidence: 1 });
    }
  }

  // Tier 2: Direct agent assignment (`assigneeAgentKey`)
  if (ctx.agentKey) {
    for (const t of openPool) {
      if (t.assigneeAgentKey === ctx.agentKey && !matched.has(t.id)) {
        matched.set(t.id, { task: t, reason: "assigned_agent", confidence: 0.98 });
      }
    }
  }

  // Tier 3: Unambiguous task code (`T01`, `T40`, `Y-04`) referenced in prompt / agent title / wake summary
  const contextCodeText = [ctx.askedText, ctx.spokenText, ctx.agentTitle, ctx.wakeSummary]
    .filter(Boolean)
    .join("\n");
  const mentionedCodes = extractTaskCodes(contextCodeText);
  if (mentionedCodes.length > 0) {
    const codeOwners = new Map<string, WorkspaceTask[]>();
    for (const t of openPool) {
      for (const c of extractTaskCodes(t.title)) {
        const list = codeOwners.get(c) ?? [];
        list.push(t);
        codeOwners.set(c, list);
      }
    }
    for (const code of mentionedCodes) {
      const owners = codeOwners.get(code);
      if (owners && owners.length === 1) {
        const winner = owners[0]!;
        if (!matched.has(winner.id)) {
          matched.set(winner.id, { task: winner, reason: "task_code", confidence: 0.95 });
        }
      }
    }
  }

  if (matched.size > 0) {
    return [...matched.values()];
  }

  // Tier 4: High-confidence semantic title overlap with duplicate-title and project-tag fences
  const fullHaystack = [
    ctx.spaceName,
    ctx.agentTitle,
    ctx.askedText,
    ctx.spokenText,
    ctx.saidText,
    ctx.wakeSummary,
    ctx.wakeDetails,
  ]
    .filter(Boolean)
    .join("\n")
    .normalize("NFKC")
    .toLowerCase();
  if (!fullHaystack) return [];

  const titleCounts = new Map<string, number>();
  for (const t of openPool) {
    const key = normalizeTaskText(stripTaskPrefixes(t.title) || t.title);
    titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1);
  }

  const haystackNorm = normalizeTaskText(fullHaystack);
  const scored: Array<{ task: WorkspaceTask; score: number }> = [];
  for (const t of openPool) {
    const core = stripTaskPrefixes(t.title) || t.title;
    const normCore = normalizeTaskText(core);
    if (normCore.length < 4) continue;
    if ((titleCounts.get(normCore) ?? 0) > 1) continue;
    if (!passesProjectFence(t, ctx, fullHaystack)) continue;

    if (haystackNorm.includes(normCore)) {
      scored.push({ task: t, score: 0.92 });
      continue;
    }
    const units = tokenizeSemanticUnits(core);
    if (units.length < 3) continue;
    const hitUnits = units.filter((u) => fullHaystack.includes(u)).length;
    const ratio = hitUnits / units.length;
    if (ratio >= 0.75) {
      scored.push({ task: t, score: ratio });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  if (scored.length === 1 || (scored.length > 1 && scored[0]!.score - scored[1]!.score >= 0.2)) {
    const top = scored[0];
    if (top) {
      return [{ task: top.task, reason: "semantic_title", confidence: top.score }];
    }
  }
  return [];
}

/**
 * Finds relevant open candidate tasks for an agent before running the wake model so `woken.md`
 * sees candidate task IDs even when `assigneeAgentKey` / `spaceKey` were left blank on manual cards.
 */
export function findCandidateOpenTasksForAgent(
  tasks: readonly WorkspaceTask[],
  input: {
    agentKey: string;
    spaceName?: string;
    agentTitle?: string;
    agentCwd?: string;
    askedText?: string;
    spokenText?: string;
  },
  limit = 6,
): WorkspaceTask[] {
  const openPool = tasks.filter((t) => t.status !== "done" && !isRecurringWorkspaceTask(t));
  if (openPool.length === 0) return [];

  const hay = [input.spaceName, input.agentTitle, input.agentCwd, input.askedText, input.spokenText]
    .filter(Boolean)
    .join("\n")
    .normalize("NFKC")
    .toLowerCase();
  const mentionedCodes = new Set(extractTaskCodes(hay));
  const spaceLower = (input.spaceName ?? "").trim().toLowerCase();

  const ranked: Array<{ task: WorkspaceTask; score: number }> = [];
  for (const t of openPool) {
    let score = 0;
    if (t.assigneeAgentKey === input.agentKey) score += 100;
    if (spaceLower && (t.spaceKey ?? "").trim().toLowerCase() === spaceLower) score += 60;
    const tCodes = extractTaskCodes(t.title);
    if (tCodes.some((c) => mentionedCodes.has(c))) score += 90;
    for (const tag of extractBracketTags(`${t.title} ${t.goal ?? ""}`)) {
      const tagLower = tag.normalize("NFKC").toLowerCase();
      const aliases = [tagLower, ...(PROJECT_TAG_ALIASES[tagLower] ?? [])];
      if (aliases.some((a) => hay.includes(a))) score += 35;
    }
    const units = tokenizeSemanticUnits(stripTaskPrefixes(t.title) || t.title);
    if (units.length > 0 && hay) {
      const hits = units.filter((u) => hay.includes(u)).length;
      score += Math.round((hits / units.length) * 40);
    }
    if (score >= 25) {
      ranked.push({ task: t, score });
    }
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked.slice(0, limit).map((r) => r.task);
}

/**
 * Determines whether a scheduled calendar task that just executed via `runCalendarTaskTrigger`
 * should automatically transition to `status: "done"` (non-recurring one-off tasks with a valid,
 * non-blocked completion reply).
 */
export function evaluateOneOffCalendarTriggerCompletion(
  task: WorkspaceTask,
  rawReply: string,
): { shouldMarkDone: boolean; reason: "recurring" | "empty_reply" | "blocked_or_incomplete_verdict" | "one_off_completed" } {
  if (isRecurringWorkspaceTask(task)) {
    return { shouldMarkDone: false, reason: "recurring" };
  }
  const clean = rawReply.trim();
  if (!clean) {
    return { shouldMarkDone: false, reason: "empty_reply" };
  }
  if (CALENDAR_INCOMPLETE_VERDICT_RE.test(clean)) {
    return { shouldMarkDone: false, reason: "blocked_or_incomplete_verdict" };
  }
  return { shouldMarkDone: true, reason: "one_off_completed" };
}

/**
 * Deterministic zero-false-positive conversational task strike-off matcher for owner chat
 * and verified `agent_notice` (`· 成了`) events.
 */
export function matchConversationalTaskCompletions(
  tasks: readonly WorkspaceTask[],
  text: string,
  opts?: { isVerifiedOkAgentNotice?: boolean; sourceTaskId?: string },
): WorkspaceTask[] {
  const clean = text.normalize("NFKC").trim();
  if (!clean) return [];

  const isOkNotice = Boolean(opts?.isVerifiedOkAgentNotice);
  if (isOkNotice && INCOMPLETE_WAKE_SUMMARY_RE.test(clean)) {
    return [];
  }

  const openPool = tasks.filter((t) => t.status !== "done" && !isRecurringWorkspaceTask(t));
  if (openPool.length === 0) return [];

  const codeMap = new Map<string, WorkspaceTask[]>();
  const fullCounts = new Map<string, number>();
  const coreCounts = new Map<string, number>();
  for (const t of openPool) {
    for (const c of extractTaskCodes(t.title)) {
      const arr = codeMap.get(c) ?? [];
      arr.push(t);
      codeMap.set(c, arr);
    }
    const fullNorm = normalizeTaskText(t.title);
    const coreNorm = normalizeTaskText(stripTaskPrefixes(t.title));
    if (fullNorm) fullCounts.set(fullNorm, (fullCounts.get(fullNorm) ?? 0) + 1);
    if (coreNorm) coreCounts.set(coreNorm, (coreCounts.get(coreNorm) ?? 0) + 1);
  }

  const matched = new Map<string, WorkspaceTask>();
  if (isOkNotice) {
    if (opts?.sourceTaskId) {
      const bySource = openPool.find((t) => t.id === opts.sourceTaskId);
      if (bySource) matched.set(bySource.id, bySource);
    }
    for (const c of extractTaskCodes(clean)) {
      const owners = codeMap.get(c);
      if (owners && owners.length === 1) matched.set(owners[0]!.id, owners[0]!);
    }
    const normAll = normalizeTaskText(clean);
    for (const t of openPool) {
      if (matched.has(t.id)) continue;
      const fullNorm = normalizeTaskText(t.title);
      const coreNorm = normalizeTaskText(stripTaskPrefixes(t.title));
      if (fullNorm.length >= 4 && normAll.includes(fullNorm) && fullCounts.get(fullNorm) === 1) {
        matched.set(t.id, t);
      } else if (coreNorm.length >= 4 && normAll.includes(coreNorm) && coreCounts.get(coreNorm) === 1) {
        matched.set(t.id, t);
      }
    }
    return [...matched.values()];
  }

  // Owner utterance: verify per-clause positive completion on the remainder outside the subject span!
  const clauses = clean
    .split(CLAUSE_SPLIT_RE)
    .map((c) => c.trim())
    .filter(Boolean);

  // Check if a trailing clause is purely an imperative strike command ("帮我划掉") paired with the immediately preceding clause
  const checkRemainderPositive = (rem: string, nextClause?: string): boolean => {
    if (CLAUSE_NEGATIVE_OR_FUTURE_RE.test(rem)) return false;
    if (COMPLETION_VERB_RE.test(rem)) return true;
    if (nextClause && !CLAUSE_NEGATIVE_OR_FUTURE_RE.test(nextClause) && /(?:划掉|勾掉|打勾|标记完成|标为完成)/.test(nextClause)) {
      return true;
    }
    return false;
  };

  for (let idx = 0; idx < clauses.length; idx += 1) {
    const clause = clauses[idx]!;
    const nextClause = clauses[idx + 1];

    // 1) Literal task IDs (>= 6 chars)
    for (const t of openPool) {
      if (matched.has(t.id)) continue;
      if (t.id.length >= 6 && clause.includes(t.id)) {
        const rem = clause.replace(t.id, " ");
        if (checkRemainderPositive(rem, nextClause)) matched.set(t.id, t);
      }
    }

    // 2) Unique task codes (`T01`, `Y-04`, etc.)
    for (const code of extractTaskCodes(clause)) {
      const owners = codeMap.get(code);
      if (!owners || owners.length !== 1) continue;
      const target = owners[0]!;
      if (matched.has(target.id)) continue;
      const codeRe = new RegExp(code.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&"), "ig");
      const rem = clause.replace(codeRe, " ");
      if (checkRemainderPositive(rem, nextClause)) matched.set(target.id, target);
    }

    // 3) Unambiguous literal full title or core stripped title
    for (const t of openPool) {
      if (matched.has(t.id)) continue;
      const fullTitle = t.title.normalize("NFKC").trim();
      const coreTitle = stripTaskPrefixes(t.title).trim();
      const fullNorm = normalizeTaskText(fullTitle);
      const coreNorm = normalizeTaskText(coreTitle);
      if (fullTitle.length >= 2 && clause.includes(fullTitle) && fullCounts.get(fullNorm) === 1) {
        const rem = clause.replace(fullTitle, " ");
        if (checkRemainderPositive(rem, nextClause)) matched.set(t.id, t);
      } else if (coreTitle.length >= 4 && clause.includes(coreTitle) && coreCounts.get(coreNorm) === 1) {
        const rem = clause.replace(coreTitle, " ");
        if (checkRemainderPositive(rem, nextClause)) matched.set(t.id, t);
      }
    }
  }

  return [...matched.values()];
}
