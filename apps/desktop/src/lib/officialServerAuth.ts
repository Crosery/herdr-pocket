import { isPairCode, readOfficialRelayUrl, type PairResponse } from "@herdr-pocket/protocol";

/** The optional account is independent of the device pairing and content credentials.
 * Neither capabilities nor pending authorizations are persisted. */
export const officialProviders = ["github", "google"] as const;
export type OfficialProvider = typeof officialProviders[number];
export const appAuthReturn = "herdrpocket://auth/callback";
export const acceptedAppAuthReturns = [
  appAuthReturn,
  "atmamis://auth/callback",
  "herdr-pocket://auth/callback",
] as const;

function isAcceptedAppAuthReturn(uri: string): boolean {
  return (acceptedAppAuthReturns as readonly string[]).includes(uri);
}

const consentEndpoints = {
  github: "https://github.com/login/oauth/authorize",
  google: "https://accounts.google.com/o/oauth2/v2/auth",
} as const;
// Match the relay's single-use authorization lifetime, not its longer session lifetime.
const AUTH_WINDOW_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000; // Interactive requests must not leave a connection form locked.
const MAX_TIMER = 0x7fffffff; // A configured account session can exceed the browser timer range.
const opaqueState = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url without padding.
const opaqueSession = /^ps_[A-Za-z0-9_-]{43}$/;

type Account = {
  name: string;
  provider: OfficialProvider;
  linked: readonly OfficialProvider[];
  expiresAt: number;
};
type View =
  | { phase: "idle"; issue?: string }
  | { phase: "probing"; server: string }
  | { phase: "ready"; server: string; providers: readonly OfficialProvider[]; issue?: string }
  | { phase: "starting" | "waiting" | "checking"; server: string; provider: OfficialProvider }
  | { phase: "signedIn" | "signingOut"; server: string; account: Account; issue?: string };

export interface OfficialLoginWindow {
  readonly callback: string;
  open(url: string, state: string): Promise<void>;
  close(): void;
}

type Action = "device" | "pair-code";
class AuthHttpError extends Error {
  status: number;
  constructor(status: number) { super(); this.status = status; }
}
type Attempt = {
  provider: OfficialProvider;
  callback: string;
  state: string;
  expiresAt: number;
};

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  return value as Record<string, unknown>;
}

function controlPlane(value: unknown) {
  const metadata = object(value);
  if (metadata.authPlane !== "control_plane" || metadata.canDecryptE2eeContent !== false) throw new Error();
}

/** Keep path prefixes, but never accept credentials, invitations or fragments as a server. */
export function officialServerAddress(input?: string | null): string {
  const raw = input?.trim();
  if (!raw) return readOfficialRelayUrl();
  if (!/^https?:\/\//i.test(raw) || /[\\\s?#@]/.test(raw)) return "";
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return "";
    if (/\/(?:p|v1\/auth)\//i.test(url.pathname) || /%(?:2f|5c|00)/i.test(url.pathname)) return "";
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch { return ""; }
}

function single(fields: URLSearchParams, key: string): string {
  const values = fields.getAll(key);
  if (values.length !== 1 || !values[0]) throw new Error();
  return values[0];
}

/** A relay can select its client id, not the consent origin, callback or permissions. */
function validateStart(data: Record<string, unknown>, server: string, provider: OfficialProvider, now: number) {
  const { state, codeChallenge, authorizeUrl, expiresAt } = data;
  if (data.provider !== provider || typeof authorizeUrl !== "string" || typeof state !== "string" ||
      !opaqueState.test(state) || typeof codeChallenge !== "string" || !opaqueState.test(codeChallenge) ||
      data.codeChallengeMethod !== "S256" || typeof expiresAt !== "number" ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new Error();
  const url = new URL(authorizeUrl);
  const fields = url.searchParams;
  const google = provider === "google";
  const allowed = new Set(["state", "code_challenge", "code_challenge_method", "redirect_uri", "scope", "client_id"]);
  if (google) { allowed.add("response_type"); allowed.add("nonce"); }
  if (url.origin + url.pathname !== consentEndpoints[provider] || url.hash || url.username || url.password ||
      !authorizeUrl.startsWith(consentEndpoints[provider] + "?") || /[\\\s#]/.test(authorizeUrl) ||
      single(fields, "state") !== state || single(fields, "code_challenge") !== codeChallenge ||
      single(fields, "code_challenge_method") !== "S256" ||
      single(fields, "redirect_uri") !== server + "/v1/auth/oauth/" + provider + "/callback" ||
      single(fields, "scope") !== (google ? "openid email profile" : "read:user user:email") ||
      !single(fields, "client_id") || (google && (single(fields, "response_type") !== "code" || !single(fields, "nonce"))) ||
      [...fields.keys()].some(key => !allowed.has(key))) throw new Error();
  return { authorizeUrl, state, expiresAt: Math.min(expiresAt, now + AUTH_WINDOW_MS) };
}

function parseReturn(raw: string, attempt: Attempt, now: number) {
  if (now >= attempt.expiresAt) throw new Error();
  const allowedPrefixes = isAcceptedAppAuthReturn(attempt.callback)
    ? acceptedAppAuthReturns
    : ([attempt.callback] as readonly string[]);
  const matchedPrefix = allowedPrefixes.find(prefix => raw.startsWith(prefix + "#"));
  if (!matchedPrefix) throw new Error();
  const fields = new URLSearchParams(raw.slice(matchedPrefix.length + 1));
  const token = single(fields, "sessionToken");
  const expiresAt = Number(single(fields, "expiresAt"));
  if (single(fields, "provider") !== attempt.provider || single(fields, "state") !== attempt.state ||
      !opaqueSession.test(token) || !Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new Error();
  return { token, expiresAt, tenantId: single(fields, "tenantId") };
}

function accountFrom(data: Record<string, unknown>, provider: OfficialProvider,
                     session: ReturnType<typeof parseReturn>, now: number) {
  controlPlane(data);
  const account = object(data.account);
  if (data.provider !== provider || data.tenantId !== session.tenantId || account.tenantId !== session.tenantId ||
      data.expiresAt !== session.expiresAt || session.expiresAt <= now || !Array.isArray(data.identities) ||
      typeof account.id !== "string" || !account.id || typeof account.displayName !== "string" ||
      !account.displayName.trim() || account.displayName.includes(session.token)) throw new Error();
  const identities = data.identities.map(object);
  if (identities.some(identity => identity.accountId !== account.id)) throw new Error();
  const linked = officialProviders.filter(id => identities.some(identity => identity.provider === id));
  if (!linked.includes(provider)) throw new Error();
  return {
    account: { name: account.displayName.trim(), provider, linked, expiresAt: session.expiresAt },
    identity: { id: account.id, tenantId: session.tenantId },
  };
}

/** Single pending login across entry points. Any replacement aborts and fences older replies.
 * Only the checked account projection can reach subscribers or the UI. */
export class OfficialServerAuth {
  #view: View = { phase: "idle" };
  #listeners = new Set<() => void>();
  #request?: AbortController;
  #attempt?: Attempt;
  #window?: OfficialLoginWindow;
  #token?: string;
  #identity?: { tenantId: string; id: string };
  #action?: { task: AbortController; owner: symbol };
  #timer?: ReturnType<typeof setTimeout>;
  #owner?: symbol;
  #now: () => number;
  #fetch: typeof fetch;

  constructor(request: typeof fetch = (...args) => fetch(...args), now = Date.now) {
    this.#fetch = request;
    this.#now = now;
  }

  snapshot = () => this.#view;
  subscribe = (notify: () => void) => {
    this.#listeners.add(notify);
    return () => { this.#listeners.delete(notify); };
  };

  #show(view: View) {
    this.#view = view;
    for (const notify of this.#listeners) notify();
  }

  #clear() {
    clearTimeout(this.#timer);
    this.#request?.abort();
    this.#identity = undefined;
    this.#action?.task.abort();
    this.#action = undefined;
    this.#request = undefined;
    this.#attempt = undefined;
    this.#window?.close();
    this.#window = undefined;
    this.#owner = undefined;
    this.#token = undefined;
  }

  #reset(issue?: string) {
    this.#clear();
    this.#show({ phase: "idle", issue });
  }

  cancel(owner?: symbol) {
    if (owner && this.#action?.owner === owner) {
      this.#action.task.abort();
      this.#action = undefined;
    }
    if (this.#token || (owner && owner !== this.#owner)) return;
    this.#reset();
  }

  checkExpiry = () => {
    clearTimeout(this.#timer);
    const view = this.#view;
    const expiry = "account" in view ? view.account.expiresAt : this.#attempt?.expiresAt;
    if (expiry === undefined) return;
    const left = expiry - this.#now();
    if (left <= 0) this.#reset("登录已过期，请重新登录。");
    else this.#timer = setTimeout(this.checkExpiry, Math.min(left, MAX_TIMER));
  };

  async #json(controller: AbortController, url: string, method: "GET" | "POST", token?: string, body?: Record<string, string>) {
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.#fetch(url, {
        method, signal: controller.signal, credentials: "omit", cache: "no-store",
        redirect: "error", referrerPolicy: "no-referrer",
        headers: {
          ...(token && { Authorization: "Bearer " + token }),
          ...(body && { "Content-Type": "application/json" }),
        },
        ...(body && { body: JSON.stringify(body) }),
      });
      if (response.redirected || (response.url && response.url !== url)) throw new Error();
      if (response.status === 401 && url.endsWith("/logout")) return { ok: true };
      if (!response.ok) throw new AuthHttpError(response.status);
      if (response.status !== (url.endsWith("/device") ? 201 : 200)) throw new Error();
      const result = object(await response.json());
      controller.signal.throwIfAborted();
      return result;
    } finally { clearTimeout(timeout); }
  }

  async probe(address: string, owner: symbol, options?: { silent?: boolean }) {
    if (this.#token) return;
    this.#clear();
    const server = officialServerAddress(address);
    if (!server) return this.#reset(options?.silent ? undefined : "请输入可信的 HTTPS 服务器地址，不要粘贴邀请链接。");
    const task = this.#request = new AbortController();
    this.#owner = owner;
    this.#show({ phase: "probing", server });
    try {
      const result = await this.#json(task, server + "/v1/auth/providers", "GET");
      if (task !== this.#request) return;
      controlPlane(result.boundary);
      const available = object(result.providers);
      const providers = officialProviders.filter(id => object(available[id]).enabled === true);
      if (result.enabled !== Boolean(providers.length)) throw new Error();
      this.#show({ phase: "ready", server, providers });
    } catch {
      if (task === this.#request) {
        this.#reset(options?.silent ? undefined : "未能读取登录方式，请检查地址或继续使用配对码。");
      }
    }
  }

  async start(provider: OfficialProvider, prepare: () => OfficialLoginWindow, owner = this.#owner) {
    const ready = this.#view;
    if (ready.phase !== "ready" || !ready.providers.includes(provider)) return;
    this.#owner = owner;
    const { server } = ready;
    const task = this.#request = new AbortController();
    this.#show({ phase: "starting", server, provider });
    try {
      const target = this.#window = prepare();
      if (!isAcceptedAppAuthReturn(target.callback) &&
          (typeof window === "undefined" || target.callback !== browserReturnUrl())) throw new Error();
      const result = await this.#json(task, server + "/v1/auth/oauth/" + provider + "/start", "POST", undefined, { clientRedirectUri: target.callback });
      if (task !== this.#request) return;
      const { state, expiresAt, authorizeUrl } = validateStart(result, server, provider, this.#now());
      this.#attempt = { state, expiresAt, provider, callback: target.callback };
      this.#show({ phase: "waiting", server, provider });
      this.checkExpiry();
      if (task === this.#request) await target.open(authorizeUrl, state);
    } catch {
      if (task !== this.#request) return;
      this.#reset("无法打开授权页，请确认服务器允许此回跳地址，并允许浏览器打开新窗口。");
    }
  }

  async receive(raw: string) {
    const attempt = this.#attempt;
    const view = this.#view;
    if (!attempt || view.phase !== "waiting") return;
    let session: ReturnType<typeof parseReturn>;
    try { session = parseReturn(raw, attempt, this.#now()); }
    catch { this.checkExpiry(); return; }
    this.#attempt = undefined; // consume before the first await, including on failed verification
    this.#window?.close();
    this.#window = undefined;
    clearTimeout(this.#timer);
    const task = this.#request = new AbortController();
    const { provider, server } = view;
    this.#show({ phase: "checking", provider, server });
    try {
      const result = await this.#json(task, server + "/v1/auth/me", "GET", session.token);
      if (task !== this.#request) return;
      if (this.#now() >= attempt.expiresAt) throw new Error();
      const { account, identity } = accountFrom(result, provider, session, this.#now());
      this.#identity = identity;
      this.#token = session.token;
      this.#show({ phase: "signedIn", server, account });
      this.checkExpiry();
    } catch {
      if (task === this.#request) this.#reset("无法验证登录身份，未更改设备连接。请重新登录。");
    }
  }

  // Delegate only the validated viewer credential, never the account session, to the pairing store.
  async enrollViewer(owner: symbol, name: string, commit: (server: string, pair: PairResponse) => Promise<void>) {
    return this.#perform(owner, "device", { kind: "viewer", name }, async (result, server) => {
      const device = object(result.device);
      const account = object(result.account);
      if (account.id !== this.#identity?.id || account.tenantId !== this.#identity?.tenantId ||
          !("account" in this.#view) || result.provider !== this.#view.account.provider ||
          typeof result.token !== "string" || !/^hp_[A-Za-z0-9_-]{43}$/.test(result.token) ||
          device.kind !== "viewer" || typeof device.id !== "string" || !device.id ||
          typeof device.name !== "string" || !device.name || typeof device.online !== "boolean" ||
          typeof device.createdAt !== "number" || typeof device.lastSeenAt !== "number") throw new Error();
      await commit(server, { token: result.token, device: {
        id: device.id, name: device.name, kind: "viewer", online: device.online,
        createdAt: device.createdAt, lastSeenAt: device.lastSeenAt,
      } });
    });
  }

  async issueHostCode(owner: symbol, present: (code: string, expiresAt: number) => void) {
    return this.#perform(owner, "pair-code", undefined, result => {
      if (result.kind !== "host" || typeof result.code !== "string" || !isPairCode(result.code) ||
          typeof result.expiresAt !== "number" || !Number.isSafeInteger(result.expiresAt) ||
          result.expiresAt <= this.#now()) throw new Error();
      present(result.code, result.expiresAt);
    });
  }

  async #perform(owner: symbol, action: Action, body: Record<string, string> | undefined,
                 accept: (result: Record<string, unknown>, server: string) => void | Promise<void>) {
    this.checkExpiry();
    const view = this.#view;
    if (view.phase !== "signedIn" || !this.#identity || !this.#token || this.#action) return "请在当前操作结束后重试。";
    const task = new AbortController();
    this.#action = { task, owner };
    try {
      const result = await this.#json(task, view.server + "/v1/auth/" + action, "POST", this.#token, body);
      this.checkExpiry();
      if (task !== this.#action?.task || this.#view !== view) return;
      if (result.ok !== true || result.tenantId !== this.#identity.tenantId) throw new Error();
      await accept(result, view.server);
    } catch (err) {
      if (task !== this.#action?.task || this.#view !== view) return;
      if (err instanceof AuthHttpError) {
        if (err.status === 401) return this.#reset("登录已过期，请重新登录。");
        if (err.status === 404) return "此服务器仅支持账号登录，请使用原有配对方式。";
        if (err.status === 409 || err.status === 429) return "请检查设备数量，稍后再试。";
      }
      return "操作未完成，请检查服务器后重试。";
    } finally {
      if (this.#action?.task === task) this.#action = undefined;
    }
  }

  async logout() {
    this.checkExpiry();
    const view = this.#view;
    if (view.phase !== "signedIn" || !this.#token) return;
    this.#action?.task.abort();
    this.#action = undefined;
    const task = this.#request = new AbortController();
    this.#show({ ...view, phase: "signingOut", issue: undefined });
    try {
      const result = await this.#json(task, view.server + "/v1/auth/logout", "POST", this.#token);
      if (task !== this.#request) return;
      if (result.ok !== true) throw new Error();
      this.#reset();
    } catch {
      if (task === this.#request) this.#show({ ...view, issue: "未能确认退出，请检查网络后重试。" });
    }
  }
}

export const officialServerAuth = new OfficialServerAuth();

export function handleOfficialOpenUrl(raw: string): boolean {
  if (!/^(?:herdrpocket|herdr-pocket|atmamis):\/\/auth\/callback(?:[?#]|$)/i.test(raw)) return false;
  void officialServerAuth.receive(raw);
  return true;
}

// The web bundle is served with relative assets under /app/ or /h5/. This same-site
// callback is same-origin only; local development uses the relay’s loopback exception.
function browserReturnUrl() {
  const { origin, pathname, protocol, hostname } = window.location;
  const base = /^.*?\/(?:app|h5)\//.exec(pathname)?.[0];
  if (base) return origin + base + "auth-return";
  if (protocol === "http:" && ["127.0.0.1", "localhost"].includes(hostname)) return origin + "/auth/callback";
  return origin + "/auth-return";
}

function channelFor(state: string) { return new BroadcastChannel("official-login:" + state); }

export function forwardOfficialBrowserReturn(): boolean {
  if (typeof window === "undefined" || !window.location || !/^https?:$/.test(window.location.protocol)) return false;
  const { href, hash, origin, pathname } = window.location;
  const callback = browserReturnUrl();
  if (origin + pathname !== callback) return false;
  try {
    window.history.replaceState(null, "", new URL(".", href).pathname);
    if (!hash || !href.startsWith(callback + "#")) return true;
    const state = single(new URLSearchParams(hash.slice(1)), "state");
    if (!opaqueState.test(state)) return true;
    const channel = channelFor(state);
    channel.postMessage(href);
    channel.close();
    window.close();
  } catch { /* An invalid or abandoned return must not reach other routing or invite handling. */ }
  return true;
}

export function prepareBrowserLogin(): OfficialLoginWindow {
  if (!window.isSecureContext || typeof BroadcastChannel === "undefined") throw new Error();
  // Reserve the window under the user gesture, then detach the opener *before* navigation.
  const popup = window.open("about:blank", "_blank");
  if (!popup) throw new Error();
  popup.opener = null;
  let channel: BroadcastChannel | undefined;
  return {
    callback: browserReturnUrl(),
    async open(url, state) {
      if (popup.closed) throw new Error();
      channel = channelFor(state);
      channel.onmessage = event => {
        if (event.origin === window.location.origin && typeof event.data === "string")
          void officialServerAuth.receive(event.data);
      };
      popup.location.replace(url);
    },
    close() {
      channel?.close();
      try { popup.close(); } catch { /* The authorization site may isolate the browsing context. */ }
    },
  };
}
