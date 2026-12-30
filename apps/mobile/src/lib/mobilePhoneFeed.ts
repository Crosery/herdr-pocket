import type { AssistantSourceItem, WorkspaceState, WorkspaceTask } from "@herdr-pocket/protocol";
import { isSafeMarkdownLink } from "./fileLinks.ts";

export interface PhoneFeedSource {
  id: string;
  key: string;
  name: string;
  home?: string;
  repository?: string;
  kind: "issues" | "releases" | "rss";
}

export interface PhoneFeedStory {
  id: string;
  sourceKey: string;
  sourceName: string;
  publishedAt: number;
  title: string;
  summary: string;
  url: string;
}

const blockedHost = /(?:^|\.)(?:localhost|localdomain|local|lan|test|invalid|internal|intranet|home|corp|private|arpa|onion|nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me)$/i;
const privatePath = /(?:^|\/)(?:token|access[-_]?token|password|auth|oauth|secret|api[-_]?key|credentials|private)(?:[-_./]|$)|[\w-]{48,}/i;
const repositoryRe = /^([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?)\/([a-z\d_.-]{1,100})$/i;

// External source links only. Never pass an arbitrary DNS name to the network
// client: native Fetch has no way to verify and pin a public address.
export function publicFeedUrl(raw: string): string | undefined {
  if (typeof raw !== "string" || raw.length > 512 || !isSafeMarkdownLink(raw) ||
      !/^https:\/\/[a-z\d.-]+(?:\/[a-z\d._~\/-]*)?$/i.test(raw) ||
      /(?:^|\/)\.{1,2}(?:\/|$)/.test(raw)) return;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.port ||
        blockedHost.test(url.hostname) || privatePath.test(url.pathname) ||
        !/^[a-z\d.-]+\.[a-z]{2,63}$/i.test(url.hostname) || url.hostname.length > 253 ||
        url.hostname.split(".").some(label => !label || label.length > 63 || /^-|-$/.test(label))) return;
    return url.href;
  } catch { return; }
}

function repository(target: string) {
  if (!repositoryRe.test(target) || /\/(?:\.{1,2})$/.test(target) || privatePath.test(target)) return;
  return target;
}

function sourceView(source: AssistantSourceItem, revision: number): PhoneFeedSource {
  const raw = typeof source.target === "string" ? source.target.trim() : "";
  const link = publicFeedUrl(raw);
  const github = link?.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)(?:\/(releases\.atom))?\/?$/i);
  const slug = source.kind === "github" ? repository(github?.[1] || raw) :
    github?.[2] && github[1] ? repository(github[1]) : undefined;
  const kind = !slug ? "rss" : source.feedKind === "github-releases" || source.kind === "rss" ? "releases" : "issues";
  const home = slug ? publicFeedUrl("https://github.com/" + slug + "/" + kind) : source.kind === "rss" ? link : undefined;
  const label = typeof source.name === "string" ? source.name.trim() : "";
  return {
    id: source.id, key: JSON.stringify([source.id, revision, kind, home]), home, kind,
    repository: home && slug ? slug : undefined,
    name: label && !/[:/?#@=&]/.test(label) && !privatePath.test(label) ?
      label.slice(0, 72) : slug || (home ? new URL(home).hostname : "订阅源"),
  };
}

export function phoneFeedSources(entries?: WorkspaceState["entries"]): PhoneFeedSource[] {
  const sources: PhoneFeedSource[] = [];
  for (const [key, row] of Object.entries(entries ?? {})) {
    if (row.kind !== "source" || row.dirty || row.conflict || row.sent || !(row.version > 0) ||
        !row.value?.enabled || row.id !== row.value.id || key !== "source:" + row.id ||
        (row.value.kind !== "github" && row.value.kind !== "rss")) continue;
    sources.push(sourceView(row.value, row.version));
  }
  return sources;
}

// Do not keep unrelated connector URLs or notes in phone state. A null source
// still carries its revision so an older board cannot revive a disabled feed.
export function savedFeedDirectory(entries: WorkspaceState["entries"]): WorkspaceState["entries"] {
  const result: WorkspaceState["entries"] = {};
  for (const [key, row] of Object.entries(entries)) {
    if (row.kind === "task") {
      if (row.value?.source === "upstream") result[key] = row;
      continue;
    }
    const source = row.value;
    const revision = { id: row.id, version: row.version };
    if (row.dirty || row.conflict || row.sent || !source?.enabled || (source.kind !== "github" && source.kind !== "rss")) {
      result[key] = { ...revision, kind: "source", value: null };
      continue;
    }
    const view = sourceView(source, row.version);
    const target = source.kind === "github" ? view.repository :
      view.repository ? "https://github.com/" + view.repository + "/releases.atom" : view.home;
    result[key] = { ...revision, kind: "source", value: {
      id: source.id, kind: source.kind, name: view.name, enabled: true,
      createdAt: source.createdAt, feedKind: source.feedKind, target: target || "",
    } };
  }
  return result;
}

export interface PhoneFeedResponse {
  status: number;
  url: string;
  redirected: boolean;
  headers: { get: (name: string) => string | null };
  body: Pick<ReadableStream<Uint8Array>, "getReader"> | null;
}

type PublicRequest = (url: string, init: {
  headers: { Accept: string }; credentials: "omit"; redirect: "error"; signal: AbortSignal;
}) => Promise<PhoneFeedResponse>;

const maxBytes = 384 * 1024;
async function readJson(response: PhoneFeedResponse, signal: AbortSignal) {
  const length = Number(response.headers.get("content-length") ?? 0);
  if (!response.body || !Number.isFinite(length) || length < 0 || length > maxBytes ||
      !/^application\/(?:[\w.-]+\+)?json\b/i.test(response.headers.get("content-type") ?? "")) {
    throw Error("无法安全读取订阅内容");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || (total += value.byteLength) > maxBytes || chunks.length >= 2048) throw Error("订阅内容过大");
      chunks.push(value);
    }
    if (signal.aborted) throw Error("读取已取消");
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const rows: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!Array.isArray(rows)) throw Error("订阅内容格式异常");
  return rows as unknown[];
}

function story(source: PhoneFeedSource, value: unknown): PhoneFeedStory | undefined {
  if (!value || typeof value !== "object" || !source.home) return;
  const row = value as Record<string, unknown>;
  if (!Number.isSafeInteger(row.id) || Number(row.id) <= 0 || row.draft || row.pull_request) return;
  const issue = source.kind === "issues";
  const when = issue ? row.created_at : row.published_at;
  if (typeof when !== "string" || !/^\d{4}-\d\d-\d\dT/.test(when)) return;
  const publishedAt = Date.parse(when);
  const title = issue ? row.title : row.name || row.tag_name;
  const url = typeof row.html_url === "string" ? publicFeedUrl(row.html_url) : undefined;
  if (!(publishedAt > 0) || typeof title !== "string" || !title.trim() ||
      !url?.toLowerCase().startsWith(source.home.toLowerCase() + "/")) return;
  const suffix = url.slice(source.home.length + 1);
  if (issue ? !/^\d+$/.test(suffix) : !/^tag\/.+/.test(suffix)) return;
  return {
    id: "feed-gh-" + source.kind + "-" + row.id, sourceKey: source.key, sourceName: source.name,
    title: title.trim().slice(0, 160), url, publishedAt,
    summary: typeof row.body === "string" ? row.body.trim().slice(0, 1200) : "",
  };
}

/** Called only after a user requests this source. The caller owns cancellation. */
export async function readPublicPhoneFeed(source: PhoneFeedSource, request: PublicRequest, signal: AbortSignal) {
  const slug = source.repository ? repository(source.repository) : undefined;
  if (!slug || signal.aborted || (source.kind !== "issues" && source.kind !== "releases") ||
      source.home !== "https://github.com/" + slug + "/" + source.kind) throw Error("此来源只支持在浏览器查看");
  const url = "https://api.github.com/repos/" + slug + (source.kind === "issues" ?
    "/issues?state=open&per_page=12" : "/releases?per_page=8");
  const response = await request(url, {
    headers: { Accept: "application/vnd.github+json" }, credentials: "omit", redirect: "error", signal,
  });
  if (signal.aborted || response.status !== 200 || response.redirected || response.url !== url) throw Error("订阅源不可用");
  const records = await readJson(response, signal);
  const rows = new Map<string, PhoneFeedStory>();
  for (const r of records.slice(0, source.kind === "issues" ? 12 : 8)) {
    const item = story(source, r);
    if (item) rows.set(item.id, item);
  }
  return [...rows.values()].sort((a, b) => b.publishedAt - a.publishedAt);
}

export function phoneFeedTask(item: PhoneFeedStory, dateKey: string, now: number): WorkspaceTask {
  return {
    id: item.id, title: item.title, notes: item.summary || undefined, dateKey, priority: "p1", status: "todo",
    executor: "human", source: "upstream", sourceRef: item.sourceName, sourceUrl: item.url,
    createdAt: now, updatedAt: now,
  };
}

export function importedFeedTask(entries: WorkspaceState["entries"] | undefined, item: PhoneFeedStory) {
  return Object.values(entries ?? {}).some(row => row.kind === "task" && row.value?.source === "upstream" &&
    row.version > 0 && !row.conflict && !row.sent && !row.dirty && row.value.sourceUrl === item.url);
}
