const VIRTUAL_BRIDGE_INTERFACE_PREFIXES = [
  "bridge",
  "vmenet",
  "vmnet",
  "vboxnet",
  "docker",
  "br-",
  "virbr",
  "cni",
  "flannel",
  "podman",
  "kube",
  "awdl",
  "llw",
  "anpi",
  "veth",
] as const;

/** Apple SoftAP / Continuity AP virtual interfaces (e.g. `ap1`), without matching unrelated `app*` names. */
const APPLE_SOFTAP_INTERFACE_RE = /^ap\d+$/;

const PHYSICAL_NIC_INTERFACE_PREFIXES = [
  "en",
  "eth",
  "wlan",
  "wlp",
  "wlo",
  "wi-fi",
  "wifi",
  "ethernet",
] as const;

/**
 * True for virtual VM/container/Apple-peer bridge interfaces (`bridge100..103`, `vmenet*`,
 * `vmnet*`, `vboxnet*`, `docker*`, `br-*`, `virbr*`, `cni*`, `flannel*`, `podman*`, `kube*`,
 * `awdl*`, `llw*`, `anpi*`, `ap1`, `veth*`) that must never pollute direct LAN/WebRTC offers.
 * Physical NICs (`en*`, `eth*`, `wlan*`, `wi-fi*`) and real VPNs (`utun*`, `tailscale*`, `wg*`,
 * `tun*`, `tap*`) return `false`.
 */
export function isVirtualBridgeInterface(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  if (APPLE_SOFTAP_INTERFACE_RE.test(lower)) return true;
  return VIRTUAL_BRIDGE_INTERFACE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/** True for physical Ethernet / Wi-Fi NIC names (`en*`, `eth*`, `wlan*`, `wlp*`, `wi-fi*`, etc.). */
export function isPhysicalLanInterface(name: string): boolean {
  if (isVirtualBridgeInterface(name)) return false;
  const lower = name.trim().toLowerCase();
  return PHYSICAL_NIC_INTERFACE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}
