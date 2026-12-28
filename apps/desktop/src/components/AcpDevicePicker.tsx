import { useEffect } from "react";
import "../styles/acp-device-picker.css";
import { Laptop } from "lucide-react";
import {
  acpCatalogIssue,
  acpIssueLabel,
  formatAcpHarnessLabel,
  type AcpCatalogIssue,
  type AcpHarnessInfoView,
  type AssistantAcpConfig,
  type Device,
} from "@herdr-pocket/protocol";
import { fetchAcpHarnesses, getAcpCatalogClearGen, getCachedAcpHarnesses } from "../lib/assistant";
import { PocketSelect, type SelectOption } from "./PocketUI";

type ReadDirectory = (id: string) => readonly AcpHarnessInfoView[];
const concise: Record<AcpCatalogIssue, string> = {
  auth_required: "需登录",
  quota_exhausted: "无额度",
  unavailable: "不可用",
};

function summarize(rows: readonly AcpHarnessInfoView[], harness: string) {
  const installed = rows.filter(h => h.probeStatus !== "missing_binary");
  const ready = installed.filter(h => h.available && h.health === "healthy" && !acpCatalogIssue(h));
  const active = rows.find(h => h.id === harness);
  const blocked = acpCatalogIssue(active) ? active : installed.find(h => acpCatalogIssue(h));
  const issue = acpCatalogIssue(blocked);
  const count = ready.length || issue ? `${ready.length} 就绪` : installed.length ? "待确认" : rows.length ? "未检测到" : "待检测";
  const reason = blocked?.probeStatus === "missing_binary" ? "未安装" : issue ? concise[issue] : "";
  return {
    badge: reason ? `${count} · ${reason}` : count,
    detail: blocked && issue
      ? `${formatAcpHarnessLabel(blocked.id)} ${blocked.probeStatus === "missing_binary" ? "未安装" : acpIssueLabel(issue)}`
      : active?.health === "healthy" && active.available
        ? `${formatAcpHarnessLabel(active.id)} · ${active.models?.length ? `${active.models.length} 个模型` : "已就绪"}`
        : "只使用这台电脑的智能体",
  };
}

/** Keep a selected offline computer visible and reversible. Selecting Auto
 * sends the wire's explicit clear value; undefined is an omitted patch. */
export function acpDeviceOptions(
  hosts: readonly Device[], selected: string, harness: string, read: ReadDirectory,
): SelectOption[] {
  const online = hosts.filter(h => h.kind === "host" && h.online);
  const choices: SelectOption[] = [
    { value: "", label: "自动选择", badge: `${online.length} 在线` },
    ...online.map(h => ({ value: h.id, label: h.name, badge: summarize(read(h.id), harness).badge })),
  ];
  if (selected && !online.some(h => h.id === selected)) {
    const pinned = hosts.find(h => h.kind === "host" && h.id === selected);
    choices.push({ value: selected, label: pinned?.name || "原运行电脑", badge: "离线" });
  }
  return choices;
}

export function switchAcpDevice(acp: AssistantAcpConfig, deviceId: string, read: ReadDirectory): AssistantAcpConfig {
  const target = deviceId && deviceId !== acp.deviceId ? read(deviceId).find(h => h.id === acp.harness) : undefined;
  // A verified foreign catalogue must not inherit a model from the old
  // device. Keep shared IDs (including provider prefix) and unprobed IDs.
  const unavailable = !!acpCatalogIssue(target) || (acp.model && target?.health === "healthy" &&
    target.models?.length && !target.models.some(m => m.id === acp.model));
  return unavailable ? { ...acp, deviceId, model: "", effort: "" } : { ...acp, deviceId };
}

export function AcpDevicePicker({ hosts, selected, harness, disabled, onSelect }: {
  hosts: readonly Device[];
  selected: string;
  harness: string;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  // The panel already subscribes to the viewer cache. Read other machines
  // passively, one at a time, without fanning out forced login probes.
  const peers = JSON.stringify(hosts.filter(h => h.kind === "host" && h.online && h.id !== selected).map(h => h.id).sort());
  const generation = getAcpCatalogClearGen();
  useEffect(() => {
    let disposed = false;
    void (async () => {
      for (const id of JSON.parse(peers) as string[]) {
        if (disposed || generation !== getAcpCatalogClearGen()) return;
        await fetchAcpHarnesses(id).catch(() => undefined);
      }
    })();
    return () => { disposed = true; };
  }, [generation, peers]);
  const options = acpDeviceOptions(hosts, selected, harness, getCachedAcpHarnesses);
  const offline = selected && !hosts.some(h => h.kind === "host" && h.online && h.id === selected);
  const detail = !selected ? "优先使用智能体已就绪的电脑"
    : offline ? "这台电脑已离线，可切换电脑或改为自动选择"
    : summarize(getCachedAcpHarnesses(selected), harness).detail;
  return (
    <div data-testid="acp-device-picker" style={{ display: "flex", alignItems: "center", flexWrap: "wrap",
      columnGap: 16, rowGap: 6, padding: "5px 2px", minWidth: 0 }}>
      <div style={{ display: "flex", minWidth: 0, flex: "1 1 13em", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
        <span className="v3-inset-title">运行电脑</span>
        <span className="v3-inset-detail" role="status" style={{ minWidth: 0, overflowWrap: "anywhere" }}>{detail}</span>
      </div>
      <div className="acp-host-field" style={{ flex: "0 1 19em", minWidth: 0, maxWidth: "100%", display: "grid", gridTemplateColumns: "minmax(0, 1fr)" }}>
        <PocketSelect
          className="acp-host-select"
          prefixIcon={<Laptop size={15} />}
          ariaLabel="运行电脑"
          value={selected}
          disabled={disabled}
          options={options}
          onValueChange={id => {
            if (!disabled && id !== selected && (!id || hosts.some(h => h.kind === "host" && h.online && h.id === id))) onSelect(id);
          }}
        />
      </div>
    </div>
  );
}
