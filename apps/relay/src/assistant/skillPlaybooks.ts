/**
 * Layer 3B — On-Demand Lazy-Loaded Skill Playbooks (`skills/*.md`).
 *
 * Playbook markdown files are NEVER injected into static base prompts (`base.md`,
 * `text.md`, `woken.md`), preserving prompt byte budgets and prefix cache hit rates.
 * Reads strictly via `O_NOFOLLOW` FD + UTF-8 byte boundary truncation.
 */
import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ASSISTANT_FIVE_LAYER_LIMITS, type AssistantSkillPlaybook } from "@herdr-pocket/protocol";

const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
const SKILL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const DEFAULT_MAX_AUTO_MATCHES = 2;
const UTF8_CONT_BYTE_MASK = 0xc0;
const UTF8_CONT_BYTE_VAL = 0x80;
const UTF8_MAX_BYTES_PER_CHAR = 4;
const UTF8_ASCII_MASK = 0x80;
const UTF8_2BYTE_MASK = 0xe0;
const UTF8_2BYTE_LEAD = 0xc0;
const UTF8_3BYTE_MASK = 0xf0;
const UTF8_3BYTE_LEAD = 0xe0;
const UTF8_4BYTE_MASK = 0xf8;
const UTF8_4BYTE_LEAD = 0xf0;
const BUILTIN_SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), "skills");

interface BuiltinSkillDescriptor {
  id: string; title: string; summary: string; triggers: string[]; intentRe: RegExp;
}

const BUILTIN_SKILL_CATALOG: readonly BuiltinSkillDescriptor[] = [
  {
    id: "pr-review",
    title: "PR 代码评审",
    summary: "评审 Pull Request、代码 diff、边界缺陷与回归测试覆盖。",
    triggers: ["PR", "Pull Request", "代码评审", "review diff", "合入前检查"],
    intentRe: /(?:review\s+(?:this\s+)?pr|\bpr\b.*(?:评审|审查|review|检查|diff)|代码评审|代码审查|code\s+review|看下这个\s*diff|合入前检查)/i,
  },
  {
    id: "web-research",
    title: "多源联网调研",
    summary: "拆解多维检索问题、交叉验证一手资料并输出带引用的对比结论。",
    triggers: ["深度调研", "竞品调研", "多源资料", "web research", "技术调研"],
    intentRe: /(?:深度调研|技术调研|资料调研|多源调研|调研一下|查资料对比|web\s*research|research\s+report)/i,
  },
  {
    id: "service-ops",
    title: "宿主机托管服务运维",
    summary: "登记、启停、重启与排查宿主机后台托管守护服务及日志。",
    triggers: ["托管服务", "后台服务", "守护进程", "assistant_service", "launchd", "systemd"],
    intentRe: /(?:托管服务|后台常驻服务|守护进程|注册.*服务|重启.*服务|停止.*服务|服务日志|assistant[_.]service|launchd|systemd)/i,
  },
  {
    id: "incident-triage",
    title: "故障告警排查",
    summary: "针对线上报错、告警事件、Webhook 告警或条件 Hook 触发执行根因分诊。",
    triggers: ["故障排查", "告警分诊", "线上报错", "incident triage", "根因分析"],
    intentRe: /(?:故障排查|告警排查|告警分诊|线上报错|事故分诊|根因分析|incident\s+triage|triage\s+alert)/i,
  },
];

/** Truncates a UTF-8 buffer strictly <= `maxBytes` without splitting any multi-byte UTF-8 sequence. */
export function truncateUtf8BufferCleanly(buf: Buffer, maxBytes: number): string {
  let end = Math.min(buf.length, Math.max(0, maxBytes));
  if (end === 0) return "";
  let lead = end - 1;
  while (lead > 0 && (buf[lead]! & UTF8_CONT_BYTE_MASK) === UTF8_CONT_BYTE_VAL && end - lead < UTF8_MAX_BYTES_PER_CHAR) {
    lead -= 1;
  }
  const b = buf[lead]!;
  const expectedLen =
    (b & UTF8_ASCII_MASK) === 0 ? 1
      : (b & UTF8_2BYTE_MASK) === UTF8_2BYTE_LEAD ? 2
        : (b & UTF8_3BYTE_MASK) === UTF8_3BYTE_LEAD ? 3
          : (b & UTF8_4BYTE_MASK) === UTF8_4BYTE_LEAD ? 4 : 1;
  if (end - lead < expectedLen) end = lead;
  return buf.subarray(0, end).toString("utf8");
}

export interface SkillPlaybookRegistryOptions {
  builtinDir?: string;
  workspaceSkillsDir?: string;
}

export class SkillPlaybookRegistry {
  private readonly builtinDir: string;
  private readonly workspaceSkillsDir?: string;
  private readonly cache = new Map<string, AssistantSkillPlaybook>();
  private readonly loadedIds = new Set<string>();

  constructor(opts: SkillPlaybookRegistryOptions = {}) {
    this.builtinDir = resolve(opts.builtinDir ?? BUILTIN_SKILLS_DIR);
    this.workspaceSkillsDir = opts.workspaceSkillsDir ? resolve(opts.workspaceSkillsDir) : undefined;
  }

  list(): Array<Omit<AssistantSkillPlaybook, "content" | "byteLength">> {
    return BUILTIN_SKILL_CATALOG.map((d) => ({
      id: d.id, title: d.title, summary: d.summary, triggers: [...d.triggers], source: "builtin" as const,
    }));
  }

  getLoadedIds(): string[] { return [...this.loadedIds]; }

  /** Reads up to `maxSkillPlaybookBytes` strictly via `O_NOFOLLOW` FD and canonical directory containment. */
  private readBoundedMarkdown(dir: string, id: string): string | null {
    const filePath = join(dir, `${id}.md`);
    if (!existsSync(filePath)) return null;
    let fd = -1;
    try {
      const rootReal = realpathSync(dir);
      const fileReal = realpathSync(filePath);
      const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
      if (!fileReal.startsWith(prefix)) return null;

      fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
      const st = fstatSync(fd);
      if (!st.isFile() || st.size === 0) return null;
      const cap = ASSISTANT_FIVE_LAYER_LIMITS.maxSkillPlaybookBytes;
      const toRead = Math.min(st.size, cap);
      const buf = Buffer.alloc(toRead);
      let offset = 0;
      while (offset < toRead) {
        const n = readSync(fd, buf, offset, toRead - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
      const raw = truncateUtf8BufferCleanly(buf.subarray(0, offset), cap).replace(/\r\n/g, "\n").trim();
      return raw || null;
    } catch {
      return null;
    } finally {
      if (fd >= 0) try { closeSync(fd); } catch { /* ignore */ }
    }
  }

  load(rawId: string): AssistantSkillPlaybook | null {
    const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
    if (!SKILL_ID_RE.test(id)) return null;
    const cached = this.cache.get(id);
    if (cached) return { ...cached, triggers: [...cached.triggers] };

    const descriptor = BUILTIN_SKILL_CATALOG.find((d) => d.id === id);
    if (this.workspaceSkillsDir) {
      const wsContent = this.readBoundedMarkdown(this.workspaceSkillsDir, id);
      if (wsContent) {
        const playbook: AssistantSkillPlaybook = {
          id, title: descriptor?.title ?? id,
          summary: descriptor?.summary ?? `工作区自定义作业手册 ${id}`,
          triggers: descriptor ? [...descriptor.triggers] : [id],
          content: wsContent, source: "workspace", byteLength: Buffer.byteLength(wsContent, "utf8"),
        };
        this.cache.set(id, playbook);
        this.loadedIds.add(id);
        return { ...playbook, triggers: [...playbook.triggers] };
      }
    }

    if (!descriptor) return null;
    const content = this.readBoundedMarkdown(this.builtinDir, id);
    if (!content) return null;
    const playbook: AssistantSkillPlaybook = {
      id: descriptor.id, title: descriptor.title, summary: descriptor.summary,
      triggers: [...descriptor.triggers], content, source: "builtin",
      byteLength: Buffer.byteLength(content, "utf8"),
    };
    this.cache.set(id, playbook);
    this.loadedIds.add(id);
    return { ...playbook, triggers: [...playbook.triggers] };
  }

  matchForQuery(query: string, maxMatches = DEFAULT_MAX_AUTO_MATCHES): AssistantSkillPlaybook[] {
    const clean = typeof query === "string" ? query.trim() : "";
    if (!clean) return [];
    const cap = Math.max(1, Math.min(maxMatches, ASSISTANT_FIVE_LAYER_LIMITS.maxSkillPlaybooks));
    const matched: AssistantSkillPlaybook[] = [];
    for (const desc of BUILTIN_SKILL_CATALOG) {
      if (!desc.intentRe.test(clean)) continue;
      const loaded = this.load(desc.id);
      if (loaded) matched.push(loaded);
      if (matched.length >= cap) break;
    }
    return matched;
  }

  buildDynamicContextForQuery(query: string): string {
    const matched = this.matchForQuery(query);
    if (matched.length === 0) return "";
    return ["## 本轮按需加载的作业手册", ...matched.map((p) => p.content)].join("\n\n");
  }
}
