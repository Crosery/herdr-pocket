/**
 * Demo host metrics, subscription account fixtures, and agent quota bar fixtures
 * shared by `apps/mobile/src/lib/mock.ts`.
 */
import {
  canonicalUnifloHarnessId,
  sortQuotasForAgent,
  type Agent,
  type AgentQuotaBar,
  type HostMetrics,
  type RegisteredAccountView,
} from "@herdr-pocket/protocol";

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const QUOTA_WINDOW_5H_MINUTES = 5 * 60;
const QUOTA_WINDOW_7D_MINUTES = 7 * 24 * 60;
const API_KEY_MODEL_RE = /(?:deepseek|glm|qwen|kimi|moonshot|minimax|mimo|grok|ollama)/i;
const MOCK_GIB = 1024 ** 3;
const MOCK_MIB = 1024 ** 2;

const mobileMockAccountsByHost = new Map<string, RegisteredAccountView[]>();
let mockMetricsTick = 0;

function mockMetricWave(step: number, amplitude: number): number {
  return Math.round(Math.sin(step * 0.85) * amplitude * 10) / 10;
}

export function getMobileMockRegisteredAccounts(
  hostId: string,
  hostName: string,
  t: number,
): RegisteredAccountView[] {
  let list = mobileMockAccountsByHost.get(hostId);
  if (!list) {
    list = [
      {
        id: `${hostId}-claude-1`,
        provider: "claude",
        accountKey: "mcl0000000000001",
        label: "主力号",
        maskedEmail: "cl***@example.com",
        plan: "Max",
        isActive: true,
        switchable: true,
        status: "ok",
        primaryRemainPct: 65,
        primaryResetAt: t + 2 * HOUR + 18 * MIN,
        resetAt: t + 2 * HOUR + 18 * MIN,
        lastSeenAt: t - 5 * MIN,
        hostId,
        hostName,
      },
      {
        id: `${hostId}-claude-2`,
        provider: "claude",
        accountKey: "mcl0000000000002",
        label: "备用号",
        maskedEmail: "te***@example.com",
        plan: "Pro",
        isActive: false,
        switchable: true,
        status: "ok",
        primaryRemainPct: 92,
        primaryResetAt: t + 4 * HOUR + 10 * MIN,
        resetAt: t + 4 * HOUR + 10 * MIN,
        lastSeenAt: t - 2 * HOUR,
        hostId,
        hostName,
      },
      {
        id: `${hostId}-codex-1`,
        provider: "codex",
        accountKey: "mco0000000000001",
        label: "日常开发",
        maskedEmail: "co***@example.com",
        plan: "Plus",
        isActive: true,
        switchable: true,
        status: "ok",
        primaryRemainPct: 16,
        primaryResetAt: t + 1 * HOUR + 42 * MIN,
        resetAt: t + 1 * HOUR + 42 * MIN,
        lastSeenAt: t - 4 * MIN,
        hostId,
        hostName,
      },
      {
        id: `${hostId}-codex-2`,
        provider: "codex",
        accountKey: "mco0000000000002",
        label: "备用额度号",
        maskedEmail: "bu***@example.com",
        plan: "Plus",
        isActive: false,
        switchable: true,
        status: "ok",
        primaryRemainPct: 88,
        primaryResetAt: t + 3 * HOUR + 55 * MIN,
        resetAt: t + 3 * HOUR + 55 * MIN,
        lastSeenAt: t - 1 * DAY,
        hostId,
        hostName,
      },
      {
        id: `${hostId}-google-1`,
        provider: "google",
        accountKey: "mgo0000000000001",
        label: "Gemini 主号",
        maskedEmail: "ag***@example.com",
        plan: "Pro",
        isActive: true,
        switchable: true,
        status: "ok",
        primaryRemainPct: 95,
        primaryResetAt: t + 4 * HOUR + 42 * MIN,
        resetAt: t + 4 * HOUR + 42 * MIN,
        lastSeenAt: t - 3 * MIN,
        hostId,
        hostName,
      },
      {
        id: `${hostId}-google-2`,
        provider: "google",
        accountKey: "mgo0000000000002",
        label: "Gemini 备号",
        maskedEmail: "wo***@example.com",
        plan: "Ultra",
        isActive: false,
        switchable: true,
        status: "cooldown",
        primaryRemainPct: 0,
        primaryResetAt: t + 1 * HOUR + 25 * MIN,
        resetAt: t + 1 * HOUR + 25 * MIN,
        lastSeenAt: t - 5 * HOUR,
        hostId,
        hostName,
      },
    ];
    mobileMockAccountsByHost.set(hostId, list);
  }
  return list;
}

export function buildMockQuotaSets(nowMs: number): {
  googleBars: AgentQuotaBar[];
  anthropicBars: AgentQuotaBar[];
  openaiBars: AgentQuotaBar[];
  antigravityBars: AgentQuotaBar[];
} {
  const googleBars: AgentQuotaBar[] = [
    {
      provider: "google",
      account: "us***@example.com",
      label: "5 小时滑动窗口",
      usedPct: 5.0,
      resetAt: nowMs + 4 * HOUR + 49 * MIN,
      windowMinutes: QUOTA_WINDOW_5H_MINUTES,
      source: "omp",
    },
    {
      provider: "google",
      account: "us***@example.com",
      label: "7 天周额度",
      usedPct: 3.0,
      resetAt: nowMs + 6 * DAY + 23 * HOUR,
      windowMinutes: QUOTA_WINDOW_7D_MINUTES,
      source: "omp",
    },
  ];
  const anthropicBars: AgentQuotaBar[] = [
    {
      provider: "anthropic",
      account: "us***@example.com",
      label: "5 小时滑动窗口",
      usedPct: 34.5,
      resetAt: nowMs + 2 * HOUR + 18 * MIN,
      windowMinutes: QUOTA_WINDOW_5H_MINUTES,
      source: "claude",
    },
    {
      provider: "anthropic",
      account: "us***@example.com",
      label: "7 天周额度",
      usedPct: 18.0,
      resetAt: nowMs + 4 * DAY,
      windowMinutes: QUOTA_WINDOW_7D_MINUTES,
      source: "claude",
    },
  ];
  const openaiBars: AgentQuotaBar[] = [
    {
      provider: "openai",
      account: "us***@example.com",
      label: "5 小时滑动窗口",
      usedPct: 12.0,
      resetAt: nowMs + 3 * HOUR + 25 * MIN,
      windowMinutes: QUOTA_WINDOW_5H_MINUTES,
      source: "codex",
    },
    {
      provider: "openai",
      account: "us***@example.com",
      label: "7 天周额度",
      usedPct: 24.5,
      resetAt: nowMs + 5 * DAY + 11 * HOUR,
      windowMinutes: QUOTA_WINDOW_7D_MINUTES,
      source: "codex",
    },
  ];
  const antigravityBars: AgentQuotaBar[] = [
    {
      provider: "google-antigravity",
      account: "us***@example.com",
      label: "Gemini Models",
      usedPct: 5.0,
      resetAt: nowMs + 4 * HOUR + 42 * MIN,
      note: "Antigravity OAuth",
      windowMinutes: QUOTA_WINDOW_5H_MINUTES,
      source: "agy",
      originProvider: "antigravity",
      focusTier: "primary",
    },
    {
      provider: "antigravity-claude",
      account: "us***@example.com",
      label: "Claude and GPT Models",
      usedPct: 28.0,
      resetAt: nowMs + 3 * HOUR + 15 * MIN,
      note: "Antigravity OAuth",
      windowMinutes: QUOTA_WINDOW_5H_MINUTES,
      source: "agy",
      originProvider: "antigravity",
      focusTier: "secondary",
    },
  ];
  return { googleBars, anthropicBars, openaiBars, antigravityBars };
}

export function buildMockQuotasForAgent(agent: Agent | undefined, nowMs: number): AgentQuotaBar[] {
  if (!agent || agent.isShell) return [];
  const model = agent.model?.trim() ?? "";
  if (model && API_KEY_MODEL_RE.test(model)) return [];
  const canonical = canonicalUnifloHarnessId(agent.harness) ?? agent.harness.trim().toLowerCase();
  const { googleBars, anthropicBars, openaiBars, antigravityBars } = buildMockQuotaSets(nowMs);

  if (canonical === "antigravity") return sortQuotasForAgent(antigravityBars, agent.harness, model || undefined);
  if (canonical === "codex") return sortQuotasForAgent(openaiBars, agent.harness, model || undefined);
  if (canonical === "claude") return sortQuotasForAgent(anthropicBars, agent.harness, model || undefined);
  if (canonical === "gemini") return sortQuotasForAgent(googleBars, agent.harness, model || undefined);
  if (canonical === "omp" || canonical === "pi") {
    return sortQuotasForAgent([...googleBars, ...anthropicBars, ...openaiBars], agent.harness, model || undefined);
  }
  return [];
}

export function buildMockHostMetrics(
  hostId: string,
  hostIds: { hostB: string; hostC: string },
  sampledAt: number,
): HostMetrics {
  const tick = ++mockMetricsTick;
  if (hostId === hostIds.hostB) {
    const cpuUsage = Math.max(10, Math.min(96, Math.round((49 + mockMetricWave(tick, 8)) * 10) / 10));
    const memTotal = 64 * MOCK_GIB;
    const memUsed = Math.round((39.2 + mockMetricWave(tick + 1, 1.3)) * MOCK_GIB);
    const gpuTemp = Math.round((64.0 + mockMetricWave(tick, 2.4)) * 10) / 10;
    return {
      sampledAt,
      uptimeSec: 18 * 86_400 + 4 * 3_600 + tick * 2,
      cpu: {
        cores: 16,
        model: "AMD EPYC 7763",
        usagePct: cpuUsage,
        loadAvg: [
          Math.round((3.2 + mockMetricWave(tick, 0.35)) * 100) / 100,
          Math.round((2.95 + mockMetricWave(tick, 0.2)) * 100) / 100,
          2.7,
        ],
      },
      memory: {
        totalBytes: memTotal,
        usedBytes: memUsed,
        availableBytes: Math.max(0, memTotal - memUsed),
        swapTotalBytes: 8 * MOCK_GIB,
        swapUsedBytes: Math.round(420 * MOCK_MIB),
      },
      disks: [
        { mount: "/", totalBytes: 500 * MOCK_GIB, usedBytes: 310 * MOCK_GIB, availableBytes: 190 * MOCK_GIB, usagePct: 62 },
        { mount: "/data", totalBytes: 2000 * MOCK_GIB, usedBytes: 1580 * MOCK_GIB, availableBytes: 420 * MOCK_GIB, usagePct: 79 },
      ],
      temperatures: [
        { label: "CPU Package", celsius: Math.round((62.0 + mockMetricWave(tick, 2.1)) * 10) / 10 },
        { label: "NVMe SSD", celsius: Math.round((45.0 + mockMetricWave(tick + 1, 1.1)) * 10) / 10 },
      ],
      gpus: [
        {
          name: "NVIDIA GeForce RTX 4090",
          usagePct: Math.max(6, Math.min(98, Math.round(54 + mockMetricWave(tick + 2, 10)))),
          memoryUsedBytes: Math.round((10.2 + mockMetricWave(tick, 0.5)) * MOCK_GIB),
          memoryTotalBytes: 24 * MOCK_GIB,
          temperatureC: gpuTemp,
        },
      ],
      thermalState: "nominal",
    };
  }

  if (hostId === hostIds.hostC) {
    const cpuUsage = Math.max(8, Math.min(95, Math.round((35 + mockMetricWave(tick, 6.5)) * 10) / 10));
    const memTotal = 48 * MOCK_GIB;
    const memUsed = Math.round((24.6 + mockMetricWave(tick + 2, 1.0)) * MOCK_GIB);
    return {
      sampledAt,
      uptimeSec: 6 * 86_400 + 9 * 3_600 + tick * 2,
      cpu: { cores: 14, model: "Intel Core i9-14900K", usagePct: cpuUsage, loadAvg: [2.1, 1.9, 1.7] },
      memory: {
        totalBytes: memTotal,
        usedBytes: memUsed,
        availableBytes: Math.max(0, memTotal - memUsed),
        swapTotalBytes: 4 * MOCK_GIB,
        swapUsedBytes: Math.round(180 * MOCK_MIB),
      },
      disks: [{ mount: "/", totalBytes: 1000 * MOCK_GIB, usedBytes: 540 * MOCK_GIB, availableBytes: 460 * MOCK_GIB, usagePct: 54 }],
      temperatures: [{ label: "CPU Package", celsius: Math.round((56.4 + mockMetricWave(tick, 2.0)) * 10) / 10 }],
      gpus: [
        {
          name: "NVIDIA RTX 4080 Super",
          usagePct: Math.max(4, Math.min(95, Math.round(31 + mockMetricWave(tick + 1, 8)))),
          memoryUsedBytes: Math.round(5.4 * MOCK_GIB),
          memoryTotalBytes: 16 * MOCK_GIB,
          temperatureC: Math.round((54.0 + mockMetricWave(tick, 1.8)) * 10) / 10,
        },
      ],
      thermalState: "nominal",
    };
  }

  const cpuUsage = Math.max(6, Math.min(94, Math.round((24 + mockMetricWave(tick, 5.2)) * 10) / 10));
  const memTotal = 36 * MOCK_GIB;
  const memUsed = Math.round((18.0 + mockMetricWave(tick + 1, 0.7)) * MOCK_GIB);
  return {
    sampledAt,
    uptimeSec: 3 * 86_400 + 11 * 3_600 + tick * 2,
    cpu: {
      cores: 12,
      model: "Apple M3 Pro",
      usagePct: cpuUsage,
      loadAvg: [
        Math.round((1.8 + mockMetricWave(tick, 0.28)) * 100) / 100,
        Math.round((1.55 + mockMetricWave(tick, 0.18)) * 100) / 100,
        1.38,
      ],
    },
    memory: {
      totalBytes: memTotal,
      usedBytes: memUsed,
      availableBytes: Math.max(0, memTotal - memUsed),
      swapTotalBytes: 2 * MOCK_GIB,
      swapUsedBytes: Math.round(256 * MOCK_MIB),
    },
    disks: [
      { mount: "/", totalBytes: 1000 * MOCK_GIB, usedBytes: 620 * MOCK_GIB, availableBytes: 380 * MOCK_GIB, usagePct: 62 },
      { mount: "/Volumes/Projects", totalBytes: 2000 * MOCK_GIB, usedBytes: 980 * MOCK_GIB, availableBytes: 1020 * MOCK_GIB, usagePct: 49 },
    ],
    temperatures: [
      { label: "CPU Die", celsius: Math.round((52.0 + mockMetricWave(tick, 1.7)) * 10) / 10 },
      { label: "GPU Die", celsius: Math.round((47.8 + mockMetricWave(tick + 2, 1.4)) * 10) / 10 },
    ],
    gpus: [
      {
        name: "Apple M3 Pro GPU",
        usagePct: Math.max(4, Math.min(92, Math.round(21 + mockMetricWave(tick + 3, 6)))),
        memoryUsedBytes: Math.round(3.8 * MOCK_GIB),
        memoryTotalBytes: 27 * MOCK_GIB,
        temperatureC: Math.round((47.8 + mockMetricWave(tick + 2, 1.4)) * 10) / 10,
      },
    ],
    batteryPct: 84,
    thermalState: "nominal",
  };
}
