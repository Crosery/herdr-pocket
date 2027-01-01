/** The same reachable routes are required on both revisions. A mouse dispatch
 * alone is not a visit. Verify the native event, the state change and the paint. */
import { performance } from "node:perf_hooks";
import { clickVisibleSelector, evalValue, pressEscape, settleFrames, waitUntil } from "./chromeHarness.mjs";
import { round2 } from "./rubric.mjs";

const stage = '[data-testid="pure-assistant-stage"] .asst-composer-wrap textarea';
const selected = ".v3-sidebar .v3-agent.selected[data-agent-key]";
const threads = '[data-testid="assistant-threads-popover"]';
const more = '[data-testid="assistant-more-menu"]';
const settings = ".sf-body[role=region]";
const work = ".v3-tabs-right";
const tasks = '[data-testid="task-board-view"]';
const assistant = { label: "work->assistant", click: '[data-testid="mode-switch-assistant"]', show: stage };
const conversation = [
  { label: "assistant->threads", click: '[data-testid="assistant-threads-trigger"]', show: threads },
  { label: "threads->chat", hide: threads, show: stage },
];
const preferences = [
  { label: "open-settings", click: '[data-tour="sidebar-settings"]', show: settings },
  { label: "close-settings", hide: settings, show: stage },
];
const back = { label: "return->work", click: selected, show: work };
const timing = [assistant, ...conversation, ...preferences, back];
const memory = [
  assistant, ...conversation,
  { label: "assistant->more", click: '[data-testid="assistant-more-btn"]', show: more },
  { label: "more->chat", hide: more, show: stage },
  ...preferences,
  { label: "tasks", click: '[data-testid="sidebar-tasks-entry"]', show: tasks },
  back,
];
export const TIMING_STEPS = Object.freeze(timing.map(step => step.label));
export const MEMORY_STEPS = Object.freeze(memory.map(step => step.label));

function visible(selector) {
  return [...document.querySelectorAll(selector)].some(el =>
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
}

export async function desktopSweep(send, onPeak) {
  const steps = onPeak ? memory : timing;
  const samples = [];
  const shown = selector => evalValue(send, "(" + visible + ")(" + JSON.stringify(selector) + ")");
  let current = "workbench";
  try {
    await waitUntil(current, async () => await shown(work) && await shown(selected));
    for (const { label, click, show, hide } of steps) {
      current = label;
      if (hide ? !(await shown(hide)) : await shown(show)) throw Error("wrong initial state");
      if (click) {
        await evalValue(send, '(() => { window.sweepHit = false; document.addEventListener("click", e => {' +
          'window.sweepHit = e.isTrusted && !!e.target.closest(' + JSON.stringify(click) +
          '); }, {capture:true, once:true}); })()');
      }
      const start = performance.now();
      if (!click) await pressEscape(send);
      else if (!(await clickVisibleSelector(send, click)) || !(await evalValue(send, "window.sweepHit"))) {
        throw Error("intended control not clicked");
      }
      const reached = async () => await shown(show) && (!hide || !await shown(hide));
      await waitUntil(label, reached);
      await settleFrames(send);
      if (!await reached()) throw Error("surface disappeared before paint");
      samples.push({ label, ms: round2(performance.now() - start) });
      if (show === tasks) await onPeak();
    }
    return { samples };
  } catch (error) {
    // Do not discard the rest of the probe or compute a P95 from a truncated path.
    return { samples, failedStep: current };
  }
}
