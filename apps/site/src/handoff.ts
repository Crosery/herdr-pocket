import { onLang, t } from "./i18n";

type StepId = "ask" | "review" | "done" | "evidence" | "held";
type HeadlineVersion = "original" | "proposal";

interface HandoffStep {
  version: HeadlineVersion;
  title: string;
  body: string;
  primary: [string, StepId];
  secondary: [string, StepId];
}

function copyForLocale(): {
  original: [string, string, string];
  proposal: [string, string, string];
  steps: Record<StepId, HandoffStep>;
} {
  const original: [string, string, string] = [
    t("带上进度，", "Leave your desk."),
    t("不用带电脑", "Keep your flow"),
    t("。", "."),
  ];
  const proposal: [string, string, string] = [
    t("你先出门，", "Step away."),
    t("任务接着跑", "Let it run"),
    t("。", "."),
  ];
  const restart: [string, StepId] = [t("重新体验", "Start over"), "ask"];
  const preview: [string, StepId] = [t("预览新标题", "Preview edit"), "review"];

  const steps: Record<StepId, HandoffStep> = {
    ask: {
      version: "original",
      title: t("这个首页，换个标题试试？", "Try a different headline?"),
      body: t("直接在这页预览，原稿随时可以换回。", "Try it here. Undo at any time."),
      primary: preview,
      secondary: [t("保留原稿", "Keep mine"), "held"],
    },
    review: {
      version: "proposal",
      title: t("这版读起来怎么样？", "How does that read?"),
      body: t("只改了上面两行大字，不会发布。", "Only the headline changed."),
      primary: [t("采用这版", "Use this one"), "done"],
      secondary: [t("换回原稿", "Go back"), "ask"],
    },
    done: {
      version: "proposal",
      title: t("已回复工作电脑", "Decision received"),
      body: t("标题已存为草稿。回到原会话接着聊。", "Saved as a draft, not published."),
      primary: [t("查看回执", "See receipt"), "evidence"],
      secondary: restart,
    },
    evidence: {
      version: "proposal",
      title: t("首页文案 · 草稿已更新", "Draft updated"),
      body: t("助理：已换好标题，正文没动。", "Agent: Only the title changed."),
      primary: [t("返回", "Back"), "done"],
      secondary: restart,
    },
    held: {
      version: "original",
      title: t("原稿已保留", "Original kept"),
      body: t("不做改动。你也可以再看一眼提案。", "Nothing changed. Try again?"),
      primary: restart,
      secondary: preview,
    },
  };

  return { original, proposal, steps };
}

/** Interactive Hero handoff card that previews a live headline change on this page. */
export function initHandoff(): void {
  const card = document.getElementById("handoff");
  const heroTitle = document.querySelector<HTMLElement>(".hero-title");
  if (!card || !heroTitle) return;

  const lines = heroTitle.querySelectorAll<HTMLElement>("[data-line]");
  if (lines.length < 3) return;
  const [line1, line2, period] = lines;

  const question = card.querySelector<HTMLElement>(".demo-question");
  const reason = card.querySelector<HTMLElement>(".demo-reason");
  const nextBtn = card.querySelector<HTMLButtonElement>("#demo-next");
  const backBtn = card.querySelector<HTMLButtonElement>("#demo-back");
  const actions = card.querySelector<HTMLElement>(".demo-actions");
  if (!question || !reason || !nextBtn || !backBtn || !actions) return;

  const motionQuery = matchMedia("(prefers-reduced-motion: reduce)");
  let scene: StepId = "ask";
  let copy = copyForLocale();
  let lastVersion: HeadlineVersion | null = null;
  const running = new Map<HTMLElement, Animation>();

  const nudge = (el: HTMLElement) => {
    running.get(el)?.cancel();
    if (motionQuery.matches || document.hidden || !document.hasFocus()) return;
    const anim = el.animate(
      [
        { transform: "translateY(5px)", opacity: 0.65 },
        { transform: "none", opacity: 1 },
      ],
      { duration: 180, easing: "cubic-bezier(.2,.72,.3,1)" },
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
    const step = copy.steps[scene];
    const headline = copy[step.version];
    card.dataset.scene = scene;
    line1.textContent = headline[0];
    line2.textContent = headline[1];
    period.textContent = headline[2];
    question.textContent = step.title;
    reason.textContent = step.body;
    nextBtn.textContent = step.primary[0];
    backBtn.textContent = step.secondary[0];
    if (animate) {
      if (step.version !== lastVersion) nudge(heroTitle);
      nudge(reason);
    }
    lastVersion = step.version;
  };

  const go = (choice: "primary" | "secondary") => {
    scene = copy.steps[scene][choice][1];
    render(true);
  };

  nextBtn.addEventListener("click", () => go("primary"));
  backBtn.addEventListener("click", () => go("secondary"));
  card.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || scene === "ask") return;
    event.preventDefault();
    scene = scene === "evidence" ? "done" : "ask";
    render(true);
    nextBtn.focus({ preventScroll: true });
  });

  onLang(() => {
    stopAnimations();
    copy = copyForLocale();
    render(false);
  });

  render(false);
  actions.hidden = false;
}
