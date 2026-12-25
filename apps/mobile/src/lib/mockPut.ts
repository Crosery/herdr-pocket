/**
 * Demo/mock-mode handlers for `terminal.put`, `terminal.putBegin`, `terminal.putChunk`,
 * `terminal.putFinish`, and `terminal.putAbort`, extracted from `mock.ts` to keep `mock.ts`
 * strictly within its line-count ratchet cap.
 */
import { LARGE_PUT_LIMITS, PUT_LIMITS } from "@herdr-pocket/protocol";

interface MockUploadSession {
  uploadId: string;
  localId: string;
  name: string;
  totalBytes: number;
  receivedBytes: number;
}

const mockUploads = new Map<string, MockUploadSession>();
let mockUploadSeq = 0;

function safeMockFileName(raw: string | undefined, fallbackIndex: number): string {
  const base = (raw ?? "").split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "");
  return clean || `file-${fallbackIndex + 1}.bin`;
}

export function handleMockTerminalPutRpc(
  method: string,
  params: Record<string, unknown>,
  localId: string,
): unknown | undefined {
  switch (method) {
    case "terminal.put": {
      const files = (params.files as { name?: string }[] | undefined) ?? [];
      if (!files.length || files.length > PUT_LIMITS.files) {
        throw new Error(`一次可以发 1 到 ${PUT_LIMITS.files} 个附件`);
      }
      return {
        paths: files.map(
          (f, i) => `/Users/demo/.local/state/herdr-core/default/files/${localId}/${safeMockFileName(f.name, i)}`,
        ),
      };
    }
    case "terminal.putBegin": {
      const totalBytes = Number(params.totalBytes);
      if (!Number.isFinite(totalBytes) || totalBytes <= 0 || totalBytes > LARGE_PUT_LIMITS.maxFileBytes) {
        throw new Error("文件大小超出支持范围");
      }
      const uploadId = `mock-up-${++mockUploadSeq}`;
      const name = safeMockFileName(typeof params.name === "string" ? params.name : undefined, 0);
      mockUploads.set(uploadId, { uploadId, localId, name, totalBytes, receivedBytes: 0 });
      return { uploadId, chunkBytes: LARGE_PUT_LIMITS.chunkBytes };
    }
    case "terminal.putChunk": {
      const uploadId = String(params.uploadId ?? "");
      const session = mockUploads.get(uploadId);
      if (!session) throw new Error("上传会话不存在或已过期");
      const data = typeof params.data === "string" ? params.data : "";
      const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
      const chunkLen = Math.max(0, Math.floor((data.length * 3) / 4) - pad);
      session.receivedBytes = Math.min(session.totalBytes, session.receivedBytes + chunkLen);
      return { receivedBytes: session.receivedBytes };
    }
    case "terminal.putFinish": {
      const uploadId = String(params.uploadId ?? "");
      const session = mockUploads.get(uploadId);
      if (!session) throw new Error("上传会话不存在或已过期");
      mockUploads.delete(uploadId);
      return { path: `/Users/demo/.local/state/herdr-core/default/files/${session.localId}/${session.name}` };
    }
    case "terminal.putAbort": {
      const uploadId = String(params.uploadId ?? "");
      mockUploads.delete(uploadId);
      return { ok: true };
    }
    default:
      return undefined;
  }
}
