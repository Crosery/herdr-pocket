import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { AcpAssistantRunner } from "../src/acpAssistantRunner.ts";
import { askAgentBtw } from "../src/btw.ts";
import { ensureCodexProjectTrust } from "../src/codexTrust.ts";
import { HerdrApp, NoDesktopApp } from "../src/create.ts";
import { HcAdapter } from "../src/hc.ts";

const trusted = 'trust_level = "trusted"';
const header = (path: string) => `[projects.${JSON.stringify(path)}]`;
function fixture(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "trust-")));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const cwd = join(dir, "工作 1.0 # [a]"), home = join(dir, "settings"), file = join(home, "config.toml");
  mkdirSync(cwd);
  const seed = (text: string) => {
    mkdirSync(home, { recursive: true });
    writeFileSync(file, text);
  };
  return { dir, cwd, home, file, seed, read: () => readFileSync(file, "utf8"),
    ensure: (path = cwd) => ensureCodexProjectTrust(path, { codexHome: home, includeGitRoot: false }) };
}

function useHome(t: TestContext, home: string) {
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => { if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before; });
}

function stamp(file: string) {
  const { ino, mtimeNs, ctimeNs } = statSync(file, { bigint: true });
  return { ino, mtimeNs, ctimeNs };
}

test("an absent home is private, an empty file is valid and a trusted directory does not touch the file", async t => {
  const f = fixture(t);
  useHome(t, f.home);
  assert.equal((await ensureCodexProjectTrust(f.cwd, { includeGitRoot: false })).status, "updated");
  assert.equal(f.read(), `${header(f.cwd)}\n${trusted}\n`);
  if (process.platform !== "win32") {
    assert.equal(statSync(f.home).mode & 0o777, 0o700);
    assert.equal(statSync(f.file).mode & 0o777, 0o600);
    chmodSync(f.file, 0o640);
  }
  f.seed("");
  await f.ensure();
  if (process.platform !== "win32") assert.equal(statSync(f.file).mode & 0o777, 0o640);
  utimesSync(f.file, 1, 1);
  const before = stamp(f.file);
  assert.equal((await f.ensure(join(f.cwd, "."))).status, "trusted");
  assert.deepEqual(stamp(f.file), before);
  assert.deepEqual(readdirSync(f.home), ["config.toml"]);
});

test("quoted headers, comments, escaped triple quotes, multiline strings and arrays cannot fake a project", async t => {
  const f = fixture(t);
  const fake = [header(f.cwd), 'trust_level = "untrusted"'];
  const leading = ['title = "# [projects]" # """', 'body = """', 'escaped \\""" text', ...fake, '"""',
    "example = '''", ...fake, "'''", 'arr = [', '  { name = "# ]" }, # [projects]', ']',
    `# ${header(f.cwd)}`, `[ projects . '${f.cwd}' ] # primary`].join("\r\n");
  const rest = '\r\n# keep me\r\nextra = "yes"\r\n[next]\r\ntrust_level = "untrusted"';
  f.seed(leading + rest);
  assert.equal((await f.ensure()).status, "updated");
  assert.equal(f.read(), `${leading}\r\n${trusted}${rest}`);
  assert.equal((await f.ensure()).status, "trusted");
});

test("existing tables and dotted keys gain a single field in the same namespace", async t => {
  const f = fixture(t);
  const key = JSON.stringify(f.cwd);
  for (const [original, expected] of [
    [`${header(f.cwd)} # trailing`, `${header(f.cwd)} # trailing\n${trusted}\n`],
    [`projects.${key}.notes = 'old'\n[next]\n`, `projects.${key}.notes = 'old'\nprojects.${key}.${trusted}\n[next]\n`],
    [`[projects]\n${key}.notes = 1\n`, `[projects]\n${key}.notes = 1\n${key}.${trusted}\n`],
    [`[projects]\n${key} = { note = 'a,b' }\n`, `[projects]\n${key} = {${trusted},  note = 'a,b' }\n`],
  ] as const) {
    f.seed(original);
    assert.equal((await f.ensure()).status, "updated");
    assert.equal(f.read(), expected);
    assert.equal((await f.ensure()).status, "trusted");
  }
});

test("dotted and inline overrides, escaped keys and both string styles are authoritative", async t => {
  const f = fixture(t);
  const key = JSON.stringify(f.cwd).replace("工", "\\u5DE5");
  for (const level of ["untrusted", "trusted"]) {
    for (const text of [
      `projects . ${key} . 'trust_level' = '${level}' # note`,
      `[projects]\n${key}.trust_level = "${level}"`,
      `[projects.'${f.cwd}']\n"trust_level" = "${level}"`,
      `projects = { ${key} = { trust_level = '${level}' } }`,
      `${header(f.cwd)}\ntrust_level = """${level}"""`,
    ]) {
      f.seed(text);
      const before = stamp(f.file);
      assert.equal((await f.ensure()).status, level);
      assert.deepEqual(stamp(f.file), before);
      assert.equal(f.read(), text);
    }
  }
});

test("worktree files, directory roots and logical and native aliases share one trust decision", async t => {
  const f = fixture(t);
  const alias = join(f.dir, "alias"), child = join(f.cwd, "nested", "src");
  mkdirSync(child, { recursive: true });
  symlinkSync(f.cwd, alias, "junction");
  writeFileSync(join(f.cwd, ".git"), "gitdir: ../metadata\n");
  const entry = join(alias, "nested", "src");
  const paths = [entry, child, alias, f.cwd];
  const run = () => ensureCodexProjectTrust(entry, { codexHome: f.home });
  assert.equal((await run()).status, "updated");
  for (const path of paths) assert.equal(f.read().split(header(path)).length, 2);
  assert.equal((await run()).status, "trusted");
  for (const path of paths) {
    const original = `${header(path)}\ntrust_level = 'untrusted'\n`;
    f.seed(original);
    assert.equal((await run()).status, "untrusted");
    assert.equal(f.read(), original);
  }
  f.seed("");
  mkdirSync(join(f.cwd, "nested", ".git"));
  await run();
  assert.ok(f.read().includes(header(join(f.cwd, "nested"))));
  assert.ok(!f.read().includes(header(f.cwd)));
  f.seed("");
  await f.ensure(entry);
  assert.ok(f.read().includes(header(child)) && !f.read().includes(header(join(f.cwd, "nested"))));
});

test("paths with spaces, Unicode, backslashes and punctuation round-trip as literal TOML keys", async t => {
  const f = fixture(t);
  const dir = join(f.dir, process.platform === "win32" ? "文件 'a' # [test]" : `C:\\文件 'a' "b"\n# [test]`);
  mkdirSync(dir);
  await f.ensure(dir);
  assert.equal(f.read(), `${header(dir)}\n${trusted}\n`);
  assert.equal((await f.ensure(dir)).status, "trusted");
});

test("empty cwd, missing directories, ambiguous TOML or an invalid file never replace user bytes", async t => {
  const f = fixture(t);
  await f.ensure("");
  await f.ensure(join(f.cwd, "missing"));
  assert.equal(existsSync(f.home), false);
  for (const text of ['body = """\nnot closed', '[projects', 'projects = 3', `${header(f.cwd)}\n${header(f.cwd)}`,
    `${header(f.cwd)}\n${trusted}\ntrust_level = 'untrusted'`]) {
    f.seed(text);
    const before = stamp(f.file);
    await f.ensure();
    assert.equal(f.read(), text);
    assert.deepEqual(stamp(f.file), before);
  }
  writeFileSync(f.file, Buffer.from([0xff, 0xfe]));
  await f.ensure();
  assert.deepEqual(readFileSync(f.file), Buffer.from([0xff, 0xfe]));
});

test("64 simultaneous writers and retries through different home aliases lose no projects", async t => {
  const f = fixture(t);
  f.seed('# keep\nname = "safe"\n');
  const alias = join(f.dir, "home-alias");
  symlinkSync(f.home, alias, "junction");
  const paths = Array.from({ length: 64 }, (_, i) => join(f.dir, `project-${i}`));
  for (const path of paths) mkdirSync(path);
  const before = f.read();
  const results = await Promise.all(paths.flatMap(path => [alias, f.home].map(codexHome =>
    ensureCodexProjectTrust(path, { codexHome, includeGitRoot: false }))));
  assert.equal(results.filter(r => r.status === "updated").length, paths.length);
  assert.equal(results.filter(r => r.status === "trusted").length, paths.length);
  assert.equal(f.read().startsWith(before), true);
  assert.equal(f.read().split(trusted).length, paths.length + 1);
  for (const path of paths) assert.equal(f.read().split(header(path)).length, 2);
  assert.deepEqual(readdirSync(f.home), ["config.toml"]);
});

test("eight independent processes preserve all 64 commits without lock or temp debris", async t => {
  const f = fixture(t);
  const paths = Array.from({ length: 64 }, (_, i) => join(f.dir, `worker-${i}`));
  for (const path of paths) mkdirSync(path);
  const program = `import {ensureCodexProjectTrust} from ${JSON.stringify(new URL("../src/codexTrust.ts", import.meta.url).href)};
    for (const cwd of process.argv.slice(1)) {
      if ((await ensureCodexProjectTrust(cwd, {includeGitRoot:false})).status !== 'updated') process.exitCode = 1;
    }`;
  await Promise.all(Array.from({ length: 8 }, (_, i) => promisify(execFile)(process.execPath,
    ["--input-type=module", "-e", program, "--", ...paths.slice(i * 8, (i + 1) * 8)],
    { env: { ...process.env, CODEX_HOME: f.home } })));
  for (const path of paths) assert.equal(f.read().split(header(path)).length, 2);
  assert.deepEqual(readdirSync(f.home), ["config.toml"]);
});

test("terminal launch checks the actual command before wrapping and preserves cwd, labels, argv and env", async t => {
  const f = fixture(t);
  mkdirSync(join(f.cwd, ".git"));
  const env = { CODEX_HOME: f.home, SHELL: "/bin/sh" };
  const hc = new HcAdapter(join(f.dir, "missing"));
  const calls: Record<string, unknown>[] = [];
  const ready: boolean[] = [];
  Object.assign(hc, { oneShot: async (method: string, params: Record<string, unknown>) => {
    assert.equal(method, "terminal.run");
    calls.push(params);
    ready.push(existsSync(f.file) && f.read().includes(header(f.cwd)));
    return { result: { address: "unit" } };
  } });
  await hc.spawnTerminal(["other", "codex"], f.cwd, env);
  const argv = [join(f.dir, "codex.cmd"), "resume", "opaque"];
  await hc.spawnTerminal(argv, f.cwd, env);
  const same = stamp(f.file);
  await hc.spawnTerminal(["codex"], f.cwd, env, { returnToShell: true });
  assert.deepEqual(stamp(f.file), same);
  assert.deepEqual(ready, [false, true, true]);
  assert.equal(calls[1]?.cwd, f.cwd);
  assert.deepEqual(calls[1]?.argv, argv);
  assert.deepEqual(calls[1]?.env, env);
  assert.deepEqual(calls[2]?.labels, { "pocket.launcher": "codex" });
  const blocked = join(f.dir, "not-a-folder");
  writeFileSync(blocked, "preserved");
  assert.equal(await hc.spawnTerminal(["codex"], f.cwd, { CODEX_HOME: blocked }), "unit");
  assert.equal(readFileSync(blocked, "utf8"), "preserved");
});

test("desktop create prepares the selected folder before invoking the desktop command", async t => {
  const f = fixture(t);
  mkdirSync(join(f.cwd, ".git"));
  useHome(t, f.home);
  const app = new HerdrApp(join(f.dir, "missing-app"));
  await assert.rejects(app.create({ launcher: "shell", folder: f.cwd }), NoDesktopApp);
  assert.equal(existsSync(f.file), false);
  await assert.rejects(app.create({ launcher: "codex", folder: f.cwd }), NoDesktopApp);
  assert.equal(f.read(), `${header(f.cwd)}\n${trusted}\n`);
});

test("the native fork prepares the selected project but never a temporary fallback directory", async t => {
  const f = fixture(t);
  mkdirSync(join(f.cwd, ".git"));
  const observed: boolean[] = [];
  for (const cwd of [join(f.dir, "absent"), f.cwd]) {
    const result = await askAgentBtw({ key: "demo/hc:unit", deviceId: "demo", source: "hc", localId: "unit",
      title: "Fixture", cwd, status: "idle", harness: "codex", sessionKey: "codex:unit", isShell: false, updatedAt: 0 }, "Read", {
      homeDir: f.dir, env: { CODEX_HOME: f.home }, findBins: async () => new Map([["codex", process.execPath]]),
      runner: async req => {
        observed.push(existsSync(f.file) && f.read().includes(header(req.cwd!)));
        return JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } });
      },
    });
    assert.equal(result.answer, "done");
  }
  assert.deepEqual(observed, [false, true]);
  assert.equal(f.read(), `${header(f.cwd)}\n${trusted}\n`);
});

test("ACP uses the child home before project launch, with no trust side effects on discovery or other adapters", async t => {
  const f = fixture(t);
  mkdirSync(join(f.cwd, ".git"));
  const peer = `require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const { id, method } = JSON.parse(line);
    const result = method === 'initialize' ? {protocolVersion:1} : method === 'session/new' ? {sessionId:'unit'} : {stopReason:'end_turn'};
    console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
  });`;
  const ready: boolean[] = [];
  const runner = new AcpAssistantRunner({
    harnesses: ["codex", "local"].map(id => ({ id, command: process.execPath, args: ["-e", peer] })),
    env: { ...process.env, CODEX_HOME: f.home },
    spawn(command, args, options) {
      ready.push(existsSync(f.file) && f.read().includes(header(f.cwd)));
      return spawn(command, args, options);
    },
  });
  try {
    await runner.listModels("codex", { cwd: f.cwd });
    for (const harness of ["local", "codex"]) {
      const result = await runner.runPromptWithFallback({ harness, sessionKey: harness, prompt: "Hello", cwd: f.cwd });
      assert.ok(result.ok);
    }
    assert.deepEqual(ready, [false, false, true]);
  } finally {
    await runner.close();
  }
});

test("a child table may precede its parent without hiding an explicit refusal", async t => {
  const f = fixture(t);
  const project = `projects.${JSON.stringify(f.cwd)}`;
  const children = `[${project}.details]\nnote = 'retained'\n`;
  for (const suffix of ["", "trust_level = 'untrusted'\n"]) {
    const original = `${children}[${project}]\n${suffix}`;
    f.seed(original);
    assert.equal((await f.ensure()).status, suffix ? "untrusted" : "updated");
    assert.equal(f.read(), suffix ? original : `${original}${trusted}\n`);
  }
});

test("conflicting editor changes between fsync and rename survive and an explicit denial wins", async t => {
  const f = fixture(t);
  f.seed("# initial\n");
  const input = await open(f.file, "r");
  const proto = Object.getPrototypeOf(input) as typeof input;
  const sync = proto.sync;
  await input.close();
  let change = "";
  t.mock.method(proto, "sync", async function(this: typeof input) {
    await sync.call(this);
    if (change) { f.seed(change); change = ""; }
  });
  change = "# concurrent edit\n";
  assert.equal((await f.ensure()).status, "updated");
  assert.equal(f.read(), `# concurrent edit\n${header(f.cwd)}\n${trusted}\n`);
  f.seed("# reset\n");
  const refusal = `${header(f.cwd)}\ntrust_level = 'untrusted'\n`;
  change = refusal;
  assert.equal((await f.ensure()).status, "untrusted");
  assert.equal(f.read(), refusal);
  assert.deepEqual(readdirSync(f.home), ["config.toml"]);
});

test("a linked config is left in place and a read-only file is not replaced via its parent", async t => {
  const f = fixture(t);
  f.seed("# keep\n");
  if (process.platform !== "win32") {
    chmodSync(f.file, 0o444);
    assert.equal((await f.ensure()).status, "unavailable");
    assert.equal(f.read(), "# keep\n");
    chmodSync(f.file, 0o600);
  }
  const other = join(f.dir, "other");
  mkdirSync(other);
  linkSync(f.file, join(other, "config.toml"));
  const before = stamp(f.file);
  assert.equal((await ensureCodexProjectTrust(f.cwd, { codexHome: other, includeGitRoot: false })).status, "unavailable");
  assert.deepEqual(stamp(f.file), before);
  assert.equal(f.read(), "# keep\n");
});

test("an isolated native fork uses the supplied home and cannot write to the host's config", async t => {
  const f = fixture(t);
  useHome(t, f.home);
  mkdirSync(join(f.cwd, ".git"));
  const childHome = join(f.dir, "isolated");
  const result = await askAgentBtw({ key: "demo/hc:unit", deviceId: "demo", source: "hc", localId: "unit",
    cwd: f.cwd, status: "idle", harness: "codex", sessionKey: "codex:unit", isShell: false, updatedAt: 0 }, "Read", {
    homeDir: childHome, findBins: async () => new Map([["codex", process.execPath]]),
    runner: async () => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }),
  });
  assert.equal(result.answer, "ok");
  assert.equal(existsSync(f.home), false);
  assert.equal(readFileSync(join(childHome, ".codex", "config.toml"), "utf8"), `${header(f.cwd)}\n${trusted}\n`);
});
