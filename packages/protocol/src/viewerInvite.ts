// Links. QR codes carry an https page on the relay (`<server>/p/<code>`, `<server>/j/<id>`),
// so any camera can open them; the page hands the same data to the app through its own
// scheme (`herdrpocket://pair?...`, `herdrpocket://join?...`). The app reads both forms.
const PAIR_CODE = /^[A-Za-z]{2,8}-?\d{2,8}$/;
const JOIN_ID = /^[A-Za-z0-9_-]{8,32}$/;
const trimSlash = (s: string) => s.trim().replace(/\/+$/, "");

function isValidHttpServer(raw: string): boolean {
  const s = raw.trim();
  if (!/^https?:\/\/[^\s?#]+$/i.test(s)) return false;
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && Boolean(u.hostname);
  } catch {
    return false;
  }
}

/** `<server>/<kind>/<value>`, allowing a trailing slash and query/fragment (chat apps append them). */
function parseWebLink(link: string, kind: "p" | "j"): { server: string; value: string } | null {
  const m = new RegExp(`^(https?:\\/\\/[^\\s?#]+)\\/${kind}\\/([A-Za-z0-9_-]+)\\/?(?:[?#]\\S*)?$`, "i").exec(link.trim());
  return m && isValidHttpServer(m[1]!) ? { server: m[1]!, value: m[2]! } : null;
}

function parseAppLink(link: string, kind: "pair" | "join", key: "code" | "id"): { server: string; value: string } | null {
  const m = new RegExp(`^herdrpocket:\\/\\/${kind}\\/?\\?([^#]*)(?:#.*)?$`, "i").exec(link.trim());
  if (!m) return null;
  const q = new URLSearchParams(m[1]);
  const rawServer = q.get("server");
  const value = q.get(key);
  if (!rawServer || !value) return null;
  const server = trimSlash(rawServer);
  return isValidHttpServer(server) ? { server, value } : null;
}

/** What a join QR encodes: an https page on the relay. */
export function joinLink(server: string, id: string): string {
  return `${trimSlash(server)}/j/${encodeURIComponent(id)}`;
}

/** The app's own deep link for a join request. */
export function joinAppLink(server: string, id: string): string {
  return `herdrpocket://join?server=${encodeURIComponent(trimSlash(server))}&id=${encodeURIComponent(id)}`;
}

export function parseJoinLink(link: string): { server: string; id: string } | null {
  const hit = parseWebLink(link, "j") ?? parseAppLink(link, "join", "id");
  return hit && JOIN_ID.test(hit.value) ? { server: hit.server, id: hit.value } : null;
}

/** What an invite QR encodes: an https page on the relay. */
export function pairLink(server: string, code: string): string {
  return `${trimSlash(server)}/p/${encodeURIComponent(code)}`;
}

/** The app's own deep link for an invite. */
export function pairAppLink(server: string, code: string): string {
  return `herdrpocket://pair?server=${encodeURIComponent(trimSlash(server))}&code=${encodeURIComponent(code)}`;
}

export function parsePairLink(link: string): { server: string; code: string } | null {
  const hit = parseWebLink(link, "p") ?? parseAppLink(link, "pair", "code");
  return hit && PAIR_CODE.test(hit.value.trim()) ? { server: hit.server, code: normalizeCode(hit.value) } : null;
}

/** Codes are case-insensitive and the dash is optional: "meow4821" -> "MEOW-4821". */
function normalizeCode(code: string): string {
  return code.trim().toUpperCase().replace(/^([A-Z]+)-?(\d+)$/, "$1-$2");
}

export function isPairCode(code: string): boolean {
  return PAIR_CODE.test(code);
}

export function isJoinId(id: string): boolean {
  return JOIN_ID.test(id);
}

/**
 * What a person may paste or type when pairing: a pair link (alone or inside a pasted
 * message), a "server code" pair, or just the code. The server is absent for a bare code.
 */
export function parsePairInput(input: string): { server?: string; code: string } | null {
  const text = input.trim();
  if (!text) return null;
  const link = parsePairLink(text);
  if (link) return link;
  // A whole message pasted from a chat: the link inside it.
  for (const m of text.matchAll(/(?:https?|herdrpocket):\/\/[^\s"'<>，。；）)]+/gi)) {
    const inner = parsePairLink(m[0]);
    if (inner) return inner;
  }
  const parts = text.split(/\s+/);
  const code = parts[parts.length - 1]!;
  if (!PAIR_CODE.test(code)) return null;
  const normalized = normalizeCode(code);
  if (parts.length === 1) return { code: normalized };
  if (parts.length !== 2) return null;
  const server = parts[0]!;
  return /^(https?:\/\/)?[\w.-]+(:\d+)?(\/\S*)?$/i.test(server) && /(?:^https?:\/\/|[.:]|^localhost(?:$|\/))/i.test(server)
    ? { server, code: normalized }
    : null;
}

export interface ViewerInvite {
  server: string;
  code: string;
}

// The path belongs to the reverse proxy. Never treat another operation's URL,
// a nested redirect, a credential or a path traversal as a relay base.
function relayBase(raw: string): string | null {
  if (!/^https?:\/\/[^/\\?#@\s]+(?:\/[^\\?#\s]*)?$/i.test(raw) || /[\x00-\x1f\x7f]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    const path = raw.replace(/^https?:\/\/[^/]+/i, "");
    if (url.username || url.password || path.includes("//") || /%(?:2f|5c|25)/i.test(path)) return null;
    const decoded = decodeURIComponent(path);
    if (/[\x00-\x1f\x7f?#\\]/.test(decoded) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(decoded)) return null;
    if (/\/(?:p|j|v1|tea)\/[^/]+/i.test(decoded) || /\/(?:app|h5)(?:\/index\.html)?\/?$/i.test(decoded)) return null;
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function invite(server: string, code: string): ViewerInvite | null {
  const base = relayBase(server);
  const normalized = isPairCode(code) && parsePairInput(code);
  return base && normalized ? { server: base, code: normalized.code } : null;
}

/** Accept a single absolute invite, never a bare code or an arbitrary URL with a code parameter. */
export function parseViewerInviteUrl(raw: string): ViewerInvite | null {
  const text = raw.trim();
  if (!/^(?:https?|herdrpocket):\/\//i.test(text) || /[\\\s\x00-\x1f\x7f]/.test(text)) return null;
  let url: URL;
  try { url = new URL(text); } catch { return null; }
  const params = new URLSearchParams(url.search);
  for (const [name, value] of new URLSearchParams(url.hash.slice(1))) params.append(name, value);
  const kinds = params.getAll("kind");
  if (kinds.some(kind => kind !== "viewer") || ["approve", "join", "token", "secret"].some(key => params.has(key))) return null;

  if (url.protocol === "herdrpocket:") {
    if (params.has("pair") || params.getAll("code").length !== 1 || params.getAll("server").length !== 1) return null;
    const parsed = parsePairLink(text);
    return parsed ? invite(parsed.server, parsed.code) : null;
  }
  if (params.has("server")) return null;
  const address = text.split(/[?#]/, 1)[0]!;
  const web = /^(https?:\/\/.+)\/(?:app|h5)(?:\/index\.html|\/)?$/i.exec(address);
  if (web) {
    if ([...params.keys()].some(name => !["kind", "pair", "code"].includes(name))) return null;
    const codes = [...params.getAll("pair"), ...params.getAll("code")];
    return codes.length === 1 ? invite(web[1]!, codes[0]!) : null;
  }
  if (params.has("pair") || params.has("code")) return null;
  const parsed = parsePairLink(text);
  return parsed ? invite(parsed.server, parsed.code) : null;
}

/** Pasting a shared message also supports the legacy explicit "server code" form. */
export function parseViewerInvite(input: string): ViewerInvite | null {
  // The quick-start command prints a labelled line; pasting the whole
  // line must work without accepting links hidden inside query parameters.
  const text = input.trim().replace(/^link\s*=\s*/i, "");
  const parts = text.split(/\s+/);
  if (parts.length === 2 && isPairCode(parts[1]!) && parsePairInput(text)?.server) {
    const first = parts[0]!;
    return invite(/^https?:\/\//i.test(first) ? first : "https://" + first, parts[1]!);
  }
  const links = [...text.matchAll(/(?:^|[\s<"'(（：])((?:https?|herdrpocket):\/\/[^\s"'<>，。；）)]+)/gi)];
  return links.length === 1 ? parseViewerInviteUrl(links[0]![1]!) : null;
}

/** Share only a relay-issued viewer landing URL. The fragment stays out of the HTTP request. */
export function viewerInviteWebAddress(pair: { link: string; code: string; kind?: string }): string | null {
  if (pair.kind && pair.kind !== "viewer") return null;
  if (typeof pair.link !== "string" || !/^https?:\/\/[^?#]+\/p\/[^/]+\/?$/i.test(pair.link)) return null;
  const hit = parseViewerInviteUrl(pair.link);
  if (!hit || !isPairCode(pair.code) || hit.code !== parsePairInput(pair.code)?.code) return null;
  return hit.server + "/app/#pair=" + encodeURIComponent(hit.code);
}
