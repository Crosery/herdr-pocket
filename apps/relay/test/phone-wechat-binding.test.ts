import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import type { AssistantConnectorConfig } from "@herdr-pocket/protocol";
import type { SocialProvisionDeps } from "../src/assistant/socialProvision.ts";
import { Relay } from "../src/server.ts";

// Use the real Relay's route, provisioning callback, ConfigStore and SQLite
// without opening sockets or starting an IM transport.
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "phone-binding-"));
  const relay = new Relay({ dbPath: join(dir, "relay.db"), log: () => {} });
  t.after(async () => { await relay.close(); rmSync(dir, { recursive: true, force: true }); });
  const app = relay as unknown as {
    wechatBridge: { sync: () => void; verifyManualCredentials: () => Promise<{ baseUrl: string }> };
    socialProvisioner: { deps: SocialProvisionDeps };
    handleAssistant: (req: unknown, res: unknown, path: string, actor: string) => Promise<void>;
  };
  const baseUrl = "https://offline.invalid";
  app.wechatBridge.sync = () => {};
  app.wechatBridge.verifyManualCredentials = async () => ({ baseUrl });
  const qr = (ownerIlinkId: string, botId: string) => app.socialProvisioner.deps.onConnected({
    label: "微信", kind: "wechat", note: "", endpoint: baseUrl + "/", accountHint: ownerIlinkId.slice(0, 48),
    credentials: { kind: "wechat", botToken: "fixture", baseUrl, ownerIlinkId, botId },
  }, "fixture");
  const manual = async (ownerIlinkId?: string, connectorId?: string, expected = 200) => {
    const url = "/v1/assistant/social/connect";
    const body = JSON.stringify({ platform: "wechat", botToken: "fixture", ownerIlinkId, connectorId });
    const req = Object.assign(Readable.from([Buffer.from(body)]), { method: "POST", url, headers: {} });
    let code = 0, connector: AssistantConnectorConfig | undefined;
    await app.handleAssistant(req, {
      writeHead: (status: number) => { code = status; },
      end: (json: string) => { connector = JSON.parse(json).connector; },
    }, url, "admin");
    assert.equal(code, expected);
    return connector!;
  };
  const rows = () => relay.config.effective().view.connectors ?? [];
  const addHistory = (id: string) => relay.socialPhone.store.recordMessage({
    assistantId: "main", connectorId: id, bindingId: id, channel: "wechat", chatType: "dm",
    senderKind: "external", senderName: "同名", roomId: "contact", text: "只属于第一个账号",
  });
  return { qr, manual, rows, addHistory, state: () => relay.socialPhone.getState() };
}

test("two verified QR identities can share an endpoint and a truncated hint, not a binding or unread history", async t => {
  const f = fixture(t);
  const prefix = "x".repeat(50);
  const a = await f.qr(prefix + "A", "bot-A");
  f.addHistory(a.id);
  assert.equal((await f.qr(prefix + "A", "bot-A")).id, a.id);
  const b = await f.qr(prefix + "B", "bot-B");
  assert.notEqual(b.id, a.id);
  assert.equal(f.rows().length, 2);
  assert.deepEqual(f.state().threads.map(t => [t.bindingId, t.unreadCount]), [[a.id, 1]]);
  await assert.rejects(f.qr("another", "bot-A"), /微信账号/);
  assert.equal(f.rows().length, 2);
});

test("manual repair targets the explicit second binding and rejects unknown or mismatched identities", async t => {
  const f = fixture(t);
  const a = await f.manual("A");
  f.addHistory(a.id);
  const b = await f.manual("B");
  assert.notEqual(b.id, a.id);
  assert.equal((await f.manual("B", b.id)).id, b.id);
  assert.equal((await f.manual("A")).id, a.id);
  await f.manual("B", a.id, 400);
  await f.manual("A", "missing", 400);
  await f.manual(undefined, b.id, 400);
  assert.deepEqual(f.rows().map(row => [row.id, row.accountHint]), [[a.id, "A"], [b.id, "B"]]);
  assert.deepEqual(f.state().threads.map(t => [t.bindingId, t.unreadCount]), [[a.id, 1]]);
});

test("only a single unpaired empty setup slot may be reused without an account id", async t => {
  const f = fixture(t);
  const a = await f.manual();
  assert.equal((await f.manual()).id, a.id);
  f.addHistory(a.id);
  assert.notEqual((await f.manual()).id, a.id);
  assert.equal(f.rows().length, 2);
});
