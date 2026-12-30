import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AssistantItem, Notice } from "@herdr-pocket/protocol";
import {
  buildAssistantActivityGroupRow,
  normalizeLiveFooterLabel,
  normalizeLivePlanningLabel,
  resolveAssistantExecChainState,
} from "../src/lib/assistantExecProgress.ts";

registerHooks({
  load(url, context, next) {
    if (url.endsWith(".css")) return { format:"module", shortCircuit:true, source:"" };
    if (!url.endsWith(".tsx")) return next(url,context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url),"utf8"),{
      compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX},
    });
    return {format:"module",shortCircuit:true,source:outputText};
  },
});
const { AssistantInlineProseNotice } = await import("../src/components/AssistantInlineProseNotice.tsx");

test("busy status labels describe known tools, batch counts and unknown machine operations only", () => {
  const cases = [
    ["正在执行 image_generate…","正在生成图片…"],
    ["正在执行 image_edit…","正在编辑图片…"],
    ["正在执行 image_prompt_refine…","正在完善图片描述…"],
    ["正在执行 video_generate…","正在生成视频…"],
    ["正在执行 web_search…","正在联网查找资料…"],
    ["正在执行 3 项操作…","正在处理 3 项操作…"],
    ["正在执行 extension_custom_action…","正在处理这项操作…"],
  ];
  for (const normalize of [normalizeLiveFooterLabel,normalizeLivePlanningLabel]) {
    for (const [input,expected] of cases) {
      assert.equal(normalize(input),expected);
      assert.equal(normalize(expected),expected);
    }
    for (const original of [
      "这是原话：正在执行 image_generate…", "正在执行 image_generate… 之后呢？",
      "正在执行 image_generate 的校验…", "正在执行第 3 步", "正在执行 自定义计划…",
      "image_generate", "unknown_action", "执行 image_edit", "正在执行…",
    ]) assert.equal(normalize(original),original);
  }
});

test("live tool titles use natural language, not command jargon; details and prose stay intact", () => {
  const original = "执行 image_generate";
  const item: AssistantItem = {
    id:"turn",ts:Date.now(),role:"assistant",text:original,thinking:original,
    traceSteps:[
      {id:"memo",kind:"note",title:original,status:"done"},
      {id:"relay_tool",kind:"tool",title:original,status:"running",detail:original},
    ],
  };
  const row = buildAssistantActivityGroupRow(item,{isTurnActive:true});
  assert.equal(row.detailLine,"生成图片");
  assert.equal(row.activeStep?.input,original);
  assert.notEqual(row.activeStep?.category,"run");
  assert.equal(row.notes?.[0]?.summary,original);
  assert.equal(row.thoughts[0],original);
  assert.equal(item.text,original);
  assert.equal(item.traceSteps?.[1]?.title,original);
  const preview = (kind: string) => resolveAssistantExecChainState({
    steps:[], traceSteps:[{id:"active",kind,title:original,status:"running"}],
    isTurnActive:true,userToggled:null,formatStep:s=>s,summarizeSteps:s=>s.join(),
  }).preview;
  assert.equal(preview("tool"),"生成图片");
  for (const kind of ["thinking","note","command","search"]) assert.equal(preview(kind),original);
});

test("a stopped notice adds outcome context beside the clock without rewriting text or anchor labels", () => {
  const notice: Notice = {
    id:"notice",ts:Date.now(),kind:"done",verdict:"stopped",title:"整理资料 · 已停下",
    presentation:"inline_prose",body:"整理资料停了。",agent:"project/worker",
    anchors:[{id:"lead",label:"整理资料",targetKind:"agent",targetId:"project/worker",status:"info"}],
  };
  const render = (patch: Partial<Notice>) => renderToStaticMarkup(h(AssistantInlineProseNotice,{
    notice:{...notice,...patch},onOpenAgent:()=>{},onOpenTask:()=>{},
  }));
  const status = 'data-testid="inline-prose-stop-status"';
  const html = render({});
  assert.ok(html.includes(status));
  assert.ok(html.includes("尚未确认任务结果"));
  assert.ok(html.includes("整理资料") && html.includes("停了。"));
  const original = "这句话保留正在执行 image_generate…";
  assert.ok(render({body:original}).includes(original));
  for (const patch of [{verdict:"paused"},{verdict:"ok"},{verdict:"failed"},{urgent:true},{triageTier:2}] as const)
    assert.ok(!render(patch).includes(status));
});
