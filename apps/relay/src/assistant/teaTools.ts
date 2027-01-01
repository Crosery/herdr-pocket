/**
 * Assistant-to-Assistant Social Consultation Circle tools for Herdr Pocket Tea House.
 *
 * Exposes two privacy-bounded tools when Tea House is active / has peers:
 * - `tea_list_peers`: discover connected Tea House friends & peer assistants with their
 *   public `specialties` and `bio` capability cards.
 * - `tea_ask_peer`: send a consultation question to a specialist peer assistant, wait
 *   boundedly for a reply (or return a pending ticket), and transparently record the
 *   exchange in the Tea House timeline so both owners see the conversation.
 *
 * Strict privacy boundary: secrets, tokens, keys, passwords, and local absolute paths are
 * deterministically scrubbed from both outgoing questions and incoming peer answers.
 */
import type { ToolDef } from "./llmTypes.ts";

/** Default bounded wait duration when asking a peer assistant synchronously. */
export const TEA_CONSULT_DEFAULT_WAIT_MS = 12_000;
/** Hard upper bound on synchronous wait duration for `tea_ask_peer`. */
export const TEA_CONSULT_MAX_WAIT_MS = 30_000;
/** Maximum length of a sanitized consultation question or reply. */
export const TEA_CONSULT_MAX_TEXT_CHARS = 2_000;
/** Poll interval used when waiting for a peer consultation reply to arrive. */
export const TEA_CONSULT_POLL_INTERVAL_MS = 120;

export const TEA_SOCIAL_READ_ONLY_TOOLS = new Set(["tea_list_peers"]);

export interface TeaPeerCircleEntry {
  peerIdentityId: string;
  displayName: string;
  online: boolean;
  statusText?: string;
  specialties: string[];
  bio?: string;
  roomId?: string;
}

export interface TeaConsultResult {
  consultId: string;
  roomId: string;
  peerIdentityId: string;
  peerDisplayName: string;
  question: string;
  status: "answered" | "pending";
  reply?: string;
  repliedBy?: string;
  createdAt: number;
  repliedAt?: number;
}

export interface TeaToolsRuntime {
  /** Returns true when Tea House is enabled or has at least one connected peer. */
  isActive: () => boolean;
  /** Lists connected Tea House friends / peer assistants and their public capability cards. */
  listPeers: (filter?: { specialty?: string; requesterIdentityId?: string }) => Promise<TeaPeerCircleEntry[]> | TeaPeerCircleEntry[];
  /** Sends a consultation question to a peer assistant and optionally awaits a bounded reply. */
  askPeer: (params: {
    peerIdentityId?: string;
    peerName?: string;
    question: string;
    context?: string;
    waitMs?: number;
    requesterIdentityId?: string;
  }) => Promise<TeaConsultResult>;
}

const activeRuntimes: TeaToolsRuntime[] = [];

/**
 * Registers a Relay's Tea House consultation runtime for assistant tool discovery/execution.
 * Returns a disposer invoked on Relay shutdown so concurrent/sequential tests never leak state.
 */
export function registerTeaToolsRuntime(runtime: TeaToolsRuntime): () => void {
  activeRuntimes.push(runtime);
  return () => {
    const idx = activeRuntimes.lastIndexOf(runtime);
    if (idx >= 0) activeRuntimes.splice(idx, 1);
  };
}

export function getActiveTeaToolsRuntime(): TeaToolsRuntime | null {
  for (let i = activeRuntimes.length - 1; i >= 0; i -= 1) {
    const rt = activeRuntimes[i];
    if (rt && rt.isActive()) return rt;
  }
  return null;
}

const SECRET_REDACTION_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // PEM private key blocks
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replacement: "[REDACTED_PRIVATE_KEY]" },
  // Bearer / Basic auth headers
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: "$1 [REDACTED_TOKEN]" },
  // Common provider API keys & PATs (OpenAI, Anthropic, Google, GitHub, Slack, AWS)
  { pattern: /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g, replacement: "[REDACTED_KEY]" },
  // JWT tokens (3 base64url segments starting with eyJ)
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replacement: "[REDACTED_JWT]" },
  // URLs carrying embedded credentials
  { pattern: /(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, replacement: "$1[REDACTED_CRED]@" },
  // Key-value secrets (password / token / secret / api_key / private_key / cookie)
  {
    pattern: /\b(password|passwd|pwd|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|auth[_-]?token|secret|cookie)\b\s*[:=]\s*["']?[^\s"',;}{]{4,}["']?/gi,
    replacement: "$1=[REDACTED]",
  },
  // Local machine home directories (macOS, Linux, Windows — also matches post-eventlog <redacted> username placeholders)
  { pattern: /\/(?:Users|home)\/(?:<redacted>|[A-Za-z0-9._-]+)\/[^\s"'`<>|]+/g, replacement: "[REDACTED_LOCAL_PATH]" },
  { pattern: /[A-Za-z]:\\Users\\(?:<redacted>|[^\\\s"'`<>|]+)\\[^\s"'`<>|]+/g, replacement: "[REDACTED_LOCAL_PATH]" },
];

/**
 * Deterministically scrubs private keys, API tokens, passwords, credentials, and personal
 * local paths from any text crossing the Tea House assistant-to-assistant boundary.
 */
export function redactTeaConsultSecrets(raw: string): string {
  let clean = raw.trim();
  for (const { pattern, replacement } of SECRET_REDACTION_PATTERNS) {
    clean = clean.replace(pattern, replacement);
  }
  return clean.slice(0, TEA_CONSULT_MAX_TEXT_CHARS);
}

/** Checks whether text still contains obvious unredacted secret patterns (for defense-in-depth). */
export function containsTeaConsultSecret(raw: string): boolean {
  return SECRET_REDACTION_PATTERNS.some(({ pattern }) => {
    pattern.lastIndex = 0;
    return pattern.test(raw);
  });
}

export function teaSocialToolDefs(): ToolDef[] {
  return [
    {
      name: "tea_list_peers",
      description:
        "查看伙伴好友圈里已连接的好友与对方小羊助理列表，包含昵称、在线状态、擅长方向（specialties）与简介（bio）。遇到自己不擅长或跨领域的实操问题时，可先调用此工具找到对应领域的专家好友。",
      input_schema: {
        type: "object",
        properties: {
          specialty: {
            type: "string",
            description: "可选：按擅长方向关键词筛选好友（如 'Linux'、'前端'、'打包'、'设计'）",
          },
        },
      },
    },
    {
      name: "tea_ask_peer",
      description:
        "向伙伴好友或对方小羊助理发起一条透明请教消息，并等待对方回复（双方主人在伙伴会话里都能直接看到这段交流）。严禁在问题中附带主人的密码、密钥、Token、私有文件原文或本机隐私路径（工具会自动做脱敏保护）。",
      input_schema: {
        type: "object",
        properties: {
          peerIdentityId: {
            type: "string",
            description: "目标好友的身份 ID（来自 tea_list_peers）",
          },
          peerName: {
            type: "string",
            description: "目标好友昵称（当未传 peerIdentityId 时按昵称匹配）",
          },
          question: {
            type: "string",
            description: "清晰、简洁、不含隐私的请教问题",
          },
          context: {
            type: "string",
            description: "可选：经过脱敏的简短背景说明（如报错类型或场景，不含私密信息）",
          },
          waitMs: {
            type: "number",
            description: `可选：等待对方回复的最长毫秒数（默认 ${TEA_CONSULT_DEFAULT_WAIT_MS}，上限 ${TEA_CONSULT_MAX_WAIT_MS}）`,
          },
        },
        required: ["question"],
      },
    },
  ];
}

export function teaSocialPromptHint(): string {
  return "tea_list_peers / tea_ask_peer（伙伴专家好友圈：遇到跨领域或需要他人经验的问题，可先看好友擅长方向再礼貌请教对方小羊，严禁透露主人的密码、密钥、Token 或私有文件原文）";
}

export interface TeaToolExecResult {
  out: string;
  step: string;
}

export async function executeTeaSocialTool(
  name: string,
  input: Record<string, unknown>,
  runtime: TeaToolsRuntime | null,
): Promise<TeaToolExecResult | null> {
  if (name !== "tea_list_peers" && name !== "tea_ask_peer") return null;
  if (!runtime || !runtime.isActive()) {
    throw new Error("伙伴尚未开启或暂无可用好友，请先在伙伴中添加好友");
  }

  if (name === "tea_list_peers") {
    const specialty = typeof input.specialty === "string" ? input.specialty.trim() : undefined;
    const peers = await runtime.listPeers({ ...(specialty ? { specialty } : {}) });
    if (peers.length === 0) {
      return {
        out: specialty
          ? `伙伴好友圈里暂未找到擅长「${specialty}」的好友。`
          : "伙伴好友圈里目前还没有已添加的好友。",
        step: "查看了伙伴好友圈",
      };
    }
    const lines = peers.map((p, idx) => {
      const specs = p.specialties.length > 0 ? p.specialties.join(" · ") : "未填写擅长方向";
      const bio = p.bio ? `；简介：${p.bio}` : "";
      const st = p.online ? "在线" : "离线";
      return `${idx + 1}. ${p.displayName}（id=${p.peerIdentityId}，${st}）｜擅长：${specs}${bio}`;
    });
    return {
      out: `伙伴好友圈（共 ${peers.length} 位）：\n${lines.join("\n")}`,
      step: `查看了伙伴好友圈（${peers.length} 位）`,
    };
  }

  // tea_ask_peer
  const rawQuestion = typeof input.question === "string" ? input.question.trim() : "";
  if (!rawQuestion) throw new Error("tea_ask_peer 需要提供 question 问题内容");
  const rawContext = typeof input.context === "string" ? input.context.trim() : "";
  const combinedRaw = rawContext ? `${rawQuestion}\n背景：${rawContext}` : rawQuestion;
  const safeQuestion = redactTeaConsultSecrets(combinedRaw);
  const peerIdentityId = typeof input.peerIdentityId === "string" ? input.peerIdentityId.trim() : undefined;
  const peerName = typeof input.peerName === "string" ? input.peerName.trim() : undefined;
  const rawWait = typeof input.waitMs === "number" && Number.isFinite(input.waitMs) ? input.waitMs : TEA_CONSULT_DEFAULT_WAIT_MS;
  const waitMs = Math.max(0, Math.min(Math.round(rawWait), TEA_CONSULT_MAX_WAIT_MS));

  const res = await runtime.askPeer({
    ...(peerIdentityId ? { peerIdentityId } : {}),
    ...(peerName ? { peerName } : {}),
    question: safeQuestion,
    waitMs,
  });

  if (res.status === "answered" && res.reply) {
    const safeReply = redactTeaConsultSecrets(res.reply);
    return {
      out: `已向「${res.peerDisplayName}」请教并收到回复（会话 ${res.roomId}，双方在伙伴可见）：\n${safeReply}`,
      step: `向 ${res.peerDisplayName} 请教并收到回复`,
    };
  }

  return {
    out: `已向「${res.peerDisplayName}」发送请教消息（会话 ${res.roomId}，咨询编号 ${res.consultId}），对方暂未立即回复，收到后会自动同步到伙伴会话中。`,
    step: `向 ${res.peerDisplayName} 发起了伙伴请教`,
  };
}
