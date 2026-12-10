import { MM_TRIGGER_BINS, mmDecide, mmPlace, type MmRange } from "@binflip/core";
import type { UniversePool } from "./scout.js";

/**
 * Virtual positions for the independent scout (no transactions). Each one runs the same move
 * engine as the live bot on the real active bin, and simulates its inventory the way a DLMM bin
 * does: when the price crosses our bin(s), the side we hold converts at that bin's price
 * (SOL → token when the price falls through, token → SOL when it rises through). Fees are NOT
 * simulated here: every minute the pool's fee/volume/TVL windows and our in-range state are
 * logged, and fees are estimated offline with a factor calibrated on the leader's real positions.
 *
 * v0 provisional exit (fixed before the forward test): the pool's 30-min fee/TVL below
 * EXIT_FEE_RATIO × its value at entry in EXIT_CONFIRM consecutive universe snapshots, or the
 * position older than MAX_HOLD. Other exit signals are only logged.
 */
export const SCOUT_LOT_LAMPORTS = 100_000_000; // notional, same as the pilot lot
export const EXIT_FEE_RATIO = 0.5;
export const EXIT_CONFIRM = 2;
export const MAX_HOLD_SEC = 6 * 3600;
/** Costs measured on the pilot (28 Nov): non-refundable part of an open, and one move. */
export const COST_OPEN_LAMPORTS = 1_100_000;
export const COST_MOVE_LAMPORTS = 6_000;

const price = (bs: number, bin: number) => Math.pow(1 + bs / 1e4, bin); // lamports per raw token

export interface VirtualPosition {
  id: string;
  pool: string;
  name?: string;
  binStep: number;
  range: MmRange;
  openedAt: number; // s
  entry: { active: number; ftr30m: number; tvl?: number; vol30m?: number; rank?: number; score?: number; lotMult?: number; lotLamports?: number };
  x: number; // raw token held
  y: number; // lamports held
  moves: number;
  lastMoveAt: number;
  lastActive: number;
  belowFeeStreak: number;
  inRangeSec: number;
  lastTickAt: number;
  /** seconds the service was down while this position was open (restarts): not simulated, reported */
  downtimeSec?: number;
}

/** What survives a restart (written to MM_OUT_DIR/scout-book.json after every change). */
export interface ScoutSnapshot {
  v: 1;
  savedAt: number; // s
  seq: number;
  open: VirtualPosition[];
  lastExitMs: Array<[string, number]>;
}

export type ScoutEvent =
  | { kind: "open"; t: number; p: VirtualPosition }
  | { kind: "move"; t: number; id: string; pool: string; active: number; from: MmRange; to: MmRange; x: number; y: number }
  | { kind: "exit"; t: number; id: string; pool: string; reason: string; heldMin: number; moves: number; lotLamports: number; valueLamports: number; costsLamports: number; active: number; x: number; y: number; inRangePct: number; downtimeSec: number }
  | { kind: "resume"; t: number; id: string; pool: string; gapSec: number; downtimeSec: number };

export class ScoutBook {
  readonly open = new Map<string, VirtualPosition>(); // by pool
  readonly lastExitMs = new Map<string, number>();
  private seq = 0;

  constructor(private readonly emit: (e: ScoutEvent) => void, readonly maxPositions = 3, private readonly idPrefix = "v") {}

  snapshot(t: number): ScoutSnapshot {
    return { v: 1, savedAt: t, seq: this.seq, open: [...this.open.values()].map((p) => ({ ...p, range: { ...p.range }, entry: { ...p.entry } })), lastExitMs: [...this.lastExitMs] };
  }

  /**
   * Continue from a saved book after a restart. The gap is not simulated: the next tick converts
   * whatever the price crossed meanwhile, the gap is not counted as in-range time, and each
   * position carries its total downtime (reported on exit, so restarted positions can be excluded).
   */
  restore(snap: ScoutSnapshot, t: number): void {
    if (snap?.v !== 1) return;
    this.seq = Math.max(this.seq, snap.seq);
    for (const [pool, ms] of snap.lastExitMs) this.lastExitMs.set(pool, ms);
    const gapSec = Math.max(0, t - snap.savedAt);
    for (const p of snap.open) {
      p.downtimeSec = (p.downtimeSec ?? 0) + gapSec;
      p.lastTickAt = t;
      this.open.set(p.pool, p);
      this.emit({ kind: "resume", t, id: p.id, pool: p.pool, gapSec, downtimeSec: p.downtimeSec });
    }
  }

  pools(): string[] {
    return [...this.open.keys()];
  }

  get free(): number {
    return this.maxPositions - this.open.size;
  }

  /**
   * Open a virtual position at the pool's current active bin (SOL below the price, like the live bot).
   * meta.lotMult (v1x) opens that many lots; the entry records the lot so results are per its own size.
   */
  openAt(pool: UniversePool, active: number, t: number, meta: { rank?: number; score?: number; lotMult?: number }): VirtualPosition {
    const bs = pool.bs!;
    const range = mmPlace("sol", active, bs);
    const lot = SCOUT_LOT_LAMPORTS * (meta.lotMult ?? 1);
    const p: VirtualPosition = {
      id: `${this.idPrefix}${++this.seq}-${pool.a.slice(0, 6)}`, pool: pool.a, name: pool.n, binStep: bs, range, openedAt: t,
      entry: { active, ftr30m: pool.ftr?.["30m"] ?? 0, tvl: pool.tvl, vol30m: pool.v?.["30m"], ...meta, ...(meta.lotMult !== undefined ? { lotLamports: lot } : {}) },
      x: 0, y: lot, moves: 0, lastMoveAt: t, lastActive: active, belowFeeStreak: 0, inRangeSec: 0, lastTickAt: t,
    };
    this.open.set(pool.a, p);
    this.emit({ kind: "open", t, p: { ...p } });
    return p;
  }

  /** A fresh active bin for a pool: convert what the price crossed, then run the move engine. */
  onTick(pool: string, active: number, t: number): void {
    const p = this.open.get(pool);
    if (!p) return;
    if (active >= p.range.lower && active <= p.range.upper) p.inRangeSec += Math.max(0, t - p.lastTickAt);
    p.lastTickAt = t;
    // the price crossed our bins: the side we hold converts at the price of the bins it crossed
    const mid = (p.range.lower + p.range.upper) / 2;
    if (active < p.range.lower && p.y > 0) { p.x += p.y / price(p.binStep, mid); p.y = 0; }
    else if (active > p.range.upper && p.x > 0) { p.y += p.x * price(p.binStep, mid); p.x = 0; }
    p.lastActive = active;
    const d = mmDecide(p.range, active, p.binStep, MM_TRIGGER_BINS);
    if (d.kind !== "rebalance") return;
    const from = p.range;
    // the move re-deposits what we hold on the side the engine picked (a 1-sided position)
    p.range = d.next;
    p.moves++;
    p.lastMoveAt = t;
    this.emit({ kind: "move", t, id: p.id, pool, active, from, to: d.next, x: p.x, y: p.y });
  }

  /** A new universe snapshot: the provisional exit rule, per open position. */
  onUniverse(byPool: Map<string, UniversePool>, t: number): void {
    for (const p of [...this.open.values()]) {
      const u = byPool.get(p.pool);
      const ftr = u?.ftr?.["30m"];
      if (ftr !== undefined && p.entry.ftr30m > 0 && ftr < EXIT_FEE_RATIO * p.entry.ftr30m) p.belowFeeStreak++;
      else p.belowFeeStreak = 0;
      if (p.belowFeeStreak >= EXIT_CONFIRM) this.exit(p, t, "fee_rate_drop");
      else if (t - p.openedAt >= MAX_HOLD_SEC) this.exit(p, t, "max_hold");
    }
  }

  exit(p: VirtualPosition, t: number, reason: string): void {
    const value = p.y + p.x * price(p.binStep, p.lastActive);
    const held = Math.max(1, t - p.openedAt);
    this.open.delete(p.pool);
    this.lastExitMs.set(p.pool, t * 1000);
    this.emit({
      kind: "exit", t, id: p.id, pool: p.pool, reason, heldMin: +(held / 60).toFixed(1), moves: p.moves,
      lotLamports: p.entry.lotLamports ?? SCOUT_LOT_LAMPORTS, valueLamports: Math.round(value), costsLamports: COST_OPEN_LAMPORTS + p.moves * COST_MOVE_LAMPORTS,
      active: p.lastActive, x: p.x, y: p.y, inRangePct: +((p.inRangeSec / held) * 100).toFixed(1),
      downtimeSec: p.downtimeSec ?? 0,
    });
  }
}
