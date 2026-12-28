import assert from "node:assert/strict";
import test from "node:test";
import {
  computeSafeToolMarkupStreamPrefix,
  normalizeLlmResponseToolMarkup,
  parseTextualToolCalls,
  selectUsefulInlineDetails,
  stripModelToolCallMarkup,
} from "../src/index.ts";

test("parseTextualToolCalls parses DSML single/double fullwidth and ASCII pipe variants with typed parameters", () => {
  const allowed = new Set(["read_agent", "browser_act"]);

  const singleFullwidth = [
    "先查一下终端。",
    "<｜DSML｜calls>",
    '<｜DSML｜invoke name="read_agent">',
    '<｜DSML｜parameter name="agent" string="true">mac/hc:vod</｜DSML｜parameter>',
    '<｜DSML｜parameter name="what" string="true">term</｜DSML｜parameter>',
    '<｜DSML｜parameter name="lines" string="false">40</｜DSML｜parameter>',
    '<｜DSML｜parameter name="verbose" string="false">true</｜DSML｜parameter>',
    '<｜DSML｜parameter name="meta" string="false">{"retries":2}</｜DSML｜parameter>',
    "</｜DSML｜invoke>",
    "</｜DSML｜calls>",
  ].join("\n");

  const parsed = parseTextualToolCalls(singleFullwidth, allowed, "dsml");
  assert.equal(parsed.hadMarkup, true);
  assert.equal(parsed.hadDisallowedCall, false);
  assert.equal(parsed.cleanText, "先查一下终端。");
  assert.deepEqual(parsed.calls, [
    {
      type: "tool_use",
      id: "dsml_1",
      name: "read_agent",
      input: { agent: "mac/hc:vod", what: "term", lines: 40, verbose: true, meta: { retries: 2 } },
    },
  ]);

  const doublePipeAllowed =
    '<｜｜DSML｜｜ function_calls><｜｜DSML｜｜ invoke name="browser_act"><｜｜DSML｜｜ parameter name="op" string="true">snapshot</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke></｜｜DSML｜｜ function_calls>';
  const parsedDouble = parseTextualToolCalls(doublePipeAllowed, allowed, "dbl");
  assert.equal(parsedDouble.calls.length, 1);
  assert.equal(parsedDouble.calls[0]?.name, "browser_act");
  assert.deepEqual(parsedDouble.calls[0]?.input, { op: "snapshot" });
  assert.equal(parsedDouble.cleanText, "");

  const asciiPipe =
    '<|DSML|tool_calls><|DSML|invoke name="read_agent"><|DSML|parameter name="limit" string="false">6</|DSML|parameter></|DSML|invoke></|DSML|tool_calls>';
  const parsedAscii = parseTextualToolCalls(asciiPipe, allowed, "asc");
  assert.equal(parsedAscii.calls.length, 1);
  assert.deepEqual(parsedAscii.calls[0]?.input, { limit: 6 });
});

test("parseTextualToolCalls rejects undeclared tools and parses XML function_calls, tool_call, and minimax:tool_call", () => {
  const allowed = new Set(["read_agent", "list_agents"]);

  const liveDisallowed = [
    "<｜｜DSML｜｜ calls>",
    '<｜｜DSML｜｜ invoke name="skill_list">',
    "",
    "</｜｜DSML｜｜ invoke>",
    "</｜｜DSML｜｜ calls>",
  ].join("\n");
  const blocked = parseTextualToolCalls(liveDisallowed, allowed, "deny");
  assert.deepEqual(blocked.calls, []);
  assert.equal(blocked.cleanText, "");
  assert.equal(blocked.hadMarkup, true);
  assert.equal(blocked.hadDisallowedCall, true);

  const xmlFn =
    '<function_calls><invoke name="read_agent"><parameter name="agent">demo</parameter><parameter name="lines" string="false">25</parameter></invoke></function_calls>';
  const pXml = parseTextualToolCalls(xmlFn, allowed, "xml");
  assert.equal(pXml.calls.length, 1);
  assert.deepEqual(pXml.calls[0]?.input, { agent: "demo", lines: 25 });

  const toolCallJson = '<tool_call>{"name":"list_agents","arguments":{"onlineOnly":true}}</tool_call>';
  const pTc = parseTextualToolCalls(toolCallJson, allowed, "tc");
  assert.equal(pTc.calls.length, 1);
  assert.equal(pTc.calls[0]?.name, "list_agents");
  assert.deepEqual(pTc.calls[0]?.input, { onlineOnly: true });

  const minimaxXml =
    '<minimax:tool_call><invoke name="read_agent"><parameter name="what">terminal</parameter></invoke></minimax:tool_call>';
  const pMmXml = parseTextualToolCalls(minimaxXml, allowed, "mm1");
  assert.equal(pMmXml.calls.length, 1);
  assert.deepEqual(pMmXml.calls[0]?.input, { what: "terminal" });

  const minimaxJson = '<minimax:tool_call>{"name":"unknown_tool","arguments":{}}</minimax:tool_call>';
  const pMmDeny = parseTextualToolCalls(minimaxJson, allowed, "mm2");
  assert.deepEqual(pMmDeny.calls, []);
  assert.equal(pMmDeny.cleanText, "");
  assert.equal(pMmDeny.hadDisallowedCall, true);
});

test("stripModelToolCallMarkup removes legacy stripMd-mangled DSML fragments and preserves normal Markdown/code fences", () => {
  const mangledBody1 = '<｜DSML｜ calls <｜DSML｜ invoke name="readagent" <｜DSML｜ parame…';
  const mangledDetails1 =
    'ter name="agent" string="true"Agent 会话</｜DSML｜ parameter <｜DSML｜ parameter name="what" string="true"conversation</｜DSML｜ parameter <｜DSML｜ parameter name="limit" string="false"6</｜DSML｜ parameter </｜DSML｜ invoke </｜DSML｜ calls';
  const mangledDetails2 =
    'ter name="agent" string="true"Agent 会话</｜DSML｜ parameter <｜DSML｜ parameter name="what" string="true"term</｜DSML｜ parameter <｜DSML｜ parameter name="lines" string="false"40</｜DSML｜ parameter </｜DSML｜ invoke </｜DSML｜ calls';

  assert.equal(stripModelToolCallMarkup(mangledBody1), "");
  assert.equal(stripModelToolCallMarkup(mangledDetails1), "");
  assert.equal(stripModelToolCallMarkup(mangledDetails2), "");

  const asciiMangled = '<DSML calls <DSML invoke name="readagent" <DSML parame…';
  assert.equal(stripModelToolCallMarkup(asciiMangled), "");

  const unclosedXml = "前面是正常说明。\n<function_calls><invoke name=\"read_agent\"><parameter name=\"agent\">demo";
  assert.equal(stripModelToolCallMarkup(unclosedXml), "前面是正常说明。");

  const normalMarkdown = [
    "这里是一段包含表格和泛型的正常 Markdown：",
    "",
    "| 列1 | 列2 |",
    "| --- | --- |",
    "| a < b | c > d |",
    "",
    "```tsx",
    "const map = new Map<string, number>();",
    "export function Demo() { return <button data-x={1 | 2}>OK</button>; }",
    "```",
  ].join("\n");
  assert.equal(stripModelToolCallMarkup(normalMarkdown), normalMarkdown);

  const filteredDetails = selectUsefulInlineDetails(
    [
      { id: "d0", label: "进展", summary: mangledDetails1 },
      { id: "d1", label: "自验", summary: "全部单测已通过" },
    ],
    mangledBody1,
  );
  assert.deepEqual(filteredDetails.map((d) => d.summary), ["全部单测已通过"]);
});

test("computeSafeToolMarkupStreamPrefix never leaks partial DSML/XML openers across seeded splits and releases benign text", () => {
  const openers = [
    '<｜DSML｜calls><｜DSML｜invoke name="read_agent"></｜DSML｜invoke></｜DSML｜calls>',
    '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="skill_list">\n\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>',
    '<|DSML|function_calls><|DSML|invoke name="x"></|DSML|invoke></|DSML|function_calls>',
    '<function_calls><invoke name="read_agent"></invoke></function_calls>',
    '<tool_call>{"name":"list_agents","arguments":{}}</tool_call>',
    '<minimax:tool_call><invoke name="read_agent"></invoke></minimax:tool_call>',
  ];
  let seed = 0x40a1;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const prefixes = ["", "先查一下：\n", "正在核对 ", "结果如下，稍等。\n"];

  for (let i = 0; i < 180; i++) {
    const prefix = prefixes[next() % prefixes.length]!;
    const markup = openers[next() % openers.length]!;
    const full = prefix + markup;
    for (let cut = 1; cut <= full.length; cut += Math.max(1, (next() % 3) + 1)) {
      const safe = computeSafeToolMarkupStreamPrefix(full.slice(0, cut));
      assert.ok(safe.length <= prefix.length, `leaked markup at cut=${cut}: ${JSON.stringify(safe)}`);
      assert.doesNotMatch(safe, /DSML|function_calls|tool_call|minimax:tool_call/i);
    }
  }

  assert.equal(computeSafeToolMarkupStreamPrefix("1 < 2 且 <div class=\"ok\">完成</div>"), "1 < 2 且 <div class=\"ok\">完成</div>");
  assert.equal(computeSafeToolMarkupStreamPrefix("结果是 <"), "结果是 ");
});

test("normalizeLlmResponseToolMarkup parses allowlisted calls centrally and strips disallowed calls", () => {
  const allowed = new Set(["read_agent"]);
  const okRes = normalizeLlmResponseToolMarkup(
    [{ type: "text", text: '准备读取\n<｜DSML｜calls><｜DSML｜invoke name="read_agent"><｜DSML｜parameter name="agent" string="true">a1</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜calls>' }],
    { allowToolUse: true, allowedToolNames: allowed, seqPrefix: "t" },
  );
  assert.equal(okRes.extractedToolCalls, true);
  assert.equal(okRes.content.length, 2);
  assert.equal(okRes.content[0]?.type, "text");
  assert.equal(okRes.content[0]?.text, "准备读取");
  assert.equal(okRes.content[1]?.type, "tool_use");
  assert.equal(okRes.content[1]?.name, "read_agent");

  const deniedRes = normalizeLlmResponseToolMarkup(
    [{ type: "text", text: '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="skill_list"></｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>' }],
    { allowToolUse: true, allowedToolNames: allowed, seqPrefix: "t" },
  );
  assert.equal(deniedRes.extractedToolCalls, false);
  assert.equal(deniedRes.strippedMarkup, true);
  assert.deepEqual(deniedRes.content, []);
});
