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
    assistant: {
      initial: {
        origin: t("小羊助理", "Xiaoyang"), context: t("2 台电脑", "2 computers"), tag: t("进行中", "In progress"),
        title: t("两台电脑，现在做到哪了？", "How are my two projects going?"),
        body: t("官网的下载按钮修好了。手机布局还差一轮窄屏检查。", "The download button is fixed. One small-screen check remains."),
        consoleText: t("公司 Mac|官网更新|已完成\n家里 Mac|手机适配|检查中", "Office Mac|Website|Done\nHome Mac|Mobile layout|Testing"),
        primary: [t("让小羊跟进", "Follow up"), "primary"], secondary: [t("看今日进展", "See progress"), "secondary"],
      },
      primary: {
        origin: t("小羊助理", "Xiaoyang"), context: t("手机适配", "Mobile layout"), tag: t("已安排", "Scheduled"),
        title: t("我来盯着，检查完告诉你。", "I’ll let you know when it’s done."),
        body: t("已把窄屏检查交给家里的项目助理，官网这边不用等。", "The assistant on your home Mac is checking the layout. Work on the site can continue."),
        consoleText: t("家里 Mac|手机适配|已接手\n小羊助理|检查结束后|提醒我", "Home Mac|Layout check|Assigned\nXiaoyang|When done|Notify me"),
        primary: [t("看检查结果", "See results"), "secondary"], secondary: [t("重新体验", "Reset"), "initial"],
      },
      secondary: {
        origin: t("小羊助理", "Xiaoyang"), context: t("今日进展", "Today"), tag: t("已完成", "Complete"),
        title: t("两件事都做完了。", "Both projects are ready."),
        body: t("下载入口已恢复，手机上的按钮在窄屏下也能完整显示。", "The download link works and the button fits on narrow screens."),
        consoleText: t("公司 Mac|下载按钮|已修复\n家里 Mac|窄屏检查|已通过", "Office Mac|Download link|Fixed\nHome Mac|Narrow screen|Passed"),
        primary: [t("再体验一次", "Try again"), "initial"], secondary: [t("回看跟进", "See follow-up"), "primary"],
      },
    },
    approval: {
      initial: {
        origin: t("公司 Mac", "Office Mac"), context: "website", tag: t("待审阅", "Review"),
        title: t("准备发布，先看看改了什么。", "One last look before release."),
        body: t("差异和检查结果都在这里。你可以决定仅保留草稿，或生成预览。", "Review the changes, then make a preview or keep the draft."),
        consoleText: t("首页文案|修改 1 处|待预览\n页面检查|桌面与手机|已通过", "Headline|One change|Ready\nChecks|Web & phone|Passed"),
        primary: [t("生成预览", "Build preview"), "primary"], secondary: [t("保留草稿", "Keep draft"), "secondary"],
      },
      primary: {
        origin: t("公司 Mac", "Office Mac"), context: "website", tag: t("已生成", "Built"),
        title: t("预览准备好了，线上没变。", "Preview ready. The site is unchanged."),
        body: t("任务已交回公司电脑，你可以在手机上继续审阅。", "Your office Mac finished the build. Review it from your phone."),
        consoleText: t("预览版本|仅本次体验|已就绪\n公开版本|无变化|未发布", "Preview|This demo|Ready\nPublic site|No changes|Not live"),
        primary: [t("回到审阅", "Review again"), "initial"], secondary: [t("改存草稿", "Keep draft"), "secondary"],
      },
      secondary: {
        origin: t("公司 Mac", "Office Mac"), context: "website", tag: t("草稿", "Draft"),
        title: t("改动留在草稿里。", "Your changes are still in draft."),
        body: t("没有触发发布。需要时再从这里接着审。", "Nothing was published. Continue the review at any time."),
        consoleText: t("首页文案|本地保留|草稿\n公开版本|无变化|未发布", "Headline|Local only|Draft\nPublic site|No changes|Not live"),
        primary: [t("生成预览", "Build preview"), "primary"], secondary: [t("回到审阅", "Review again"), "initial"],
      },
    },
    terminal: {
      initial: {
        origin: t("公司 Mac", "Office Mac"), context: "website", tag: t("终端演示", "Terminal demo"),
        title: t("电脑上的终端，手机接着用。", "Your terminal, right on your phone."),
        body: t("上次的输出还在。试试发送一条指令，看它如何接着运行。", "Pick up from the last line. Try a command to see what happens."),
        consoleText: "$ pnpm test\n42 passed  ·  0 failed\n$ _",
        primary: [t("运行构建", "Run build"), "primary"], secondary: [t("查看改动", "View changes"), "secondary"],
      },
      primary: {
        origin: t("公司 Mac", "Office Mac"), context: "website", tag: t("构建完成", "Built"),
        title: t("构建结束，结果就在手边。", "Build complete. Here’s the output."),
        body: t("从手机发出的命令，留在同一个终端里。", "Your command ran in the same terminal session."),
        consoleText: "$ pnpm build\nGenerated dist/index.html\nBuild completed in 1.2s",
        primary: [t("查看改动", "View changes"), "secondary"], secondary: [t("重新体验", "Reset"), "initial"],
      },
      secondary: {
        origin: t("公司 Mac", "Office Mac"), context: "website", tag: t("改动摘要", "Changes"),
        title: t("只改了首页和按钮样式。", "Just the homepage and buttons."),
        body: t("对照改动再运行构建，或回到刚才的输出。", "Check the files, then build or go back to the test results."),
        consoleText: "$ git diff --stat\nindex.html     | 2 +-\nhero.css       | 6 ++++--",
        primary: [t("运行构建", "Run build"), "primary"], secondary: [t("返回终端", "Back"), "initial"],
      },
    },
    headline: {
      initial: {
        origin: t("本页预览", "Preview"), context: t("标题", "Headline"), tag: t("原稿", "Original"),
        title: t("换个说法，让这页自己演示。", "Try a different headline."),
        body: t("点一下，看看页面顶部的标题怎么变。仅在你的浏览器里预览。", "Change the headline above, only in this browser."),
        consoleText: t("带上进度，不用带电脑。", "Leave your desk. Keep your flow."),
        primary: [t("试试新标题", "Try an edit"), "primary"], secondary: [t("对比两版", "Compare"), "secondary"],
        headline: "original",
      },
      primary: {
        origin: t("本页预览", "Preview"), context: t("标题", "Headline"), tag: t("新稿", "New"),
        title: t("已经换上新标题了。", "The headline has changed."),
        body: t("上方标题和右侧预览已经同步。随时可以一键恢复。", "The page and preview match. Change it back whenever you like."),
        consoleText: t("你先出门，任务接着跑。", "Step away. Let it run."),
        primary: [t("恢复原稿", "Restore"), "initial"], secondary: [t("对比两版", "Compare"), "secondary"],
        headline: "proposal",
      },
      secondary: {
        origin: t("本页预览", "Preview"), context: t("标题", "Headline"), tag: t("对比", "Compare"),
        title: t("两版并排看，随时切换。", "Two versions. Pick one to preview."),
        body: t("选择后会直接在顶部显示，切换场景就恢复原稿。", "Preview either version. Switching demos restores the original."),
        consoleText: t("原稿：带上进度，不用带电脑。\n新稿：你先出门，任务接着跑。", "Original: Leave your desk. Keep your flow.\nNew: Step away. Let it run."),
        primary: [t("看新稿", "New copy"), "primary"], secondary: [t("看原稿", "Original"), "initial"],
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
  let mode: DemoMode = "assistant";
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
    card.querySelector("#demo-panel")?.setAttribute("aria-labelledby", `demo-tab-${mode}`);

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
    if (consoleEl) {
      if (mode === "terminal" || mode === "headline") {
        consoleEl.textContent = view.consoleText;
      } else {
        consoleEl.replaceChildren(...view.consoleText.split("\n").map(row => {
          const line = document.createElement("div");
          for (const text of row.split("|")) {
            const cell = document.createElement("span");
            cell.textContent = text;
            line.append(cell);
          }
          return line;
        }));
      }
    }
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
