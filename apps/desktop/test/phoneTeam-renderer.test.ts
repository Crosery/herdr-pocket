import assert from "node:assert/strict";
import { test } from "node:test";
import { UNBOUND_BOT_REPO } from "@herdr-pocket/protocol";
import { checkStage } from "./_phoneSourceRuntime.mjs";

const field = 'document.querySelector("[data-testid=phone-team-input]")';
const message = (side: string) => 'document.querySelector(".phone-team [data-direction=' + side + ']")';
const contact = (id: string) => "phone-team-contact-" + id;
const alpha = "review-alpha", beta = "review-beta";
const draftMain = "主手机的未发草稿";
const draftOther = "专项手机的未发草稿";
const seenOnlyByAlpha = "只发给甲。";

test("folded badge, reconnect, identical labels and generation reuse are isolated through the actual phone UI", async t => {
  await checkStage(t, async ({ page, click, wait }) => {
    await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    // The normal create dialog prevents duplicate labels. Exercise duplicate imported
    // records via the demo-only project API, not a private message or an injected reply.
    const fixture = async (operation: string) => page.evalJson(`(async () => {
      const {settingsStore,liveStore} = await import("/src/lib/store.ts");
      const {isMockServer} = await import("/src/lib/mock.ts");
      if (!isMockServer(settingsStore.get().server)) throw new Error("expected a local demo");
      const {createProjectBot,deleteProjectBot} = await import("/src/lib/projectBotClient.ts");
      const add = projectId => createProjectBot({
        projectId, name:"同名核验员", roleKind:"specialist",repoPath:${JSON.stringify(UNBOUND_BOT_REPO)}
      });
      ${operation}
      return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))));
    })()`);
    const type = async (text: string) => {
      await click("phone-team-input");
      await page.evalJson(field + ".select()");
      await page.send("Input.insertText", { text });
      await page.waitFor(field + ".value === " + JSON.stringify(text));
    };
    const switchTo = async (id: string) => {
      await click("phone-switch-trigger");
      await click("phone-switch-to-" + id);
    };
    const reconnect = async () => {
      await fixture('liveStore.set({link:"offline"});');
      await fixture('liveStore.set({link:"online"});');
    };
    await fixture(`await add("${alpha}"); await add("${beta}");`);
    await click("assistant-phone-ear");
    await click("assistant-phone-tab-partners");
    await click("assistant-phone-tab-contacts");
    await wait(contact(alpha));
    for (const id of [alpha, beta]) {
      assert.ok(await page.evalJson(`document.querySelector('[data-testid="${contact(id)}"]').innerText.includes("${id}")`));
    }
    await click(contact(alpha));
    await type(seenOnlyByAlpha);
    await click("phone-team-send");
    await page.waitFor(message("outgoing") + "?.innerText === " + JSON.stringify(seenOnlyByAlpha));
    await type(draftMain);
    await click("phone-command-back");
    await switchTo(alpha);
    await wait(".ap-thread-list .ap-unread-pill");
    await click("assistant-phone-collapse-btn");
    await wait("assistant-phone-ear-badge");
    await reconnect();
    assert.equal(await page.evalJson('document.querySelector("[data-testid=assistant-phone-ear-badge]").innerText'), "1");
    await click("assistant-phone-ear");
    await click(".ap-thread-list [data-testid^=phone-team-row-]");
    await page.waitFor(message("incoming") + "?.innerText === " + JSON.stringify(seenOnlyByAlpha));
    assert.equal(await page.evalJson(field + ".value"), "");
    await type(draftOther);
    await reconnect();
    assert.equal(await page.evalJson(field + ".value"), draftOther);
    await click("phone-command-back");
    await click("assistant-phone-collapse-btn");
    await wait("assistant-phone-ear");
    assert.equal(await page.evalJson('!!document.querySelector("[data-testid=assistant-phone-ear-badge]")'), false);
    await click("assistant-phone-ear");
    await switchTo("main");
    await click("assistant-phone-tab-partners");
    await click("assistant-phone-tab-contacts");
    await click(contact(alpha));
    await wait("phone-team-input");
    assert.equal(await page.evalJson(field + ".value"), draftMain);
    await click("phone-command-back");
    await fixture(`await deleteProjectBot("${alpha}");`);
    await page.waitFor(`!document.querySelector('[data-testid="${contact(alpha)}"]')`);
    await fixture(`await add("${alpha}");`);
    await click(contact(alpha));
    await wait("phone-team-input");
    assert.equal(await page.evalJson(field + ".value"), "");
    assert.equal(await page.evalJson('document.querySelectorAll(".phone-team [data-direction]").length'), 0);
  });
});
