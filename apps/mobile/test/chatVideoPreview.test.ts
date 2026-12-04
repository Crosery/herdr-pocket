import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMobileDirectStreamUrl,
  classifyMobileAttachmentLines,
  extractMobileVideoAttachment,
  isMobileVideoPath,
} from "../src/lib/videoAttachments.ts";

test("isMobileVideoPath and extractMobileVideoAttachment recognize supported video formats cleanly", () => {
  assert.equal(isMobileVideoPath("/tmp/recording.mp4"), true);
  assert.equal(isMobileVideoPath('"/Users/demo/Screen Recording.MOV"'), true);
  assert.equal(isMobileVideoPath("[视频 #1] /tmp/clip.webm"), true);
  assert.equal(isMobileVideoPath("file:///tmp/demo.m4v"), true);
  assert.equal(isMobileVideoPath("/tmp/clip.mkv"), true);
  assert.equal(isMobileVideoPath("/tmp/photo.png"), false);
  assert.equal(isMobileVideoPath("/tmp/notes.md"), false);

  const extracted = extractMobileVideoAttachment('"/tmp/Screen Recording 1.mov"');
  assert.deepEqual(extracted, {
    raw: '"/tmp/Screen Recording 1.mov"',
    path: "/tmp/Screen Recording 1.mov",
    name: "Screen Recording 1.mov",
    ext: "MOV",
  });
});

test("classifyMobileAttachmentLines separates videos, images, and generic files with placeholder dedup", () => {
  const res = classifyMobileAttachmentLines([
    "[视频 #1]",
    "/tmp/demo.mp4",
    "/tmp/demo.mp4",
    "/tmp/shot.png",
    "/tmp/readme.md",
  ]);
  assert.equal(res.videos.length, 1);
  assert.equal(res.videos[0]!.path, "/tmp/demo.mp4");
  assert.equal(res.videos[0]!.ext, "MP4");
  assert.deepEqual(res.images, ["/tmp/shot.png"]);
  assert.deepEqual(res.others, ["/tmp/readme.md"]);
});

test("buildMobileDirectStreamUrl builds Range-streamable direct HTTP URLs and rejects WebRTC/missing endpoints", () => {
  assert.equal(
    buildMobileDirectStreamUrl(
      { addr: "192.168.1.20", port: 51234 },
      { token: "tok_123", entryPath: "clips/my demo.mp4" },
    ),
    "http://192.168.1.20:51234/v1/portal-fs/tok_123/clips/my%20demo.mp4",
  );
  assert.equal(
    buildMobileDirectStreamUrl(
      { addr: "fe80::1", port: 51234 },
      { token: "tok_v6", entryPath: "a.mov" },
    ),
    "http://[fe80::1]:51234/v1/portal-fs/tok_v6/a.mov",
  );
  assert.equal(
    buildMobileDirectStreamUrl(
      { addr: "webrtc:peer", port: 51234 },
      { token: "tok_rtc", entryPath: "a.mp4" },
    ),
    null,
  );
  assert.equal(buildMobileDirectStreamUrl(null, { token: "tok_none" }), null);
});
