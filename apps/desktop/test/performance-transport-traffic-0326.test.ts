import assert from "node:assert/strict";
import test from "node:test";
import { TransportTraffic, formatTransportTrafficSummary } from "../src/lib/transportTraffic";

test("formatTransportTrafficSummary reports zero traffic honestly", () => {
  const traffic = new TransportTraffic();
  const res = formatTransportTrafficSummary(traffic.snapshot());
  assert.equal(res.badgeLabel, "暂无流量");
  assert.equal(res.badgeTone, "neutral");
  assert.match(res.detailLine, /应用字节/);
});

test("formatTransportTrafficSummary highlights direct offload ratio and active route breakdown", () => {
  const traffic = new TransportTraffic();
  traffic.add("lan-p2p", "rx", new Uint8Array(3 * 1024 * 1024));
  traffic.add("webrtc-p2p", "tx", new Uint8Array(1 * 1024 * 1024));
  traffic.add("relay", "rx", new Uint8Array(1 * 1024 * 1024));
  const res = formatTransportTrafficSummary(traffic.snapshot());
  assert.equal(res.badgeLabel, "直连 80%");
  assert.equal(res.badgeTone, "mint");
  assert.match(res.detailLine, /直连\/P2P 4\.0 MB · 中继 1\.0 MB/);
  assert.match(res.detailLine, /局域网 3\.0 MB/);
  assert.match(res.detailLine, /WebRTC 1\.0 MB/);
});

test("formatTransportTrafficSummary warns when 100% of bytes traverse relay", () => {
  const traffic = new TransportTraffic();
  traffic.add("relay", "tx", new Uint8Array(512 * 1024));
  const res = formatTransportTrafficSummary(traffic.snapshot());
  assert.equal(res.badgeLabel, "全部走中继");
  assert.equal(res.badgeTone, "warn");
  assert.match(res.detailLine, /直连\/P2P 0 B · 中继 512\.0 KB/);
});
