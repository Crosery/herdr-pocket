import type { ActionChainProbeResult } from "@herdr-pocket/protocol";

export type MobileDecisionNote = { ok: boolean; text: string; quickTimeout?: true; inherited?: boolean };

/** Only the most recent test of the current draft may publish a badge or toast.
 * Tokens retain no draft fields or keys, even if the request takes a long time. */
export class MobileActionChainProbe {
  private pending?: symbol;

  discard() { this.pending = undefined; }

  async run(probe: () => Promise<ActionChainProbeResult>, inherited: boolean, publish: (note: MobileDecisionNote) => void) {
    const token = this.pending = Symbol();
    let note: MobileDecisionNote;
    try {
      const result = await probe();
      const text = result.ok
        ? `连通正常 · ${result.latencyMs}ms${result.model ? ` · ${result.model}` : ""}`
        : result.error || "连通测试未通过";
      note = { ok: result.ok, text, quickTimeout: result.quickTimeout, inherited };
    } catch (e) {
      note = { ok: false, text: e instanceof Error && e.message || "连通测试失败" };
    }
    if (this.pending !== token) return;
    this.discard();
    publish(note);
  }
}
