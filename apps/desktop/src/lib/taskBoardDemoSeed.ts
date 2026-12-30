import type { TaskBoardState } from "./taskBoardStore";

export function buildTaskBoardDemoSeed(
  formatDateKey: (date?: Date | number) => string,
  addDaysToDateKey: (baseKey: string, deltaDays: number) => string,
): TaskBoardState {
  const today = formatDateKey();
  const tomorrow = addDaysToDateKey(today, 1);
  const day2 = addDaysToDateKey(today, 2);
  const now = Date.now();
  return {
    tasks: [
      {
        id: "demo-task-1",
        title: "核对多端额度窗口与 API 花费隔离",
        goal: "OAuth 订阅与 API Key 费用严格分离，同账号瞬态波动不丢失额度窗口",
        notes: "通过 HRP 通知后端与桌面端验证 OAuth 与 API Key 双视图",
        dateKey: today,
        status: "doing",
        priority: "p0",
        assigneeAgentKey: "dev-mac/hc:t6",
        assigneeLabel: "动态思考等级与模型变体",
        source: "hrp",
        dispatchedAt: now - 15 * 60_000,
        trace: {
          sessionSnapshot: {
            agentKey: "dev-mac/hc:t6",
            title: "动态思考等级与模型变体",
            harness: "codex",
            deviceId: "dev-mac",
            deviceName: "MacBook",
            capturedAt: now - 15 * 60_000,
          },
          messages: [
            { id: "tm-1", role: "hrp", text: "已通过 HRP 派发并启动同账号额度保持与切号 0-stale 回归验证。", ts: now - 15 * 60_000 },
          ],
          executionResult: "已完成 21/21 切号实测，正在补充同账号瞬态保护回归用例。",
          cloudSyncedAt: now - 5 * 60_000,
        },
        createdAt: now - 45 * 60_000,
        updatedAt: now - 15 * 60_000,
      },
      {
        id: "demo-task-2",
        title: "整理右上角工具栏收纳动画与日历看板验收",
        notes: "小羊助理自动从今日对话提取并排入今日日程",
        dateKey: today,
        scheduledTime: "10:30",
        triggerAssistant: true,
        status: "todo",
        priority: "p1",
        source: "assistant",
        createdAt: now - 20 * 60_000,
        updatedAt: now - 20 * 60_000,
      },
      {
        id: "demo-task-3",
        title: "上游 Issue #47 回归跟进与用户反馈回复",
        notes: "订阅自 GitHub Issues 上游源",
        dateKey: tomorrow,
        status: "review",
        priority: "p1",
        source: "upstream",
        sourceRef: "GitHub #47",
        createdAt: now - 60 * 60_000,
        updatedAt: now - 10 * 60_000,
      },
      {
        id: "demo-task-4",
        title: "补齐 HarmonyOS 与移动端主题一致性巡检",
        dateKey: day2,
        status: "todo",
        priority: "p2",
        source: "manual",
        createdAt: now - 90 * 60_000,
        updatedAt: now - 90 * 60_000,
      },
      {
        id: "demo-task-5",
        title: "评估新增 Claude / Codex 插件扩展能力",
        dateKey: "backlog",
        status: "todo",
        priority: "p2",
        source: "assistant",
        createdAt: now - 120 * 60_000,
        updatedAt: now - 120 * 60_000,
      },
    ],
    feeds: [
      {
        id: "feed-demo-issues",
        name: "Herdr Pocket Issues",
        kind: "github-issues",
        target: "Crosery/herdr-pocket",
        enabled: true,
        lastSyncedAt: now - 8 * 60_000,
        items: [
          {
            id: "gh-issue-47",
            feedId: "feed-demo-issues",
            title: "#47 非 OAuth 模式下额度过期提示与 API 花费展示",
            summary: "建议区分 OAuth 订阅窗口与 API Key 花费统计",
            url: "https://github.com/Crosery/herdr-pocket/issues/47",
            publishedAt: now - 3600_000,
            importedTaskId: "demo-task-3",
          },
          {
            id: "gh-issue-51",
            feedId: "feed-demo-issues",
            title: "#51 支持日历维度任务看板与上游 RSS 订阅导入",
            summary: "希望能拖拽调整日期并用 HRP 直接派发给运行中 Agent",
            url: "https://github.com/Crosery/herdr-pocket/issues/51",
            publishedAt: now - 1800_000,
          },
        ],
      },
    ],
  };
}
