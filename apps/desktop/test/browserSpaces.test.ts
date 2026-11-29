import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import {
  browserSpacesStore,
  closeBrowserTab,
  controlAiBrowserSpace,
  createUserBrowserSpace,
  deleteBrowserSpace,
  openBrowserTab,
  removeBrowserBookmark,
  selectBrowserSpace,
  selectBrowserTab,
  updateBrowserSpacePreview,
  updateBrowserTab,
} from "../src/lib/browserSpaces.ts";

afterEach(() => {
  const cur = browserSpacesStore.get();
  for (const sp of [...cur.spaces]) {
    if (sp.id !== "default") deleteBrowserSpace(sp.id);
  }
  if (!browserSpacesStore.get().spaces.some((s) => s.id === "default")) {
    browserSpacesStore.set({
      spaces: [
        {
          id: "default",
          name: "默认浏览",
          kind: "user",
          ownership: "user",
          activeTabId: "panel-web",
          tabs: [{ id: "panel-web", label: "p1", title: "新标签页", url: "about:blank", openedBy: "user" }],
        },
      ],
      activeSpaceId: "default",
      bookmarks: [],
    });
  }
  for (const bm of [...browserSpacesStore.get().bookmarks]) {
    removeBrowserBookmark(bm.url);
  }
  selectBrowserSpace("default");
});

test("multi-space and multi-tab lifecycle supports live previews and deleting every space including default", () => {
  const init = browserSpacesStore.get();
  assert.equal(init.activeSpaceId, "default");
  assert.equal(init.spaces.length, 1);

  const work = createUserBrowserSpace("研发预览", "https://localhost:3000");
  assert.equal(browserSpacesStore.get().activeSpaceId, work.id);
  assert.equal(work.tabs.length, 1);

  updateBrowserSpacePreview(work.activeTabId, "data:image/jpeg;base64,/9j/4AAQ");
  assert.equal(
    browserSpacesStore.get().spaces.find((s) => s.id === work.id)?.previewDataUrl,
    "data:image/jpeg;base64,/9j/4AAQ",
  );

  const tab2 = openBrowserTab(work.id, "https://pocket.example.com/docs", "Docs");
  const cur = browserSpacesStore.get();
  const foundWork = cur.spaces.find((s) => s.id === work.id);
  assert.ok(foundWork);
  assert.equal(foundWork.tabs.length, 2);
  assert.equal(foundWork.activeTabId, tab2);

  selectBrowserTab(work.id, work.tabs[0]!.id);
  assert.equal(
    browserSpacesStore.get().spaces.find((s) => s.id === work.id)?.activeTabId,
    work.tabs[0]!.id,
  );

  // Closing the last tab of a user space deletes that space.
  closeBrowserTab(work.id, tab2);
  closeBrowserTab(work.id, work.tabs[0]!.id);
  assert.equal(browserSpacesStore.get().spaces.some((s) => s.id === work.id), false);
  assert.equal(browserSpacesStore.get().activeSpaceId, "default");

  // Default space can also be deleted explicitly from the Hub / menu.
  deleteBrowserSpace("default");
  assert.equal(browserSpacesStore.get().spaces.some((s) => s.id === "default"), false);
  assert.equal(browserSpacesStore.get().spaces.length, 0);
});

test("bookmarks track https updates and AI ownership transitions handle handoff/takeover/resume", () => {
  const sp = createUserBrowserSpace("AI Task");
  const tabId = sp.activeTabId;

  updateBrowserTab(tabId, { url: "about:blank", title: "Blank" });
  assert.equal(browserSpacesStore.get().bookmarks.length, 0);

  updateBrowserTab(tabId, { url: "https://github.com/Crosery/herdr-pocket", title: "Herdr Pocket" });
  assert.deepEqual(browserSpacesStore.get().bookmarks, [
    { url: "https://github.com/Crosery/herdr-pocket", title: "Herdr Pocket" },
  ]);

  removeBrowserBookmark("https://github.com/Crosery/herdr-pocket");
  assert.equal(browserSpacesStore.get().bookmarks.length, 0);

  controlAiBrowserSpace(sp.id, "handoff", "需要人工验证码");
  let updated = browserSpacesStore.get().spaces.find((s) => s.id === sp.id)!;
  assert.equal(updated.ownership, "agentHandoff");
  assert.equal(updated.handoffReason, "需要人工验证码");

  controlAiBrowserSpace(sp.id, "takeover");
  updated = browserSpacesStore.get().spaces.find((s) => s.id === sp.id)!;
  assert.equal(updated.ownership, "user");
  assert.equal(updated.handoffReason, undefined);

  controlAiBrowserSpace(sp.id, "resume");
  updated = browserSpacesStore.get().spaces.find((s) => s.id === sp.id)!;
  assert.equal(updated.ownership, "agentWorking");
});

test("deleting all native spaces and calling openBrowserTab auto-recreates a clean owned space", () => {
  for (const sp of [...browserSpacesStore.get().spaces]) {
    deleteBrowserSpace(sp.id);
  }
  assert.equal(browserSpacesStore.get().spaces.length, 0);
  assert.equal(browserSpacesStore.get().activeSpaceId, "");

  const newTabId = openBrowserTab(undefined, "https://example.com/", "Example");
  const st = browserSpacesStore.get();
  assert.equal(st.spaces.length, 1);
  assert.equal(st.spaces[0]!.activeTabId, newTabId);
  assert.equal(st.spaces[0]!.tabs[0]!.url, "https://example.com/");
  assert.equal(st.spaces[0]!.tabs[0]!.title, "Example");
});
