import assert from "node:assert/strict";
import test from "node:test";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileSessionBindAliveHook";
const fsSpec = "node:fs";
const urlSpec = "node:url";
const modSpec = "node:module";

async function ensureProtocolHook(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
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

interface ChatSessionStateHelpers {
  isMobileLiveBusyAgent: (input: { exitedToShell: boolean; isShell: boolean; status: string | undefined }) => boolean;
  resolveMobileNotFoundAction: (input: {
    exitedToShell: boolean;
    isShell: boolean;
    hasLiveEvents: boolean;
    hadActive: boolean;
    cleanCleared: boolean;
  }) => {
    shouldWipe: boolean;
    sessionEnded: boolean;
    waitingForSession: boolean;
  };
}

const { isMobileLiveBusyAgent, resolveMobileNotFoundAction } = (await import(
  "../src/lib/chatSessionState.ts"
)) as ChatSessionStateHelpers;

test("resolveMobileNotFoundAction preserves live ChatUI while TUI is alive and wipes only when exited/shell", () => {
  assert.deepEqual(
    resolveMobileNotFoundAction({
      exitedToShell: false,
      isShell: false,
      hasLiveEvents: true,
      hadActive: true,
      cleanCleared: false,
    }),
    {
      shouldWipe: false,
      sessionEnded: false,
      waitingForSession: false,
    },
  );

  assert.deepEqual(
    resolveMobileNotFoundAction({
      exitedToShell: false,
      isShell: false,
      hasLiveEvents: false,
      hadActive: false,
      cleanCleared: false,
    }),
    {
      shouldWipe: false,
      sessionEnded: false,
      waitingForSession: true,
    },
  );

  assert.deepEqual(
    resolveMobileNotFoundAction({
      exitedToShell: true,
      isShell: false,
      hasLiveEvents: true,
      hadActive: true,
      cleanCleared: false,
    }),
    {
      shouldWipe: true,
      sessionEnded: true,
      waitingForSession: true,
    },
  );

  assert.deepEqual(
    resolveMobileNotFoundAction({
      exitedToShell: false,
      isShell: true,
      hasLiveEvents: true,
      hadActive: true,
      cleanCleared: true,
    }),
    {
      shouldWipe: true,
      sessionEnded: false,
      waitingForSession: true,
    },
  );
});

test("isMobileLiveBusyAgent gates crash recovery banner and chat.tsx uses resolveMobileNotFoundAction", async () => {
  assert.equal(isMobileLiveBusyAgent({ exitedToShell: false, isShell: false, status: "working" }), true);
  assert.equal(isMobileLiveBusyAgent({ exitedToShell: false, isShell: false, status: "blocked" }), true);
  assert.equal(isMobileLiveBusyAgent({ exitedToShell: false, isShell: false, status: "idle" }), false);
  assert.equal(isMobileLiveBusyAgent({ exitedToShell: true, isShell: false, status: "working" }), false);
  assert.equal(isMobileLiveBusyAgent({ exitedToShell: false, isShell: true, status: "working" }), false);

  const { readFileSync } = (await import(fsSpec)) as { readFileSync: (p: string, enc: string) => string };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const chatSrc = readFileSync(fileURLToPath(new URL("../src/components/chat.tsx", import.meta.url)), "utf8");
  assert.ok(chatSrc.includes("resolveMobileNotFoundAction("));
  assert.ok(chatSrc.includes("isMobileLiveBusyAgent("));
  assert.ok(chatSrc.includes("if (nf.shouldWipe)"));
});
