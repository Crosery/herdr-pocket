import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// A real layout engine is essential: a counter and an outline can both be
// correct while the hit is clipped by the bubble or below the scroll frame.
const entry = String.raw`
import { revealChatRange, chatMatchRange } from "/src/lib/chatFindRange.ts";
import { searchChatEvents } from "/src/lib/chatSearch.ts";
import "/src/styles/tokens.css";
import "/src/styles/chat-search-target.css";
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
const source = "地点 [甲]\n" + "中间内容\n".repeat(80) + "地点 [乙]";
const matches = searchChatEvents([{ id: "e", kind: "user_message", text: source }], "地点").matches;
window.run = async (folded, theme) => {
  document.documentElement.dataset.theme = theme;
  const test = document.getElementById("test");
  test.innerHTML = '<textarea>草稿</textarea><section><div data-turn-row-id="e"><div class="bubble user"><div class="user-msg-body"></div><button class="user-fold-btn">展开</button></div></div></section>';
  const input = test.querySelector("textarea"), scroll = test.querySelector("section");
  const row = scroll.firstElementChild, bubble = row.firstElementChild, body = bubble.firstElementChild;
  input.focus();
  scroll.style.cssText="height:290px; width:330px; overflow:auto";
  body.style.cssText="white-space:pre-wrap; line-height:24px; overflow:hidden";
  body.append(source.slice(0, -5), document.createElement("span"));
  body.lastChild.textContent = source.slice(-5);
  if (folded) {
    bubble.classList.add("is-folded"); body.style.maxHeight="124px";
    bubble.querySelector("button").onclick = () => queueMicrotask(() => {
      bubble.classList.remove("is-folded"); body.style.maxHeight="";
    });
  }
  const found=[];
  let dispose=()=>{};
  for (const match of [matches[0], matches[1], matches[0], matches[1]]) {
    dispose();
    dispose=revealChatRange(row, match, source, scroll, delta => scroll.scrollTop += delta, message => {if(message) throw Error(message)});
    await frame(); await frame(); await frame();
    const range = chatMatchRange(row, match, source);
    const rect = range.getBoundingClientRect();
    const visible = [scroll,body].every((el) => rect.top >= el.getBoundingClientRect().top && rect.bottom <= el.getBoundingClientRect().bottom);
    found.push([range.toString(),visible,document.activeElement===input,input.value,scroll.scrollTop]);
  }
  const style = getComputedStyle(body, "::highlight(pocket-chat-find)");
  const colors = [style.backgroundColor, style.color];
  dispose();
  return {found, colors, cleared:!CSS.highlights?.has("pocket-chat-find")};
};`;

test("real DOM ranges: next/previous reveal folded and expanded hits across text nodes without stealing focus", async (t) => {
  await runRendererProbe(t, { entry, entries: ["src/lib/chatFindRange.ts", "src/lib/chatSearch.ts"] }, async (page) => {
    for (const [theme, folded] of [["light", false], ["dark", true]] as const) {
      const { found, colors, cleared } = await page.evalJson(`window.run(${folded}, "${theme}")`);
      const luminance = (color: string) => {
        assert.match(color, /^rgb\(\d+, \d+, \d+\)$/, `${theme}: opaque CSS highlight`);
        const [r, g, b] = color.match(/\d+/g)!.map(x => Number(x) / 255)
          .map(x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4);
        return .2126 * r + .7152 * g + .0722 * b;
      };
      const [min, max] = colors.map(luminance).sort((a: number, b: number) => a - b);
      assert.ok((max + .05) / (min + .05) >= 4.5, `${theme}: sufficient highlight contrast`);
      assert.equal(cleared, true);
      for (const [i, row] of found.entries()) {
        assert.deepEqual(row.slice(0, 4), ["地点", true, true, "草稿"]);
        assert.equal(row[4] > 1000, i % 2 === 1);
      }
    }
  });
});
