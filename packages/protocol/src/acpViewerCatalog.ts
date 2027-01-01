import type { AcpHarnessInfoView, AcpModelOptionView } from "./providerContracts.ts";
import {
  acpCatalogIssue,
  acpIssueLabel,
  beginAcpDiscovery,
  invalidateAcpHarness,
  restoredAcpHarness,
  type AcpHarnessHealth,
} from "./acpHealth.ts";

export type AcpViewerDirectory = {
  deviceId: string | null;
  deviceName?: string;
  harnesses: AcpHarnessInfoView[];
  stale?: boolean;
  error?: string;
};
export type AcpViewerModels = {
  deviceId: string | null;
  harness: string;
  models: AcpModelOptionView[];
  health?: AcpHarnessHealth;
  error?: string;
  stale?: boolean;
};

/** An empty response or network failure may borrow a same-owner listing
 * for display, never its success status. Do not mutate or renew that listing. */
export function retainedAcpDirectory(
  reply: AcpViewerDirectory, previous?: AcpViewerDirectory,
): AcpViewerDirectory {
  if (!previous || (reply.deviceId && reply.deviceId !== previous.deviceId)) return reply;
  return { ...previous, stale: true, error: reply.error };
}

export function acpRefreshNotice(
  result: AcpViewerDirectory, current: readonly AcpHarnessInfoView[], harness: string,
): string {
  if (result.error === "host_offline") return "电脑已离线";
  if (result.error) return "电脑暂时无法响应";
  if (result.stale) return "本次未更新，仍显示上次结果";
  const issue = acpCatalogIssue(current.find(h => h.id === harness));
  if (issue) return acpIssueLabel(issue);
  const count = current.filter(h => h.available && !acpCatalogIssue(h)).length;
  return count ? `已检测到 ${count} 款可用智能体` : "暂未检测到可用的智能体";
}

type Owner = string | null;
type Entry<T> = { at: number; data: T };
type Read = ReturnType<typeof beginAcpDiscovery>;

function reflectModels(row: AcpHarnessInfoView, data: AcpViewerModels): AcpHarnessInfoView {
  const issue = acpCatalogIssue(data);
  if (issue) return invalidateAcpHarness(row, issue);
  return { ...restoredAcpHarness(row, data.health), supportsModelSelect: true, models: data.models };
}

/** One index per viewer. Auto is a pointer, not a second copy: a verdict on
 * a specific computer takes effect on both views, never on another computer.
 * The caller owns scheduling, SWR/retries and the viewer/logout fence. */
export function createAcpViewerCatalog() {
  const directories = new Map<Owner, Entry<AcpViewerDirectory> & { partial?: boolean }>();
  const models = new Map<Owner, Map<string, Entry<AcpViewerModels>>>();
  let auto: Owner = null;

  function owner(id?: string): Owner {
    return id?.trim() || auto;
  }
  function remember(entry: Entry<AcpViewerModels>) {
    const id = entry.data.deviceId;
    let entries = models.get(id);
    if (!entries) models.set(id, entries = new Map());
    entries.set(entry.data.harness, entry);
  }
  function getDirectory(id?: string) {
    return directories.get(owner(id));
  }
  function getModels(harness: string, id?: string) {
    return models.get(owner(id))?.get(harness.trim());
  }
  function visibleModels(id?: string): Record<string, AcpModelOptionView[]> {
    const result: Record<string, AcpModelOptionView[]> = {};
    for (const [key, entry] of models.get(owner(id)) ?? []) {
      if (entry.data.models.length) result[key] = entry.data.models;
    }
    return result;
  }

  // The empty engine id is reserved for auto-owner selection. Only a
  // successful implicit response may move it; explicit refreshes never do.
  function select(read: Read, requested: string | undefined, id: Owner) {
    if (requested) return true;
    if (!read.claim(null, "")) return auto === id;
    auto = id;
    return true;
  }

  function directory(read: Read, requested: string | undefined, incoming: AcpViewerDirectory, refresh: boolean, at: number) {
    const id = incoming.deviceId || requested || null;
    if (requested && id !== requested) {
      // Older relays sometimes resolve an explicit request on a different
      // computer. Keep the names for diagnosis, never import its capabilities.
      const data = { ...incoming, error: "host_mismatch", stale: true,
        harnesses: incoming.harnesses.map(h => ({ ...h, models: [], available: false, supportsModelSelect: false })) };
      if (read.claim(requested, "") && !directories.has(requested)) directories.set(requested, { at, data });
      return data;
    }
    if (!select(read, requested, id)) {
      return getDirectory()?.data ?? { deviceId: auto, harnesses: [] };
    }
    const prior = directories.get(id);
    const byId = new Map(prior?.data.harnesses.map(h => [h.id, h]));
    const harnesses = incoming.harnesses.map(row => {
      const old = byId.get(row.id);
      const cached = models.get(id)?.get(row.id)?.data;
      const issue = acpCatalogIssue(row);
      const previousIssue = acpCatalogIssue(cached) ?? acpCatalogIssue(old);
      const hasModels = Array.isArray(row.models) && row.models.length > 0;
      const authoritative = !incoming.stale && !incoming.error;
      if (previousIssue && !issue && !(authoritative && (row.health === "healthy" || (refresh && hasModels)))) {
        return invalidateAcpHarness(row, previousIssue);
      }
      if (issue || hasModels || row.health === "healthy") {
        if ((!authoritative && (old || cached)) || !read.claim(id, row.id)) {
          return old ?? (cached ? reflectModels(row, cached) : { ...row, models: [] });
        }
        const next = issue ? invalidateAcpHarness(row, issue) : row;
        remember({ at, data: { deviceId: id, harness: row.id, health: next.health, models: next.models ?? [] } });
        return next;
      }
      // Empty cold scans carry no model verdict. Do not renew the last
      // good model timestamp or turn a prior denial back into availability.
      const preserved = cached?.models ?? old?.models;
      if (!preserved?.length) return row;
      return { ...row, models: preserved, health: cached?.health ?? old?.health,
        supportsEffort: row.supportsEffort ?? old?.supportsEffort };
    });
    // A scan can omit an engine while an overlapping /models denial is
    // active. Keep the denial (not static suggestions) until a real recovery.
    for (const old of prior?.data.harnesses ?? []) {
      if (acpCatalogIssue(old) && !harnesses.some(h => h.id === old.id)) harnesses.push(old);
    }
    const data = { ...incoming, deviceId: id, harnesses };
    directories.set(id, { at, data });
    return data;
  }

  function modelList(read: Read, requested: string | undefined, incoming: AcpViewerModels, refresh: boolean, at: number) {
    const id = incoming.deviceId || requested || null;
    const { harness } = incoming;
    if (requested && id !== requested) return { deviceId: id, harness, models: [], error: "host_mismatch" };
    const previous = models.get(id)?.get(harness)?.data;
    const issue = acpCatalogIssue(incoming);
    if (!select(read, requested, id)) return getModels(harness)?.data ?? { deviceId: auto, harness, models: [] };
    if ((previous && incoming.stale) ||
        (!issue && acpCatalogIssue(previous) && incoming.health !== "healthy" && !(refresh && incoming.models.length)) ||
        !read.claim(id, harness)) {
      return previous ?? { deviceId: id, harness, models: [] };
    }
    const data: AcpViewerModels = issue
      ? { deviceId: id, harness, models: [], health: issue, error: issue }
      : { ...incoming, deviceId: id };
    remember({ at, data });
    const existing = directories.get(id);
    if (existing || issue) {
      const prior = existing?.data ?? { deviceId: id, harnesses: [] };
      const harnesses = prior.harnesses.map(h => h.id === harness ? reflectModels(h, data) : h);
      if (issue && !harnesses.some(h => h.id === harness)) {
        // /models may finish before the first full scan. Do not advertise
        // the missing engine as runnable or renew the directory SWR window.
        harnesses.push(invalidateAcpHarness({
          id: harness, label: harness, command: harness, args: [], available: false,
          supportsSessionResume: false, supportsModelSelect: false,
        }, issue));
      }
      directories.set(id, { at: existing?.at ?? at, partial: existing?.partial ?? !existing, data: { ...prior, harnesses } });
    }
    return data;
  }
  return {
    begin: () => beginAcpDiscovery(directories),
    getDirectory, getModels, visibleModels, directory, modelList,
    clear() { auto = null; directories.clear(); models.clear(); },
  };
}
