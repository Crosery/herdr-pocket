/**
 * Unified minimalist execution trace summary, last-called-tool icon retention, and
 * duplicate live-status deduplication shared across Desktop Agent ChatUI, Desktop
 * Assistant ChatUI, and Mobile ChatUI.
 */

export type MinimalTraceActionKind =
  | "edit"
  | "read"
  | "search"
  | "list"
  | "shell"
  | "web"
  | "social"
  | "memory"
  | "schedule"
  | "subagent"
  | "thinking"
  | "tool";

export function classifyMinimalTraceAction(name: string, category?: string): MinimalTraceActionKind {
  const n = (name || "").trim().toLowerCase();
  const c = (category || "").trim().toLowerCase();

  if (
    /^(?:edit|write|patch|create|delete|remove|rename|replace|str_replace|apply_patch|multiedit|notebookedit)/.test(n) ||
    /(?:_edit|_write|_patch|edit_file|write_file|replace_file|multi_replace)/.test(n) ||
    c === "edit"
  ) {
    return "edit";
  }
  if (/^(?:ls|list|glob|find_by_name|list_dir|list_files|dir)/.test(n) || /(?:list_dir|list_files)/.test(n)) {
    return "list";
  }
  if (/^(?:grep|search|rg|ripgrep|find|code_search|search_files)/.test(n) || /(?:grep_search|search_web|web_search)/.test(n) || c === "search") {
    return "search";
  }
  if (/^(?:read|view|cat|head|tail|inspect|get_file|read_file|view_file)/.test(n) || /(?:read_file|view_file|read_logs|read_agent)/.test(n) || c === "read") {
    return "read";
  }
  if (/^(?:bash|sh|zsh|shell|exec|run|terminal|cmd|powershell|run_command|command)/.test(n) || c === "run" || c === "shell") {
    return "shell";
  }
  if (/(?:feishu|wechat|qq|dingtalk|wecom|social|message|reply_group|send_dm|channel)/.test(n) || c === "social") {
    return "social";
  }
  if (/(?:browser|fetch|web|http|url|navigate|click|screenshot|portal|computer_act|action_chain)/.test(n) || c === "web") {
    return "web";
  }
  if (/(?:memory|remember|recall|forget)/.test(n) || c === "memory") {
    return "memory";
  }
  if (/(?:schedule|remind|calendar|timer|cron)/.test(n) || c === "schedule") {
    return "schedule";
  }
  if (/(?:subagent|agent|delegate|swarm|spawn|tell|task)/.test(n) || c === "subagent") {
    return "subagent";
  }
  if (n === "thinking" || c === "thinking") {
    return "thinking";
  }
  return "tool";
}

const SUMMARY_ORDER: readonly MinimalTraceActionKind[] = [
  "edit",
  "read",
  "search",
  "list",
  "shell",
  "social",
  "web",
  "memory",
  "schedule",
  "subagent",
  "tool",
];

function formatActionTallyPart(kind: MinimalTraceActionKind, count: number): string {
  switch (kind) {
    case "edit": return `已编辑 ${count} 个文件`;
    case "read": return `已读取 ${count} 个文件`;
    case "search": return `已搜索文件 ${count} 次`;
    case "list": return `已列出文件 ${count} 次`;
    case "shell": return `已运行 ${count} 条命令`;
    case "social": return `已处理 ${count} 条社交消息`;
    case "web": return `已查阅 ${count} 次网页`;
    case "memory": return `已存取 ${count} 条记忆`;
    case "schedule": return `已处理 ${count} 项日程`;
    case "subagent": return `已协作 ${count} 次任务`;
    default: return `已调用 ${count} 个工具`;
  }
}

/**
 * Produces a calm, single-line natural Chinese tally of completed tool actions
 * (e.g. "已编辑 2 个文件，已读取 7 个文件，已运行 5 条命令").
 */
export function buildMinimalSettledSummary(
  actions: readonly MinimalTraceActionKind[],
  opts?: { thoughtCount?: number; failedCount?: number },
): string {
  const counts = new Map<MinimalTraceActionKind, number>();
  for (const kind of actions) {
    if (kind === "thinking") continue;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const kind of SUMMARY_ORDER) {
    const n = counts.get(kind) ?? 0;
    if (n > 0) parts.push(formatActionTallyPart(kind, n));
  }
  if (parts.length === 0) {
    return (opts?.thoughtCount ?? 0) > 0 ? "思考过程" : "已完成处理";
  }
  const base = parts.join("，");
  return opts?.failedCount && opts.failedCount > 0 ? `${base} · ${opts.failedCount} 处异常` : base;
}

/** Maps a minimal action kind to a mobile MaterialCommunityIcons glyph name. */
export function mobileTraceActionIconName(kind: MinimalTraceActionKind): string {
  switch (kind) {
    case "edit": return "file-edit-outline";
    case "read": return "file-document-outline";
    case "search": return "magnify";
    case "list": return "folder-outline";
    case "shell": return "console-line";
    case "web": return "web";
    case "social": return "message-text-outline";
    case "memory": return "book-open-variant";
    case "schedule": return "calendar-check-outline";
    case "subagent": return "robot-outline";
    case "thinking": return "brain";
    default: return "wrench-outline";
  }
}

/**
 * Returns true when the tail row of a timeline ALREADY displays a live running/streaming
 * execution or thinking indicator, so the standalone bottom "思考中 / 正在执行" footer
 * MUST be suppressed to prevent duplicate running rows.
 */
export function hasInlineLiveTraceTail(
  tailRow:
    | { kind?: string; type?: string; running?: boolean; streamingThinking?: boolean; streaming?: boolean; thinkingLive?: boolean; step?: { running?: boolean }; result?: unknown; items?: ReadonlyArray<{ result?: unknown; orphaned?: boolean }> }
    | null
    | undefined,
): boolean {
  if (!tailRow) return false;
  // Desktop folded ChatRow shapes
  if (tailRow.kind === "activity_group") {
    return Boolean(tailRow.running || tailRow.streamingThinking);
  }
  if (tailRow.kind === "tool") {
    return Boolean(tailRow.step?.running);
  }
  if (tailRow.kind === "thinking") {
    return Boolean(tailRow.streaming);
  }
  // Mobile ListRow shapes
  if (tailRow.type === "tools") {
    if (tailRow.thinkingLive) return true;
    return Boolean(tailRow.items?.some((it) => !it.result && !it.orphaned));
  }
  if (tailRow.type === "tool") {
    return !tailRow.result;
  }
  if (tailRow.type === "thinking") {
    return Boolean(tailRow.streaming);
  }
  return false;
}
