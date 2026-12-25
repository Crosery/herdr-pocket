import { TransportTraffic, type TransportTrafficSnapshot } from '@herdr-pocket/protocol';
export { DirectDialPool, TransportTraffic, type TransportTrafficSnapshot } from '@herdr-pocket/protocol';

const BYTES_PER_KIB = 1024;
const BYTES_PER_MIB = 1024 ** 2;
const BYTES_PER_GIB = 1024 ** 3;
const DIRECT_OFFLOAD_GOOD_PCT = 50;

export function formatTrafficBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= BYTES_PER_GIB) return `${(bytes / BYTES_PER_GIB).toFixed(2)} GB`;
  if (bytes >= BYTES_PER_MIB) return `${(bytes / BYTES_PER_MIB).toFixed(1)} MB`;
  if (bytes >= BYTES_PER_KIB) return `${(bytes / BYTES_PER_KIB).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

export function formatTransportTrafficSummary(snap: TransportTrafficSnapshot): {
  badgeLabel: string;
  badgeTone: 'mint' | 'lav' | 'warn' | 'neutral';
  detailLine: string;
} {
  const total = snap.offRelayBytes + snap.relayBytes;
  const routeParts: string[] = [];
  const routeLabels: Array<[keyof TransportTrafficSnapshot['routes'], string]> = [
    ['local', '本机'],
    ['lan-p2p', '局域网'],
    ['vpn-p2p', 'VPN'],
    ['mapped-tcp-p2p', '映射直连'],
    ['native-udp-p2p', 'UDP直连'],
    ['webrtc-p2p', 'WebRTC'],
  ];
  for (const [key, label] of routeLabels) {
    const r = snap.routes[key];
    const sum = (r?.rx ?? 0) + (r?.tx ?? 0);
    if (sum > 0) routeParts.push(`${label} ${formatTrafficBytes(sum)}`);
  }
  if (total <= 0) {
    return {
      badgeLabel: '暂无流量',
      badgeTone: 'neutral',
      detailLine: '启动后按实际 WebSocket / DataChannel 应用字节统计，不依赖假定链路状态。',
    };
  }
  const pct = Math.round((snap.offRelayBytes / total) * 100);
  const badgeTone: 'mint' | 'lav' | 'warn' =
    pct >= DIRECT_OFFLOAD_GOOD_PCT ? 'mint' : pct > 0 ? 'lav' : 'warn';
  const badgeLabel = snap.offRelayBytes > 0 ? `直连 ${pct}%` : '全部走中继';
  const baseLine = `直连/P2P ${formatTrafficBytes(snap.offRelayBytes)} · 中继 ${formatTrafficBytes(snap.relayBytes)}`;
  return {
    badgeLabel,
    badgeTone,
    detailLine: routeParts.length > 0 ? `${baseLine}（${routeParts.join(' / ')}）` : baseLine,
  };
}

export const transportTraffic = new TransportTraffic();
