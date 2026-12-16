import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Node, SourceFile } from "typescript";
import { seeded } from "../_seed.ts";

// The server job installs the workspace, but not the two standalone app dependency trees.
const ts = createRequire(new URL("../../apps/hostd/package.json", import.meta.url))("typescript") as typeof import("typescript");
const printer = ts.createPrinter({ removeComments: true });
const root = new URL("../../", import.meta.url);
function source(file: string) {
  const url = new URL(file, root);
  assert.ok(existsSync(url), `Missing ${file}`);
  return parse(file, readFileSync(url, "utf8"));
}
function parse(file: string, text: string) {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
}
function collect<T extends Node>(root: Node, match: (n: Node) => n is T): T[] {
  const found: T[] = [];
  function visit(n: Node) {
    if (match(n)) found.push(n);
    ts.forEachChild(n, visit);
  }
  visit(root);
  return found;
}
const printed = (node: Node) => printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile());
const shell = "apps/desktop/src/shell/";
const host = "apps/hostd/src/";
const app = "apps/mobile/src/";
const view = "apps/desktop/src/views/AgentsView.tsx";

function checkHeader(file: SourceFile) {
  // Match the complete JSX subtree, including nested conditionals and controls after child divs.
  // The separate archive item in the context menu remains accessible.
  const headers = collect(file, ts.isJsxElement).filter(n => n.openingElement.attributes.properties.some(p =>
    ts.isJsxAttribute(p) && p.name.getText() === "className" && /\bv3-tabs-right\b/.test(p.initializer?.getText() ?? "")));
  assert.equal(headers.length, 1, "expected one workbench action bar");
  const code = printed(headers[0]);
  assert.doesNotMatch(code, /openRecoveryModal|is-restore-alert|srec-trigger|RotateCcw|恢复|历史会话归档/i, "manual recovery control in workbench header");
}

test("workbench header has no manual recovery action", () => checkHeader(source(shell + "ShellWork.tsx")));

test("a nested recovery control fails while the archive outside the header remains legal", () => {
  const sample = (body: string) => parse("probe.tsx", `const view = <><div className="v3-tabs-right"><div><span /></div>${body}</div>
    <MenuItem onClick={() => openRecoveryModal()} label="历史会话归档…" /></>`);
  checkHeader(sample("<button>查看详情</button>"));
  for (const content of ['aria-label="恢复"', 'className="is-restore-alert"', 'data-testid="srec-trigger"',
    'onClick={() => openRecoveryModal()}', 'icon={<RotateCcw/>}', 'title="自动恢复中"']) {
    assert.throws(() => checkHeader(sample(`{active && <button ${content} />}`)), /manual recovery/);
  }
  assert.throws(() => checkHeader(sample("<button>恢复 {count}</button>")), /manual recovery/);
  assert.throws(() => checkHeader(parse("probe.tsx", "const empty = null;")), /action bar/);
});

test("sidebar keeps dormant sessions in the original agent list without a separate recovery strip", () => {
  const sidebar = source(shell + "ShellSidebar.tsx");
  assert.doesNotMatch(printed(sidebar), /sidebar-sleeping-sessions|休眠会话\s*[·•]|点进即恢复|点击即恢复/);
  const row = collect(sidebar, ts.isJsxElement).find(n => /\bv3-row v3-agent\b/.test(n.openingElement.getText()));
  assert.ok(row, "expected the native agent row");
  const attrs = printed(row.openingElement);
  assert.match(attrs, /data-agent-key=\{agent\.key\}/);
  assert.match(attrs, /data-dormant=\{[^}]*dormant/i);
  assert.match(printed(row), /<VendorIcon\s+harness=\{agent\.harness\}/);
  assert.match(printed(row), /v3-agent-title/);
});

function checkOpen(file: SourceFile) {
  const calls = collect(file, ts.isCallExpression);
  const wake = calls.filter(call => call.arguments.some(a => ts.isStringLiteralLike(a) && a.text === "session.wake"));
  assert.ok(wake.length, `${file.fileName} must call session.wake`);
  const aliases = collect(file, ts.isVariableDeclaration)
    .filter(d => d.initializer && /\.dormant\b/.test(printed(d.initializer))).map(d => d.name.getText());
  const hooks = calls.filter(call => /\buse(?:Layout|Focus)?Effect$/.test(call.expression.getText()));
  assert.ok(hooks.some(hook => {
    const body = hook.arguments[0];
    if (!body || !collect(body, ts.isIfStatement).some(n => /\.dormant\b/.test(printed(n.expression)) ||
      collect(n.expression, ts.isIdentifier).some(id => aliases.includes(id.text)))) return false;
    return wake.some(call => call.pos >= body.pos && call.end <= body.end &&
      call.arguments.some(arg => /agent:\s*agent\.key/.test(printed(arg))));
  }),
    `${file.fileName} must wake the dormant session on open, not on a manual action`);
}

function checkInput(file: SourceFile, tag: string, flag: string) {
  const inputs = collect(file, ts.isJsxSelfClosingElement).filter(n => n.tagName.getText() === tag);
  const locks = collect(file, ts.isVariableDeclaration)
    .filter(n => n.initializer && /dormant|waking/i.test(printed(n.initializer)) && ts.isIdentifier(n.name))
    .map(n => n.name.getText());
  assert.ok(inputs.length, `${file.fileName} has no ${tag}`);
  for (const input of inputs) for (const attr of input.attributes.properties) {
    if (!ts.isJsxAttribute(attr) || ![flag, "readOnly"].includes(attr.name.getText())) continue;
    const expr = attr.initializer?.getText() ?? "true";
    assert.doesNotMatch(expr, /dormant|waking/i, "a dormant session must not lock the composer");
    assert.ok(!collect(attr, ts.isIdentifier).some(id => locks.includes(id.text)), "composer lock depends on dormancy");
    const locked = attr.name.getText() === "editable" ? "false" : "true";
    assert.notEqual(expr.replace(/[{}\s]/g, ""), locked, "composer is permanently locked");
  }
}

test("dormant checks reject disconnected hooks, wrong targets and indirect input locks", () => {
  const code = `const asleep = agent.dormant;
    useEffect(() => { if (!asleep) return; void rpc(agent.deviceId, "session.wake", { agent: agent.key }); }, [asleep]);`;
  checkOpen(parse("probe.tsx", code));
  for (const invalid of [code.replace("agent.dormant", "false"), code.replace("useEffect", "onPress"),
    code.replace("agent.key", "other.key"), code.replace("session.wake", "session.read")]) {
    assert.throws(() => checkOpen(parse("probe.tsx", invalid)), /must/);
  }
  for (const input of ["disabled", "readOnly={agent.dormant}", "disabled={locked}"]) {
    const page = parse("probe.tsx", `const locked = agent.dormant; const field = <textarea ${input} />;`);
    assert.throws(() => checkInput(page, "textarea", "disabled"), /lock/);
  }
  assert.throws(() => checkInput(parse("probe.tsx", "const field = <RNTextInput editable={!agent.dormant}/>;"),
    "RNTextInput", "editable"), /lock/);
});

test("desktop opens dormant chat with automatic wake and an editable composer", () => {
  const desktop = source(view);
  checkOpen(desktop);
  assert.match(printed(desktop), /data-testid="agent-dormant-waking"/);
  checkInput(desktop, "textarea", "disabled");
});

test("mobile opens dormant chat with automatic wake and an editable composer", () => {
  checkOpen(source(app + "components/chat.tsx"));
  checkInput(source(app + "components/detail.tsx"), "RNTextInput", "editable");
});

test("workspace trust is invoked from both create and restore without machine-specific paths", () => {
  const trust = source(host + "codexTrust.ts");
  assert.doesNotMatch(trust.text, /(?:\/Users\/|\/home\/|[A-Z]:[\\/]+Users[\\/]+)[^\s/\\'"`]+/i, "hardcoded home directory");
  for (const file of ["create.ts", "sessionRestore.ts"]) {
    const tree = source(host + file);
    const bindings = tree.statements.filter(ts.isImportDeclaration).find(n => ts.isStringLiteral(n.moduleSpecifier) &&
      /^\.\/codexTrust(?:\.ts)?$/.test(n.moduleSpecifier.text))?.importClause?.namedBindings;
    assert.ok(bindings && ts.isNamedImports(bindings), `missing trust import in ${file}`);
    const names = bindings.elements.filter(el => !el.isTypeOnly).map(el => el.name.text);
    assert.ok(collect(tree, ts.isCallExpression).some(call => names.includes(call.expression.getText())), `unused trust helper in ${file}`);
  }
});

test("workspace trust actually emits the trusted level", () => {
  const tree = source(host + "codexTrust.ts");
  assert.match(printed(tree), /trust_level\s*=\s*\\?"trusted\\?"/, "the trust assignment must be executable, not a comment");
});

test("dormant projections explicitly preserve the sleeping flag without marking a blocked turn", () => {
  const rows = ["sessionRestore.ts", "host.ts"].flatMap(file => collect(source(host + file), ts.isObjectLiteralExpression))
    .filter(n => n.properties.some(p => ts.isPropertyAssignment(p) && p.name.getText() === "dormant"));
  assert.ok(rows.some(n => /\bdormant:\s*true\b/.test(printed(n))), "missing dormant projection");
  for (const row of rows) assert.doesNotMatch(printed(row), /\bstatus:\s*["'](?:blocked|needs_input)["']/);
});

test("send handler resolves a dormant target before dispatch", () => {
  const handler = collect(source(host + "host.ts"), ts.isPropertyAssignment).find(p => ts.isStringLiteral(p.name) &&
    ["terminal.send", "agent.send"].includes(p.name.text));
  assert.ok(handler, "missing send handler");
  const wakes = collect(handler.initializer, ts.isCallExpression).filter(call => /wake|resume.*dormant/i.test(call.expression.getText()));
  assert.ok(wakes.length, "missing send-time wake call");
  assert.ok(wakes.some(call => ts.isAwaitExpression(call.parent)), "send must await the wake result");
});

// Write the response and every trailing update in one chunk. The Promise continuation that
// clears the active turn cannot run between these frames, regardless of operating system timing.
test("a completed prompt fences late notifications in the same transport read", async t => {
  const { AcpAssistantRunner } = await import("../../apps/hostd/src/acpAssistantRunner.ts");
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const sessionId = "demo";
  const pick = seeded(0x0334);
  let count = 0;
  child.stdin.on("finish", () => child.emit("close"));
  child.stdin.on("data", data => {
    const { id, method } = JSON.parse(data.toString());
    if (id === undefined) return;
    const frame = (packet: object) => JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n";
    const update = (text: string, session = sessionId) => frame({ method: "session/update", params: { sessionId: session,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    const result = method === "initialize" ? { protocolVersion: 1 } : method === "session/new" ? { sessionId } : { stopReason: "end_turn" };
    let batch = frame({ id, result });
    if (method === "session/prompt") {
      batch = update("foreign", "other") + update("expected") + batch;
      for (let i = 0; i < 1024; i++) batch += update(String(pick(65536)));
      count++;
    }
    child.stdout.write(batch);
  });
  const runner = new AcpAssistantRunner({ harnesses: [{ id: "demo", command: process.execPath }],
    spawn: () => child as unknown as ChildProcessWithoutNullStreams });
  t.after(() => runner.dispose());
  for (const prompt of ["first", "next"]) {
    const deltas: string[] = [];
    const result = await runner.runPromptWithFallback({ harness: "demo", sessionKey: "qa", prompt, onDelta: text => deltas.push(text) });
    assert.ok(result.ok);
    assert.equal(result.text, "expected");
    assert.deepEqual(deltas, ["expected"]);
  }
  assert.equal(count, 2);
});

test("workbench evidence rejects stale history, fake wake, locked inputs and transient dialogs", async () => {
  const { auditDormant } = await import("../../scripts/verify/ui-qa-clickthrough.mjs");
  const first = { header: true, recovery: 0, strip: false, rows: 1, title: "模型角色与思考适配", vendor: "omp.webp",
    blocked: false, dormant: "true", selected: false, waking: false, history: false, editable: false };
  const opening = { ...first, selected: true, history: true, waking: true, editable: true };
  const last = { ...opening, dormant: "false", waking: false };
  const call = { method: "session.wake", agent: "dev-mac/hc:t5" };
  const evidence = { states: [first, opening, last], calls: [call], modalAdded: 0, modalCount: 0 };
  auditDormant(evidence);
  auditDormant({ ...evidence, states: [first, last] }); // Immediate response before the next paint.
  for (const calls of [[], [call, call], [{ ...call, agent: "sibling" }], [{ ...call, method: "session.events" }]]) {
    assert.throws(() => auditDormant({ ...evidence, calls }), /session.wake/);
  }
  for (const altered of [{ header: false }, { recovery: 1 }, { strip: true }, { rows: 2 }, { vendor: "shell.webp" },
    { title: "" }, { blocked: true }, { editable: false }]) {
    assert.throws(() => auditDormant({ ...evidence, states: [first, { ...opening, ...altered }, last] }));
  }
  for (const states of [[first, { ...last, history: false }], [first, { ...opening, history: false }, last],
    [first, { ...last, history: false }, last], [first, last, opening, last],
    [{ ...first, history: true }, last], [first, { ...last, editable: false }], [first, opening], [first, { ...last, waking: true }]]) {
    assert.throws(() => auditDormant({ ...evidence, states }));
  }
  for (const extra of [{ modalAdded: 1 }, { modalCount: 1 }]) assert.throws(() => auditDormant({ ...evidence, ...extra }), /dialog/);
});

test("the wake observer selects the demo dispatcher, not an unrelated transport and later RPC clients", async () => {
  const { demoProbes } = await import("../../scripts/verify/ui-qa-clickthrough.mjs");
  const client = `class Link{async call(t,n,s,r=15e3){return this.send(n,s)}}
    function load(){rpc(x,"session.events",{});rpc(x,"terminal.read",{});rpc(x,"session.wake",{})}`;
  const header = "const demo={async call(e,t,n){";
  const demo = `${header}if(t==="terminal.read")return {};if(t==="session.events")return [];
    if(t==="session.wake")return {ok:true}}}`;
  for (const [prefix, suffix, lineNumber] of [["", client, 0], [client + "\n", "", 2]] as const) {
    assert.deepEqual(demoProbes(prefix + demo + suffix), [{ lineNumber, columnNumber: header.length }]);
  }
  assert.deepEqual(demoProbes(client), []);
  assert.deepEqual(demoProbes(demo.replace("session.wake", "session.read") + client), []);
});

test("the wake observer removes every logpoint before the next viewport, including on failure", async () => {
  const { withWakeObserver } = await import("../../scripts/verify/ui-qa-clickthrough.mjs");
  const live = new Set<string>();
  const send = async (method: string, params?: { breakpointId: string }) => {
    if (method === "Debugger.setBreakpointByUrl") {
      assert.equal(live.size, 0, "duplicate logpoint");
      live.add("dispatch");
      return { breakpointId: "dispatch", locations: [{}] };
    }
    if (method === "Debugger.removeBreakpoint") assert.ok(live.delete(params!.breakpointId));
  };
  const probe = () => withWakeObserver(send, { url: "demo.js", lineNumber: 0, columnNumber: 0 }, async () => {
    assert.equal(live.size, 1);
    throw new Error("target failed");
  });
  for (let i = 0; i < 6; i++) await assert.rejects(probe(), /target failed/);
  assert.equal(live.size, 0);
});
