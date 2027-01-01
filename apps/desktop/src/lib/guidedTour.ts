import { driver, type Config, type Driver, type DriveStep } from "driver.js";
import "driver.js/dist/driver.css";
import "../styles/guided-tour.css";
import { incrementOnboardingReplayCount } from "./onboardingState";

export type GuidedTourSurface = "workbench" | "assistant" | "split-browser";

export interface GuidedTourStop {
  id: string;
  /** CSS selector for the live target element; omitted stops center cleanly in the viewport. */
  element?: string;
  title: string;
  description: string;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
}

export const GUIDED_TOUR_STOPS: Record<GuidedTourSurface, readonly GuidedTourStop[]> = {
  workbench: [
    {
      id: "wb-sidebar",
      element: '[data-tour="sidebar-agents-block"]',
      title: "项目与对话列表",
      description: "这里集中展示在线电脑上的项目空间与对话。点击即可切换，休眠会话会自动唤醒。",
      side: "right",
      align: "start",
    },
    {
      id: "wb-grouping",
      element: '[data-tour="sidebar-agents-grouping"]',
      title: "按状态 / 空间 / 最近浏览",
      description: "随时切换排序方式：先看需要你确认的对话，或按项目文件夹整理。",
      side: "bottom",
      align: "end",
    },
    {
      id: "wb-settings",
      element: '[data-tour="sidebar-settings"]',
      title: "设置与重新看引导",
      description: "外观、设备连接、快捷键与「重新看引导」都在这里，随时可回来调整。",
      side: "right",
      align: "end",
    },
  ],
  assistant: [
    {
      id: "asst-stage",
      element: '[data-tour="assistant-stage"], .asst-stage',
      title: "主助理对话区",
      description: "用自然语言直接描述需求，助理会自动拆解步骤并同步进度。",
      side: "bottom",
      align: "center",
    },
    {
      id: "asst-composer",
      element: '[data-tour="assistant-composer"], .asst-composer-wrap',
      title: "一句话派活与附件",
      description: "支持文字、粘贴截图和语音输入；随时可中断或补充新指令。",
      side: "top",
      align: "center",
    },
    {
      id: "asst-tasks",
      element: '[data-testid="assistant-open-tasks-btn"], [data-tour="sidebar-settings"]',
      title: "任务看板与回看",
      description: "跨对话跟踪待办与交付结果，需要调整偏好时一键回到设置。",
      side: "bottom",
      align: "end",
    },
  ],
  "split-browser": [
    {
      id: "sb-mode",
      element: '[data-testid="chat-term-mode-switch"], .v3-mode-switch',
      title: "对话 / 终端一键切换",
      description: "在清爽对话与完整终端之间自由往返，按 ⌘E 也能秒切。",
      side: "bottom",
      align: "center",
    },
    {
      id: "sb-tabs",
      element: '[data-tour="workspace-tabs"], .v3-tabs',
      title: "多标签与自由分屏",
      description: "把代码、预览与对话并排放在一起，对照修改更直观。",
      side: "bottom",
      align: "start",
    },
    {
      id: "sb-browser",
      element: '[data-tour="sidebar-server"], [data-tour="sidebar-settings"]',
      title: "连接状态与内置浏览器",
      description: "查看当前电脑连接状态，或在右侧打开内置网页预览与检查。",
      side: "right",
      align: "end",
    },
  ],
};

function resolveVisibleElement(selectorList?: string): Element | undefined {
  if (!selectorList || typeof document === "undefined") return undefined;
  const candidates = selectorList.split(",").map((s) => s.trim()).filter(Boolean);
  for (const sel of candidates) {
    try {
      const el = document.querySelector(sel);
      if (el instanceof HTMLElement) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) return el;
      }
      if (el) return el;
    } catch {
      // Skip malformed selector.
    }
  }
  return undefined;
}

export function buildDriverSteps(surface: GuidedTourSurface): DriveStep[] {
  const stops = GUIDED_TOUR_STOPS[surface] ?? GUIDED_TOUR_STOPS.workbench;
  return stops.map((stop) => {
    const resolved = resolveVisibleElement(stop.element);
    return {
      ...(resolved ? { element: resolved } : {}),
      popover: {
        title: stop.title,
        description: stop.description,
        ...(resolved ? { side: stop.side ?? "bottom", align: stop.align ?? "center" } : {}),
      },
    };
  });
}

let activeDriver: Driver | null = null;

export function destroyGuidedTour(): void {
  if (!activeDriver) return;
  const current = activeDriver;
  activeDriver = null;
  try {
    current.destroy();
  } catch {
    // Ignore teardown errors when DOM node already unmounted.
  }
}

export function isGuidedTourActive(): boolean {
  return Boolean(activeDriver?.isActive());
}

export interface StartGuidedTourOptions {
  surface?: GuidedTourSurface;
  isReplay?: boolean;
  onExit?: () => void;
  onComplete?: () => void;
}

export function startGuidedTour(options: StartGuidedTourOptions = {}): Driver | null {
  if (typeof document === "undefined") return null;
  destroyGuidedTour();

  const surface = options.surface ?? "workbench";
  if (options.isReplay) {
    incrementOnboardingReplayCount();
  }

  const steps = buildDriverSteps(surface);
  let completedAll = false;

  const config: Config = {
    showProgress: true,
    animate: true,
    allowClose: true,
    allowKeyboardControl: true,
    overlayOpacity: 0.52,
    stagePadding: 6,
    stageRadius: 12,
    popoverClass: "pk-guided-tour-popover",
    progressText: "{{current}} / {{total}}",
    nextBtnText: "下一步",
    prevBtnText: "上一步",
    doneBtnText: "完成",
    closeBtnLabel: "退出引导",
    steps,
    onDoneClick: () => {
      completedAll = true;
      destroyGuidedTour();
      options.onComplete?.();
    },
    onCloseClick: () => {
      destroyGuidedTour();
      options.onExit?.();
    },
    onDestroyed: () => {
      if (activeDriver === instance) {
        activeDriver = null;
      }
      if (!completedAll) {
        options.onExit?.();
      }
    },
  };

  const instance = driver(config);
  activeDriver = instance;
  instance.drive(0);
  return instance;
}

/** 1-click entry point for replaying the contextual 3-stop spotlight guide. */
export function replayGuidedTour(surface: GuidedTourSurface = "workbench"): Driver | null {
  return startGuidedTour({ surface, isReplay: true });
}
