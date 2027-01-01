/**
 * HTTP route handler for Unified Dual-Tier Memory (`/v1/assistant/memories/unified*`).
 *
 * Exposes one unified API for the Companion Phone "记忆" Tab and desktop/mobile clients:
 * - `GET  /v1/assistant/memories/unified`         List Tier-1 Core + Tier-2 Recall + coreBudget + optional FTS5 `q`
 * - `POST /v1/assistant/memories/unified/search`  FTS5 BM25 + recency + pin + category/tag hybrid search
 * - `POST /v1/assistant/memories/unified/migrate` Explicit idempotent migration of legacy memos
 * - `POST /v1/assistant/memories/unified`         Create / consolidate (`ADD | UPDATE | MERGE | NOOP`)
 * - `PATCH /v1/assistant/memories/unified/:id`    Update content, category, pinned, tags
 * - `DELETE /v1/assistant/memories/unified/:id`   Delete across both unified storage layers
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  RpcErrorCode,
  UnifiedMemoryCategory,
  UnifiedMemoryCreateInput,
  UnifiedMemoryFilterId,
  UnifiedMemoryOrigin,
  UnifiedMemoryPatchInput,
  UnifiedMemorySearchRequest,
} from "@herdr-pocket/protocol";
import { ConfigError } from "./configContract.ts";
import { MemoStoreError } from "./memoStore.ts";
import type { UnifiedMemoryService } from "./unifiedMemoryService.ts";

export interface UnifiedMemoryHttpDeps {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  by: string;
  unifiedMemory: UnifiedMemoryService;
  recheckViewer: () => void;
  readJson: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown> | null>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  sendError: (res: ServerResponse, status: number, code: RpcErrorCode, message: string) => void;
  broadcastRevision: (revision: number, by: string) => void;
}

const VALID_ORIGINS = new Set<UnifiedMemoryOrigin>(["manual", "assistant"]);
const VALID_TIERS = new Set<"core" | "recall">(["core", "recall"]);

function decodePathId(raw: string): string {
  try {
    const decoded = decodeURIComponent(raw).trim();
    if (!decoded) throw new ConfigError(400, "bad_request", "无效的记忆 ID");
    return decoded;
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError(400, "bad_request", "无效的记忆 ID 编码");
  }
}

export async function handleUnifiedMemoryHttp(deps: UnifiedMemoryHttpDeps): Promise<boolean> {
  const { req, res, path, by, unifiedMemory, recheckViewer, readJson, sendJson, sendError, broadcastRevision } = deps;
  if (path !== "/v1/assistant/memories/unified" && !path.startsWith("/v1/assistant/memories/unified/")) {
    return false;
  }
  const url = new URL(req.url ?? path, "http://relay");

  try {
    if (path === "/v1/assistant/memories/unified" && req.method === "GET") {
      const sp = url.searchParams;
      const rawLimit = sp.get("limit");
      const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
      const rawOrigin = sp.get("origin") as UnifiedMemoryOrigin | null;
      const rawTier = sp.get("tier") as "core" | "recall" | null;
      const listed = unifiedMemory.list({
        assistantId: sp.get("assistantId") ?? undefined,
        q: sp.get("q") ?? undefined,
        category: (sp.get("category") as UnifiedMemoryCategory | UnifiedMemoryFilterId | null) ?? undefined,
        origin: rawOrigin && VALID_ORIGINS.has(rawOrigin) ? rawOrigin : undefined,
        tier: rawTier && VALID_TIERS.has(rawTier) ? rawTier : undefined,
        ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0 ? { limit: parsedLimit } : {}),
      });
      sendJson(res, 200, listed);
      return true;
    }

    if (path === "/v1/assistant/memories/unified/search" && req.method === "POST") {
      const body = (await readJson(req, 32 * 1024)) as unknown as Partial<UnifiedMemorySearchRequest> | null;
      recheckViewer();
      const query = typeof body?.query === "string" ? body.query : "";
      const limit = typeof body?.limit === "number" && Number.isFinite(body.limit) ? body.limit : undefined;
      const out = unifiedMemory.search({
        query,
        assistantId: typeof body?.assistantId === "string" ? body.assistantId : undefined,
        category: body?.category,
        origin: body?.origin && VALID_ORIGINS.has(body.origin) ? body.origin : undefined,
        limit,
        recordRecall: body?.recordRecall === true,
      });
      sendJson(res, 200, out);
      return true;
    }

    if (path === "/v1/assistant/memories/unified/migrate" && req.method === "POST") {
      const body = (await readJson(req, 8 * 1024).catch(() => null)) ?? {};
      recheckViewer();
      const assistantId = typeof body.assistantId === "string" ? body.assistantId : undefined;
      const report = unifiedMemory.migrateLegacyMemos({ assistantId });
      if (report.migratedCount > 0) broadcastRevision(report.revision, by);
      sendJson(res, 200, report);
      return true;
    }

    if (path === "/v1/assistant/memories/unified" && req.method === "POST") {
      const body = (await readJson(req, 128 * 1024)) as unknown as UnifiedMemoryCreateInput | null;
      recheckViewer();
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new ConfigError(400, "bad_request", "请求体需要是有效的记忆对象");
      }
      const out = unifiedMemory.write(body, { savedBy: by, authority: "owner", explicitRemember: true });
      broadcastRevision(out.revision, by);
      sendJson(res, 200, out);
      return true;
    }

    const itemMatch = /^\/v1\/assistant\/memories\/unified\/([^/]+)$/.exec(path);
    if (itemMatch) {
      const id = decodePathId(itemMatch[1]!);
      if (req.method === "PATCH") {
        const body = (await readJson(req, 128 * 1024)) as unknown as UnifiedMemoryPatchInput | null;
        recheckViewer();
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new ConfigError(400, "bad_request", "请求体需要是有效的更新对象");
        }
        const out = unifiedMemory.update(id, body, { savedBy: by });
        broadcastRevision(out.revision, by);
        sendJson(res, 200, out);
        return true;
      }
      if (req.method === "DELETE") {
        recheckViewer();
        const genUid = url.searchParams.get("generationUid")?.trim() || null;
        const out = unifiedMemory.delete(id, { generationUid: genUid });
        broadcastRevision(out.revision, by);
        sendJson(res, 200, out);
        return true;
      }
      sendError(res, 405, "bad_request", "method not allowed");
      return true;
    }

    sendError(res, 404, "not_found", "not found");
    return true;
  } catch (err) {
    if (err instanceof ConfigError) {
      sendError(res, err.status, err.code, err.message);
      return true;
    }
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
