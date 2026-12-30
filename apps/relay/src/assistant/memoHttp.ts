/**
 * HTTP route handler for Companion Phone Memos (`/v1/assistant/memos*`).
 * Keeps full verbatim user notes strictly isolated from normalized `memory_nodes`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AssistantMemoCreateInput, AssistantMemoPatchInput, RpcErrorCode } from "@herdr-pocket/protocol";
import { MemoStoreError, type AssistantMemoStore } from "./memoStore.ts";

export interface AssistantMemoHttpDeps {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  by: string;
  memoStore: AssistantMemoStore;
  recheckViewer: () => void;
  readJson: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown> | null>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  sendError: (res: ServerResponse, status: number, code: RpcErrorCode, message: string) => void;
  broadcastRevision: (revision: number, by: string) => void;
}

function decodePathId(raw: string): string {
  try {
    const decoded = decodeURIComponent(raw).trim();
    if (!decoded) throw new MemoStoreError(400, "bad_request", "无效的备忘录 ID");
    return decoded;
  } catch (err) {
    if (err instanceof MemoStoreError) throw err;
    throw new MemoStoreError(400, "bad_request", "无效的备忘录 ID 编码");
  }
}

function parseOptionalVersion(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new MemoStoreError(400, "bad_request", "无效的期望版本号");
  return n;
}

function parseOptionalGenerationUid(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

export async function handleAssistantMemoHttp(deps: AssistantMemoHttpDeps): Promise<boolean> {
  const { req, res, path, by, memoStore, recheckViewer, readJson, sendJson, sendError, broadcastRevision } = deps;
  if (path !== "/v1/assistant/memos" && !path.startsWith("/v1/assistant/memos/")) return false;
  const url = new URL(req.url ?? path, "http://relay");

  try {
    if (path === "/v1/assistant/memos" && req.method === "GET") {
      const sp = url.searchParams;
      const listed = memoStore.list({
        assistantId: sp.get("assistantId") ?? undefined,
        ...(sp.has("generationUid") ? { assistantGenerationUid: sp.get("generationUid")?.trim() || null } : {}),
        includeAllGenerations: sp.get("allGenerations") === "1" || sp.get("allGenerations") === "true",
        includeDeleted: sp.get("includeDeleted") === "1" || sp.get("includeDeleted") === "true",
        deletedOnly: sp.get("deletedOnly") === "1" || sp.get("deletedOnly") === "true",
        q: sp.get("q") ?? undefined,
      });
      sendJson(res, 200, listed);
      return true;
    }

    if (path === "/v1/assistant/memos" && req.method === "POST") {
      const body = (await readJson(req, 128 * 1024)) as (AssistantMemoCreateInput & { generationUid?: string }) | null;
      recheckViewer();
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new MemoStoreError(400, "bad_request", "请求体需要是有效的备忘录对象");
      }
      const genUid = parseOptionalGenerationUid(body.assistantGenerationUid ?? body.generationUid ?? url.searchParams.get("generationUid"));
      const out = memoStore.create(genUid ? { ...body, assistantGenerationUid: genUid } : body, by);
      if (!out.deduplicated) broadcastRevision(out.revision, by);
      sendJson(res, 200, { memo: out.memo, revision: out.revision });
      return true;
    }

    const restoreVerMatch = /^\/v1\/assistant\/memos\/([^/]+)\/restore-version$/.exec(path);
    if (restoreVerMatch && req.method === "POST") {
      const id = decodePathId(restoreVerMatch[1]!);
      const body = (await readJson(req, 8 * 1024)) ?? {};
      recheckViewer();
      const targetVersion = typeof body.version === "number" ? body.version : Number(body.version);
      if (!Number.isFinite(targetVersion)) throw new MemoStoreError(400, "bad_request", "缺少要恢复的版本号");
      const expectedVersion = parseOptionalVersion(body.expectedVersion ?? url.searchParams.get("expectedVersion"));
      const expectedGen = parseOptionalGenerationUid(body.expectedGenerationUid ?? body.generationUid ?? url.searchParams.get("generationUid"));
      const out = memoStore.restoreVersion(id, targetVersion, by, expectedVersion, expectedGen);
      broadcastRevision(out.revision, by);
      sendJson(res, 200, out);
      return true;
    }

    const restoreMatch = /^\/v1\/assistant\/memos\/([^/]+)\/restore$/.exec(path);
    if (restoreMatch && req.method === "POST") {
      const id = decodePathId(restoreMatch[1]!);
      const body = (await readJson(req, 8 * 1024).catch(() => null)) ?? {};
      recheckViewer();
      const expectedVersion = parseOptionalVersion(body.expectedVersion ?? url.searchParams.get("expectedVersion"));
      const expectedGen = parseOptionalGenerationUid(body.expectedGenerationUid ?? body.generationUid ?? url.searchParams.get("generationUid"));
      const out = memoStore.restoreDeleted(id, expectedVersion, expectedGen);
      broadcastRevision(out.revision, by);
      sendJson(res, 200, out);
      return true;
    }

    const itemMatch = /^\/v1\/assistant\/memos\/([^/]+)$/.exec(path);
    if (itemMatch) {
      const id = decodePathId(itemMatch[1]!);
      if (req.method === "GET") {
        const memo = memoStore.get(id);
        if (!memo) throw new MemoStoreError(404, "not_found", "未找到这条备忘录");
        const queryGen = parseOptionalGenerationUid(url.searchParams.get("generationUid"));
        if (queryGen && memo.assistantId !== "main" && memo.assistantGenerationUid !== queryGen) {
          throw new MemoStoreError(404, "not_found", "未找到当前助理的这条备忘录");
        }
        sendJson(res, 200, { memo, revision: memoStore.getRevision() });
        return true;
      }
      if (req.method === "PATCH") {
        const body = (await readJson(req, 128 * 1024)) as (AssistantMemoPatchInput & { generationUid?: string }) | null;
        recheckViewer();
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new MemoStoreError(400, "bad_request", "请求体需要是有效的备忘录更新对象");
        }
        const expectedGen = parseOptionalGenerationUid(body.expectedGenerationUid ?? body.generationUid ?? url.searchParams.get("generationUid"));
        const out = memoStore.update(id, expectedGen ? { ...body, expectedGenerationUid: expectedGen } : body, by);
        broadcastRevision(out.revision, by);
        sendJson(res, 200, out);
        return true;
      }
      if (req.method === "DELETE") {
        recheckViewer();
        const permanent = url.searchParams.get("permanent") === "1" || url.searchParams.get("permanent") === "true";
        const expectedVersion = parseOptionalVersion(url.searchParams.get("expectedVersion"));
        const expectedGen = parseOptionalGenerationUid(url.searchParams.get("generationUid"));
        const out = permanent ? memoStore.purgeDeleted(id, expectedVersion, expectedGen) : memoStore.softDelete(id, expectedVersion, expectedGen);
        broadcastRevision(out.revision, by);
        sendJson(res, 200, out);
        return true;
      }
    }

    sendError(res, 405, "bad_request", "method not allowed");
    return true;
  } catch (err) {
    if (err instanceof MemoStoreError) {
      sendJson(res, err.status, {
        error: err.code,
        message: err.message,
        ...(err.current ? { current: err.current } : {}),
      });
      return true;
    }
    throw err;
  }
}
