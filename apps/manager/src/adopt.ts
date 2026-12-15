/**
 * When may an unknown position in the bot wallet be adopted as the user's own
 * ("Manage Manual Position")? It used to wait until no bot transaction had been
 * in flight for 15 min, which never happens while a busy leader is copied, so
 * positions the user opened on Meteora were never picked up. Now each position
 * is judged on its own:
 *  - it must be unknown on two scans at least `confirmMs` apart (our own opens
 *    get their row within seconds of confirming), and
 *  - the transaction that created it must not be one of ours (an interrupted
 *    bot open leaves its signatures in `txs`; that is a bot position, not the user's).
 */
export const ADOPT_CONFIRM_MS = 2 * 60_000;

export class AdoptionGate {
  private firstSeen = new Map<string, number>();

  /** Called once per scan with the positions not in our records; returns those seen long enough. */
  seen(unknown: string[], now = Date.now(), confirmMs = ADOPT_CONFIRM_MS): string[] {
    const keep = new Set(unknown);
    for (const k of [...this.firstSeen.keys()]) if (!keep.has(k)) this.firstSeen.delete(k);
    const ready: string[] = [];
    for (const p of unknown) {
      const at = this.firstSeen.get(p);
      if (at === undefined) this.firstSeen.set(p, now);
      else if (now - at >= confirmMs) ready.push(p);
    }
    return ready;
  }

  forget(position: string) {
    this.firstSeen.delete(position);
  }
}

/**
 * The oldest signature touching the position account (its creation), or null
 * when the history could not be read. Pages back up to `maxPages` × 1000.
 */
export async function creationSignature(
  list: (before?: string) => Promise<Array<{ signature: string }>>,
  maxPages = 5,
): Promise<string | null> {
  let before: string | undefined;
  let oldest: string | null = null;
  for (let i = 0; i < maxPages; i++) {
    const page = await list(before);
    if (!page.length) return oldest;
    oldest = page[page.length - 1]!.signature;
    if (page.length < 1000) return oldest;
    before = oldest;
  }
  return null; // too long to tell: do not guess
}
