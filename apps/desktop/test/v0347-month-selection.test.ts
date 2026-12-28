import { test } from "node:test";
import assert from "node:assert/strict";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Keep the production board, CSS, resize delivery and hit testing. Vary only
// local "today": the last day of the month can be in either row five or six.
const entry = String.raw`
import {Provider} from "@radix-ui/react-tooltip";
import React from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {TaskBoardView} from "/src/views/TaskBoardView.tsx";
import {buildMonthGridDays,formatDateKey} from "/src/lib/taskBoardStore.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";

const host = document.getElementById("test");
const root = createRoot(host);
const RealDate = Date;
const year = new RealDate().getFullYear();
const paint = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
window.run = async (weeks, width) => {
  const end = Array.from({ length: 12 }, (_, month) => new RealDate(year, month + 1, 0, 12))
    .find(day => buildMonthGridDays(year, day.getMonth()).length === weeks * 7);
  const key = formatDateKey(end);
  window.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [end.getTime()])); }
    static now() { return end.getTime(); }
  };
  host.style.width = width + "px";
  host.style.height = "100vh";
  flushSync(() => root.render(React.createElement(Provider,null,React.createElement(TaskBoardView, {key:key+":"+width}))));
  await paint();
  const day = host.querySelector('[data-testid="task-month-cell-' + key + '"]');
  const grid = day.closest(".tb-month-grid");
  const main = day.closest(".tb-month-main");
  const layout = day.closest(".tb-month-layout");
  const getOwner = () => (main.scrollHeight > main.clientHeight ? main : layout);
  function visible() {
    const owner = getOwner();
    const r = day.getBoundingClientRect(), clip = owner.getBoundingClientRect();
    return r.top >= clip.top && r.bottom <= clip.bottom &&
      day.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  }
  const initial = visible();
  host.style.height = "75vh";
  await paint();
  const resized = visible();
  const owner = getOwner();
  owner.scrollTop = 0;
  await paint();
  const free = !visible() && owner.scrollTop === 0;
  host.querySelector('[data-testid="task-jump-today"]').click();
  await paint();
  const restored = visible();
  window.Date = RealDate;
  return { initial, resized, free, restored, rows:grid.childElementCount / 7, outer:window.scrollY };
};
`;

test("month-end selection follows the calendar scroll owner without overriding manual reading", async t => {
  await runRendererProbe(t, {entry, entries:["src/views/TaskBoardView.tsx"]}, async page => {
    await page.send("Emulation.setDeviceMetricsOverride", {width:1024,height:768,deviceScaleFactor:1,mobile:false});
    for (const weeks of [5, 6]) {
      // Full calendar with inspector, then stacked inspector in the same viewport.
      for (const width of [1024, 768]) {
        const result = await page.evalJson("run(" + weeks + "," + width + ")");
        assert.deepEqual(result, {
          initial:true, resized:true, free:true, restored:true, rows:weeks, outer:0,
        }, JSON.stringify({weeks, width, result}));
      }
    }
  });
});
