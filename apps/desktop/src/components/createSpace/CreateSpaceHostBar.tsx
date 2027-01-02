import { Laptop, Server } from "lucide-react";
import type { Device } from "@herdr-pocket/protocol";
import { liveStore } from "../../lib/store";
import { describeHostTransport } from "../../lib/networkMeta";

export interface CreateSpaceHostBarProps {
  readonly hosts: readonly Device[];
  readonly hostId: string;
  readonly localHostId: string | null;
  readonly onSelectHost: (nextHostId: string) => void;
}

/**
 * Compact 1-click host switcher placed at the top of `CreateSpaceForm` whenever 2+ hosts exist,
 * eliminating the extra "More Options -> dropdown" clicks when creating a space on another computer.
 */
export function CreateSpaceHostBar({
  hosts,
  hostId,
  localHostId,
  onSelectHost,
}: CreateSpaceHostBarProps) {
  const direct = liveStore.use((s) => s.direct);
  const directMeta = liveStore.use((s) => s.directMeta);
  if (hosts.length <= 1) return null;

  return (
    <div className="cs-host-bar" data-testid="create-space-host-bar">
      <div className="cs-host-bar-head">
        <span className="cs-label" style={{ marginBottom: 0 }}>目标电脑</span>
        <span className="cs-host-bar-hint">点击即可切换电脑</span>
      </div>
      <div className="cs-host-pills" role="radiogroup" aria-label="目标电脑">
        {hosts.map((host) => {
          const selected = host.id === hostId;
          const isLocal = Boolean(localHostId && host.id === localHostId);
          const transport = host.online
            ? describeHostTransport(direct[host.id], directMeta[host.id])
            : null;
          const transportBadge = isLocal
            ? "本机"
            : !host.online
              ? "离线"
              : (transport?.shortLabel ?? "中继");
          const isDirectBadge = isLocal || Boolean(transport && transport.via === "direct");
          return (
            <button
              key={host.id}
              type="button"
              role="radio"
              aria-checked={selected}
              data-testid={`create-space-host-pill-${host.id}`}
              className={`cs-host-pill${selected ? " is-selected" : ""}${!host.online ? " is-offline" : ""}`}
              onClick={() => onSelectHost(host.id)}
            >
              <span className={`cs-host-dot${host.online ? " is-online" : ""}`} aria-hidden="true" />
              {isLocal ? <Laptop size={12.5} className="cs-host-ico" /> : <Server size={12.5} className="cs-host-ico" />}
              <span className="truncate cs-host-name">{host.name}</span>
              <span className={`cs-host-badge${isDirectBadge ? " is-direct" : ""}`}>
                {transportBadge}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
