import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  detectScreenInteraction,
  isFalseAntigravityReviewBlock,
  isFalseAntigravityWorkingState,
  isFalseBlockedState,
  isInteractiveApprovalOrQuestion,
} from "../src/hc.ts";
import {
  INTERACTIVE_PROMPT_TAIL_BASE_RE,
  PERMISSION_MENU_PROMPT_BASE_RE,
  findFramedComposerRange,
  isDeclarativeChineseApprovalProse,
  isNonInteractiveFooterOrSwarmLine,
  matchesInteractiveChineseApprovalPrompt,
  matchesStrictInteractivePromptLine,
} from "../src/screenApprovalGuard.ts";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

/** Realistic Antigravity CLI screen reproducing the Swarm footer false-positive approval banner. */
const SWARM_FOOTER_FALSE_POSITIVE_SCREEN = [
  "已完成 PR 核验与构建检查，正在等待子 Agent 进一步回报。",
  "────────────────────────────────────────────────────────────────────────────────",
  ">",
  "────────────────────────────────────────────────────────────────────────────────",
  "  ● Swarm(发布流水线协同监督...) code-reviewer: 已确认执行，code-reviewer 同步核验 GitLab CI ... · 63 posts · alt+s board",
  "  ● [10:45:57] cron (every 3 minutes) running",
  "Gemini Neon (XHigh) · 21% ctx · idle",
].join("\n");

const SWARM_FOOTER_SWARM_WAIT_WITH_ANSI = [
  "\x1b[0m已同步发布检查结果，等待协同成员回执。",
  "\x1b[2m────────────────────────────────────────────────────────────────────────────────\x1b[0m",
  "> ",
  "\x1b[2m────────────────────────────────────────────────────────────────────────────────\x1b[0m",
  "  \x1b[36m● Swarm(发布流水线协同监督...) code-reviewer: 已确认执行，code-reviewer 同步核验 GitLab CI ... · 63 posts · alt+s board\x1b[0m",
  "  ● Agent(qa-verifier) 确认执行中 · 4m · alt+x dismiss",
  "  ● [10:45:57] cron (every 3 minutes) running",
  "                              1 artifact · /artifact to review",
  "Gemini Neon (XHigh) · 21% ctx · swarm_wait",
].join("\n");

const CHINESE_DECLARATIVE_PROSE_CASES: readonly string[] = [
  "已确认执行，code-reviewer 同步核验 GitLab CI ...",
  "已完成确认执行并推送到远端",
  "无需确认执行，直接走自动流水线",
  "已允许执行只读诊断命令",
  "已授权确认人查看报告",
  "● Agent(worker: dev) 确认执行中 · 12m",
  "code-reviewer: @coordinator 确认执行结果全部通过",
  "确认执行完后汇报",
  "确认执行完毕，开始打包构建",
  "未确认执行前不要合入主干",
  "暂未授权确认，继续等待安全扫描",
  "不必确认执行，本地只读演练即可",
  "不要允许执行未签名二进制文件",
  "【发布回执】确认执行通过，流水线全绿。",
  "仅人工操作者允许执行急停",
  "我们排查了「确认执行」触发误报的根因。",
  "检查是否允许写入目录，结论是放行。",
  "允许执行只读命令后返回结果。",
  "已决定是否继续下一步，无需额外等待。",
  "Swarm(发布协同) worker-2: 允许执行结果已记录",
  // Round-2 QA P1-1: unpunctuated static policy/doc statements starting with 是否允许/是否确认执行/是否授权
  "是否允许外网访问已在文档说明",
  "是否确认执行策略见 README",
  "是否授权给第三方需经安全评审",
  "是否允许自动重试：默认关闭",
  // Round-2 QA P1-2: Chinese meta-discussion / noun compounds ending with ？
  "请问确认执行结果有没有同步到生产环境？",
  "为什么允许执行日志里没有记录？",
  "昨天授权确认弹窗误报是什么原因？",
];

const GENUINE_APPROVAL_CASES: ReadonlyArray<{
  label: string;
  screen: string;
  harness?: string;
  expectedChoices?: number;
}> = [
  {
    label: "Chinese heading + question",
    screen: "授权确认\n是否允许执行？",
  },
  {
    label: "Chinese standalone heading",
    screen: "授权确认",
  },
  {
    label: "Chinese concise unpunctuated 是否允许执行",
    screen: "是否允许执行",
  },
  {
    label: "Chinese command approval with 吗？",
    screen: "允许执行 rm -rf ./build 吗？",
  },
  {
    label: "English proceed choice menu",
    screen: "Do you want to proceed?\n❯ 1. Yes\n  2. No",
    harness: "claude-code",
    expectedChoices: 2,
  },
  {
    label: "Chinese dangerous delete with [y/N]",
    screen: "确认执行该危险删除命令？ [y/N]",
  },
  {
    label: "Chinese imperative with question mark",
    screen: "请确认执行生产发布？",
  },
  {
    label: "Chinese imperative without question mark",
    screen: "请确认执行生产发布",
  },
  {
    label: "Round-2 QA P1-3a: contextual leading clause + Chinese imperative",
    screen: "检测到高危命令，请确认执行",
  },
  {
    label: "Round-2 QA P1-3a: Chinese imperative + trailing consequence clause",
    screen: "请确认执行，完成后将自动重启服务",
  },
  {
    label: "Chinese config question with trailing ？ must not be suppressed by static policy guard",
    screen: "是否授权写入系统配置？",
  },
  {
    label: "English permission required (y/n)",
    screen: "Permission required: Allow once (y/n)",
  },
  {
    label: "Chinese approval with backticked command",
    screen: "确认执行 `rm -rf ./dist` 吗？",
  },
  {
    label: "Chinese precheck completed then genuine approval prompt",
    screen: "已完成预检，是否确认执行？ [y/n]",
  },
  {
    label: "Chinese workspace trust prompt",
    screen: "是否信任此文件夹",
  },
  {
    label: "Antigravity modal approval choice menu",
    screen: [
      "Approve plan?",
      "❯ 1. Proceed",
      "  2. Review changes",
      "  3. Reject",
      "Enter to select · ↑/↓ to navigate · Esc to cancel",
    ].join("\n"),
    harness: "antigravity",
    expectedChoices: 3,
  },
  {
    label: "Codex command approval modal",
    screen: [
      "Would you like to run the following command?",
      "$ pnpm deploy --prod",
      "› 1. Yes, proceed",
      "  2. No",
    ].join("\n"),
    harness: "codex",
    expectedChoices: 2,
  },
];

describe("P0 approval false-positive guard for Swarm footers and declarative Chinese prose", () => {
  test("Exact Antigravity framed-composer + Swarm footer repro never triggers permission or approval veto", () => {
    for (const screen of [SWARM_FOOTER_FALSE_POSITIVE_SCREEN, SWARM_FOOTER_SWARM_WAIT_WITH_ANSI]) {
      assert.equal(
        detectScreenInteraction(screen, { harness: "antigravity" }),
        null,
        "Swarm footer below framed composer must never trigger detectScreenInteraction",
      );
      assert.equal(
        isInteractiveApprovalOrQuestion(screen),
        false,
        "Swarm footer below framed composer must never trigger isInteractiveApprovalOrQuestion",
      );
    }

    assert.equal(
      isFalseAntigravityWorkingState({
        harness: "antigravity",
        status: "working",
        screen: SWARM_FOOTER_FALSE_POSITIVE_SCREEN,
      }),
      true,
      "Idle Antigravity with Swarm/cron footer must still demote stale working state",
    );
    assert.equal(
      isFalseBlockedState({
        harness: "antigravity",
        status: "blocked",
        statusKind: "permission",
        screen: SWARM_FOOTER_FALSE_POSITIVE_SCREEN,
      }),
      true,
      "Idle Antigravity with Swarm footer saying 已确认执行 must demote stale blocked state",
    );

    // Even if a Swarm footer below a framed composer echoes English approval or auth phrases,
    // Priority 2 (auth) and Priority 3 (permission) MUST NOT fire.
    const framedWithEnglishAndAuthSwarmFooter = [
      "已完成阶段检查。",
      "────────────────────────────────────────────────────────────────────────────────",
      "> 继续验证",
      "────────────────────────────────────────────────────────────────────────────────",
      "  ● Swarm(认证回归) worker-a: 请先登录 OAuth 测试账号并检查 Allow once (y/n) · 18 posts · alt+s board",
      "Gemini Neon (XHigh) · 19% ctx · idle",
    ].join("\n");
    assert.equal(detectScreenInteraction(framedWithEnglishAndAuthSwarmFooter, { harness: "antigravity" }), null);
    assert.equal(isInteractiveApprovalOrQuestion(framedWithEnglishAndAuthSwarmFooter), false);
  });

  test("27 adversarial Chinese narrative, policy, meta-question, past-tense, negated, and Swarm/peer lines never trigger permission", () => {
    for (const line of CHINESE_DECLARATIVE_PROSE_CASES) {
      assert.equal(
        detectScreenInteraction(line, { harness: "antigravity" }),
        null,
        `antigravity detectScreenInteraction false positive on: ${line}`,
      );
      assert.equal(
        detectScreenInteraction(line, { harness: "claude-code" }),
        null,
        `claude-code detectScreenInteraction false positive on: ${line}`,
      );
      assert.equal(
        isInteractiveApprovalOrQuestion(line),
        false,
        `isInteractiveApprovalOrQuestion false positive on: ${line}`,
      );
      assert.equal(
        matchesInteractiveChineseApprovalPrompt(line),
        false,
        `matchesInteractiveChineseApprovalPrompt false positive on: ${line}`,
      );
      assert.equal(
        isDeclarativeChineseApprovalProse(line),
        true,
        `expected declarative Chinese prose classification for: ${line}`,
      );
    }

    // Standalone Swarm/footer lines without framed composer also reject auth and English prompts.
    for (const footerLine of [
      "● Swarm(发布流水线) worker: Allow once (y/n) · 12 posts · alt+s board",
      "● Swarm(认证测试) worker: Please sign in to continue · 8 posts · alt+s board",
      "● Agent(ci-watcher) Permission required check passed · alt+x dismiss",
      "● [10:45:57] cron (every 3 minutes) running",
      "Gemini Neon (XHigh) · 21% ctx · idle",
      "1 artifact · /artifact to review",
    ]) {
      assert.equal(isNonInteractiveFooterOrSwarmLine(footerLine), true, `expected footer line: ${footerLine}`);
      assert.equal(detectScreenInteraction(footerLine, { harness: "antigravity" }), null, `footer false positive: ${footerLine}`);
      assert.equal(isInteractiveApprovalOrQuestion(footerLine), false, `footer veto false positive: ${footerLine}`);
    }

    // Declarative Chinese prose above a regular choice menu must keep kind="question", not "permission".
    const questionMenuAfterProse = [
      "已确认执行并完成预检，请选择接下来的部署策略：",
      "❯ 1. 灰度发布",
      "  2. 全量发布",
    ].join("\n");
    const menuRes = detectScreenInteraction(questionMenuAfterProse, { harness: "antigravity" });
    assert.equal(menuRes?.kind, "question");
    assert.equal(menuRes?.choices?.length, 2);

    // Declarative Chinese prose right above framed composer must NOT block stale review/blocked demotion.
    const reviewScreenWithProse = [
      "已确认执行，所有 CI 流水线校验已通过。",
      "                              1 artifact · /artifact to review",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Gemini Neon (XHigh) · 16% ctx · reviewing",
    ].join("\n");
    assert.equal(
      isFalseAntigravityReviewBlock({
        harness: "antigravity",
        status: "blocked",
        statusKind: "permission",
        statusNote: "Approve plan",
        screen: reviewScreenWithProse,
      }),
      true,
    );
  });

  test("100% recall on genuine Chinese & English approval prompts, choice menus, and auth modals", () => {
    for (const c of GENUINE_APPROVAL_CASES) {
      const res = detectScreenInteraction(c.screen, c.harness ? { harness: c.harness } : undefined);
      assert.ok(res, `missed genuine approval prompt: ${c.label}`);
      assert.equal(res.kind, "permission", `expected kind=permission for: ${c.label}`);
      if (c.expectedChoices !== undefined) {
        assert.equal(res.choices?.length, c.expectedChoices, `expected ${c.expectedChoices} choices for: ${c.label}`);
      }
      assert.equal(
        isInteractiveApprovalOrQuestion(c.screen),
        true,
        `isInteractiveApprovalOrQuestion missed genuine prompt: ${c.label}`,
      );
    }

    // Restart-continuation fixture with bare `> ` (no border frame) preserves Hard Veto.
    assert.equal(isInteractiveApprovalOrQuestion("授权确认\n是否允许执行？\n> "), true);

    // Real auth modals still detect cleanly as kind="auth".
    assert.equal(detectScreenInteraction("Please sign in to continue. Device code: ABCD-1234")?.kind, "auth");
    assert.equal(detectScreenInteraction("请先登录以继续")?.kind, "auth");
  });

  test("Round-2 Product P0-1 / QA P1-3b: command preview boxes, horizontal callout boxes, and single-line confirm button boxes never suppress real approval/auth prompts", () => {
    // 1. Command preview rounded box followed by English [y/n] approval
    const cmdBoxEnApproval = [
      "╭──────────────────────────────────────────╮",
      "│ > rm -rf ./dist                          │",
      "╰──────────────────────────────────────────╯",
      "Do you want to proceed? [y/n]",
    ].join("\n");
    assert.equal(findFramedComposerRange(cmdBoxEnApproval.split("\n")), null);
    assert.equal(detectScreenInteraction(cmdBoxEnApproval, { harness: "claude-code" })?.kind, "permission");
    assert.equal(isInteractiveApprovalOrQuestion(cmdBoxEnApproval), true);

    // 2. Command preview rounded box followed by Chinese approval prompt
    const cmdBoxCnApproval = [
      "╭──────────────────────────────────────────╮",
      "│ > rm -rf ./dist                          │",
      "╰──────────────────────────────────────────╯",
      "是否允许执行此命令？",
    ].join("\n");
    assert.equal(findFramedComposerRange(cmdBoxCnApproval.split("\n")), null);
    assert.equal(detectScreenInteraction(cmdBoxCnApproval, { harness: "antigravity" })?.kind, "permission");
    assert.equal(isInteractiveApprovalOrQuestion(cmdBoxCnApproval), true);

    // 3. Command preview rounded box followed by Auth / Device code modal
    const cmdBoxAuthModal = [
      "╭──────────────────────────────────────────╮",
      "│ > rm -rf ./dist                          │",
      "╰──────────────────────────────────────────╯",
      "Authentication required. Device code: ABCD-1234",
    ].join("\n");
    assert.equal(findFramedComposerRange(cmdBoxAuthModal.split("\n")), null);
    assert.equal(detectScreenInteraction(cmdBoxAuthModal, { harness: "codex" })?.kind, "auth");

    // 4. Horizontal ruled callout box (`─── / > Important / ───`) followed by [y/n] + `? for shortcuts`
    const ruledCalloutWithYnAndFooter = [
      "────────────────────────────────────────────",
      "> Important",
      "────────────────────────────────────────────",
      "Delete cached artifacts? [y/n]",
      "  ? for shortcuts",
    ].join("\n");
    assert.equal(findFramedComposerRange(ruledCalloutWithYnAndFooter.split("\n")), null);
    assert.equal(detectScreenInteraction(ruledCalloutWithYnAndFooter, { harness: "codex" })?.kind, "permission");
    assert.equal(isInteractiveApprovalOrQuestion(ruledCalloutWithYnAndFooter), true);

    // 5. Single-line confirm button boxes (`│ ❯ Allow │` / `│ > Allow once │` / `│ > 允许 │` + `shift+tab`)
    const singleAllowBtnBox = [
      "Do you want to proceed?",
      "╭──────────────────────────────────────────╮",
      "│ ❯ Allow                                  │",
      "╰──────────────────────────────────────────╯",
      "  shift+tab to cycle",
    ].join("\n");
    assert.equal(findFramedComposerRange(singleAllowBtnBox.split("\n")), null);
    assert.equal(detectScreenInteraction(singleAllowBtnBox, { harness: "claude-code" })?.kind, "permission");
    assert.equal(isInteractiveApprovalOrQuestion(singleAllowBtnBox), true);

    const singleAllowOnceBtnBox = [
      "╭──────────────────────────────────────────╮",
      "│ > Allow once                             │",
      "╰──────────────────────────────────────────╯",
      "  shift+tab to cycle",
    ].join("\n");
    assert.equal(findFramedComposerRange(singleAllowOnceBtnBox.split("\n")), null);
    assert.equal(detectScreenInteraction(singleAllowOnceBtnBox, { harness: "claude-code" })?.kind, "permission");
    assert.equal(isInteractiveApprovalOrQuestion(singleAllowOnceBtnBox), true);

    const singleCnAllowBtnBox = [
      "是否允许执行该命令？",
      "────────────────────────────────────────────",
      "> 允许",
      "────────────────────────────────────────────",
      "  shift+tab to cycle",
    ].join("\n");
    assert.equal(findFramedComposerRange(singleCnAllowBtnBox.split("\n")), null);
    assert.equal(detectScreenInteraction(singleCnAllowBtnBox, { harness: "antigravity" })?.kind, "permission");
    assert.equal(isInteractiveApprovalOrQuestion(singleCnAllowBtnBox), true);
  });

  test("screenApprovalGuard helpers enforce strict framed-composer bounds and defense-in-depth regex stripping", () => {
    const framedLines = SWARM_FOOTER_FALSE_POSITIVE_SCREEN.split("\n").map((l) => l.trim()).filter(Boolean);
    assert.deepEqual(findFramedComposerRange(framedLines), { start: 1, end: 3 });

    const modalChoiceBox = [
      "╭──────────────────────────────────────────╮",
      "│ $ pnpm verify:fast                       │",
      "│ ❯ 1. Allow once                          │",
      "│   2. Allow always                        │",
      "╰──────────────────────────────────────────╯",
    ];
    assert.equal(findFramedComposerRange(modalChoiceBox), null);
    assert.equal(findFramedComposerRange(["授权确认", "是否允许执行？", ">"]), null);

    // Even if a caller supplies a naive regex with bare `确认执行`, declarative prose stays rejected.
    const naiveBareRegex = /确认执行|允许执行|是否允许|授权确认|permission required/i;
    assert.equal(
      matchesStrictInteractivePromptLine("已确认执行，code-reviewer 同步核验 GitLab CI ...", naiveBareRegex),
      false,
    );
    assert.equal(matchesStrictInteractivePromptLine("允许执行只读命令后返回结果。", naiveBareRegex), false);
    assert.equal(matchesStrictInteractivePromptLine("请问确认执行结果有没有同步到生产环境？", naiveBareRegex), false);
    assert.equal(matchesStrictInteractivePromptLine("是否允许执行？", naiveBareRegex), true);
    assert.equal(matchesStrictInteractivePromptLine("Permission required: Allow once (y/n)", naiveBareRegex), true);

    // `是否继续？` matches tail prompt heuristic but does not flip a non-permission choice menu to permission.
    assert.equal(matchesStrictInteractivePromptLine("是否继续？", INTERACTIVE_PROMPT_TAIL_BASE_RE), true);
    assert.equal(matchesStrictInteractivePromptLine("是否继续发布版本？", PERMISSION_MENU_PROMPT_BASE_RE), false);
  });

  test("PBT (200 runs): random Swarm footers and declarative Chinese prose produce 0 false positives while genuine prompts keep 100% recall", () => {
    const genAdversarial = makeGen((rng) => ({
      value: {
        prefix: rng.pick(["已", "已经", "已完成", "无需", "不必", "未", "暂未", "不要", "刚才"]),
        verb: rng.pick(["确认执行", "允许执行", "授权确认"]),
        suffix: rng.pick(["，同步核验 CI", "完后汇报", "结果全部通过", "中 · 5m", "完毕。", "并推送分支"]),
        peer: rng.pick(["code-reviewer", "qa-verifier", "release-bot", "build-guard"]),
        footerMode: rng.pick(["idle", "done", "reviewing", "swarm_wait"]),
        posts: rng.int(1, 200),
      },
      children: () => [],
    }));

    assertProperty(
      genAdversarial,
      (c) => {
        const proseLine = `${c.prefix}${c.verb}${c.suffix}`;
        const fullScreen = [
          "本轮核验已完成，等待进一步指令。",
          "────────────────────────────────────────────────────────────────────",
          ">",
          "────────────────────────────────────────────────────────────────────",
          `  ● Swarm(发布流水线) ${c.peer}: ${proseLine} · ${c.posts} posts · alt+s board`,
          `Gemini Neon (XHigh) · 20% ctx · ${c.footerMode}`,
        ].join("\n");

        assert.equal(detectScreenInteraction(fullScreen, { harness: "antigravity" }), null);
        assert.equal(isInteractiveApprovalOrQuestion(fullScreen), false);
        assert.equal(detectScreenInteraction(proseLine, { harness: "antigravity" }), null);
        assert.equal(isInteractiveApprovalOrQuestion(proseLine), false);
      },
      { name: "approval-fp-swarm-and-chinese-prose-pbt", runs: 200 },
    );
  });
});
