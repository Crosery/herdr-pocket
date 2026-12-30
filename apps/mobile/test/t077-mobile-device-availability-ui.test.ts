import assert from "node:assert/strict";
import test from "node:test";
import type { Device } from "@herdr-pocket/protocol";
import {
  formatMobileDeviceActionSheetSub,
  formatMobileDeviceSubline,
  formatMobileDevicesHeaderSub,
  isMobileDeviceReachable,
  resolveLiveMobileDevice,
  resolveMobileDeviceAvailability,
  withMobileDirectReachability,
} from "../src/lib/mobileDeviceAvailability.ts";

function makeDevice(overrides: Partial<Device>): Device {
  return {
    id: "home",
    name: "Studio",
    kind: "host",
    platform: "darwin",
    online: true,
    createdAt: 1_700_000_000_000,
    lastSeenAt: 1_700_000_000_000,
    ...overrides,
  };
}

test("T-077 Mobile Availability 1: host with healthy direct link stays reachable even when relay reports offline, while truly offline hosts & viewers stay offline", () => {
  const relayOfflineHost = makeDevice({ id: "home", online: false, platform: "darwin" });
  const onlineHost = makeDevice({ id: "work", online: true, platform: "linux" });
  const offlineViewer = makeDevice({ id: "phone-2", kind: "viewer", online: false, platform: "ios" });

  // Healthy direct link (LAN or WebRTC) keeps host reachable
  assert.equal(isMobileDeviceReachable(relayOfflineHost, { home: "webrtc-p2p" }), true);
  assert.equal(isMobileDeviceReachable(relayOfflineHost, { home: "lan-p2p" }), true);
  // Truly offline host (neither relay nor direct) is unreachable
  assert.equal(isMobileDeviceReachable(relayOfflineHost, {}), false);
  // Relay-online host without direct link remains reachable
  assert.equal(isMobileDeviceReachable(onlineHost, {}), true);
  // Viewer devices are never promoted by direct map
  assert.equal(isMobileDeviceReachable(offlineViewer, { "phone-2": "lan-p2p" }), false);

  // Metrics polling host normalizer promotes direct-reachable hosts and returns original array reference when unchanged
  const normalized = withMobileDirectReachability([relayOfflineHost, onlineHost], { home: "lan-p2p" });
  assert.equal(normalized[0]!.online, true);
  assert.equal(normalized[1]!.online, true);
  const untouched = [onlineHost];
  assert.equal(withMobileDirectReachability(untouched, {}), untouched);
});

test("T-077 Mobile Availability 2: More ActionSheet tracks live device ID across offline drop, direct survival, online recovery & device removal", () => {
  const onlineHome = makeDevice({ id: "home", online: true });
  const offlineHome = makeDevice({ id: "home", online: false });
  const work = makeDevice({ id: "work", online: true });

  // 1) Sheet opened while host is online -> host drops offline -> live sheet device flips offline immediately
  const openedWhileOnline = resolveLiveMobileDevice("home", { home: onlineHome, work }, {});
  assert.equal(openedWhileOnline?.online, true);

  const afterDrop = resolveLiveMobileDevice("home", { home: offlineHome, work }, {});
  assert.equal(afterDrop?.online, false, "Open More sheet must drop online actions immediately when host goes offline");

  // 2) Host loses relay while keeping direct link -> More sheet stays online & actionable
  const directSurviving = resolveLiveMobileDevice("home", { home: offlineHome, work }, { home: "lan-p2p" });
  assert.equal(directSurviving?.online, true, "Open More sheet must remain actionable while direct link is alive");

  // 3) Sheet opened while host is offline -> host recovers online -> live sheet restores online actions immediately
  const afterRecover = resolveLiveMobileDevice("home", { home: onlineHome, work }, {});
  assert.equal(afterRecover?.online, true, "Open More sheet must restore online actions immediately when host recovers");

  // 4) Host revoked/removed while sheet open -> resolves to null so sheet auto-dismisses cleanly
  assert.equal(resolveLiveMobileDevice("home", { work }, {}), null);
  assert.equal(resolveLiveMobileDevice(null, { home: onlineHome }, {}), null);
});

test("T-077 Mobile Availability 3: relay disconnect without direct link never displays '在线' / '2 台在线' and disables dead host actions, while direct-reachable hosts survive and reconnect recovers", () => {
  const hostA = makeDevice({ id: "home", name: "雾凇试验台", kind: "host", platform: "darwin", online: true });
  const hostB = makeDevice({ id: "studio", name: "Studio", kind: "host", platform: "linux", online: true });
  const selfPhone = makeDevice({ id: "phone-self", name: "Pixel", kind: "viewer", platform: "android", online: true });

  // 1) Relay disconnected + zero direct links: NEVER claim "在线" or "2 台在线", and do not dogmatically claim host powered off ("离线").
  const disconnectedHeader = formatMobileDevicesHeaderSub({
    list: [hostA, selfPhone],
    directMap: {},
    link: "offline",
    isDemo: false,
  });
  assert.equal(disconnectedHeader, "2 台设备 · 连接已断开，状态未知");
  assert.doesNotMatch(disconnectedHeader, /在线/);

  const hostAvailDown = resolveMobileDeviceAvailability(hostA, { link: "offline", hasDirect: false });
  assert.equal(hostAvailDown.state, "relay_disconnected");
  assert.equal(hostAvailDown.reachable, false);
  assert.equal(hostAvailDown.canInteractHost, false);
  const hostSubDown = formatMobileDeviceSubline({
    device: hostA,
    platformLabel: "macOS",
    agentCount: 0,
    relTimeText: "1 分钟前",
    availability: hostAvailDown,
  });
  assert.match(hostSubDown, /连接已断开，状态未知/);
  assert.doesNotMatch(hostSubDown, /在线|离线/);

  const moreDown = resolveLiveMobileDevice("home", { home: hostA }, {}, "offline");
  assert.equal(moreDown?.online, false, "ActionSheet must hide dead Remote Desktop / Live Metrics when relay is disconnected");
  assert.equal(formatMobileDeviceActionSheetSub(hostA, hostAvailDown), "电脑 · 连接已断开，状态未知");

  const normalizedDown = withMobileDirectReachability([hostA], {}, "offline");
  assert.equal(normalizedDown[0]!.online, false, "Relay-only host must stop summary metrics polling while relay is disconnected");

  // 2) Relay disconnected + active healthy direct link on hostB: hostB stays reachable & interactive, hostA stays disconnected.
  const mixedHeader = formatMobileDevicesHeaderSub({
    list: [hostA, hostB, selfPhone],
    directMap: { studio: "192.168.1.20:7777" },
    link: "offline",
    isDemo: false,
  });
  assert.equal(mixedHeader, "3 台设备，1 台直连在线 · 中继已断开");
  assert.equal(isMobileDeviceReachable(hostB, { studio: "192.168.1.20:7777" }, "offline"), true);
  assert.equal(isMobileDeviceReachable(hostA, { studio: "192.168.1.20:7777" }, "offline"), false);
  const hostBAvail = resolveMobileDeviceAvailability(hostB, { link: "offline", hasDirect: true });
  assert.equal(hostBAvail.state, "online_direct");
  assert.equal(hostBAvail.canInteractHost, true);
  assert.match(
    formatMobileDeviceSubline({
      device: hostB,
      platformLabel: "Linux",
      agentCount: 2,
      relTimeText: "刚刚",
      availability: hostBAvail,
    }),
    /直连在线/,
  );

  // 3) Relay reconnects -> restores full online count and online actions cleanly.
  const recoveredHeader = formatMobileDevicesHeaderSub({
    list: [hostA, selfPhone],
    directMap: {},
    link: "online",
    isDemo: false,
  });
  assert.equal(recoveredHeader, "2 台设备，2 台在线");
  assert.equal(resolveLiveMobileDevice("home", { home: hostA }, {}, "online")?.online, true);
});
