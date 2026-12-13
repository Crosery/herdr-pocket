import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { switchLoadedCodexEffort } from "../src/codexThread.ts";

const model = "demo/gpt-6.3-astra";
const efforts = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const session = randomUUID();
const agent = { sessionKey: `codex:${session}`, model, cwd: "/project", programPid: 12 };

async function fixture(t: test.TestContext, mode = "ok") {
  const home = mkdtempSync(join(tmpdir(), "eff-"));
  const dir = join(home, "app-server-control");
  mkdirSync(dir);
  const config = join(home, "config.toml");
  writeFileSync(config, 'model_reasoning_effort = "xhigh"');
  const server = createServer();
  const ws = new WebSocketServer({ server });
  const calls: string[] = [];
  const writes: unknown[] = [];
  let value = "xhigh";
  ws.on("connection", (socket) =>
    socket.on("message", (data) => {
      const { method, id, params } = JSON.parse(String(data));
      calls.push(method);
      function reply(result: unknown) {
        socket.send(JSON.stringify({ id, result }));
      }
      switch (method) {
        case "initialize":
          return reply({ codexHome: mode === "wrong-home" ? dir : home });
        case "initialized":
          return;
        case "thread/loaded/list":
          return reply({ data: mode === "missing" ? [] : [session], nextCursor: null });
        case "thread/read":
          assert.equal(params.threadId, session);
          assert.equal(params.includeTurns, false);
          return reply({
            thread: {
              id: session,
              cwd: agent.cwd,
              model: mode === "provider" ? `other/${model.split("/")[1]}` : model,
              modelProvider: "mock",
              status: { type: mode === "busy" ? "active" : "idle" },
              reasoningEffort: value,
            },
          });
        case "model/list":
          return reply({
            data: [
              {
                model: model.split("/")[1],
                supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })),
              },
              {
                model,
                supportedReasoningEfforts: (mode === "unsupported" ? efforts.slice(0, 5) : efforts).map(
                  (reasoningEffort) => ({ reasoningEffort }),
                ),
              },
            ],
            nextCursor: null,
          });
        case "thread/settings/update":
          writes.push(params);
          if (mode === "lost") return socket.close();
          if (mode !== "stale") value = params.effort;
          if (mode === "notify")
            socket.send(
              JSON.stringify({
                method: "thread/settings/updated",
                params: { threadId: session, threadSettings: { model, effort: value } },
              }),
            );
          return reply({});
        default:
          assert.fail(`unexpected ${method}`);
      }
    }),
  );
  await new Promise<void>((resolve) => server.listen(join(dir, "app-server-control.sock"), resolve));
  t.after(async () => {
    for (const client of ws.clients) client.terminate();
    ws.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  });
  return {
    writes,
    calls,
    config,
    run: (level: string, guard = () => {}) => switchLoadedCodexEffort(agent, level, guard, home),
  };
}

test("the running server accepts only the selected thread's exact catalog and readback; no event required", async (t) => {
  if (process.platform === "win32") {
    assert.equal(
      await switchLoadedCodexEffort(agent, "persistent", () => assert.fail("no Unix transport"), tmpdir()),
      undefined,
    );
    return;
  }
  for (const mode of ["ok", "notify"]) {
    const f = await fixture(t, mode);
    for (const level of efforts) {
      const result = await f.run(level);
      assert.equal(result?.currentThinking, level);
      assert.equal(result?.currentModel, model);
      assert.deepEqual(f.writes.at(-1), { threadId: session, effort: level });
      assert.equal(f.calls.at(-1), "thread/read");
    }
    assert.equal(f.writes.length, 7);
    assert.equal(readFileSync(f.config, "utf8"), 'model_reasoning_effort = "xhigh"');
  }
});

test("missing owner, replaced instance, busy turn, unsupported sibling and lost response cannot cause a second write", async (t) => {
  if (process.platform === "win32") {
    assert.equal(
      await switchLoadedCodexEffort(agent, "persistent", () => assert.fail("no Unix transport"), tmpdir()),
      undefined,
    );
    return;
  }
  for (const mode of ["wrong-home", "missing", "provider", "busy", "unsupported", "lost", "stale", "replaced"]) {
    const f = await fixture(t, mode);
    const result = await f
      .run("persistent", () => {
        if (mode === "replaced") throw Error("changed");
      })
      .catch(() => undefined);
    assert.equal(result?.currentThinking, undefined, mode);
    assert.equal(f.writes.length, mode === "lost" || mode === "stale" ? 1 : 0, mode);
    assert.ok(!f.calls.some((s) => /resume|steer|config|turn\//.test(s)));
  }
});
