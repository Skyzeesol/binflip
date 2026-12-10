import {
  binArrayAddress, binArraysFor, decodeBinArray, decodeLbPair, newVirtualLp, vDeposit, vFees, vUpdate, vValue,
  type Bins, type MmRange, type VirtualLp,
} from "@binflip/core";
import type { VirtualPosition } from "./scoutBook.js";

/**
 * Bin-level fee meter for the scout's virtual positions (MM_SCOUT_FEE=1). The scout book keeps
 * deciding exactly as before; this only measures what each virtual position would have earned:
 * a twin of it sits in the real bins (virtual liquidity shares, see core/mm/binFee.ts) and earns
 * the bins' fee counters between reads. On a move it takes everything out (amounts + fees, i.e.
 * compounding, like İlginç's engine) and puts it into the book's new range.
 *
 * Checked on real positions (research/ilginc/fee_engine_check.mjs, 10 Dec): the twin earned 0.998
 * of the real fee over 10 min on 4 positions. Not simulated: our liquidity moving the price, and
 * crossings between two reads (the counters are cumulative, so a bin we stay in loses nothing).
 * Meters are not persisted: after a restart a position's meter starts again from the book's
 * amounts and its result is marked partial.
 */
export interface Meter {
  id: string;
  pool: string;
  lp: VirtualLp;
  range: MmRange;
  compounded: bigint; // fees moved into the position at moves (lamports at that moment's price)
  startedAt: number;
  partial: boolean; // started after the position opened (restart)
  reads: number;
  lastRead: number;
  lastValue: bigint;
  lastFee: bigint; // uncompounded fees now, lamports
}

export type AccountReader = (keys: string[]) => Promise<Array<Buffer | null>>;

const key = (r: MmRange) => `${r.lower}:${r.upper}`;

/** Spread amounts evenly over a range (the position is one-sided: all SOL below, or all token above). */
function place(lp: VirtualLp, bins: Bins, r: MmRange, x: bigint, y: bigint): void {
  const n = BigInt(r.upper - r.lower + 1);
  for (let b = r.lower; b <= r.upper; b++) vDeposit(lp, bins, b, x / n, y / n);
}

export interface MeterDecoders {
  activeId(data: Buffer): number;
  binArray(data: Buffer, into: Bins): void;
}
const REAL: MeterDecoders = { activeId: (d) => decodeLbPair(d).activeId, binArray: (d, into) => { decodeBinArray(d, into); } };

export class FeeMeter {
  readonly meters = new Map<string, Meter>();

  constructor(private readonly dec: MeterDecoders = REAL) {}

  /**
   * One read of every open position's pool and bin arrays, then: start meters for new positions,
   * re-place after the book moved a position, accrue fees. Positions the book closed are dropped
   * (their result was taken with final() when the exit was emitted).
   */
  async sync(open: Iterable<VirtualPosition>, read: AccountReader, t: number): Promise<void> {
    const ps = [...open];
    for (const id of [...this.meters.keys()]) if (!ps.some((p) => p.id === id)) this.meters.delete(id);
    if (!ps.length) return;
    const plan = ps.map((p) => {
      const m = this.meters.get(p.id);
      const lo = Math.min(p.range.lower, m?.range.lower ?? p.range.lower, p.lastActive) - 2;
      const hi = Math.max(p.range.upper, m?.range.upper ?? p.range.upper, p.lastActive) + 2;
      return { p, keys: [p.pool, ...binArraysFor(lo, hi).map((i) => binArrayAddress(p.pool, i))] };
    });
    const accs = await read(plan.flatMap((x) => x.keys));
    let at = 0;
    for (const { p, keys } of plan) {
      const got = accs.slice(at, at + keys.length);
      at += keys.length;
      if (!got[0]) continue;
      const active = this.dec.activeId(got[0]);
      const bins: Bins = new Map();
      for (const a of got.slice(1)) if (a) this.dec.binArray(a, bins);
      let m = this.meters.get(p.id);
      if (!m) {
        const lp = newVirtualLp(p.binStep);
        // a fresh position holds the lot as SOL; after a restart, whatever the book holds now
        place(lp, bins, p.range, BigInt(Math.round(p.x)), BigInt(Math.round(p.y)));
        m = { id: p.id, pool: p.pool, lp, range: { ...p.range }, compounded: 0n, startedAt: t, partial: t - p.openedAt > 30, reads: 0, lastRead: t, lastValue: 0n, lastFee: 0n };
        this.meters.set(p.id, m);
      }
      const amt = vUpdate(m.lp, bins, active);
      if (key(m.range) !== key(p.range)) {
        // the book moved: take out amounts + fees (compounding) and put them into the new range
        const price = bins.get(active)?.price ?? 0n;
        const f = vFees(m.lp);
        m.compounded += f.y + ((f.x * price) >> 64n);
        const lp = newVirtualLp(p.binStep);
        lp.feeXq = m.lp.feeXq - (f.x << 128n); // sub-unit remainders stay
        lp.feeYq = m.lp.feeYq - (f.y << 128n);
        place(lp, bins, p.range, amt.x + f.x, amt.y + f.y);
        m.lp = lp;
        m.range = { ...p.range };
      }
      const price = bins.get(active)?.price ?? 0n;
      const now = vUpdate(m.lp, bins, active);
      const f = vFees(m.lp);
      m.lastFee = f.y + ((f.x * price) >> 64n);
      m.lastValue = vValue(m.lp, now.x, now.y, price);
      m.reads++;
      m.lastRead = t;
    }
  }

  /** The meter's result for a position (exit record / per-decision observation). */
  final(id: string): Record<string, unknown> | null {
    const m = this.meters.get(id);
    if (!m) return null;
    return {
      binValueLamports: Number(m.lastValue), // amounts + uncompounded fees at the last read
      binFeeLamports: Number(m.compounded + m.lastFee), // all fees earned (compounded + pending)
      binFeeReads: m.reads, binFeeSince: m.startedAt, binFeePartial: m.partial, binFeeLastRead: m.lastRead,
    };
  }
}
