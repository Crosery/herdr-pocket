import assert from "node:assert/strict";
import { test } from "node:test";
import { pairAppLink, pairLink, parseViewerInvite, parseViewerInviteUrl, viewerInviteWebAddress } from "../src/index.ts";

const server = "https://relay.example.com/team/pocket";
const code = "MEOW-4821";
const link = pairLink(server, code);

test("扫码、旧深链、粘贴和浏览器直达保留反代子路径，复制链接不把一次码发给 HTTP 页面", () => {
  const address = viewerInviteWebAddress({ link, code });
  assert.ok(address);
  const url = new URL(address);
  assert.equal(url.origin + url.pathname + url.search, server + "/app/");
  assert.equal(url.hash, "#pair=" + code);
  for (const input of [
    address, link, "link=" + link, "link= " + address, link + "/?source=share#preview", pairAppLink(server, code),
    server + "/app/?pair=meow4821", server + "/h5/index.html?code=meow4821",
    "邀请链接：" + address + "。", server + " " + code, "relay.example.com/team/pocket meow4821",
  ]) assert.deepEqual(parseViewerInvite(input), { server, code }, input);
  const legacy = "http://localhost/work";
  assert.deepEqual(parseViewerInvite(legacy + "/p/meow4821"), { server: legacy, code });
  assert.equal(parseViewerInviteUrl(server + " " + code), null, "自动打开只接受完整 URL");
});

test("不把普通网址、其他设备操作、冲突邀请、无效服务器或夹带凭据的地址当作查看端邀请", () => {
  const address = server + "/app/#pair=" + code;
  for (const invalid of [
    "", code, server, "会话 " + code, server + "?pair=" + code, server + "/foo?code=" + code,
    server + "/app/#pair=not-valid", server + "/app/?pair=" + code + "#pair=" + code,
    server + "/j/" + code, "herdrpocket://join?id=" + code + "&server=" + encodeURIComponent(server),
    address + "&sessionToken=unused", address + "&redirect=other", link + "?kind=host", link + "?approve=join", link + "?token=extra", link + "?code=" + code,
    link + " " + link, link + " " + code, server + "/p/" + code + "/app/#pair=" + code,
    "https:///app/?pair=" + code, "https://name@relay.example.com/p/" + code,
    "javascript:" + link, "https://example.com/?next=" + link,
    server + "/../p/" + code, server + "/%2e%2e/p/" + code, server + "/%2f/p/" + code,
    pairAppLink("https://name@relay.example.com", code), pairAppLink(server, code) + "&code=" + code,
  ]) assert.equal(parseViewerInvite(invalid), null, invalid);
  for (const badLink of [server, pairAppLink(server, code), link + "?token=extra", pairLink(server, "BARK-1234")]) {
    assert.equal(viewerInviteWebAddress({ link: badLink, code }), null);
  }
  assert.equal(viewerInviteWebAddress({ link, code, kind: "host" }), null);
});
