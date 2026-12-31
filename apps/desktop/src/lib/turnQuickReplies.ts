/**
 * Pure, zero-latency local generator for 0–3 post-turn contextual quick-reply chips.
 * Analyzes the latest finalized AI turn without network or LLM overhead so chips
 * appear immediately once a turn settles and vanish while the agent is working.
 */

export const MAX_QUICK_REPLY_CHIPS = 3;

export type QuickReplyCategory = "confirm" | "fix" | "option" | "verify" | "plan";

export interface QuickReplyChip {
  id: string;
  label: string;
  prompt: string;
  /** `"send"` submits immediately on click; `"fill"` populates the composer for quick editing. */
  mode: "send" | "fill";
  category: QuickReplyCategory;
}

export interface TurnQuickReplyContext {
  lastAssistantText: string;
  lastUserText?: string;
  isWorking?: boolean;
  hasQuestionDeck?: boolean;
  agentErrored?: boolean;
  statusNote?: string;
  hasCodeChanges?: boolean;
}

const CONFIRM_RE =
  /(?:是否(?:继续|执行|需要|开始|应用|提交|修改|删除|部署|切换)|要不要(?:我|继续|先)|需要我(?:继续|帮你|现在|直接)|请确认|确认(?:一下|后继续|是否)|can i proceed|shall i|should i|would you like me to|want me to|do you want me to|ready to proceed|go ahead\?)/i;

const ERROR_RE =
  /(?:报错|失败|异常|编译(?:出错|失败)|测试(?:未通过|失败|挂了)|类型错误|traceback|exception|typeerror|syntaxerror|referenceerror|assertionerror|exit code [1-9]|failed\s*\(\d+\)|\b\d+\s+failed\b|enoent|econnrefused)/i;

const COMPLETED_WORK_RE =
  /(?:已完成|已修改|已实现|已修复|已更新|已补充|已创建|改动如下|变更如下|修改完成|修复完成|implemented|updated|refactored|fixed the|changes made|all tests pass)/i;

const PLAN_PROPOSAL_RE =
  /(?:建议(?:方案|如下|先|采用)|实施(?:方案|计划|步骤)|下一步(?:可以|建议)|推荐(?:方案|做法)|架构(?:方案|设计)|propose|proposed plan|next steps|recommendation|here(?:'s| is) the plan)/i;

const OPTION_MARKER_RE =
  /(?:^|\n)\s*(?:[-*]\s*)?(?:(?:\*\*|__)?(?:方案|选项|Option)\s*([12A-B])(?:\*\*|__)?\s*[:：\-—]|([12])[.)、]\s*(?:\*\*|__)?([^\n]{2,36}))/gi;

function stripCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]+`/g, " ");
}

function extractDistinctOptions(text: string): string[] {
  const cleaned = stripCodeBlocks(text);
  const tail = cleaned.slice(-900);
  const found: string[] = [];
  const seen = new Set<string>();
  OPTION_MARKER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = OPTION_MARKER_RE.exec(tail)) !== null) {
    const tag = (match[1] ?? match[2] ?? "").toUpperCase();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    found.push(tag);
    if (found.length >= 2) break;
  }
  return found.length >= 2 ? found : [];
}

function trimChips(chips: readonly QuickReplyChip[]): QuickReplyChip[] {
  const out: QuickReplyChip[] = [];
  const seen = new Set<string>();
  for (const chip of chips) {
    if (!chip.label.trim() || !chip.prompt.trim()) continue;
    if (seen.has(chip.id) || seen.has(chip.label)) continue;
    seen.add(chip.id);
    seen.add(chip.label);
    out.push(chip);
    if (out.length >= MAX_QUICK_REPLY_CHIPS) break;
  }
  return out;
}

/**
 * Generates 0–3 contextually relevant quick-reply chips for the latest completed turn.
 * Returns an empty array while the agent is busy, when an interactive question deck
 * is already open, or when no actionable semantic signal is detected.
 */
export function buildTurnQuickReplies(ctx: TurnQuickReplyContext): QuickReplyChip[] {
  if (ctx.isWorking || ctx.hasQuestionDeck) return [];

  const rawText = (ctx.lastAssistantText || "").trim();
  const statusNote = (ctx.statusNote || "").trim();
  if (!rawText && !ctx.agentErrored) return [];

  const prose = stripCodeBlocks(rawText).trim();
  const tailProse = prose.slice(-600);

  // 1. Explicit error or failing build/test takes highest priority.
  if (ctx.agentErrored || ERROR_RE.test(statusNote) || ERROR_RE.test(tailProse)) {
    return trimChips([
      {
        id: "fix-and-retest",
        label: "直接修复并重跑",
        prompt: "请直接修复这个问题，然后重新运行相关测试验证通过。",
        mode: "send",
        category: "fix",
      },
      {
        id: "explain-root-cause",
        label: "先分析根因",
        prompt: "先不要急着改，先分析一下这个报错的根本原因和影响范围。",
        mode: "send",
        category: "fix",
      },
      {
        id: "minimal-repro",
        label: "补充最小复现",
        prompt: "请给出最小复现步骤并添加一条回归测试。",
        mode: "fill",
        category: "fix",
      },
    ]);
  }

  // 2. Assistant is explicitly asking for confirmation before proceeding.
  if (CONFIRM_RE.test(tailProse)) {
    return trimChips([
      {
        id: "confirm-proceed",
        label: "确认继续",
        prompt: "确认，请按你说的继续执行。",
        mode: "send",
        category: "confirm",
      },
      {
        id: "review-details-first",
        label: "先看改动细节",
        prompt: "先列出你会改动的文件和关键细节，我看完再执行。",
        mode: "send",
        category: "confirm",
      },
      {
        id: "hold-and-adjust",
        label: "我调整一下要求",
        prompt: "先暂缓执行，我补充一下要求：",
        mode: "fill",
        category: "confirm",
      },
    ]);
  }

  // 3. Explicit multi-option choice presented in prose (when no AskQuestionDeck was triggered).
  const options = extractDistinctOptions(prose);
  if (options.length >= 2 && (/[?？]/.test(tailProse) || PLAN_PROPOSAL_RE.test(tailProse))) {
    const [firstOpt, secondOpt] = options;
    return trimChips([
      {
        id: `choose-opt-${firstOpt}`,
        label: `按方案 ${firstOpt} 执行`,
        prompt: `采用方案 ${firstOpt}，直接开始实现并验证。`,
        mode: "send",
        category: "option",
      },
      {
        id: `choose-opt-${secondOpt}`,
        label: `按方案 ${secondOpt} 执行`,
        prompt: `采用方案 ${secondOpt}，直接开始实现并验证。`,
        mode: "send",
        category: "option",
      },
      {
        id: "compare-options",
        label: "对比风险与成本",
        prompt: "简明对比一下这几个方案的风险、改动量和长期维护成本。",
        mode: "send",
        category: "option",
      },
    ]);
  }

  // 4. Turn landed code changes or reported completed work -> offer verification & review actions.
  if (ctx.hasCodeChanges || COMPLETED_WORK_RE.test(tailProse)) {
    return trimChips([
      {
        id: "run-tests-verify",
        label: "跑测试验证",
        prompt: "请运行相关单元测试和类型检查，确认这次改动没有回归。",
        mode: "send",
        category: "verify",
      },
      {
        id: "self-review-edge-cases",
        label: "自查边界条件",
        prompt: "请再自查一遍这次改动的边界条件、错误处理和并发安全性。",
        mode: "send",
        category: "verify",
      },
      {
        id: "summarize-diff",
        label: "总结本次改动",
        prompt: "简明总结这次改动涉及的文件、核心逻辑和验证结果。",
        mode: "send",
        category: "verify",
      },
    ]);
  }

  // 5. Turn delivered a plan / recommendation / architecture proposal.
  if (PLAN_PROPOSAL_RE.test(tailProse)) {
    return trimChips([
      {
        id: "execute-plan",
        label: "按方案开始实现",
        prompt: "可以，请按这个方案直接开始实现并跑通测试。",
        mode: "send",
        category: "plan",
      },
      {
        id: "split-milestones",
        label: "拆成小步推进",
        prompt: "把这个方案拆成可独立验证的小步骤，先完成第一步。",
        mode: "send",
        category: "plan",
      },
      {
        id: "add-risk-check",
        label: "补充风险评估",
        prompt: "补充说明一下这个方案可能的风险点和回退策略。",
        mode: "fill",
        category: "plan",
      },
    ]);
  }

  return [];
}
