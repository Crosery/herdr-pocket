import assert from "node:assert/strict";
import test from "node:test";
import {
  composeTextWithAttachments,
  extractImageTargets,
  formatAttachmentPlaceholder,
  insertAttachmentPlaceholders,
  nextAttachmentPlaceholderIndex,
  parseMessageImageSegments,
  parseOutgoingMessageSegments,
  removeAttachmentPlaceholder,
  stripAttachmentPlaceholders,
} from "../src/lib/chatImages.ts";
import { reconcileOutgoingSends, type OutgoingSendLike } from "../src/lib/chatQueueLogic.ts";
import type { ChatRow } from "../src/lib/chatFold.ts";

test("extractImageTargets extracts local markdown, file URIs, and paths in exact document order while skipping http URLs", () => {
  const hits = extractImageTargets([
    "First /tmp/before.png then ![shot](file:///Users/demo/screen-1.png) and also /tmp/diagram.webp",
    "Ignore https://example.com/remote.png and check artifacts/chart.jpg?v=1",
    "[Image #1] ~/Desktop/capture.JPG",
  ]);
  assert.deepEqual(hits, [
    "/tmp/before.png",
    "file:///Users/demo/screen-1.png",
    "/tmp/diagram.webp",
    "artifacts/chart.jpg",
    "~/Desktop/capture.JPG",
  ]);
});

test("parseMessageImageSegments keeps images strictly at their absolute path positions between paragraphs", () => {
  const prompt = [
    "列表可以拉的更长一点有分类一点，有些插件里面带点设置的可以设置的 tab 栏在这里面扩展",
    "底部可以加插件市场，这个侧边列表不然看起来好丑",
    "/Users/demo/.local/state/herdr-core/default/files/t1gn/image-6.png",
    "/Users/demo/.local/state/herdr-core/default/files/t1gn/image-2-3.png",
    "/Users/demo/.local/state/herdr-core/default/files/t1gn/image-3-2.png",
    "/Users/demo/.local/state/herdr-core/default/files/t1gn/image-4-2.png",
    "一样需要注意不要无限下拉的延迟列表，一样尽量保证用户少整体页面向下滑动的操作",
  ].join("\n");

  const parsed = parseMessageImageSegments(prompt);
  assert.equal(parsed.hasInlineImages, true);
  assert.deepEqual(parsed.segments, [
    {
      kind: "text",
      text: "列表可以拉的更长一点有分类一点，有些插件里面带点设置的可以设置的 tab 栏在这里面扩展\n底部可以加插件市场，这个侧边列表不然看起来好丑",
    },
    {
      kind: "images",
      replacedLine: true,
      targets: [
        "/Users/demo/.local/state/herdr-core/default/files/t1gn/image-6.png",
        "/Users/demo/.local/state/herdr-core/default/files/t1gn/image-2-3.png",
        "/Users/demo/.local/state/herdr-core/default/files/t1gn/image-3-2.png",
        "/Users/demo/.local/state/herdr-core/default/files/t1gn/image-4-2.png",
      ],
    },
    {
      kind: "text",
      text: "一样需要注意不要无限下拉的延迟列表，一样尽量保证用户少整体页面向下滑动的操作",
    },
  ]);
});

test("parseMessageImageSegments handles multiple interleaved image groups, inline prose references, spaced paths, and code fences", () => {
  const msg = [
    "第一组问题：",
    "/Users/demo/Desktop/Screen Shot 1.png",
    "请看 /tmp/inline-detail.webp 这一行说明",
    "```bash",
    "cp /tmp/inside-code-fence.png /tmp/out.png",
    "```",
    "第二组问题：",
    "/tmp/a.png /tmp/b.jpg",
    "结尾说明",
  ].join("\n");

  const parsed = parseMessageImageSegments(msg, { respectCodeFences: true });
  assert.deepEqual(parsed.segments, [
    { kind: "text", text: "第一组问题：" },
    { kind: "images", replacedLine: true, targets: ["/Users/demo/Desktop/Screen Shot 1.png"] },
    { kind: "text", text: "请看 /tmp/inline-detail.webp 这一行说明" },
    { kind: "images", replacedLine: false, targets: ["/tmp/inline-detail.webp"] },
    {
      kind: "text",
      text: "```bash\ncp /tmp/inside-code-fence.png /tmp/out.png\n```\n第二组问题：",
    },
    { kind: "images", replacedLine: true, targets: ["/tmp/a.png", "/tmp/b.jpg"] },
    { kind: "text", text: "结尾说明" },
  ]);
  assert.deepEqual(parsed.targets, [
    "/Users/demo/Desktop/Screen Shot 1.png",
    "/tmp/inline-detail.webp",
    "/tmp/a.png",
    "/tmp/b.jpg",
  ]);
});

test("composer cursor-anchored attachment insertion, removal, and path composition keep exact text positions", () => {
  // Paste 1 after first paragraph
  const p1 = formatAttachmentPlaceholder("image", nextAttachmentPlaceholderIndex([], "第一段说明"));
  assert.equal(p1, "[图片 #1]");
  const step1 = insertAttachmentPlaceholders("第一段说明", 5, 5, [p1]);
  assert.equal(step1.text, "第一段说明\n[图片 #1]\n");
  assert.equal(step1.caret, step1.text.length);

  // Paste 2 right after Paste 1
  const p2 = formatAttachmentPlaceholder("image", nextAttachmentPlaceholderIndex([p1], step1.text));
  assert.equal(p2, "[图片 #2]");
  const step2 = insertAttachmentPlaceholders(step1.text, step1.caret, step1.caret, [p2]);
  assert.equal(step2.text, "第一段说明\n[图片 #1]\n[图片 #2]\n");

  // User continues typing paragraph 2 after the pasted images
  const typed = `${step2.text}第二段补充说明`;

  // Resolve placeholders in-place to uploaded host paths
  const composed = composeTextWithAttachments(typed, [
    { placeholder: p1, path: "/Users/demo/files/image-1.png" },
    { placeholder: p2, path: "/Users/demo/files/image-2.png" },
  ]);
  assert.equal(
    composed,
    "第一段说明\n/Users/demo/files/image-1.png\n/Users/demo/files/image-2.png\n第二段补充说明",
  );

  // Removing attachment #1 removes its placeholder cleanly without breaking paragraph 2
  const afterRemove = removeAttachmentPlaceholder(typed, p1);
  assert.equal(afterRemove, "第一段说明\n[图片 #2]\n第二段补充说明");
  assert.equal(stripAttachmentPlaceholders(afterRemove), "第一段说明\n第二段补充说明");

  // Unreferenced attachment (placeholder deleted by user) is still appended at the end so nothing is lost
  const fallbackComposed = composeTextWithAttachments("第一段说明\n第二段补充说明", [
    { placeholder: p1, path: "/Users/demo/files/image-1.png" },
  ]);
  assert.equal(fallbackComposed, "第一段说明\n第二段补充说明\n/Users/demo/files/image-1.png");
});

test("parseOutgoingMessageSegments renders optimistic thumbnails inline at placeholder positions and reconciles echoed turns", () => {
  const text = "顶部文案\n[图片 #1]\n[图片 #2]\n底部文案";
  const attachments = [
    { id: "att-1", name: "a.png", kind: "image", previewUrl: "blob:img-1", placeholder: "[图片 #1]" },
    { id: "att-2", name: "b.png", kind: "image", previewUrl: "blob:img-2", placeholder: "[图片 #2]" },
  ];
  const parsed = parseOutgoingMessageSegments(text, attachments);
  assert.equal(parsed.hasInlineImages, true);
  assert.deepEqual(parsed.segments, [
    { kind: "text", text: "顶部文案" },
    {
      kind: "images",
      replacedLine: true,
      items: [
        { kind: "preview", id: "att-1", url: "blob:img-1", name: "a.png" },
        { kind: "preview", id: "att-2", url: "blob:img-2", name: "b.png" },
      ],
    },
    { kind: "text", text: "底部文案" },
  ]);

  const send: OutgoingSendLike = {
    id: "out-1",
    text,
    attachedCount: 2,
    uploadedPaths: ["/Users/demo/files/a.png", "/Users/demo/files/b.png"],
    attachmentPlaceholders: ["[图片 #1]", "[图片 #2]"],
    deliveredText: "顶部文案\n/Users/demo/files/a.png\n/Users/demo/files/b.png\n底部文案",
    ts: 10_000,
    state: "sent",
  };

  // Case 1: Harness echoes exact inline paths
  const echoedWithPaths: ChatRow[] = [
    {
      kind: "user",
      id: "u1",
      text: "顶部文案\n/Users/demo/files/a.png\n/Users/demo/files/b.png\n底部文案",
      ts: 10_500,
      attachedLines: [],
      attachedCount: 0,
    },
  ];
  const rec1 = reconcileOutgoingSends([send], echoedWithPaths, "working", 11_000);
  assert.deepEqual(rec1.matchedIds, ["out-1"]);
  assert.equal(rec1.unmatched.length, 0);

  // Case 2: Claude Code rewrites inline paths into [Image #n] (stripped by splitFiles into attachedLines)
  const echoedWithTags: ChatRow[] = [
    {
      kind: "user",
      id: "u2",
      text: "顶部文案\n底部文案",
      ts: 10_500,
      attachedLines: ["[Image #1]", "[Image #2]"],
      attachedCount: 2,
    },
  ];
  const rec2 = reconcileOutgoingSends([send], echoedWithTags, "working", 11_000);
  assert.deepEqual(rec2.matchedIds, ["out-1"]);
  assert.equal(rec2.unmatched.length, 0);
});
