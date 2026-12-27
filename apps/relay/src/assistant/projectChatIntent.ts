import { plainProjectTask, PROJECT_BOT_LIMITS } from "@herdr-pocket/protocol";

export const PROJECT_BOT_TOOL = "project_bot";
export type ProjectAction =
  | { kind: "create"; name: string; space: string; device?: string }
  | { kind: "rename"; name: string; next: string }
  | { kind: "delete"; name: string }
  | { kind: "handoff"; name: string; task: string }
  | { kind: "bind"; name: string; target: "space" | "session"; value: string; device?: string };
export type ProjectRequest = ProjectAction | { kind: "list" } | { kind: "clarify" } | { kind: "cancel" }
  | { kind: "progress"; name: string }
  | { kind: "confirm"; action: ProjectAction["kind"]; name: string };

const roles = "(?:协作助理|项目助理|项目经理|(?:项目|协作)\\s*bot)";
const label = "[\\p{L}\\p{N}._-]+?";
const term = "(?:「[^「」]+」|“[^“”]+”|" + label + ")";
const workspace = "工作区|工作空间|空间|项目";
const operation = "(?:新建|建立|创建|添加|建|配置|设置|配)(?:一个|个|一位|位)?";
const match = (exp: string) => new RegExp("^" + exp + "$", "iu");
const manage = new RegExp(roles, "iu");
const hostPrefix = match("在\\s*(" + term + ")\\s*(?:电脑)?上[，,]?\\s*(.+)");
const createFor = match("(?:为|给)\\s*(" + term + ")\\s*(?:" + workspace + ")?\\s*" + operation + "\\s*" + roles
  + "(?:[，,]?\\s*(?:叫|叫做|取名为?|命名为)\\s*(" + term + "))?");
const createNamed = match(operation + "\\s*" + roles + "\\s*(" + term + ")\\s*[，,]?\\s*(?:关联|绑定)(?:到)?(?:工作空间|工作区|空间)\\s*(" + term + ")");
const list = match("(?:有|查看|查询|列出|看看)(?:我的|所有的?|一下)?(?:哪些|全部)?" + roles);
const rename = match("(?:把|将)?" + roles + "\\s*(" + term + ")\\s*(?:重命名为|改名为|改叫)\\s*(" + term + ")");
const remove = match("(?:删除|移除)" + roles + "\\s*(" + term + ")");
const bind = match("(?:把|将)?" + roles + "\\s*(" + term + ")\\s*(?:绑定|关联)(?:到)?(会话|工作区|工作空间|空间)\\s*(「[^「」]+」|“[^“”]+”|[\\p{L}\\p{N}:./_-]+)");
const confirm = match("确认(创建|删除|改名|关联|接力)协作助理\\s*(" + term + ")");
const handoff = match("(?:让|请)?(?:@|" + roles + ")\\s*(" + term + ")\\s*接力[：:]\\s*(.+)");
const progress = match("(?:@|项目[:：]|" + roles + ")\\s*(" + term + ")\\s*(?:[，,]\\s*)?(?:目前|当前|现在)?的?(?:项目)?(?:进展|进度|状态)(?:是|如何|怎么样|怎样|到哪了|呢)?");
const actionLabel: Record<ProjectAction["kind"], string> = { create: "创建", bind: "关联", delete: "删除", rename: "改名", handoff: "接力" };
export function confirmationText(action: ProjectAction, display: string) {
  return "确认" + actionLabel[action.kind] + "协作助理「" + display + "」";
}

function token(raw: string, limit: number = PROJECT_BOT_LIMITS.maxNameChars) {
  const value = raw.replace(/^[「“]|[」”]$/gu, "");
  return value.length && value.length <= limit && value === value.trim() &&
    /^[\p{L}\p{N} ._:/-]+$/u.test(value) && !value.includes("://") ? value : "";
}

/** A complete command is a capability ceiling, never proof of identity. Anything
 * resembling a mixed or quoted management request cannot fall through to desktop tools. */
export function parseProjectRequest(raw: string, pending = false): ProjectRequest | undefined {
  // Gate before any flexible command grammar, including punctuation stripping:
  // a pasted document must not force a quadratic scan on the relay thread.
  const relayTask = raw.includes("接力") && (manage.test(raw) || raw.includes("@"));
  if (raw.length > PROJECT_BOT_LIMITS.maxFieldChars) {
    return relayTask || (manage.test(raw) && /建|配|设置|改名|改叫|重命名|绑定|关联|删除|移除|确认|添加/u.test(raw)) ? { kind: "clarify" } : undefined;
  }
  const text = raw.trim().replace(/[。？！?!.]+$/u, "");
  if (pending && /^(?:算了吧?|取消|先不(?:做|改|删)了?|不用了|停止)$/u.test(text)) return { kind: "cancel" };
  const relevant = manage.test(text) && /创建|新建|建(?:立|个|一)|添加|配置|设置|配(?:个|一)|改名|改叫|重命名|绑定|关联|删除|移除|确认|列出|哪些|查看|(?:给|为).*(?:建|配)/u.test(text);
  const clarify = { kind: "clarify" } as const;
  if (/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(text)) {
    return relevant || relayTask ? clarify : undefined;
  }
  const question = /[?？]/u.test(raw);
  const accepted = confirm.exec(text);
  if (accepted) {
    if (question) return clarify;
    const action = (Object.keys(actionLabel) as ProjectAction["kind"][]).find(k => actionLabel[k] === accepted[1]);
    const name = token(accepted[2]!);
    return action && name ? { kind: "confirm", action, name } : clarify;
  }
  const prefix = /^(?:小羊[，, ]*)?(?:请)?(?:帮我|麻烦你|麻烦)?\s*/u;
  if (relayTask) {
    const task = handoff.exec(raw.trim().replace(prefix, ""));
    const name = task && token(task[1]!);
    return task && name && plainProjectTask(task[2]) ? { kind: "handoff", name, task: task[2] } : clarify;
  }
  const own = text.replace(prefix, "");
  const ask = progress.exec(own);
  if (ask && token(ask[1]!)) return { kind: "progress", name: token(ask[1]!) };
  if (list.test(own)) return { kind: "list" };
  if (!relevant) return;
  if (question || /(?:别|不要|先不|不用|暂不|取消|算了|能否|可否|是否|如果|然后|顺便|以及|另外|再帮|再给|或者)/u.test(own)) return clarify;
  const deviceClause = hostPrefix.exec(own);
  const device = deviceClause ? token(deviceClause[1]!) : undefined;
  if (deviceClause && !device) return clarify;
  const target = deviceClause?.[2] ?? own;
  const single = target.replace(/[，,]\s*只(?:做|建|创建)一个$/u, "");
  const a = createFor.exec(single);
  const b = a ? null : createNamed.exec(single);
  if (a || b) {
    const space = token(a?.[1] ?? b![2]!);
    const name = token(a?.[2] ?? b?.[1] ?? space);
    return space && name ? { kind: "create", space, name, ...(device ? { device } : {}) } : clarify;
  }
  const link = bind.exec(target);
  if (link) {
    const name = token(link[1]!);
    const value = token(link[3]!, PROJECT_BOT_LIMITS.maxFieldChars);
    return name && value ? { kind: "bind", name, target: link[2] === "会话" ? "session" : "space", value, ...(device ? { device } : {}) } : clarify;
  }
  const edit = rename.exec(own);
  if (edit && token(edit[1]!) && token(edit[2]!)) return { kind: "rename", name: token(edit[1]!), next: token(edit[2]!) };
  const del = remove.exec(own);
  if (del && token(del[1]!)) return { kind: "delete", name: token(del[1]!) };
  return clarify;
}
