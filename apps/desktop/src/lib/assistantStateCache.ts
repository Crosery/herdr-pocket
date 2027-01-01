/** Viewer-owned cache. Transport teardown can invalidate it synchronously
 * without importing the HTTP client or starting a conditional request. */
interface AssistantStateEtagSlot {
  server: string;
  tokenDigest: string;
  etag: string;
}

let activeSlot: AssistantStateEtagSlot | null = null;
export let cacheEpoch = 0;
let lastOwnedLoadError: string | null = null;

export function recordAssistantLoadError(error: string | null): void {
  lastOwnedLoadError = typeof error === "string" && error ? error : null;
}

export function consumeOwnedAssistantLoadError(currentError: string | null | undefined): boolean {
  if (!lastOwnedLoadError || !currentError || currentError !== lastOwnedLoadError) return false;
  lastOwnedLoadError = null;
  return true;
}

function hashTokenPrivate(token: string | undefined | null): string {
  if (!token) return "";
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + ((i + 1) & 0xff)), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function normServer(server: string): string {
  return server.trim().replace(/\/+$/, "");
}

export function normalizeEtagValue(etag: string | null | undefined): string {
  return typeof etag === "string" ? etag.trim() : "";
}

export function matchesEtagValidator(sent: string, received: string): boolean {
  const s = sent.replace(/^W\//i, "").trim();
  const r = received.replace(/^W\//i, "").trim();
  return Boolean(s && r && s === r);
}

export function clearAssistantStateEtagCache(): void {
  activeSlot = null;
  lastOwnedLoadError = null;
  cacheEpoch += 1;
}

export function getAssistantStateEtag(server: string, token: string | undefined): string | null {
  if (!activeSlot) return null;
  if (activeSlot.server !== normServer(server) || activeSlot.tokenDigest !== hashTokenPrivate(token)) {
    return null;
  }
  return activeSlot.etag;
}

export function recordAssistantStateEtag(
  server: string,
  token: string | undefined,
  etag: string | null | undefined,
): void {
  const base = normServer(server);
  const digest = hashTokenPrivate(token);
  const clean = normalizeEtagValue(etag);
  if (!clean) {
    if (activeSlot && activeSlot.server === base && activeSlot.tokenDigest === digest) {
      activeSlot = null;
    }
    cacheEpoch += 1;
    return;
  }
  activeSlot = { server: base, tokenDigest: digest, etag: clean };
  cacheEpoch += 1;
}

export function commitAfterValidBody(
  startedEpoch: number,
  signal: AbortSignal,
  server: string,
  token: string | undefined,
  etag: string | null | undefined,
): void {
  if (signal.aborted || startedEpoch !== cacheEpoch) return;
  recordAssistantStateEtag(server, token, etag);
}
