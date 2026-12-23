/**
 * Paid calls of this daemon that run now (KOD-11; docs/spend-holds.md). A call has no cost row before it ends, so
 * a goal, a routine and a chat side by side would each see the same free budget. The worst case of every running
 * call is kept here and counted as spent until its cost row is written.
 *
 * In memory only: one daemon owns the store, and a restart ends every call.
 */

/** Framing of a request that its text does not show: roles, separators, the provider's own envelope. */
const FRAME_TOKENS_PER_MESSAGE = 64;
const FRAME_TOKENS_FIXED = 1_024;
/** Upper bound of the input tokens: a token is at least one UTF-8 byte. */
export const worstCaseTokens = (inputBytes: number, messageCount = 2): number =>
  inputBytes + messageCount * FRAME_TOKENS_PER_MESSAGE + FRAME_TOKENS_FIXED;

interface Hold { companyId: string; agentId?: string; usd: number | null; ended: boolean; unbooked?: () => void }

export class CallHolds {
  private readonly holds = new Set<Hold>();

  /**
   * `usd` null = no known price. Returns how to end it: `costly` false drops it at once, since no cost row follows.
   * `unbooked` is called when the caller wrote no cost row with tokens in it (a cut call).
   */
  add(companyId: string, agentId: string | undefined, usd: number | null): (costly: boolean, unbooked?: () => void) => void {
    const hold: Hold = { companyId, agentId, usd, ended: false };
    this.holds.add(hold);
    return (costly, unbooked) => {
      if (!costly) { this.holds.delete(hold); return; }
      // The cost row is written right after the stream ends. Until then the hold stands, so no other call slips in between.
      hold.ended = true; hold.unbooked = unbooked;
      setImmediate(() => {
        if (!this.holds.delete(hold)) return;
        try { hold.unbooked?.(); } catch { /* the store was closed meanwhile */ }
      });
    };
  }

  /**
   * A cost row was written: it replaces the oldest ended call of the same agent, a cut one only when no other ended.
   * A row without tokens says nothing about a cut call.
   */
  booked(companyId: string, agentId: string | undefined, empty: boolean): void {
    const ended = [...this.holds].filter(hold => hold.ended && hold.companyId === companyId && hold.agentId === agentId);
    const hold = ended.find(h => !h.unbooked) ?? (empty ? undefined : ended[0]);
    if (hold) this.holds.delete(hold);
  }

  /** Worst case of the running calls of a company, or of one of its agents. */
  open(companyId: string, agentId?: string): { usd: number; unpriced: number } {
    let usd = 0; let unpriced = 0;
    for (const hold of this.holds) {
      if (hold.companyId !== companyId || (agentId !== undefined && hold.agentId !== agentId)) continue;
      if (hold.usd === null) unpriced++; else usd += hold.usd;
    }
    return { usd, unpriced };
  }
}
