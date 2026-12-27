/**
 * Regression suite for ConnectorQuickAuthManager post-abort late-resolution guards:
 * 1. Cancelling while `device/code` POST is in flight keeps status `"cancelled"` even if fetch
 *    ignores AbortSignal and resolves later (never flips back to `"pending"` or starts polling).
 * 2. Cancelling while `oauth/access_token` poll POST is in flight keeps status `"cancelled"` and
 *    NEVER persists a connector into the vault even if a late response returns an `access_token`.
 * 3. Cancelling while `oauth/access_token` poll POST is in flight keeps status `"cancelled"` even
 *    if a late response returns invalid JSON or an error payload (never clobbers to `"failed"`).
 * 4. Once status enters `"saving"`, `cancel()` stays non-destructive and allows completion to `"connected"`.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { ConfigStore, Sealer } from "../src/assistant/configstore.ts";
import { ConnectorQuickAuthManager } from "../src/assistant/connectorQuickAuth.ts";
import { ConnectorSetupFlow } from "../src/assistant/connectorSetupFlow.ts";
import { ConnectorTester } from "../src/assistant/connectorTest.ts";
import { Store } from "../src/store.ts";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createFixture(t: TestContext, fetchImpl: typeof fetch) {
  const dir = mkdtempSync(join(os.tmpdir(), "hp-cqa-abort-"));
  const dbPath = join(dir, "relay.db");
  const store = new Store(dbPath);
  const sealer = new Sealer(null);
  const config = new ConfigStore(store, sealer, { targets: [] });
  const connectorSetupFlow = new ConnectorSetupFlow({
    store,
    config,
    connectorTester: new ConnectorTester(),
    turnMailbox: store.turnMailbox(sealer),
    getItemById: () => undefined,
    upsertItem: (item) => item,
    broadcastConnectorReady: () => {},
    onConfigMutated: () => {},
    onWakeMainMailbox: () => {},
  });
  let mutations = 0;
  const manager = new ConnectorQuickAuthManager({
    store,
    config,
    connectorSetupFlow,
    onConfigMutated: () => {
      mutations += 1;
    },
    githubClientId: "test-gh-client-id",
    fetchImpl,
    pollIntervalOverrideMs: 5,
  });
  t.after(() => {
    manager.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    manager,
    config,
    getMutations: () => mutations,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe("ConnectorQuickAuthManager abort race guards", () => {
  test("late device/code response after cancel never flips status back to pending or starts polling", async (t) => {
    const beginGate = deferred<Response>();
    let tokenPolls = 0;
    const { manager, config, getMutations } = createFixture(t, async (input) => {
      const url = String(input);
      if (url.includes("/login/device/code")) return beginGate.promise;
      if (url.includes("/login/oauth/access_token")) {
        tokenPolls += 1;
        return jsonResponse({ error: "authorization_pending" });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const view = await manager.startGithubDeviceFlowReady({ actor: "tester" }, 10);
    assert.equal(view.status, "starting");

    const cancelled = manager.cancel(view.id);
    assert.equal(cancelled?.status, "cancelled");

    // Fetch ignores AbortSignal and resolves late with a valid device code.
    beginGate.resolve(
      jsonResponse({
        device_code: "dc-late-1",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 1,
      }),
    );
    await flushMicrotasks();

    const after = manager.poll(view.id);
    assert.equal(after?.status, "cancelled");
    assert.equal(tokenPolls, 0);
    assert.equal((config.effective().view.connectors ?? []).length, 0);
    assert.equal(getMutations(), 0);
  });

  test("late access_token response after cancel never saves connector to vault or clobbers status", async (t) => {
    const tokenGate = deferred<Response>();
    const tokenStarted = deferred<void>();
    let userFetches = 0;
    const { manager, config, getMutations } = createFixture(t, async (input) => {
      const url = String(input);
      if (url.includes("/login/device/code")) {
        return jsonResponse({
          device_code: "dc-poll-1",
          user_code: "WXYZ-5678",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 1,
        });
      }
      if (url.includes("/login/oauth/access_token")) {
        tokenStarted.resolve();
        return tokenGate.promise;
      }
      if (url.includes("api.github.com/user")) {
        userFetches += 1;
        return jsonResponse({ login: "late-user" });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const view = await manager.startGithubDeviceFlowReady({ actor: "tester" }, 500);
    assert.equal(view.status, "pending");
    await tokenStarted.promise;

    const cancelled = manager.cancel(view.id);
    assert.equal(cancelled?.status, "cancelled");

    // Late token response arrives despite abort — must be discarded without saving.
    tokenGate.resolve(jsonResponse({ access_token: "gho_late_token_must_not_persist" }));
    await flushMicrotasks();

    const after = manager.poll(view.id);
    assert.equal(after?.status, "cancelled");
    assert.equal(userFetches, 0);
    assert.equal((config.effective().view.connectors ?? []).length, 0);
    assert.equal(getMutations(), 0);
  });

  test("late invalid/error token response after cancel stays cancelled instead of failed", async (t) => {
    const tokenGate = deferred<Response>();
    const tokenStarted = deferred<void>();
    const { manager } = createFixture(t, async (input) => {
      const url = String(input);
      if (url.includes("/login/device/code")) {
        return jsonResponse({
          device_code: "dc-poll-2",
          user_code: "EFGH-9012",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 1,
        });
      }
      if (url.includes("/login/oauth/access_token")) {
        tokenStarted.resolve();
        return tokenGate.promise;
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const view = await manager.startGithubDeviceFlowReady({ actor: "tester" }, 500);
    assert.equal(view.status, "pending");
    await tokenStarted.promise;

    const cancelled = manager.cancel(view.id);
    assert.equal(cancelled?.status, "cancelled");

    tokenGate.resolve(new Response("not-json", { status: 500 }));
    await flushMicrotasks();

    const after = manager.poll(view.id);
    assert.equal(after?.status, "cancelled");
  });

  test("cancel during saving remains non-cancellable and completes cleanly to connected", async (t) => {
    const userGate = deferred<Response>();
    const userStarted = deferred<void>();
    const { manager, config, getMutations } = createFixture(t, async (input) => {
      const url = String(input);
      if (url.includes("/login/device/code")) {
        return jsonResponse({
          device_code: "dc-save-1",
          user_code: "SAVE-1111",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 1,
        });
      }
      if (url.includes("/login/oauth/access_token")) {
        return jsonResponse({ access_token: "gho_valid_saving_token" });
      }
      if (url.includes("api.github.com/user")) {
        userStarted.resolve();
        return userGate.promise;
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const view = await manager.startGithubDeviceFlowReady({ actor: "tester" }, 500);
    await userStarted.promise;

    const duringSaving = manager.cancel(view.id);
    assert.equal(duringSaving?.status, "saving");

    userGate.resolve(jsonResponse({ login: "octo-verified" }));
    await flushMicrotasks();

    const after = manager.poll(view.id);
    assert.equal(after?.status, "connected");
    assert.equal((config.effective().view.connectors ?? []).length, 1);
    assert.equal(getMutations(), 1);
  });
});
