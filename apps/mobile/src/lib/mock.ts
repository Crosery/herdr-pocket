/**
 * In-memory fake relay used when the server URL is `mock://demo`.
 * Lets the whole UI be demoed without a relay or a computer.
 */
import { createDemoRestoreSettings } from "./restoreSettings.ts";
import { handleMockTerminalPutRpc } from "./mockPut.ts";
import { planDemoAssistantTurn } from "./mockAssistantBrain.ts";
import {
  applyDemoTerminalKeys,
  createInitialDemoChoiceMenus,
  renderDemoTerminalScreen,
  type DemoChoiceMenu,
} from "./mockTerminalLifecycle.ts";
import {
  buildMockHostMetrics,
  buildMockQuotaSets,
  buildMockQuotasForAgent,
  getMobileMockRegisteredAccounts,
} from "./mockHostMetricsAndQuotas.ts";
import {
  DEMO_PORTAL_DEFAULT_ID,
  DEMO_PORTAL_DEFAULT_TITLE,
  DEMO_PORTAL_DEFAULT_URL,
  DEMO_PORTAL_HEIGHT,
  DEMO_PORTAL_HONEST_LABEL,
  DEMO_PORTAL_WIDTH,
  DemoPortalEngine,
} from "./mockDemoPortalFrame.ts";
import {
  createDemoToolUpdates,
  livePeer,
  matchesSwitchTarget,
  OMP_MODEL_ROLES,
  type OmpModelRole,
  normalizeSwitchHarness,
  stripModelEffortSuffix,
  type ModelSwitchTarget,
  agentKey,
  canonicalUnifloHarnessId,
  demoCodexModels,
  resolveThinkingLevelsForModel,
  getRewindCapabilityInfo,
  pairLink,
  parseConvPos,
  rowsChange,
  sortQuotasForAgent,
  type Agent,
  type AgentQuotaBar,
  type AssistantConfirm,
  type AssistantImageUploadInput,
  type AssistantItem,
  type AssistantItemAttachment,
  type AssistantSettings,
  type AssistantSourceDevice,
  type AssistantSourceDeviceHint,
  type AssistantState,
  type LiveAvatarRigConfigV1,
  type Reminder,
  type AgentStatus,
  type ConvEvent,
  type Device,
  type DeviceKind,
  type FileEntry,
  type HostMetrics,
  type HostPortalCapabilities,
  type HostQuotasResult,
  type HostSubscriptionAccount,
  type JoinRequest,
  type ManagedAccountProvider,
  type Notice,
  type PairCode,
  type PairResponse,
  type RegisteredAccountView,
  type PortalFileTicket,
  type PortalFramePayload,
  type PortalInputAction,
  type PortalItem,
  type PortalKind,
  type PortalStreamEvent,
  type RemoteWindowInfo,
  type RpcMethod,
  type RpcParams,
  type StatusIndicatorSkin,
  type StreamKind,
  type SubSession,
  type TerminalRowsEvent,
  type TerminalStreamParams,
  type WorkspaceTask,
} from "@herdr-pocket/protocol";
import { useLive, useSettings } from "./store";
import type { Link } from "./relay";

export function isMockServer(server: string | null | undefined): boolean {
  return Boolean(server && server.startsWith("mock://"));
}

/**
 * `mock://perf`: the demo at a heavy user's size, for checking scrolling and theme changes on a
 * phone: about 50 agents on three computers, a long first conversation with tool runs, an assistant
 * history, and snapshots that arrive as new objects every few seconds like a real relay's.
 */
const PERF_SERVER = "mock://perf";
const perfDemo = () => useSettings.getState().server === PERF_SERVER;

/** What demo invite links point at: a placeholder address, so screenshots show nothing real. */
export const MOCK_PUBLIC_URL = "https://pocket.example.com";

const now = () => Date.now();
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const QUOTA_WINDOW_5H_MINUTES = 5 * 60;
const QUOTA_WINDOW_7D_MINUTES = 7 * 24 * 60;
const QUOTA_WINDOW_30D_MINUTES = 30 * 24 * 60;

const HOST_A = "dev_macbook";
const HOST_B = "dev_cloud_vps";
const HOST_C = "dev_studio";

function makeDevices(): Device[] {
  const t = now();
  return [
    { id: HOST_A, name: "我的 MacBook", kind: "host", platform: "darwin", online: true, createdAt: t - 9 * 86_400_000, lastSeenAt: t, sources: ["hc", "herdr", "uniflo"], version: "0.1.0" },
    { id: HOST_B, name: "云服务器", kind: "host", platform: "linux", online: true, createdAt: t - 4 * 86_400_000, lastSeenAt: t - 20_000, sources: ["hc", "uniflo"], version: "0.1.0" },
    ...(perfDemo() ? [{ id: HOST_C, name: "工作室台式机", kind: "host", platform: "linux", online: true, createdAt: t - 6 * 86_400_000, lastSeenAt: t, sources: ["hc", "uniflo"], version: "0.1.0" } satisfies Device] : []),
    { id: "dev_pad", name: "我的平板", kind: "viewer", platform: "android", online: false, createdAt: t - 2 * 86_400_000, lastSeenAt: t - 5 * 3_600_000 },
  ];
}

/** The perf demo's extra agents: a spread of programs, states and projects. */
function perfAgents(): Agent[] {
  const harnesses = ["claude-code", "codex", "omp", "opencode", "gemini", "claude-code", "droid", "qodercli"];
  const statuses: AgentStatus[] = ["working", "idle", "done", "idle", "working", "blocked", "idle", "done"];
  const projects = ["和弦本", "桌面宠物", "博客平台", "notes-cli", "api-gateway", "运维", "数据看板", "移动端"];
  const tasks = ["补单元测试", "修复登录超时", "重构设置页", "升级依赖", "写迁移脚本", "接口限流", "日志脱敏", "首页加载优化", "导出 CSV", "暗色模式细节"];
  const hosts = [HOST_A, HOST_B, HOST_C];
  return Array.from({ length: 36 }, (_, i) => {
    const project = projects[i % projects.length]!;
    return ag(hosts[i % hosts.length]!, `p${i}`, harnesses[i % harnesses.length]!, statuses[i % statuses.length]!, `${project} ${tasks[i % tasks.length]}`, `${project} / ${(i % 4) + 1}`, `/Users/me/code/p${i}`, (i + 1) * 7 * MIN, {
      turn: (i % 17) + 1,
      ...(i % 5 === 0 ? { subagents: 2, subagentsWorking: i % 10 === 0 ? 1 : 0 } : {}),
      ...(i % 9 === 0 ? { queued: 1, queuedText: "做完顺便跑一遍测试", queuedSince: now() - 30_000 } : {}),
    });
  });
}

function ag(
  deviceId: string,
  localId: string,
  harness: string,
  status: AgentStatus,
  title: string,
  where: string,
  cwd: string,
  ago: number,
  extra: Partial<Agent> = {},
): Agent {
  return {
    key: agentKey(deviceId, "hc", localId),
    deviceId,
    source: "hc",
    localId,
    harness,
    title,
    where,
    cwd,
    status,
    statusSince: now() - ago,
    turn: extra.turn ?? 3,
    isShell: false,
    updatedAt: now() - ago,
    ...extra,
  };
}

const mark = (d: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd"><path d="${d}"/></svg>`;
/** Demo answers for `harness.icons`: plain placeholder shapes, not anyone's logo. */
const MOCK_MARKS: Record<string, string> = {
  workbuddy: mark("M8 4h8a4 4 0 0 1 4 4v8a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4V8a4 4 0 0 1 4-4zm1.5 6.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm5 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z"),
  factory: mark("M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9L12 3zm0 6a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"),
};

function makeAgents(): Agent[] {
  return [
    ag(HOST_A, "t47", "claude-code", "blocked", "要不要删掉旧的迁移脚本？", "和弦本 / 1", "/Users/me/code/chord-book", 2 * MIN, {
      sessionKey: "claude:demo-1", model: "claude-opus-5-5", turn: 14, costUsd: 1.58, contextTokens: 112_811, contextLimit: 1_000_000, cacheHitPct: 77.6,
      preview: "把和弦图组件改成可以左右滑动切换的", subagents: 2, subagentsWorking: 1,
      listeningPorts: [
        { port: 5173, pid: 41203, processName: "vite", host: "127.0.0.1", protocol: "http", title: "Vite Dev Server", url: "http://127.0.0.1:5173" },
        { port: 8787, pid: 41289, processName: "node", host: "127.0.0.1", protocol: "http", title: "API Mock Server", url: "http://127.0.0.1:8787" },
      ],
    }),
    ag(HOST_A, "t4f", "claude-code", "working", "桌宠动画改用 Rust 渲染", "桌面宠物 / 1", "/Users/me/code/desk-pet", 40_000, {
      sessionKey: "claude:demo-2", model: "claude-opus-5-5", turn: 20, costUsd: 0.92, contextTokens: 64_200, contextLimit: 1_000_000, cacheHitPct: 91.6,
      queued: 1, queuedText: "渲染完了顺便把帧率打到日志里", queuedItems: ["渲染完了顺便把帧率打到日志里"], queuedSince: now() - 25_000,
      listeningPorts: [
        { port: 3000, pid: 52018, processName: "next-server", host: "127.0.0.1", protocol: "http", title: "Preview UI", url: "http://127.0.0.1:3000" },
      ],
    }),
    ag(HOST_A, "t4m", "omp", "working", "博客平台 登录鉴权重构", "博客平台 / 1", "/Users/me/code/blog-platform", 3 * MIN, { sessionKey: "omp:demo-3", model: "gpt-5.5", turn: 2 }),
    ag(HOST_A, "t4q", "omp", "done", "notes-cli 0.2.8 发布检查", "notes-cli / 1", "/Users/me/code/notes-cli", 25 * MIN, { sessionKey: "omp:demo-4", turn: 6 }),
    ag(HOST_A, "t52", "codex", "idle", "API 网关用量面板", "api-gateway / 2", "/Users/me/code/api-gateway", 70 * MIN, { turn: 1, model: "gpt-6.3-astra", thinkingLevel: "high" }),
    // Harnesses without a sticker: bundled glyph (qodercli, kiro-cli), or a mark the computer sends (workbuddy, droid).
    ag(HOST_A, "t5a", "qodercli", "idle", "README 中英对照", "notes-cli / 3", "/Users/me/code/notes-cli", 95 * MIN, { turn: 2 }),
    ag(HOST_A, "t5b", "kiro-cli", "idle", "接口文档补全", "api-gateway / 3", "/Users/me/code/api-gateway", 2 * 3_600_000, { turn: 4 }),
    ag(HOST_A, "t5c", "workbuddy", "idle", "周报整理", "杂事 / 1", "/Users/me/Documents", 3 * 3_600_000, { turn: 1 }),
    ag(HOST_B, "t10", "droid", "idle", "备份脚本加重试", "运维 / 3", "/srv/ops", 4 * 3_600_000, { turn: 3 }),
    ag(HOST_A, "t4v", "sh", "idle", "zsh", "notes-cli / 2", "/Users/me/code/notes-cli", 3 * 3_600_000, { isShell: true, turn: 0 }),
    ag(HOST_B, "t3", "opencode", "working", "日志清理脚本影响范围评估", "运维 / 1", "/srv/ops", 90_000, { sessionKey: "opencode:demo-5", turn: 5 }),
    ag(HOST_B, "t5", "gemini", "done", "Nginx 证书自动续期", "运维 / 2", "/srv/ops", 50 * MIN, { turn: 2 }),
    ag(HOST_B, "t8", "claude-code", "blocked", "确认是否重启 relay 服务", "herdr-pocket / 1", "/srv/herdr-pocket", 6 * MIN, { sessionKey: "claude:demo-6", turn: 3 }),
    ag(HOST_B, "t9", "claude-code", "blocked", "整理发布说明", "herdr-pocket / 2", "/srv/herdr-pocket", 3 * MIN, {
      turn: 2,
      errored: true,
      statusNote: "API Error: 529 overloaded. The model is busy right now; try again in a moment.",
    }),
    ...(perfDemo() ? perfAgents() : []),
  ];
}

function conversation(session: string): ConvEvent[] {
  const t0 = now() - 12 * MIN;
  let i = 0;
  const e = (body: Record<string, unknown>, dt: number): ConvEvent => ({ id: `${session}#${i++}`, session, ts: t0 + dt, ...body }) as ConvEvent;
  return [
    e({ kind: "turn_start" }, 0),
    e({ kind: "user_message", text: "把和弦图组件改成可以左右滑动切换的，顺便把旧的迁移脚本清理掉" }, 1000),
    e({ kind: "reasoning", text: "先看一下和弦图组件现在是怎么渲染的，再找出迁移脚本目录里哪些已经不用了。" }, 4000),
    e({ kind: "tool_call", call_id: "c1", name: "Bash", input: { command: "rg -l ChordDiagram src/ | head" } }, 6000),
    e({ kind: "tool_call", call_id: "c0", name: "Task", input: { description: "找出不再被引用的迁移脚本", subagent_type: "Explore" } }, 6500),
    e({ kind: "tool_result", call_id: "c0", name: "Task", output: "找到 3 个没有被任何代码或设置引用的迁移脚本。", is_error: false }, 7500),
    e({ kind: "tool_call", call_id: "c0b", name: "Task", input: { description: "检查和弦图滑动的无障碍标签", subagent_type: "general-purpose" } }, 7600),
    e({ kind: "tool_result", call_id: "c1", name: "Bash", output: "src/components/ChordDiagram.tsx\nsrc/screens/SongScreen.tsx\nsrc/screens/PracticeScreen.tsx", is_error: false }, 8000),
    e({ kind: "tool_call", call_id: "c2", name: "Edit", input: { file_path: "src/components/ChordDiagram.tsx", old_string: "<View>", new_string: "<PagerView>" } }, 20_000),
    e({ kind: "tool_result", call_id: "c2", name: "Edit", output: "The file src/components/ChordDiagram.tsx has been updated.", is_error: false }, 21_000),
    e({ kind: "tool_call", call_id: "c3", name: "Bash", input: { command: "pnpm test ChordDiagram" } }, 40_000),
    e({ kind: "tool_result", call_id: "c3", name: "Bash", output: "FAIL src/components/ChordDiagram.test.tsx\n  ✕ swipes to next chord (32 ms)\n    Expected index 1, received 0", is_error: true }, 52_000),
    e({ kind: "tool_call", call_id: "c4", name: "Edit", input: { file_path: "src/components/ChordDiagram.tsx", old_string: "onPageSelected", new_string: "onPageSelected={(e) => setIndex(e.nativeEvent.position)}" } }, 70_000),
    e({ kind: "tool_result", call_id: "c4", name: "Edit", output: "The file has been updated.", is_error: false }, 71_000),
    e({ kind: "tool_call", call_id: "c5", name: "Bash", input: { command: "pnpm test ChordDiagram" } }, 80_000),
    e({ kind: "tool_result", call_id: "c5", name: "Bash", output: "PASS src/components/ChordDiagram.test.tsx\n  ✓ renders chord name (12 ms)\n  ✓ swipes to next chord (28 ms)", is_error: false }, 92_000),
    e({
      kind: "assistant_message",
      text:
        "和弦图现在可以**左右滑动**切换了，测试也通过了：\n\n- `ChordDiagram` 改用 `PagerView`，滑动时同步当前和弦\n- 补了一个滑动测试\n\n迁移脚本那边我找到 **3 个** 已经不再被引用的文件：\n\n```\nmigrations/2025-03-legacy-tabs.sql\nmigrations/2025-04-tmp-fix.sql\nmigrations/2025-05-rollback.sql\n```\n\n要不要删掉？删除后不能自动恢复。",
    }, 100_000),
    e({ kind: "turn_end", reason: "waiting_for_user" }, 101_000),
  ];
}

const SUBS: Record<string, { parent: string; info: Omit<SubSession, "key" | "parent"> }> = {
  "claude:demo-1/agent-a1": {
    parent: "claude:demo-1",
    info: { parentCall: "c0", harness: "claude-code", title: "找出不再被引用的迁移脚本", preview: "在 migrations/ 里找出没有被代码或设置引用的 SQL 文件，列出路径和最后修改时间", model: "claude-sonnet-5-5", status: "idle", statusSince: now() - 9 * MIN, startedAt: now() - 11 * MIN, updatedAt: now() - 9 * MIN, costUsd: 0.21, children: 1 },
  },
  "claude:demo-1/agent-b2": {
    parent: "claude:demo-1",
    info: { parentCall: "c0b", harness: "claude-code", title: "检查和弦图滑动的无障碍标签", preview: "确认 ChordDiagram 的每一页都有读屏标签，左右滑动时会读出当前和弦", model: "claude-haiku-5-5", status: "working", statusSince: now() - 40_000, startedAt: now() - 2 * MIN, updatedAt: now() - 20_000, costUsd: 0.04, children: 0 },
  },
  "claude:demo-1/agent-a1/agent-g1": {
    parent: "claude:demo-1/agent-a1",
    info: { parentCall: "a2", harness: "claude-code", title: "核对 CI 设置里的迁移引用", preview: "在 .github/workflows 和 scripts/ 里搜这 3 个迁移文件名，确认没有被部署脚本用到", model: "claude-haiku-5-5", status: "idle", statusSince: now() - 10 * MIN, startedAt: now() - 10.5 * MIN, updatedAt: now() - 10 * MIN, costUsd: 0.01, children: 0 },
  },
};

function subChildren(parent: string): SubSession[] {
  return Object.entries(SUBS)
    .filter(([, v]) => v.parent === parent)
    .map(([key, v]) => ({ key, parent: v.parent, ...v.info }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function subConversation(sub: string): ConvEvent[] {
  const s = SUBS[sub];
  const t0 = now() - 11 * MIN;
  let i = 0;
  const e = (body: Record<string, unknown>, dt: number): ConvEvent => ({ id: `${sub}#${i++}`, session: sub, ts: t0 + dt, ...body }) as ConvEvent;
  const out: ConvEvent[] = [
    e({ kind: "user_message", text: s?.info.preview ?? "" }, 0),
    e({ kind: "tool_call", call_id: "a1", name: "Grep", input: { pattern: "2025-0[345]-", path: "." } }, 3000),
    e({ kind: "tool_result", call_id: "a1", name: "Grep", output: "migrations/2025-03-legacy-tabs.sql\nmigrations/2025-04-tmp-fix.sql\nmigrations/2025-05-rollback.sql", is_error: false }, 5000),
  ];
  if (s?.info.children) {
    out.push(
      e({ kind: "tool_call", call_id: "a2", name: "Task", input: { description: "核对 CI 设置里的迁移引用" } }, 8000),
      e({ kind: "tool_result", call_id: "a2", name: "Task", output: "CI 和部署脚本里都没有引用。", is_error: false }, 20_000),
    );
  }
  out.push(e({ kind: "assistant_message", text: "这 3 个文件都**没有被引用**。其中 `2025-04-tmp-fix.sql` 是临时补丁，**已被后续迁移覆盖。**可以放心删除。" }, 30_000));
  return out;
}

/** Older demo turns so paging / "到开头" can be tried in the demo. */
function history(session: string): ConvEvent[] {
  const out: ConvEvent[] = [];
  const t0 = now() - 6 * 3_600_000;
  const topics = ["调一下调音器的灵敏度", "曲谱页加个夜间模式", "节拍器支持 7/8 拍", "修一下横屏时和弦图被裁掉", "录音按钮加长按确认"];
  for (let k = 0; k < 70; k++) {
    const t = topics[k % topics.length]!;
    const ts = t0 + k * 4 * MIN;
    out.push(
      { id: `${session}#h${k}u`, session, ts, kind: "user_message", text: `第 ${k + 1} 件事：${t}` } as ConvEvent,
      { id: `${session}#h${k}a`, session, ts: ts + 60_000, kind: "assistant_message", text: `好的，**${t}**已经改好，测试通过。` } as ConvEvent,
      { id: `${session}#h${k}e`, session, ts: ts + 61_000, kind: "turn_end" } as ConvEvent,
    );
  }
  return out;
}

/** The perf demo's older turns: each one thinks, runs a few tools and answers in Markdown with a list and code. */
function perfHistory(session: string): ConvEvent[] {
  const out: ConvEvent[] = [];
  const t0 = now() - 30 * 3_600_000;
  const topics = ["调一下调音器的灵敏度", "曲谱页加个夜间模式", "节拍器支持 7/8 拍", "修一下横屏时和弦图被裁掉", "录音按钮加长按确认", "歌单支持拖动排序"];
  for (let k = 0; k < 150; k++) {
    const t = topics[k % topics.length]!;
    const ts = t0 + k * 10 * MIN;
    const id = (s: string) => `${session}#p${k}${s}`;
    const ev = (s: string, dt: number, body: Record<string, unknown>) => ({ id: id(s), session, ts: ts + dt, ...body }) as ConvEvent;
    out.push(
      ev("u", 0, { kind: "user_message", text: `第 ${k + 1} 件事：${t}，改完跑一下测试` }),
      ev("r", 2000, { kind: "reasoning", text: `先找到和「${t}」有关的代码，再看测试覆盖到哪里。` }),
      ev("c1", 4000, { kind: "tool_call", call_id: `p${k}c1`, name: "Grep", input: { pattern: `tuner|metronome|chord`, path: "src/" } }),
      ev("o1", 5000, { kind: "tool_result", call_id: `p${k}c1`, name: "Grep", output: "src/audio/Tuner.ts\nsrc/screens/SongScreen.tsx\nsrc/components/ChordDiagram.tsx", is_error: false }),
      ev("c2", 9000, { kind: "tool_call", call_id: `p${k}c2`, name: "Edit", input: { file_path: "src/audio/Tuner.ts", old_string: "const THRESHOLD = 0.02", new_string: "const THRESHOLD = 0.012" } }),
      ev("o2", 9500, { kind: "tool_result", call_id: `p${k}c2`, name: "Edit", output: "The file src/audio/Tuner.ts has been updated.", is_error: false }),
      ev("c3", 12_000, { kind: "tool_call", call_id: `p${k}c3`, name: "Bash", input: { command: "pnpm test --silent" } }),
      ev("o3", 30_000, { kind: "tool_result", call_id: `p${k}c3`, name: "Bash", output: "PASS src/audio/Tuner.test.ts\nPASS src/components/ChordDiagram.test.tsx\nTests: 42 passed", is_error: false }),
      ev("a", 40_000, {
        kind: "assistant_message",
        text: `**${t}**改好了：\n\n- 改了 \`src/audio/Tuner.ts\` 里的阈值\n- 补了 ${(k % 3) + 1} 个测试，**42 个全过**\n- 没动别的文件\n\n\`\`\`ts\nconst THRESHOLD = 0.012;\n\`\`\`\n\n要我顺手把这次改动写进更新说明吗？`,
      }),
      ev("e", 41_000, { kind: "turn_end" }),
    );
  }
  return out;
}

/** The perf demo's assistant history: questions, answers with lists, and a few things it brought up itself. */
function perfAssistantItems(): AssistantItem[] {
  const t0 = now() - 8 * 3_600_000;
  const items: AssistantItem[] = [];
  for (let k = 0; k < 40; k++) {
    const ts = t0 + k * 12 * MIN;
    items.push({ id: `perf-u${k}`, ts, role: "user", text: k % 2 ? "大家都在忙什么？" : "谁在等我？", via: "text" });
    items.push({
      id: `perf-a${k}`,
      ts: ts + 4000,
      role: "assistant",
      text: `现在 **${(k % 6) + 3} 个**在干活，${k % 4} 个等你：\n\n- 「和弦本 补单元测试」在跑测试\n- 「博客平台 修复登录超时」改完了，等你看\n- 「运维 日志脱敏」卡在一个确认上\n\n最急的是第三个，要我替你回它吗？`,
      steps: [`看了 ${48 + (k % 3)} 个 agent`, "读了「运维 日志脱敏」的对话"],
      via: "text",
    });
  }
  return items;
}

/** Page like hostd: newest `limit` events, or the `limit` before `before` (a position index). */
function page(all: ConvEvent[], limit: number, before?: string) {
  const withPos = all.map((e, i) => ({ ...e, pos: String(i) }));
  const end = before != null ? Math.max(0, Number(before)) : withPos.length;
  const start = Math.max(0, end - limit);
  return { events: withPos.slice(start, end), more: start > 0, nextBefore: start > 0 ? String(start) : null };
}

let devices: Device[] = [];
let agents: Agent[] = [];
let choiceMenus = new Map<string, DemoChoiceMenu>();
const turnGen = new Map<string, number>();
/** Messages typed in the demo, echoed back into the conversation like a real session would. */
let sent: Record<string, ConvEvent[]> = {};
/** What direct typing put on each demo terminal's input line. */
let typed: Record<string, string> = {};

function bumpTurnGen(key: string): number {
  const next = (turnGen.get(key) ?? 0) + 1;
  turnGen.set(key, next);
  return next;
}

function typeInto(agent: string, data: string) {
  let line = Array.from(typed[agent] ?? "");
  // Arrows and other escape sequences move a cursor the demo does not draw.
  for (const ch of Array.from(data.replace(/\x1b\[[0-9;]*[A-Za-z~]|\x1b/g, ""))) {
    if (ch === "\x7f") line = line.slice(0, -1);
    else if (ch === "\r") line = [];
    else if (ch < " ") line.push("^", String.fromCharCode(ch.charCodeAt(0) + 64));
    else line.push(ch);
  }
  typed[agent] = line.slice(-40).join("");
}

// A message sent in the demo plays out live, like on a real computer: the send
// queue reports it typed in, it shows up in the conversation a moment later, the
// agent starts working, thinks, answers and stops. Sent to a working agent, it
// waits ("排队中") until that turn ends. A message with "失败" in it fails once,
// so the retry on its bubble can be tried.

/** Live listeners of the demo streams: conversations by session, send queues by agent. */
const sessionSinks = new Map<string, Set<(event: unknown) => void>>();
const queueSinks = new Map<string, Set<(event: unknown) => void>>();
/** Text typed into a working demo agent, taken when its turn ends. */
let held: Record<string, string[]> = {};
/** Demo agents in a turn the demo itself will finish. */
const inTurn = new Set<string>();
const failedOnce = new Set<string>();
let timers: ReturnType<typeof setTimeout>[] = [];
let queueSeq = 0;

function later(ms: number, run: () => void) {
  const sessionTimers = timers;
  const handle = setTimeout(() => {
    const idx = sessionTimers.indexOf(handle);
    if (idx >= 0) sessionTimers.splice(idx, 1);
    if (timers !== sessionTimers || !isMockServer(useSettings.getState().server)) return;
    run();
  }, ms);
  sessionTimers.push(handle);
}

function laterForAgent(key: string, gen: number, ms: number, run: () => void) {
  later(ms, () => {
    if (turnGen.get(key) !== gen) return;
    run();
  });
}

function listen(sinks: Map<string, Set<(event: unknown) => void>>, key: string, onEvent: (event: unknown) => void) {
  const set = sinks.get(key) ?? new Set();
  set.add(onEvent);
  sinks.set(key, set);
  return () => {
    set.delete(onEvent);
  };
}

function baseConversation(session: string): ConvEvent[] {
  if (session !== "claude:demo-1") return conversation(session);
  return [...(perfDemo() ? perfHistory(session) : history(session)), ...conversation(session)];
}

/** Adds an event to a demo conversation and streams it, at the position the page query gives it too. Returns its index. */
function say(agentKey: string, body: Record<string, unknown>): number | undefined {
  const session = agents.find((x) => x.key === agentKey)?.sessionKey;
  if (!session) return;
  const list = (sent[session] ??= []);
  const e = { id: `${session}#sent${list.length}`, session, ts: now(), ...body } as ConvEvent;
  list.push(e);
  emit(session, list.length - 1);
  return list.length - 1;
}

function emit(session: string, index: number) {
  const e = sent[session]![index]!;
  const pos = String(baseConversation(session).length + index);
  for (const sink of sessionSinks.get(session) ?? []) sink({ kind: "session", event: { ...e, pos }, at: now() });
}

/** A message still being written: the same event again with more text (the phone keeps the newer copy). */
function grow(agentKey: string, index: number, text: string, partial: boolean) {
  const session = agents.find((x) => x.key === agentKey)?.sessionKey;
  const list = session ? sent[session] : undefined;
  if (!session || !list?.[index]) return;
  list[index] = { ...list[index], text, partial } as ConvEvent;
  emit(session, index);
}

/** The perf demo's reply is long and streams in, as a real agent's answer does: one message growing every 200 ms. */
const LONG_REPLY = [
  "收到，这就把迁移脚本那边理一遍，边看边说：",
  ...Array.from({ length: 14 }, (_, i) => `${i + 1}. 第 ${i + 1} 个文件看完了：引用都已改到新的位置，旧的入口只剩注释里还提到它，测试也跟着更新了。`),
  "",
  "都看完了。要删的话回我一声，我再跑一遍全部测试。",
].join("\n");

function streamReply(key: string, gen: number, full: string, done: () => void) {
  const at = say(key, { kind: "assistant_message", text: "", partial: true });
  if (at === undefined) return done();
  let n = 0;
  const step = () => {
    if (turnGen.get(key) !== gen) return;
    n = Math.min(full.length, n + 24);
    grow(key, at, full.slice(0, n), n < full.length);
    if (n < full.length) laterForAgent(key, gen, 200, step);
    else done();
  };
  step();
}

function setAgent(key: string, patch: Partial<Agent>) {
  agents = agents.map((x) => (x.key === key ? { ...x, ...patch } : x));
  publish();
}

function demoReply(text: string, menu?: DemoChoiceMenu): string {
  const trimmed = text.trim();
  if (menu && menu.resolution === "open") {
    const negated = /(?:不要|别|否|先保留|不删|取消|暂不|拒绝|算了|不行|不用|不必)/.test(trimmed);
    const chosen = negated
      ? menu.options.find((o) => o.decision === "reject")
      : menu.options.find((o) => o.decision === "approve");
    if (chosen) {
      menu.resolution = negated ? "rejected" : "approved";
      return chosen.replyText;
    }
  }
  const words = Array.from((trimmed.split("\n")[0] ?? "").trim());
  const clip = words.length > 24 ? `${words.slice(0, 24).join("")}…` : words.join("");
  return clip ? `收到：**${clip}**\n\n这是演示模式内的本地模拟回复，已按你的说明记录并收口。` : "收到消息了。这是演示模式内的本地模拟回复。";
}

function interruptAgent(key: string, replyText = "已停止当前操作。") {
  bumpTurnGen(key);
  inTurn.delete(key);
  delete held[key];
  const menu = choiceMenus.get(key);
  if (menu && menu.resolution === "open") {
    menu.resolution = "cancelled";
  }
  const cur = agents.find((x) => x.key === key);
  if (cur && (cur.status === "working" || cur.status === "blocked")) {
    say(key, { kind: "assistant_message", text: replyText });
    say(key, { kind: "turn_end", reason: "interrupted" });
  }
  setAgent(key, {
    status: "idle",
    statusSince: now(),
    errored: undefined,
    statusNote: undefined,
    queued: undefined,
    queuedText: undefined,
    queuedItems: undefined,
    queuedSince: undefined,
  });
}

/** One demo turn: the message shows up, the agent starts working, thinks, answers and stops. */
function demoTurn(key: string, text: string) {
  const gen = bumpTurnGen(key);
  inTurn.add(key);
  const menu = choiceMenus.get(key);
  laterForAgent(key, gen, 200, () => say(key, { kind: "user_message", text }));
  laterForAgent(key, gen, 350, () => setAgent(key, { status: "working", statusSince: now(), errored: undefined, statusNote: undefined }));
  laterForAgent(key, gen, 650, () => say(key, { kind: "reasoning", text: "先核对当前上下文，再给出明确结果。" }));
  laterForAgent(key, gen, 1000, () => {
    const done = () => {
      say(key, { kind: "turn_end", reason: "completed" });
      endTurn(key, gen);
    };
    if (perfDemo()) streamReply(key, gen, LONG_REPLY, done);
    else {
      say(key, { kind: "assistant_message", text: demoReply(text, menu) });
      done();
    }
  });
}

/** The turn ends; text that waited in the input box starts the next one. */
function endTurn(key: string, expectedGen?: number) {
  if (expectedGen !== undefined && turnGen.get(key) !== expectedGen) return;
  inTurn.delete(key);
  const next = held[key]?.shift();
  const left = held[key]?.length ?? 0;
  setAgent(key, {
    status: next !== undefined ? "working" : "done",
    statusSince: now(),
    queued: left || undefined,
    queuedText: left ? held[key]![0] : undefined,
    queuedItems: left ? [...held[key]!] : undefined,
    queuedSince: left ? now() : undefined,
  });
  if (next !== undefined) demoTurn(key, next);
}

function demoSend(key: string, text: string) {
  const a = agents.find((x) => x.key === key);
  if (!a) throw new Error("not_found");
  if (/失败/.test(text) && !failedOnce.has(text)) {
    failedOnce.add(text);
    throw new Error("演示：这条故意没发出去，点重发");
  }
  const modelMatch = /^\/model\s+(\S+)/i.exec(text.trim());
  if (modelMatch) {
    setAgent(key, { model: modelMatch[1] });
  }
  const hostTs = now();
  const existingEvents = a.sessionKey ? [...baseConversation(a.sessionKey), ...(sent[a.sessionKey] ?? [])] : [];
  const tailEvent = existingEvents[existingEvents.length - 1];
  const tailPos = tailEvent ? parseConvPos(tailEvent.pos) : null;
  const watermark = {
    hostTs,
    ...(a.sessionKey ? { sessionKey: a.sessionKey } : {}),
    ...(tailEvent?.id ? { baselineEventId: tailEvent.id } : {}),
    ...(tailPos !== null ? { baselinePos: tailPos } : {}),
  };
  const queueId = `mq${++queueSeq}`;
  later(120, () => queueSinks.get(key)?.forEach((sink) => sink({ kind: "queue", queueId, status: "sending", position: 0, at: now() })));
  later(260, () => queueSinks.get(key)?.forEach((sink) => sink({ kind: "queue", queueId, status: "sent", position: 0, at: now() })));
  // Like Claude Code: text typed during a turn waits in the input box until the turn ends.
  if (a.status === "working" || inTurn.has(key)) {
    (held[key] ??= []).push(text);
    setAgent(key, { queued: (a.queued ?? 0) + 1, queuedText: a.queuedText ?? text, queuedSince: a.queuedSince ?? now() });
    // The demo's own long-running agents wrap up their turn soon, so the wait can be seen ending.
    if (!inTurn.has(key)) {
      const gen = bumpTurnGen(key);
      inTurn.add(key);
      laterForAgent(key, gen, 1200, () => endTurn(key, gen));
    }
    return { ok: true, queueId, position: 0, agentStatus: a.status, waiting: true, ...watermark };
  }
  demoTurn(key, text);
  return { ok: true, queueId, position: 0, agentStatus: a.status, waiting: false, ...watermark };
}

/** The demo screen, reflecting live choice cursor / resolved state and any typed input line. */
function screen(agent: string | undefined) {
  return renderDemoTerminalScreen(agent ? choiceMenus.get(agent) : undefined, agent ? (typed[agent] ?? "") : "");
}

const LAUNCHERS = [
  { id: "shell", label: "终端", takesTask: false },
  { id: "claude", label: "Claude Code", takesTask: true },
  { id: "codex", label: "Codex", takesTask: true },
  { id: "omp", label: "omp", takesTask: true },
  { id: "opencode", label: "OpenCode", takesTask: true },
  { id: "gemini", label: "Gemini", takesTask: true },
];
const DEMO_SPACES = [
  { id: "w1", name: "和弦本", folder: "~/code/chord-book", tabs: 1, terminals: 1 },
  { id: "w2", name: "桌面宠物", folder: "~/code/desk-pet", tabs: 1, terminals: 1 },
  { id: "w3", name: "博客平台", folder: "~/code/blog-platform", tabs: 1, terminals: 1 },
  { id: "w4", name: "notes-cli", folder: "~/code/notes-cli", tabs: 2, terminals: 2 },
];

interface DemoFileRecord {
  dir: string;
  name: string;
  kind: "file" | "dir";
  hidden?: boolean;
  ignored?: boolean;
  private?: boolean;
  gitStatus?: FileEntry["gitStatus"];
  language?: string;
  body?: string;
}

const DEMO_FILES: DemoFileRecord[] = [
  { dir: "", name: "src", kind: "dir", gitStatus: "M" },
  { dir: "", name: "docs", kind: "dir" },
  { dir: "", name: ".github", kind: "dir", hidden: true },
  {
    dir: "",
    name: "README.md",
    kind: "file",
    language: "md",
    body: [
      "# Chord Book",
      "",
      "移动端与桌面端共享的和弦图组件库示例项目。",
      "",
      "- 入口文件：[src/index.ts](src/index.ts)",
      "- 样式表：[src/kit-pub.css](src/kit-pub.css#L1-L12)",
      "- 和弦图组件：[src/components/ChordDiagram.tsx](src/components/ChordDiagram.tsx#L5)",
      "",
      "```ts",
      "export const version = \"1.0.0\";",
      "```",
      "",
    ].join("\n"),
  },
  {
    dir: "",
    name: "package.json",
    kind: "file",
    language: "json",
    body: JSON.stringify(
      {
        name: "chord-book-demo",
        version: "1.0.0",
        private: true,
        scripts: { dev: "vite", test: "node --test" },
      },
      null,
      2,
    ),
  },
  { dir: "", name: ".env", kind: "file", hidden: true, private: true, body: "DEMO_SECRET=placeholder\n" },
  { dir: "src", name: "components", kind: "dir", gitStatus: "M" },
  {
    dir: "src",
    name: "index.ts",
    kind: "file",
    language: "ts",
    body: [
      "export interface ChordSpec {",
      "  name: string;",
      "  frets: number[];",
      "}",
      "",
      "export function formatChord(spec: ChordSpec): string {",
      "  return `${spec.name}: ${spec.frets.join(\"-\")}`;",
      "}",
      "",
    ].join("\n"),
  },
  {
    dir: "src",
    name: "kit-pub.css",
    kind: "file",
    gitStatus: "M",
    language: "css",
    body: [
      "/* Demo stylesheet */",
      ".card {",
      "  color: #18181B;",
      "  background: #FFFFFF;",
      "  border: 1px solid #E5E7EB;",
      "  border-radius: 12px;",
      "  padding: 12px 16px;",
      "}",
      "",
    ].join("\n"),
  },
  {
    dir: "src/components",
    name: "ChordDiagram.tsx",
    kind: "file",
    gitStatus: "M",
    language: "tsx",
    body: [
      "export interface ChordDiagramProps {",
      "  chords: string[];",
      "  initialIndex?: number;",
      "}",
      "",
      "export function ChordDiagram({ chords, initialIndex = 0 }: ChordDiagramProps) {",
      "  const current = chords[initialIndex] ?? \"C\";",
      "  return current;",
      "}",
      "",
    ].join("\n"),
  },
  {
    dir: "docs",
    name: "architecture.md",
    kind: "file",
    language: "md",
    body: "# Architecture\n\nRead-only workspace file browser and syntax-highlighted preview.\n",
  },
];

function publish() {
  if (!isMockServer(useSettings.getState().server)) return;
  const byHost: Record<string, Agent[]> = {};
  for (const a of agents) (byHost[a.deviceId] ??= []).push(a);
  useLive.setState({ devices: Object.fromEntries(devices.map((d) => [d.id, d])), agents: byHost, hasSnapshot: true });
}

const demoRestoreSettings = createDemoRestoreSettings();

export function mockLink(): Link {
  for (const t of timers) clearTimeout(t);
  if (mockAssistantReplyTimer) {
    clearTimeout(mockAssistantReplyTimer);
    mockAssistantReplyTimer = null;
  }
  const sessionTimers: ReturnType<typeof setTimeout>[] = [];
  timers = sessionTimers;
  let closed = false;
  const cleanups = new Set<() => void>();
  const startedServer = useSettings.getState().server;
  const boundToMockServer = isMockServer(startedServer);
  const isActiveSession = () => {
    if (closed || timers !== sessionTimers) return false;
    const currentServer = useSettings.getState().server;
    return boundToMockServer ? isMockServer(currentServer) : !currentServer || isMockServer(currentServer);
  };
  const trackTimeout = (ms: number, fn: () => void) => {
    const h = setTimeout(() => {
      const idx = sessionTimers.indexOf(h);
      if (idx >= 0) sessionTimers.splice(idx, 1);
      if (!isActiveSession()) return;
      fn();
    }, ms);
    sessionTimers.push(h);
    return h;
  };
  devices = makeDevices();
  agents = makeAgents();
  choiceMenus = createInitialDemoChoiceMenus(agents);
  turnGen.clear();
  sent = {};
  typed = {};
  held = {};
  inTurn.clear();
  failedOnce.clear();
  const self: Device = { id: "dev_this_phone", name: "我的手机", kind: "viewer", platform: "android", online: true, createdAt: now(), lastSeenAt: now() };
  devices.push(self);
  useLive.setState({ link: "connecting", hasSnapshot: false });
  const boot = trackTimeout(350, () => {
    useLive.setState({ self, link: "online", rttMs: null });
    publish();
  });
  // Gentle liveliness: the working agent's turn ticks. The perf demo sends every agent anew, as a relay snapshot does.
  const perf = perfDemo();
  const demoAutoInstallByHost = new Map<string, boolean>();
  const demoToolUpdates = createDemoToolUpdates({
    [HOST_A]: {
      app: "0.9.4",
      herdr: "0.6.2",
      hc: "0.6.2",
      uniflo: "1.3.0",
      latest: { app: "0.9.5", herdr: "0.6.3", hc: "0.7.0", uniflo: "1.3.0", hostd: "0.2.25", checkedAt: now() - 4 * MIN },
    },
    [HOST_B]: {
      hc: "0.7.0",
      uniflo: "1.2.1",
      latest: { hc: "0.7.0", uniflo: "1.3.0", hostd: "0.2.25", checkedAt: now() - 12 * MIN },
    },
  });
  const modelRoles = new Map<string, Record<string, string>>();
  const firstMacAgent = agents.find((a) => a.deviceId === HOST_A);
  const demoPortals: PortalItem[] = [
    ...(firstMacAgent
      ? [
          {
            id: DEMO_PORTAL_DEFAULT_ID,
            hostId: HOST_A,
            agentKey: firstMacAgent.key,
            terminalId: firstMacAgent.localId,
            kind: "browser" as PortalKind,
            title: DEMO_PORTAL_DEFAULT_TITLE,
            subtitle: `${DEMO_PORTAL_HONEST_LABEL} · ${DEMO_PORTAL_DEFAULT_URL}`,
            url: DEMO_PORTAL_DEFAULT_URL,
            canInteract: true,
            width: DEMO_PORTAL_WIDTH,
            height: DEMO_PORTAL_HEIGHT,
            createdAt: now() - 2 * MIN,
            updatedAt: now() - 10_000,
          },
        ]
      : []),
  ];
  const portalWatchers = new Set<{ hostId: string; agentKey?: string; portalId?: string; onEvent: (e: any) => void }>();
  const demoPortalEngine = new DemoPortalEngine();
  let portalSeq = 1;
  const emitPortal = (action: "opened" | "updated" | "closed", item: PortalItem) => {
    const ev: PortalStreamEvent = { kind: "portal_event", action, item, at: now() };
    for (const w of portalWatchers) {
      if (w.hostId !== item.hostId) continue;
      if (w.agentKey && item.agentKey !== w.agentKey) continue;
      if (w.portalId && w.portalId !== item.id) continue;
      w.onEvent(ev);
    }
  };
  const emitPortalFrame = (item: PortalItem, frame: PortalFramePayload) => {
    const frameEv: PortalStreamEvent = { kind: "portal_frame", ...frame };
    const hbEv: PortalStreamEvent = {
      kind: "portal_heartbeat",
      portalId: item.id,
      lastSentSeq: frame.seq,
      idle: false,
      fps: 12,
      at: frame.at,
    };
    for (const w of portalWatchers) {
      if (w.hostId !== item.hostId) continue;
      if (w.portalId && w.portalId !== item.id) continue;
      w.onEvent(frameEv);
      w.onEvent(hbEv);
    }
  };
  const capsForHost = (hostId: string): HostPortalCapabilities =>
    hostId === HOST_B
      ? {
          platform: "linux",
          sessionType: "wayland-wlroots",
          desktopEnv: "Hyprland",
          canListWindows: true,
          canCaptureWindow: true,
          canCaptureScreen: true,
          canInjectInput: true,
          hasCdpBrowser: true,
          directPort: null,
          remoteDesktop: {
            platform: "linux",
            addresses: [
              { address: "192.0.2.25", kind: "lan", iface: "eth0" },
              { address: "198.51.100.25", kind: "netbird", iface: "wt0" },
            ],
            preferredAddress: "192.0.2.25",
            vpnAddress: "198.51.100.25",
            services: [
              {
                id: "sunshine",
                name: "Sunshine",
                license: "GPL-3.0",
                installed: false,
                running: false,
                port: 47984,
                webUiPort: 47990,
                installCommand: "flatpak install -y flathub dev.lizardbyte.app.Sunshine",
                enableCommand: "systemctl --user enable --now sunshine",
              },
              {
                id: "rustdesk",
                name: "RustDesk",
                license: "AGPL-3.0",
                installed: true,
                running: true,
                port: 21118,
                activePorts: [21118],
                installCommand: "flatpak install -y flathub com.rustdesk.RustDesk",
                enableCommand: "systemctl enable --now rustdesk",
              },
              {
                id: "vnc",
                name: "Linux VNC 共享",
                license: "开源协议",
                installed: true,
                running: false,
                port: 5900,
                installCommand: "sudo apt install -y tigervnc-scraping-server",
                enableCommand: "x0vncserver -display :0 -rfbport 5900",
              },
            ],
            probedAt: now(),
          },
        }
      : {
          platform: "darwin",
          sessionType: "macos",
          desktopEnv: "Aqua",
          canListWindows: true,
          canCaptureWindow: true,
          canCaptureScreen: true,
          canInjectInput: true,
          hasCdpBrowser: true,
          directPort: null,
          remoteDesktop: {
            platform: "darwin",
            addresses: [
              { address: "192.0.2.24", kind: "lan", iface: "en0" },
              { address: "198.51.100.24", kind: "netbird", iface: "wt0" },
            ],
            preferredAddress: "192.0.2.24",
            vpnAddress: "198.51.100.24",
            services: [
              {
                id: "sunshine",
                name: "Sunshine",
                license: "GPL-3.0",
                installed: true,
                running: true,
                port: 47984,
                activePorts: [47984, 47989, 47990],
                webUiPort: 47990,
                installCommand: "brew install LizardByte/homebrew/sunshine",
                enableCommand: "brew services start sunshine",
              },
              {
                id: "rustdesk",
                name: "RustDesk",
                license: "AGPL-3.0",
                installed: true,
                running: false,
                port: 21118,
                installCommand: "brew install --cask rustdesk",
                enableCommand: "open -a RustDesk",
              },
              {
                id: "vnc",
                name: "macOS 屏幕共享",
                license: "系统原生",
                installed: true,
                running: true,
                port: 5900,
                activePorts: [5900],
                enableCommand: 'open "x-apple.systempreferences:com.apple.Sharing-Settings.extension"',
              },
            ],
            probedAt: now(),
          },
        };
  const tick = setInterval(() => {
    if (!isActiveSession()) return;
    agents = agents.map((a) => (a.status === "working" ? { ...a, updatedAt: now() } : perf ? { ...a } : a));
    publish();
  }, perf ? 3000 : 8000);
  return {
    async call(_to: string, method: RpcMethod, params: unknown) {
      await new Promise<void>((resolve) => {
        const h = setTimeout(() => {
          const idx = sessionTimers.indexOf(h);
          if (idx >= 0) sessionTimers.splice(idx, 1);
          resolve();
        }, 180);
        sessionTimers.push(h);
      });
      if (!isActiveSession()) throw new Error("demo link closed");
      const p = (params ?? {}) as { agent?: string; sub?: string; text?: string; keys?: string[]; before?: string; limit?: number; lite?: boolean; space?: string; spaceName?: string; spaceId?: string; folder?: string; launcher?: string; task?: string; modelId?: string; thinkingLevel?: string; roleSlot?: OmpModelRole; target?: ModelSwitchTarget; question?: string };
      if (String(method) === "restore.settings.get" || String(method) === "restore.settings.set") {
        return demoRestoreSettings(_to, method, params);
      }
      switch (method) {
        case "agents.list":
          return { agents };
        case "terminal.read":
          return { ...screen(p.agent), cols: 46, rows: 28, how: "screen", complete: true };
        case "agent.operatorMessage": {
          const {target, text} = params as import("@herdr-pocket/protocol").RpcParams<"agent.operatorMessage">;
          const a = agents.find(x=>x.key === target.agent);
          if (!a || !livePeer(target,{[a.deviceId]:[a]})) throw Error("目标会话已变化");
          await demoSend(a.key,text);
          return {ok:true,delivery:"submitted"};
        }
        case "terminal.send":
          return demoSend(p.agent ?? "", p.text ?? "");
        case "terminal.keys": {
          const targetAgent = agents.find((x) => x.key === p.agent);
          const effect = applyDemoTerminalKeys(choiceMenus, targetAgent, Array.isArray(p.keys) ? p.keys : []);
          if (!targetAgent) return { ok: true };
          if (effect.kind === "cursor_moved") {
            publish();
            return { ok: true };
          }
          if (effect.kind === "interrupt") {
            interruptAgent(targetAgent.key, effect.replyText);
            return { ok: true };
          }
          if (effect.kind === "cancel") {
            bumpTurnGen(targetAgent.key);
            inTurn.delete(targetAgent.key);
            delete held[targetAgent.key];
            say(targetAgent.key, { kind: "assistant_message", text: effect.replyText });
            say(targetAgent.key, { kind: "turn_end", reason: "cancelled" });
            setAgent(targetAgent.key, {
              status: "idle",
              statusSince: now(),
              errored: undefined,
              statusNote: undefined,
              queued: undefined,
              queuedText: undefined,
              queuedItems: undefined,
              queuedSince: undefined,
            });
            return { ok: true };
          }
          if (effect.kind === "resolve_choice") {
            const gen = bumpTurnGen(targetAgent.key);
            inTurn.add(targetAgent.key);
            say(targetAgent.key, { kind: "user_message", text: effect.userLabel });
            setAgent(targetAgent.key, {
              status: "working",
              statusSince: now(),
              errored: undefined,
              statusNote: undefined,
            });
            laterForAgent(targetAgent.key, gen, 350, () => {
              say(targetAgent.key, { kind: "assistant_message", text: effect.replyText });
              say(targetAgent.key, { kind: "turn_end", reason: "completed" });
              setAgent(targetAgent.key, { title: effect.resolvedTitle });
              endTurn(targetAgent.key, gen);
            });
            return { ok: true };
          }
          return { ok: true };
        }
        case "terminal.interrupt":
          if (p.agent) interruptAgent(p.agent);
          return { ok: true };
        case "terminal.put":
        case "terminal.putBegin":
        case "terminal.putChunk":
        case "terminal.putFinish":
        case "terminal.putAbort":
          return handleMockTerminalPutRpc(method, p as Record<string, unknown>, agents.find((x) => x.key === p.agent)?.localId ?? "t1");
        case "terminal.input":
          if (p.agent && typeof (p as { data?: unknown }).data === "string") typeInto(p.agent, (p as { data: string }).data);
          return { ok: true };
        case "session.events": {
          const a = agents.find((x) => x.key === p.agent);
          if (p.sub) {
            if (!SUBS[p.sub]) throw new Error("forbidden");
            return { sessionKey: p.sub, events: p.before ? [] : subConversation(p.sub), more: false };
          }
          if (!a?.sessionKey) return { sessionKey: null, events: [], more: false };
          return { sessionKey: a.sessionKey, ...page([...baseConversation(a.sessionKey), ...(sent[a.sessionKey] ?? [])], p.limit ?? 120, p.before) };
        }
        case "session.children": {
          const a = agents.find((x) => x.key === p.agent);
          if (!a?.sessionKey) return { sessions: [] };
          return { sessions: subChildren(p.sub ?? a.sessionKey) };
        }
        case "spaces.list": {
          if (_to === HOST_B) return { spaces: [{ id: "w9", name: "运维", folder: "/srv/ops", tabs: 2, terminals: 2 }], launchers: LAUNCHERS.slice(0, 3), folders: ["/srv/ops", "/srv/herdr-pocket"], canCreate: false, reason: "这台电脑上的 herdr 窗口没打开，打开后才能新建。" };
          return { spaces: DEMO_SPACES, launchers: LAUNCHERS, folders: ["~/code/chord-book", "~/code/blog-platform", "~/code/notes-cli", "~"], canCreate: true, typesTask: true };
        }
        case "agent.create": {
          const launcher = LAUNCHERS.find((l) => l.id === p.launcher);
          if (!launcher) throw new Error("没有这个程序");
          const sp = p.space ? DEMO_SPACES.find((x) => x.id === p.space) : undefined;
          if (p.space && !sp) throw new Error("这个空间已经不在了，刷新一下再试");
          const folder = p.folder || sp?.folder || "~";
          const spaceName = sp?.name ?? (p.spaceName?.trim() || folder.split("/").filter(Boolean).pop() || "~");
          const localId = `t${Math.floor(Math.random() * 900 + 100)}`;
          const a = ag(HOST_A, localId, launcher.id === "shell" ? "sh" : launcher.id, p.task ? "working" : "idle", p.task?.split("\n")[0] || `新的 ${launcher.label}`, `${spaceName} / ${(sp?.tabs ?? 0) + 1}`, folder, 0, { isShell: launcher.id === "shell", turn: 0 });
          // Like the real host: the agent shows up in agents.list a moment later.
          trackTimeout(1500, () => {
            agents = [...agents, a];
            publish();
          });
          // Like a current host: a task goes in at start, or is typed in once the program is up (never into a shell).
          const task = p.task ? (launcher.id === "shell" ? ("failed" as const) : launcher.takesTask ? ("started" as const) : ("typed" as const)) : undefined;
          return { agent: a.key, space: sp?.id ?? "w-new", terminal: localId, task, taskNote: task === "failed" ? "终端不接任务" : undefined };
        }
        case "host.info": {
          const d = devices.find((x) => x.id === _to);
          return {
            name: d?.name ?? "demo",
            platform: d?.platform ?? "darwin",
            sources: d?.sources ?? ["hc"],
            version: d?.version ?? "0.2.25",
            tools: (() => {
              const t = demoToolUpdates.inventory(_to);
              if (demoAutoInstallByHost.has(_to) && t.guard) {
                t.guard = { ...t.guard, autoInstall: demoAutoInstallByHost.get(_to)! };
              }
              return t;
            })(),
            files: true,
            portal: capsForHost(_to),
          };
        }
        case "host.metrics": {
          return buildMockHostMetrics(_to, { hostB: HOST_B, hostC: HOST_C }, now());
        }
        case "host.quotas": {
          const t = now();
          const hostId = _to || HOST_A;
          const hostName = devices.find((x) => x.id === hostId)?.name ?? "我的 MacBook";
          const { antigravityBars, anthropicBars, openaiBars } = buildMockQuotaSets(t);
          const withHost = (bars: AgentQuotaBar[]): AgentQuotaBar[] =>
            bars.map((bar) => ({ ...bar, hostId, hostName }));

          if (hostId === HOST_B) {
            const copilotBar: AgentQuotaBar = {
              provider: "copilot",
              source: "copilot",
              account: "gh***@example.com",
              label: "30 天月度额度",
              usedPct: 22.0,
              resetAt: t + 18 * DAY,
              windowMinutes: QUOTA_WINDOW_30D_MINUTES,
              hostId,
              hostName,
            };
            const accounts: HostSubscriptionAccount[] = [
              {
                id: "claude:cl***@example.com",
                provider: "anthropic",
                source: "claude",
                account: "cl***@example.com",
                plan: "Max",
                status: "ok",
                quotaCount: anthropicBars.length,
                hostId,
                hostName,
              },
              {
                id: "copilot:gh***@example.com",
                provider: "copilot",
                source: "copilot",
                account: "gh***@example.com",
                plan: "Pro",
                status: "ok",
                balanceText: "234/300 次高级请求",
                quotaCount: 1,
                hostId,
                hostName,
              },
              {
                id: "kimi:ki***@example.com",
                provider: "kimi",
                source: "kimi",
                account: "ki***@example.com",
                plan: "Code",
                status: "expired",
                statusNote: "登录凭证已过期，请重新登录",
                quotaCount: 0,
                hostId,
                hostName,
              },
              {
                id: "openrouter:or***@example.com",
                provider: "openrouter",
                source: "openrouter",
                account: "or***@example.com",
                plan: "Credits",
                status: "ok",
                balanceText: "剩余 $18.40",
                quotaCount: 0,
                hostId,
                hostName,
              },
            ];
            return {
              quotas: [...withHost(anthropicBars), copilotBar],
              accounts,
              updatedAt: t,
              sources: ["claude", "copilot", "kimi", "openrouter"],
            } satisfies HostQuotasResult;
          }

          const accounts: HostSubscriptionAccount[] = [
            {
              id: "claude:cl***@example.com",
              provider: "anthropic",
              source: "claude",
              account: "cl***@example.com",
              plan: "Max",
              status: "ok",
              quotaCount: anthropicBars.length,
              hostId,
              hostName,
            },
            {
              id: "codex:co***@example.com",
              provider: "openai",
              source: "codex",
              account: "co***@example.com",
              plan: "Plus",
              status: "ok",
              quotaCount: openaiBars.length,
              hostId,
              hostName,
            },
            {
              id: "agy:ag***@example.com",
              provider: "google",
              source: "agy",
              account: "ag***@example.com",
              plan: "Pro",
              status: "ok",
              quotaCount: antigravityBars.length,
              hostId,
              hostName,
            },
            {
              id: "copilot:gh***@example.com",
              provider: "copilot",
              source: "copilot",
              account: "gh***@example.com",
              plan: "Pro",
              status: "ok",
              balanceText: "234/300 次高级请求",
              quotaCount: 0,
              hostId,
              hostName,
            },
            {
              id: "minimax:mm***@example.com",
              provider: "minimax",
              source: "minimax",
              plan: "Coding Plan",
              status: "expired",
              statusNote: "MiniMax Coding Plan 密钥已失效或过期",
              quotaCount: 0,
              hostId,
              hostName,
            },
            {
              id: "deepseek:ds***@example.com",
              provider: "deepseek",
              source: "deepseek",
              plan: "API Balance",
              status: "expired",
              statusNote: "DeepSeek API Key 已失效或过期",
              quotaCount: 0,
              hostId,
              hostName,
            },
            {
              id: "opencode:local",
              provider: "opencode",
              source: "opencode",
              plan: "API Key",
              status: "no_quota_api",
              statusNote: "OpenCode 已登记凭据（暂无实时额度接口）",
              quotaCount: 0,
              hostId,
              hostName,
            },
          ];
          return {
            quotas: withHost([...antigravityBars, ...anthropicBars, ...openaiBars]),
            accounts,
            updatedAt: t,
            sources: ["agy", "claude", "codex", "copilot", "minimax", "deepseek", "opencode"],
          } satisfies HostQuotasResult;
        }
        case "accounts.list": {
          const t = now();
          const hostId = _to || HOST_A;
          const hostName = devices.find((x) => x.id === hostId)?.name ?? "我的 MacBook";
          const list = getMobileMockRegisteredAccounts(hostId, hostName, t);
          const provider = (params as { provider?: ManagedAccountProvider } | undefined)?.provider;
          const filtered = provider ? list.filter((a) => a.provider === provider) : list;
          return { accounts: filtered.map((a) => ({ ...a })), updatedAt: t, hostId, hostName };
        }
        case "accounts.capture": {
          const t = now();
          const hostId = _to || HOST_A;
          const hostName = devices.find((x) => x.id === hostId)?.name ?? "我的 MacBook";
          const list = getMobileMockRegisteredAccounts(hostId, hostName, t);
          const provider = (params as { provider?: ManagedAccountProvider } | undefined)?.provider;
          const captured = list
            .filter((a) => a.isActive && (!provider || a.provider === provider))
            .map((a) => {
              a.lastSeenAt = t;
              return { ...a };
            });
          const accounts = (provider ? list.filter((a) => a.provider === provider) : list).map((a) => ({ ...a }));
          return { captured, accounts, updatedAt: t };
        }
        case "accounts.switch": {
          const t = now();
          const hostId = _to || HOST_A;
          const hostName = devices.find((x) => x.id === hostId)?.name ?? "我的 MacBook";
          const list = getMobileMockRegisteredAccounts(hostId, hostName, t);
          const { provider, accountId } = (params as { provider: ManagedAccountProvider; accountId: string });
          const prev = list.find((a) => a.provider === provider && a.isActive);
          const target = list.find((a) => a.provider === provider && a.id === accountId);
          if (!target) {
            return {
              ok: false,
              provider,
              previousAccountId: prev?.id,
              activeAccountId: prev?.id,
              rolledBack: false,
              error: "未找到指定的本地已登记账号",
              errorCode: "not_found",
              accounts: list.filter((a) => a.provider === provider).map((a) => ({ ...a })),
            };
          }
          for (const item of list) {
            if (item.provider === provider) item.isActive = item.id === target.id;
          }
          target.lastSeenAt = t;
          return {
            ok: true,
            provider,
            previousAccountId: prev?.id,
            activeAccountId: target.id,
            rolledBack: false,
            accounts: list.filter((a) => a.provider === provider).map((a) => ({ ...a })),
          };
        }
        case "accounts.remove": {
          const t = now();
          const hostId = _to || HOST_A;
          const hostName = devices.find((x) => x.id === hostId)?.name ?? "我的 MacBook";
          const list = getMobileMockRegisteredAccounts(hostId, hostName, t);
          const { provider, accountId, allowActive } = (params as {
            provider: ManagedAccountProvider;
            accountId: string;
            allowActive?: boolean;
          });
          const idx = list.findIndex((a) => a.provider === provider && a.id === accountId);
          if (idx < 0) {
            return {
              ok: false,
              error: "未找到指定的本地已登记账号",
              accounts: list.filter((a) => a.provider === provider).map((a) => ({ ...a })),
            };
          }
          if (list[idx]!.isActive && !allowActive) {
            return {
              ok: false,
              error: "当前活跃账号需确认后才可移除",
              accounts: list.filter((a) => a.provider === provider).map((a) => ({ ...a })),
            };
          }
          list.splice(idx, 1);
          return {
            ok: true,
            removedId: accountId,
            accounts: list.filter((a) => a.provider === provider).map((a) => ({ ...a })),
          };
        }
        case "host.usage": {
          const t = now();
          const hostId = _to || HOST_A;
          const hostName = devices.find((x) => x.id === hostId)?.name ?? "我的 MacBook";
          const win = (params as { window?: "24h" | "7d" | "30d" })?.window ?? "7d";
          const total = {
            key: "total",
            label: "total",
            sessions: 18,
            steps: 240,
            prompts: 72,
            input: 820_000,
            output: 128_000,
            cacheRead: 3_200_000,
            cacheWrite: 180_000,
            costUsd: 16.4,
          };
          return {
            window: win,
            since: t - 7 * DAY,
            fetchedAt: t,
            available: true,
            hostId,
            hostName,
            total,
            byHarness: [
              { ...total, key: "claude", label: "claude", costUsd: 9.8, sessions: 10 },
              { ...total, key: "codex", label: "codex", costUsd: 4.4, sessions: 5 },
              { ...total, key: "dsh", label: "dsh", costUsd: 2.2, sessions: 3 },
            ],
            byProject: [
              { ...total, key: "/workspace/pocket-app", label: "pocket-app", costUsd: 10.2, sessions: 11 },
              { ...total, key: "/workspace/relay-core", label: "relay-core", costUsd: 6.2, sessions: 7 },
            ],
            byModel: [
              { ...total, key: "claude-opus-4-6", label: "claude-opus-4-6", costUsd: 9.8, sessions: 10 },
              { ...total, key: "deepseek-reasoner", label: "deepseek-reasoner", costUsd: 2.2, sessions: 3 },
            ],
            byDay: [],
          };
        }
        case "harness.icons": {
          // Placeholder shapes standing in for what a computer's Uniflo would send (not the real marks).
          const ids = (params as { ids?: string[] }).ids ?? [];
          return { icons: Object.fromEntries(ids.filter((id) => MOCK_MARKS[id]).map((id) => [id, MOCK_MARKS[id]!])) };
        }
        case "folders.list":
          return { path: "~", displayPath: "~", parent: null, entries: [{ name: "code", path: "~/code" }] };
        case "agent.commands": {
          const a = agents.find((x) => x.key === p.agent);
          return {
            harness: a?.harness ?? "claude",
            commands: [
              { name: "/deploy", description: "部署并执行冒烟验证", category: "custom" as const, source: "project" as const },
              { name: "/grill-me", description: "深度问答确认方案细节", category: "skill" as const, source: "user" as const },
            ],
          };
        }
        case "agent.usage": {
          const a = agents.find((x) => x.key === p.agent);
          const t = now();
          if (a?.isShell) {
            return {
              harness: a.harness,
              sessionKey: a.sessionKey,
              session: null,
              models: [],
              day24h: null,
              day7d: null,
              quotas: [],
            };
          }
          const canonicalHarness =
            canonicalUnifloHarnessId(a?.harness) ?? a?.harness?.trim().toLowerCase() ?? "claude";
          const activeModel =
            a?.model ??
            (canonicalHarness === "codex"
              ? "gpt-5.4"
              : canonicalHarness === "gemini" || canonicalHarness === "antigravity"
                ? "gemini-2.5-pro"
                : canonicalHarness === "claude"
                  ? "claude-opus-5-5"
                  : undefined);
          const breakdownModel = activeModel ?? "claude-opus-5-5";
          const quotas = buildMockQuotasForAgent(a, t);
          const session = {
            turns: 4,
            steps: 18,
            prompts: 4,
            input: 141_017,
            output: 26_551,
            turnOutputRate: { startedAt: t - 60_000, elapsedMs: 50_000, outputTokens: 2_120 },
            cacheRead: 530_620,
            cacheWrite: 12_400,
            reasoning: 1_840,
            costUsd: 1.42,
            unpricedSteps: 0,
            contextTokens: a?.contextTokens ?? 73_266,
            contextLimit: a?.contextLimit ?? 200_000,
            contextPct:
              a?.contextTokens && a?.contextLimit
                ? Math.round((a.contextTokens / a.contextLimit) * 10_000) / 100
                : 36.63,
          };
          if (p.lite === true) {
            return {
              harness: a?.harness ?? "claude-code",
              sessionKey: a?.sessionKey,
              ...(activeModel ? { model: activeModel } : {}),
              session,
              models: [],
              day24h: null,
              day7d: null,
              quotas,
            };
          }
          return {
            harness: a?.harness ?? "claude-code",
            sessionKey: a?.sessionKey,
            ...(activeModel ? { model: activeModel } : {}),
            session,
            models: [
              { model: breakdownModel, steps: 14, input: 118_000, output: 22_100, cacheRead: 490_000, cacheWrite: 12_400, costUsd: 1.31, unpricedSteps: 0 },
              { model: "claude-haiku-5-5", steps: 4, input: 23_017, output: 4_451, cacheRead: 40_620, cacheWrite: 0, costUsd: 0.11, unpricedSteps: 0 },
            ],
            day24h: {
              harness: { key: canonicalUnifloHarnessId(a?.harness) ?? "claude", label: a?.harness ?? "claude-code", sessions: 6, steps: 84, prompts: 18, input: 320_000, output: 54_000, cacheRead: 1_900_000, cacheWrite: 45_000, costUsd: 4.86 },
              total: { key: "total", label: "total", sessions: 11, steps: 142, prompts: 31, input: 580_000, output: 88_000, cacheRead: 2_840_000, cacheWrite: 62_000, costUsd: 8.15 },
            },
            day7d: {
              harness: { key: canonicalUnifloHarnessId(a?.harness) ?? "claude", label: a?.harness ?? "claude-code", sessions: 28, steps: 512, prompts: 109, input: 1_840_000, output: 310_000, cacheRead: 9_600_000, cacheWrite: 220_000, costUsd: 26.4 },
              total: { key: "total", label: "total", sessions: 44, steps: 890, prompts: 192, input: 3_120_000, output: 495_000, cacheRead: 14_200_000, cacheWrite: 310_000, costUsd: 41.8 },
            },
            quotas,
          };
        }
        case "agent.models": {
          const a = agents.find((x) => x.key === p.agent);
          if (a && canonicalUnifloHarnessId(a.harness) === "codex") {
            const models = demoCodexModels();
            const currentModel = a.model ?? models[0]!.id;
            const thinkingLevels = resolveThinkingLevelsForModel({ harness: a.harness, models, currentModel });
            return { harness: a.harness, currentModel, currentThinking: a.thinkingLevel ?? "high", models,
              thinkingLevels, canSwitch: !a.isShell, canSwitchThinking: !a.isShell && thinkingLevels.length > 0 };
          }
          const cur = a?.model ?? "claude-opus-5-5";
          const pool = [
            { id: "claude-opus-5-5", label: "Claude Opus 5.5", provider: "anthropic", contextWindow: 200_000, reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh", "max"], source: "recent" as const },
            { id: "claude-sonnet-5", label: "Claude Sonnet 5", provider: "anthropic", contextWindow: 200_000, reasoning: true, thinkingLevels: ["low", "medium", "high"], source: "recent" as const },
            { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", provider: "openai", contextWindow: 1_050_000, reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" as const },
            { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon High", provider: "google", contextWindow: 1_048_576, reasoning: true, source: "catalog" as const },
            { id: "deepseek-reasoner", label: "DeepSeek Reasoner", provider: "deepseek", contextWindow: 128_000, reasoning: true, thinkingLevels: ["low", "medium", "high"], source: "catalog" as const },
          ];
          return {
            harness: a?.harness ?? "claude-code",
            currentModel: cur,
            currentThinking: a?.thinkingLevel ?? "high",
            ...(a && modelRoles.has(a.key) ? { modelRoles: { ...modelRoles.get(a.key) } } : {}),
            thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
            canSwitchThinking: !a?.isShell,
            canSwitch: !a?.isShell,
            ...(a?.isShell ? { reason: "普通终端不支持切换模型" } : {}),
            models: [{ id: cur, label: cur, contextWindow: 200_000, reasoning: true, thinkingLevels: ["low", "medium", "high", "xhigh", "max"], source: "current" as const }, ...pool.filter((x) => x.id !== cur)],
          };
        }
        case "agent.setModel": {
          const a = agents.find(x => x.key === p.agent);
          if (p.target && (!a || !matchesSwitchTarget(p.target, a))) throw new Error("会话已更换");
          if (!a || a.isShell || a.exitedToShell) throw new Error("当前会话不支持切换模型");
          const harness = normalizeSwitchHarness(a.harness);
          if (p.roleSlot) {
            if (harness !== "omp" || !OMP_MODEL_ROLES.includes(p.roleSlot) || !p.modelId) throw new Error("无效角色模型");
            const roles = { ...modelRoles.get(a.key), [p.roleSlot]: p.thinkingLevel ? `${stripModelEffortSuffix(p.modelId)}:${p.thinkingLevel}` : p.modelId };
            modelRoles.set(a.key, roles);
            return { ok: true, application: "configured", modelRoles: { ...roles } };
          }
          const codex = harness === "codex";
          const currentModel = p.modelId ?? a.model ?? (codex ? demoCodexModels()[0]!.id : "claude-opus-5-5");
          const currentThinking = p.thinkingLevel ?? (codex && currentModel !== a.model ? "high" : a.thinkingLevel ?? "high");
          const levels = codex ? resolveThinkingLevelsForModel({ harness: a.harness, models: demoCodexModels(), currentModel }) : ["low", "medium", "high", "xhigh", "max"];
          if (!levels.includes(currentThinking)) throw new Error("该模型不支持所选思考等级");
          if (a.model !== currentModel || a.thinkingLevel !== currentThinking) {
            agents = agents.map(item => item === a ? { ...item, model: currentModel, thinkingLevel: currentThinking } : item);
            publish();
          }
          return { ok: true, application: "observed", currentModel, currentThinking };
        }
        case "agent.btw": {
          const a = agents.find((x) => x.key === p.agent);
          const q = typeof p.question === "string" ? p.question.trim() : "";
          return {
            answer: `（演示旁路 /btw）已只读查看 ${a?.title || a?.harness || "Agent"}：${q}`,
            model: a?.model ?? "demo-sidechannel",
            durationMs: 38,
          };
        }
        case "spaces.sync": {
          const sp = (params ?? {}) as { mode?: "sync" | "migrate" | "spaces_only"; syncAgents?: boolean };
          const syncAgents = sp.mode !== "spaces_only" && sp.syncAgents !== false;
          return {
            syncedToCore: 1,
            syncedToHerdr: 0,
            syncedAgentsToHerdr: syncAgents ? 2 : 0,
            migratedAgents: syncAgents || sp.mode === "migrate" ? 1 : 0,
            herdrAvailable: true,
            spaces: DEMO_SPACES,
          };
        }
        case "space.delete":
          return { ok: true, closedTerminals: 0 };
        case "agent.seen":
          agents = agents.map((a) => (a.key === p.agent && a.status === "done" ? { ...a, status: "idle" } : a));
          publish();
          return { ok: true };
        case "agent.runtime": return agents.find((a) => a.key === p.agent)?.runtime ?? { processes: [] };
        case "agent.process.detail": {
          const ap = (params ?? {}) as { agent?: string; pid?: number };
          const hit = agents.find((a) => a.key === ap.agent);
          const procs = hit?.runtime?.processes ?? [];
          const pid = Number(ap.pid ?? 0);
          const proc = procs.find((item) => item.pid === pid) ?? procs[0];
          return {
            pid: proc?.pid ?? pid,
            ppid: proc?.ppid ?? 1,
            name: proc?.name ?? "node",
            command: proc?.command ?? "node --watch",
            cwd: hit?.cwd ?? "~/work/demo-app",
            state: proc?.state ?? "S",
            elapsedSec: proc?.elapsedSec ?? 120,
            cpuPct: proc?.cpuPct ?? 1.8,
            rssKb: proc?.rssKb ?? 98_304,
            alive: true,
            ports: proc?.ports ?? [],
            children: procs.filter((item) => item.ppid === (proc?.pid ?? pid)),
            output: `$ ${proc?.command ?? "node --watch"}\n\n[ready] Process PID ${proc?.pid ?? pid} healthy`,
            outputSource: "演示进程输出 · stdout",
            outputTruncated: false,
            capturedAt: Date.now(),
          };
        }
        case "palette.search": {
          const startedAt = Date.now();
          const sp = (params ?? {}) as { q?: string; scope?: "all" | "content" | "files"; limit?: number; agentKeys?: string[] };
          const qStr = typeof sp.q === "string" ? sp.q.trim() : "";
          const lim = typeof sp.limit === "number" && sp.limit > 0 ? sp.limit : 24;
          const allowKeys = Array.isArray(sp.agentKeys) && sp.agentKeys.length > 0 ? new Set(sp.agentKeys) : null;
          if (!qStr || sp.scope === "files") {
            return { contentHits: [], fileHits: [], engine: "mock", tookMs: 1 };
          }
          const tokens = qStr
            .split(/\s+/)
            .map((raw) => raw.replace(/^(?:path|chat|agent|host):/i, "").trim().toLowerCase())
            .filter(Boolean);
          if (tokens.length === 0) {
            return { contentHits: [], fileHits: [], engine: "mock", tookMs: 1 };
          }
          const maxSnippetChars = 132;
          const leadingContextChars = 26;
          const maxHitsPerSession = 2;
          const hostAgents = agents.filter(
            (a) => a.deviceId === _to && (!allowKeys || allowKeys.has(a.key)),
          );
          const extractEventText = (ev: ConvEvent): string => {
            if ("text" in ev && typeof ev.text === "string" && ev.text) return ev.text;
            if ("summary" in ev && typeof ev.summary === "string" && ev.summary) return ev.summary;
            if (ev.kind === "tool_result") {
              const out = typeof ev.output === "string" ? ev.output : "";
              return ev.name ? `${ev.name}: ${out}` : out;
            }
            if (ev.kind === "tool_call") {
              const name = ev.name ?? "";
              const inp = typeof ev.input === "string" ? ev.input : ev.input ? JSON.stringify(ev.input) : "";
              return inp ? `${name} ${inp.slice(0, 240)}` : name;
            }
            return "";
          };
          const buildSnippet = (raw: string, needle: string): string => {
            const cleaned = raw.replace(/\s+/g, " ").trim();
            if (cleaned.length <= maxSnippetChars) return cleaned;
            const hitIdx = cleaned.toLowerCase().indexOf(needle);
            const start = Math.max(0, (hitIdx >= 0 ? hitIdx : 0) - leadingContextChars);
            const end = Math.min(cleaned.length, start + maxSnippetChars);
            return `${start > 0 ? "…" : ""}${cleaned.slice(start, end)}${end < cleaned.length ? "…" : ""}`;
          };
          const kindWeight = (kind: string): number =>
            kind === "user_message" ? 1.25 : kind === "assistant_message" ? 1.15 : kind === "tool_call" ? 0.95 : 0.85;
          const contentHits: {
            sessionKey: string;
            agentKey?: string;
            harness: string;
            title?: string;
            cwd?: string;
            eventId?: string;
            eventKind?: string;
            snippet: string;
            ts?: number;
            score: number;
            source: "live_rg";
          }[] = [];

          for (const a of hostAgents) {
            const title = a.title?.trim() || a.where || a.harness;
            if (a.sessionKey) {
              const events = [...baseConversation(a.sessionKey), ...(sent[a.sessionKey] ?? [])];
              let sessionHits = 0;
              for (let idx = events.length - 1; idx >= 0; idx--) {
                const ev = events[idx]!;
                const raw = extractEventText(ev);
                if (!raw) continue;
                const lower = raw.toLowerCase();
                if (!tokens.every((t) => lower.includes(t))) continue;
                contentHits.push({
                  sessionKey: a.sessionKey,
                  agentKey: a.key,
                  harness: a.harness,
                  title,
                  cwd: a.cwd,
                  eventId: ev.id,
                  eventKind: ev.kind,
                  snippet: buildSnippet(raw, tokens[0]!),
                  ts: ev.ts,
                  score: Math.round((40 + tokens.join("").length * 12) * kindWeight(ev.kind)),
                  source: "live_rg",
                });
                sessionHits += 1;
                if (sessionHits >= maxHitsPerSession) break;
              }
              if (sessionHits > 0) continue;
            }
            if (a.preview && tokens.every((t) => a.preview!.toLowerCase().includes(t))) {
              contentHits.push({
                sessionKey: a.sessionKey || `preview:${a.key}`,
                agentKey: a.key,
                harness: a.harness,
                title,
                cwd: a.cwd,
                eventKind: "assistant_message",
                snippet: buildSnippet(a.preview, tokens[0]!),
                ts: a.statusSince ?? a.updatedAt,
                score: 48,
                source: "live_rg",
              });
            }
          }
          contentHits.sort((x, y) => y.score - x.score || (y.ts ?? 0) - (x.ts ?? 0));
          return {
            contentHits: contentHits.slice(0, lim),
            fileHits: [],
            engine: "mock",
            tookMs: Math.max(1, Date.now() - startedAt),
          };
        }
        case "agent.ports": {
          const ap = (params ?? {}) as { agent?: string; action?: "list" | "stop"; pid?: number; port?: number };
          const hit = agents.find((a) => a.key === ap.agent);
          if (!hit) return { ports: [] };
          if (ap.action === "stop" && typeof ap.port === "number") {
            const nextPorts = (hit.listeningPorts ?? []).filter((pt) => pt.port !== ap.port);
            agents = agents.map((a) => (a.key === hit.key ? { ...a, listeningPorts: nextPorts } : a));
            publish();
            return { ports: nextPorts };
          }
          return { ports: hit.listeningPorts ?? [] };
        }
        case "tools.check": {
          const checked = demoToolUpdates.check(_to, devices.find((d) => d.id === _to)?.version ?? "0.2.25");
          if (demoAutoInstallByHost.has(_to) && checked.tools.guard) {
            checked.tools.guard = { ...checked.tools.guard, autoInstall: demoAutoInstallByHost.get(_to)! };
          }
          return checked;
        }
        case "tools.setAutoUpdate": {
          const autoInstall = Boolean((params as { autoInstall?: boolean } | undefined)?.autoInstall);
          demoAutoInstallByHost.set(_to, autoInstall);
          const tools = demoToolUpdates.inventory(_to);
          if (tools.guard) tools.guard = { ...tools.guard, autoInstall };
          return { ok: true as const, autoInstall, autoCheck: true, managedInstall: true, triggered: false, tools };
        }
        case "tools.update": {
          const device = devices.find((d) => d.id === _to);
          const { snapshot, version } = demoToolUpdates.update(_to, device?.version ?? "0.2.25", params as RpcParams<"tools.update">);
          if (device && device.version !== version) {
            devices = devices.map((d) => d === device ? { ...d, version } : d);
            publish();
          }
          return snapshot;
        }
        case "tools.updateStatus":
          return demoToolUpdates.status(_to, params as RpcParams<"tools.updateStatus">);
        case "webrtc.offer": case "direct.udp_punch":
          throw new Error("演示模式不支持 WebRTC 直连");
        case "files.list": {
          const fp = (params ?? {}) as { agent?: string; path?: string; hidden?: boolean; all?: boolean };
          const root = agents.find((a) => a.key === fp.agent)?.cwd ?? "/Users/me/code/chord-book";
          const cleanRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
          let rel = String(fp.path ?? "").replace(/\\/g, "/");
          if (rel === cleanRoot) rel = "";
          else if (rel.startsWith(`${cleanRoot}/`)) rel = rel.slice(cleanRoot.length + 1);
          rel = rel.replace(/^\/+|\/+$/g, "");
          const matched = DEMO_FILES.filter(
            (f) => f.dir === rel && (fp.hidden || !f.hidden) && (fp.all || !f.ignored),
          );
          const entries: FileEntry[] = matched
            .sort((a, b) => Number(b.kind === "dir") - Number(a.kind === "dir") || a.name.localeCompare(b.name))
            .map((f) => ({
              name: f.name,
              path: rel ? `${rel}/${f.name}` : f.name,
              kind: f.kind,
              ...(f.kind === "file" ? { size: (f.body ?? "").length } : {}),
              mtime: now() - 10 * MIN,
              ...(f.hidden ? { hidden: true } : {}),
              ...(f.ignored ? { ignored: true } : {}),
              ...(f.private ? { private: true } : {}),
              ...(f.gitStatus ? { gitStatus: f.gitStatus } : {}),
            }));
          return { root, path: rel, entries, truncated: false };
        }
        case "files.read": {
          const fp = (params ?? {}) as {
            agent?: string;
            path?: string;
            offset?: number;
            maxBytes?: number;
            thumbnail?: boolean;
            thumbMaxPx?: number;
          };
          const root = agents.find((a) => a.key === fp.agent)?.cwd ?? "/Users/me/code/chord-book";
          const cleanRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
          let req = String(fp.path ?? "").replace(/\\/g, "/");
          if (req.startsWith(`${cleanRoot}/`)) req = req.slice(cleanRoot.length + 1);
          req = req.replace(/^\.\//, "").replace(/^\/+/, "");
          const fullOf = (f: DemoFileRecord) => (f.dir ? `${f.dir}/${f.name}` : f.name);
          let hit = DEMO_FILES.find((f) => f.kind === "file" && fullOf(f) === req);
          if (!hit && req) {
            const suffix = `/${req}`;
            hit = DEMO_FILES.find((f) => f.kind === "file" && !f.private && fullOf(f).endsWith(suffix));
          }
          if (!hit) throw new Error("没有这个文件");
          if (hit.private) throw new Error("这个文件可能含有密钥，不能查看");
          const body = hit.body ?? "";
          const totalSize = body.length;
          const offset = Math.max(0, Math.min(totalSize, typeof fp.offset === "number" ? Math.floor(fp.offset) : 0));
          const maxBytes = typeof fp.maxBytes === "number" && fp.maxBytes > 0 ? Math.floor(fp.maxBytes) : totalSize;
          const sliceText = body.slice(offset, offset + maxBytes);
          const bytes = sliceText.length;
          return {
            path: fullOf(hit),
            size: totalSize,
            mtime: now() - 10 * MIN,
            binary: false,
            kind: "text" as const,
            truncated: offset + bytes < totalSize,
            offset,
            bytes,
            text: sliceText,
            ...(fp.thumbnail ? { thumbnail: false } : {}),
            language: hit.language ?? hit.name.split(".").pop(),
          };
        }
        case "files.readChunk": {
          const text = "export const demo = true;\n";
          return {
            path: String((params as { path?: string })?.path ?? "src/index.ts"),
            size: text.length,
            mtime: now() - 10 * MIN,
            offset: 0,
            bytes: text.length,
            eof: true,
            mime: "text/plain; charset=utf-8",
            base64: "ZXhwb3J0IGNvbnN0IGRlbW8gPSB0cnVlOwo=",
          };
        }
        case "portal.list": {
          const rp = (params ?? {}) as { agent?: string; includeWindows?: boolean };
          const items = demoPortals
            .filter((it) => it.hostId === _to && (!rp.agent || it.agentKey === rp.agent))
            .sort((a, b) => b.updatedAt - a.updatedAt);
          const windows: RemoteWindowInfo[] | undefined = rp.includeWindows
            ? [
                { id: "screen:0", appName: "本地演示桌面", title: "示例桌面（本地模拟）", bounds: { x: 0, y: 0, width: DEMO_PORTAL_WIDTH, height: DEMO_PORTAL_HEIGHT }, isScreen: true },
                { id: "win:demo-board", appName: "本地演示窗口", title: "示例交互测试板（本地模拟）", bounds: { x: 0, y: 0, width: DEMO_PORTAL_WIDTH, height: DEMO_PORTAL_HEIGHT }, isScreen: false },
              ]
            : undefined;
          return { items, ...(windows ? { windows } : {}), capabilities: capsForHost(_to) };
        }
        case "portal.open": {
          const rp = (params ?? {}) as { agent?: string; kind?: PortalKind; target?: string; url?: string; windowId?: string; title?: string };
          const kind: PortalKind = rp.kind ?? "browser";
          const url = rp.url ?? (kind === "browser" ? rp.target || DEMO_PORTAL_DEFAULT_URL : undefined);
          const item: PortalItem = {
            id: `ptl-m-${++portalSeq}`,
            hostId: _to,
            ...(rp.agent ? { agentKey: rp.agent } : {}),
            kind,
            title:
              rp.title?.trim() ||
              (kind === "browser"
                ? DEMO_PORTAL_DEFAULT_TITLE
                : kind === "window"
                  ? rp.windowId === "screen:0" || !rp.windowId
                    ? "示例桌面（本地模拟）"
                    : "示例窗口（本地模拟）"
                  : rp.target || "示例文件"),
            subtitle: url ? `${DEMO_PORTAL_HONEST_LABEL} · ${url}` : rp.target || DEMO_PORTAL_HONEST_LABEL,
            ...(rp.target ? { targetPath: rp.target } : {}),
            ...(kind === "reveal" ? { parentDir: "docs", highlightName: (rp.target || "README.md").split("/").pop() } : {}),
            ...(url ? { url } : {}),
            ...(rp.windowId ? { windowId: rp.windowId } : {}),
            canInteract: kind === "browser" || kind === "window",
            width: DEMO_PORTAL_WIDTH,
            height: DEMO_PORTAL_HEIGHT,
            createdAt: now(),
            updatedAt: now(),
          };
          demoPortals.unshift(item);
          emitPortal("opened", item);
          const ticket: PortalFileTicket | undefined =
            kind === "file" || kind === "html" || kind === "reveal"
              ? { token: `m-${item.id}`, entryPath: "README.md", port: null, addrs: [], expiresAt: now() + 30 * MIN, mime: "text/plain; charset=utf-8", size: 128, isDir: false }
              : undefined;
          return { item, ...(ticket ? { ticket } : {}) };
        }
        case "portal.close": {
          const portalId = String((params as { portalId?: string })?.portalId ?? "");
          const idx = demoPortals.findIndex((it) => it.id === portalId);
          if (idx >= 0) {
            const [rem] = demoPortals.splice(idx, 1);
            demoPortalEngine.remove(portalId);
            if (rem) emitPortal("closed", rem);
          }
          return { ok: true };
        }
        case "portal.frame": {
          const portalId = String((params as { portalId?: string })?.portalId ?? "");
          const item = demoPortals.find((it) => it.id === portalId) ?? null;
          if (!item || (item.kind !== "browser" && item.kind !== "window")) return { frame: null, item };
          const frame = demoPortalEngine.getCurrentFrame(item);
          return { frame, item };
        }
        case "portal.input": {
          const rp = (params ?? {}) as { portalId?: string; input?: PortalInputAction };
          const item = demoPortals.find((it) => it.id === rp.portalId);
          if (!item) throw new Error("回传窗口不存在");
          if (rp.input) {
            const { frame, itemChanged, frameChanged } = demoPortalEngine.applyInput(item, rp.input);
            if (itemChanged || frameChanged) item.updatedAt = now();
            if (itemChanged) emitPortal("updated", item);
            if (frameChanged && (item.kind === "browser" || item.kind === "window")) emitPortalFrame(item, frame);
          }
          return { ok: true, ...(item.url ? { url: item.url } : {}), title: item.title };
        }
        case "portal.fileTicket":
          return { token: `m-tok-${now().toString(36)}`, entryPath: "README.md", port: null, addrs: [], expiresAt: now() + 30 * MIN, mime: "text/plain; charset=utf-8", size: 128, isDir: false } satisfies PortalFileTicket;
        case "portal.dirList": {
          const entries: FileEntry[] = [
            { name: "src", path: "src", kind: "dir", mtime: now() - 10 * MIN },
            { name: "README.md", path: "README.md", kind: "file", size: 512, mtime: now() - 10 * MIN },
            { name: "demo-guide.md", path: "docs/demo-guide.md", kind: "file", size: 320, mtime: now() - 10 * MIN },
          ];
          return { dirPath: "~/code/chord-book", parentDir: "~/code", highlightName: "README.md", entries, truncated: false };
        }
        case "portal.bundleHtml":
          return { html: "<!doctype html><html><body><h2>Demo HTML</h2></body></html>", title: "index.html" };
        case "restore.list": {
          const rp = (params ?? {}) as { includeLive?: boolean; query?: string };
          const q = typeof rp.query === "string" ? rp.query.trim().toLowerCase() : "";
          const liveItems = rp.includeLive
            ? agents
                .filter((a) => a.deviceId === _to && !a.isShell)
                .map((a) => ({
                  id: `live:${a.key}`,
                  source: "live" as const,
                  reason: "live_running" as const,
                  harness: a.harness,
                  title: a.title,
                  preview: a.preview,
                  sessionKey: a.sessionKey,
                  address: a.localId,
                  where: a.where,
                  cwd: a.cwd,
                  model: a.model,
                  lastStatus: a.status,
                  lastSeenAt: a.updatedAt,
                  canResume: true,
                  liveAgentKey: a.key,
                }))
            : [];
          const historyItems = [
            {
              id: "uniflo:claude:demo-prev-session",
              source: "uniflo_recent" as const,
              reason: "recent_stopped" as const,
              harness: "claude",
              title: "示例历史会话 · 快速恢复演示",
              sessionKey: "claude:demo-prev-session",
              cwd: "~/code/chord-book",
              model: "claude-opus-5-5",
              lastSeenAt: now() - 45 * MIN,
              canResume: true,
            },
          ];
          const items = [...liveItems, ...historyItems].filter((it) => {
            if (!q) return true;
            return `${it.title ?? ""} ${it.harness} ${it.cwd ?? ""}`.toLowerCase().includes(q);
          });
          return { ...demoRestoreSettings(_to, method), unifloReady: true, trackedLostCount: 0, items };
        }
        case "restore.resume": {
          const rp = (params ?? {}) as { id?: string };
          if (typeof rp.id === "string" && rp.id.startsWith("live:")) {
            return { resumed: [], skipped: 1, errors: [], existingAgent: rp.id.slice(5) };
          }
          return { resumed: [], skipped: 0, errors: ["演示模式仅预览恢复列表"] };
        }
        case "restore.dismiss":
          return { ok: true as const, dismissed: 1 };
        case "session.wake" as never: {
          const rp = (params ?? {}) as { agent?: string };
          const target = agents.find((a) => a.key === rp.agent);
          if (!target) {
            return { ok: false, status: "noop", agentKey: rp.agent ?? "", error: "agent_not_found" };
          }
          const mutable = target as Agent & { dormant?: boolean; dormantReason?: string };
          const wasDormant = Boolean(mutable.dormant);
          if (wasDormant) {
            delete mutable.dormant;
            delete mutable.dormantReason;
          }
          return {
            ok: true,
            status: wasDormant ? "resumed" : "live",
            agentKey: target.key,
            ...(target.sessionKey ? { sessionKey: target.sessionKey } : {}),
          };
        }
        case "subagent.send": {
          const rp = (params ?? {}) as { rosterName?: string; subLabel?: string };
          const targetLabel = rp.rosterName?.trim() ? `@${rp.rosterName.trim()}` : rp.subLabel?.trim() || "子 Agent";
          return { ok: true as const, delivery: "coordinator_relay" as const, targetLabel, queued: false };
        }
        case "session.rewind": {
          const rp = (params ?? {}) as { agent?: string; mode?: string; messageText?: string; undoSteps?: number };
          const targetAgent = agents.find((a) => a.key === rp.agent);
          const capInfo = getRewindCapabilityInfo(targetAgent?.harness ?? "claude");
          const mode =
            rp.mode === "native_tui" ||
            rp.mode === "native_tree" ||
            rp.mode === "native_undo" ||
            rp.mode === "native_restore" ||
            rp.mode === "context_reset_replay"
              ? rp.mode
              : ("context_reset_replay" as const);
          const command =
            mode === "native_tui"
              ? "/rewind"
              : mode === "native_tree"
                ? capInfo.treeCommand ?? "/tree"
                : mode === "native_undo"
                  ? capInfo.supportsUndoSteps && typeof rp.undoSteps === "number" && rp.undoSteps > 1
                    ? `${capInfo.undoCommand ?? "/undo"} ${rp.undoSteps}`
                    : capInfo.undoCommand ?? "/undo"
                  : mode === "native_restore"
                    ? capInfo.restoreCommand ?? "/restore"
                    : capInfo.resetCommand;
          return {
            ok: true as const,
            mode,
            capability: capInfo.capability,
            command,
            ...(typeof rp.messageText === "string" ? { restoredText: rp.messageText } : {}),
            boundaryTs: now(),
            panelState: mode === "context_reset_replay" ? ("none" as const) : ("interactive_open" as const),
          };
        }
        default:
          throw new Error("unsupported");
      }
    },
    subscribe(_to: string, stream: StreamKind, params: unknown, onEvent: (event: any) => void, onState?: (event: any) => void) {
      onState?.({ status: "open", result: { kind: stream } });
      if (stream === "portal") {
        const rp = (params ?? {}) as { portalId?: string; agent?: string };
        const w = { hostId: _to, agentKey: rp.agent, portalId: rp.portalId, onEvent };
        portalWatchers.add(w);
        let hbTimer: ReturnType<typeof setInterval> | null = null;
        if (rp.portalId) {
          const item = demoPortals.find((it) => it.id === rp.portalId);
          if (item && (item.kind === "browser" || item.kind === "window")) {
            const frame = demoPortalEngine.getCurrentFrame(item);
            onEvent({ kind: "portal_frame", ...frame } satisfies PortalStreamEvent);
            onEvent({ kind: "portal_heartbeat", portalId: item.id, lastSentSeq: frame.seq, idle: true, fps: 0, at: Date.now() } satisfies PortalStreamEvent);
            hbTimer = setInterval(() => {
              if (!isActiveSession()) return;
              const live = demoPortals.find((it) => it.id === rp.portalId);
              if (!live) return;
              const latest = demoPortalEngine.getCurrentFrame(live);
              onEvent({ kind: "portal_heartbeat", portalId: live.id, lastSentSeq: latest.seq, idle: true, fps: 0, at: Date.now() } satisfies PortalStreamEvent);
            }, 2500);
          }
        }
        const disposePortal = () => {
          if (hbTimer) clearInterval(hbTimer);
          portalWatchers.delete(w);
          cleanups.delete(disposePortal);
        };
        cleanups.add(disposePortal);
        return disposePortal;
      }
      const p = (params ?? {}) as Partial<TerminalStreamParams> & { sub?: string };
      if (stream === "terminal") {
        // Queue marks for the bubbles of messages sent from here.
        const stop = p.agent ? listen(queueSinks, p.agent, onEvent) : () => undefined;
        // Like a host: no screen for a queue-only stream; for a rows viewer, the whole screen once, then what changed.
        if (p.screen === false) return stop;
        let last: string[] | null = null;
        let seq = 0;
        const paint = () => {
          if (!isActiveSession()) return;
          const s = screen(p.agent);
          if (!p.rows) return onEvent({ kind: "terminal", screen: { ...s, cols: 46, rows: 28 }, at: now() });
          const lines = s.ansi.split("\n");
          const change = rowsChange(last, lines);
          if (!change) return;
          last = lines;
          onEvent({ kind: "terminal_rows", seq: ++seq, cols: 46, rows: 28, ...change, at: now() } satisfies TerminalRowsEvent);
        };
        const first = setTimeout(paint, 120);
        const timer = setInterval(paint, 500);
        const disposeStream = () => {
          clearTimeout(first);
          clearInterval(timer);
          cleanups.delete(disposeStream);
          stop();
        };
        cleanups.add(disposeStream);
        return disposeStream;
      }
      const session = p.sub ? undefined : agents.find((x) => x.key === p.agent)?.sessionKey;
      return session ? listen(sessionSinks, session, onEvent) : () => undefined;
    },
    ping() {
      if (!isActiveSession()) return;
      useLive.setState({ rttMs: null });
    },
    close() {
      closed = true;
      clearTimeout(boot);
      clearInterval(tick);
      for (const stopSub of [...cleanups]) stopSub();
      cleanups.clear();
      for (const t of sessionTimers) clearTimeout(t);
      sessionTimers.length = 0;
      for (const t of timers) clearTimeout(t);
      timers = [];
      if (mockAssistantReplyTimer) {
        clearTimeout(mockAssistantReplyTimer);
        mockAssistantReplyTimer = null;
      }
    },
  };
}

const DEMO_SIMULATED_DEVICE_PRESETS: ReadonlyArray<{
  name: string;
  kind: DeviceKind;
  platform: string;
}> = [
  { name: "演示设备 · 备用 Mac mini", kind: "host", platform: "darwin" },
  { name: "演示设备 · 工作台笔记本", kind: "host", platform: "linux" },
  { name: "演示设备 · 备用手机", kind: "viewer", platform: "android" },
];

export const mockApi = {
  async pair(_code: string, name: string, platform: string): Promise<PairResponse> {
    await new Promise((r) => setTimeout(r, 400));
    return {
      token: "mock-token",
      device: { id: "dev_this_phone", name, kind: "viewer", platform, online: true, createdAt: now(), lastSeenAt: now() },
    };
  },
  async joinRequest(id: string): Promise<JoinRequest> {
    await new Promise((r) => setTimeout(r, 250));
    return { id, name: "演示设备 · 家里的 Mac mini", kind: "host", platform: "darwin", expiresAt: now() + 5 * MIN };
  },
  async answerJoin(id: string, allow: boolean): Promise<Device | null> {
    await new Promise((r) => setTimeout(r, 300));
    if (!allow) return null;
    const d: Device = { id: `dev_${id.slice(0, 6)}`, name: "演示设备 · 家里的 Mac mini", kind: "host", platform: "darwin", online: true, createdAt: now(), lastSeenAt: now(), sources: ["hc"], version: "0.1.0" };
    devices = [...devices.filter((x) => x.id !== d.id), d];
    publish();
    return d;
  },
  async createPairCode(_kind?: DeviceKind): Promise<PairCode> {
    await new Promise((r) => setTimeout(r, 250));
    const code = "DEMO-PREVIEW";
    return { code, expiresAt: now() + 10 * MIN, link: pairLink(MOCK_PUBLIC_URL, code) };
  },
  async simulateDemoDeviceJoin(): Promise<Device> {
    if (devices.length === 0) devices = makeDevices();
    const existingSimCount = devices.filter((d) => d.id.startsWith("dev_demo_sim_")).length;
    const preset = DEMO_SIMULATED_DEVICE_PRESETS[existingSimCount % DEMO_SIMULATED_DEVICE_PRESETS.length]!;
    const seq = existingSimCount + 1;
    const suffix = existingSimCount >= DEMO_SIMULATED_DEVICE_PRESETS.length ? ` #${seq}` : "";
    const t = now();
    const simulated: Device = {
      id: `dev_demo_sim_${seq}`,
      name: `${preset.name}${suffix}`,
      kind: preset.kind,
      platform: preset.platform,
      online: true,
      createdAt: t,
      lastSeenAt: t,
      ...(preset.kind === "host" ? { sources: ["hc"], version: "0.1.0" } : {}),
    };
    devices = [...devices.filter((x) => x.id !== simulated.id), simulated];
    publish();
    return simulated;
  },
  async revoke(id: string): Promise<void> {
    devices = devices.filter((d) => d.id !== id);
    agents = agents.filter((a) => a.deviceId !== id);
    publish();
  },
};

// ---------------------------------------------------------------------------
// Demo assistant: canned answers over the demo agents, so the assistant screen
// can be tried without a relay. It never touches anything real.
// ---------------------------------------------------------------------------

type AssistantSink = { upsert: (item: AssistantItem) => void; busy: (busy: boolean, label?: string) => void; reset: (s: AssistantState) => void };
let assistantItems: AssistantItem[] = [];
/** "开始新对话" was used: the perf demo does not refill its history. */
let assistantCleared = false;
/** Seeded on first use; cancelling them all shows the empty state. */
let assistantReminders: Reminder[] | null = null;

/** What the demo starts with: a time that also watches an agent, a long one tomorrow, and two that only watch. */
function demoReminders(): Reminder[] {
  const t = now();
  const tomorrow = new Date(t + 86_400_000);
  tomorrow.setHours(9, 30, 0, 0);
  return [
    { id: "r-demo-1", text: "该看一眼桌宠动画的进度了，顺便看看帧率有没有打到日志里", createdAt: t - 5 * MIN, dueAt: t + 25 * MIN, agent: agentKey(HOST_A, "hc", "t4f"), until: "finished" },
    {
      id: "r-demo-2",
      text: "把 notes-cli 0.2.8 的发布说明发到群里：先列三个修复（导出时中文文件名乱码、同步冲突时丢了最后一次编辑、Windows 上路径大小写不一致），再写升级步骤，最后提醒大家旧的设置文件要手动迁移，不然启动会报错，迁移命令在 README 的“升级”一节。",
      createdAt: t - 50 * MIN,
      dueAt: tomorrow.getTime(),
    },
    { id: "r-demo-3", text: "重启 relay 那个在等你拍板了", createdAt: t - 12 * MIN, agent: agentKey(HOST_B, "hc", "t8"), until: "blocked" },
    { id: "r-demo-4", text: "「日志清理脚本影响范围评估」回完了", createdAt: t - 3 * MIN, agent: agentKey(HOST_B, "hc", "t3"), until: "finished" },
  ];
}

function remindersNow(): Reminder[] {
  // The relay fires due reminders and drops them; the demo just lets them go.
  assistantReminders = (assistantReminders ?? demoReminders()).filter((r) => !r.dueAt || r.dueAt > now());
  return assistantReminders;
}
let assistantConfirm: AssistantConfirm = "never";
let assistantPlugins: AssistantSettings["plugins"] = {};
let assistantWebhooks: AssistantSettings["webhooks"] = [];
let assistantAvatarId: string | undefined;
let assistantCustomName: string | undefined;
let assistantStatusIndicatorSkin: StatusIndicatorSkin | undefined;
let assistantAgentIconTheme: string | undefined;
let assistantLiveAvatarDiyEnabled: boolean | undefined;
let assistantLiveAvatarRig: LiveAvatarRigConfigV1 | null | undefined;
let assistantTeaHouseEnabled: boolean | undefined;
let assistantActionChainEnabled = false;
let assistantActionChainBackend: AssistantSettings["actionChainBackend"] = null;
let assistantSink: AssistantSink | null = null;

function aid(prefix: string) {
  return `${prefix}${now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function aput(item: AssistantItem) {
  if (!isMockServer(useSettings.getState().server)) return;
  const i = assistantItems.findIndex((x) => x.id === item.id);
  if (i >= 0) assistantItems[i] = item;
  else assistantItems.push(item);
  assistantSink?.upsert(item);
}

function demoState(): AssistantState {
  if (perfDemo() && !assistantItems.length && !assistantCleared) assistantItems = perfAssistantItems();
  const hasPlugins = Object.values(assistantPlugins ?? {}).some(Boolean);
  return {
    items: assistantItems.slice(),
    busy: false,
    ready: true,
    voice: false,
    model: "演示",
    reminders: remindersNow().slice(),
    settings: {
      confirm: assistantConfirm,
      ...(hasPlugins ? { plugins: { ...assistantPlugins } } : {}),
      ...(assistantWebhooks?.length ? { webhooks: assistantWebhooks.map((w) => ({ ...w })) } : {}),
      ...(assistantAvatarId !== undefined ? { avatarId: assistantAvatarId } : {}),
      ...(assistantCustomName !== undefined ? { customName: assistantCustomName } : {}),
      ...(assistantStatusIndicatorSkin !== undefined ? { statusIndicatorSkin: assistantStatusIndicatorSkin } : {}),
      ...(assistantAgentIconTheme !== undefined ? { agentIconTheme: assistantAgentIconTheme } : {}),
      ...(assistantLiveAvatarDiyEnabled !== undefined ? { liveAvatarDiyEnabled: assistantLiveAvatarDiyEnabled } : {}),
      ...(assistantLiveAvatarRig !== undefined ? { liveAvatarRig: assistantLiveAvatarRig } : {}),
      ...(assistantTeaHouseEnabled !== undefined ? { teaHouseEnabled: assistantTeaHouseEnabled } : {}),
      ...(assistantActionChainEnabled ? { actionChainEnabled: true } : {}),
      ...(assistantActionChainBackend ? { actionChainBackend: { ...assistantActionChainBackend } } : {}),
    },
  };
}

let mockAssistantReplyTimer: ReturnType<typeof setTimeout> | null = null;
type DemoCalendarWriter = (task: WorkspaceTask) => void | Promise<void>;
let demoCalendarWriter: DemoCalendarWriter | null = null;
let demoScheduledTasks: WorkspaceTask[] = [];

function persistDemoCalendarTask(task: WorkspaceTask): void {
  demoScheduledTasks = [...demoScheduledTasks.filter((t) => t.id !== task.id), task];
  if (demoCalendarWriter) {
    void Promise.resolve(demoCalendarWriter(task)).catch(() => undefined);
    return;
  }
  void import("./assistantWorkspace")
    .then((mod) => mod.updateWorkspaceItem(task.id, { kind: "task", value: task }))
    .catch(() => undefined);
}

export const mockAssistant = {
  bind(sink: AssistantSink) {
    assistantSink = sink;
  },
  bindCalendarWriter(writer: DemoCalendarWriter | null) {
    demoCalendarWriter = writer;
  },
  scheduledTasks(): readonly WorkspaceTask[] {
    return demoScheduledTasks.slice();
  },
  state: demoState,
  say(
    text: string,
    sourceHint?: AssistantSourceDeviceHint,
    images?: readonly AssistantImageUploadInput[],
  ) {
    if (!isMockServer(useSettings.getState().server)) return;
    const saySession = timers;
    if (mockAssistantReplyTimer) {
      clearTimeout(mockAssistantReplyTimer);
      mockAssistantReplyTimer = null;
    }
    const sourceDevice: AssistantSourceDevice | undefined = sourceHint
      ? {
          viewerDeviceId: "mock-mobile",
          viewerDeviceName: "演示手机",
          ...(sourceHint.viewerPlatform ? { viewerPlatform: sourceHint.viewerPlatform } : {}),
          ...(sourceHint.clientKind ? { clientKind: sourceHint.clientKind } : {}),
        }
      : undefined;
    const attachments: AssistantItemAttachment[] | undefined = images?.length
      ? images.map((img, idx) => ({
          id: aid("att"),
          kind: "image" as const,
          name: img.name || `image-${idx + 1}.jpg`,
          mime: img.mime || "image/jpeg",
          size: Math.max(1, Math.floor((img.data.length * 3) / 4)),
          ...(img.width !== undefined ? { width: img.width } : {}),
          ...(img.height !== undefined ? { height: img.height } : {}),
          previewUrl: `data:${img.mime || "image/jpeg"};base64,${img.data}`,
        }))
      : undefined;
    aput({
      id: aid("u"),
      ts: now(),
      role: "user",
      text,
      via: "text",
      ...(attachments ? { attachments } : {}),
      ...(sourceDevice ? { sourceDevice } : {}),
    });
    assistantSink?.busy(true, "在想");
    const replyTimer = setTimeout(() => {
      const idx = saySession.indexOf(replyTimer);
      if (idx >= 0) saySession.splice(idx, 1);
      if (mockAssistantReplyTimer === replyTimer) mockAssistantReplyTimer = null;
      if (timers !== saySession || !isMockServer(useSettings.getState().server)) return;
      const plan = planDemoAssistantTurn({
        text,
        attachments,
        agents,
        devices,
        confirm: assistantConfirm,
        nowMs: now(),
        makeId: aid,
      });
      if (plan.kind === "calendar_task") {
        persistDemoCalendarTask(plan.task);
        aput({
          id: aid("a"),
          ts: now(),
          role: "assistant",
          text: plan.replyText,
          steps: plan.steps,
          via: "text",
        });
      } else if (plan.kind === "reminder") {
        assistantReminders = [...remindersNow(), plan.reminder];
        aput({
          id: aid("a"),
          ts: now(),
          role: "assistant",
          text: plan.replyText,
          steps: plan.steps,
          via: "text",
        });
        assistantSink?.reset(demoState());
      } else if (plan.kind === "agent_send") {
        aput({
          id: aid("act"),
          ts: now(),
          role: "assistant",
          text: "",
          action: {
            id: aid("x"),
            kind: "send",
            agent: plan.target.key,
            agentTitle: plan.target.title,
            agentName: plan.targetName,
            device: plan.target.deviceId,
            ...(plan.deviceName ? { deviceName: plan.deviceName } : {}),
            text: plan.messageText,
            summary: `给「${plan.target.title}」发送：${plan.messageText}`,
            state: plan.askFirst ? "pending" : "done",
            result: plan.askFirst ? undefined : "演示模拟发送（不会触碰真实电脑）",
            createdAt: now(),
          },
        });
        aput({
          id: aid("a"),
          ts: now() + 1,
          role: "assistant",
          text: plan.replyText,
          steps: plan.steps,
          via: "text",
        });
      } else {
        aput({
          id: aid("a"),
          ts: now(),
          role: "assistant",
          text: plan.replyText,
          steps: plan.steps,
          via: "text",
        });
      }
      assistantSink?.busy(false);
    }, 650);
    mockAssistantReplyTimer = replyTimer;
    saySession.push(replyTimer);
  },
  /** Something the assistant brings up by itself, as it does after looking at an agent that stopped. */
  notice(which: "done" | "blocked" = "done") {
    if (!isMockServer(useSettings.getState().server)) return;
    const a = agents.find((x) => x.status === which && !x.isShell);
    if (!a) return;
    const done = which === "done";
    const notice: Notice = {
      id: aid("n"),
      kind: which,
      ts: now(),
      agent: a.key,
      verdict: done ? "ok" : "decide",
      title: `${a.title} · ${done ? "跑完了" : "等你"}`,
      body: done ? `${a.title}跑完了，测试全过，没有要你处理的。` : `${a.title}停在一个确认上，它想删掉旧文件，等你点头。`,
      details: done ? "- 改了 3 个文件，都在它自己的分支上\n- 单元测试 42 个通过\n- 还没合并，等你看一眼" : "它问的是：要不要删掉旧的迁移脚本。按回车是同意，按 Esc 是不删。",
    };
    aput({ id: `item-${notice.id}`, ts: notice.ts, role: "notice", text: `${notice.body}\n\n${notice.details}`, notice });
  },
  decide(id: string, decision: "confirm" | "cancel") {
    const it = assistantItems.find((x) => x.action?.id === id);
    if (!it?.action || it.action.state !== "pending") return;
    aput({ ...it, action: { ...it.action, state: decision === "confirm" ? "done" : "cancelled", result: decision === "confirm" ? "发了（演示，没有真的发）" : "不做了" } });
  },
  stop(): { ok: boolean; stopped: boolean } {
    const hadTimer = mockAssistantReplyTimer !== null;
    if (mockAssistantReplyTimer) {
      clearTimeout(mockAssistantReplyTimer);
      mockAssistantReplyTimer = null;
    }
    if (hadTimer) {
      aput({ id: aid("a"), ts: now(), role: "assistant", text: "已停止当前回复。", via: "text" });
    }
    assistantSink?.busy(false);
    return { ok: true, stopped: hadTimer };
  },
  clear() {
    if (mockAssistantReplyTimer) {
      clearTimeout(mockAssistantReplyTimer);
      mockAssistantReplyTimer = null;
    }
    assistantItems = [];
    assistantCleared = true;
    assistantSink?.reset(demoState());
  },
  cancelReminder(id: string) {
    assistantReminders = remindersNow().filter((r) => r.id !== id);
    assistantSink?.reset(demoState());
  },
  setConfirm(confirm: AssistantConfirm) {
    assistantConfirm = confirm;
  },
  setPluginSettings(patch: { plugins?: AssistantSettings["plugins"]; webhooks?: AssistantSettings["webhooks"] }): AssistantSettings {
    if (patch.plugins) assistantPlugins = { ...assistantPlugins, ...patch.plugins };
    if (patch.webhooks !== undefined) assistantWebhooks = patch.webhooks.map((w) => ({ ...w }));
    const hasPlugins = Object.keys(assistantPlugins ?? {}).length > 0;
    return {
      confirm: assistantConfirm,
      ...(hasPlugins ? { plugins: { ...assistantPlugins } } : {}),
      ...(assistantWebhooks?.length ? { webhooks: assistantWebhooks.map((w) => ({ ...w })) } : {}),
      ...(assistantAvatarId !== undefined ? { avatarId: assistantAvatarId } : {}),
      ...(assistantCustomName !== undefined ? { customName: assistantCustomName } : {}),
      ...(assistantStatusIndicatorSkin !== undefined ? { statusIndicatorSkin: assistantStatusIndicatorSkin } : {}),
      ...(assistantAgentIconTheme !== undefined ? { agentIconTheme: assistantAgentIconTheme } : {}),
      ...(assistantLiveAvatarDiyEnabled !== undefined ? { liveAvatarDiyEnabled: assistantLiveAvatarDiyEnabled } : {}),
      ...(assistantLiveAvatarRig !== undefined ? { liveAvatarRig: assistantLiveAvatarRig } : {}),
      ...(assistantTeaHouseEnabled !== undefined ? { teaHouseEnabled: assistantTeaHouseEnabled } : {}),
      ...(assistantActionChainEnabled ? { actionChainEnabled: true } : {}),
      ...(assistantActionChainBackend ? { actionChainBackend: { ...assistantActionChainBackend } } : {}),
    };
  },
  setAppearanceSettings(patch: {
    avatarId?: string;
    customName?: string;
    statusIndicatorSkin?: StatusIndicatorSkin;
    agentIconTheme?: string;
    liveAvatarDiyEnabled?: boolean;
    liveAvatarRig?: LiveAvatarRigConfigV1 | null;
  }): AssistantSettings {
    if (patch.avatarId !== undefined) assistantAvatarId = patch.avatarId;
    if (patch.customName !== undefined) assistantCustomName = patch.customName;
    if (patch.statusIndicatorSkin !== undefined) assistantStatusIndicatorSkin = patch.statusIndicatorSkin;
    if (patch.agentIconTheme !== undefined) assistantAgentIconTheme = patch.agentIconTheme;
    if (patch.liveAvatarDiyEnabled !== undefined) assistantLiveAvatarDiyEnabled = patch.liveAvatarDiyEnabled;
    if (patch.liveAvatarRig !== undefined) assistantLiveAvatarRig = patch.liveAvatarRig;
    const hasPlugins = Object.keys(assistantPlugins ?? {}).length > 0;
    return {
      confirm: assistantConfirm,
      ...(hasPlugins ? { plugins: { ...assistantPlugins } } : {}),
      ...(assistantWebhooks?.length ? { webhooks: assistantWebhooks.map((w) => ({ ...w })) } : {}),
      ...(assistantAvatarId !== undefined ? { avatarId: assistantAvatarId } : {}),
      ...(assistantCustomName !== undefined ? { customName: assistantCustomName } : {}),
      ...(assistantStatusIndicatorSkin !== undefined ? { statusIndicatorSkin: assistantStatusIndicatorSkin } : {}),
      ...(assistantAgentIconTheme !== undefined ? { agentIconTheme: assistantAgentIconTheme } : {}),
      ...(assistantLiveAvatarDiyEnabled !== undefined ? { liveAvatarDiyEnabled: assistantLiveAvatarDiyEnabled } : {}),
      ...(assistantLiveAvatarRig !== undefined ? { liveAvatarRig: assistantLiveAvatarRig } : {}),
      ...(assistantTeaHouseEnabled !== undefined ? { teaHouseEnabled: assistantTeaHouseEnabled } : {}),
      ...(assistantActionChainEnabled ? { actionChainEnabled: true } : {}),
      ...(assistantActionChainBackend ? { actionChainBackend: { ...assistantActionChainBackend } } : {}),
    };
  },
  setTeaHouseEnabled(enabled: boolean): AssistantSettings {
    assistantTeaHouseEnabled = enabled;
    const hasPlugins = Object.keys(assistantPlugins ?? {}).length > 0;
    return {
      confirm: assistantConfirm,
      ...(hasPlugins ? { plugins: { ...assistantPlugins } } : {}),
      ...(assistantWebhooks?.length ? { webhooks: assistantWebhooks.map((w) => ({ ...w })) } : {}),
      ...(assistantAvatarId !== undefined ? { avatarId: assistantAvatarId } : {}),
      ...(assistantCustomName !== undefined ? { customName: assistantCustomName } : {}),
      ...(assistantStatusIndicatorSkin !== undefined ? { statusIndicatorSkin: assistantStatusIndicatorSkin } : {}),
      ...(assistantAgentIconTheme !== undefined ? { agentIconTheme: assistantAgentIconTheme } : {}),
      ...(assistantLiveAvatarDiyEnabled !== undefined ? { liveAvatarDiyEnabled: assistantLiveAvatarDiyEnabled } : {}),
      ...(assistantLiveAvatarRig !== undefined ? { liveAvatarRig: assistantLiveAvatarRig } : {}),
      teaHouseEnabled: assistantTeaHouseEnabled,
      ...(assistantActionChainEnabled ? { actionChainEnabled: true } : {}),
      ...(assistantActionChainBackend ? { actionChainBackend: { ...assistantActionChainBackend } } : {}),
    };
  },
  setActionChainSettings(patch: {
    actionChainEnabled?: boolean;
    actionChainBackend?: AssistantSettings["actionChainBackend"];
    actionChainApiKey?: string | null;
  }): AssistantSettings {
    if (typeof patch.actionChainEnabled === "boolean") {
      assistantActionChainEnabled = patch.actionChainEnabled;
    }
    if (patch.actionChainBackend !== undefined) {
      assistantActionChainBackend = patch.actionChainBackend ? { ...patch.actionChainBackend } : null;
    }
    const hasPlugins = Object.keys(assistantPlugins ?? {}).length > 0;
    const hasKey = typeof patch.actionChainApiKey === "string" && patch.actionChainApiKey.trim().length > 0;
    return {
      confirm: assistantConfirm,
      ...(hasPlugins ? { plugins: { ...assistantPlugins } } : {}),
      ...(assistantWebhooks?.length ? { webhooks: assistantWebhooks.map((w) => ({ ...w })) } : {}),
      ...(assistantAvatarId !== undefined ? { avatarId: assistantAvatarId } : {}),
      ...(assistantCustomName !== undefined ? { customName: assistantCustomName } : {}),
      ...(assistantStatusIndicatorSkin !== undefined ? { statusIndicatorSkin: assistantStatusIndicatorSkin } : {}),
      ...(assistantAgentIconTheme !== undefined ? { agentIconTheme: assistantAgentIconTheme } : {}),
      ...(assistantLiveAvatarDiyEnabled !== undefined ? { liveAvatarDiyEnabled: assistantLiveAvatarDiyEnabled } : {}),
      ...(assistantLiveAvatarRig !== undefined ? { liveAvatarRig: assistantLiveAvatarRig } : {}),
      ...(assistantTeaHouseEnabled !== undefined ? { teaHouseEnabled: assistantTeaHouseEnabled } : {}),
      ...(assistantActionChainEnabled ? { actionChainEnabled: true } : {}),
      ...(assistantActionChainBackend ? { actionChainBackend: { ...assistantActionChainBackend } } : {}),
      ...(hasKey ? { actionChainHasApiKey: true, actionChainKeyPreview: "已设置" } : {}),
    };
  },
};
