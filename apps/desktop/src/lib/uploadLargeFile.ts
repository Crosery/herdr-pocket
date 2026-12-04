import { DIRECT_PUT_PREFIX } from "@herdr-pocket/protocol";
import { isHttpsOrigin, type DirectLink } from "./direct";
import { logger } from "./log";
import { ensureDirectLinkNow, getDirectEndpoint, getDirectLink, isDirectConnected, rpcCall } from "./relay";

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export const DIRECT_PUT_TIMEOUT_MS = 120_000;
const DIRECT_PUT_STALL_MS = 30_000;

/** Formats an IPv4/IPv6/hostname for an HTTP URL without double-bracketing IPv6 addresses (`[::1]`). */
export function formatDirectHttpHost(rawAddr: string): string {
  const trimmed = rawAddr.trim();
  const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return bare.includes(":") ? `[${bare}]` : bare;
}

function postRawDirectPut(
  url: string,
  file: File,
  onProgress?: (pct: number) => void,
): Promise<boolean> {
  if (typeof XMLHttpRequest === "undefined") {
    const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), DIRECT_PUT_TIMEOUT_MS) : null;
    return fetch(url, { method: "POST", body: file, ...(ac ? { signal: ac.signal } : {}) })
      .then((r) => r.ok)
      .catch(() => false)
      .finally(() => {
        if (timer) clearTimeout(timer);
      });
  }
  return new Promise((resolve) => {
    let settled = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const xhr = new XMLHttpRequest();
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
      resolve(ok);
    };
    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        try {
          xhr.abort();
        } catch {
          // ignore
        }
        done(false);
      }, DIRECT_PUT_STALL_MS);
    };
    xhr.open("POST", url, true);
    xhr.timeout = DIRECT_PUT_TIMEOUT_MS;
    xhr.upload.onprogress = (ev) => {
      armStall();
      if (ev.lengthComputable && ev.total > 0) {
        onProgress?.(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
      }
    };
    xhr.onload = () => done(xhr.status >= 200 && xhr.status < 300);
    xhr.onerror = () => done(false);
    xhr.ontimeout = () => done(false);
    xhr.onabort = () => done(false);
    armStall();
    xhr.send(file);
  });
}

async function waitDirectLink(deviceId: string, waitMs: number): Promise<DirectLink | null> {
  const immediate = getDirectLink(deviceId);
  if (immediate?.open) return immediate;
  ensureDirectLinkNow(deviceId);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 80));
    const hit = getDirectLink(deviceId);
    if (hit?.open) return hit;
  }
  return null;
}

/**
 * Uploads a non-image or large file onto a remote computer using:
 * 1. Direct WebRTC binary DataChannel (`hp-put`, works across NAT and HTTPS H5);
 * 2. Direct P2P HTTP (`POST /v1/direct-put/<token>` via native tunnel or LAN);
 * 3. Sequential `terminal.putChunk` RPC fallback (routed over DirectLink if connected, else Relay).
 */
export async function uploadRemoteFile(
  deviceId: string,
  agentKey: string,
  file: File,
  onProgress?: (pct: number, viaDirect: boolean) => void,
): Promise<string> {
  const startedAt = Date.now();
  logger.info("files", "files.upload.start", {
    bytes: file.size,
    mime: file.type || "application/octet-stream",
  });
  const begin = await rpcCall(
    deviceId,
    "terminal.putBegin",
    {
      agent: agentKey,
      name: file.name || "file",
      mime: file.type || "application/octet-stream",
      totalBytes: file.size,
    },
    30_000,
  );

  let uploadedDirect = false;
  let transport: "webrtc" | "http-p2p" | "direct-rpc" | "relay" = "relay";
  try {
    if (begin.directToken) {
      const link = await waitDirectLink(deviceId, 1200);
      if (link?.open) {
        if (link.transportKind === "webrtc") {
          onProgress?.(0, true);
          uploadedDirect = await link.putFile(begin.directToken, file, (pct) => onProgress?.(pct, true));
          if (uploadedDirect) transport = "webrtc";
        }
        if (!uploadedDirect) {
          const ep = getDirectEndpoint(deviceId);
          const bareAddr = ep
            ? ep.addr.startsWith("[") && ep.addr.endsWith("]")
              ? ep.addr.slice(1, -1)
              : ep.addr
            : "";
          const isLoopback = bareAddr === "127.0.0.1" || bareAddr === "localhost" || bareAddr === "::1";
          if (ep && ep.port > 0 && (!isHttpsOrigin() || isLoopback)) {
            const host = formatDirectHttpHost(ep.addr);
            const url = `http://${host}:${ep.port}${DIRECT_PUT_PREFIX}/${encodeURIComponent(begin.directToken)}`;
            onProgress?.(0, true);
            uploadedDirect = await postRawDirectPut(url, file, (pct) => onProgress?.(pct, true));
            if (uploadedDirect) transport = "http-p2p";
          }
        }
      }
    }

    if (!uploadedDirect) {
      if (isDirectConnected(deviceId)) transport = "direct-rpc";
      const chunkBytes = Math.max(256 * 1024, begin.chunkBytes || 2 * 1024 * 1024);
      const total = Math.max(1, file.size);
      for (let offset = 0, index = 0; offset < file.size; offset += chunkBytes, index += 1) {
        const slice = file.slice(offset, Math.min(file.size, offset + chunkBytes));
        const buf = new Uint8Array(await slice.arrayBuffer());
        await rpcCall(
          deviceId,
          "terminal.putChunk",
          {
            uploadId: begin.uploadId,
            index,
            data: bytesToBase64(buf),
          },
          60_000,
        );
        onProgress?.(
          Math.min(99, Math.round((Math.min(file.size, offset + buf.byteLength) / total) * 100)),
          isDirectConnected(deviceId),
        );
      }
    }

    const fin = await rpcCall(deviceId, "terminal.putFinish", { uploadId: begin.uploadId }, 60_000);
    const viaDirect = uploadedDirect || isDirectConnected(deviceId);
    onProgress?.(100, viaDirect);
    logger.info("files", "files.upload.done", {
      viaDirect,
      transport,
      bytes: file.size,
      ms: Date.now() - startedAt,
    });
    return fin.path;
  } catch (err) {
    logger.error("files", `files.upload.error: ${(err as Error)?.message ?? String(err)}`, {
      viaDirect: uploadedDirect || isDirectConnected(deviceId),
      transport,
      bytes: file.size,
      ms: Date.now() - startedAt,
    });
    void rpcCall(deviceId, "terminal.putAbort", { uploadId: begin.uploadId }).catch(() => {});
    throw err;
  }
}
