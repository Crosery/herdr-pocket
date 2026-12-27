import { strict as assert } from "node:assert";
import { test } from "node:test";
import { imagePermissionsForChat, imageRequest } from "../src/assistant/imageChat.ts";
import { DEFAULT_PLUGINS } from "../src/assistant/plugins.ts";

test("tool dispatch needs a matching image lease, including when a plugin can compose tools", () => {
  const configured = Object.freeze({ ...DEFAULT_PLUGINS, "image-gen": true, "sticker-studio": true, "video-gen": true });
  for (const op of ["image_generate", "image_edit"]) {
    assert.throws(() => imagePermissionsForChat(configured, op), /绘图请求/);
  }
  for (const name of ["sticker_create", "sticker_pack_create", "video_generate"]) {
    const allowed = imagePermissionsForChat(configured, name);
    assert.deepEqual(allowed, { ...configured, "image-gen": false });
    assert.equal(configured["image-gen"], true);
  }
  assert.equal(imagePermissionsForChat(configured, "image_prompt_refine"), configured);
});

test("an explicit drawing or edit request is distinct from a request to write about it", () => {
  for (const text of [
    "请生成一张淡粉色的正方形图片", "小羊，帮我画一只戴帽子的猫", "请画一幅山水画",
    "生成一张没有文字的海报", "生成一张海报，背景不要文字", "生成图片：海浪",
    "请画张海报，主角是一只熊", "Generate an image of a lighthouse", "Please draw a fox",
  ]) {
    assert.equal(imageRequest(text, false), "image_generate", text);
    assert.equal(imageRequest(text, true), "image_edit", text);
  }
  for (const text of ["保留构图，把上一张图的背景换成夜色", "请把这张图的背景换成深蓝色", "重绘原图"]) {
    assert.equal(imageRequest(text, false), "image_edit", text);
  }
  assert.equal(imageRequest("换成暖色", true), "image_edit");
  assert.equal(imageRequest("换成暖色", false), undefined);
  for (const text of [
    "帮我润色一段绘画提示词，不需要真的生图。", "生成一张图片所需的材料清单", "请生成图标组件代码",
    "生成这个图的说明", "生成一段关于封面设计的文案", "把这张图的背景换成灰色然后发给同事",
    "把这张图里的文字读出来", "把这份材料总结给我", "请画一个流程图", "改进图片编辑插件",
    "给我画一张插画之前，要准备什么？", "创建一个图库", "画一个方案", "画一个饼图",
    "Generate an image prompt for a lighthouse", "Draw a fox, but don't actually generate anything",
  ]) {
    for (const upload of [true, false]) assert.equal(imageRequest(text, upload), undefined, text);
  }
});

test("a negation, explanatory suffix or second task anywhere in the message invalidates one-shot consent", () => {
  for (const stem of ["请画一只猫", "生成一张海报", "把上一张图改成暖色", "重绘原图"]) {
    for (const join of ["，", "。", "\n", " "]) {
      for (const suffix of ["先别真的执行", "不需要真的生图", "只要提示词", "请先确认", "然后发给同事", "不要调用图片服务"]) {
        const text = stem + join + suffix;
        for (const upload of [false, true]) assert.equal(imageRequest(text, upload), undefined, text);
      }
    }
  }
});
