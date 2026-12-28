import { createDemoRestoreSettings } from "@herdr-pocket/protocol";
import {
  ASSISTANT_ONBOARDING_FLOW_VERSION,
  applyAssistantOnboardingPatch,
  createDefaultUserLifecycleState,
  createDemoToolUpdates,
  sanitizeUserLifecycleState,
  livePeer,
  matchesSwitchTarget,
  FILES_LIMITS,
  decodeBytesWithEncoding,
  detectFileEncoding,
  encodeTextWithEncoding,
  hasFileEncodingBom,
  normalizeFileEncoding,
  type FileEncoding,
  OPENAI_REALTIME_VOICES,
  STATUS_INDICATOR_SKINS,
  clampThinkingLevel,
  demoCodexModels,
  extractModelExplicitEffort,
  findModelOptionForModel,
  getRewindCapabilityInfo,
  inferModelThinkingLevels,
  normalizeLiveAvatarRigConfig,
  normalizeStatusIndicatorSkin,
  normalizeSwitchHarness,
  normalizeSyncedAgentIconThemeId,
  normalizeSyncedAssistantCustomName,
  normalizeSyncedAvatarId,
  parseConvPos,
  resolveThinkingLevelsForModel,
  stripModelEffortSuffix,
  type Agent,
  type AgentModelOption,
  type AgentThinkingLevel,
  type AssistantConfigChange,
  type AssistantConfigView,
  type AssistantImageUploadInput,
  type AssistantItem,
  type AssistantItemAttachment,
  type AssistantOnboardingPatch,
  type AssistantSettings,
  type AssistantSourceDevice,
  type AssistantSourceDeviceHint,
  type AssistantState,
  type UserLifecycleState,
  type ConvEvent,
  type Device,
  type DeviceKind,
  type FileEntry,
  type HerdrDoc,
  type HostMetrics,
  type HostPortalCapabilities,
  type HostQuotasResult,
  type HostSubscriptionAccount,
  type HostUsageResult,
  type HostUsageWindow,
  type ManagedAccountProvider,
  type RegisteredAccountView,
  type UsageRow,
  type PairCode,
  type PairResponse,
  type PortalFileTicket,
  type PortalFramePayload,
  type PortalInputAction,
  type PortalItem,
  type PortalKind,
  type PortalStreamEvent,
  type PromptId,
  type PromptView,
  type ProviderPatch,
  type RemoteWindowInfo,
  type RpcMethod,
  type StreamKind,
  type SubSession,
} from "@herdr-pocket/protocol";
import { demoChoice, demoEvents } from "./onboarding";
import { clientConfigStore } from "./config";
import { browserSpacesStore } from "./browserSpaces";
import { liveStore, settingsStore } from "./store";
import { getDemoMemorySummary, mockAssistantMemoriesApi } from "./mockAssistantMemories";

export const DEMO_URL = "demo://local";
export const isMockServer = (s?: string | null): boolean => s === DEMO_URL;

const now = Date.now();
const min = 60_000;

const DEMO_DEVICES: Device[] = [
  { id: "dev-mac", name: "workstation", kind: "host", platform: "darwin", online: true, createdAt: now - 300 * min, lastSeenAt: now, sources: ["hc", "uniflo"], version: "0.2.0" },
  { id: "dev-linux", name: "buildbox", kind: "host", platform: "linux", online: true, createdAt: now - 900 * min, lastSeenAt: now, sources: ["hc", "uniflo"], version: "0.2.0" },
  { id: "dev-viewer", name: "当前设备", kind: "viewer", platform: "desktop", online: true, createdAt: now - 60 * min, lastSeenAt: now },
];

const DEMO_GIB = 1024 ** 3;
const DEMO_MIB = 1024 ** 2;
let demoMetricsTick = 0;

function demoWave(step: number, amplitude: number): number {
  return Math.round(Math.sin(step * 0.9) * amplitude * 10) / 10;
}

function buildDemoHostMetrics(hostId: string): HostMetrics {
  const tick = ++demoMetricsTick;
  const sampledAt = Date.now();
  const isLinux = hostId === "dev-linux";
  if (isLinux) {
    const cpuUsage = Math.max(8, Math.min(96, Math.round((46 + demoWave(tick, 7.5)) * 10) / 10));
    const memTotal = 64 * DEMO_GIB;
    const memUsed = Math.round((38.4 + demoWave(tick + 1, 1.4)) * DEMO_GIB);
    const gpuUsage = Math.max(5, Math.min(98, Math.round(58 + demoWave(tick + 2, 9))));
    const gpuTemp = Math.round((63 + demoWave(tick, 2.5)) * 10) / 10;
    return {
      sampledAt,
      uptimeSec: 12 * 86_400 + 7 * 3_600 + tick * 2,
      cpu: {
        cores: 16,
        model: "AMD EPYC 7763",
        usagePct: cpuUsage,
        loadAvg: [
          Math.round((3.4 + demoWave(tick, 0.4)) * 100) / 100,
          Math.round((3.1 + demoWave(tick, 0.25)) * 100) / 100,
          2.85,
        ],
      },
      memory: {
        totalBytes: memTotal,
        usedBytes: memUsed,
        availableBytes: Math.max(0, memTotal - memUsed),
        swapTotalBytes: 8 * DEMO_GIB,
        swapUsedBytes: Math.round(512 * DEMO_MIB),
      },
      disks: [
        {
          mount: "/",
          totalBytes: 500 * DEMO_GIB,
          usedBytes: 315 * DEMO_GIB,
          availableBytes: 185 * DEMO_GIB,
          usagePct: 63,
        },
        {
          mount: "/data",
          totalBytes: 2000 * DEMO_GIB,
          usedBytes: 1520 * DEMO_GIB,
          availableBytes: 480 * DEMO_GIB,
          usagePct: 76,
        },
      ],
      temperatures: [
        { label: "CPU Package", celsius: Math.round((61.5 + demoWave(tick, 2.2)) * 10) / 10 },
        { label: "NVMe SSD", celsius: Math.round((44.0 + demoWave(tick + 1, 1.0)) * 10) / 10 },
      ],
      gpus: [
        {
          name: "NVIDIA GeForce RTX 4090",
          usagePct: gpuUsage,
          memoryUsedBytes: Math.round((9.6 + demoWave(tick, 0.4)) * DEMO_GIB),
          memoryTotalBytes: 24 * DEMO_GIB,
          temperatureC: gpuTemp,
        },
      ],
      thermalState: "nominal",
    };
  }

  const cpuUsage = Math.max(5, Math.min(95, Math.round((24 + demoWave(tick, 5.5)) * 10) / 10));
  const memTotal = 36 * DEMO_GIB;
  const memUsed = Math.round((18.0 + demoWave(tick + 1, 0.8)) * DEMO_GIB);
  const gpuUsage = Math.max(4, Math.min(95, Math.round(19 + demoWave(tick + 3, 6))));
  return {
    sampledAt,
    uptimeSec: 3 * 86_400 + 14 * 3_600 + tick * 2,
    cpu: {
      cores: 12,
      model: "Apple M3 Pro",
      usagePct: cpuUsage,
      loadAvg: [
        Math.round((1.85 + demoWave(tick, 0.3)) * 100) / 100,
        Math.round((1.62 + demoWave(tick, 0.2)) * 100) / 100,
        1.48,
      ],
    },
    memory: {
      totalBytes: memTotal,
      usedBytes: memUsed,
      availableBytes: Math.max(0, memTotal - memUsed),
      swapTotalBytes: 2 * DEMO_GIB,
      swapUsedBytes: Math.round(256 * DEMO_MIB),
    },
    disks: [
      {
        mount: "/",
        totalBytes: 1000 * DEMO_GIB,
        usedBytes: 620 * DEMO_GIB,
        availableBytes: 380 * DEMO_GIB,
        usagePct: 62,
      },
      {
        mount: "/Volumes/Work",
        totalBytes: 2000 * DEMO_GIB,
        usedBytes: 940 * DEMO_GIB,
        availableBytes: 1060 * DEMO_GIB,
        usagePct: 47,
      },
    ],
    temperatures: [
      { label: "CPU Die", celsius: Math.round((52.2 + demoWave(tick, 1.8)) * 10) / 10 },
      { label: "GPU Die", celsius: Math.round((48.5 + demoWave(tick + 2, 1.5)) * 10) / 10 },
    ],
    gpus: [
      {
        name: "Apple M3 Pro GPU",
        usagePct: gpuUsage,
        memoryUsedBytes: Math.round(4.2 * DEMO_GIB),
        memoryTotalBytes: 27 * DEMO_GIB,
        temperatureC: Math.round((48.5 + demoWave(tick + 2, 1.5)) * 10) / 10,
      },
    ],
    batteryPct: 84,
    thermalState: "nominal",
  };
}

const DEMO_AGENTS: Agent[] = [
  {
    key: "dev-mac/hc:t1",
    deviceId: "dev-mac",
    source: "hc",
    localId: "t1",
    harness: "claude-code",
    title: "重构登录回调与权限校验",
    where: "backend / auth",
    cwd: "~/work/demo-app",
    status: "blocked",
    statusKind: "question",
    statusSince: now - 2 * min,
    statusNote: "等待选择迁移策略",
    interaction: {
      kind: "question",
      prompt: "请选择 OAuth state 校验策略",
      choices: [
        { key: "1", label: "严格校验 state 并拒绝旧令牌 (Recommended)", selected: true },
        { key: "2", label: "开启 7 天兼容过渡期", selected: false },
      ],
      multiSelect: false,
      source: "terminal",
    },
    turn: 4,
    model: "claude-opus-5-5",
    contextTokens: 73_266,
    contextLimit: 200_000,
    cacheHitPct: 77.6,
    listeningPorts: [
      { port: 5173, pid: 41201, processName: "node", host: "127.0.0.1", protocol: "http", title: "Vite · Demo App", url: "http://localhost:5173" },
      { port: 8000, pid: 41288, processName: "uvicorn", host: "127.0.0.1", protocol: "http", title: "FastAPI · Auth Docs", url: "http://localhost:8000" },
      { port: 5432, pid: 41310, processName: "postgres", host: "127.0.0.1", protocol: "tcp", title: "PostgreSQL", source: "cwd" },
      { port: 6379, pid: 41355, processName: "redis-server", host: "127.0.0.1", protocol: "tcp", title: "Redis Cache", source: "cwd" },
      { port: 9222, pid: 41402, processName: "chromium", host: "127.0.0.1", protocol: "http", title: "DevTools CDP", url: "http://localhost:9222" },
    ],
    runtime: {
      processes: [
        { pid: 41201, ppid: 41100, name: "node", command: "node", elapsedSec: 185, cpuPct: 4.2, rssKb: 148_200, state: "S", ports: [5173] },
        { pid: 41288, ppid: 41100, name: "uvicorn", command: "uvicorn", elapsedSec: 142, cpuPct: 1.1, rssKb: 86_400, state: "S", ports: [8000] },
        { pid: 41402, ppid: 41201, name: "vitest", command: "vitest", elapsedSec: 28, cpuPct: 18.6, rssKb: 212_000, state: "R" },
      ],
      todoList: {
        source: "TodoWrite",
        harness: "claude-code",
        updatedAt: now - 15_000,
        summary: { total: 4, completed: 2, inProgress: 1, pending: 1 },
        items: [
          { id: "t1", content: "核对 OAuth 回调签名与 nonce 校验", status: "completed" },
          { id: "t2", content: "补齐会话刷新过期回退逻辑", status: "completed" },
          { id: "t3", content: "执行灰度路由与并发鉴权压测", activeForm: "正在执行灰度路由与并发鉴权压测", status: "in_progress", priority: "high" },
          { id: "t4", content: "更新迁移说明文档并清理旧路由开关", status: "pending" },
        ],
      },
    },
    isShell: false,
    sessionKey: "claude:demo-1",
    updatedAt: now,
  },
  {
    key: "dev-mac/hc:t2",
    deviceId: "dev-mac",
    source: "hc",
    localId: "t2",
    harness: "codex",
    title: "补充集成测试与 CI 检查",
    where: "backend / tests",
    cwd: "~/work/demo-app",
    status: "working",
    statusSince: now - 4 * min,
    turn: 2,
    model: "gpt-5.4",
    contextTokens: 124_800,
    contextLimit: 272_000,
    cacheHitPct: 91.6,
    listeningPorts: [
      { port: 3000, pid: 42110, processName: "node", host: "127.0.0.1", protocol: "http", title: "Next.js Dev", url: "http://localhost:3000" },
    ],
    subagents: 5,
    subagentsWorking: 2,
    queued: 1,
    queuedText: "顺便检查边界用例并补充集成测试",
    queuedItems: ["顺便检查边界用例并补充集成测试"],
    queuedSince: now - 25_000,
    isShell: false,
    sessionKey: "codex:demo-2",
    updatedAt: now,
  },
  {
    key: "dev-linux/hc:t3",
    deviceId: "dev-linux",
    source: "hc",
    localId: "t3",
    harness: "gemini-cli",
    title: "优化打包脚本与资源压缩",
    where: "release / scripts",
    cwd: "~/repos/sample-cli",
    status: "done",
    statusSince: now - 11 * min,
    turn: 6,
    isShell: false,
    sessionKey: "gemini:demo-3",
    updatedAt: now,
  },
  {
    key: "dev-mac/hc:t4",
    deviceId: "dev-mac",
    source: "hc",
    localId: "t4",
    harness: "zsh",
    title: "本地日志监控终端",
    where: "backend / logs",
    cwd: "~/work/demo-app",
    status: "idle",
    statusSince: now - 35 * min,
    isShell: true,
    updatedAt: now,
  },
  {
    key: "dev-mac/hc:t5",
    deviceId: "dev-mac",
    source: "hc",
    localId: "t5",
    harness: "oh-my-pi",
    title: "OMP 模型角色与思考适配",
    where: "backend / models",
    cwd: "~/work/demo-app",
    status: "idle",
    statusSince: now - 1 * min,
    turn: 3,
    model: "demo/mimo-v2.6-pro",
    isShell: false,
    sessionKey: "omp:demo-5",
    updatedAt: now,
    ...({ dormant: true, dormantReason: "reboot" } as Record<string, unknown>),
  },
  {
    key: "dev-mac/hc:t6",
    deviceId: "dev-mac",
    source: "hc",
    localId: "t6",
    harness: "antigravity",
    title: "动态思考等级与模型变体",
    where: "backend / models",
    cwd: "~/work/demo-app",
    status: "idle",
    statusSince: now - 2 * min,
    turn: 3,
    model: "gemini-4-neon-high",
    subagents: 3,
    subagentsWorking: 2,
    isShell: false,
    sessionKey: "agy:demo-6",
    updatedAt: now,
  },
];

const demoSessions = demoEvents<ConvEvent>();
const DEMO_EVENTS: Record<string, ConvEvent[]> = {
  "dev-mac/hc:t1": [
    { id: "e1", session: "claude:demo-1", ts: now - 8 * min, kind: "user_message", text: "检查一下 OAuth 回调校验，并对照架构图 `docs/oauth-flow.svg`。\n[Image #1] docs/oauth-flow.svg" },
    { id: "e2", session: "claude:demo-1", ts: now - 6 * min, kind: "tool_call", call_id: "c1", name: "read_file", input: { path: "src/auth/callback.ts" } },
    { id: "e3", session: "claude:demo-1", ts: now - 5 * min, kind: "tool_result", call_id: "c1", name: "read_file", output: "已读取 142 行代码。", is_error: false },
    {
      id: "e4",
      session: "claude:demo-1",
      ts: now - 2 * min,
      kind: "assistant_message",
      text: "旧回调允许空 state 参数。请选择处理方式。",
    },
    {
      id: "e5",
      session: "claude:demo-1",
      ts: now - 90_000,
      kind: "tool_call",
      call_id: "c_ask_1",
      name: "ask_question",
      input: {
        questions: JSON.stringify([
          {
            question: "确认 OAuth state 空参数兼容策略，请选择下一步执行方式：",
            options: [
              "(Recommended) 严格校验 state — 立即阻断空 state 回调请求并校验来源",
              "开启 7 天兼容过渡期 — 先记录告警日志并放行旧版客户端",
              "Write-in...",
            ],
            is_multi_select: false,
          },
        ]),
      },
    },
  ],
  "dev-mac/hc:t2": [
    { id: "e21", session: "codex:demo-2", ts: now - 9 * min, kind: "user_message", text: "跑一遍端到端测试并修掉超时的用例，顺便核对 `README.md` 和流程图 `docs/oauth-flow.svg`。\n[Image #1] docs/oauth-flow.svg" },
    { id: "e22", session: "codex:demo-2", ts: now - 8 * min, kind: "reasoning", text: "先读取 relay 和 stream 相关测试与超时设置，找出慢测试的根因。" },
    { id: "e23", session: "codex:demo-2", ts: now - 7 * min, kind: "tool_call", call_id: "c21", name: "read_file", input: { path: "tests/relay.test.ts" } },
    { id: "e24", session: "codex:demo-2", ts: now - 7 * min + 500, kind: "tool_result", call_id: "c21", name: "read_file", output: "184 lines read", is_error: false },
    { id: "e25", session: "codex:demo-2", ts: now - 7 * min + 900, kind: "tool_call", call_id: "c22", name: "read_file", input: { path: "tests/stream.test.ts" } },
    { id: "e26", session: "codex:demo-2", ts: now - 6 * min, kind: "tool_result", call_id: "c22", name: "read_file", output: "240 lines read", is_error: false },
    { id: "e27", session: "codex:demo-2", ts: now - 6 * min + 500, kind: "tool_call", call_id: "c23", name: "read_file", input: { path: "src/socket.ts" } },
    { id: "e28", session: "codex:demo-2", ts: now - 6 * min + 800, kind: "tool_result", call_id: "c23", name: "read_file", output: "312 lines read", is_error: false },
    { id: "e29", session: "codex:demo-2", ts: now - 5 * min, kind: "tool_call", call_id: "c24", name: "run_command", input: { command: "pnpm test tests/relay.test.ts" } },
    { id: "e30", session: "codex:demo-2", ts: now - 5 * min + 1500, kind: "tool_result", call_id: "c24", name: "run_command", output: "PASS 18/18", is_error: false },
    { id: "e30b", session: "codex:demo-2", ts: now - 4 * min - 30_000, kind: "tool_call", call_id: "c25", name: "edit_file", input: { path: "src/socket.ts" } },
    { id: "e30c", session: "codex:demo-2", ts: now - 4 * min - 20_000, kind: "tool_result", call_id: "c25", name: "edit_file", output: "updated reconnect timeout", is_error: false },
    { id: "e30d", session: "codex:demo-2", ts: now - 4 * min - 10_000, kind: "tool_call", call_id: "c26", name: "run_command", input: { command: "pnpm test tests/stream.test.ts" } },
    { id: "e30e", session: "codex:demo-2", ts: now - 4 * min, kind: "tool_result", call_id: "c26", name: "run_command", output: "PASS 24/24", is_error: false },
    { id: "e30f", session: "codex:demo-2", ts: now - 3 * min, kind: "tool_call", call_id: "c27", name: "run_command", input: { command: "pnpm test" } },
    { id: "e30g", session: "codex:demo-2", ts: now - 2 * min, kind: "assistant_message", text: "正在运行 `pnpm test` 复查 mock socket 超时阈值…" },
  ],
  "dev-linux/hc:t3": [
    { id: "e31", session: "gemini:demo-3", ts: now - 20 * min, kind: "user_message", text: "把静态资源压到 10 MB 以内。" },
    { id: "e32", session: "gemini:demo-3", ts: now - 11 * min, kind: "assistant_message", text: "已完成压缩与校验：安装包体积从 18.4 MB 降至 7.9 MB，所有校验通过。" },
  ],
  "dev-mac/hc:t5": [
    { id: "e51", session: "omp:demo-5", ts: now - 6 * min, kind: "user_message", text: "确认一下 mimo-v2.6-pro 与 OMP /switch、/model 角色模型的设置情况。" },
    { id: "e52", session: "omp:demo-5", ts: now - 5 * min, kind: "reasoning", text: "检查 ~/.omp/agent/config.yml 中的 modelRoles 与当前会话模型思考强度。" },
    { id: "e53", session: "omp:demo-5", ts: now - 1 * min, kind: "assistant_message", text: "已读取本地模型与角色映射：`default` 使用 `demo/mimo-v2.6-pro`，支持 `/switch` 会话切换与 `/model` 角色分配。" },
  ],
  "dev-mac/hc:t6": [
    { id: "e61", session: "agy:demo-6", ts: now - 10 * min, kind: "user_message", text: "检查 gemini-4-neon-high、claude-opus-5-5-high、gpt-oss-120b-medium 的思考等级映射。" },
    { id: "e62", session: "agy:demo-6", ts: now - 9 * min, kind: "assistant_message", text: "当前模型 `gemini-4-neon-high` 仅展示实际支持的 `low / medium / high / xhigh` 四档思考等级，已同步工蜂群设置。\n\n以下为已校验的能力矩阵：\n- `gemini-4-neon-high`: low / medium / high / xhigh\n- `claude-opus-5-5-high`: medium / high / max\n- `gpt-oss-120b-medium`: low / medium / high" },
    { id: "e62b", session: "agy:demo-6", ts: now - 7 * min, kind: "user_message", text: "顺便排查一下左下角状态栏与 API 花费视图的数据源隔离问题。" },
    { id: "e62c", session: "agy:demo-6", ts: now - 6 * min, kind: "assistant_message", text: "已定位两处原因：\n1. Gemini CLI 凭据含 `refresh_token` 时短效 `access_token` 过期不应报已过期。\n2. `omp` / `pi` 等 API Key 模式会话不应跨源匹配其他 CLI 的 OAuth 账号，改由状态栏与详情卡直接展示本会话与今日花费。" },
    { id: "e63", session: "agy:demo-6", ts: now - 4 * min, kind: "user_message", text: '<hc from="t2">[联调验收清单 · 完整回归报告]\n1. 右侧轮次刻度导航位于独立保留槽位（0 遮挡），鼠标悬浮显示单条丝滑预览卡片，点击立即定位。\n2. 工蜂群取消聊天顶部黄色横条，改为左侧 Agent 列表可展开蜂巢树 + 右上角统一工蜂名册，视觉更干净克制。\n3. 非 OAuth 的 API Key 实例不再误报 Gemini 过期，底部与右上角同步切换为 API 花费统计。\n4. 展开长 HRP 协作卡片时立即解除自动吸底并锚定卡片头部，避免流式输出导致窗口抖动或被拉到底部。\n5. 底部右下角新增焦点会话 CTX/花费、今日总花费与全局设备脉冲卡片。\n6. 输入栏融合模型与思考等级下拉条，并新增动态自动续跑开关，仅对 429/5xx/断流等临时错误指数退避续跑。\n7. 补齐 Issue #47 非 OAuth 隔离与 Gemini refresh_token 防误报自动化回归与 200 轮随机属性测试。\n8. 补齐 HRP 卡片展开锚定几何 300 轮随机属性测试与真实 Chrome 流式注入回归。\n9. 亮暗双主题全量实机截图验收通过后，自动发布 Beta 预发布版本并升级中继、hostd 与桌面端 DMG。</hc>' },
    { id: "e64", session: "agy:demo-6", ts: now - 3 * min, kind: "assistant_message", text: "已逐项核对完毕：左侧 Agent 列表支持折叠展开 3 只工蜂，HRP 卡片展开后焦点锁定无抖动，右下角遥测胶囊与花费微格悬停浮卡均已就绪。" },
    { id: "e65", session: "agy:demo-6", ts: now - 2 * min, kind: "user_message", text: "再确认一下用户消息气泡的复制和回退按钮是否分开显示。" },
    { id: "e66", session: "agy:demo-6", ts: now - 1 * min, kind: "assistant_message", text: "已分开展示「复制」与「回退」独立按钮，气泡文本支持直接划选复制，底部模型与思考等级已融合为紧凑单胶囊。" },
  ],
};

const DEMO_TERMINALS: Record<string, string[]> = {
  "dev-mac/hc:t1": [
    "\x1b[38;5;212mClaude Code\x1b[0m · ~/work/demo-app",
    "\x1b[90m────────────────────────────────────\x1b[0m",
    "\x1b[32m✓\x1b[0m 读取 src/auth/callback.ts",
    "• Explored 1 file (external-delivery-sequence.html)",
    "",
    "\x1b[33m请选择处理方式：\x1b[0m",
    "  \x1b[1m1.\x1b[0m 严格校验 state 并拒绝旧令牌",
    "  \x1b[1m2.\x1b[0m 开启 7 天兼容过渡期并记录告警日志",
    "  \x1b[1m3.\x1b[0m Write-in...",
    "",
    "\x1b[36m›\x1b[0m 等待你的选择…",
  ],
  "dev-mac/hc:t2": [
    "\x1b[38;5;79mCodex CLI\x1b[0m · ~/work/demo-app",
    "RUN  tests/relay.test.ts",
    "\x1b[32mPASS\x1b[0m tests/protocol.test.ts (18 tests)",
    "\x1b[33mRUN \x1b[0m tests/stream.test.ts …",
  ],
  "dev-linux/hc:t3": [
    "\x1b[38;5;221mGemini CLI\x1b[0m · ~/repos/sample-cli",
    "\x1b[32m✓\x1b[0m 构建产物大小：7.9 MB (SHA-256 校验通过)",
    "~/repos/sample-cli $",
  ],
  "dev-mac/hc:t4": [
    "~/work/demo-app $ tail -f relay.log",
    "[info] listening on :7420",
    "[info] 2 hosts online",
  ],
  "dev-mac/hc:t5": [
    "\x1b[38;5;212moh-my-pi\x1b[0m · demo/mimo-v2.6-pro · xhigh",
    "~/work/demo-app",
    "❯ ",
  ],
  "dev-mac/hc:t6": [
    "\x1b[38;5;141mantigravity\x1b[0m · gemini-4-neon-high",
    "~/work/demo-app",
    "❯ ",
  ],
};

const DEMO_FILES: Array<{ dir: string; name: string; kind: "file" | "dir"; size?: number; mtime?: number; private?: boolean; ignored?: boolean; hidden?: boolean; gitStatus?: "M" | "A" | "D" | "R" | "U" | "?"; body?: string; rawBytes?: Uint8Array; encoding?: FileEncoding }> = [
  { dir: "", name: "src", kind: "dir", gitStatus: "M" },
  { dir: "", name: "docs", kind: "dir" },
  { dir: "", name: "node_modules", kind: "dir", ignored: true },
  { dir: "", name: ".env", kind: "file", size: 120, private: true, hidden: true },
  {
    dir: "docs",
    name: "oauth-flow.svg",
    kind: "file",
    size: 360,
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160" viewBox="0 0 320 160"><rect width="320" height="160" rx="12" fill="#fdf2f7" stroke="#f0b6cf"/><text x="160" y="76" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#9d174d">OAuth PKCE Flow</text><text x="160" y="102" text-anchor="middle" font-family="monospace" font-size="12" fill="#be185d">callback.ts -> token verify</text></svg>',
  },
  {
    dir: "docs",
    name: "external-delivery-sequence.html",
    kind: "file",
    size: 760,
    body: "<!doctype html><html><body style=\"margin:0;padding:36px;font-family:system-ui,-apple-system,sans-serif;background:linear-gradient(135deg,#fff5f9,#ffeaf3);color:#20182a\"><div style=\"background:#ffffff;border:2px solid #f0b6cf;border-radius:24px;padding:28px;box-shadow:0 12px 32px rgba(235,64,122,0.12)\"><div style=\"font-size:24px;font-weight:800;color:#b81b56;margin-bottom:14px\">OAuth PKCE &amp; External Delivery</div><div style=\"display:flex;gap:14px;font-size:19px;font-weight:600;color:#4a3d55\"><span style=\"padding:10px 16px;border-radius:12px;background:#fff0f6;border:1px solid #f0b6cf\">1. Auth Callback</span><span>&rarr;</span><span style=\"padding:10px 16px;border-radius:12px;background:#ecfdf5;border:1px solid #6ee7b7;color:#065f46\">2. Token Verified</span><span>&rarr;</span><span style=\"padding:10px 16px;border-radius:12px;background:#eef2ff;border:1px solid #a5b4fc;color:#3730a3\">3. Ready</span></div></div></body></html>",
  },
  {
    dir: "",
    name: "README.md",
    kind: "file",
    gitStatus: "M",
    size: 620,
    body: [
      "# demo-app",
      "",
      "演示用的小项目。",
      "",
      "> [!TIP]",
      "> 总体结论：OAuth PKCE 回调校验与零侵入隔离检查均已通过，按住 `Ctrl` 点击 `src/auth/callback.ts` 可直接跳转代码行，普通左键仅选中文本。",
      "",
      "## 基线核实",
      "",
      "| 目标模块 | 核实基线 | 是否开启隔离 | 验证方式 |",
      "| --- | --- | --- | --- |",
      "| 服务端 callback 校验 | `feat/oauth-guard` | 否（默认兼容 7 天过渡） | 只读实调 `/livez` 与单元校验 |",
      "| 回调流程示意图 | `docs/oauth-flow.svg` | 是（本地预览令牌隔离） | 独立预览窗格实测 |",
      "",
      "## 开发",
      "",
      "- `pnpm install`",
      "- `pnpm dev`",
      "",
      "登录回调在 `src/auth/callback.ts`，流程示意图在 `docs/oauth-flow.svg`。",
      "",
    ].join("\n"),
  },
  { dir: "", name: "package.json", kind: "file", size: 160, body: '{\n  "name": "demo-app",\n  "private": true,\n  "scripts": {\n    "dev": "vite",\n    "test": "vitest run"\n  }\n}\n' },
  { dir: "src", name: "auth", kind: "dir" },
  { dir: "src", name: "index.ts", kind: "file", size: 90, body: 'import { handleCallback } from "./auth/callback";\n\nexport function start(): void {\n  console.log("demo-app ready");\n}\n\nexport { handleCallback };\n' },
  {
    dir: "src/auth",
    name: "callback.ts",
    kind: "file",
    size: 300,
    body: 'export interface CallbackQuery {\n  code: string;\n  state?: string;\n}\n\n// TODO: reject an empty state once the 7-day grace period ends.\nexport function handleCallback(q: CallbackQuery): boolean {\n  if (!q.code) return false;\n  return true;\n}\n',
  },
  {
    dir: "src",
    name: "stream-engine.ts",
    kind: "file",
    size: 56_000,
    body: Array.from(
      { length: 160 },
      (_, idx) =>
        `// Segment #${idx + 1}: stream reconnect & backpressure frame coordinator\n` +
        `export interface StreamFrame${idx + 1} {\n` +
        `  readonly seq: number;\n` +
        `  readonly channel: "terminal" | "portal" | "events";\n` +
        `  readonly payloadBytes: number;\n` +
        `}\n\n` +
        `export function handleStreamReconnect${idx + 1}(frame: StreamFrame${idx + 1}, retryMs = ${120 + idx}): string {\n` +
        `  if (frame.seq < 0) return "drop-invalid-seq";\n` +
        `  return \`reconnect:\${frame.channel}:seq=\${frame.seq}:retry=\${retryMs}ms:bytes=\${frame.payloadBytes}\`;\n` +
        `}\n`,
    ).join("\n"),
  },
];

let demoAssistantState: AssistantState = {
  ready: true,
  voice: true,
  busy: false,
  model: "demo-assistant",
  reminders: [{ id: "r1", text: "看一下 buildbox 的构建结果", createdAt: now - 5 * min, dueAt: now + 10 * min }],
  settings: { confirm: "never" },
  items: [
    {
      id: "m1",
      ts: now - 10 * min,
      role: "assistant",
      text: "这里是本地演示模式：你可以随便点点各个 agent、发消息、试键盘按键，或者试试和小羊对话。",
    },
    {
      id: "m2", ts: now - 3 * min, role: "notice", triageTier: 2,
      text: "「重构登录回调与权限校验」在等你做决定。",
      notice: { id: "n1", kind: "blocked", title: "workstation · 需要你", body: "[[anchor:a1]] 的 OAuth state 校验策略需要你选 1 或 2。", verdict: "decide", triageTier: 2, presentation: "inline_prose", anchors: [{ id: "a1", targetKind: "agent", label: "重构登录回调与权限校验", targetId: "dev-mac/hc:t1", status: "waiting" }], agent: "dev-mac/hc:t1", ts: now - 3 * min },
    },
    {
      id: "m3", ts: now - 1 * min, role: "notice", triageTier: 1,
      text: "「release」桌面全量测试已通过，鸿蒙构建还在后台执行，暂时不用管。",
      notice: { id: "n2", kind: "done", title: "release · 还在跑", body: "[[anchor:a2]] 桌面全量测试已通过，鸿蒙构建还在后台执行，暂时不用管。", verdict: "running", triageTier: 1, presentation: "inline_prose", anchors: [{ id: "a2", targetKind: "agent", label: "release", targetId: "dev-mac/hc:t2", status: "running" }], agent: "dev-mac/hc:t2", ts: now - 1 * min },
    },
  ],
};

// Demo models and providers mirror the mobile demo (apps/mobile/src/lib/mockConfig.ts).
const DEMO_SERVER_PROVIDER = { id: "custom", label: "自建网关", protocol: "openai" as const, baseUrl: "https://llm.example.com/v1", key: { set: true, hint: "a1b2", from: "server" as const }, from: "server" as const };
const DEMO_MODEL_LISTS: Record<string, string[]> = {
  custom: ["gpt-6.1-terra", "gpt-6.1-sol", "gpt-6.1-luna", "claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
  deepseek: ["deepseek-chat", "deepseek-reasoner"],
};
const DEMO_SPEED: Record<string, [number, number]> = {
  "gpt-6.1-terra": [1800, 2400],
  "claude-sonnet-5-5": [1200, 2100],
  "gpt-6.1-sol": [900, 1600],
  "gpt-6.1-luna": [700, 1300],
  "claude-opus-5-5": [2600, 4100],
  "claude-haiku-5-5": [600, 1100],
  "deepseek-chat": [1500, 2600],
  "deepseek-reasoner": [4200, 6800],
};

function demoAssistantConfig(rev: number): AssistantConfigView {
  return {
    rev,
    name: "小羊",
    providers: [
      { ...DEMO_SERVER_PROVIDER, key: { ...DEMO_SERVER_PROVIDER.key } },
      { id: "deepseek", label: "DeepSeek", protocol: "openai", baseUrl: "https://deepseek.example.com/v1", key: { set: true, hint: "e5d4", from: "phone" }, from: "phone" },
    ],
    models: [
      { provider: "custom", model: "gpt-6.1-terra" },
      { provider: "custom", model: "claude-sonnet-5-5" },
      { provider: "custom", model: "gpt-6.1-sol" },
    ],
    voice: { provider: "openai-realtime", url: "wss://api.example.com/v1/realtime", model: "gpt-realtime", voice: "marin", speed: 1.0, key: { set: true, hint: "demo", from: "server" } },
    autoFailover: true,
    edited: false,
    warnings: [],
  };
}

let demoConfig: AssistantConfigView = demoAssistantConfig(1);

const demoPrompts: PromptView[] = [
  { id: "base", title: "基础规则", about: "规定小羊的行为准则", group: "性格与规矩", slots: [{ slot: "{{name}}", means: "助理名字" }], text: "你是 {{name}}，负责照看所有电脑上的开发任务。", defaultText: "你是 {{name}}，负责照看所有电脑上的开发任务。", edited: false },
  { id: "persona", title: "说话风格", about: "口吻与长度约束", group: "性格与规矩", slots: [], text: "说话简洁自然，先说结论。", defaultText: "说话简洁自然，先说结论。", edited: false },
];

const demoOmpModelRoles: Record<string, string> = {
  default: "demo/mimo-v2.6-pro",
  smol: "demo/gpt-6.2-sol-ultrafast",
  slow: "demo/claude-opus-5-5",
  plan: "demo/gpt-6.2-astra",
  commit: "demo/gpt-6.2-sol-ultrafast",
};
const demoThinkingByAgent = new Map<string, string>();

function demoModelOpt(
  harness: string,
  id: string,
  label: string,
  provider: string,
  contextWindow: number,
  source: "current" | "recent" | "catalog",
  extra?: Partial<AgentModelOption>,
): AgentModelOption {
  const rawLevels = extra?.thinkingLevels ? [...extra.thinkingLevels] : inferModelThinkingLevels(harness, id);
  const levels =
    normalizeSwitchHarness(harness) === "omp" &&
    rawLevels.length > 0 &&
    !rawLevels.some((l) => l.toLowerCase() === "off")
      ? ["off", ...rawLevels]
      : rawLevels;
  return {
    id,
    label,
    provider,
    contextWindow,
    reasoning: levels.length > 0,
    ...(levels.length > 0 ? { thinkingLevels: levels } : {}),
    source,
    ...extra,
  };
}

function buildDemoModelsPool(harness: string): AgentModelOption[] {
  const hNorm = normalizeSwitchHarness(harness);
  if (hNorm === "omp") {
    return [
      demoModelOpt(harness, "demo/mimo-v2.6-pro", "MiMo V2.6 Pro", "demo", 256_000, "recent"),
      demoModelOpt(harness, "demo/gemini-2.5-pro", "Gemini 2.5 Pro", "google", 1_048_576, "catalog"),
      demoModelOpt(harness, "demo/gemini-1.5-pro", "Gemini 1.5 Pro", "google", 2_000_000, "catalog"),
      demoModelOpt(harness, "demo/gpt-6.2-sol-ultrafast", "GPT-6.2 Sol Ultrafast", "demo", 400_000, "catalog"),
      demoModelOpt(harness, "claude-opus-5-5", "Claude Opus 5.5", "anthropic", 200_000, "recent"),
      demoModelOpt(harness, "gpt-6.2-astra", "GPT-6.2 Astra", "openai", 1_050_000, "catalog"),
    ];
  }
  if (hNorm === "antigravity") {
    return [
      demoModelOpt(harness, "gemini-4-neon-high", "Gemini 4 Neon", "google", 1_048_576, "recent", {
        thinkingLevels: ["low", "medium", "high", "xhigh"],
        effortModelMap: {
          low: "gemini-4-neon-low",
          medium: "gemini-4-neon-medium",
          high: "gemini-4-neon-high",
          xhigh: "gemini-4-neon-xhigh",
        },
      }),
      demoModelOpt(harness, "claude-opus-5-5-high", "Claude Opus 5.5", "anthropic", 200_000, "recent", {
        thinkingLevels: ["low", "medium", "high"],
        effortModelMap: {
          low: "claude-opus-5-5-low",
          medium: "claude-opus-5-5-medium",
          high: "claude-opus-5-5-high",
        },
      }),
      demoModelOpt(harness, "gpt-oss-120b-medium", "GPT-OSS 120B (Medium)", "openai", 128_000, "catalog", {
        thinkingLevels: ["medium"],
        effortModelMap: { medium: "gpt-oss-120b-medium" },
      }),
      demoModelOpt(harness, "gemini-2.5-pro", "Gemini 2.5 Pro", "google", 1_048_576, "catalog"),
      demoModelOpt(harness, "gemini-1.5-pro", "Gemini 1.5 Pro", "google", 2_000_000, "catalog"),
    ];
  }
  return [
    demoModelOpt(harness, "claude-opus-5-5", "Claude Opus 5.5", "anthropic", 200_000, "recent"),
    demoModelOpt(harness, "claude-sonnet-5", "Claude Sonnet 5", "anthropic", 200_000, "recent"),
    ...(hNorm === "codex" ? demoCodexModels() : [demoModelOpt(harness, "gpt-6.2-astra", "GPT-6.2 Astra", "openai", 1_050_000, "catalog")]),
    demoModelOpt(harness, "gemini-2.5-pro", "Gemini 2.5 Pro", "google", 1_048_576, "catalog"),
    demoModelOpt(harness, "gemini-1.5-pro", "Gemini 1.5 Pro", "google", 2_000_000, "catalog"),
    demoModelOpt(harness, "deepseek-reasoner", "DeepSeek Reasoner", "deepseek", 128_000, "catalog"),
  ];
}

let mockTermSeq = 20;
let mockPaneSeq = 20;
let mockSplitSeq = 20;

const demoHerdrDocs: Record<string, { value: HerdrDoc; version: number }> = {
  "dev-mac": {
    version: 1,
    value: {
      spaces: [
        {
          id: "sp-1",
          name: "backend",
          folder: "~/work/demo-app",
          tabs: [
            {
              id: "tb1",
              name: "",
              root: {
                id: "s1",
                type: "row",
                children: [
                  { id: "p1", type: "block", size: { weight: 1 }, content: { terminal: "t1" } },
                  { id: "p2", type: "block", size: { weight: 1 }, content: { terminal: "t4" } },
                ],
              },
            },
            {
              id: "tb2",
              name: "",
              root: { id: "p3", type: "block", content: { terminal: "t2" } },
            },
            {
              id: "tb3",
              name: "",
              root: { id: "p4", type: "block", content: { terminal: "t5" } },
            },
          ],
        },
        { id: "sp-2", name: "release", folder: "~/repos/sample-cli", tabs: [] },
        { id: "sp-3", name: "sandbox", folder: "~/scratch", tabs: [] },
      ],
    },
  },
  "dev-linux": {
    version: 1,
    value: {
      spaces: [
        {
          id: "sp-lin-1",
          name: "release",
          folder: "~/repos/sample-cli",
          tabs: [
            {
              id: "tb1",
              name: "",
              root: { id: "p1", type: "block", content: { terminal: "t3" } },
            },
          ],
        },
      ],
    },
  },
};

const DEMO_SPACE_COLORS: Record<string, string> = {
  "sp-1": "ansi6",
  "sp-2": "ansi3",
  "sp-3": "ansi5",
  "sp-lin-1": "ansi3",
};

function countDocRootTerminals(node: any): number {
  if (!node || typeof node !== "object") return 0;
  if (node.type === "block") return node.content?.terminal ? 1 : 0;
  if (Array.isArray(node.children)) {
    return node.children.reduce((n: number, c: any) => n + countDocRootTerminals(c), 0);
  }
  return 0;
}

function demoSpacesForHost(hostId: string) {
  const entry = demoHerdrDocs[hostId];
  if (!entry) return [];
  return entry.value.spaces.map((sp, i) => ({
    id: sp.id,
    name: sp.name,
    folder: sp.folder,
    tabs: sp.tabs.length,
    terminals: sp.tabs.reduce((n, tb) => n + countDocRootTerminals(tb.root), 0),
    ...(DEMO_SPACE_COLORS[sp.id] ? { color: DEMO_SPACE_COLORS[sp.id] } : {}),
    ...(i === 0 ? { active: true } : {}),
  }));
}

const demoAutoInstallByHost = new Map<string, boolean>();
const demoToolUpdates = createDemoToolUpdates({
  "dev-mac": {
    app: "0.9.4",
    herdr: "0.6.2",
    hc: "0.6.2",
    uniflo: "1.3.0",
    latest: {
      app: "0.9.5",
      herdr: "0.6.3",
      hc: "0.7.0",
      uniflo: "1.3.0",
      hostd: "0.2.25",
      checkedAt: now - 3 * 60 * min,
    },
  },
  "dev-linux": {
    hc: "0.7.0",
    uniflo: "1.2.1",
    latest: {
      hc: "0.7.0",
      uniflo: "1.3.0",
      hostd: "0.2.25",
      checkedAt: now - 15 * min,
    },
  },
});

let demoPortalSeq = 10;
let demoFrameSeq = 1;

function demoCapabilities(hostId: string): HostPortalCapabilities {
  if (hostId === "dev-linux") {
    return {
      platform: "linux",
      sessionType: "wayland-wlroots",
      desktopEnv: "Hyprland",
      canListWindows: true,
      canCaptureWindow: true,
      canCaptureScreen: true,
      canInjectInput: true,
      hasCdpBrowser: true,
      directPort: null,
    };
  }
  return {
    platform: "darwin",
    sessionType: "macos",
    desktopEnv: "Aqua",
    canListWindows: true,
    canCaptureWindow: true,
    canCaptureScreen: true,
    canInjectInput: true,
    hasCdpBrowser: true,
    directPort: null,
  };
}

function demoWindowsForHost(hostId: string): RemoteWindowInfo[] {
  if (hostId === "dev-linux") {
    return [
      { id: "screen:0", appName: "Hyprland Display", title: "主显示器 2560x1440", bounds: { x: 0, y: 0, width: 2560, height: 1440 }, isScreen: true },
      { id: "win:chromium-1", appName: "Chromium", title: "OAuth Authorization - Chromium", bounds: { x: 80, y: 60, width: 1180, height: 820 }, pid: 2410 },
      { id: "win:dolphin-1", appName: "Dolphin", title: "sample-cli / dist", bounds: { x: 180, y: 120, width: 920, height: 640 }, pid: 2480 },
    ];
  }
  return [
    { id: "screen:0", appName: "macOS 桌面", title: "屏幕 1 (1728×1117)", displayIndex: 0, scaleFactor: 2, bounds: { x: 0, y: 0, width: 1728, height: 1117 }, isScreen: true },
    { id: "screen:1", appName: "macOS 桌面", title: "扩展显示器 2 (2560×1440)", displayIndex: 1, scaleFactor: 1, bounds: { x: 1728, y: 0, width: 2560, height: 1440 }, isScreen: true },
    { id: "win:chrome-1", appName: "Google Chrome", title: "GitHub OAuth 登录授权", bounds: { x: 120, y: 90, width: 1140, height: 780 }, pid: 4120 },
    { id: "win:finder-1", appName: "Finder", title: "docs — external-delivery-sequence.html", bounds: { x: 220, y: 140, width: 880, height: 560 }, pid: 418 },
  ];
}

type MockAiBrowserPage = { label: string; title: string; url: string; active: boolean };

function withAiBrowserPages(item: PortalItem, pages: MockAiBrowserPage[]): PortalItem {
  return { ...item, aiBrowserPages: pages } as PortalItem;
}

const demoPortals: PortalItem[] = [
  {
    id: "ptl-demo-oauth",
    hostId: "dev-mac",
    agentKey: "dev-mac/hc:t2",
    terminalId: "t2",
    kind: "browser",
    title: "https://accounts.example.com/v3/signin/oauth/authorize?client_id=9876543210-demo-herdr-pocket.apps.googleusercontent.com&redirect_uri=http%3A%2F%2F127.0.0.1%3A8787%2Foauth%2Fcallback&response_type=code&scope=openid%20email%20profile&state=pkce_demo_very_long_state_token_9283746512",
    subtitle: "https://accounts.example.com/v3/signin/oauth/authorize?client_id=9876543210-demo-herdr-pocket.apps.googleusercontent.com&redirect_uri=http%3A%2F%2F127.0.0.1%3A8787%2Foauth%2Fcallback&response_type=code&scope=openid%20email%20profile&state=pkce_demo_very_long_state_token_9283746512",
    url: "https://accounts.example.com/v3/signin/oauth/authorize?client_id=9876543210-demo-herdr-pocket.apps.googleusercontent.com&redirect_uri=http%3A%2F%2F127.0.0.1%3A8787%2Foauth%2Fcallback&response_type=code&scope=openid%20email%20profile&state=pkce_demo_very_long_state_token_9283746512",
    canInteract: true,
    transportHint: "p2p",
    width: 960,
    height: 600,
    createdAt: now - 2 * min,
    updatedAt: now - 10_000,
  },
  {
    id: "ptl-demo-ego",
    hostId: "dev-mac",
    agentKey: "dev-mac/hc:t1",
    terminalId: "t1",
    kind: "window",
    windowId: "win:chrome-1",
    title: "EG 空间 · 登录回调回归验证",
    subtitle: "正在验证 OAuth 回调重定向",
    url: "http://localhost:5173/auth/callback",
    canInteract: true,
    transportHint: "p2p",
    width: 1140,
    height: 760,
    egoSpace: {
      spaceId: 12,
      spaceName: "登录回调回归验证",
      ownership: "agent",
      phase: "running",
      pageLabel: "p1",
      activeTabTitle: "Demo App · Auth Callback",
      tabCount: 2,
      lastAction: "检查重定向参数并截图核验",
    },
    createdAt: now - 90_000,
    updatedAt: now - 5_000,
  },
  {
    id: "ptl-demo-reveal",
    hostId: "dev-mac",
    agentKey: "dev-mac/hc:t1",
    terminalId: "t1",
    kind: "reveal",
    title: "external-delivery-sequence.html",
    subtitle: "定位文件：external-delivery-sequence.html",
    targetPath: "docs/external-delivery-sequence.html",
    parentDir: "docs",
    highlightName: "external-delivery-sequence.html",
    mime: "text/html",
    size: 280,
    canInteract: false,
    transportHint: "p2p",
    createdAt: now - 3 * min,
    updatedAt: now - 20_000,
  },
  {
    id: "ptl-demo-html",
    hostId: "dev-mac",
    agentKey: "dev-mac/hc:t1",
    terminalId: "t1",
    kind: "html",
    title: "OAuth PKCE Architecture.html",
    subtitle: "docs/oauth-flow.html",
    targetPath: "docs/external-delivery-sequence.html",
    mime: "text/html",
    size: 280,
    canInteract: false,
    transportHint: "p2p",
    createdAt: now - 4 * min,
    updatedAt: now - 30_000,
  },
  {
    id: "ptl-demo-window",
    hostId: "dev-mac",
    agentKey: "dev-mac/hc:t4",
    terminalId: "t4",
    kind: "window",
    windowId: "win:chrome-1",
    title: "Dev Console · 127.0.0.1:3000",
    subtitle: "Google Chrome · 本地调试预览",
    canInteract: true,
    transportHint: "p2p",
    width: 1140,
    height: 780,
    createdAt: now - 5 * min,
    updatedAt: now - 40_000,
  },
  withAiBrowserPages(
    {
      id: "ptl-aib-ai-1",
      hostId: "dev-mac",
      kind: "browser",
      title: "AI 调研 · 国际空间站",
      subtitle: "已点击「最新发布」 · https://search.bilibili.com/all?keyword=国际空间站&order=pubdate",
      url: "https://search.bilibili.com/all?keyword=%E5%9B%BD%E9%99%85%E7%A9%BA%E9%97%B4%E7%AB%99&order=pubdate",
      canInteract: true,
      width: 1280,
      height: 800,
      createdAt: now - 2 * min,
      updatedAt: now - 15_000,
      aiBrowserSpaceId: "ai-1",
      aiBrowserPageLabel: "p2",
      aiBrowserOwnership: "agentWorking",
      aiBrowserStatusText: "已点击「最新发布」，捕获接口 HTTP 200（42 条结果）",
      aiBrowserNetworkCount: 3,
      aiBrowserCursor: {
        x: 588,
        y: 192,
        viewportW: 1280,
        viewportH: 800,
        box: { x: 525, y: 168, width: 120, height: 44 },
        label: "点击 最新发布",
        op: "click",
        at: now,
      },
    },
    [
      { label: "p1", title: "哔哩哔哩 (゜-゜)つロ 干杯~-bilibili", url: "https://www.bilibili.com/", active: false },
      {
        label: "p2",
        title: "国际空间站 - 搜索结果 - 哔哩哔哩",
        url: "https://search.bilibili.com/all?keyword=%E5%9B%BD%E9%99%85%E7%A9%BA%E9%97%B4%E7%AB%99&order=pubdate",
        active: true,
      },
    ],
  ),
  withAiBrowserPages(
    {
      id: "ptl-aib-ai-2",
      hostId: "dev-mac",
      kind: "browser",
      title: "OAuth 授权确认 · 本地调试",
      subtitle: "等待你完成登录授权确认 · https://accounts.example.com/oauth/authorize",
      url: "https://accounts.example.com/oauth/authorize?client_id=demo-pocket",
      canInteract: true,
      width: 1280,
      height: 800,
      createdAt: now - 4 * min,
      updatedAt: now - 8_000,
      aiBrowserSpaceId: "ai-2",
      aiBrowserPageLabel: "p1",
      aiBrowserOwnership: "agentHandoff",
      aiBrowserStatusText: "需要你完成一次二次验证授权后点击交还 AI",
      aiBrowserNetworkCount: 1,
    },
    [
      {
        label: "p1",
        title: "OAuth 授权确认 · Demo App",
        url: "https://accounts.example.com/oauth/authorize?client_id=demo-pocket",
        active: true,
      },
    ],
  ),
];

function buildDemoSpacePreviewSvg(opts: {
  domain: string;
  headline: string;
  subline: string;
  accent: string;
  accentSoft: string;
  badge?: string;
}): string {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400">',
    `<rect width="640" height="400" fill="#fff9fb"/>`,
    `<rect width="640" height="46" fill="${opts.accentSoft}"/>`,
    '<circle cx="24" cy="23" r="6" fill="#ff8fb3"/>',
    '<circle cx="44" cy="23" r="6" fill="#f6c4d8"/>',
    '<circle cx="64" cy="23" r="6" fill="#e5d4f7"/>',
    `<rect x="92" y="10" width="380" height="26" rx="13" fill="#ffffff" stroke="#f1e4ec"/>`,
    `<text x="110" y="27" font-family="monospace" font-size="12" fill="#6e6280">${esc(opts.domain)}</text>`,
    opts.badge
      ? `<rect x="492" y="11" width="128" height="24" rx="12" fill="${opts.accent}"/><text x="556" y="27" text-anchor="middle" font-family="sans-serif" font-size="11" font-weight="700" fill="#ffffff">${esc(opts.badge)}</text>`
      : "",
    `<rect x="34" y="72" width="572" height="114" rx="16" fill="#ffffff" stroke="#f1e4ec"/>`,
    `<text x="58" y="116" font-family="sans-serif" font-size="22" font-weight="700" fill="#4a3b5c">${esc(opts.headline)}</text>`,
    `<text x="58" y="148" font-family="sans-serif" font-size="14" fill="#6e6280">${esc(opts.subline)}</text>`,
    `<rect x="34" y="206" width="178" height="156" rx="14" fill="#ffffff" stroke="#f1e4ec"/>`,
    `<rect x="50" y="224" width="146" height="72" rx="10" fill="${opts.accentSoft}"/>`,
    `<rect x="50" y="310" width="118" height="12" rx="6" fill="#eadce6"/>`,
    `<rect x="50" y="332" width="84" height="10" rx="5" fill="#f3e8f0"/>`,
    `<rect x="231" y="206" width="178" height="156" rx="14" fill="#ffffff" stroke="#f1e4ec"/>`,
    `<rect x="247" y="224" width="146" height="72" rx="10" fill="#eee8ff"/>`,
    `<rect x="247" y="310" width="124" height="12" rx="6" fill="#eadce6"/>`,
    `<rect x="247" y="332" width="90" height="10" rx="5" fill="#f3e8f0"/>`,
    `<rect x="428" y="206" width="178" height="156" rx="14" fill="#ffffff" stroke="#f1e4ec"/>`,
    `<rect x="444" y="224" width="146" height="72" rx="10" fill="#ddf5ee"/>`,
    `<rect x="444" y="310" width="110" height="12" rx="6" fill="#eadce6"/>`,
    `<rect x="444" y="332" width="76" height="10" rx="5" fill="#f3e8f0"/>`,
    "</svg>",
  ].join("");
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

interface DemoBrowserNetEntry {
  requestId: string;
  seq: number;
  method: string;
  url: string;
  resourceType: string;
  status: number;
  statusText: string;
  mimeType: string;
  startedAt: number;
  durationMs: number;
  encodedDataLength: number;
  completed: boolean;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  body: unknown;
}

interface DemoBrowserSpaceRecord {
  id: string;
  hostId: string;
  name: string;
  kind: "ai" | "user";
  ownership: "agentWorking" | "agentHandoff" | "user";
  statusText: string;
  handoffReason?: string;
  activePage: string;
  portalId: string;
  profileId: string;
  profileLabel: string;
  revision: number;
  previewDataUrl: string;
  createdAt: number;
  updatedAt: number;
  pages: Array<{ label: string; title: string; url: string; openedBy: "agent" | "user" | "popup" }>;
  net: DemoBrowserNetEntry[];
}

let demoBrowserSpaceSeq = 10;

const demoBrowserSpaces: DemoBrowserSpaceRecord[] = [
  {
    id: "ai-1",
    hostId: "dev-mac",
    name: "AI 调研 · 国际空间站",
    kind: "ai",
    ownership: "agentWorking",
    statusText: "已点击「最新发布」，捕获接口 HTTP 200（42 条结果）",
    activePage: "p2",
    portalId: "ptl-aib-ai-1",
    profileId: "default",
    profileLabel: "Pocket 持久",
    revision: 4,
    previewDataUrl: buildDemoSpacePreviewSvg({
      domain: "search.bilibili.com/all?keyword=国际空间站",
      headline: "国际空间站 · 最新发布结果",
      subline: "AI 正在采集前 42 条视频元数据与播放趋势",
      accent: "#b8336a",
      accentSoft: "#ffe3ec",
      badge: "AI 运行中",
    }),
    createdAt: now - 8 * min,
    updatedAt: now - 15_000,
    pages: [
      { label: "p1", title: "哔哩哔哩 (゜-゜)つロ 干杯~-bilibili", url: "https://www.bilibili.com/", openedBy: "agent" },
      {
        label: "p2",
        title: "国际空间站 - 搜索结果 - 哔哩哔哩",
        url: "https://search.bilibili.com/all?keyword=%E5%9B%BD%E9%99%85%E7%A9%BA%E9%97%B4%E7%AB%99&order=pubdate",
        openedBy: "popup",
      },
    ],
    net: [
      {
        requestId: "req-demo-1",
        seq: 1,
        method: "GET",
        url: "https://search.bilibili.com/all?keyword=%E5%9B%BD%E9%99%85%E7%A9%BA%E9%97%B4%E7%AB%99&order=pubdate",
        resourceType: "Document",
        status: 200,
        statusText: "OK",
        mimeType: "text/html",
        startedAt: now - 28_000,
        durationMs: 142,
        encodedDataLength: 38_420,
        completed: true,
        requestHeaders: { Accept: "text/html,application/xhtml+xml" },
        responseHeaders: { "content-type": "text/html; charset=utf-8" },
        body: "<!doctype html><html><title>国际空间站 - 搜索结果</title></html>",
      },
      {
        requestId: "req-demo-2",
        seq: 2,
        method: "GET",
        url: "https://api.bilibili.com/x/web-interface/wbi/search/type?search_type=video&keyword=%E5%9B%BD%E9%99%85%E7%A9%BA%E9%97%B4%E7%AB%99&order=pubdate&page=1",
        resourceType: "XHR",
        status: 200,
        statusText: "OK",
        mimeType: "application/json",
        startedAt: now - 24_000,
        durationMs: 86,
        encodedDataLength: 18_940,
        completed: true,
        requestHeaders: { Accept: "application/json", Origin: "https://search.bilibili.com" },
        responseHeaders: { "content-type": "application/json; charset=utf-8" },
        body: {
          code: 0,
          message: "0",
          data: {
            page: 1,
            pagesize: 42,
            numResults: 1000,
            order: "pubdate",
            result: [
              { bvid: "BV1demoISS01", title: "国际空间站 4K 实时轨道视角回放", author: "深空观测站", pubdate: 1732700000 },
              { bvid: "BV1demoISS02", title: "空间站宇航员舱外维修全纪录", author: "航天前沿", pubdate: 1732695000 },
            ],
          },
        },
      },
      {
        requestId: "req-demo-3",
        seq: 3,
        method: "GET",
        url: "https://api.bilibili.com/x/web-interface/search/square?limit=10",
        resourceType: "Fetch",
        status: 200,
        statusText: "OK",
        mimeType: "application/json",
        startedAt: now - 20_000,
        durationMs: 41,
        encodedDataLength: 2_310,
        completed: true,
        requestHeaders: { Accept: "application/json" },
        responseHeaders: { "content-type": "application/json; charset=utf-8" },
        body: { code: 0, data: { trending: { list: [{ keyword: "国际空间站" }, { keyword: "中国空间站" }] } } },
      },
    ],
  },
  {
    id: "ai-2",
    hostId: "dev-mac",
    name: "OAuth 授权确认 · 本地调试",
    kind: "ai",
    ownership: "agentHandoff",
    statusText: "需要你完成一次二次验证授权后点击交还 AI",
    handoffReason: "需要你完成一次二次验证授权后点击交还 AI",
    activePage: "p1",
    portalId: "ptl-aib-ai-2",
    profileId: "default",
    profileLabel: "Pocket 持久",
    revision: 2,
    previewDataUrl: buildDemoSpacePreviewSvg({
      domain: "accounts.example.com/oauth/authorize",
      headline: "OAuth PKCE 授权确认",
      subline: "请在页面确认一次安全校验，随后点击「已完成，交还 AI」",
      accent: "#9a5b00",
      accentSoft: "#fff3dc",
      badge: "需要你处理",
    }),
    createdAt: now - 5 * min,
    updatedAt: now - 8_000,
    pages: [
      {
        label: "p1",
        title: "OAuth 授权确认 · Demo App",
        url: "https://accounts.example.com/oauth/authorize?client_id=demo-pocket",
        openedBy: "agent",
      },
    ],
    net: [
      {
        requestId: "req-demo-auth-1",
        seq: 1,
        method: "GET",
        url: "https://accounts.example.com/oauth/authorize?client_id=demo-pocket",
        resourceType: "Document",
        status: 200,
        statusText: "OK",
        mimeType: "text/html",
        startedAt: now - 16_000,
        durationMs: 95,
        encodedDataLength: 14_200,
        completed: true,
        requestHeaders: { Accept: "text/html" },
        responseHeaders: { "content-type": "text/html; charset=utf-8" },
        body: "<!doctype html><html><title>OAuth 授权确认</title></html>",
      },
    ],
  },
  {
    id: "usr-1",
    hostId: "dev-mac",
    name: "文档与组件规范",
    kind: "user",
    ownership: "user",
    statusText: "自由浏览 · 保留登录态与 Cookie",
    activePage: "p1",
    portalId: "ptl-aib-usr-1",
    profileId: "default",
    profileLabel: "Pocket 持久",
    revision: 3,
    previewDataUrl: buildDemoSpacePreviewSvg({
      domain: "github.com/herdr-pocket/releases",
      headline: "Release Notes & UI Tokens",
      subline: "跨端设计系统规范、图标语义与暗色模式对照文档",
      accent: "#177861",
      accentSoft: "#ddf5ee",
    }),
    createdAt: now - 22 * min,
    updatedAt: now - 45_000,
    pages: [
      { label: "p1", title: "Herdr Pocket Releases", url: "https://github.com/herdr-pocket/releases", openedBy: "user" },
      { label: "p2", title: "React 19 Reference", url: "https://react.dev/reference/react", openedBy: "user" },
      { label: "p3", title: "Local Storybook · Demo App", url: "http://localhost:5173/docs", openedBy: "user" },
    ],
    net: [],
  },
  {
    id: "iso-1",
    hostId: "dev-linux",
    name: "无痕回归测试 · CI 预发",
    kind: "user",
    ownership: "user",
    statusText: "临时隔离上下文 · 关闭即销毁会话",
    activePage: "p1",
    portalId: "ptl-aib-iso-1",
    profileId: "ephemeral-iso-1",
    profileLabel: "临时隔离",
    revision: 1,
    previewDataUrl: buildDemoSpacePreviewSvg({
      domain: "staging.example.com/dashboard",
      headline: "Staging Build Dashboard",
      subline: "临时无痕隔离 Profile · 零 Cookie 污染回归验证",
      accent: "#6e51d2",
      accentSoft: "#eee8ff",
      badge: "临时隔离",
    }),
    createdAt: now - 14 * min,
    updatedAt: now - 70_000,
    pages: [
      { label: "p1", title: "Staging Dashboard", url: "https://staging.example.com/dashboard", openedBy: "user" },
      { label: "p2", title: "Build Metrics", url: "https://staging.example.com/metrics", openedBy: "user" },
    ],
    net: [],
  },
];

// Minimal 1x1 PNG fallback for Node unit tests when canvas is unavailable.
const FALLBACK_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const mockCursorByPortal = new Map<string, { nx: number; ny: number; lastAction: string; showCursor: boolean; fps: number; maxWidth: number; quality: number }>();
let mockClipboardText = "https://example.com/demo-copied-from-remote";

function demoPortalMeta(portalId: string) {
  let meta = mockCursorByPortal.get(portalId);
  if (!meta) {
    meta = { nx: 0.42, ny: 0.56, lastAction: "ready", showCursor: true, fps: 60, maxWidth: 1600, quality: 72 };
    mockCursorByPortal.set(portalId, meta);
  }
  return meta;
}

function renderDemoFramePngBase64(item: PortalItem): { data: string; width: number; height: number; cursorX: number; cursorY: number; cursorVisible: boolean } {
  const meta = demoPortalMeta(item.id);
  if (typeof document === "undefined") {
    return { data: FALLBACK_PNG_B64, width: 960, height: 600, cursorX: meta.nx, cursorY: meta.ny, cursorVisible: true };
  }
  try {
    const w = 960;
    const h = 600;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return { data: FALLBACK_PNG_B64, width: w, height: h, cursorX: meta.nx, cursorY: meta.ny, cursorVisible: true };

    ctx.fillStyle = "#fff9fb";
    ctx.fillRect(0, 0, w, h);

    // Window header chrome
    ctx.fillStyle = "#fce7f3";
    ctx.fillRect(0, 0, w, 52);
    ctx.fillStyle = "#f472b6";
    ctx.beginPath();
    ctx.arc(28, 26, 7, 0, Math.PI * 2);
    ctx.arc(52, 26, 7, 0, Math.PI * 2);
    ctx.arc(76, 26, 7, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#831843";
    ctx.font = "600 18px sans-serif";
    ctx.fillText(item.title || "Remote Return Channel", 110, 32);

    // URL / subtitle bar
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(48, 86, w - 96, 46);
    ctx.strokeStyle = "#f9a8d4";
    ctx.lineWidth = 2;
    ctx.strokeRect(48, 86, w - 96, 46);
    ctx.fillStyle = "#6b7280";
    ctx.font = "15px monospace";
    ctx.fillText((item.url || item.targetPath || `p2p://remote-surface · ${meta.maxWidth}p · ${meta.fps}fps`).slice(0, 72), 68, 114);

    // Center card
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(140, 175, w - 280, 300);
    ctx.strokeStyle = "#fbcfe8";
    ctx.strokeRect(140, 175, w - 280, 300);

    ctx.fillStyle = "#9d174d";
    ctx.font = "700 24px sans-serif";
    ctx.fillText(item.kind === "browser" ? "Remote OAuth / Browser Session" : "Remote OS Window Capture", 200, 245);

    ctx.fillStyle = "#4b5563";
    ctx.font = "16px sans-serif";
    ctx.fillText(`Transport: P2P Direct Link · Cursor (${meta.nx.toFixed(2)}, ${meta.ny.toFixed(2)}) · ${meta.lastAction}`, 200, 294);

    ctx.fillStyle = "#ec4899";
    ctx.fillRect(200, 344, 240, 48);
    ctx.fillStyle = "#ffffff";
    ctx.font = "600 16px sans-serif";
    ctx.fillText("Continue / Authorize", 238, 374);

    if (meta.showCursor) {
      const cx = meta.nx * w;
      const cy = meta.ny * h;
      ctx.fillStyle = "#18121e";
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + 16, cy + 11);
      ctx.lineTo(cx + 7, cy + 13);
      ctx.lineTo(cx + 4, cy + 21);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    const url = canvas.toDataURL("image/png");
    const b64 = url.split(",")[1];
    if (b64) return { data: b64, width: w, height: h, cursorX: meta.nx, cursorY: meta.ny, cursorVisible: true };
  } catch {
    // fallback below
  }
  return { data: FALLBACK_PNG_B64, width: 960, height: 600, cursorX: meta.nx, cursorY: meta.ny, cursorVisible: true };
}

type MockPortalWatcher = {
  to: string;
  agent?: string;
  portalId?: string;
  onEvent: (ev: PortalStreamEvent) => void;
};
const demoPortalWatchers = new Set<MockPortalWatcher>();

function emitMockPortalEvent(action: "opened" | "updated" | "closed", item: PortalItem): void {
  const ev: PortalStreamEvent = { kind: "portal_event", action, item, at: Date.now() };
  for (const w of demoPortalWatchers) {
    if (w.to !== item.hostId) continue;
    if (w.agent && item.agentKey !== w.agent) continue;
    if (w.portalId && w.portalId !== item.id) continue;
    w.onEvent(ev);
  }
}

function emitMockPortalFrame(item: PortalItem): void {
  if (item.kind !== "browser" && item.kind !== "window") return;
  const rendered = renderDemoFramePngBase64(item);
  const ev: PortalStreamEvent = {
    kind: "portal_frame",
    portalId: item.id,
    seq: demoFrameSeq++,
    mime: "image/png",
    data: rendered.data,
    width: rendered.width,
    height: rendered.height,
    cursorX: rendered.cursorX,
    cursorY: rendered.cursorY,
    cursorVisible: rendered.cursorVisible,
    captureMs: 6,
    ...(item.url ? { url: item.url } : {}),
    title: item.title,
    canGoBack: item.kind === "browser",
    canGoForward: false,
    at: Date.now(),
  };
  for (const w of demoPortalWatchers) {
    if (w.to !== item.hostId) continue;
    if (w.portalId && w.portalId !== item.id) continue;
    w.onEvent(ev);
  }
}

function demoPortalDirList(rawPath: string, highlightName?: string): {
  dirPath: string;
  parentDir: string | null;
  highlightName?: string;
  entries: FileEntry[];
  truncated: boolean;
} {
  let clean = rawPath.replace(/\\/g, "/").trim();
  clean = clean.replace(/^~\/work\/demo-app\/?/, "").replace(/^\/+|\/+$/g, "");
  if (clean === "~" || clean === "~/work" || clean === "~/work/demo-app") clean = "";
  const hitFile = DEMO_FILES.find((f) => {
    const fp = f.dir ? `${f.dir}/${f.name}` : f.name;
    return fp === clean && f.kind === "file";
  });
  let derivedHighlight = highlightName;
  if (hitFile) {
    derivedHighlight = hitFile.name;
    clean = hitFile.dir;
  }
  const entries: FileEntry[] = DEMO_FILES.filter((f) => f.dir === clean && !f.ignored && !f.private)
    .sort((a, b) => Number(b.kind === "dir") - Number(a.kind === "dir") || a.name.localeCompare(b.name))
    .map(({ dir: _d, body: _b, ...e }) => ({
      ...e,
      path: clean ? `${clean}/${e.name}` : e.name,
      mtime: now - 30 * min,
    }));
  const slash = clean.lastIndexOf("/");
  const parentDir = !clean ? null : slash > 0 ? clean.slice(0, slash) : "";
  return {
    dirPath: clean || "~/work/demo-app",
    parentDir,
    ...(derivedHighlight ? { highlightName: derivedHighlight } : {}),
    entries,
    truncated: false,
  };
}

function demoFindFile(reqPath: string) {
  const fullPath = (f: (typeof DEMO_FILES)[number]) => (f.dir ? `${f.dir}/${f.name}` : f.name);
  const req = reqPath.replace(/\\/g, "/").replace(/^~\/work\/demo-app\/?/, "").replace(/^\.\//, "").replace(/^\/+/, "");
  let hit = DEMO_FILES.find((f) => fullPath(f) === req);
  if (!hit && req && !/^(\/|~\/|\.\.\/)/.test(req)) {
    const suffix = `/${req}`;
    hit = DEMO_FILES.find(
      (f) => f.kind === "file" && !f.ignored && !f.private && (fullPath(f) === req || fullPath(f).endsWith(suffix)),
    );
  }
  return hit;
}

type MockTermWatcher = {
  to: string;
  agent: string;
  cols: number;
  rows: number;
  onEvent: (ev: any) => void;
};
const demoTermWatchers = new Set<MockTermWatcher>();

function buildDemoRawTerminalPayload(agentKey: string): string {
  const existing = DEMO_TERMINALS[agentKey] ?? [`\x1b[38;5;212mHerdr Agent\x1b[0m · ${agentKey}`];
  const lines: string[] = [];
  for (let i = 1; i <= 120; i += 1) {
    lines.push(`\x1b[90m[${String(i).padStart(3, "0")}]\x1b[0m 检查分屏宽度重排与跨端同步基线状态，验证中文宽字符自动折行对齐 (${agentKey})`);
  }
  lines.push(
    "\x1b[90m+------------------+--------------------+--------------------+----------------------------+\x1b[0m",
    "| 服务模块         | 独立容器架构       | 前端宿主路径       | 改 UI 要不要重打发布包     |",
    "|------------------+--------------------+--------------------+----------------------------|",
    "| api-gateway      | 独立容器运行       | /apps/:appId       | 不需要，直接部署服务端即可 |",
    "| cron-runner      | 已拆出至总控台     | apps/console/dist  | 需随总控台版本统一构建发布 |",
    "\x1b[90m+------------------+--------------------+--------------------+----------------------------+\x1b[0m",
  );
  lines.push(...existing);
  lines.push(
    "\x1b[90m────────────────────────────────────────────────────────────────────────────────────\x1b[0m",
    "\x1b[1;34m>\x1b[0m ",
    "\x1b[90m────────────────────────────────────────────────────────────────────────────────────\x1b[0m",
    "\x1b[32m●\x1b[0m [16:55:10] cron (every 3 minutes) running",
    "\x1b[90mGemini 4 Neon (XHigh) · 32% ctx · idle\x1b[0m",
  );
  return `${lines.join("\r\n")}\r\n`;
}

function emitMockTermRaw(agentKey: string, textChunk: string): void {
  const b64 = demoBytesToBase64(new TextEncoder().encode(textChunk));
  for (const w of demoTermWatchers) {
    if (w.agent !== agentKey) continue;
    w.onEvent({ kind: "terminal_data", data: b64, cols: w.cols, rows: w.rows });
  }
}

function demoBytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

const demoRestoreSettings = createDemoRestoreSettings();

function createInitialMockRegisteredAccounts(hostId: string, hostName: string, ts: number): RegisteredAccountView[] {
  const HOUR_MS = 3_600_000;
  const DAY_MS = 86_400_000;
  const MIN_MS = 60_000;
  if (hostId === "dev-linux") {
    return [
      {
        id: `${hostId}-claude-1`,
        provider: "claude",
        accountKey: "cl11111111111111",
        label: "主工作号",
        maskedEmail: "cl***@example.com",
        plan: "Max",
        isActive: true,
        switchable: true,
        status: "ok",
        primaryRemainPct: 65,
        primaryResetAt: ts + 2 * HOUR_MS + 18 * MIN_MS,
        resetAt: ts + 2 * HOUR_MS + 18 * MIN_MS,
        lastSeenAt: ts - 10 * MIN_MS,
        lastProbedAt: ts - 2 * MIN_MS,
        hostId,
        hostName,
      },
      {
        id: `${hostId}-claude-2`,
        provider: "claude",
        accountKey: "cl22222222222222",
        label: "构建备用号",
        maskedEmail: "ci***@example.com",
        plan: "Pro",
        isActive: false,
        switchable: true,
        status: "ok",
        primaryRemainPct: 94,
        primaryResetAt: ts + 4 * HOUR_MS + 25 * MIN_MS,
        resetAt: ts + 4 * HOUR_MS + 25 * MIN_MS,
        lastSeenAt: ts - 2 * HOUR_MS,
        lastProbedAt: ts - 5 * MIN_MS,
        hostId,
        hostName,
      },
    ];
  }
  return [
    {
      id: `${hostId}-claude-1`,
      provider: "claude",
      accountKey: "cl00000000000001",
      label: "主力号",
      maskedEmail: "cl***@example.com",
      plan: "Max",
      isActive: true,
      switchable: true,
      status: "ok",
      primaryRemainPct: 65,
      primaryResetAt: ts + 2 * HOUR_MS + 18 * MIN_MS,
      resetAt: ts + 2 * HOUR_MS + 18 * MIN_MS,
      lastSeenAt: ts - 5 * MIN_MS,
      lastProbedAt: ts - 1 * MIN_MS,
      hostId,
      hostName,
    },
    {
      id: `${hostId}-claude-2`,
      provider: "claude",
      accountKey: "cl00000000000002",
      label: "团队备用",
      maskedEmail: "te***@example.com",
      plan: "Pro",
      isActive: false,
      switchable: true,
      status: "ok",
      primaryRemainPct: 92,
      primaryResetAt: ts + 4 * HOUR_MS + 10 * MIN_MS,
      resetAt: ts + 4 * HOUR_MS + 10 * MIN_MS,
      lastSeenAt: ts - 3 * HOUR_MS,
      lastProbedAt: ts - 3 * MIN_MS,
      hostId,
      hostName,
    },
    {
      id: `${hostId}-codex-1`,
      provider: "codex",
      accountKey: "co00000000000001",
      label: "日常开发",
      maskedEmail: "co***@example.com",
      plan: "Plus",
      isActive: true,
      switchable: true,
      status: "ok",
      primaryRemainPct: 16,
      primaryResetAt: ts + 1 * HOUR_MS + 42 * MIN_MS,
      resetAt: ts + 1 * HOUR_MS + 42 * MIN_MS,
      lastSeenAt: ts - 4 * MIN_MS,
      lastProbedAt: ts - 1 * MIN_MS,
      hostId,
      hostName,
    },
    {
      id: `${hostId}-codex-2`,
      provider: "codex",
      accountKey: "co00000000000002",
      label: "备用额度号",
      maskedEmail: "bu***@example.com",
      plan: "Plus",
      isActive: false,
      switchable: true,
      status: "ok",
      primaryRemainPct: 88,
      primaryResetAt: ts + 3 * HOUR_MS + 55 * MIN_MS,
      resetAt: ts + 3 * HOUR_MS + 55 * MIN_MS,
      lastSeenAt: ts - 1 * DAY_MS,
      lastProbedAt: ts - 4 * MIN_MS,
      hostId,
      hostName,
    },
    {
      id: `${hostId}-google-1`,
      provider: "google",
      accountKey: "go00000000000001",
      label: "Gemini 主号",
      maskedEmail: "ag***@example.com",
      plan: "Pro",
      isActive: true,
      switchable: true,
      status: "ok",
      primaryRemainPct: 95,
      primaryResetAt: ts + 4 * HOUR_MS + 49 * MIN_MS,
      resetAt: ts + 4 * HOUR_MS + 49 * MIN_MS,
      lastSeenAt: ts - 3 * MIN_MS,
      lastProbedAt: ts - 1 * MIN_MS,
      hostId,
      hostName,
    },
    {
      id: `${hostId}-google-2`,
      provider: "google",
      accountKey: "go00000000000002",
      label: "Gemini 备号",
      maskedEmail: "wo***@example.com",
      plan: "Ultra",
      isActive: false,
      switchable: true,
      status: "cooldown",
      statusNote: "主窗口冷却中，重置后可切换",
      primaryRemainPct: 0,
      primaryResetAt: ts + 1 * HOUR_MS + 25 * MIN_MS,
      resetAt: ts + 1 * HOUR_MS + 25 * MIN_MS,
      lastSeenAt: ts - 5 * HOUR_MS,
      lastProbedAt: ts - 20 * MIN_MS,
      hostId,
      hostName,
    },
  ];
}

const mockAccountsByHost = new Map<string, RegisteredAccountView[]>();

function getMockRegisteredAccounts(hostId: string, hostName: string): RegisteredAccountView[] {
  const key = hostId || "dev-mac";
  let list = mockAccountsByHost.get(key);
  if (!list) {
    list = createInitialMockRegisteredAccounts(key, hostName, Date.now());
    mockAccountsByHost.set(key, list);
  }
  return list;
}

export const mockApi = {
  pair(_code: string, name: string, platform: string): PairResponse {
    const me: Device = { id: "dev-viewer", name, kind: "viewer", platform, online: true, createdAt: Date.now(), lastSeenAt: Date.now() };
    DEMO_DEVICES[2] = me;
    return { device: me, token: "demo-token" };
  },
  connect(): void {
    const agents: Record<string, Agent[]> = {};
    for (const a of DEMO_AGENTS) (agents[a.deviceId] ??= []).push(a);
    liveStore.set({
      link: "online",
      hasSnapshot: true,
      devices: Object.fromEntries(DEMO_DEVICES.map((d) => [d.id, d])),
      agents,
      spaces: {
        "dev-mac": demoSpacesForHost("dev-mac"),
        "dev-linux": demoSpacesForHost("dev-linux"),
      },
      direct: { "dev-mac": "127.0.0.1" },
      directMeta: {
        "dev-mac": {
          addr: "127.0.0.1",
          linkKind: "local",
          rttMs: 2,
          connectedAt: Date.now(),
        },
      },
      hostProbeRttMs: { "dev-mac": 2, "dev-linux": 44 },
      rttMs: 28,
      relayConnectMs: 112,
      lastPongAt: Date.now(),
      tutorialServerSynced: true,
      lifecycle: mockApi.getLifecycle(),
      lifecycleServerSynced: true,
      lifecycleLegacyFallback: false,
      rev: liveStore.get().rev + 1,
    });
  },
  createPairCode(kind?: DeviceKind): PairCode {
    const code = kind === "host" ? "DEMO-2048" : "POCK-5120";
    return { code, invitationId: `demo-${kind}`, expiresAt: Date.now() + 10 * min, link: `https://pocket.example.com/p/${code}` };
  },
  async call(to: string, method: RpcMethod, params: any): Promise<any> {
    if (String(method) === "restore.settings.get" || String(method) === "restore.settings.set") {
      return demoRestoreSettings(to, method, params);
    }
    if (method === "host.info") {
      const d = DEMO_DEVICES.find((x) => x.id === to);
      const tools = demoToolUpdates.inventory(to);
      if (demoAutoInstallByHost.has(to) && tools.guard) {
        tools.guard = { ...tools.guard, autoInstall: demoAutoInstallByHost.get(to)! };
      }
      return {
        name: d?.name ?? "demo",
        platform: d?.platform ?? "darwin",
        sources: ["hc", "uniflo"],
        version: d?.version ?? "0.2.25",
        tools,
        files: true,
        portal: demoCapabilities(to),
      };
    }
    if (method === "host.metrics") {
      return buildDemoHostMetrics(to);
    }
    if (method === "terminal.read") {
      const lines = DEMO_TERMINALS[params.agent] ?? ["(demo terminal)"];
      return { text: lines.join("\n"), ansi: lines.join("\n"), cols: 80, rows: 24, complete: true };
    }
    if (method === "session.events") {
      return { sessionKey: params.agent, events: DEMO_EVENTS[params.agent] ?? [], more: false, nextBefore: null };
    }
    if (method === "session.children") {
      const children: SubSession[] =
        params.agent === "dev-mac/hc:t6"
          ? [
              {
                key: "agy-swarm-dev-ui",
                parent: "agy:demo-6",
                harness: "antigravity",
                title: "dev-ui",
                role: "dev-ui",
                model: "gemini-4-neon-high",
                status: "working",
                statusSince: Date.now() - 32_000,
                updatedAt: Date.now(),
                steps: 9,
                costUsd: 0.21,
                children: 0,
                preview: "打磨右侧轮次刻度与花费热力格子",
              },
              {
                key: "agy-swarm-qa",
                parent: "agy:demo-6",
                harness: "antigravity",
                title: "qa-verify",
                role: "qa-verify",
                model: "gemini-4-neon-high",
                status: "working",
                statusSince: Date.now() - 18_000,
                updatedAt: Date.now(),
                steps: 5,
                costUsd: 0.11,
                children: 0,
                preview: "执行多分辨率 Chrome E2E 视觉核验",
              },
              {
                key: "agy-swarm-monitor",
                parent: "agy:demo-6",
                harness: "antigravity",
                title: "monitor",
                role: "monitor",
                model: "gemini-4-neon-high",
                status: "waiting",
                statusSince: Date.now() - 65_000,
                updatedAt: Date.now(),
                steps: 3,
                costUsd: 0.04,
                children: 0,
                preview: "巡检工蜂状态与任务门禁",
              },
            ]
          : params.agent === "dev-mac/hc:t2"
          ? [
              {
                key: "sub-1",
                parent: "codex:demo-2",
                harness: "codex",
                title: "research",
                role: "research",
                model: "gpt-5.4",
                status: "working",
                statusSince: Date.now() - 48_000,
                updatedAt: Date.now(),
                steps: 7,
                costUsd: 0.14,
                preview: "排查 WebSocket 断线重连后流订阅状态未重置的根因",
                children: 0,
              },
              {
                key: "sub-2",
                parent: "codex:demo-2",
                harness: "codex",
                title: "research",
                role: "research",
                model: "claude-sonnet-5",
                status: "working",
                statusSince: Date.now() - 22_000,
                updatedAt: Date.now() - 3_000,
                steps: 4,
                costUsd: 0.09,
                preview: "验证多端分屏 240px 窄窗下输入栏与标题栏不重叠",
                children: 0,
              },
              {
                key: "sub-3",
                parent: "codex:demo-2",
                harness: "codex",
                title: "research",
                role: "research",
                model: "claude-haiku-5-5",
                status: "idle",
                statusSince: Date.now() - 4 * min,
                updatedAt: Date.now() - 4 * min,
                steps: 6,
                costUsd: 0.04,
                preview: "[Message] timestamp=2026-11-26T12:10:00Z content=核对 protocol 与 hostd 的端口发现契约定义",
                children: 0,
              },
              {
                key: "sub-4",
                parent: "codex:demo-2",
                harness: "codex",
                title: "校验类型定义",
                role: "review",
                model: "gpt-5.4",
                status: "idle",
                statusSince: Date.now() - 7 * min,
                updatedAt: Date.now() - 7 * min,
                steps: 5,
                costUsd: 0.08,
                preview: "完成 AgentListeningPort 与 AgentUsageReport 字段兼容性审核",
                children: 0,
              },
              {
                key: "sub-5",
                parent: "codex:demo-2",
                harness: "codex",
                title: "explore",
                role: "explore",
                model: "gemini-2.5-pro",
                status: "idle",
                statusSince: Date.now() - 12 * min,
                updatedAt: Date.now() - 12 * min,
                steps: 3,
                costUsd: 0.03,
                preview: "盘点桌面端代码预览高亮组件与暗色主题令牌",
                children: 0,
              },
            ]
          : [];
      return { sessions: children };
    }
    if (method === "spaces.list") {
      return {
        spaces: demoSpacesForHost(to),
        launchers: [
          { id: "shell", label: "终端", takesTask: false },
          { id: "claude", label: "Claude Code", takesTask: true },
          { id: "codex", label: "Codex", takesTask: true },
          { id: "gemini", label: "Gemini CLI", takesTask: true },
        ],
        folders: ["~/work/demo-app", "~/repos/sample-cli"],
        canCreate: true,
      };
    }
    if (method === "files.list") {
      const path: string = (params.path ?? "").replace(/^\/+|\/+$/g, "");
      const all = DEMO_FILES.filter((f) => f.dir === path && (params.hidden || !f.name.startsWith(".")) && (params.all || !f.ignored));
      return {
        root: DEMO_AGENTS.find((a) => a.key === params.agent)?.cwd ?? "~/work/demo-app",
        path,
        entries: all
          .sort((a, b) => Number(b.kind === "dir") - Number(a.kind === "dir") || a.name.localeCompare(b.name))
          .map(({ dir: _d, body: _b, mtime, ...e }) => ({ ...e, path: path ? `${path}/${e.name}` : e.name, mtime: mtime ?? now - 30 * min })),
        truncated: false,
      };
    }
    if (method === "files.read") {
      let explicitEncoding: FileEncoding | null = null;
      if (params.encoding !== undefined) {
        if (typeof params.encoding !== "string" || !params.encoding.trim()) {
          throw Object.assign(new Error("encoding 参数无效"), { code: "bad_request" });
        }
        const normalized = normalizeFileEncoding(params.encoding);
        if (!normalized) {
          throw Object.assign(new Error(`不支持的文件编码：${params.encoding}`), { code: "bad_request" });
        }
        explicitEncoding = normalized;
      }
      const fullPath = (f: (typeof DEMO_FILES)[number]) => (f.dir ? `${f.dir}/${f.name}` : f.name);
      const req = String(params.path ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
      let hit = DEMO_FILES.find((f) => fullPath(f) === req);
      if (!hit && req && !/^(\/|~\/|\.\.\/)/.test(req)) {
        const suffix = `/${req}`;
        hit = DEMO_FILES.find(
          (f) => f.kind === "file" && !f.ignored && !f.private && (fullPath(f) === req || fullPath(f).endsWith(suffix)),
        );
      }
      if (!hit || hit.kind !== "file") throw Object.assign(new Error("没有这个文件"), { code: "not_found" });
      if (hit.private) throw Object.assign(new Error("这个文件可能含有密钥，不能查看"), { code: "forbidden" });
      const rawBytes = hit.rawBytes ?? encodeTextWithEncoding(hit.body ?? "", hit.encoding ?? "utf-8");
      const detected = detectFileEncoding(rawBytes, { isTruncatedSniff: false, totalSize: rawBytes.byteLength });
      const activeEncoding: FileEncoding = explicitEncoding ?? (detected.binary ? "utf-8" : detected.encoding);
      const hasBom =
        (activeEncoding === "utf-8-bom" && rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf) ||
        (activeEncoding === "utf-16le" && rawBytes.length >= 2 && rawBytes[0] === 0xff && rawBytes[1] === 0xfe) ||
        (activeEncoding === "utf-16be" && rawBytes.length >= 2 && rawBytes[0] === 0xfe && rawBytes[1] === 0xff);
      const text = decodeBytesWithEncoding(rawBytes, activeEncoding, { stripBom: true });
      const byteSize = rawBytes.byteLength;
      const resolvedPath = fullPath(hit);
      return {
        path: resolvedPath,
        size: byteSize,
        mtime: hit.mtime ?? now - 30 * min,
        binary: false,
        kind: "text" as const,
        truncated: false,
        offset: 0,
        bytes: byteSize,
        text,
        encoding: activeEncoding,
        bom: hasBom,
        ...(params.thumbnail ? { thumbnail: false } : {}),
        language: hit.name.split(".").pop(),
      };
    }
    if (method === "files.write") {
      let explicitEncoding: FileEncoding | null = null;
      if (params.encoding !== undefined) {
        if (typeof params.encoding !== "string" || !params.encoding.trim()) {
          throw Object.assign(new Error("encoding 参数无效"), { code: "bad_request" });
        }
        const normalized = normalizeFileEncoding(params.encoding);
        if (!normalized) {
          throw Object.assign(new Error(`不支持的文件编码：${params.encoding}`), { code: "bad_request" });
        }
        explicitEncoding = normalized;
      }
      const fullPath = (f: (typeof DEMO_FILES)[number]) => (f.dir ? `${f.dir}/${f.name}` : f.name);
      const raw = String(params.path ?? "").replace(/\\/g, "/");
      if (!raw || raw.includes("\0") || /^(\/|~\/|~|[A-Za-z]:)/.test(raw)) {
        throw Object.assign(new Error("路径要相对于 agent 的工作目录"), { code: "bad_request" });
      }
      const parts = raw.split("/").filter((seg) => seg && seg !== ".");
      if (parts.length === 0) throw Object.assign(new Error("需要有效的文件路径"), { code: "bad_request" });
      if (parts.includes("..")) throw Object.assign(new Error("不能访问工作目录以外的文件"), { code: "forbidden" });
      if (parts.some((seg) => seg.toLowerCase() === ".git")) {
        throw Object.assign(new Error("为防止仓库损坏与安全风险，禁止写入 .git 目录及其内容"), { code: "forbidden" });
      }
      if (parts.some((seg) => /^(\.env(\.(?!example$|sample$|template$|dist$).+)?|\.ssh|hostd\.json|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.+\.(pem|key|p12|pfx|keystore|jks|kdbx))$/i.test(seg))) {
        throw Object.assign(new Error("这个文件可能存有密钥或敏感设置，禁止写入"), { code: "forbidden" });
      }
      if (typeof params.content !== "string") {
        throw Object.assign(new Error("content 必须是文字内容"), { code: "bad_request" });
      }
      const rel = parts.join("/");
      const hit = DEMO_FILES.find((f) => fullPath(f) === rel);
      const targetEncoding: FileEncoding =
        explicitEncoding ??
        hit?.encoding ??
        (hit?.rawBytes
          ? detectFileEncoding(hit.rawBytes, { isTruncatedSniff: false, totalSize: hit.rawBytes.byteLength }).encoding
          : "utf-8");
      const rawBytes = encodeTextWithEncoding(params.content, targetEncoding);
      const byteSize = rawBytes.byteLength;
      if (byteSize > FILES_LIMITS.writeMax) {
        throw Object.assign(new Error("文件内容超过 5 MB 写入上限"), { code: "bad_request" });
      }
      if (hit?.kind === "dir") {
        throw Object.assign(new Error("这是一个目录，不能按文件写入"), { code: "bad_request" });
      }
      if (hit?.private) {
        throw Object.assign(new Error("这个文件可能存有密钥或敏感设置，禁止写入"), { code: "forbidden" });
      }
      const curMtime = hit ? (hit.mtime ?? now - 30 * min) : undefined;
      if (typeof params.expectedMtime === "number" && Number.isFinite(params.expectedMtime) && !params.force) {
        if (curMtime === undefined || Math.round(curMtime) !== Math.round(params.expectedMtime)) {
          throw Object.assign(new Error("文件已被外部修改，请先重新加载或选择覆盖保存"), { code: "conflict" });
        }
      }
      const nextMtime = Math.max(Date.now(), (curMtime ?? 0) + 1);
      if (hit) {
        hit.body = params.content;
        hit.rawBytes = rawBytes;
        hit.encoding = targetEncoding;
        hit.size = byteSize;
        hit.mtime = nextMtime;
        hit.gitStatus = "M";
      } else {
        const dir = parts.slice(0, -1).join("/");
        const name = parts[parts.length - 1]!;
        if (dir && !DEMO_FILES.some((f) => f.kind === "dir" && fullPath(f) === dir)) {
          throw Object.assign(new Error("目标父目录不存在"), { code: "not_found" });
        }
        DEMO_FILES.push({
          dir,
          name,
          kind: "file",
          size: byteSize,
          mtime: nextMtime,
          gitStatus: "?",
          body: params.content,
          rawBytes,
          encoding: targetEncoding,
        });
      }
      return {
        path: rel,
        size: byteSize,
        mtime: nextMtime,
        encoding: targetEncoding,
        bom: hasFileEncodingBom(targetEncoding),
      };
    }
    if (method === "files.delete") {
      const fullPath = (f: (typeof DEMO_FILES)[number]) => (f.dir ? `${f.dir}/${f.name}` : f.name);
      const raw = String(params.path ?? "").replace(/\\/g, "/");
      if (raw.includes("\0") || /^(\/|~\/|~|[A-Za-z]:)/.test(raw)) {
        throw Object.assign(new Error("路径要相对于 agent 的工作目录"), { code: "bad_request" });
      }
      const parts = raw.split("/").filter((seg) => seg && seg !== ".");
      if (parts.length === 0) throw Object.assign(new Error("不能删除工作区根目录"), { code: "forbidden" });
      if (parts.includes("..")) throw Object.assign(new Error("不能删除工作目录以外的文件"), { code: "forbidden" });
      if (parts.some((seg) => seg.toLowerCase() === ".git")) {
        throw Object.assign(new Error("为防止仓库损坏，不能直接删除 .git 目录及其内容"), { code: "forbidden" });
      }
      const isMockProtectedSeg = (seg: string) =>
        /^(\.git|\.env(\.(?!example$|sample$|template$|dist$).+)?|\.ssh|hostd\.json|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.+\.(pem|key|p12|pfx|keystore|jks|kdbx))$/i.test(seg);
      if (parts.some(isMockProtectedSeg)) {
        throw Object.assign(new Error("这个路径可能存有密钥或敏感设置，禁止删除"), { code: "forbidden" });
      }
      const rel = parts.join("/");
      const idx = DEMO_FILES.findIndex((f) => fullPath(f) === rel);
      if (idx < 0) throw Object.assign(new Error("没有这个文件或目录"), { code: "not_found" });
      const target = DEMO_FILES[idx]!;
      if (target.private) throw Object.assign(new Error("这个路径可能存有密钥或敏感设置，禁止删除"), { code: "forbidden" });
      if (target.kind === "dir") {
        const descendants = DEMO_FILES.filter((f) => f.dir === rel || f.dir.startsWith(`${rel}/`));
        if (descendants.length > 0 && !params.recursive) {
          throw Object.assign(new Error("目录非空，需要确认递归删除"), { code: "bad_request" });
        }
        for (const desc of descendants) {
          const descSegs = fullPath(desc).split("/").filter(Boolean);
          if (desc.private || descSegs.some(isMockProtectedSeg)) {
            throw Object.assign(new Error(`目录内包含受保护的敏感文件或设置（${desc.name}），禁止递归删除`), { code: "forbidden" });
          }
        }
        for (let i = DEMO_FILES.length - 1; i >= 0; i -= 1) {
          const item = DEMO_FILES[i]!;
          const fp = fullPath(item);
          if (fp === rel || item.dir === rel || item.dir.startsWith(`${rel}/`)) {
            DEMO_FILES.splice(i, 1);
          }
        }
        return { path: rel, kind: "dir" as const };
      }
      DEMO_FILES.splice(idx, 1);
      return { path: rel, kind: "file" as const };
    }
    if (method === "herdr.doc.get") {
      const entry = demoHerdrDocs[to];
      return entry
        ? { value: JSON.parse(JSON.stringify(entry.value)), version: entry.version }
        : { value: { spaces: [] }, version: 1 };
    }
    if (method === "herdr.doc.set") {
      const cur = demoHerdrDocs[to] ?? { value: { spaces: [] }, version: 0 };
      const expected = typeof params?.version === "number" ? params.version : 0;
      if (expected !== cur.version) {
        return {
          ok: false,
          conflict: true,
          value: JSON.parse(JSON.stringify(cur.value)),
          version: cur.version,
        };
      }
      const nextVal = (params?.value ?? { spaces: [] }) as HerdrDoc;
      const nextVersion = cur.version + 1;
      demoHerdrDocs[to] = { value: JSON.parse(JSON.stringify(nextVal)), version: nextVersion };
      return { ok: true, version: nextVersion };
    }
    if (method === "herdr.command" && params?.command === "pane.split") {
      const paneId = String(params?.args?.pane ?? "").trim();
      const direction = params?.args?.direction === "down" ? "down" : "right";
      const axis = direction === "right" ? "row" : "column";
      const entry = demoHerdrDocs[to];
      if (!paneId || !entry) throw new Error(`no pane ${paneId}`);
      const termId = `t${++mockTermSeq}`;
      const newPaneId = `p${++mockPaneSeq}`;
      let hitSpaceName = "";
      let hitTabName = "1";
      let hitFolder = to === "dev-linux" ? "~/repos/sample-cli" : "~/work/demo-app";
      let inserted = false;

      const splitNode = (node: any): any => {
        if (!node || typeof node !== "object") return node;
        if (node.type === "block" && node.id === paneId) {
          inserted = true;
          const share = node.size?.weight ?? 1;
          const prevCopy = { ...node, size: { weight: share / 2 } };
          const nextBlock = { id: newPaneId, type: "block", size: { weight: share / 2 }, content: { terminal: termId } };
          return { id: `s${++mockSplitSeq}`, type: axis, children: [prevCopy, nextBlock] };
        }
        if ((node.type === "row" || node.type === "column") && Array.isArray(node.children)) {
          if (node.type === axis) {
            const idx = node.children.findIndex((c: any) => c?.id === paneId);
            if (idx >= 0) {
              inserted = true;
              const target = node.children[idx];
              const share = target.size?.weight ?? 1;
              const kids = [...node.children];
              kids.splice(
                idx,
                1,
                { ...target, size: { weight: share / 2 } },
                { id: newPaneId, type: "block", size: { weight: share / 2 }, content: { terminal: termId } },
              );
              return { ...node, children: kids };
            }
          }
          return { ...node, children: node.children.map(splitNode) };
        }
        return node;
      };

      for (const sp of entry.value.spaces) {
        for (const tb of sp.tabs) {
          const prevInserted = inserted;
          tb.root = splitNode(tb.root);
          if (!prevInserted && inserted) {
            hitSpaceName = sp.name || "";
            hitTabName = tb.name || "1";
            hitFolder = sp.folder || hitFolder;
            break;
          }
        }
        if (inserted) break;
      }
      if (!inserted) throw new Error(`no pane ${paneId}`);
      entry.version += 1;

      const key = `${to}/hc:${termId}`;
      const ag: Agent = {
        key,
        deviceId: to,
        source: "hc",
        localId: termId,
        harness: "zsh",
        title: "终端",
        where: hitSpaceName ? `${hitSpaceName} / ${hitTabName}` : hitTabName,
        cwd: hitFolder,
        status: "idle",
        statusSince: Date.now(),
        isShell: true,
        updatedAt: Date.now(),
      };
      DEMO_AGENTS.unshift(ag);
      DEMO_TERMINALS[key] = [`zsh · ${hitFolder}`, `${hitFolder} $ `];
      mockApi.connect();
      return { ok: true, result: { pane: newPaneId, terminal: termId } };
    }
    if (method === "herdr.command" && params?.command === "space.rename") {
      const spaceId = String(params?.args?.id ?? "").trim();
      const rawName = String(params?.args?.name ?? "").trim();
      const entry = demoHerdrDocs[to];
      const sp = entry?.value.spaces.find((s) => s.id === spaceId);
      if (!sp || !entry) throw new Error("找不到这个空间");
      const autoName = (sp.folder || "").replace(/[\\/]+$/, "").split("/").filter(Boolean).pop() || sp.id;
      const nextName = rawName || autoName;
      const oldName = sp.name;
      sp.name = nextName;
      entry.version += 1;
      for (const ag of DEMO_AGENTS) {
        if (ag.deviceId !== to || !ag.where) continue;
        if (ag.where === oldName) {
          ag.where = nextName;
        } else if (oldName && ag.where.startsWith(`${oldName} / `)) {
          ag.where = `${nextName}${ag.where.slice(oldName.length)}`;
        }
      }
      mockApi.connect();
      return { ok: true, result: { id: sp.id, name: nextName } };
    }
    if (method === "folders.list") {
      const req = (params.path ?? "").trim() || "~";
      const dirs: Record<string, Array<{ name: string; path: string }>> = {
        "~": [
          { name: "work", path: "~/work" },
          { name: "repos", path: "~/repos" },
          { name: "tmp", path: "~/tmp" },
        ],
        "~/work": [
          { name: "demo-app", path: "~/work/demo-app" },
          { name: "herdr-pocket", path: "~/work/herdr-pocket" },
        ],
        "~/repos": [{ name: "sample-cli", path: "~/repos/sample-cli" }],
      };
      const norm = req.replace(/\/+$/, "") || "~";
      const slash = norm.lastIndexOf("/");
      const parent = norm === "~" ? null : slash > 0 ? norm.slice(0, slash) : "~";
      return { path: norm, displayPath: norm, parent, entries: dirs[norm] ?? [] };
    }
    if (method === "agent.commands") {
      const a = DEMO_AGENTS.find((x) => x.key === params.agent);
      return {
        harness: a?.harness ?? "claude",
        commands: [
          { name: "/deploy", description: "部署到预发布环境并运行冒烟检查", argHint: "[env]", category: "custom", source: "project" },
          { name: "/plan", description: "切换结构化分步规划视图", category: "skill", source: "user" },
        ],
      };
    }
    if (method === "agent.usage") {
      const a = DEMO_AGENTS.find((x) => x.key === params.agent);
      const activeModel = a?.model ?? "claude-opus-5-5";
      return {
        harness: a?.harness ?? "claude-code",
        sessionKey: a?.sessionKey,
        model: activeModel,
        session: {
          turns: 4,
          steps: 18,
          prompts: 4,
          input: 141_017,
          output: 26_551,
          turnOutputRate: { startedAt: now - 60_000, elapsedMs: 50_000, outputTokens: 2_120 },
          cacheRead: 530_620,
          cacheWrite: 12_400,
          reasoning: 1_840,
          costUsd: 1.42,
          unpricedSteps: 0,
          todayCostUsd: 0.96,
          todayUnpricedSteps: 0,
          todaySteps: 12,
          todayTokens: { input: 98_400, output: 19_210, cacheRead: 382_100, cacheWrite: 9_800 },
          subagentCount: a?.subagents ?? 2,
          subagentSteps: 25,
          subagentCostUsd: 0.38,
          subagentUnpricedSteps: 0,
          subagentTokens: { input: 46_200, output: 11_480, cacheRead: 164_000, cacheWrite: 4_100 },
          todaySubagentCostUsd: 0.31,
          todaySubagentSteps: 19,
          todaySubagentTokens: { input: 39_100, output: 9_620, cacheRead: 138_500, cacheWrite: 3_400 },
          contextTokens: 73_266,
          contextLimit: 200_000,
          contextPct: 36.63,
        },
        models: [
          { model: activeModel, steps: 14, input: 118_000, output: 22_100, cacheRead: 490_000, cacheWrite: 12_400, costUsd: 1.31, unpricedSteps: 0 },
          { model: "claude-haiku-5-5", steps: 4, input: 23_017, output: 4_451, cacheRead: 40_620, cacheWrite: 0, costUsd: 0.11, unpricedSteps: 0 },
        ],
        day24h: {
          harness: { key: "claude", label: a?.harness ?? "claude-code", sessions: 6, steps: 84, prompts: 18, input: 320_000, output: 54_000, cacheRead: 1_900_000, cacheWrite: 45_000, costUsd: 4.86 },
          total: { key: "total", label: "total", sessions: 11, steps: 142, prompts: 31, input: 580_000, output: 88_000, cacheRead: 2_840_000, cacheWrite: 62_000, costUsd: 8.15 },
        },
        day7d: {
          harness: { key: "claude", label: a?.harness ?? "claude-code", sessions: 28, steps: 512, prompts: 109, input: 1_840_000, output: 310_000, cacheRead: 9_600_000, cacheWrite: 220_000, costUsd: 26.4 },
          total: { key: "total", label: "total", sessions: 44, steps: 890, prompts: 192, input: 3_120_000, output: 495_000, cacheRead: 14_200_000, cacheWrite: 310_000, costUsd: 41.8 },
        },
        quotas: a?.isShell
          ? []
          : [
              { provider: "google", source: "agy", account: "us***@example.com", label: "5 小时滑动窗口", usedPct: 5.0, windowMinutes: 300, resetAt: Date.now() + 4 * 3_600_000 + 49 * 60_000 },
              { provider: "google", source: "agy", account: "us***@example.com", label: "7 天周额度", usedPct: 3.0, windowMinutes: 10_080, resetAt: Date.now() + 6 * 86_400_000 + 23 * 3_600_000 },
              { provider: "anthropic", source: "claude", account: "us***@example.com", label: "5 小时滑动窗口", usedPct: 34.5, windowMinutes: 300, resetAt: Date.now() + 2 * 3_600_000 + 18 * 60_000 },
              { provider: "anthropic", source: "claude", account: "us***@example.com", label: "7 天周额度", usedPct: 18.0, windowMinutes: 10_080, resetAt: Date.now() + 4 * 86_400_000 },
              { provider: "openai", source: "codex", account: "us***@example.com", label: "5 小时滑动窗口", usedPct: 84.0, windowMinutes: 300, resetAt: Date.now() + 1 * 3_600_000 + 42 * 60_000 },
              { provider: "openai", source: "codex", account: "us***@example.com", label: "7 天周额度", usedPct: 24.0, windowMinutes: 10_080, resetAt: Date.now() + 5 * 86_400_000 },
            ],
      };
    }
    if (method === "host.quotas") {
      const ts = Date.now();
      const HOUR_MS = 3_600_000;
      const DAY_MS = 86_400_000;
      const MIN_MS = 60_000;
      const WINDOW_5H_MIN = 300;
      const WINDOW_7D_MIN = 10_080;
      const WINDOW_30D_MIN = 43_200;
      // Anchor demo reset boundaries to the current UTC hour so reloads stay inside the same quota window.
      const anchorHour = Math.floor(ts / HOUR_MS) * HOUR_MS;

      if (to === "dev-linux") {
        const hostId = "dev-linux";
        const hostName = "buildbox";
        const linuxRegistered = getMockRegisteredAccounts(hostId, hostName);
        const activeLinuxClaude = linuxRegistered.find((a) => a.provider === "claude" && a.isActive);
        const linuxClaudeRemain = activeLinuxClaude?.primaryRemainPct ?? 65;
        const accounts: HostSubscriptionAccount[] = [
          {
            id: activeLinuxClaude?.id ?? "claude:cl***@example.com",
            provider: "anthropic",
            source: "claude",
            account: activeLinuxClaude?.maskedEmail ?? "cl***@example.com",
            accountKey: activeLinuxClaude?.accountKey,
            isActive: true,
            switchable: true,
            plan: activeLinuxClaude?.plan ?? "Max",
            status: "ok",
            quotaCount: 2,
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
          updatedAt: ts,
          sources: ["claude", "copilot", "kimi", "openrouter"],
          accounts,
          quotas: [
            {
              provider: "anthropic",
              source: "claude",
              account: activeLinuxClaude?.maskedEmail ?? "cl***@example.com",
              label: "5 小时滑动窗口",
              usedPct: Math.max(0, Math.min(100, 100 - linuxClaudeRemain)),
              windowMinutes: WINDOW_5H_MIN,
              resetAt: activeLinuxClaude?.primaryResetAt ?? anchorHour + 3 * HOUR_MS + 18 * MIN_MS,
              focusTier: "primary",
              hostId,
              hostName,
            },
            {
              provider: "anthropic",
              source: "claude",
              account: activeLinuxClaude?.maskedEmail ?? "cl***@example.com",
              label: "7 天周额度",
              usedPct: 18.0,
              windowMinutes: WINDOW_7D_MIN,
              resetAt: anchorHour + 4 * DAY_MS + 6 * HOUR_MS,
              focusTier: "primary",
              hostId,
              hostName,
            },
            {
              provider: "copilot",
              source: "copilot",
              account: "gh***@example.com",
              label: "30 天月度额度",
              usedPct: 22.0,
              windowMinutes: WINDOW_30D_MIN,
              resetAt: anchorHour + 18 * DAY_MS,
              hostId,
              hostName,
            },
          ],
        } satisfies HostQuotasResult;
      }

      const hostId = to || "dev-mac";
      const hostName = DEMO_DEVICES.find((d) => d.id === hostId)?.name ?? "workstation";
      const registered = getMockRegisteredAccounts(hostId, hostName);
      const activeClaude = registered.find((a) => a.provider === "claude" && a.isActive);
      const activeCodex = registered.find((a) => a.provider === "codex" && a.isActive);
      const activeGoogle = registered.find((a) => a.provider === "google" && a.isActive);
      const claudeRemain = activeClaude?.primaryRemainPct ?? 65;
      const codexRemain = activeCodex?.primaryRemainPct ?? 16;
      const googleRemain = activeGoogle?.primaryRemainPct ?? 95;
      const accounts: HostSubscriptionAccount[] = [
        {
          id: activeClaude?.id ?? "claude:cl***@example.com",
          provider: "anthropic",
          source: "claude",
          account: activeClaude?.maskedEmail ?? "cl***@example.com",
          accountKey: activeClaude?.accountKey,
          isActive: true,
          switchable: true,
          plan: activeClaude?.plan ?? "Max",
          status: "ok",
          quotaCount: 2,
          hostId,
          hostName,
        },
        {
          id: activeCodex?.id ?? "codex:co***@example.com",
          provider: "openai",
          source: "codex",
          account: activeCodex?.maskedEmail ?? "co***@example.com",
          accountKey: activeCodex?.accountKey,
          isActive: true,
          switchable: true,
          plan: activeCodex?.plan ?? "Plus",
          status: "ok",
          quotaCount: 2,
          hostId,
          hostName,
        },
        {
          id: activeGoogle?.id ?? "agy:ag***@example.com",
          provider: "google",
          source: "agy",
          account: activeGoogle?.maskedEmail ?? "ag***@example.com",
          accountKey: activeGoogle?.accountKey,
          isActive: true,
          switchable: true,
          plan: activeGoogle?.plan ?? "Pro",
          status: "ok",
          quotaCount: 2,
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
          id: "openrouter:or***@example.com",
          provider: "openrouter",
          source: "openrouter",
          plan: "API Key",
          status: "expired",
          statusNote: "OpenRouter API Key 已失效或过期",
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
        {
          id: "ollama-cloud:local",
          provider: "ollama-cloud",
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
        updatedAt: ts,
        sources: ["claude", "codex", "agy", "copilot", "minimax", "deepseek", "openrouter", "opencode"],
        accounts,
        quotas: [
          {
            provider: "anthropic",
            source: "claude",
            account: activeClaude?.maskedEmail ?? "cl***@example.com",
            label: "5 小时滑动窗口",
            usedPct: Math.max(0, Math.min(100, 100 - claudeRemain)),
            windowMinutes: WINDOW_5H_MIN,
            resetAt: activeClaude?.primaryResetAt ?? anchorHour + 3 * HOUR_MS + 18 * MIN_MS,
            focusTier: "primary",
            hostId,
            hostName,
          },
          {
            provider: "anthropic",
            source: "claude",
            account: activeClaude?.maskedEmail ?? "cl***@example.com",
            label: "7 天周额度",
            usedPct: 18.0,
            windowMinutes: WINDOW_7D_MIN,
            resetAt: anchorHour + 4 * DAY_MS + 6 * HOUR_MS,
            focusTier: "primary",
            hostId,
            hostName,
          },
          {
            provider: "openai",
            source: "codex",
            account: activeCodex?.maskedEmail ?? "co***@example.com",
            label: "5 小时滑动窗口",
            usedPct: Math.max(0, Math.min(100, 100 - codexRemain)),
            windowMinutes: WINDOW_5H_MIN,
            resetAt: activeCodex?.primaryResetAt ?? anchorHour + 2 * HOUR_MS + 42 * MIN_MS,
            focusTier: "primary",
            hostId,
            hostName,
          },
          {
            provider: "openai",
            source: "codex",
            account: activeCodex?.maskedEmail ?? "co***@example.com",
            label: "7 天周额度",
            usedPct: 24.0,
            windowMinutes: WINDOW_7D_MIN,
            resetAt: anchorHour + 5 * DAY_MS + 3 * HOUR_MS,
            focusTier: "primary",
            hostId,
            hostName,
          },
          {
            provider: "google",
            source: "agy",
            account: activeGoogle?.maskedEmail ?? "ag***@example.com",
            label: "5h · Gemini",
            usedPct: Math.max(0, Math.min(100, 100 - googleRemain)),
            windowMinutes: WINDOW_5H_MIN,
            resetAt: activeGoogle?.primaryResetAt ?? anchorHour + 5 * HOUR_MS + 49 * MIN_MS,
            originProvider: "antigravity",
            focusTier: "primary",
            hostId,
            hostName,
          },
          {
            provider: "google",
            source: "agy",
            account: activeGoogle?.maskedEmail ?? "ag***@example.com",
            label: "7d · Gemini",
            usedPct: 3.0,
            windowMinutes: WINDOW_7D_MIN,
            resetAt: anchorHour + 6 * DAY_MS + 20 * HOUR_MS,
            originProvider: "antigravity",
            focusTier: "primary",
            hostId,
            hostName,
          },
          {
            provider: "claude",
            source: "agy",
            account: activeGoogle?.maskedEmail ?? "ag***@example.com",
            label: "5h · Claude/GPT",
            usedPct: 12.0,
            windowMinutes: WINDOW_5H_MIN,
            resetAt: anchorHour + 5 * HOUR_MS + 55 * MIN_MS,
            originProvider: "antigravity",
            focusTier: "secondary",
            hostId,
            hostName,
          },
          {
            provider: "claude",
            source: "agy",
            account: activeGoogle?.maskedEmail ?? "ag***@example.com",
            label: "7d · Claude/GPT",
            usedPct: 100.0,
            windowMinutes: WINDOW_7D_MIN,
            resetAt: anchorHour + 2 * DAY_MS + 10 * HOUR_MS,
            originProvider: "antigravity",
            focusTier: "secondary",
            hostId,
            hostName,
          },
        ],
      } satisfies HostQuotasResult;
    }
    if (method === "accounts.list") {
      const hostId = to || "dev-mac";
      const hostName = DEMO_DEVICES.find((d) => d.id === hostId)?.name ?? "workstation";
      const provider = params?.provider as ManagedAccountProvider | undefined;
      const list = getMockRegisteredAccounts(hostId, hostName);
      const filtered = provider ? list.filter((a) => a.provider === provider) : list;
      return {
        accounts: filtered.map((a) => ({ ...a })),
        updatedAt: Date.now(),
        hostId,
        hostName,
      };
    }
    if (method === "accounts.capture") {
      const hostId = to || "dev-mac";
      const hostName = DEMO_DEVICES.find((d) => d.id === hostId)?.name ?? "workstation";
      const provider = params?.provider as ManagedAccountProvider | undefined;
      const list = getMockRegisteredAccounts(hostId, hostName);
      const ts = Date.now();
      const captured = list
        .filter((a) => a.isActive && (!provider || a.provider === provider))
        .map((a) => {
          a.lastSeenAt = ts;
          if (typeof params?.label === "string" && params.label.trim() && provider) {
            a.label = params.label.trim();
          }
          return { ...a };
        });
      const accounts = (provider ? list.filter((a) => a.provider === provider) : list).map((a) => ({ ...a }));
      return { captured, accounts, updatedAt: ts };
    }
    if (method === "accounts.switch") {
      const hostId = to || "dev-mac";
      const hostName = DEMO_DEVICES.find((d) => d.id === hostId)?.name ?? "workstation";
      const provider = params?.provider as ManagedAccountProvider;
      const accountId = String(params?.accountId ?? "");
      const list = getMockRegisteredAccounts(hostId, hostName);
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
        if (item.provider === provider) {
          item.isActive = item.id === target.id;
        }
      }
      target.lastSeenAt = Date.now();
      return {
        ok: true,
        provider,
        previousAccountId: prev?.id,
        activeAccountId: target.id,
        rolledBack: false,
        accounts: list.filter((a) => a.provider === provider).map((a) => ({ ...a })),
      };
    }
    if (method === "accounts.remove") {
      const hostId = to || "dev-mac";
      const hostName = DEMO_DEVICES.find((d) => d.id === hostId)?.name ?? "workstation";
      const provider = params?.provider as ManagedAccountProvider;
      const accountId = String(params?.accountId ?? "");
      const list = getMockRegisteredAccounts(hostId, hostName);
      const idx = list.findIndex((a) => a.provider === provider && a.id === accountId);
      if (idx < 0) {
        return {
          ok: false,
          error: "未找到指定的本地已登记账号",
          accounts: list.filter((a) => a.provider === provider).map((a) => ({ ...a })),
        };
      }
      if (list[idx]!.isActive && params?.allowActive !== true) {
        return {
          ok: false,
          error: "当前活跃账号需显式确认后才可移除登记",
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
    if (method === "host.usage") {
      const ts = Date.now();
      const DAY_MS = 86_400_000;
      const win: HostUsageWindow =
        params?.window === "24h" || params?.window === "7d" || params?.window === "30d" ? params.window : "7d";
      const scale = win === "24h" ? 0.22 : win === "30d" ? 3.4 : 1;
      const hostId = to === "dev-linux" ? "dev-linux" : "dev-mac";
      const hostName = to === "dev-linux" ? "buildbox" : "MacBook";
      const mult = to === "dev-linux" ? 0.45 : 1;
      const mk = (key: string, label: string, cost: number, sessions: number, input: number, output: number): UsageRow => ({
        key,
        label,
        sessions: Math.max(1, Math.round(sessions * scale * mult)),
        steps: Math.max(2, Math.round(sessions * 14 * scale * mult)),
        prompts: Math.max(1, Math.round(sessions * 4 * scale * mult)),
        input: Math.round(input * scale * mult),
        output: Math.round(output * scale * mult),
        cacheRead: Math.round(input * 4.2 * scale * mult),
        cacheWrite: Math.round(input * 0.25 * scale * mult),
        costUsd: Number((cost * scale * mult).toFixed(2)),
      });
      const byProject: UsageRow[] = [
        mk("/workspace/pocket-app", "pocket-app", 18.4, 24, 920_000, 145_000),
        mk("/workspace/relay-core", "relay-core", 11.2, 14, 580_000, 92_000),
        mk("/workspace/mobile-ui", "mobile-ui", 7.6, 11, 410_000, 64_000),
        mk("/workspace/design-kit", "design-kit", 4.1, 6, 210_000, 38_000),
        mk("/workspace/docs-portal", "docs-portal", 1.9, 4, 105_000, 19_000),
      ];
      const byHarness: UsageRow[] = [
        mk("claude", "claude", 19.6, 26, 980_000, 152_000),
        mk("codex", "codex", 13.4, 18, 690_000, 114_000),
        mk("dsh", "dsh", 6.2, 9, 340_000, 58_000),
        mk("antigravity", "antigravity", 4.0, 6, 215_000, 34_000),
      ];
      const byModel: UsageRow[] = [
        mk("claude-opus-4-6", "claude-opus-4-6", 19.6, 26, 980_000, 152_000),
        mk("gpt-5.4-codex", "gpt-5.4-codex", 13.4, 18, 690_000, 114_000),
        mk("deepseek-reasoner", "deepseek-reasoner", 6.2, 9, 340_000, 58_000),
        mk("gemini-2.5-pro", "gemini-2.5-pro", 4.0, 6, 215_000, 34_000),
      ];
      const dayCount = win === "24h" ? 7 : win === "7d" ? 14 : 28;
      const pattern = [0.4, 0.9, 1.3, 0.6, 1.8, 0.2, 1.1, 2.2, 1.5, 0.8, 0.3, 1.9, 2.6, 1.4];
      const byDay: UsageRow[] = Array.from({ length: dayCount }, (_, i) => {
        const d = new Date(ts - (dayCount - 1 - i) * DAY_MS);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        const weight = pattern[i % pattern.length]!;
        return mk(key, key, 2.4 * weight, 4 * weight, 160_000 * weight, 26_000 * weight);
      });
      const total = byProject.reduce<UsageRow>(
        (acc, r) => ({
          key: "total",
          label: "total",
          sessions: acc.sessions + r.sessions,
          steps: acc.steps + r.steps,
          prompts: acc.prompts + r.prompts,
          input: acc.input + r.input,
          output: acc.output + r.output,
          cacheRead: acc.cacheRead + r.cacheRead,
          cacheWrite: acc.cacheWrite + r.cacheWrite,
          costUsd: Number((acc.costUsd + r.costUsd).toFixed(2)),
        }),
        { key: "total", label: "total", sessions: 0, steps: 0, prompts: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
      );
      return {
        window: win,
        since: ts - (win === "24h" ? DAY_MS : win === "7d" ? 7 * DAY_MS : 30 * DAY_MS),
        fetchedAt: ts,
        available: true,
        hostId,
        hostName,
        total,
        byHarness,
        byProject,
        byModel,
        byDay,
      } satisfies HostUsageResult;
    }
    if (method === "agent.models") {
      const a = DEMO_AGENTS.find((x) => x.key === params.agent);
      const harness = a?.harness ?? "claude-code";
      const hNorm = normalizeSwitchHarness(harness);
      const isOmp = hNorm === "omp";
      const cur = a?.model ?? (isOmp ? "demo/mimo-v2.6-pro" : hNorm === "antigravity" ? "gemini-4-neon-high" : "claude-opus-5-5");
      const pool = buildDemoModelsPool(harness);
      const matched = findModelOptionForModel(pool, cur, { harness, modelRoles: isOmp ? demoOmpModelRoles : undefined });
      const curEntry: AgentModelOption = matched
        ? { ...matched, id: matched.effortModelMap ? matched.id : cur, source: "current" }
        : demoModelOpt(harness, cur, cur, "custom", 200_000, "current");
      const models = [curEntry, ...pool.filter((x) => x.id !== curEntry.id)];
      const thinkingLevels = resolveThinkingLevelsForModel(
        {
          harness,
          models,
          currentModel: cur,
          modelRoles: isOmp ? demoOmpModelRoles : undefined,
        },
        cur,
      );
      const currentThinking =
        thinkingLevels.length > 0
          ? clampThinkingLevel(
              thinkingLevels,
              demoThinkingByAgent.get(a?.key ?? "") ?? extractModelExplicitEffort(cur) ?? (isOmp ? "xhigh" : "high"),
              cur,
            )
          : undefined;
      return {
        harness,
        currentModel: cur,
        ...(currentThinking ? { currentThinking } : {}),
        thinkingLevels,
        canSwitchThinking: !a?.isShell && thinkingLevels.length > 0,
        canSwitch: !a?.isShell,
        ...(isOmp ? { modelRoles: { ...demoOmpModelRoles } } : {}),
        ...(a?.isShell ? { reason: "普通终端不支持切换模型" } : {}),
        models,
      };
    }
    if (method === "agent.setModel") {
      const a = DEMO_AGENTS.find((x) => x.key === params.agent);
        if (params.target && (!a || !matchesSwitchTarget(params.target, a))) throw new Error("会话已更换");
      const harness = a?.harness ?? "claude-code";
      const cleanModel = typeof params.modelId === "string" ? params.modelId.trim() : undefined;
      const cleanThinking = typeof params.thinkingLevel === "string" ? params.thinkingLevel.trim().toLowerCase() : undefined;
      if (typeof params.roleSlot === "string" && cleanModel) {
        const selector = cleanThinking ? `${stripModelEffortSuffix(cleanModel)}:${cleanThinking}` : cleanModel;
        demoOmpModelRoles[params.roleSlot] = selector;
        return {
          ok: true as const,
          modelRoles: { ...demoOmpModelRoles },
          note: `已更新 OMP 角色 ${params.roleSlot} -> ${selector}`,
        };
      }
      const pool = buildDemoModelsPool(harness);
      let resolvedModel = cleanModel?.startsWith("@")
        ? demoOmpModelRoles[cleanModel.slice(1).toLowerCase()] ?? cleanModel
        : cleanModel;
      if (!resolvedModel && cleanThinking && a?.model) {
        const matched = findModelOptionForModel(pool, a.model, { harness });
        const mapped = matched?.effortModelMap?.[cleanThinking as AgentThinkingLevel];
        if (mapped) resolvedModel = mapped;
      }
      const nextModelForInfer = resolvedModel ?? a?.model;
      const matchedOpt = findModelOptionForModel(pool, nextModelForInfer, { harness });
      const levels = resolveThinkingLevelsForModel(
        {
          harness,
          models: pool,
          currentModel: nextModelForInfer,
        },
        nextModelForInfer,
      );
      if (cleanThinking === "persistent" && !levels.includes(cleanThinking)) throw new Error("该模型不支持持续模式");
      const codex = normalizeSwitchHarness(harness) === "codex";
      const clampedThinking =
        levels.length > 0
          ? clampThinkingLevel(
              levels,
              cleanThinking ?? extractModelExplicitEffort(resolvedModel) ?? (codex && resolvedModel ? "high" : demoThinkingByAgent.get(a?.key ?? "")),
              nextModelForInfer,
            )
          : undefined;
      const storedModel = resolvedModel ? stripModelEffortSuffix(resolvedModel) : undefined;
      if (a && resolvedModel) a.model = matchedOpt?.effortModelMap ? resolvedModel : storedModel ?? resolvedModel;
      if (a) {
        if (clampedThinking) demoThinkingByAgent.set(a.key, clampedThinking);
        else demoThinkingByAgent.delete(a.key);
      }
      return {
        ok: true as const,
        application: "observed" as const,
        currentModel: resolvedModel ?? a?.model,
        ...(clampedThinking ? { currentThinking: clampedThinking } : {}),
      };
    }
    if (method === "agent.btw") {
      const a = DEMO_AGENTS.find((x) => x.key === params.agent);
      const q = typeof params.question === "string" ? params.question.trim() : "";
      return {
        answer: `（演示旁路 \`/btw\`）已只读查看 **${a?.title || a?.harness || "Agent"}** 最近上下文，不会向主终端输入。\n\n- 提问：${q}\n- 主会话状态：\`${a?.status ?? "idle"}\``,
        model: a?.model ?? "demo-sidechannel",
        durationMs: 42,
      };
    }
    if (method === "space.delete") {
      const entry = demoHerdrDocs[to];
      const reqId = typeof params?.spaceId === "string" ? params.spaceId : "";
      const reqName = typeof params?.spaceName === "string" ? params.spaceName : "";
      let closedTerminals = 0;
      if (entry) {
        const sp = entry.value.spaces.find((s) => (reqId ? s.id === reqId : s.name === reqName));
        if (sp) {
          entry.value.spaces = entry.value.spaces.filter((s) => s.id !== sp.id);
          entry.version += 1;
          const spName = sp.name;
          for (let i = DEMO_AGENTS.length - 1; i >= 0; i -= 1) {
            const ag = DEMO_AGENTS[i]!;
            const agSp = ag.where?.split(" / ")[0]?.trim() ?? "";
            if (ag.deviceId === to && agSp === spName) {
              DEMO_AGENTS.splice(i, 1);
              delete DEMO_EVENTS[ag.key];
              delete DEMO_TERMINALS[ag.key];
              closedTerminals += 1;
            }
          }
          mockApi.connect();
        }
      }
      return { ok: true as const, closedTerminals };
    }
    if (method === "git.status") {
      const root = (typeof params.cwd === "string" && params.cwd.trim()) || "~/work/demo-app";
      return {
        isRepo: true,
        root,
        branch: "feat/oauth-guard",
        upstream: "origin/feat/oauth-guard",
        ahead: 1,
        behind: 0,
        branches: ["feat/oauth-guard", "main", "release/0.2"],
        staged: [
          { path: "src/auth/state.ts", status: "A", staged: true, additions: 28, deletions: 0 },
        ],
        unstaged: [
          { path: "src/auth/callback.ts", status: "M", staged: false, additions: 14, deletions: 3 },
          { path: "README.md", status: "M", staged: false, additions: 4, deletions: 1 },
          { path: "notes/todo.md", status: "?", staged: false },
        ],
        repos: [
          { root: "~/work/demo-app", name: "demo-app", branch: "feat/oauth-guard", upstream: "origin/feat/oauth-guard", ahead: 1, behind: 0, dirtyCount: 4 },
          { root: "~/repos/sample-cli", name: "sample-cli", branch: "main", upstream: "origin/main", ahead: 0, behind: 1, dirtyCount: 0 },
        ],
      };
    }
    if (method === "git.diff") {
      return {
        path: params.path ?? "src/auth/callback.ts",
        staged: Boolean(params.staged),
        patch: [
          `diff --git a/${params.path} b/${params.path}`,
          `--- a/${params.path}`,
          `+++ b/${params.path}`,
          "@@ -12,6 +12,11 @@ export async function verifyOAuthCallback(req: Request) {",
          "   const state = req.searchParams.get('state');",
          "-  if (!state) throw new Error('missing state');",
          "+  if (!state || !isValidPkceState(state)) {",
          "+    throw new AuthError('invalid_state', 401);",
          "+  }",
          "+  await consumeStateToken(state);",
          "   return exchangeCode(req);",
          " }",
        ].join("\n"),
        additions: 4,
        deletions: 1,
      };
    }
    if (method === "git.log") {
      return {
        commits: [
          { hash: "a1b2c3d4e5f6", shortHash: "a1b2c3d", subject: "feat(auth): enforce PKCE state signature", author: "crosery", dateMs: now - 18 * min, refs: "HEAD -> feat/oauth-guard" },
          { hash: "9876543210fe", shortHash: "9876543", subject: "fix(relay): tighten socket pong timeout", author: "crosery", dateMs: now - 140 * min, refs: "main" },
        ],
      };
    }
    if (method === "git.stage" || method === "git.unstage" || method === "git.discard") {
      return { ok: true };
    }
    if (method === "git.commit") {
      return { hash: "f9e8d7c", subject: String(params.message ?? "").split("\n")[0] || "demo commit" };
    }
    if (method === "git.checkout") {
      return { branch: String(params.branch ?? "main") };
    }
    if (method === "git.pull") {
      return { summary: "Already up to date." };
    }
    if (method === "git.push") {
      return { summary: "Everything up-to-date." };
    }
    if (method === "terminal.put") {
      return { paths: (params.files ?? []).map((f: any, i: number) => `/tmp/mock-${i}-${f.name}`) };
    }
    if (method === "terminal.putBegin") {
      return { uploadId: `mock-up-${Date.now()}`, chunkBytes: 2 * 1024 * 1024 };
    }
    if (method === "terminal.putChunk") {
      return { receivedBytes: (Number(params.index ?? 0) + 1) * 1024 };
    }
    if (method === "terminal.putFinish") {
      return { path: `/tmp/mock-large-${String(params.uploadId ?? "file")}.mp4` };
    }
    if (method === "terminal.putAbort") {
      return { ok: true };
    }
    if (method === "webrtc.offer" || method === "direct.udp_punch") {
      throw new Error("演示模式不支持 WebRTC 直连");
    }
    if (method === "workspace.preTrust") {
      return { ok: true };
    }
    if (method === "agent.operatorMessage") {
      const a = DEMO_AGENTS.find(x => x.key === params.target.agent);
      if (!a || !livePeer(params.target, {[a.deviceId]:[a]})) throw Error("目标会话已变化");
      await mockApi.call(a.deviceId, "terminal.send", {agent:a.key,text:params.text});
      return {ok:true,delivery:"submitted"};
    }
    if (method === "terminal.send") {
      const textStr = String(params.text ?? "");
      const modelMatch = /^\/model\s+(\S+)/i.exec(textStr.trim());
      if (modelMatch) {
        const targetAgent = DEMO_AGENTS.find((x) => x.key === params.agent);
        if (targetAgent) {
          targetAgent.model = modelMatch[1];
          mockApi.connect();
        }
      }
      const hostTs = Date.now();
      const targetAgent = DEMO_AGENTS.find((x) => x.key === params.agent);
      const prev = DEMO_EVENTS[params.agent] ?? [];
      const tailEvent = prev[prev.length - 1];
      const tailPos = tailEvent ? parseConvPos(tailEvent.pos) : null;
      const nextPos = tailPos !== null ? tailPos + 1 : prev.length + 1;
      DEMO_EVENTS[params.agent] = [
        ...prev,
        { id: `u-${hostTs}`, session: params.agent, ts: hostTs, pos: String(nextPos), kind: "user_message", text: textStr },
        {
          id: `a-${hostTs + 1}`,
          session: params.agent,
          ts: hostTs + 1,
          pos: String(nextPos + 1),
          kind: "assistant_message",
          text: modelMatch ? `（演示模式已切换模型为 \`${modelMatch[1]}\`）` : `（演示模式已收到：${textStr}）`,
        },
      ];
      const term = DEMO_TERMINALS[params.agent] ?? [];
      DEMO_TERMINALS[params.agent] = [...term, `> ${textStr}`, "\x1b[32m✓ 演示指令已送达\x1b[0m"];
      emitMockTermRaw(String(params.agent), `\r\n\x1b[1;34m>\x1b[0m ${textStr}\r\n\x1b[32m✓ 演示指令已送达\x1b[0m\r\n\x1b[1;34m>\x1b[0m `);
      return {
        ok: true,
        hostTs,
        ...(targetAgent?.sessionKey ? { sessionKey: targetAgent.sessionKey } : {}),
        ...(tailEvent?.id ? { baselineEventId: tailEvent.id } : {}),
        ...(tailPos !== null ? { baselinePos: tailPos } : {}),
      };
    }
    if (method === "terminal.keys") {
      const index = DEMO_AGENTS.findIndex(a => a.key === params.agent);
      const agent = DEMO_AGENTS[index];
      const prompt = agent?.interaction;
      if (agent && agent.status === "blocked" && prompt?.kind === "question" && prompt.choices?.length) {
        const { choices, answer } = demoChoice(prompt.choices, params.keys ?? []);
        const events = DEMO_EVENTS[agent.key] ?? [];
        const ask = events.at(-1);
        if (answer && ask?.kind === "tool_call" && ask.name === "ask_question") {
          const ts = Date.now();
          const text = `演示已选择 · ${answer.replace(/\s*\(Recommended\)$/, "")}`;
          const response: ConvEvent[] = [
            { id: `${ask.id}-result`, session: ask.session, ts, kind: "tool_result", name: ask.name, call_id: ask.call_id, output: text, is_error: false },
            { id: `${ask.id}-done`, session: ask.session, ts, kind: "assistant_message", text },
          ];
          DEMO_EVENTS[agent.key] = [...events, ...response];
          demoSessions.publish(agent.key, response);
          DEMO_TERMINALS[agent.key] = [text];
          emitMockTermRaw(agent.key, `\r\n${text}\r\n`);
          DEMO_AGENTS[index] = { ...agent, status: "done", statusSince: ts, updatedAt: ts, statusNote: text, statusKind: undefined, interaction: undefined };
        } else {
          DEMO_AGENTS[index] = { ...agent, interaction: { ...prompt, choices } };
        }
        mockApi.connect();
        return { ok: true };
      }
      const term = DEMO_TERMINALS[params.agent] ?? [];
      DEMO_TERMINALS[params.agent] = [...term, `\x1b[90m[key: ${(params.keys ?? []).join(" + ")}]\x1b[0m`];
      return { ok: true };
    }
    if (method === "terminal.input") {
      if (params?.agent && typeof params?.data === "string") {
        emitMockTermRaw(String(params.agent), String(params.data));
      }
      return { ok: true };
    }
    if (method === "terminal.kill") {
      const key = String(params?.agent ?? "");
      const idx = DEMO_AGENTS.findIndex((x) => x.key === key || x.localId === key);
      if (idx >= 0) {
        const [removed] = DEMO_AGENTS.splice(idx, 1);
        if (removed) {
          delete DEMO_EVENTS[removed.key];
          delete DEMO_TERMINALS[removed.key];
          const docEntry = demoHerdrDocs[removed.deviceId];
          if (docEntry && removed.localId) {
            const prune = (n: any): any => {
              if (!n) return null;
              if (n.type === "block") return n.content?.terminal === removed.localId ? null : n;
              if (Array.isArray(n.children)) {
                const kids = n.children.map(prune).filter(Boolean);
                if (!kids.length) return null;
                if (kids.length === 1) return kids[0];
                return { ...n, children: kids };
              }
              return n;
            };
            for (const sp of docEntry.value.spaces) {
              sp.tabs = sp.tabs
                .map((t) => ({ ...t, root: prune(t.root) }))
                .filter((t) => Boolean(t.root)) as any;
            }
            docEntry.version += 1;
          }
        }
        mockApi.connect();
      } else {
        liveStore.set((prev) => {
          const nextAgents: Record<string, Agent[]> = {};
          let changed = false;
          for (const [devId, list] of Object.entries(prev.agents)) {
            const filtered = list.filter((a) => a.key !== key && a.localId !== key);
            if (filtered.length !== list.length) changed = true;
            nextAgents[devId] = filtered;
          }
          return changed ? { ...prev, agents: nextAgents, rev: prev.rev + 1 } : prev;
        });
      }
      return { ok: true };
    }
    if (method === "agent.create") {
      const id = `t${++mockTermSeq}`;
      const newTabId = `tb${++mockTermSeq}`;
      const newPaneId = `p${++mockPaneSeq}`;
      const key = `${to}/hc:${id}`;
      const isShell = params.launcher === "shell";
      const docEntry = (demoHerdrDocs[to] ??= { value: { spaces: [] }, version: 1 });
      let targetSpace =
        (params.space ? docEntry.value.spaces.find((sp) => sp.id === params.space) : undefined) ??
        (params.spaceName ? docEntry.value.spaces.find((sp) => sp.name === params.spaceName) : undefined);
      if (!targetSpace) {
        const spId = params.space || `sp-${++mockTermSeq}`;
        const rawFolder = params.folder || "~/work/demo-app";
        const spFolder = params.worktreeBranch
          ? `~/work/.herdr-worktrees/${rawFolder.split("/").filter(Boolean).pop() || "repo"}-${String(params.worktreeBranch).replace(/[^a-zA-Z0-9._-]+/g, "-")}`
          : rawFolder;
        const spName = params.spaceName || spFolder.split("/").filter(Boolean).pop() || "workspace";
        targetSpace = { id: spId, name: spName, folder: spFolder, tabs: [] };
        docEntry.value.spaces.push(targetSpace);
      }
      targetSpace.tabs.push({
        id: newTabId,
        name: params.tabName || "",
        root: { id: newPaneId, type: "block", content: { terminal: id } },
      });
      docEntry.version += 1;

      const resolvedCwd = targetSpace.folder || params.folder || "~/work/demo-app";
      const tabLabel = params.tabName || `${targetSpace.tabs.length}`;
      const ag: Agent = {
        key,
        deviceId: to,
        source: "hc",
        localId: id,
        harness: isShell ? "zsh" : params.launcher || "claude-code",
        title: params.task || params.tabName || (isShell ? "终端" : "新建 Agent"),
        where: `${targetSpace.name} / ${tabLabel}`,
        cwd: resolvedCwd,
        status: isShell ? "idle" : "working",
        statusSince: Date.now(),
        isShell,
        sessionKey: isShell ? undefined : `demo:${id}`,
        updatedAt: Date.now(),
      };
      DEMO_AGENTS.unshift(ag);
      DEMO_EVENTS[key] = !isShell && params.task ? [{ id: `u-${Date.now()}`, session: ag.sessionKey!, ts: Date.now(), kind: "user_message", text: params.task }] : [];
      DEMO_TERMINALS[key] = [`${ag.harness} · ${ag.cwd}`, params.task ? `$ ${params.task}` : "$ ready"];
      mockApi.connect();
      return { agent: key, space: targetSpace.id, tab: newTabId, terminal: id, task: "started", folder: resolvedCwd };
    }
    if (method === "agent.seen") {
      const reqKey = String(params?.agent ?? "");
      let changed = false;
      for (const a of DEMO_AGENTS) {
        if ((a.key === reqKey || a.localId === reqKey) && a.status === "done") {
          a.status = "idle";
          a.updatedAt = Date.now();
          changed = true;
        }
      }
      if (changed) mockApi.connect();
      return { ok: true };
    }
    if (method === "tools.check") {
      const checked = demoToolUpdates.check(to, DEMO_DEVICES.find((d) => d.id === to)?.version ?? "0.2.25");
      if (demoAutoInstallByHost.has(to) && checked.tools.guard) {
        checked.tools.guard = { ...checked.tools.guard, autoInstall: demoAutoInstallByHost.get(to)! };
      }
      return checked;
    }
    if (method === "tools.setAutoUpdate") {
      const autoInstall = Boolean(params?.autoInstall);
      demoAutoInstallByHost.set(to, autoInstall);
      const tools = demoToolUpdates.inventory(to);
      if (tools.guard) {
        tools.guard = { ...tools.guard, autoInstall };
      }
      return {
        ok: true as const,
        autoInstall,
        autoCheck: true,
        triggered: false,
        tools,
      };
    }
    if (method === "tools.update") {
      const index = DEMO_DEVICES.findIndex((d) => d.id === to);
      const device = DEMO_DEVICES[index];
      const { snapshot, version } = demoToolUpdates.update(to, device?.version ?? "0.2.25", params);
      if (device && device.version !== version) {
        DEMO_DEVICES[index] = { ...device, version };
        mockApi.connect();
      }
      return snapshot;
    }
    if (method === "tools.updateStatus") return demoToolUpdates.status(to, params);
    if (method === "files.readChunk") {
      const hit = demoFindFile(String(params?.path ?? ""));
      if (!hit || hit.kind !== "file") throw new Error("没有这个文件");
      if (hit.private) throw new Error("禁止读取可能包含密钥的私有文件");
      const text = hit.body ?? "";
      const encoded = new TextEncoder().encode(text);
      const offset = Math.max(0, Math.min(encoded.length, Number(params?.offset ?? 0) || 0));
      const length = Math.max(1, Number(params?.length ?? 65536) || 65536);
      const slice = encoded.subarray(offset, Math.min(encoded.length, offset + length));
      const fullPath = hit.dir ? `${hit.dir}/${hit.name}` : hit.name;
      return {
        path: fullPath,
        size: encoded.length,
        mtime: now - 30 * min,
        offset,
        bytes: slice.length,
        eof: offset + slice.length >= encoded.length,
        mime: hit.name.endsWith(".svg") ? "image/svg+xml" : hit.name.endsWith(".html") ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
        base64: demoBytesToBase64(slice),
      };
    }
    if (method === "portal.list") {
      const agentFilter = typeof params?.agent === "string" ? params.agent : undefined;
      const items = demoPortals
        .filter((p) => p.hostId === to && (!agentFilter || p.agentKey === agentFilter))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      return {
        items,
        ...(params?.includeWindows ? { windows: demoWindowsForHost(to) } : {}),
        capabilities: demoCapabilities(to),
      };
    }
    if (method === "portal.open") {
      const kind = (params?.kind as PortalKind) || "browser";
      const target = typeof params?.target === "string" ? params.target.trim() : undefined;
      const url = typeof params?.url === "string" ? params.url.trim() : kind === "browser" ? target || "http://127.0.0.1:8787/auth" : undefined;
      const windowId = kind === "window" ? String(params?.windowId || "screen:0") : undefined;
      const id = `ptl-demo-${++demoPortalSeq}`;
      const hitFile = target ? demoFindFile(target) : undefined;
      const resolvedPath = hitFile ? (hitFile.dir ? `${hitFile.dir}/${hitFile.name}` : hitFile.name) : target;
      const ts = Date.now();
      const item: PortalItem = {
        id,
        hostId: to,
        ...(typeof params?.agent === "string" ? { agentKey: params.agent } : {}),
        kind,
        title:
          (typeof params?.title === "string" && params.title.trim()) ||
          (kind === "browser"
            ? url || "远程浏览器"
            : kind === "window"
              ? demoWindowsForHost(to).find((w) => w.id === windowId)?.title || "远程桌面窗口"
              : resolvedPath?.split("/").pop() || "跨端回传"),
        subtitle: kind === "browser" ? url : resolvedPath,
        ...(resolvedPath ? { targetPath: resolvedPath } : {}),
        ...(kind === "reveal"
          ? {
              parentDir: hitFile ? hitFile.dir || "docs" : "docs",
              highlightName: hitFile?.name || resolvedPath?.split("/").pop(),
            }
          : {}),
        ...(url ? { url } : {}),
        ...(windowId ? { windowId } : {}),
        ...(kind === "html" ? { mime: "text/html" } : {}),
        canInteract: kind === "browser" || kind === "window",
        transportHint: "p2p",
        width: 960,
        height: 600,
        createdAt: ts,
        updatedAt: ts,
      };
      demoPortals.unshift(item);
      emitMockPortalEvent("opened", item);
      let ticket: PortalFileTicket | undefined;
      if (kind === "file" || kind === "html" || kind === "reveal") {
        ticket = {
          token: `demo-tok-${id}`,
          entryPath: hitFile?.name || "README.md",
          port: null,
          addrs: [],
          expiresAt: ts + 30 * 60_000,
          mime: kind === "html" ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
          size: hitFile?.size ?? 256,
          isDir: false,
        };
      }
      return { item, ...(ticket ? { ticket } : {}) };
    }
    if (method === "portal.close") {
      const idx = demoPortals.findIndex((p) => p.id === params?.portalId);
      if (idx >= 0) {
        const [removed] = demoPortals.splice(idx, 1);
        if (removed) emitMockPortalEvent("closed", removed);
      }
      return { ok: true };
    }
    if (method === "portal.frame") {
      const item = demoPortals.find((p) => p.id === params?.portalId) ?? null;
      if (!item || (item.kind !== "browser" && item.kind !== "window")) {
        return { frame: null, item };
      }
      const rendered = renderDemoFramePngBase64(item);
      const frame: PortalFramePayload = {
        portalId: item.id,
        seq: demoFrameSeq++,
        mime: "image/png",
        data: rendered.data,
        width: rendered.width,
        height: rendered.height,
        cursorX: rendered.cursorX,
        cursorY: rendered.cursorY,
        cursorVisible: rendered.cursorVisible,
        captureMs: 6,
        ...(item.url ? { url: item.url } : {}),
        title: item.title,
        canGoBack: item.kind === "browser",
        canGoForward: false,
        at: Date.now(),
      };
      return { frame, item };
    }
    if (method === "portal.input") {
      const item = demoPortals.find((p) => p.id === params?.portalId);
      if (!item) throw new Error("回传窗口不存在或已关闭");
      const input = params?.input as PortalInputAction | undefined;
      const meta = demoPortalMeta(item.id);
      if (input?.type === "navigate") {
        if (input.action === "goto" && input.url) {
          item.url = input.url;
          item.subtitle = input.url;
          item.updatedAt = Date.now();
          emitMockPortalEvent("updated", item);
        }
        meta.lastAction = `nav:${input.action}`;
        emitMockPortalFrame(item);
      } else if (input?.type === "pointer") {
        meta.nx = Math.max(0, Math.min(1, input.nx));
        meta.ny = Math.max(0, Math.min(1, input.ny));
        meta.lastAction = `${input.action}:${input.button ?? "left"}`;
        emitMockPortalFrame(item);
      } else if (input?.type === "wheel") {
        if (typeof input.nx === "number" && typeof input.ny === "number") {
          meta.nx = Math.max(0, Math.min(1, input.nx));
          meta.ny = Math.max(0, Math.min(1, input.ny));
        }
        meta.lastAction = `wheel(${Math.round(input.deltaX ?? 0)},${Math.round(input.deltaY ?? 0)})`;
        emitMockPortalFrame(item);
      } else if (input?.type === "key") {
        meta.lastAction = `key:${input.modifiers?.length ? `${input.modifiers.join("+")}+` : ""}${input.key}`;
        emitMockPortalFrame(item);
      } else if (input?.type === "text") {
        meta.lastAction = `text:${String(input.text ?? "").slice(0, 14)}`;
        emitMockPortalFrame(item);
      } else if (input?.type === "viewport") {
        const w = Math.max(320, Math.min(2560, Math.round(input.width || 1280)));
        const h = Math.max(240, Math.min(2000, Math.round(input.height || 820)));
        item.width = w;
        item.height = h;
        meta.lastAction = `viewport:${w}x${h}`;
        emitMockPortalFrame(item);
      } else if (input?.type === "config") {
        if (typeof input.fps === "number") meta.fps = Math.max(0, Math.min(60, input.fps));
        if (typeof input.maxWidth === "number") meta.maxWidth = Math.max(480, Math.min(3840, input.maxWidth));
        if (typeof input.quality === "number") meta.quality = Math.max(20, Math.min(100, input.quality));
        if (typeof input.showCursor === "boolean") meta.showCursor = input.showCursor;
        meta.lastAction = `config:${meta.maxWidth}p/${meta.fps}fps`;
        emitMockPortalFrame(item);
      } else if (input?.type === "clipboard") {
        if (input.action === "set") {
          mockClipboardText = String(input.text ?? "");
          meta.lastAction = "clipboard:set";
          emitMockPortalFrame(item);
          return { ok: true, clipboardText: mockClipboardText, ...(item.url ? { url: item.url } : {}), title: item.title };
        }
        meta.lastAction = "clipboard:get";
        emitMockPortalFrame(item);
        return { ok: true, clipboardText: mockClipboardText, ...(item.url ? { url: item.url } : {}), title: item.title };
      } else if (input?.type === "promptPermission") {
        meta.lastAction = `perm:${input.kind}`;
        emitMockPortalFrame(item);
      }
      return { ok: true, ...(item.url ? { url: item.url } : {}), title: item.title };
    }
    if (method === "portal.fileTicket") {
      const hit = demoFindFile(String(params?.path ?? ""));
      return {
        token: `demo-tok-${Date.now().toString(36)}`,
        entryPath: hit?.name || String(params?.path ?? "README.md"),
        port: null,
        addrs: [],
        expiresAt: Date.now() + 30 * 60_000,
        mime: hit?.name.endsWith(".html") ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
        size: hit?.size ?? 256,
        isDir: hit?.kind === "dir",
      } satisfies PortalFileTicket;
    }
    if (method === "portal.dirList") {
      const item = params?.portalId ? demoPortals.find((p) => p.id === params.portalId) : undefined;
      return demoPortalDirList(String(params?.path ?? item?.parentDir ?? ""), item?.highlightName);
    }
    if (method === "portal.bundleHtml") {
      const hit = demoFindFile(String(params?.path ?? ""));
      const html =
        hit?.body ??
        "<!doctype html><html><body style='font-family:system-ui;padding:20px'><h2>Demo HTML Portal</h2><p>Inline cross-device HTML bundle preview.</p></body></html>";
      return { html, title: hit?.name || "index.html" };
    }
    if (method === "portal.observeCommand") {
      return { ok: true };
    }
    if (method === "portal.egoSpaces") {
      return {
        available: true,
        spaces: [
          {
            spaceId: 12,
            spaceName: "登录回调回归验证",
            ownership: "agent",
            phase: "working",
            pageLabel: "p1",
            activeTabTitle: "Demo App · Auth Callback",
            tabCount: 2,
            lastAction: "检查重定向参数并截图核验",
          },
          {
            spaceId: 15,
            spaceName: "文档站巡检",
            ownership: "agentDelegatedToUser",
            phase: "handoff",
            pageLabel: "p2",
            activeTabTitle: "SSO 登录确认",
            tabCount: 1,
            lastAction: "等待用户完成扫码登录",
          },
        ],
      };
    }
    if (method === "agent.runtime") return DEMO_AGENTS.find((a) => a.key === params?.agent)?.runtime ?? { processes: [] };
    if (method === "agent.process.detail") {
      const ag = DEMO_AGENTS.find((a) => a.key === params?.agent);
      const procs = ag?.runtime?.processes ?? [];
      const pid = Number(params?.pid ?? 0);
      const proc = procs.find((p) => p.pid === pid) ?? procs[0];
      return {
        pid: proc?.pid ?? pid,
        ppid: proc?.ppid ?? 1,
        name: proc?.name ?? "node",
        command: proc?.command ?? "node --watch",
        cwd: ag?.cwd ?? "~/work/demo-app",
        state: proc?.state ?? "S",
        elapsedSec: proc?.elapsedSec ?? 120,
        cpuPct: proc?.cpuPct ?? 1.8,
        rssKb: proc?.rssKb ?? 98_304,
        alive: true,
        ports: proc?.ports ?? [],
        children: procs.filter((p) => p.ppid === (proc?.pid ?? pid)),
        output: `$ ${proc?.command ?? "node --watch"}\n\n[ready] Process PID ${proc?.pid ?? pid} healthy · listening and processing requests\n[info] 0 errors · memory steady`,
        outputSource: "演示进程输出 · stdout",
        outputTruncated: false,
        capturedAt: Date.now(),
      };
    }
    if (method === "palette.search") {
      const q = String(params?.q ?? "").trim().toLowerCase();
      if (!q) return { contentHits: [], fileHits: [], engine: "fd+fzf+rg", tookMs: 4 };
      const demoFiles = [
        { agentKey: "dev-mac/hc:t1", root: "~/work/demo-app", relPath: "src/auth/oauthCallback.ts", name: "oauthCallback.ts" },
        { agentKey: "dev-mac/hc:t1", root: "~/work/demo-app", relPath: "src/auth/sessionGuard.ts", name: "sessionGuard.ts" },
        { agentKey: "dev-mac/hc:t2", root: "~/work/demo-app", relPath: "tests/integration/authCallback.test.ts", name: "authCallback.test.ts" },
      ];
      const demoContent = [
        { sessionKey: "claude:demo-1", agentKey: "dev-mac/hc:t1", harness: "claude-code", title: "重构登录回调与权限校验", cwd: "~/work/demo-app", eventId: "d1", eventKind: "assistant_message", snippet: "已完成 OAuth 登录回调签名校验，正在灰度验证新回调并保留旧路由", ts: now - 30_000, score: 180, source: "live_rg" as const },
        { sessionKey: "codex:demo-2", agentKey: "dev-mac/hc:t2", harness: "codex", title: "补充集成测试与 CI 检查", cwd: "~/work/demo-app", eventId: "d2", eventKind: "user_message", snippet: "请把登录回调和权限边界用例补齐到集成测试套件里", ts: now - 90_000, score: 150, source: "uniflo" as const },
      ];
      return {
        contentHits: demoContent.filter((c) => `${c.title} ${c.snippet}`.toLowerCase().includes(q)),
        fileHits: demoFiles
          .filter((f) => f.relPath.toLowerCase().includes(q))
          .map((f, idx) => ({ ...f, score: 500 - idx * 20, engine: "fd+fzf" as const })),
        engine: "fd+fzf+rg",
        tookMs: 9,
      };
    }
    if (method === "agent.ports") {
      const a = DEMO_AGENTS.find((x) => x.key === params?.agent);
      if (!a) return { ports: [] };
      if (params?.action === "stop" && typeof params?.port === "number") {
        a.listeningPorts = (a.listeningPorts ?? []).filter((p) => p.port !== params.port);
        mockApi.connect();
      }
      return { ports: a.listeningPorts ?? [] };
    }
    if (method === "spaces.sync") {
      const syncAgents = params?.mode !== "spaces_only" && params?.syncAgents !== false;
      return {
        syncedToCore: 1,
        syncedToHerdr: 0,
        syncedAgentsToHerdr: syncAgents ? 2 : 0,
        migratedAgents: syncAgents || params?.mode === "migrate" ? 1 : 0,
        herdrAvailable: true,
        spaces: demoSpacesForHost(to),
      };
    }
    if (method === "restore.list") {
      const includeLive = params?.includeLive === true;
      const q = typeof params?.query === "string" ? params.query.trim().toLowerCase() : "";
      const liveItems = includeLive
        ? DEMO_AGENTS
            .filter((a) => a.deviceId === to && !a.isShell)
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
          id: "uniflo:codex:demo-prev-codex-151h",
          source: "uniflo_recent" as const,
          reason: "recent_stopped" as const,
          harness: "codex",
          title: "Codex 历史会话 · 登录态刷新与缓存优化",
          sessionKey: "codex:demo-prev-codex-151h",
          cwd: "/Users/demo/work/demo-app",
          model: "gpt-5.4-codex",
          lastSeenAt: Date.now() - 151 * 3600_000,
          canResume: true,
        },
        {
          id: "uniflo:claude:demo-prev-session",
          source: "uniflo_recent" as const,
          reason: "recent_stopped" as const,
          harness: "claude",
          title: "示例历史会话 · 性能压测与内存优化",
          sessionKey: "claude:demo-prev-session",
          cwd: "/Users/demo/work/demo-app",
          model: "claude-opus-5-5",
          lastSeenAt: Date.now() - 45 * 60_000,
          canResume: true,
        },
        {
          id: "uniflo:antigravity:demo-prev-agy-78h",
          source: "uniflo_recent" as const,
          reason: "recent_stopped" as const,
          harness: "antigravity",
          title: "Antigravity 历史会话 · 移动端布局重构",
          sessionKey: "antigravity:demo-prev-agy-78h",
          cwd: "/Users/demo/work/demo-app",
          model: "gemini-4-neon-xhigh",
          lastSeenAt: Date.now() - 78 * 3600_000,
          canResume: true,
        },
      ];
      const allItems = [...liveItems, ...historyItems].filter((item) => {
        if (!q) return true;
        const hay = `${item.title ?? ""} ${item.harness} ${item.cwd ?? ""} ${item.model ?? ""}`.toLowerCase();
        return hay.includes(q);
      });
      return {
        ...demoRestoreSettings(to, method),
        autoResuming: false,
        autoResumedCount: 0,
        unifloReady: true,
        trackedLostCount: 0,
        items: allItems,
      };
    }
    if (method === "restore.resume") {
      const rawId = typeof params?.id === "string" ? params.id : "";
      if (rawId.startsWith("live:")) {
        return {
          resumed: [],
          skipped: 1,
          errors: [],
          existingAgent: rawId.slice(5),
        };
      }
      if (rawId.startsWith("uniflo:")) {
        const sKey = rawId.slice(7);
        const h = sKey.split(":")[0] || "codex";
        const newLocalId = `t_resumed_${Date.now().toString(36)}`;
        const newKey = `${to}/hc:${newLocalId}`;
        const spaceName = typeof params?.space === "string" && params.space.trim() ? params.space.trim() : "backend";
        const targetAddr = typeof params?.targetAddress === "string" ? params.targetAddress.trim() : "";
        const wantReplace = params?.replaceTarget === true && Boolean(targetAddr);
        const targetIdx = wantReplace
          ? DEMO_AGENTS.findIndex((a) => a.deviceId === to && a.localId === targetAddr && a.status !== "working")
          : -1;
        const resumedAgent: Agent = {
          key: newKey,
          deviceId: to,
          source: "hc",
          localId: newLocalId,
          harness: h,
          isShell: false,
          name: `${h}-resumed`,
          title: `已恢复 · ${sKey.split(":")[1] || sKey}`,
          where: `${spaceName} / resumed`,
          cwd: "~/work/demo-app",
          status: "idle",
          sessionKey: sKey,
          updatedAt: Date.now(),
        };
        if (targetIdx >= 0) {
          DEMO_AGENTS.splice(targetIdx, 1, resumedAgent);
        } else {
          DEMO_AGENTS.push(resumedAgent);
        }
        mockApi.connect();
        return {
          resumed: [
            {
              id: rawId,
              agent: newKey,
              terminal: newLocalId,
              space: spaceName,
              harness: h,
              title: resumedAgent.title,
              inPlace: targetIdx >= 0,
            },
          ],
          skipped: 0,
          errors: [],
          ...(targetIdx >= 0 ? { replacedAddress: targetAddr } : {}),
        };
      }
      return {
        resumed: [],
        skipped: 0,
        errors: ["找不到可恢复的会话"],
      };
    }
    if (method === "restore.dismiss") {
      return { ok: true as const, dismissed: 1 };
    }
    if ((method as string) === "session.wake") {
      const targetKey = typeof params?.agent === "string" ? params.agent : "";
      const target = DEMO_AGENTS.find((a) => a.key === targetKey);
      if (!target) {
        return { ok: false, status: "noop", agentKey: targetKey, error: "agent_not_found" };
      }
      const mutable = target as Agent & { dormant?: boolean; dormantReason?: string };
      const wasDormant = Boolean(mutable.dormant);
      if (wasDormant) {
        delete mutable.dormant;
        delete mutable.dormantReason;
        target.updatedAt = Date.now();
        mockApi.connect();
      }
      return {
        ok: true,
        status: wasDormant ? "resumed" : "live",
        agentKey: target.key,
        ...(target.sessionKey ? { sessionKey: target.sessionKey } : {}),
      };
    }
    if (method === "subagent.send") {
      const target =
        typeof params?.rosterName === "string" && params.rosterName.trim()
          ? `@${params.rosterName.trim()}`
          : typeof params?.subLabel === "string" && params.subLabel.trim()
            ? params.subLabel.trim()
            : "子 Agent";
      return {
        ok: true as const,
        delivery: "coordinator_relay" as const,
        targetLabel: target,
        queued: false,
      };
    }
    if (method === "session.rewind") {
      const targetAgent = DEMO_AGENTS.find((a) => a.key === params?.agent);
      const capInfo = getRewindCapabilityInfo(targetAgent?.harness ?? "claude");
      const rawMode = params?.mode;
      const mode =
        rawMode === "native_tui" ||
        rawMode === "native_tree" ||
        rawMode === "native_undo" ||
        rawMode === "native_restore" ||
        rawMode === "context_reset_replay"
          ? rawMode
          : ("context_reset_replay" as const);
      const command =
        mode === "native_tui"
          ? "/rewind"
          : mode === "native_tree"
            ? capInfo.treeCommand ?? "/tree"
            : mode === "native_undo"
              ? capInfo.supportsUndoSteps && typeof params?.undoSteps === "number" && params.undoSteps > 1
                ? `${capInfo.undoCommand ?? "/undo"} ${params.undoSteps}`
                : capInfo.undoCommand ?? "/undo"
              : mode === "native_restore"
                ? capInfo.restoreCommand ?? "/restore"
                : capInfo.resetCommand;
      return {
        ok: true as const,
        mode,
        capability: capInfo.capability,
        command,
        ...(typeof params?.messageText === "string" ? { restoredText: params.messageText } : {}),
        boundaryTs: Date.now(),
        panelState: mode === "context_reset_replay" ? ("none" as const) : ("interactive_open" as const),
      };
    }
    if (method === "browser.status") {
      const hostSpaces = demoBrowserSpaces.filter((sp) => sp.hostId === to);
      const includePreviews = params?.includePreviews === true;
      return {
        enabled: true,
        backend: "cdp" as const,
        resident: true,
        platform: to === "dev-linux" ? "linux" : "darwin",
        chromePath: "/mock/chrome-headless-shell",
        activeSpaceId: hostSpaces[0]?.id,
        spaces: hostSpaces.map((sp) => ({
          id: sp.id,
          name: sp.name,
          kind: sp.kind,
          ownership: sp.ownership,
          statusText: sp.statusText,
          ...(sp.handoffReason ? { handoffReason: sp.handoffReason } : {}),
          activePage: sp.activePage,
          portalId: sp.portalId,
          hostId: sp.hostId,
          profileId: sp.profileId,
          profileLabel: sp.profileLabel,
          revision: sp.revision,
          ...(includePreviews ? { previewDataUrl: sp.previewDataUrl } : {}),
          networkCount: sp.net.length,
          ...(sp.id === "ai-1"
            ? {
                cursor: {
                  x: 588,
                  y: 192,
                  viewportW: 1280,
                  viewportH: 800,
                  box: { x: 525, y: 168, width: 120, height: 44 },
                  label: "点击 最新发布",
                  op: "click",
                  at: Date.now(),
                },
              }
            : {}),
          createdAt: sp.createdAt,
          updatedAt: sp.updatedAt,
          pages: sp.pages.map((p) => ({
            label: p.label,
            title: p.title,
            url: p.url,
            active: p.label === sp.activePage,
            openedBy: p.openedBy,
            networkCount: sp.net.length,
            canGoBack: true,
            canGoForward: false,
          })),
        })),
      };
    }
    if (method === "browser.net") {
      const sid = typeof params?.spaceId === "string" && params.spaceId ? params.spaceId : "ai-1";
      const sp = demoBrowserSpaces.find((x) => x.id === sid && x.hostId === to) ?? demoBrowserSpaces.find((x) => x.id === sid) ?? demoBrowserSpaces[0];
      const action = String(params?.action ?? "list");
      const activePg = sp?.activePage ?? "p1";
      if (!sp) return { spaceId: sid, page: activePg, requests: [], total: 0 };
      if (action === "clear") {
        sp.net = [];
        return { spaceId: sp.id, page: activePg, requests: [], total: 0 };
      }
      if (action === "body") {
        const reqId = String(params?.requestId ?? "");
        const hit = sp.net.find((n) => n.requestId === reqId);
        if (!hit) throw new Error(`请求 ${reqId} 不存在`);
        const isObj = typeof hit.body === "object" && hit.body !== null;
        return {
          spaceId: sp.id,
          page: activePg,
          body: {
            requestId: hit.requestId,
            url: hit.url,
            status: hit.status,
            mimeType: hit.mimeType,
            base64Encoded: false,
            body: isObj ? JSON.stringify(hit.body) : String(hit.body ?? ""),
            ...(isObj ? { json: hit.body } : {}),
          },
        };
      }
      const filter = typeof params?.filter === "string" ? params.filter.trim().toLowerCase() : "";
      const types = Array.isArray(params?.resourceTypes)
        ? new Set((params.resourceTypes as string[]).map((t) => t.toLowerCase()))
        : null;
      const list = sp.net
        .filter((n) => (!filter || n.url.toLowerCase().includes(filter)) && (!types || types.has(n.resourceType.toLowerCase())))
        .map(({ body: _b, ...entry }) => entry);
      return { spaceId: sp.id, page: activePg, requests: list, total: sp.net.length };
    }
    if (method === "browser.run") {
      const sid = typeof params?.spaceId === "string" && params.spaceId ? params.spaceId : "ai-1";
      return {
        ok: true,
        stdout: '{"status":200,"count":42}',
        stderr: "",
        spaceId: sid,
        portalId: `ptl-aib-${sid}`,
        durationMs: 120,
      };
    }
    if (method === "browser.act") {
      const op = String(params?.op ?? "");
      const actor = params?.actor === "user" ? "user" : "agent";

      if (op === "open" && params?.explicitCreate) {
        const isEphemeral = params?.profileMode === "ephemeral";
        const newId = `${isEphemeral ? "iso" : actor === "user" ? "usr" : "ai"}-${++demoBrowserSpaceSeq}`;
        const label = typeof params?.label === "string" && params.label.trim() ? params.label.trim() : "新建浏览器空间";
        const url = typeof params?.url === "string" && params.url.trim() ? params.url.trim() : "about:blank";
        const portalId = `ptl-aib-${newId}`;
        const profileId = isEphemeral ? `ephemeral-${newId}` : (typeof params?.profileId === "string" && params.profileId ? params.profileId : "default");
        const profileLabel = isEphemeral ? "临时隔离" : "Pocket 持久";
        let hostDomain = "about:blank";
        try {
          if (url !== "about:blank") hostDomain = new URL(url).host || url;
        } catch {
          hostDomain = url;
        }
        const created: DemoBrowserSpaceRecord = {
          id: newId,
          hostId: to,
          name: label,
          kind: actor === "user" ? "user" : "ai",
          ownership: actor === "user" ? "user" : "agentWorking",
          statusText: isEphemeral ? "临时隔离上下文 · 退出即清理" : "自由浏览 · 保留登录态",
          activePage: "p1",
          portalId,
          profileId,
          profileLabel,
          revision: 1,
          previewDataUrl: buildDemoSpacePreviewSvg({
            domain: hostDomain,
            headline: label,
            subline: isEphemeral ? "独立无痕隔离空间已就绪" : "Pocket 持久化浏览空间已就绪",
            accent: isEphemeral ? "#6e51d2" : "#b8336a",
            accentSoft: isEphemeral ? "#eee8ff" : "#ffe3ec",
            badge: isEphemeral ? "临时隔离" : undefined,
          }),
          createdAt: Date.now(),
          updatedAt: Date.now(),
          pages: [{ label: "p1", title: label, url, openedBy: actor }],
          net: [],
        };
        demoBrowserSpaces.unshift(created);
        const portalItem: PortalItem = withAiBrowserPages(
          {
            id: portalId,
            hostId: to,
            kind: "browser",
            title: label,
            subtitle: url,
            url,
            canInteract: true,
            width: 1280,
            height: 800,
            createdAt: created.createdAt,
            updatedAt: created.updatedAt,
            aiBrowserSpaceId: newId,
            aiBrowserPageLabel: "p1",
            aiBrowserOwnership: created.ownership,
            aiBrowserStatusText: created.statusText,
            aiBrowserNetworkCount: 0,
          },
          created.pages.map((p) => ({
            label: p.label,
            title: p.title,
            url: p.url,
            active: p.label === created.activePage,
          })),
        );
        demoPortals.unshift(portalItem);
        emitMockPortalEvent("opened", portalItem);
        return {
          ok: true,
          spaceId: newId,
          page: "p1",
          portalId,
          url,
          title: label,
          ownership: created.ownership,
          revision: created.revision,
          profileId,
          profileLabel,
        };
      }

      const sid = typeof params?.spaceId === "string" && params.spaceId ? params.spaceId : "ai-1";
      const spIdx = demoBrowserSpaces.findIndex((x) => x.id === sid && x.hostId === to);
      const sp = spIdx >= 0 ? demoBrowserSpaces[spIdx] : demoBrowserSpaces.find((x) => x.id === sid);

      if (op === "finish") {
        if (sp) {
          const idx = demoBrowserSpaces.indexOf(sp);
          if (idx >= 0) demoBrowserSpaces.splice(idx, 1);
          const pIdx = demoPortals.findIndex((p) => p.id === sp.portalId);
          if (pIdx >= 0) {
            const [removed] = demoPortals.splice(pIdx, 1);
            if (removed) emitMockPortalEvent("closed", removed);
          }
        }
        return {
          ok: true,
          spaceId: sid,
          page: sp?.activePage ?? "p1",
          ownership: "user" as const,
        };
      }

      if (!sp) {
        return {
          ok: true,
          spaceId: sid,
          page: "p1",
          portalId: `ptl-aib-${sid}`,
          url: "about:blank",
          title: "AI 浏览器",
          ownership: "user" as const,
        };
      }

      sp.revision += 1;
      sp.updatedAt = Date.now();
      if (op === "takeover") {
        sp.ownership = "user";
        sp.statusText = "已由你接管，可直接操作页面";
      } else if (op === "handoff") {
        sp.ownership = "agentHandoff";
        sp.handoffReason = String(params?.reason ?? "请完成验证后交还 AI");
        sp.statusText = sp.handoffReason;
      } else if (op === "resume") {
        sp.ownership = "agentWorking";
        sp.handoffReason = undefined;
        sp.statusText = "已交还 AI 继续执行";
      } else if (op === "tabs") {
        const ta = String(params?.tabAction ?? "list");
        if (ta === "open") {
          const nextLabel = `p${sp.pages.length + 1}`;
          sp.pages.push({
            label: nextLabel,
            title: "新标签页",
            url: typeof params?.url === "string" ? params.url : "about:blank",
            openedBy: actor,
          });
          sp.activePage = nextLabel;
        } else if (ta === "switch" && typeof params?.page === "string") {
          sp.activePage = params.page;
        } else if (ta === "close" && typeof params?.page === "string" && sp.pages.length > 1) {
          sp.pages = sp.pages.filter((p) => p.label !== params.page);
          sp.activePage = sp.pages[0]!.label;
        }
      } else if ((op === "open" || op === "navigate") && typeof params?.url === "string") {
        const pg = sp.pages.find((p) => p.label === sp.activePage) ?? sp.pages[0];
        if (pg) {
          pg.url = params.url;
          pg.title = params.url;
        }
      }

      const ptl = demoPortals.find((p) => p.id === sp.portalId);
      if (ptl) {
        ptl.aiBrowserOwnership = sp.ownership;
        ptl.aiBrowserStatusText = sp.statusText;
        ptl.aiBrowserPageLabel = sp.activePage;
        if (op === "takeover" || op === "handoff" || op === "tabs" || op === "open" || op === "navigate") {
          ptl.aiBrowserCursor = undefined;
        } else if (op === "resume") {
          ptl.aiBrowserCursor = {
            x: 588,
            y: 192,
            viewportW: 1280,
            viewportH: 800,
            box: { x: 525, y: 168, width: 120, height: 44 },
            label: "恢复执行中",
            op: "click",
            at: Date.now(),
          };
        }
        (ptl as PortalItem & { aiBrowserPages?: MockAiBrowserPage[] }).aiBrowserPages = sp.pages.map((p) => ({
          label: p.label,
          title: p.title,
          url: p.url,
          active: p.label === sp.activePage,
        }));
        const curPg = sp.pages.find((p) => p.label === sp.activePage);
        if (curPg) ptl.url = curPg.url;
        emitMockPortalEvent("updated", ptl);
      }
      const curPage = sp.pages.find((p) => p.label === sp.activePage) ?? sp.pages[0];
      return {
        ok: true,
        spaceId: sp.id,
        page: sp.activePage,
        portalId: sp.portalId,
        url: curPage?.url ?? "about:blank",
        title: curPage?.title ?? sp.name,
        ownership: sp.ownership,
        revision: sp.revision,
        profileId: sp.profileId,
        profileLabel: sp.profileLabel,
        ...(sp.handoffReason ? { handoffReason: sp.handoffReason } : {}),
        ...(op === "screenshot" ? { screenshotPath: "/tmp/herdr-pocket-demo-screenshot.png" } : {}),
        ...(op === "snapshot"
          ? { snapshot: 'Title: 国际空间站 - 搜索结果\nURL: https://search.bilibili.com/all?keyword=国际空间站&order=pubdate\n---\n@e1 [button] "最新发布"\n@e2 [textbox] "国际空间站"' }
          : {}),
      };
    }
    if (method === "cu.status") {
      const platform = to === "dev-linux" ? ("linux" as const) : ("macos" as const);
      const isMac = platform === "macos";
      return {
        enabled: true, installed: true, desktopReady: true, androidReady: true,
        runtimeMode: isMac ? ("pure-swift" as const) : ("node" as const),
        platform, arch: isMac ? "arm64" : "x64", supported: true,
        backgroundControlSupported: isMac, agentDesktopSupported: isMac, androidAdbAvailable: true,
        version: "0.9.5", latestVersion: "0.9.5", updateAvailable: false, autoUpdateEnabled: true,
        installPath: "~/.local/share/herdr-pocket/plugins/computer-use/opencu",
        source: "managed" as const,
        upstream: { name: "Daily-AC/opencu", author: "OpenCU contributors (Daily-AC)", repoUrl: "https://github.com/Daily-AC/opencu", license: "MIT", version: "0.9.5" },
        sessions: [],
        note: "演示模式模拟 OpenCU v0.9.5 原生 Swift 运行时状态",
      };
    }
    if (method === "cu.doctor") {
      return {
        ok: true, enabled: true, installed: true, platform: "macos" as const, arch: "arm64",
        runtimeMode: "pure-swift" as const, latestVersion: "0.9.5", updateAvailable: false, autoUpdateEnabled: true,
        upstream: { name: "Daily-AC/opencu", author: "OpenCU contributors (Daily-AC)", repoUrl: "https://github.com/Daily-AC/opencu", license: "MIT", version: "0.9.5" },
        checks: [
          { id: "runtime", label: "OpenCU v0.9.5 运行时", status: "ok" as const, detail: "演示模式就绪（Daily-AC/opencu · MIT · 原生 Swift 引擎）" },
          { id: "bg", label: "后台不抢焦点控制", status: "ok" as const, detail: "macOS arm64 PID 定向事件与辅助功能就绪" },
          { id: "adb", label: "Android 14+ ADB", status: "ok" as const, detail: "支持外接 Android 虚拟屏操控" },
        ],
      };
    }
    if (method === "cu.install") {
      return {
        ok: true, version: "0.9.5", installPath: "~/.local/share/herdr-pocket/plugins/computer-use/opencu",
        source: "managed" as const, androidReady: true, needsSetup: false,
        upstream: { name: "Daily-AC/opencu", author: "OpenCU contributors (Daily-AC)", repoUrl: "https://github.com/Daily-AC/opencu", license: "MIT", version: "0.9.5" },
      };
    }
    if (method === "cu.setup") {
      return {
        ok: true,
        installed: true,
        needsSetup: false,
        platform: "macos" as const,
        arch: "arm64",
        openedSettings: ["opencu_setup_wizard"],
        note: "演示模式：OpenCU 权限与初始化已就绪",
        doctor: {
          ok: true,
          enabled: true,
          installed: true,
          platform: "macos" as const,
          arch: "arm64",
          upstream: {
            name: "Daily-AC/opencu",
            author: "OpenCU contributors (Daily-AC)",
            repoUrl: "https://github.com/Daily-AC/opencu",
            license: "MIT",
            version: "0.9.5",
          },
          checks: [
            { id: "macos_permissions", label: "macOS 辅助功能与录屏权限", status: "ok" as const, detail: "演示模式已就绪" },
          ],
        },
      };
    }
    if (method === "cu.setEnabled") {
      return { ok: true, enabled: Boolean(params?.enabled) };
    }
    if (method === "cu.devices") {
      return {
        host: {
          id: "host",
          kind: "host" as const,
          label: "本机桌面 (macOS arm64)",
          platform: "macos" as const,
          arch: "arm64",
          online: true,
          supported: true,
          backgroundControl: true,
          agentDesktop: true,
        },
        android: [],
      };
    }
    if (method === "cu.takeover") {
      return { ok: true, sessionId: String(params?.sessionId ?? "cu-demo-1"), ownership: "user" as const };
    }
    if (method === "cu.resume") {
      return { ok: true, sessionId: String(params?.sessionId ?? "cu-demo-1"), ownership: "agentWorking" as const };
    }
    if (method === "cu.stop") {
      return {
        ok: true,
        stoppedSessions: [String(params?.sessionId ?? "cu-demo-1")],
        ownership: "stoppedByPerson" as const,
      };
    }
    return { ok: true };
  },
  subscribe(
    to: string,
    stream: StreamKind,
    params: any,
    onEvent: (event: any) => void,
    onState?: (event: any) => void,
  ): () => void {
    if (stream === "session" && typeof params?.agent === "string" && !params.sub) {
      onState?.({ kind: "live" });
      return demoSessions.listen(params.agent, event => onEvent({ kind: "session_event", event }));
    }
    if (stream === "portal") {
      const agent = typeof params?.agent === "string" ? params.agent : undefined;
      const portalId = typeof params?.portalId === "string" ? params.portalId : undefined;
      const watcher: MockPortalWatcher = { to, agent, portalId, onEvent };
      demoPortalWatchers.add(watcher);
      const items = demoPortals.filter((p) => p.hostId === to && (!agent || p.agentKey === agent));
      onState?.({ kind: "live", result: { items } });
      let timer: ReturnType<typeof setInterval> | null = null;
      if (portalId) {
        const target = demoPortals.find((p) => p.id === portalId);
        if (target && (target.kind === "browser" || target.kind === "window")) {
          const meta = demoPortalMeta(target.id);
          if (typeof params?.fps === "number") meta.fps = Math.max(0, Math.min(60, params.fps));
          if (typeof params?.maxWidth === "number") meta.maxWidth = Math.max(480, Math.min(3840, params.maxWidth));
          if (typeof params?.quality === "number") meta.quality = Math.max(20, Math.min(100, params.quality));
          if (typeof params?.showCursor === "boolean") meta.showCursor = params.showCursor;
          const rendered = renderDemoFramePngBase64(target);
          const lastSentSeq = demoFrameSeq++;
          onEvent({
            kind: "portal_frame",
            portalId: target.id,
            seq: lastSentSeq,
            mime: "image/png",
            data: rendered.data,
            width: rendered.width,
            height: rendered.height,
            cursorX: rendered.cursorX,
            cursorY: rendered.cursorY,
            cursorVisible: rendered.cursorVisible,
            captureMs: 6,
            ...(target.url ? { url: target.url } : {}),
            title: target.title,
            canGoBack: target.kind === "browser",
            canGoForward: false,
            at: Date.now(),
          } satisfies PortalStreamEvent);
          onEvent({ kind: "portal_heartbeat", portalId: target.id, lastSentSeq, idle: true, fps: 0, at: Date.now() } satisfies PortalStreamEvent);
          const demoCursorWaypoints = [
            { x: 360, y: 186, op: "type", label: "输入 国际空间站", box: { x: 240, y: 162, width: 260, height: 44 } },
            { x: 588, y: 192, op: "click", label: "点击 最新发布", box: { x: 525, y: 168, width: 120, height: 44 } },
            { x: 760, y: 420, op: "scroll", label: "滚动 检索列表", box: { x: 640, y: 360, width: 240, height: 110 } },
            { x: 640, y: 310, op: "drag", label: "拖拽 筛选区间", box: { x: 540, y: 274, width: 190, height: 68 } },
          ] as const;
          let demoCursorStep = 0;
          let lastDemoCursorAt = 0;
          timer = setInterval(() => {
            if (meta.fps <= 0) return;
            const liveTarget = demoPortals.find((p) => p.id === portalId);
            if (!liveTarget || (liveTarget.kind !== "browser" && liveTarget.kind !== "window")) return;
            const nowTs = Date.now();
            if (
              liveTarget.aiBrowserOwnership === "agentWorking" &&
              nowTs - lastDemoCursorAt >= 1200
            ) {
              const prevPt = demoCursorWaypoints[demoCursorStep % demoCursorWaypoints.length]!;
              demoCursorStep += 1;
              const nextPt = demoCursorWaypoints[demoCursorStep % demoCursorWaypoints.length]!;
              lastDemoCursorAt = nowTs;
              liveTarget.aiBrowserCursor = {
                x: nextPt.x,
                y: nextPt.y,
                fromX: prevPt.x,
                fromY: prevPt.y,
                viewportW: 1280,
                viewportH: 800,
                box: { ...nextPt.box },
                label: nextPt.label,
                op: nextPt.op,
                at: nowTs,
              };
              emitMockPortalEvent("updated", liveTarget);
            }
            const liveRendered = renderDemoFramePngBase64(liveTarget);
            onEvent({
              kind: "portal_frame",
              portalId: liveTarget.id,
              seq: demoFrameSeq++,
              mime: "image/png",
              data: liveRendered.data,
              width: liveRendered.width,
              height: liveRendered.height,
              cursorX: liveRendered.cursorX,
              cursorY: liveRendered.cursorY,
              cursorVisible: liveRendered.cursorVisible,
              captureMs: 6,
              ...(liveTarget.url ? { url: liveTarget.url } : {}),
              title: liveTarget.title,
              canGoBack: liveTarget.kind === "browser",
              canGoForward: false,
              at: Date.now(),
            } satisfies PortalStreamEvent);
          }, 500);
        }
      }
      return () => {
        if (timer !== null) clearInterval(timer);
        demoPortalWatchers.delete(watcher);
      };
    }
    if (stream === "terminal" && params?.raw && typeof params?.agent === "string") {
      const cols = Math.max(20, Number(params.cols) || 80);
      const rows = Math.max(5, Number(params.rows) || 24);
      const watcher: MockTermWatcher = {
        to,
        agent: params.agent,
        cols,
        rows,
        onEvent,
      };
      demoTermWatchers.add(watcher);
      let alive = true;
      queueMicrotask(() => {
        if (!alive) return;
        onState?.({ kind: "live", result: { raw: true } });
        const payload = buildDemoRawTerminalPayload(watcher.agent);
        onEvent({
          kind: "terminal_data",
          data: demoBytesToBase64(new TextEncoder().encode(payload)),
          cols: watcher.cols,
          rows: watcher.rows,
        });
      });
      return () => {
        alive = false;
        demoTermWatchers.delete(watcher);
      };
    }
    onState?.({ kind: "live" });
    return () => {};
  },
  assistantState: (): AssistantState => ({
    ...demoAssistantState,
    items: [...demoAssistantState.items],
    memorySummary: getDemoMemorySummary(),
  }),
  say(
    text: string,
    sourceHint?: AssistantSourceDeviceHint,
    images?: readonly AssistantImageUploadInput[],
  ): AssistantItem {
    const nowTs = Date.now();
    const matchedHost =
      sourceHint?.localHostId
        ? DEMO_DEVICES.find((d) => d.id === sourceHint.localHostId && d.kind === "host")
        : undefined;
    const demoViewer = DEMO_DEVICES.find((d) => d.kind === "viewer");
    const sourceDevice: AssistantSourceDevice | undefined = sourceHint
      ? {
          ...(demoViewer ? { viewerDeviceId: demoViewer.id, viewerDeviceName: demoViewer.name } : {}),
          ...(sourceHint.viewerPlatform ? { viewerPlatform: sourceHint.viewerPlatform } : {}),
          ...(sourceHint.clientKind ? { clientKind: sourceHint.clientKind } : {}),
          ...(matchedHost
            ? {
                localHostId: matchedHost.id,
                localHostName: matchedHost.name,
                localHostOnline: matchedHost.online,
              }
            : {}),
        }
      : undefined;
    const attachments: AssistantItemAttachment[] | undefined = images?.length
      ? images.map((img, idx) => ({
          id: `demo-att-${nowTs}-${idx}`,
          kind: "image" as const,
          name: img.name || `image-${idx + 1}.png`,
          mime: img.mime || "image/png",
          size: Math.max(1, Math.floor((img.data.length * 3) / 4)),
          ...(img.width !== undefined ? { width: img.width } : {}),
          ...(img.height !== undefined ? { height: img.height } : {}),
          previewUrl: `data:${img.mime || "image/png"};base64,${img.data}`,
        }))
      : undefined;
    const userItem: AssistantItem = {
      id: `u-${nowTs}`,
      ts: nowTs,
      role: "user",
      text,
      via: "text",
      ...(attachments ? { attachments } : {}),
      ...(sourceDevice ? { sourceDevice } : {}),
    };
    const keepInFlight = text.includes("实时巡检家里的电脑与当前浏览器页面");
    const reply: AssistantItem = keepInFlight
      ? {
          id: `a-${nowTs + 1}`,
          ts: nowTs + 1,
          role: "assistant",
          text: "",
          thinking: "先查看在线电脑列表确认家里的 Mac 在线状态，接着读取当前活跃的浏览器标签页与终端会话进展…",
          thinkingStreaming: true,
          streaming: true,
          steps: ["查看在线电脑"],
          traceSteps: [
            { id: "demo_st_1", title: "查看在线电脑", kind: "read", status: "done", durationMs: 38 },
            { id: "demo_st_2", title: "操作浏览器（家里的 Mac）", kind: "browser", status: "running" },
          ],
        }
      : attachments?.length
        ? {
            id: `a-${nowTs + 1}`,
            ts: nowTs + 1,
            role: "assistant",
            text: `已收到你上传的 ${attachments.length} 张图片（${attachments.map((a) => a.name).join("、")}），图片像素已通过多模态通道完整接收。需要我重点分析哪一部分？`,
            thinking: `读取并检查随消息上传的 ${attachments.length} 张真实图片附件，准备结合上下文回答。`,
            thinkingStreaming: false,
            streaming: false,
            steps: [`解析 ${attachments.length} 张图片附件`],
            traceSteps: [
              { id: `demo_img_${nowTs}`, title: `解析 ${attachments.length} 张图片附件`, kind: "read", status: "done", durationMs: 24 },
            ],
          }
        : {
          id: `a-${nowTs + 1}`,
          ts: nowTs + 1,
          role: "assistant",
          text: "刚帮你看了一圈，**workstation** 上「重构登录回调与权限校验」正停在迁移方案确认这一步，等你拍板就能继续往下跑；**buildbox** 那边的构建包已经顺顺当当打完收工了。要不要我现在把迁移对比摘要拉出来给你看一眼？",
          thinking: "1. 先核对两台在线电脑上的活跃会话与最近一次工具输出；\n2. workstation 会话处于待确认阻塞态，buildbox 已完成构建产物校验；\n3. 用自然口语把结论和下一步可做的动作告诉用户。",
          thinkingStreaming: false,
          streaming: false,
          steps: ["查看 2 台在线电脑", "读取 workstation 会话进展", "核对 buildbox 构建状态"],
          traceSteps: [
            { id: "demo_done_1", title: "查看 2 台在线电脑", kind: "read", status: "done", durationMs: 31 },
            { id: "demo_done_2", title: "读取 workstation 会话进展", kind: "read", status: "done", durationMs: 64 },
            { id: "demo_done_3", title: "核对 buildbox 构建状态", kind: "terminal", status: "done", durationMs: 49 },
          ],
        };
    demoAssistantState = {
      ...demoAssistantState,
      busy: keepInFlight,
      items: [...demoAssistantState.items, userItem, reply],
    };
    return userItem;
  },
  stopAssistant(): { ok: boolean; stopped: boolean } {
    const hadActive = Boolean(demoAssistantState.busy);
    demoAssistantState = {
      ...demoAssistantState,
      busy: false,
      items: demoAssistantState.items.map((it) =>
        it.streaming || it.thinkingStreaming
          ? {
              ...it,
              streaming: false,
              thinkingStreaming: false,
              text: it.text.trim() ? it.text : "已停止当前回复。",
              ...(it.traceSteps
                ? {
                    traceSteps: it.traceSteps.map((s) =>
                      s.status === "running" ? { ...s, status: "done" as const } : s,
                    ),
                  }
                : {}),
            }
          : it,
      ),
    };
    return { ok: true, stopped: hadActive };
  },
  clearAssistant(): void {
    demoAssistantState = { ...demoAssistantState, busy: false, items: [] };
  },
  assistantSettings: (): AssistantSettings => {
    const cur: AssistantSettings = demoAssistantState.settings ?? { confirm: "never" };
    return {
      confirm: cur.confirm,
      ...(cur.plugins ? { plugins: { ...cur.plugins } } : {}),
      ...(cur.webhooks ? { webhooks: cur.webhooks.map((w) => ({ ...w })) } : {}),
      ...(cur.avatarId !== undefined ? { avatarId: cur.avatarId } : {}),
      ...(cur.customName !== undefined ? { customName: cur.customName } : {}),
      ...(cur.statusIndicatorSkin !== undefined ? { statusIndicatorSkin: cur.statusIndicatorSkin } : {}),
      ...(cur.agentIconTheme !== undefined ? { agentIconTheme: cur.agentIconTheme } : {}),
      ...(cur.liveAvatarDiyEnabled !== undefined ? { liveAvatarDiyEnabled: cur.liveAvatarDiyEnabled } : {}),
      ...(cur.liveAvatarRig !== undefined ? { liveAvatarRig: cur.liveAvatarRig } : {}),
      ...(cur.teaHouseEnabled !== undefined ? { teaHouseEnabled: cur.teaHouseEnabled } : {}),
      ...(cur.actionChainEnabled ? { actionChainEnabled: true } : {}),
      ...(cur.actionChainBackend ? { actionChainBackend: { ...cur.actionChainBackend } } : {}),
      ...(cur.actionChainHasApiKey
        ? {
            actionChainHasApiKey: true,
            ...(cur.actionChainKeyPreview ? { actionChainKeyPreview: cur.actionChainKeyPreview } : {}),
          }
        : {}),
    };
  },
  saveAssistantSettings(patch: Partial<AssistantSettings> & { actionChainApiKey?: string | null }): AssistantSettings {
    const cur: AssistantSettings = demoAssistantState.settings ?? { confirm: "never" };
    const nextPlugins = patch.plugins ? { ...(cur.plugins ?? {}), ...patch.plugins } : cur.plugins;
    const nextWebhooks = patch.webhooks !== undefined ? patch.webhooks.map((w) => ({ ...w })) : cur.webhooks;
    const cleanPlugins: AssistantSettings["plugins"] = {};
    if (nextPlugins) {
      for (const k of ["herdr", "uniflo"] as const) {
        if (nextPlugins[k] === false) cleanPlugins[k] = false;
        else if (nextPlugins[k] === true) cleanPlugins[k] = true;
      }
      for (const k of ["browser", "workspace", "webfetch", "webhooks"] as const) {
        if (nextPlugins[k]) cleanPlugins[k] = true;
      }
    }
    const nextAvatarId =
      patch.avatarId !== undefined
        ? (normalizeSyncedAvatarId(patch.avatarId) ?? cur.avatarId)
        : cur.avatarId;
    const nextCustomName =
      patch.customName !== undefined
        ? normalizeSyncedAssistantCustomName(patch.customName)
        : cur.customName;
    const nextStatusSkin =
      patch.statusIndicatorSkin !== undefined &&
      (STATUS_INDICATOR_SKINS as readonly string[]).includes(patch.statusIndicatorSkin)
        ? normalizeStatusIndicatorSkin(patch.statusIndicatorSkin)
        : cur.statusIndicatorSkin;
    const nextAgentIconTheme =
      patch.agentIconTheme !== undefined
        ? (normalizeSyncedAgentIconThemeId(patch.agentIconTheme) ?? cur.agentIconTheme)
        : cur.agentIconTheme;
    const nextLiveAvatarDiyEnabled =
      typeof patch.liveAvatarDiyEnabled === "boolean"
        ? patch.liveAvatarDiyEnabled
        : cur.liveAvatarDiyEnabled;
    const nextLiveAvatarRig =
      patch.liveAvatarRig !== undefined
        ? (normalizeLiveAvatarRigConfig(patch.liveAvatarRig) ?? cur.liveAvatarRig)
        : cur.liveAvatarRig;
    const nextTeaHouseEnabled =
      typeof patch.teaHouseEnabled === "boolean" ? patch.teaHouseEnabled : cur.teaHouseEnabled;
    const nextActionChainEnabled =
      typeof patch.actionChainEnabled === "boolean" ? patch.actionChainEnabled : Boolean(cur.actionChainEnabled);
    const nextActionChainBackend =
      patch.actionChainBackend !== undefined ? patch.actionChainBackend : cur.actionChainBackend;
    let nextHasApiKey = Boolean(cur.actionChainHasApiKey);
    let nextKeyPreview = cur.actionChainKeyPreview;
    if (patch.actionChainApiKey !== undefined) {
      const k = typeof patch.actionChainApiKey === "string" ? patch.actionChainApiKey.trim() : "";
      if (k) {
        nextHasApiKey = true;
        nextKeyPreview = k.length > 8 ? `${k.slice(0, 3)}…${k.slice(-4)}` : "已设置";
      } else {
        nextHasApiKey = false;
        nextKeyPreview = undefined;
      }
    }
    demoAssistantState = {
      ...demoAssistantState,
      settings: {
        confirm: patch.confirm ?? cur.confirm,
        ...(Object.keys(cleanPlugins).length ? { plugins: cleanPlugins } : {}),
        ...(nextWebhooks?.length ? { webhooks: nextWebhooks } : {}),
        ...(nextAvatarId !== undefined ? { avatarId: nextAvatarId } : {}),
        ...(nextCustomName !== undefined ? { customName: nextCustomName } : {}),
        ...(nextStatusSkin !== undefined ? { statusIndicatorSkin: nextStatusSkin } : {}),
        ...(nextAgentIconTheme !== undefined ? { agentIconTheme: nextAgentIconTheme } : {}),
        ...(nextLiveAvatarDiyEnabled !== undefined ? { liveAvatarDiyEnabled: nextLiveAvatarDiyEnabled } : {}),
        ...(nextLiveAvatarRig !== undefined ? { liveAvatarRig: nextLiveAvatarRig } : {}),
        ...(nextTeaHouseEnabled !== undefined ? { teaHouseEnabled: nextTeaHouseEnabled } : {}),
        ...(nextActionChainEnabled ? { actionChainEnabled: true } : {}),
        ...(nextActionChainBackend ? { actionChainBackend: { ...nextActionChainBackend } } : {}),
        ...(nextHasApiKey
          ? {
              actionChainHasApiKey: true,
              ...(nextKeyPreview ? { actionChainKeyPreview: nextKeyPreview } : {}),
            }
          : {}),
      },
    };
    return mockApi.assistantSettings();
  },
  probeActionChainBackend(backend: { provider: "systemone" | "openai_json" | "gemini_decisions" | "mock"; model?: string; baseUrl?: string }) {
    return {
      ok: true,
      latencyMs: 128,
      provider: backend.provider,
      model: backend.model || "demo-decision",
      endpointHost: backend.baseUrl ? new URL(backend.baseUrl).host : "generativelanguage.googleapis.com",
      viaProxy: false,
      authMode: "demo",
      detail: "模拟连通成功（128ms）",
    };
  },
  configView: (): AssistantConfigView => ({ ...demoConfig, providers: demoConfig.providers.map((p) => ({ ...p })), models: demoConfig.models.map((m) => ({ ...m })) }),
  saveConfig(patch: AssistantConfigChange): AssistantConfigView {
    if (patch.reset) {
      const base = demoAssistantConfig(demoConfig.rev + 1);
      // Reset drops what apps added: only the server's provider stays.
      demoConfig = { ...base, providers: base.providers.filter((p) => p.from === "server") };
      return mockApi.configView();
    }
    if (patch.name !== undefined) demoConfig.name = patch.name;
    for (const p of patch.providers ?? []) {
      const idx = demoConfig.providers.findIndex((x) => x.id === p.id);
      if (p.reset && p.id === DEMO_SERVER_PROVIDER.id) {
        const orig = { ...DEMO_SERVER_PROVIDER, key: { ...DEMO_SERVER_PROVIDER.key } };
        if (idx >= 0) demoConfig.providers[idx] = orig;
        else demoConfig.providers.unshift(orig);
        continue;
      }
      if (p.remove) {
        if (idx >= 0) demoConfig.providers.splice(idx, 1);
        demoConfig.models = demoConfig.models.filter(m => m.provider !== p.id);
        continue;
      }
      if (idx >= 0) {
        const cur = demoConfig.providers[idx]!;
        demoConfig.providers[idx] = {
          ...cur,
          ...(p.label !== undefined ? { label: p.label || undefined } : {}),
          ...(p.protocol !== undefined ? { protocol: p.protocol } : {}),
          ...(p.baseUrl !== undefined ? { baseUrl: p.baseUrl } : {}),
          ...(p.auth !== undefined ? { auth: p.auth ?? undefined } : {}),
          ...(p.apiKey !== undefined
            ? {
                key:
                  p.apiKey === null
                    ? { set: false, hint: null, from: null }
                    : { set: true, hint: p.apiKey.slice(-4), from: "phone" },
              }
            : {}),
        };
      } else {
        demoConfig.providers.push({
          id: p.id,
          label: p.label || p.id,
          protocol: p.protocol ?? "openai",
          baseUrl: p.baseUrl ?? "https://api.example.com/v1",
          ...(p.auth ? { auth: p.auth } : {}),
          key: p.apiKey ? { set: true, hint: p.apiKey.slice(-4), from: "phone" } : { set: false, hint: null, from: null },
          from: "phone",
        });
      }
    }
    if (patch.models) demoConfig.models = patch.models;
    if (patch.executionMode) demoConfig.executionMode = patch.executionMode;
    if (typeof patch.autoFailover === "boolean") {
      demoConfig.autoFailover = patch.autoFailover;
    }
    if (patch.acp !== undefined) {
      demoConfig.acp = patch.acp === null ? undefined : { ...(demoConfig.acp ?? { harness: "omp" }), ...patch.acp };
      if (demoConfig.acp && typeof patch.acp?.fallbackToModel === "boolean" && patch.autoFailover === undefined) {
        demoConfig.autoFailover = patch.acp.fallbackToModel;
      } else if (demoConfig.acp && typeof patch.autoFailover === "boolean" && patch.acp?.fallbackToModel === undefined) {
        demoConfig.acp = { ...demoConfig.acp, fallbackToModel: patch.autoFailover };
      }
    } else if (typeof patch.autoFailover === "boolean" && demoConfig.acp) {
      demoConfig.acp = { ...demoConfig.acp, fallbackToModel: patch.autoFailover };
    }
    if (patch.subAssistant !== undefined) {
      demoConfig.subAssistant = {
        enabled: true,
        autoMemory: true,
        autoCalendar: true,
        autoWake: true,
        ...(demoConfig.subAssistant ?? {}),
        ...patch.subAssistant,
      };
    }
    if (patch.connectors !== undefined) demoConfig.connectors = [...patch.connectors];
    if (typeof patch.onboardingCompleted === "boolean") demoConfig.onboardingCompleted = patch.onboardingCompleted;

    if (patch.voice) {
      const v = patch.voice;
      demoConfig.voice = {
        provider: v.provider === undefined ? demoConfig.voice.provider : v.provider,
        url: v.url === null ? undefined : (v.url ?? demoConfig.voice.url),
        model: v.model === null ? undefined : (v.model ?? demoConfig.voice.model),
        voice: v.voice === null ? undefined : (v.voice ?? demoConfig.voice.voice),
        speed: v.speed === null ? undefined : (v.speed ?? demoConfig.voice.speed),
        key:
          v.apiKey === null
            ? { set: false, hint: null, from: null }
            : v.apiKey
              ? { set: true, hint: v.apiKey.slice(-4), from: "phone" }
              : demoConfig.voice.key,
      };
    }
    demoConfig = { ...demoConfig, rev: demoConfig.rev + 1, edited: true };
    return mockApi.configView();
  },
  listModels(provider: string | ProviderPatch): string[] {
    const id = typeof provider === "string" ? provider : provider.id;
    const url = typeof provider === "string" ? "" : provider.baseUrl ?? "";
    if (id.includes("mimo") || url.includes("xiaomimimo.com")) return ["mimo-v2.6-flash", "mimo-v2.6-pro"];
    if (id.includes("gemini") || (typeof provider !== "string" && provider.protocol === "gemini")) return ["gemini-2.5-flash", "gemini-2.5-pro"];
    if (id.includes("ollama") || (typeof provider !== "string" && provider.protocol === "ollama")) return ["qwen3:8b", "llama3.3"];
    return DEMO_MODEL_LISTS[id] ?? ["gpt-demo", "gpt-demo-fast"];
  },
  /** A demo speed test: plausible times, a 404 for a model the provider does not list, a key error without a key. */
  async testModel(body: { provider: string | ProviderPatch; model: string }): Promise<{ ok: boolean; firstMs?: number; totalMs?: number; reply?: string; error?: string }> {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const model = body.model.trim();
    const id = typeof body.provider === "string" ? body.provider : body.provider.id;
    const saved = demoConfig.providers.find((p) => p.id === id);
    const keyed = typeof body.provider === "string" ? Boolean(saved?.key.set) : Boolean(body.provider.apiKey || saved?.key.set);
    const free = typeof body.provider === "string" ? saved?.auth === "none" || saved?.protocol === "ollama" : body.provider.auth === "none" || body.provider.protocol === "ollama";
    await wait(300);
    if (typeof body.provider === "string" && !saved) return { ok: false, error: `没有叫 ${id} 的服务商。` };
    if (!keyed && !free) return { ok: false, totalMs: 320, error: "HTTP 401: invalid api key" };
    const list = DEMO_MODEL_LISTS[id];
    if (list && !list.includes(model)) {
      await wait(300);
      return { ok: false, totalMs: 640, error: `服务商说没有这个模型：${model}（404）` };
    }
    const [first, total] = DEMO_SPEED[model] ?? [1400, 2300];
    const jitter = () => 0.88 + Math.random() * 0.24;
    const firstMs = Math.round(first * jitter());
    const totalMs = Math.max(firstMs + 200, Math.round(total * jitter()));
    await wait(Math.min(Math.round(totalMs / 3), 900));
    return { ok: true, firstMs, totalMs, reply: "你好，我在。" };
  },
  voiceCatalog: () => ({ provider: "openai-realtime" as const, defaultVoice: "marin", voices: [...OPENAI_REALTIME_VOICES] }),
  prompts: (): PromptView[] => demoPrompts.map((p) => ({ ...p })),
  savePrompt(id: PromptId, body: { text?: string; reset?: boolean }): PromptView {
    const p = demoPrompts.find((x) => x.id === id);
    if (!p) throw new Error("未找到提示词");
    p.text = body.reset ? p.defaultText : (body.text ?? p.text);
    p.edited = p.text !== p.defaultText;
    return { ...p };
  },
  listAssistantMemories: mockAssistantMemoriesApi.list,
  searchAssistantMemories: mockAssistantMemoriesApi.search,
  createAssistantMemory: mockAssistantMemoriesApi.create,
  updateAssistantMemory: mockAssistantMemoriesApi.update,
  deleteAssistantMemory: mockAssistantMemoriesApi.remove,
  createAssistantMemoryEdge: mockAssistantMemoriesApi.createEdge,
  deleteAssistantMemoryEdge: mockAssistantMemoriesApi.removeEdge,
  resetAssistantMemories: mockAssistantMemoriesApi.reset,
  getLifecycle(): UserLifecycleState {
    if (typeof window !== "undefined") {
      try {
        const raw = window.localStorage.getItem("herdr-pocket.demo-lifecycle-v1");
        if (raw) return sanitizeUserLifecycleState(JSON.parse(raw));
      } catch {
        /* ignore */
      }
    }
    const base = createDefaultUserLifecycleState();
    if (settingsStore.get().tutorialStatus === 2) {
      return {
        ...base,
        onboarding: {
          flowVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
          completedVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
          status: "completed",
          lastStep: "ready",
        },
      };
    }
    return base;
  },
  patchOnboardingLifecycle(patch: AssistantOnboardingPatch): UserLifecycleState {
    const next = applyAssistantOnboardingPatch(mockApi.getLifecycle(), patch, {
      by: settingsStore.get().deviceName || "Demo Mac",
      now: Date.now(),
    });
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem("herdr-pocket.demo-lifecycle-v1", JSON.stringify(next));
      } catch {
        /* ignore */
      }
    }
    liveStore.set({ lifecycle: next, lifecycleServerSynced: true, lifecycleLegacyFallback: false });
    return next;
  },
};
