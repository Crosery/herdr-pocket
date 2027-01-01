import assert from "node:assert/strict";
import test from "node:test";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

// Only external I/O is substituted. The composition root, profile lookup,
// active-profile archiving and switch ordering are the application code.
const privateRelay = "https://self.example.com";
// Public placeholder domains are rejected by design. Loopback is the supported offline entry.
const publicRelay = "http://localhost";
const calls: string[] = [];
const state = { server: privateRelay, deviceId: "first", deviceName: "phone" };
const fixture = {
  state, calls, current: "first-session", profiles: new Map<string, string>(), vault: new Map<string, string>(),
};
const scope = globalThis as typeof globalThis & { profileFixture?: typeof fixture };
installMobileTsxHooks({
  namespace: "profile-runtime",
  stubs: {
    "./mobileOfficialRelay": `export const getMobileOfficialRelayUrl = () => "${publicRelay}";`,
    "./store": `
      const f = globalThis.profileFixture;
      export const useSettings = { getState: () => ({ ...f.state, set(patch) {
        Object.assign(f.state, patch);
        f.calls.push("settings");
      }}) };
    `,
    "./relay": `
      const f = globalThis.profileFixture;
      export function stopLink() { f.calls.push("stop"); }
      export function startLink(server, session) {
        if (f.state.server !== server || f.current !== session) throw new Error("mixed server state");
        f.calls.push("start");
      }
    `,
    "./auth": `
      const f = globalThis.profileFixture;
      export async function loadToken() { return f.current; }
      export async function saveToken(session) { f.current = session; f.calls.push("save"); }
    `,
    "@react-native-async-storage/async-storage": `
      const db = globalThis.profileFixture.profiles;
      export default { getItem: async k => db.get(k) ?? null, setItem: async (k,v) => { db.set(k,v); } };
    `,
    "expo-secure-store": `
      const db = globalThis.profileFixture.vault;
      export const getItemAsync = async k => db.get(k) ?? null;
      export const setItemAsync = async (k,v) => { db.set(k,v); };
      export const deleteItemAsync = async k => { db.delete(k); };
    `,
  },
});

test("profile runtime archives the active account before switching and never starts a mismatched link", async (t) => {
  scope.profileFixture = fixture;
  t.after(() => { delete scope.profileFixture; });
  const { getMobileServerProfilesManager } = await import("../src/lib/mobileServerProfileRuntime.ts");
  const manager = getMobileServerProfilesManager();
  assert.equal(manager, getMobileServerProfilesManager());
  const secondary = await manager.archiveProfile({
    server: publicRelay, deviceId: "second", deviceName: "phone", token: "second-session",
  });
  assert.equal(secondary?.kind, "official");
  for (const [server, id] of [[publicRelay, "second"], [privateRelay, "first"]] as const) {
    calls.length = 0;
    const result = await manager.switchToServer(server);
    assert.ok(result.ok);
    assert.equal(state.server, server);
    assert.equal(state.deviceId, id);
    assert.equal(fixture.current, id + "-session");
    assert.deepEqual(calls, ["stop", "save", "settings", "start"]);
  }
  assert.equal(fixture.vault.size, 2);
  for (const value of fixture.profiles.values()) assert.equal(value.includes("-session"), false);
  calls.length = 0;
  fixture.vault.clear();
  assert.deepEqual(await manager.switchToServer(publicRelay), { ok: false, reason: "missing_token" });
  assert.deepEqual(calls, []);
  assert.equal(state.server, privateRelay);
});
