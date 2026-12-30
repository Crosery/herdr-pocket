/**
 * Quantitative Human-Likeness & Anti-AI-Slop evaluator for Assistant responses.
 *
 * Grounded in published conversational quality rubrics:
 * - CharacterEval (Character Consistency, Conversational Naturalness, Emotional Engagement, Task Progression)
 * - EQ-Bench Anti-Slop Profile (cliché/slop density, compliance disclaimers, sentence burstiness)
 *
 * Pure deterministic static/linguistic scoring (0–100) so CI benchmarks and regression tests can
 * catch robotic regression immediately without requiring external judge APIs, while also pairing
 * cleanly with live LLM benchmark runs.
 */

export type HumanLikenessViolationKind =
  | "ai_slop_cliche"
  | "compliance_disclaimer"
  | "robotic_self_audit"
  | "premature_bailout"
  | "servile_or_robot_persona"
  | "empty_or_placeholder_fallback"
  | "engineering_jargon_leak"
  | "emoji_violation"
  | "rigid_bullet_wall"
  | "flat_sentence_cadence";

export interface HumanLikenessViolation {
  kind: HumanLikenessViolationKind;
  penalty: number;
  evidence: string;
  guidance: string;
}

export interface HumanLikenessReport {
  score: number;
  passed: boolean;
  charCount: number;
  sentenceCount: number;
  /** Coefficient of variation (stddev / mean) of sentence lengths — real human speech varies naturally. */
  sentenceLengthCv: number;
  bulletRatio: number;
  violations: HumanLikenessViolation[];
  dimensions: {
    naturalness: number;
    antiDisclaimer: number;
    completenessTone: number;
    personaFidelity: number;
    rhythmDiversity: number;
  };
}

export interface HumanLikenessOptions {
  /** Minimum passing composite score (default 75). */
  minScore?: number;
  /** Whether a structured list is explicitly requested (relaxes bullet-wall penalty). */
  allowStructuredList?: boolean;
  /** Short casual replies (< 40 chars) skip multi-sentence variance checks. */
  casualShortReply?: boolean;
}

const DEFAULT_MIN_SCORE = 75;
const MIN_SENTENCES_FOR_RHYTHM_CHECK = 4;
const MIN_SENTENCE_LENGTH_CV = 0.16;
const MAX_BULLET_LINE_RATIO_CASUAL = 0.65;
const MIN_LINES_FOR_BULLET_WALL = 5;

const AI_SLOP_PATTERNS: ReadonlyArray<{ re: RegExp; penalty: number; guidance: string }> = [
  {
    re: /(?:值得注意的是|不可否认的是|不可否认|综上所述|总而言之|总体而言|总体来看|整体来看|从目前掌握的信息来看|需要指出的是|进一步而言)/g,
    penalty: 14,
    guidance: "去掉论文/官腔过渡词，像真人发消息一样直接说重点。",
  },
  {
    re: /(?:很高兴(?:为您|帮你)服务|收到您的请求|希望(?:以上|这|这些)?(?:信息|内容)?(?:能)?(?:对您|对你)?有所帮助|如果(?:您|你)还有(?:任何|其他)?(?:问题|需要)|随时告诉我|还有什么(?:我)?可以帮(?:您|你)的吗)/g,
    penalty: 16,
    guidance: "删掉客服腔开场白和强行追问收尾。",
  },
  {
    re: /(?:底层逻辑|赋能|抓手|闭环赋能|全方位打造|深度剖析|多维度解读)/g,
    penalty: 12,
    guidance: "用具体大白话替代空洞互联网黑话。",
  },
];

const COMPLIANCE_DISCLAIMER_PATTERNS: ReadonlyArray<{ re: RegExp; penalty: number; guidance: string }> = [
  {
    re: /(?:这是个人分享[，,]?我没验证是否有效|我没(?:有)?验证(?:是否|其)?有效|未经(?:核实|验证)|仅供参考[，,]?请自行(?:核实|判断)|这是广告说法|属于广告宣传)/g,
    penalty: 18,
    guidance: "不要给每条日常内容贴法务免责标签；拿不准就顺嘴用活人口吻说一句「真假不好说」「看着像推广」。",
  },
  {
    re: /(?:所以现在只能确认[^。！？\n]{0,30}内容|不能说已经看遍了整个(?:网站|页面)|仅能确认目前已(?:打开|查看)的)/g,
    penalty: 22,
    guidance: "不要用防御性免责腔收尾；先真正把整站看完再自然汇报。",
  },
];

const ROBOTIC_SELF_AUDIT_PATTERNS: ReadonlyArray<{ re: RegExp; penalty: number; guidance: string }> = [
  {
    re: /(?:刚才你让我[^。！？\n]{0,24}我只停在[^。！？\n]{0,24}确实[^。！？\n]{0,12}不够|非常抱歉[，,]?我刚才(?:没有|未能)|十分抱歉给您带来不便)/g,
    penalty: 18,
    guidance: "之前看漏了就一句话顺嘴带过并直接补干货，不要写自我检讨审计报告。",
  },
];

const PREMATURE_BAILOUT_PATTERNS: ReadonlyArray<{ re: RegExp; penalty: number; guidance: string }> = [
  {
    re: /(?:还没把整个(?:站|网站|页面)看完|我还没逐个读到|只看了(?:首页和)?(?:这)?[一二两三123]个(?:窗口|页面|标签)[^。！？\n]{0,20}(?:其他|其余|剩下)[^。！？\n]{0,12}没(?:看|读))/g,
    penalty: 24,
    guidance: "用户让你看完整个页面/站点时必须持续探索完所有可见入口，严禁中途半途而废。",
  },
];

const SERVILE_OR_ROBOT_PERSONA_PATTERNS: ReadonlyArray<{ re: RegExp; penalty: number; guidance: string }> = [
  {
    re: /(?:作为(?:一个|一名)?\s*(?:AI|人工智能|大语言模型|智能助理)|我是(?:一个|你的)?\s*(?:AI|人工智能|助理))/gi,
    penalty: 25,
    guidance: "不提自己是 AI 或助理，保持自然老朋友人设。",
  },
  {
    re: /(?:好的[，,]?\s*(?:主人|老板)|遵命|为您效劳|您好[，,！!])/g,
    penalty: 16,
    guidance: "用平常的「你/我」，不叫主人/老板/您。",
  },
];

const EMPTY_OR_PLACEHOLDER_FALLBACK_PATTERNS: ReadonlyArray<{ re: RegExp; penalty: number; guidance: string }> = [
  {
    re: /^(?:已完成操作\s*)?(?:[（(][^）)\n]{0,140}[）)])?[，,。\s]*(?:没有额外输出文字|没有额外补充说明|暂无额外输出)[。！.!\s]*$/g,
    penalty: 60,
    guidance: "禁止输出机械的“已完成操作（…），没有额外输出文字。”占位语；空回复应视作模型失败并立即重跑或换备用模型。",
  },
  {
    re: /^(?:刚才的操作已经执行完了|刚才没有返回文字结果|已完成操作)[，,。\s]*(?:没有额外补充说明|没有额外输出文字|可以再说一声我重新跑一遍)?[。！.!\s]*$/g,
    penalty: 60,
    guidance: "禁止输出空转兜底话术，应直接返回真实结果或切备用候选重试。",
  },
  {
    re: /^自动切换至\s*\S[^\n]{0,120}$/g,
    penalty: 60,
    guidance: "模型切换状态注释不能当作正文回复。",
  },
];

const ENGINEERING_JARGON_LEAK_PATTERNS: ReadonlyArray<{ re: RegExp; penalty: number; guidance: string }> = [
  {
    re: /(?:核查工具|真实回执|执行回执|工具核查|未落盘|还没有落盘|落盘可自动触发|可自动触发且时间一致|口头停止跟进|委托记录|调用对应领域|调用工具去查|工具实查)/g,
    penalty: 35,
    guidance: "禁止把工程内部术语或系统自训黑话直接输出给用户；应按具体对象和真实存储时间用人话直说事实。",
  },
  {
    re: /\b(?:list_calendar_tasks|create_calendar_task|update_calendar_task|delete_calendar_task|batch_create_calendar_tasks|set_reminder|cancel_reminder|list_reminders|read_logs|read_agent|list_agents|browser_act|browser_run|image_generate|video_generate|video_job_status|tts_speak|notify_owner)\b/g,
    penalty: 30,
    guidance: "禁止在面向用户的正文或忙态文案里直接暴露内部 snake_case 工具名。",
  },
];

const EMOJI_RE = /\p{Extended_Pictographic}/gu;

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function splitSentences(text: string): string[] {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .split(/[。！？!?\n]+/)
    .map((s) => s.replace(/^[\s\-•*·\d.、]+/, "").trim())
    .filter((s) => s.length >= 2);
}

function computeCv(lengths: number[]): number {
  if (lengths.length < 2) return 0;
  const mean = lengths.reduce((sum, v) => sum + v, 0) / lengths.length;
  if (mean <= 0) return 0;
  const variance = lengths.reduce((sum, v) => sum + (v - mean) ** 2, 0) / lengths.length;
  return Math.sqrt(variance) / mean;
}

export function evaluateHumanLikeness(text: string, opts: HumanLikenessOptions = {}): HumanLikenessReport {
  const trimmed = text.trim();
  const minScore = opts.minScore ?? DEFAULT_MIN_SCORE;
  const violations: HumanLikenessViolation[] = [];

  let naturalness = 100;
  let antiDisclaimer = 100;
  let completenessTone = 100;
  let personaFidelity = 100;
  let rhythmDiversity = 100;

  const collect = (
    patterns: ReadonlyArray<{ re: RegExp; penalty: number; guidance: string }>,
    kind: HumanLikenessViolationKind,
    bucket: "naturalness" | "antiDisclaimer" | "completenessTone" | "personaFidelity",
  ) => {
    for (const { re, penalty, guidance } of patterns) {
      re.lastIndex = 0;
      const seen = new Set<string>();
      for (const m of trimmed.matchAll(re)) {
        const evidence = m[0];
        if (!evidence || seen.has(evidence)) continue;
        seen.add(evidence);
        violations.push({ kind, penalty, evidence, guidance });
        if (bucket === "naturalness") naturalness -= penalty;
        else if (bucket === "antiDisclaimer") antiDisclaimer -= penalty;
        else if (bucket === "completenessTone") completenessTone -= penalty;
        else personaFidelity -= penalty;
      }
    }
  };

  if (!trimmed) {
    violations.push({
      kind: "empty_or_placeholder_fallback",
      penalty: 60,
      evidence: "(empty reply)",
      guidance: "回复不能为空白，应重试下一个健康候选模型。",
    });
    completenessTone -= 60;
    naturalness -= 60;
  } else {
    collect(EMPTY_OR_PLACEHOLDER_FALLBACK_PATTERNS, "empty_or_placeholder_fallback", "completenessTone");
  }

  collect(AI_SLOP_PATTERNS, "ai_slop_cliche", "naturalness");
  collect(COMPLIANCE_DISCLAIMER_PATTERNS, "compliance_disclaimer", "antiDisclaimer");
  collect(ROBOTIC_SELF_AUDIT_PATTERNS, "robotic_self_audit", "naturalness");
  collect(PREMATURE_BAILOUT_PATTERNS, "premature_bailout", "completenessTone");
  collect(SERVILE_OR_ROBOT_PERSONA_PATTERNS, "servile_or_robot_persona", "personaFidelity");
  collect(ENGINEERING_JARGON_LEAK_PATTERNS, "engineering_jargon_leak", "naturalness");

  const emojis = trimmed.match(EMOJI_RE);
  if (emojis && emojis.length > 0) {
    violations.push({
      kind: "emoji_violation",
      penalty: 15,
      evidence: emojis.slice(0, 4).join(" "),
      guidance: "产品规范禁用 emoji，保持克制自然的文字表达。",
    });
    personaFidelity -= 15;
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const bulletLines = lines.filter((l) => /^(?:[-*•·]|\d+[.)、])\s+/.test(l));
  const bulletRatio = lines.length > 0 ? bulletLines.length / lines.length : 0;

  if (!opts.allowStructuredList && lines.length >= MIN_LINES_FOR_BULLET_WALL && bulletRatio > MAX_BULLET_LINE_RATIO_CASUAL) {
    violations.push({
      kind: "rigid_bullet_wall",
      penalty: 12,
      evidence: `${bulletLines.length}/${lines.length} 行使用机械列表格式`,
      guidance: "日常汇报优先用自然短段落讲重点，不要每轮都堆满项目符号清单。",
    });
    rhythmDiversity -= 12;
  }

  const sentences = splitSentences(trimmed);
  const lengths = sentences.map((s) => s.length);
  const sentenceLengthCv = computeCv(lengths);

  if (!opts.casualShortReply && sentences.length >= MIN_SENTENCES_FOR_RHYTHM_CHECK && sentenceLengthCv < MIN_SENTENCE_LENGTH_CV) {
    violations.push({
      kind: "flat_sentence_cadence",
      penalty: 10,
      evidence: `连续 ${sentences.length} 句字数高度均匀（CV=${sentenceLengthCv.toFixed(2)}）`,
      guidance: "长短句错落搭配，避免节拍器式的工整 AI 句长。",
    });
    rhythmDiversity -= 10;
  }

  const totalPenalty = violations.reduce((sum, v) => sum + v.penalty, 0);
  const score = clampScore(100 - totalPenalty);
  const hasSevereBlocker = violations.some(
    (v) =>
      v.kind === "premature_bailout" ||
      v.kind === "compliance_disclaimer" ||
      v.kind === "servile_or_robot_persona" ||
      v.kind === "empty_or_placeholder_fallback" ||
      v.kind === "engineering_jargon_leak",
  );

  return {
    score,
    passed: score >= minScore && !hasSevereBlocker,
    charCount: trimmed.length,
    sentenceCount: sentences.length,
    sentenceLengthCv: Number(sentenceLengthCv.toFixed(3)),
    bulletRatio: Number(bulletRatio.toFixed(3)),
    violations,
    dimensions: {
      naturalness: clampScore(naturalness),
      antiDisclaimer: clampScore(antiDisclaimer),
      completenessTone: clampScore(completenessTone),
      personaFidelity: clampScore(personaFidelity),
      rhythmDiversity: clampScore(rhythmDiversity),
    },
  };
}
