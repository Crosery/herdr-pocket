import { onLang, t } from "./i18n";
import { bindTabKeys } from "./util";

type DemoMode = "approval" | "assistant" | "terminal" | "headline";
type StepKey = "initial" | "primary" | "secondary";
type HeadlineVersion = "original" | "proposal";

interface StepView {
  origin: string;
  context: string;
  tag: string;
  title: string;
  body: string;
  consoleText: string;
  primary: [string, StepKey];
  secondary: [string, StepKey];
  headline?: HeadlineVersion;
}

function buildScenarios(): {
  headlines: Record<HeadlineVersion, [string, string, string]>;
  modes: Record<DemoMode, Record<StepKey, StepView>>;
} {
  const headlines: Record<HeadlineVersion, [string, string, string]> = {
    original: [t("带上进度，", "Leave your desk."), t("不用带电脑", "Keep your flow"), t("。", ".")],
    proposal: [t("你先出门，", "Step away."), t("任务接着跑", "Let it run"), t("。", ".")],
  };

  const modes: Record<DemoMode, Record<StepKey, StepView>> = {
    approval: {
      initial: {
        origin: "workstation",
        context: "auth/callback.ts",
        tag: t("等待确认", "Needs review"),
        title: t("确认 OAuth state 空参数兼容策略？", "Approve OAuth empty-state policy?"),
        body: t("旧回调允许空 state 参数，点击按钮直接体验跨端拍板。", "Legacy callbacks allowed empty state. Decide right here."),
        consoleText: t(
          "待拍板 · auth/callback.ts\n1) 严格校验 state 并拒绝旧令牌（推荐）\n2) 开启 7 天兼容过渡期并记录告警",
          "Pending · auth/callback.ts\n1) Enforce strict state check & reject legacy tokens (Recommended)\n2) Enable 7-day compatibility window with audit logs",
        ),
        primary: [t("采用推荐：严格校验", "Approve strict check"), "primary"],
        secondary: [t("开启 7 天兼容期", "7-day compat"), "secondary"],
      },
      primary: {
        origin: "workstation",
        context: "auth/callback.ts",
        tag: t("已送达电脑", "Sent to host"),
        title: t("已批准严格校验 · 回归测试通过", "Strict policy approved · tests green"),
        body: t("你的决定已同步至 workstation，Agent 自动继续完成验证。", "Decision delivered to workstation. Verification passed automatically."),
        consoleText: t(
          "✓ 已写入策略：requireNonEmptyState = true\n✓ auth/callback.spec.ts  14 passed · 0 failed\n✓ state_replay_blocked · 等待合并",
          "✓ Applied: requireNonEmptyState = true\n✓ auth/callback.spec.ts  14 passed · 0 failed\n✓ state_replay_blocked · ready to merge",
        ),
        primary: [t("撤回并重选", "Undo & re-decide"), "initial"],
        secondary: [t("改用 7 天兼容期", "Switch to 7-day"), "secondary"],
      },
      secondary: {
        origin: "workstation",
        context: "auth/callback.ts",
        tag: t("过渡期已启", "Compat enabled"),
        title: t("已开启 7 天过渡期 · 告警日志就绪", "7-day compat window active"),
        body: t("先放行旧版客户端并记录来源，到期前小羊会自动提醒收口。", "Legacy clients stay online with telemetry; Xiaoyang schedules follow-up."),
        consoleText: t(
          "✓ compatWindowDays = 7 · auditEmptyState = true\n✓ 已在小羊日程登记：7 天后复查旧客户端占比",
          "✓ compatWindowDays = 7 · auditEmptyState = true\n✓ Reminder scheduled with Xiaoyang in 7 days",
        ),
        primary: [t("改用严格校验", "Switch to strict"), "primary"],
        secondary: [t("重新体验", "Reset"), "initial"],
      },
    },

    assistant: {
      initial: {
        origin: t("小羊助理", "Xiaoyang"),
        context: t("2 台电脑在线", "2 hosts online"),
        tag: t("跨机巡检", "Cross-host triage"),
        title: t("两台电脑现在哪件事最急？", "What needs attention across machines?"),
        body: t("小羊同时盯着多台电脑，不打断你，只在关键节点汇总。", "Xiaoyang watches every host and surfaces only blocking choices."),
        consoleText: t(
          "workstation · 1 项待确认（auth/callback.ts 策略选择）\nbuildbox    · 全部 42 项检查通过，等待发布放行",
          "workstation · 1 awaiting approval (auth/callback.ts)\nbuildbox    · 42/42 release checks passed, ready to publish",
        ),
        primary: [t("先暂停发布，优先处理待确认", "Hold release & prioritize"), "primary"],
        secondary: [t("汇总今日进展", "Today's digest"), "secondary"],
      },
      primary: {
        origin: t("小羊助理", "Xiaoyang"),
        context: "buildbox · release",
        tag: t("已协调两台电脑", "Coordinated"),
        title: t("已通知 buildbox 暂缓发布", "Release paused on buildbox"),
        body: t("发布流程保持在本地草稿，待你确认 workstation 改动后一起放行。", "Release stays local until your workstation check-in is approved."),
        consoleText: t(
          "✓ buildbox/release：已置为待放行，不会自动推包\n✓ workstation/backend：已置顶到手机「需要你」列表",
          "✓ buildbox/release: held locally, auto-publish paused\n✓ workstation/backend: pinned to top of Mobile inbox",
        ),
        primary: [t("查看今日汇总", "See daily digest"), "secondary"],
        secondary: [t("重新巡检", "Reset triage"), "initial"],
      },
      secondary: {
        origin: t("小羊助理", "Xiaoyang"),
        context: t("实时汇总", "Live digest"),
        title: t("今日 2 台电脑已完成 6 项构建检查", "6 build checks green across 2 hosts"),
        tag: t("全部健康", "All healthy"),
        body: t("桌面端、移动端与加密直连延迟均在目标范围内。", "Desktop, mobile, and encrypted direct links are all green."),
        consoleText: t(
          "✓ 桌面端 macOS / Windows / Linux：6/6 通过\n✓ 移动端 Android / iOS / HarmonyOS：3/3 通过 · 直连延迟 11 ms",
          "✓ Desktop macOS / Windows / Linux: 6/6 passed\n✓ Mobile Android / iOS / HarmonyOS: 3/3 passed · Direct link 11 ms",
        ),
        primary: [t("先暂停发布", "Hold release"), "primary"],
        secondary: [t("返回巡检", "Back"), "initial"],
      },
    },

    terminal: {
      initial: {
        origin: "buildbox",
        context: "release · xterm",
        tag: t("实时终端", "Live terminal"),
        title: t("不用切 SSH，直接把指令送进终端", "Steer live terminals without SSH"),
        body: t("查看构建输出、追加命令或随时中断，手机与桌面保持同一现场。", "Inspect live output, send commands, or pause cleanly from any device."),
        consoleText: "$ pnpm verify:fast\n✓ typecheck & unit suites (0 errors)\n> awaiting next command…",
        primary: [t("发送：生成发布预览", "Run: build preview"), "primary"],
        secondary: [t("发送中断并暂挂", "Pause session"), "secondary"],
      },
      primary: {
        origin: "buildbox",
        context: "release · xterm",
        tag: t("执行完成", "Completed"),
        title: t("构建预览已就绪 · HTTP 200", "Preview bundle ready · HTTP 200"),
        body: t("改动已通过校验并生成预览，可继续追加指令或切到空间浏览器验看。", "Checks passed and preview is live; inspect output or hand off to browser."),
        consoleText:
          "$ atma preview --verify\n✓ dist/index.html built (0 warnings)\n✓ preview live · HTTP 200 · direct link 11 ms",
        primary: [t("暂挂该会话", "Pause session"), "secondary"],
        secondary: [t("重置终端", "Reset terminal"), "initial"],
      },
      secondary: {
        origin: "buildbox",
        context: "release · xterm",
        tag: t("已安全暂挂", "Paused"),
        title: t("已发送中断，当前上下文完整保留", "Session paused cleanly"),
        body: t("随时可以接着跑，不会丢历史输出和工作区改动。", "Resume any time with full transcript and working tree preserved."),
        consoleText: "^C\n✓ session paused safely · working tree clean\n> ready to resume on your command",
        primary: [t("恢复：生成发布预览", "Resume: build preview"), "primary"],
        secondary: [t("重置终端", "Reset terminal"), "initial"],
      },
    },

    headline: {
      initial: {
        origin: t("工作电脑", "Work laptop"),
        context: t("网站首页", "Website"),
        tag: t("现场改稿", "Live edit"),
        title: t("这个首页，换个标题试试？", "Try a different headline?"),
        body: t("直接改动本页顶部两行大字，原稿随时一键换回。", "Preview directly on this page and revert in one click."),
        consoleText: t("当前标题：带上进度，不用带电脑。", "Current headline: Leave your desk. Keep your flow."),
        primary: [t("预览新标题", "Preview edit"), "primary"],
        secondary: [t("保留原稿", "Keep original"), "secondary"],
        headline: "original",
      },
      primary: {
        origin: t("工作电脑", "Work laptop"),
        context: t("网站首页", "Website"),
        tag: t("草稿预览中", "Draft live"),
        title: t("顶部大字已实时切换，读起来怎么样？", "Headline updated live — how does it read?"),
        body: t("只改了本页主标题，不会发布，随时可恢复原稿。", "Only the hero headline changed locally. Undo anytime."),
        consoleText: t("预览标题：你先出门，任务接着跑。", "Preview headline: Step away. Let it run."),
        primary: [t("换回原稿", "Revert to original"), "initial"],
        secondary: [t("保留此草稿", "Keep draft"), "secondary"],
        headline: "proposal",
      },
      secondary: {
        origin: t("工作电脑", "Work laptop"),
        context: t("网站首页", "Website"),
        tag: t("已确认回执", "Saved"),
        title: t("原稿状态已确认", "Selection recorded"),
        body: t("未发布到线上，你随时可以重新预览对比。", "Nothing published. Preview again whenever you like."),
        consoleText: t("状态：本地草稿已保存 · 原稿随时可切回", "Status: local draft saved · reversible anytime"),
        primary: [t("预览新标题", "Preview edit"), "primary"],
        secondary: [t("重新体验", "Start over"), "initial"],
        headline: "original",
      },
    },
  };

  return { headlines, modes };
}

/** Interactive Hero product sandbox: real-feeling approval, assistant triage, live terminal, and live headline preview. */
export function initHandoff(): void {
  const card = document.getElementById("handoff");
  const heroTitle = document.querySelector<HTMLElement>(".hero-title");
  if (!card || !heroTitle) return;

  const lines = heroTitle.querySelectorAll<HTMLElement>("[data-line]");
  if (lines.length < 3) return;
  const [line1, line2, period] = lines;

  const modeBtns = Array.from(card.querySelectorAll<HTMLButtonElement>("[data-demo-mode]"));
  const originEl = card.querySelector<HTMLElement>("#demo-origin-text");
  const contextEl = card.querySelector<HTMLElement>("#demo-context-text");
  const tagEl = card.querySelector<HTMLElement>("#demo-tag-text");
  const question = card.querySelector<HTMLElement>(".demo-question");
  const reason = card.querySelector<HTMLElement>(".demo-reason");
  const consoleEl = card.querySelector<HTMLElement>("#demo-console");
  const nextBtn = card.querySelector<HTMLButtonElement>("#demo-next");
  const backBtn = card.querySelector<HTMLButtonElement>("#demo-back");
  const actions = card.querySelector<HTMLElement>(".demo-actions");
  if (!question || !reason || !nextBtn || !backBtn || !actions) return;

  const motionQuery = matchMedia("(prefers-reduced-motion: reduce)");
  let mode: DemoMode = "approval";
  let step: StepKey = "initial";
  let data = buildScenarios();
  let lastHeadline: HeadlineVersion = "original";
  const running = new Map<HTMLElement, Animation>();

  const nudge = (el: HTMLElement | null) => {
    if (!el) return;
    running.get(el)?.cancel();
    if (motionQuery.matches || document.hidden) return;
    const anim = el.animate(
      [
        { transform: "translateY(4px)", opacity: 0.72 },
        { transform: "none", opacity: 1 },
      ],
      { duration: 170, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
    running.set(el, anim);
    anim.onfinish = anim.oncancel = () => {
      if (running.get(el) === anim) running.delete(el);
    };
  };

  const stopAnimations = () => {
    for (const anim of running.values()) anim.cancel();
    running.clear();
  };

  motionQuery.addEventListener("change", stopAnimations);
  document.addEventListener("visibilitychange", stopAnimations);
  window.addEventListener("blur", stopAnimations);

  const render = (animate: boolean) => {
    const view = data.modes[mode][step];
    const nextHeadline: HeadlineVersion = view.headline ?? "original";
    const headline = data.headlines[nextHeadline];

    card.dataset.mode = mode;
    card.dataset.scene = step;

    for (const btn of modeBtns) {
      const selected = btn.dataset.demoMode === mode;
      btn.setAttribute("aria-selected", String(selected));
      btn.tabIndex = selected ? 0 : -1;
    }

    line1.textContent = headline[0];
    line2.textContent = headline[1];
    period.textContent = headline[2];

    if (originEl) originEl.textContent = view.origin;
    if (contextEl) contextEl.textContent = view.context;
    if (tagEl) tagEl.textContent = view.tag;
    question.textContent = view.title;
    reason.textContent = view.body;
    if (consoleEl) consoleEl.textContent = view.consoleText;
    nextBtn.textContent = view.primary[0];
    backBtn.textContent = view.secondary[0];

    if (animate) {
      if (nextHeadline !== lastHeadline) nudge(heroTitle);
      nudge(question);
      nudge(consoleEl);
    }
    lastHeadline = nextHeadline;
  };

  modeBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.demoMode as DemoMode | undefined;
      if (!next || !(next in data.modes) || next === mode) return;
      mode = next;
      step = "initial";
      render(true);
    });
  });
  if (modeBtns.length) bindTabKeys(modeBtns);

  nextBtn.addEventListener("click", () => {
    step = data.modes[mode][step].primary[1];
    render(true);
  });

  backBtn.addEventListener("click", () => {
    step = data.modes[mode][step].secondary[1];
    render(true);
  });

  card.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || step === "initial") return;
    event.preventDefault();
    step = "initial";
    render(true);
    nextBtn.focus({ preventScroll: true });
  });

  onLang(() => {
    stopAnimations();
    data = buildScenarios();
    render(false);
  });

  render(false);
  actions.hidden = false;
}
