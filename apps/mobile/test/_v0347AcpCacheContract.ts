import assert from "node:assert/strict";
import type { AcpHarnessHealth, AcpHarnessInfoView } from "@herdr-pocket/protocol";
import type { createMobileAcpCatalogClient } from "../src/lib/acpCatalogClient.ts";

type Client = Pick<ReturnType<typeof createMobileAcpCatalogClient>,
  "fetchAcpHarnesses" | "fetchAcpModels" | "getCachedAcpHarnesses" | "getCachedAcpModelsMap" | "clearAcpDiscoveryCache">;
type Route = "models" | "harnesses";

/** Run the same matrix against each real viewer cache. The unresolved
 * request uses the implicit scope while a newer explicit read retires A. */
export async function verifyAcpReadOwnership(create: (requestApi: <T>(path:string)=>Promise<T>)=>Client) {
  const id = "omp";
  const other = "codex";
  const first = "work";
  const second = "laptop";
  const ready = (host:string, engine:string) => [{id: host+"/"+engine}];
  for (const start of ["models","harnesses"] as Route[]) {
    for (const end of ["models","harnesses"] as Route[]) {
      for (const issue of ["auth_required","quota_exhausted","unavailable"] as const) {
        let health: AcpHarnessHealth | undefined = "healthy";
        let auto = first;
        let gate: Promise<void> | undefined;
        const app = create(async <T>(path:string):Promise<T> => {
          const url = new URL(path,"https://pocket.example.com");
          const deviceId = url.searchParams.get("deviceId") || auto;
          const live = health;
          const list = (engine:string):AcpHarnessInfoView => {
            const state = engine === id ? live : "healthy";
            return { id:engine,label:engine,command:engine,args:[],health:state,
              available:!state || state==="healthy",supportsModelSelect:true,supportsSessionResume:true,
              models:state==="healthy"?ready(deviceId,engine):[] };
          };
          if (gate) await gate;
          return (url.pathname.endsWith("/models")
            ? {deviceId,harness:id,models:list(id).models,health:live}
            : {deviceId,harnesses:[list(id),list(other)]}) as T;
        });
        const read = async (route:Route, device?:string) => route==="models"
          ? (await app.fetchAcpModels(id,device,true)).models
          : (await app.fetchAcpHarnesses(device,true)).harnesses.find(h=>h.id===id)?.models;
        await read("harnesses");
        await read("harnesses",second);
        let release!:()=>void;
        gate=new Promise<void>(resolve=>{release=resolve;});
        const old=read(start);
        gate=undefined;
        health=issue;
        const current=await read(end,first);
        release();
        const late=await old;
        assert.deepEqual(current,[]);
        assert.deepEqual(late,[]);
        for (const scope of [undefined,first]) {
          const row=app.getCachedAcpHarnesses(scope).find(h=>h.id===id);
          assert.equal(row?.health,issue);
          assert.equal(row?.available,false);
          assert.deepEqual(row?.models,[]);
          assert.equal(app.getCachedAcpModelsMap(scope)[id],undefined);
          assert.deepEqual(app.getCachedAcpModelsMap(scope)[other],ready(first,other));
        }
        // Unprobed transport or cold fast scan is not evidence of recovery.
        health=undefined;
        await read("harnesses",first);
        assert.equal(app.getCachedAcpHarnesses(first)[0]?.health,issue);
        assert.deepEqual(app.getCachedAcpModelsMap(second)[id],ready(second,id));
        health="healthy";
        await read("models",first);
        const recovered=app.getCachedAcpHarnesses(first).find(h=>h.id===id);
        assert.equal(recovered?.available,true);
        assert.equal(recovered?.health,"healthy");
        assert.equal(recovered?.authRequired,undefined);
        assert.equal(recovered?.probeError,undefined);
        // A new implicit owner cannot inherit either directory from A.
        auto=second;
        health=undefined;
        assert.deepEqual(await read("harnesses"),ready(second,id));
        health=issue;
        await read("models",first);
        assert.deepEqual(app.getCachedAcpModelsMap()[id],ready(second,id));
        health="healthy";
        gate=new Promise<void>(resolve=>{release=resolve;});
        const pending=read("models",first);
        app.clearAcpDiscoveryCache();
        release();
        assert.deepEqual(await pending,[]);
        assert.deepEqual(app.getCachedAcpHarnesses(),[]);
      }
    }
  }
  // Showing old choices after a disconnected/empty read is legitimate;
  // attributing their readiness count to the new probe is not.
  let answer: "live" | "empty" | "host_offline" | "transport" = "live";
  const viewer = create(async <T>(): Promise<T> => {
    if (answer === "transport") throw new Error("lost the connection");
    const row: AcpHarnessInfoView = { id, label:id, command:id, args:[], available:true, health:"healthy",
      supportsModelSelect:true, supportsSessionResume:true, models:ready(first, id) };
    return { deviceId:first, harnesses:answer === "live" ? [row] : [],
      ...(answer === "host_offline" ? {error:answer} : {}) } as T;
  });
  const { acpRefreshNotice } = await import("../../../packages/protocol/src/acpViewerCatalog.ts");
  const original = await viewer.fetchAcpHarnesses(first, true);
  assert.equal(original.harnesses[0]?.health, "healthy");
  for (const state of ["host_offline", "empty", "transport"] as const) {
    answer = state;
    const retained = await viewer.fetchAcpHarnesses(first, true);
    assert.equal(retained.stale, true, state + " must not report a fresh successful scan");
    assert.equal(retained.error, state === "transport" ? "probe_unavailable" : state === "empty" ? undefined : state);
    assert.deepEqual(retained.harnesses, original.harnesses);
    assert.match(acpRefreshNotice(retained, retained.harnesses, id),
      state === "host_offline" ? /已离线/ : state === "empty" ? /上次结果/ : /暂时无法响应/);
    assert.deepEqual(viewer.getCachedAcpModelsMap(first)[id], ready(first, id));
    assert.equal(original.stale, undefined, "do not edit the cached entry");
  }
  answer = "live";
  const restored = await viewer.fetchAcpHarnesses(first, true);
  assert.equal(restored.error, undefined);
  assert.equal(restored.stale, undefined);
  assert.match(acpRefreshNotice(restored, restored.harnesses, id), /已检测到 1/);
}
