import { plainProjectTask, PROJECT_BOT_LIMITS, type BotExecutionFields, type BotThinkingEffort } from "@herdr-pocket/protocol";

export const PROJECT_BOT_TOOL = "project_bot";
export type ProjectAction =
  | { kind: "create"; name: string; space: string; device?: string; specialty?: string }
  | { kind: "update"; name: string; patch: BotExecutionFields & { specialty?: string; soul?: string }; summary: string }
  | { kind: "rename"; name: string; next: string }
  | { kind: "delete"; name: string }
  | { kind: "handoff"; name: string; task: string }
  | { kind: "bind"; name: string; target: "space" | "session"; value: string; device?: string };
export type ProjectRequest = ProjectAction | { kind: "list" } | { kind: "clarify" } | { kind: "cancel" }
  | { kind: "progress"; name: string }
  | { kind: "confirm"; action: ProjectAction["kind"]; name: string };

const roles = "(?:协作助[理手]|项目助理|项目经理|(?:项目|协作)\\s*bot)";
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
const list = match("(?:(?:我(?:现在)?)?(?:有|查看|查询|列出|看看)(?:我的|所有的?|一下)?(?:哪些|全部)?" + roles
  + "|(?:我的)?" + roles + "(?:都有谁|有哪些|列表))");
const rename = match("(?:把|将)?" + roles + "\\s*(" + term + ")\\s*(?:重命名为|改名为|改名叫|改叫)\\s*(" + term + ")");
const remove = match("(?:删除掉?|删掉?|移除)\\s*" + roles + "\\s*(" + term + ")");
const bind = match("(?:把|将)?" + roles + "\\s*(" + term + ")\\s*(?:绑定|关联)(?:到)?(会话|工作区|工作空间|空间)\\s*(「[^「」]+」|“[^“”]+”|[\\p{L}\\p{N}:./_-]+)");
const confirm = match("确认(创建|删除|改名|关联|接力|修改)协作助理\\s*(" + term + ")");
const handoff = match("(?:让|请)?(?:@|" + roles + ")\\s*(" + term + ")\\s*接力[：:]\\s*(.+)");
const progress = match("(?:@|项目[:：]|" + roles + ")\\s*(" + term + ")\\s*(?:[，,]\\s*)?(?:目前|当前|现在)?的?(?:项目)?(?:进展|进度|状态)(?:是|如何|怎么样|怎样|到哪了|呢)?");
const actionLabel: Record<ProjectAction["kind"], string> = { create: "创建", bind: "关联", delete: "删除", update: "修改", rename: "改名", handoff: "接力" };
export function confirmationText(action: ProjectAction, display: string) {
  return "确认" + actionLabel[action.kind] + "协作助理「" + display + "」";
}

function token(raw: string, limit: number = PROJECT_BOT_LIMITS.maxNameChars) {
  const value = raw.replace(/^[「“]|[」”]$/gu, "");
  return value.length && value.length <= limit && value === value.trim() &&
    /^[\p{L}\p{N} ._:/-]+$/u.test(value) && !value.includes("://") ? value : "";
}

const roleTarget = "(?:把|将|让|给)?" + roles + "\\s*(" + term + ")\\s*的?\\s*";
const scopeDescription = "(?:[，,]\\s*(?:负责|专长是|擅长)([^，,。！？；;]+))?";
const freeCreate = match(operation + "\\s*" + roles + "[，, ]*(?:叫做?|取名为?|命名为)\\s*(" + term + ")" + scopeDescription);
const namedAssistant = match("(?:新建|创建|添加|建立)(?:一?[个位])?\\s*协作助[理手]\\s*(" + term + ")" + scopeDescription);
// Accept the name before the role, but never infer a destructive target from a bare name.
const namedTarget = match("((?:把|将|给|让|删除|删掉?|移除|停用|启用|恢复)?)\\s*(?:那位|那个)?(?:叫做?|名为)\\s*("
  + term + ")\\s*的\\s*" + roles + "(.*)");
const disable = match("(启用|恢复|启动|暂停|停用|禁用)\\s*" + roles + "\\s*(" + term + ")");
const modify = match(roleTarget + "(删除掉?|移除|删掉|删了|启用|恢复|启动|暂停|停用|禁用|跟随主助理|(?:改为|换成)跟随主助理)");
const attribute = match(roleTarget + "(专长|定位|工作原则|回复风格|SOUL|推理强度|推理|思考强度|模型)\\s*(?:调到|调为|调成|设为|设置为|改成|改为|换成|切换到|用|[:：])\\s*([^，,。？！；;]+)");
const cloud = match(roleTarget + "(?:模型)?(?:改用|换成|切换到|使用|用)\\s*(?:云端|服务商)\\s*(" + term + ")(?:的|[ /]+)(?:模型)?\\s*(" + term + ")");
const local = match(roleTarget + "(?:模型)?(?:改用|换成|切换到|使用|用)\\s*电脑\\s*(" + term + ")\\s*(?:上的|的|[ /]+)\\s*(?:引擎)?(" + term + ")\\s*(?:的|[ /]+)(?:模型)?\\s*(" + term + ")");
const strengths = new Map<string, BotThinkingEffort>([
  ["低", "low"], ["中", "medium"], ["中等", "medium"], ["高", "high"], ["极高", "xhigh"], ["超高", "xhigh"], ["默认", "default"],
  ["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "xhigh"], ["default", "default"],
]);

/** Parse one complete attribute or destination. The transport is explicit; a slash in a model id is not a provider separator. */
function parseCollabEdit(text: string): ProjectAction | undefined {
  const create = freeCreate.exec(text) ?? (!/绑定|关联|叫|取名|命名|负责|专长是|擅长/u.test(text.split(/[，,]/u)[0]!) ? namedAssistant.exec(text) : null);
  if (create && token(create[1]!)) {
    const specialty = create[2]?.trim();
    return { kind: "create", name: token(create[1]!), space: "", ...(specialty && { specialty }) };
  }
  const toggle = disable.exec(text);
  const edit = modify.exec(text);
  if (toggle || edit) {
    const name = token((toggle?.[2] ?? edit?.[1])!);
    const op = (toggle?.[1] ?? edit?.[2])!;
    if (!name) return;
    if (/删|移除/u.test(op)) return { kind: "delete", name };
    if (op.endsWith("跟随主助理")) return { kind: "update", name, patch: { executionMode: "follow_main" }, summary: "跟随主助理的模型" };
    const enabled = /^(启用|恢复|启动)$/u.test(op);
    return { kind: "update", name, patch: { enabled }, summary: enabled ? "启用" : "停用" };
  }
  const transport = cloud.exec(text) ?? local.exec(text);
  if (transport) {
    const [name, first, second, third] = transport.slice(1).map(raw => token(raw, PROJECT_BOT_LIMITS.maxFieldChars));
    if (!name || !first || !second || (transport[4] && !third)) return;
    return third
      ? { kind: "update", name, patch: { executionMode: "acp", acpDeviceId: first, acpHarness: second, acpModel: third },
        summary: "使用电脑「" + first + "」的 " + second + " · " + third }
      : { kind: "update", name, patch: { executionMode: "cloud", providerId: first, model: second },
        summary: "使用云端 " + first + " · " + second };
  }
  const change = attribute.exec(text);
  if (!change) return;
  const name = token(change[1]!);
  const value = change[3]!.trim();
  if (!name || !value) return;
  const key = change[2]!;
  const summary = key + "改为「" + value + "」";
  if (/推理|思考/u.test(key)) {
    const thinkingEffort = strengths.get(value.toLowerCase());
    return thinkingEffort && { kind: "update", name, patch: { thinkingEffort }, summary };
  }
  if (key === "模型") {
    const model = token(value, PROJECT_BOT_LIMITS.maxFieldChars);
    if (model === "跟随主助理") return { kind: "update", name, patch: { executionMode: "follow_main" }, summary };
    return model ? { kind: "update", name, patch: { model }, summary } : undefined;
  }
  return { kind: "update", name, patch: /专长|定位/u.test(key) ? { specialty: value } : { soul: value }, summary };
}

/** A complete command is a capability ceiling, never proof of identity. Anything
 * resembling a mixed or quoted management request cannot fall through to desktop tools. */
export function parseProjectRequest(raw: string, pending = false): ProjectRequest | undefined {
  // Gate before any flexible command grammar, including punctuation stripping:
  // a pasted document must not force a quadratic scan on the relay thread.
  const relayTask = raw.includes("接力") && (manage.test(raw) || raw.includes("@"));
  if (raw.length > PROJECT_BOT_LIMITS.maxFieldChars) {
    return relayTask || (manage.test(raw) && /建|配|设置|改名|改叫|重命名|绑定|关联|删除|移除|确认|添加|模型|推理|启用|停用|删|专长|暂停|云端|电脑/u.test(raw)) ? { kind: "clarify" } : undefined;
  }
  const text = raw.trim().replace(/[。？！?!.]+$/u, "");
  if (pending && /^(?:算了吧?|取消|先不(?:做|改|删)了?|不用了|停止)$/u.test(text)) return { kind: "cancel" };
  const relevant = manage.test(text) && /创建|新建|建(?:立|个|一)|添加|配置|设置|配(?:个|一)|改名|改叫|重命名|绑定|关联|删除|移除|确认|列出|哪些|查看|删|启用|启动|暂停|停用|禁用|恢复|推理|思考强度|模型|主助理|云端|电脑|专长|定位|工作原则|回复风格|SOUL|(?:给|为).*(?:建|配)/u.test(text);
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
  const sentence = text.replace(prefix, "");
  const targetByName = namedTarget.exec(sentence);
  const own = targetByName ? targetByName[1] + "协作助理" + targetByName[2] + targetByName[3] : sentence;
  const ask = progress.exec(own);
  if (ask && token(ask[1]!)) return { kind: "progress", name: token(ask[1]!) };
  if (list.test(own)) return { kind: "list" };
  if (!relevant) return;
  if (question || /(?:别|不要|先不|不用|暂不|取消|算了|能否|可否|是否|如果|然后|顺便|以及|另外|再帮|再给|或者|(?:并且?|再|同时)\s*(?:建|新建|创建|添加|删|停|启动|启用|打开|改|绑定|关联|执行|发|用))/u.test(own)) return clarify;
  const edited = parseCollabEdit(own);
  if (edited) return edited;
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
