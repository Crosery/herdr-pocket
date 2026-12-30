import assert from "node:assert/strict";
import test from "node:test";
import {
  EMPTY_QUICK_TASK_TITLE_MESSAGE,
  formatInvalidQuickTaskDateMessage,
  parseQuickTaskInput,
} from "../src/lib/quickTaskCommand.ts";
import { addDaysToDateKey } from "../src/lib/taskBoardStore.ts";

const TODAY = "2026-12-30";
const parse = (input: string, allowBareText = false) =>
  parseQuickTaskInput(input, { todayKey: TODAY, addDays: addDaysToDateKey, allowBareText });

test("T-077 QuickTask 1: all 7 positive controls (zh prefix, slash, leading urgency, specific ISO date, empty guard)", () => {
  assert.deepEqual(parse("记明天任务：检查线路"), {
    kind: "task",
    isSlash: false,
    title: "检查线路",
    dateKey: "2026-12-31",
    priority: "p1",
  });
  assert.deepEqual(parse("/task 后天 送审 P2"), {
    kind: "task",
    isSlash: true,
    title: "送审",
    dateKey: "2027-01-01",
    priority: "p2",
  });
  assert.deepEqual(parse("/todo 明天 紧急 核实回款"), {
    kind: "task",
    isSlash: true,
    title: "核实回款",
    dateKey: "2026-12-31",
    priority: "p0",
  });
  assert.deepEqual(parse("/task 2027-02-28 对账 P0"), {
    kind: "task",
    isSlash: true,
    title: "对账",
    dateKey: "2027-02-28",
    priority: "p0",
  });
  assert.deepEqual(parse("记大后天任务：寄出三份资料"), {
    kind: "task",
    isSlash: false,
    title: "寄出三份资料",
    dateKey: "2027-01-02",
    priority: "p1",
  });
  assert.deepEqual(parse("/task 明天 扫描报销单 P0"), {
    kind: "task",
    isSlash: true,
    title: "扫描报销单",
    dateKey: "2026-12-31",
    priority: "p0",
  });
  assert.deepEqual(parse("/task 明天 P0"), {
    kind: "empty_title",
    isSlash: true,
    message: EMPTY_QUICK_TASK_TITLE_MESSAGE,
  });
  for (const controlOnly of ["/task 紧急", "/task 明天 紧急", "/todo 明天 加急", "/task 明天 低优", "记明天任务：紧急", "记明天任务：P0"]) {
    assert.deepEqual(
      parse(controlOnly),
      {
        kind: "empty_title",
        isSlash: controlOnly.startsWith("/"),
        message: EMPTY_QUICK_TASK_TITLE_MESSAGE,
      },
      `control-only input without task body must return empty_title: ${controlOnly}`,
    );
  }
});

test("T-077 QuickTask 2: prose quotes & mid-sentence calendar numbers NEVER override explicit command date or get stripped from title", () => {
  assert.deepEqual(parse("记今天任务：回复“明天几点出发？”"), {
    kind: "task",
    isSlash: false,
    title: "回复“明天几点出发？”",
    dateKey: TODAY,
    priority: "p1",
  });
  assert.deepEqual(parse("记明天任务：准备《后天的分享》"), {
    kind: "task",
    isSlash: false,
    title: "准备《后天的分享》",
    dateKey: "2026-12-31",
    priority: "p1",
  });
  assert.deepEqual(parse("/task 今天 复核 2027-01-01 的订单 P1"), {
    kind: "task",
    isSlash: true,
    title: "复核 2027-01-01 的订单",
    dateKey: TODAY,
    priority: "p1",
  });
  assert.deepEqual(parse("记今天任务：把旧海报中的 2027-05-01 改成 5月2日"), {
    kind: "task",
    isSlash: false,
    title: "把旧海报中的 2027-05-01 改成 5月2日",
    dateKey: TODAY,
    priority: "p1",
  });
  // Additional quote styles & locked-date leading literal date
  assert.deepEqual(parse("记今天任务：整理「大后天复盘」和『后天议程』"), {
    kind: "task",
    isSlash: false,
    title: "整理「大后天复盘」和『后天议程』",
    dateKey: TODAY,
    priority: "p1",
  });
  assert.deepEqual(parse("记今天任务：2027-05-01 活动素材校对"), {
    kind: "task",
    isSlash: false,
    title: "2027-05-01 活动素材校对",
    dateKey: TODAY,
    priority: "p1",
  });
  // Bare chip text with leading control date + mid-body literal date
  assert.deepEqual(parse("明天 复核 2027-08-08 账单 P2", true), {
    kind: "task",
    isSlash: false,
    title: "复核 2027-08-08 账单",
    dateKey: "2026-12-31",
    priority: "p2",
  });
});

test("T-077 QuickTask 3: quoted P0, negations, compound nouns & 置顶 NEVER trigger false P0, and explicit trailing P-tag beats leading zh urgency", () => {
  assert.deepEqual(parse("/task 今天 给“P0 指标说明”找错字 P2"), {
    kind: "task",
    isSlash: true,
    title: "给“P0 指标说明”找错字",
    dateKey: TODAY,
    priority: "p2",
  });
  assert.deepEqual(parse("/task 今天 核对排期，不紧急 P2"), {
    kind: "task",
    isSlash: true,
    title: "核对排期，不紧急",
    dateKey: TODAY,
    priority: "p2",
  });
  assert.deepEqual(parse("/task 今天 不用立刻交报告 P1"), {
    kind: "task",
    isSlash: true,
    title: "不用立刻交报告",
    dateKey: TODAY,
    priority: "p1",
  });
  assert.deepEqual(parse("/task 今天 更新紧急联系人名单 P1"), {
    kind: "task",
    isSlash: true,
    title: "更新紧急联系人名单",
    dateKey: TODAY,
    priority: "p1",
  });

  // Even WITHOUT any trailing P1/P2 override, prose negations/compounds/quotes stay p1 (never p0)
  for (const body of [
    "给“P0 指标说明”找错字",
    "核对排期，不紧急",
    "非紧急需求整理",
    "不用立刻交报告",
    "不必立刻回复客户",
    "更新紧急联系人名单",
    "紧急联系人信息归档",
    "置顶周会公告排版",
    "确认文档标题“P0”",
    "排查型号XP0",
  ]) {
    const slashRes = parse(`/task 今天 ${body}`);
    assert.deepEqual(slashRes, {
      kind: "task",
      isSlash: true,
      title: body,
      dateKey: TODAY,
      priority: "p1",
    }, `slash prose must stay p1 & verbatim for: ${body}`);

    const bareRes = parse(body, true);
    assert.deepEqual(bareRes, {
      kind: "task",
      isSlash: false,
      title: body,
      dateKey: TODAY,
      priority: "p1",
    }, `bare chip text must stay p1 & verbatim for: ${body}`);
  }

  // Leading explicit priority vs leading zh urgency + trailing explicit override
  assert.deepEqual(parse("/todo 明天 加急 核对账单"), {
    kind: "task",
    isSlash: true,
    title: "核对账单",
    dateKey: "2026-12-31",
    priority: "p0",
  });
  assert.deepEqual(parse("/todo 明天 紧急 核实回款 P2"), {
    kind: "task",
    isSlash: true,
    title: "核实回款",
    dateKey: "2026-12-31",
    priority: "p2",
  });
});

test("T-077 QuickTask 4: invalid calendar dates (non-existent days, non-leap Feb 29, month 13/00) return invalid_date across slash, zh prefix & bare chip, while valid leap Feb 29 passes", () => {
  for (const [input, rawDate, isSlash, allowBare] of [
    ["/task 2027-02-30 报销", "2027-02-30", true, false],
    ["/todo 2027-02-29 非闰年报销 P1", "2027-02-29", true, false],
    ["/task 2026-04-31 月末结账", "2026-04-31", true, false],
    ["/task 2026-13-01 跨年盘点", "2026-13-01", true, false],
    ["/task 2026-00-10 测试", "2026-00-10", true, false],
    ["/task P0 2027-02-30 报销", "2027-02-30", true, false],
    ["记任务：2027-02-30 报销", "2027-02-30", false, false],
    ["2027-02-30 报销", "2027-02-30", false, true],
  ] as const) {
    const res = parse(input, allowBare);
    assert.deepEqual(res, {
      kind: "invalid_date",
      isSlash,
      rawDate,
      message: formatInvalidQuickTaskDateMessage(rawDate),
    }, `expected invalid_date for ${input}`);
  }

  // Valid leap year 2028-02-29 MUST be accepted cleanly
  assert.deepEqual(parse("/task 2028-02-29 闰年核对 P0"), {
    kind: "task",
    isSlash: true,
    title: "闰年核对",
    dateKey: "2028-02-29",
    priority: "p0",
  });
});
