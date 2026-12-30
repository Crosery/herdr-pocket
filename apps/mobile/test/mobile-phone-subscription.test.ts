import test from "node:test";
import assert from "node:assert/strict";
import type { AssistantSourceItem, WorkspaceState } from "@herdr-pocket/protocol";
import {
  phoneFeedSources, savedFeedDirectory, readPublicPhoneFeed, phoneFeedTask, importedFeedTask, publicFeedUrl,
  type PhoneFeedResponse,
} from "../src/lib/mobilePhoneFeed.ts";

const channel: AssistantSourceItem = {
  id: "repo", kind: "github", linkedFeedId: "feed", name: "产品更新", target: "example/notes",
  feedKind: "github-releases", enabled: true, createdAt: 20,
};
function entries(source = channel): WorkspaceState["entries"] {
  return { ["source:" + source.id]: { id: source.id, kind: "source", version: 8, value: source } };
}
const github = phoneFeedSources(entries())[0]!;
const news = {
  id: 108, name: "版本 3.1", html_url: "https://github.com/example/notes/releases/tag/v3.1",
  published_at: "2026-12-30T01:22:00Z", body: "更新了导航。",
};
const response = (url: string, body: unknown = [news], extra = {}): PhoneFeedResponse => ({
  url, redirected: false, status: 200,
  headers: new Headers({ "Content-Type": "application/json" }),
  body: new Response(JSON.stringify(body)).body, ...extra,
});

test("workspace source visibility requires the current saved enabled version", () => {
  assert.deepEqual(phoneFeedSources(entries({ ...channel, enabled: false })), []);
  assert.deepEqual(phoneFeedSources(entries({ ...channel, kind: "custom" })), []);
  const edited = entries();
  edited["source:repo"]!.dirty = "edit";
  assert.deepEqual(phoneFeedSources(edited), []);
  assert.equal(github.name, "产品更新");
  assert.equal(github.home, "https://github.com/example/notes/releases");
});

test("directory snapshots keep revision tombstones but no unrelated channel or private source fields", () => {
  const all = {
    ...entries({ ...channel, description: "not-part-of-feed" }),
    ...entries({ ...channel, id: "webhook", kind: "webhook", target: "not-part-of-feed" }),
    ...entries({ ...channel, id: "bad", kind: "rss", target: "https://site.example/feed?key=not-part-of-feed" }),
    ...entries({ ...channel, id: "deleted", enabled: false }),
    ...entries({ ...channel, id: "rss", kind: "rss", target: "https://github.com/example/notes/releases.atom" }),
  };
  const directory = savedFeedDirectory(all);
  assert.ok(!JSON.stringify(directory).includes("not-part-of-feed"));
  assert.equal(directory["source:webhook"]!.value, null);
  assert.equal(directory["source:deleted"]!.version, 8);
  assert.equal(directory["source:deleted"]!.value, null);
  assert.deepEqual(phoneFeedSources(directory), phoneFeedSources(all));
});

test("only sanitized HTTPS source sites may be opened; arbitrary RSS never starts an app fetch", async () => {
  for (const raw of ["http://site.example/new", "file:///private", "https://localhost/foo", "https://app.local/feed",
    "https://intranet", "https://app.internal/feed", "https://127.0.0.1", "https://10.10.0.2/foo",
    "https://2130706433", "https://[::1]", "https://a.b:6923", "https://127.0.0.1.nip.io/test",
    "https://name:private@site.example/rss", "https://site.example/rss?key=hide", "https://site.example/a#auth",
    "https://site.example/../api", "https://site.example/token/hidden", "javascript:alert(0)"]) {
    assert.equal(publicFeedUrl(raw), undefined);
  }
  const [rss] = phoneFeedSources(entries({ ...channel, kind: "rss", target: "https://updates.example.org/feed" }));
  assert.equal(rss?.home, "https://updates.example.org/feed");
  let calls = 0;
  await assert.rejects(readPublicPhoneFeed(rss!, async url => { calls++; return response(url); }, new AbortController().signal));
  assert.equal(calls, 0);
});

test("explicit GitHub refresh uses a fixed origin, no credentials, real publication time and exact original destination", async () => {
  const rows = await readPublicPhoneFeed(github, async (url, init) => {
    assert.equal(url, "https://api.github.com/repos/example/notes/releases?per_page=8");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.deepEqual(Object.keys(init.headers), ["Accept"]);
    return response(url, [news, news, { ...news, id: 120, html_url: "https://other.example.org/a" },
      { ...news, id: 121, published_at: "none" }, { ...news, id: 122, draft: true }]);
  }, new AbortController().signal);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.url, news.html_url);
  assert.equal(rows[0]?.publishedAt, Date.parse(news.published_at));
  const task = phoneFeedTask(rows[0]!, "2026-12-30", 120);
  assert.equal(task.sourceUrl, news.html_url);
  assert.equal(task.source, "upstream");
  assert.equal(task.executor, "human");
  assert.equal(task.status, "todo");
  assert.equal(task.id, phoneFeedTask(rows[0]!, "2026-12-31", 125).id);
  assert.ok(importedFeedTask({ ["task:" + task.id]: { id: task.id, value: task, version: 1, kind: "task" } }, rows[0]!));
  assert.ok(!importedFeedTask({ ["task:" + task.id]: { id: task.id, value: task, version: 0, kind: "task", dirty: "write" } }, rows[0]!));
});

test("reject redirect, foreign response, oversized stream, cancelled or missing public transport", async () => {
  for (const extra of [{ status: 301 }, { redirected: true }, { url: "https://another.example.org" },
    { headers: new Headers({ "content-length": "2000000" }) }, { body: new Response("a".repeat(1024*1024)).body },
    { body: null }]) {
    await assert.rejects(readPublicPhoneFeed(github, async url => response(url, [news], extra), new AbortController().signal));
  }
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(readPublicPhoneFeed(github, async url => { calls++; return response(url); }, controller.signal));
  assert.equal(calls, 0);
});
