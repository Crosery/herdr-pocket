import assert from "node:assert/strict";
import test from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";

const HOOK_KEY = "__hp_mobile_chaos33_hook__";
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve?: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (s: string, c?: { parentURL?: string }) => unknown,
    ) => unknown;
  }) => void;
}

const fsSpec = "node:fs";
const urlSpec = "node:url";
const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

async function ensureProtocolHook(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;
  const modSpec = "node:module";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

await ensureProtocolHook();

const protocol = (await import("@herdr-pocket/protocol")) as typeof import("@herdr-pocket/protocol");
const { createInitialMobileSessionState, resolveMobileSessionTransition } = await import("../src/lib/chatSessionState.ts");
const { buildMobileAskState, parseChoices } = await import("../src/lib/choices.ts");
const { HARNESS_GLYPHS } = await import("../src/lib/harnessIcons.ts");
const { builtinSlashCommands } = await import("../src/lib/slashCommands.ts");

const MOBILE_VENDORS_URL = new URL("../assets/vendors/", import.meta.url);

test("CHAOS-MOB-33-01: all 33 Uniflo harnesses + mcode/mimo have valid disk stickers, HARNESS_GLYPHS SVGs & slash commands", () => {
  assert.equal(protocol.UNIFLO_HARNESS_IDS.length, 33);

  for (const id of protocol.UNIFLO_HARNESS_IDS) {
    const entry = protocol.HARNESS_REGISTRY.find((e) => e.id === id)!;
    const stickerFile = id === "claude" ? "claude-code.webp" : `${id}.webp`;
    assert.ok(existsSync(fileURLToPath(new URL(stickerFile, MOBILE_VENDORS_URL))), `missing mobile vendor webp: ${stickerFile}`);

    const glyph = HARNESS_GLYPHS[id];
    assert.ok(Array.isArray(glyph) && glyph.length > 0, `missing mobile HARNESS_GLYPHS for ${id}`);
    for (const p of glyph) {
      assert.ok(typeof p.d === "string" && p.d.trim().length > 0, `invalid SVG path for ${id}`);
    }

    for (const variant of [id, entry.primaryBin, ...entry.aliases]) {
      assert.equal(protocol.canonicalUnifloHarnessId(variant), id);
      const cmds = builtinSlashCommands(variant, false);
      assert.ok(cmds.length >= 8, `mobile slash commands sparse for ${variant}`);
      assert.ok(cmds.some((c) => c.name === "/btw") && cmds.some((c) => c.name === "/usage"));
    }
  }
});

test("CHAOS-MOB-33-02: 1,000 rapid terminal<->ChatUI transitions & Ask deck cycles across all 33 harnesses + mcode", () => {
  const init = createInitialMobileSessionState({
    agentKey: "dev/hc:t1",
    agentSessionKey: "minimax:ses_init",
    program: "pid:9999",
    exitedToShell: false,
  });
  let state = init.sessionState;
  let ended = init.sessionEnded;

  for (let i = 0; i < 1_000; i += 1) {
    const id = protocol.UNIFLO_HARNESS_IDS[i % protocol.UNIFLO_HARNESS_IDS.length]!;
    const exited = i % 5 === 4;
    const program = exited ? "shell" : `pid:${10_000 + i}`;
    const sessionKey = exited ? undefined : `${id}:ses_${i}`;
    const input = {
      agentKey: "dev/hc:t1",
      agentSessionKey: sessionKey,
      program,
      exitedToShell: exited,
    };

    const res = resolveMobileSessionTransition(state, ended, input);
    if (exited) {
      assert.equal(res.session, undefined, `exit-to-shell at step ${i} (${id}) must clear session`);
      assert.equal(res.nextEnded, true);
    } else {
      assert.equal(res.session, sessionKey, `program switch at step ${i} (${id}) must bind new session`);
      assert.equal(res.nextEnded, false);
    }
    // Strict idempotency check: re-evaluating converged state produces zero state/ended churn!
    const idem = resolveMobileSessionTransition(res.nextState, res.nextEnded, input);
    assert.equal(idem.stateChanged, false);
    assert.equal(idem.endedChanged, false);
    state = res.nextState;
    ended = res.nextEnded;

    const screen = [
      `[${id}] Confirm operation #${i}?`,
      "❯ 1. Proceed (Recommended)",
      "  2. Skip",
      "  3. Cancel (esc)",
    ];
    const choices = parseChoices(screen);
    assert.equal(choices.length, 3);
    const askEvent: ConvEvent = {
      id: `ev-${i}`,
      kind: "tool_call",
      call_id: `c-${i}`,
      name: id === "omp" ? "ask" : id === "dsh" ? "ask_user_question" : "AskUserQuestion",
      input:
        id === "omp"
          ? { i: "Confirm", html: "<form><p>Proceed?</p><label>Proceed (Recommended)</label><label>Skip</label></form>" }
          : { questions: [{ question: `Confirm operation #${i}?`, options: ["Proceed (Recommended)", "Skip", "Cancel"] }] },
      ts: i * 100,
    } as ConvEvent;
    const askState = buildMobileAskState({
      agent: { status: "blocked", interaction: undefined },
      events: [askEvent],
      tailLines: screen,
      liveChoices: choices,
    });
    assert.ok(askState && askState.entries.length === 3);
    assert.equal(askState.entries[0]!.recommended, true);
    assert.deepEqual(
      protocol.buildChoiceSelectKeys({ entries: askState.entries, targetKey: "2", harness: id === "minimax" ? "mcode" : id }),
      ["down", "enter"],
    );
  }
});
