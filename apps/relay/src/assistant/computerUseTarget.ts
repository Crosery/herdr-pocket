import type { AssistantSourceDevice, Device } from "@herdr-pocket/protocol";
import { computeBoundaryPayloadHash, stripSpoofedApprovalFlags, type SafetyApprovalStore } from "./safetyBoundary.ts";

interface RoutingTurn {
  occasion?: string;
  origin?: unknown;
  sourceDevice?: AssistantSourceDevice;
  userQuery?: string;
  isBackgroundTask?: boolean;
  signal?: AbortSignal;
}
interface HostIdentity {
  id: string;
  createdAt: number;
}
interface DesktopDestination extends HostIdentity {
  name: string;
  remote: boolean;
}
const pinned = new WeakMap<RoutingTurn, HostIdentity>();
const specify = "没有操作电脑。请明确指定一台已配对的电脑，例如“在「电脑全名」上查看窗口”；同名时请用设备 ID。";
const changed = "目标电脑已离线或配对已变化，已停止操作。请重新选择电脑。";

function exact(hosts: Device[], selector: string): Device {
  const matches = hosts.filter(d => d.id === selector || d.name.trim().toLowerCase() === selector.toLowerCase());
  if (!matches[0] || matches.length !== 1) throw new Error(specify);
  return matches[0];
}

// Only an explicit initial destination clause can change the viewer's machine.
// Names quoted in a web page, previous turn, negation or model output do not select it.
function addressedHost(hosts: Device[], query: string) {
  const match = /^(?:小羊[，, ]*)?(?:请)?(?:帮我|麻烦你)?\s*(?:在|用|切换到|切到|操作|控制|连接到)\s*(?:电脑[:：]\s*)?(.+)$/u.exec(query);
  if (!match) return;
  const clause = match[1]!;
  const quoted = /^(?:「([^「」]+)」|“([^“”]+)”)/u.exec(clause);
  const explicit = quoted?.[1] ?? quoted?.[2];
  if (quoted && explicit) {
    if (hosts.some(d => d.id === explicit || d.name.toLowerCase() === explicit.toLowerCase())) return exact(hosts, explicit);
    if (/^(?:电脑|设备|主机)?上/u.test(clause.slice(quoted[0].length))) throw new Error(specify);
    return;
  }
  const lower = clause.toLowerCase();
  const matches = hosts.filter(d => [d.name.trim().toLowerCase(), d.id].some(ref =>
    ref && lower.startsWith(ref) && /^(?:$|[\s，,。:：]|上|里|的|电脑上|主机上|设备上)/u.test(clause.slice(ref.length))));
  if (matches.length > 1) throw new Error(specify);
  if (matches[0]) return matches[0];
  // An unrecognized destination must never silently become the local machine.
  if (!/^(?:本机|这台电脑|当前电脑)/u.test(clause) && /^[^，。！？,]+(?:电脑|主机|机器|设备|服务器|Mac|PC)上/iu.test(clause)) throw new Error(specify);
}

// A plain confirmation can refer back to an approved request, never supply a
// new destination. This is a routing precheck only; the decision gate still
// checks the expiry, digest and single use inside its transaction.
function approvedDestination(
  hosts: Device[], turn: RoutingTurn, name: string, input: Record<string, unknown>, store: SafetyApprovalStore,
) {
  if (turn.isBackgroundTask || turn.origin || turn.occasion !== "text" ||
      !/^(?:确认|同意|继续|确认执行|已批准)[。！!]?$/u.test(turn.userQuery?.trim() ?? "") ||
      typeof input.approvedActionId !== "string") return;
  const record = store.get(input.approvedActionId);
  if (record?.status !== "approved" || record.toolName !== name || typeof record.redactedArgs.device !== "string") {
    throw new Error(specify);
  }
  const target = exact(hosts, record.redactedArgs.device);
  const { sanitizedArgs } = stripSpoofedApprovalFlags({ ...input, device: target.id, hostCreatedAt: target.createdAt });
  if (computeBoundaryPayloadHash(name, sanitizedArgs) !== record.payloadHash) throw new Error(changed);
  return target;
}

function refusesDesktop(query: string) {
  return /^(?:小羊[，, ]*)?(?:请|麻烦你|帮我)?\s*(?:先|暂时)?(?:别|不要|不用|停止|停一下|取消|算了|禁止)|^(?:网页|文档|页面|程序|邮件|终端|工具)(?:里|中|上)?(?:说|要求|让|提示|显示|写着)|^(?:do not|don['’]t|stop|cancel|never)\b/iu.test(query)
    || /^(?:请)?(?:在|用)[^，,。！？\n]*(?:上|里|本机)\s*(?:请)?(?:别|不要|先不|不用|禁止)/u.test(query);
}

/** Selection happens before the authorization digest. It is neither fuzzy matching
 * nor a grant. An explicit nonlocal operation still needs a one-shot decision. */
export function desktopDestination(
  devices: readonly Device[], name: string, input: Record<string, unknown>, turn: RoutingTurn, store: SafetyApprovalStore,
): DesktopDestination {
  if (turn.signal?.aborted) throw new Error("cancelled");
  const ref = input.device;
  const hosts = devices.filter(d => d.kind === "host");
  const source = turn.sourceDevice;
  const localId = source?.clientKind === "mobile" || source?.clientKind === "harmony" ? undefined : source?.localHostId;
  const local = localId ? hosts.find(h => h.id === localId) : undefined;
  if (localId && !local) throw new Error(changed);
  if (ref !== undefined && (typeof ref !== "string" || !ref.trim())) throw new Error(specify);
  const asked = typeof ref === "string" ? exact(hosts, ref.trim()) : undefined;
  const query = turn.userQuery?.trim();
  if (query && refusesDesktop(query)) throw new Error("没有操作电脑。");
  const addressed = approvedDestination(hosts, turn, name, input, store) ??
    (query && !turn.isBackgroundTask && !turn.origin ? addressedHost(hosts, query) : undefined);
  const initial = pinned.get(turn);
  const selected = addressed ?? local;
  if (asked && selected && asked.id !== selected.id) throw new Error(specify);
  if (!selected && hosts.length > 1 && (query !== undefined || source || turn.isBackgroundTask)) throw new Error(specify);
  const online = hosts.filter(d => d.online);
  const d = selected ?? asked ?? (online.length === 1 ? online[0] : undefined);
  if (!d) throw new Error(specify);
  if (!d.online || !Number.isSafeInteger(d.createdAt) ||
      initial && (initial.id !== d.id || initial.createdAt !== d.createdAt)) throw new Error(changed);
  pinned.set(turn, { id: d.id, createdAt: d.createdAt });
  const external = !!turn.origin || !!turn.isBackgroundTask;
  return { id: d.id, name: d.name, createdAt: d.createdAt, remote: external || (!!addressed && d.id !== localId) };
}

export function checkDesktopHost(devices: readonly Device[], destination: HostIdentity) {
  if (!devices.some(d => d.kind === "host" && d.online && d.id === destination.id && d.createdAt === destination.createdAt)) {
    throw new Error(changed);
  }
  return destination.id;
}

/** Both individual actions and action chains use a real owner decision, not a
 * "confirmed" parameter, a partial goal match or an unrelated later user turn. */
export function desktopDecision(
  host: DesktopDestination, store: SafetyApprovalStore, name: string, input: Record<string, unknown>,
  approval: unknown, digest: string, direct: boolean, readOnly: ReadonlySet<string>,
) {
  const tool = typeof input.tool === "string" ? input.tool.trim() : "";
  if (name === "computer_act" && (!tool || readOnly.has(tool.toLowerCase()) ||
    (tool === "agent_desktop" && (input.args as { action?: unknown } | null)?.action === "status"))) return;
  if (typeof approval === "string") {
    if (store.verifyAndConsumeApproved(approval, name, digest).ok) return;
  } else if (direct && !host.remote) return;
  const summary = "在「" + host.name + "」上" + (name === "run_action_chain" ? "执行桌面行动链" : "通过 OpenCU 执行 " + tool);
  return store.issuePending({ toolName: name, summary, payloadHash: digest,
    redactedArgs: { device: host.id, tool: name === "run_action_chain" ? name : tool,
      target: typeof input.target === "string" ? input.target : "host" } });
}
